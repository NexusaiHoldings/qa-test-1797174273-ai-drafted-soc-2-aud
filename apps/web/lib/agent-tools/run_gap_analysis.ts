import type { HandlerContext, HandlerResult } from "@nexus/identity-and-access";
import { db } from "@db/client";
import { sql } from "drizzle-orm";

type Args = {
  organization_id?: unknown;
  trigger?: unknown;
  reason?: unknown;
  requested_by?: unknown;
};

type GapRow = {
  control_id: string;
  title: string;
  severity: "low" | "medium" | "high";
  status: "open" | "in_progress" | "closed";
  evidence_count: number;
};

const toStringSafe = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const isValidUuid = (value: string): boolean => {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
};

const asJsonObject = (value: unknown): Record<string, unknown> => {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
};

export async function handleRunGapAnalysis(
  ctx: HandlerContext,
  args: Args,
): Promise<HandlerResult> {
  const organizationId = toStringSafe(args.organization_id);
  const trigger = toStringSafe(args.trigger) ?? "manual";
  const reason = toStringSafe(args.reason) ?? "gap_analysis_requested";
  const requestedBy = toStringSafe(args.requested_by);

  if (!organizationId || !isValidUuid(organizationId)) {
    return {
      ok: false,
      error: "invalid_arguments",
      message: "organization_id must be a valid UUID",
    };
  }

  try {
    const runResult = await db.execute(sql`
      insert into soc2_gap_runs (
        id,
        organization_id,
        status,
        trigger,
        reason,
        requested_by,
        started_at,
        created_at,
        updated_at
      ) values (
        gen_random_uuid(),
        ${organizationId}::uuid,
        'running',
        ${trigger},
        ${reason},
        ${requestedBy},
        now(),
        now(),
        now()
      )
      returning id
    `);

    const runRows = Array.isArray(runResult.rows) ? runResult.rows : [];
    const runIdValue = runRows[0] as { id?: unknown } | undefined;
    const runId = toStringSafe(runIdValue?.id);

    if (!runId) {
      return {
        ok: false,
        error: "run_creation_failed",
        message: "Failed to create gap run",
      };
    }

    const controlRowsResult = await db.execute(sql`
      select
        c.id::text as control_id,
        c.title::text as title,
        case
          when coalesce(e.evidence_count, 0) = 0 then 'high'
          when coalesce(e.evidence_count, 0) < 2 then 'medium'
          else 'low'
        end as severity,
        case
          when coalesce(e.evidence_count, 0) = 0 then 'open'
          when coalesce(e.evidence_count, 0) < 2 then 'in_progress'
          else 'closed'
        end as status,
        coalesce(e.evidence_count, 0)::int as evidence_count
      from soc2_controls c
      left join (
        select control_id, count(*)::int as evidence_count
        from soc2_evidence_artifacts
        where organization_id = ${organizationId}::uuid
        group by control_id
      ) e on e.control_id = c.id
      where c.organization_id = ${organizationId}::uuid
    `);

    const gaps: GapRow[] = (Array.isArray(controlRowsResult.rows) ? controlRowsResult.rows : []).map((row) => {
      const typed = asJsonObject(row);
      const severity = toStringSafe(typed.severity) as GapRow["severity"] | null;
      const status = toStringSafe(typed.status) as GapRow["status"] | null;
      const evidenceCountRaw = typed.evidence_count;
      const evidenceCount =
        typeof evidenceCountRaw === "number"
          ? evidenceCountRaw
          : Number.parseInt(String(evidenceCountRaw ?? "0"), 10);

      return {
        control_id: toStringSafe(typed.control_id) ?? "",
        title: toStringSafe(typed.title) ?? "Untitled control",
        severity: severity ?? "medium",
        status: status ?? "open",
        evidence_count: Number.isFinite(evidenceCount) ? evidenceCount : 0,
      };
    });

    let createdGaps = 0;
    let createdTasks = 0;

    for (const gap of gaps) {
      if (!gap.control_id || !isValidUuid(gap.control_id)) {
        continue;
      }

      const gapInsertResult = await db.execute(sql`
        insert into soc2_gaps (
          id,
          organization_id,
          run_id,
          control_id,
          title,
          severity,
          status,
          evidence_count,
          created_at,
          updated_at
        ) values (
          gen_random_uuid(),
          ${organizationId}::uuid,
          ${runId}::uuid,
          ${gap.control_id}::uuid,
          ${gap.title},
          ${gap.severity},
          ${gap.status},
          ${gap.evidence_count},
          now(),
          now()
        )
        returning id
      `);

      const inserted = Array.isArray(gapInsertResult.rows) ? gapInsertResult.rows[0] : null;
      const gapId = toStringSafe(asJsonObject(inserted).id);

      if (gapId) {
        createdGaps += 1;
      }

      if (gap.status !== "closed" && gapId) {
        await db.execute(sql`
          insert into soc2_remediation_tasks (
            id,
            organization_id,
            gap_id,
            title,
            status,
            priority,
            created_at,
            updated_at
          ) values (
            gen_random_uuid(),
            ${organizationId}::uuid,
            ${gapId}::uuid,
            ${`Remediate ${gap.title}`},
            'open',
            ${gap.severity},
            now(),
            now()
          )
        `);
        createdTasks += 1;
      }
    }

    await db.execute(sql`
      update soc2_gap_runs
      set
        status = 'completed',
        completed_at = now(),
        updated_at = now(),
        summary = jsonb_build_object(
          'gaps_created', ${createdGaps},
          'tasks_created', ${createdTasks},
          'controls_scanned', ${gaps.length}
        )
      where id = ${runId}::uuid
    `);

    return {
      ok: true,
      data: {
        run_id: runId,
        organization_id: organizationId,
        status: "completed",
        controls_scanned: gaps.length,
        gaps_created: createdGaps,
        tasks_created: createdTasks,
      },
    };
  } catch (error: unknown) {
    return {
      ok: false,
      error: "run_gap_analysis_failed",
      message: error instanceof Error ? error.message : "Unknown error",
    };
  }
}
