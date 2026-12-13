import type { HandlerContext, HandlerResult } from "@nexus/identity-and-access";

type Args = {
  organizationId?: unknown;
  triggeredBy?: unknown;
  reason?: unknown;
};

type UUID = string;

type OrgControl = {
  control_id: string;
  title: string | null;
  description: string | null;
};

type EvidenceSummary = {
  control_id: string;
  evidence_count: number;
};

type GapRow = {
  id: UUID;
  control_id: string;
  status: "pass" | "gap";
  severity: "low" | "medium" | "high";
  rationale: string;
};

const UUID_V4ish_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function safeNowIso(): string {
  return new Date().toISOString();
}

function parseArgs(args: Args): {
  organizationId: UUID;
  triggeredBy: string;
  reason: string;
} {
  const organizationId = asString(args.organizationId);
  if (!organizationId || !UUID_V4ish_REGEX.test(organizationId)) {
    throw new Error("Invalid or missing organizationId (UUID expected).");
  }

  const triggeredBy = asString(args.triggeredBy) ?? "manual";
  const reason = asString(args.reason) ?? "Gap analysis requested";

  return { organizationId, triggeredBy, reason };
}

function makeId(): UUID {
  // runtime-safe UUID generation without extra deps
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  // fallback, still deterministic enough for local tool execution
  const template = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx";
  return template.replace(/[xy]/g, (char: string) => {
    const r = Math.floor(Math.random() * 16);
    const v = char === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function getDbFromContext(
  ctx: HandlerContext,
): { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount?: number }> } {
  const maybeDb = (ctx as unknown as { db?: unknown }).db as
    | { query?: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount?: number }> }
    | undefined;

  if (!maybeDb || typeof maybeDb.query !== "function") {
    throw new Error("Database client not available in handler context.");
  }

  return {
    query: maybeDb.query.bind(maybeDb),
  };
}

function toControlRows(rows: unknown[]): OrgControl[] {
  return rows.map((row: unknown) => {
    const r = row as Record<string, unknown>;
    return {
      control_id: String(r.control_id ?? ""),
      title: (r.title as string | null) ?? null,
      description: (r.description as string | null) ?? null,
    };
  });
}

function toEvidenceMap(rows: unknown[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of rows) {
    const r = row as Record<string, unknown>;
    const controlId = String(r.control_id ?? "");
    const countRaw = Number(r.evidence_count ?? 0);
    map.set(controlId, Number.isFinite(countRaw) ? countRaw : 0);
  }
  return map;
}

function evaluateGap(control: OrgControl, evidenceCount: number): Omit<GapRow, "id"> {
  const hasEvidence = evidenceCount > 0;
  const status: "pass" | "gap" = hasEvidence ? "pass" : "gap";
  const severity: "low" | "medium" | "high" = hasEvidence ? "low" : "high";
  const rationale = hasEvidence
    ? `Control has ${evidenceCount} linked evidence artifact(s).`
    : `No evidence artifacts linked to control ${control.control_id}.`;

  return {
    control_id: control.control_id,
    status,
    severity,
    rationale,
  };
}

export async function handleRunGapAnalysis(
  ctx: HandlerContext,
  args: Args,
): Promise<HandlerResult> {
  const startedAt = safeNowIso();
  try {
    const { organizationId, triggeredBy, reason } = parseArgs(args);
    const db = getDbFromContext(ctx);

    const runId = makeId();
    const initiatedByUserId =
      asString((ctx as unknown as { userId?: unknown }).userId) ??
      asString((ctx as unknown as { actorId?: unknown }).actorId) ??
      null;

    await db.query(
      `
      INSERT INTO soc2_gap_runs (
        id,
        organization_id,
        status,
        triggered_by,
        reason,
        initiated_by_user_id,
        started_at,
        created_at,
        updated_at
      )
      VALUES ($1, $2, 'running', $3, $4, $5, NOW(), NOW(), NOW())
      `,
      [runId, organizationId, triggeredBy, reason, initiatedByUserId],
    );

    const controlsRes = await db.query(
      `
      SELECT
        c.id AS control_id,
        c.title,
        c.description
      FROM soc2_controls c
      WHERE c.organization_id = $1
      ORDER BY c.id ASC
      `,
      [organizationId],
    );

    const controls = toControlRows(controlsRes.rows);

    if (controls.length === 0) {
      await db.query(
        `
        UPDATE soc2_gap_runs
        SET
          status = 'completed',
          completed_at = NOW(),
          total_controls = 0,
          pass_count = 0,
          gap_count = 0,
          updated_at = NOW()
        WHERE id = $1
        `,
        [runId],
      );

      return {
        ok: true,
        data: {
          runId,
          organizationId,
          totalControls: 0,
          passCount: 0,
          gapCount: 0,
          taskCount: 0,
          startedAt,
          completedAt: safeNowIso(),
        },
      } as HandlerResult;
    }

    const controlIds = controls.map((c: OrgControl) => c.control_id);

    const evidenceRes = await db.query(
      `
      SELECT
        ea.control_id,
        COUNT(*)::int AS evidence_count
      FROM soc2_evidence_artifacts ea
      WHERE ea.organization_id = $1
        AND ea.control_id = ANY($2::text[])
      GROUP BY ea.control_id
      `,
      [organizationId, controlIds],
    );

    const evidenceMap = toEvidenceMap(evidenceRes.rows);

    const gapRows: GapRow[] = controls.map((control: OrgControl) => {
      const evaluated = evaluateGap(control, evidenceMap.get(control.control_id) ?? 0);
      return { id: makeId(), ...evaluated };
    });

    for (const gap of gapRows) {
      await db.query(
        `
        INSERT INTO soc2_gaps (
          id,
          organization_id,
          gap_run_id,
          control_id,
          status,
          severity,
          rationale,
          created_at,
          updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
        `,
        [gap.id, organizationId, runId, gap.control_id, gap.status, gap.severity, gap.rationale],
      );

      if (gap.status === "gap") {
        const taskId = makeId();
        await db.query(
          `
          INSERT INTO soc2_remediation_tasks (
            id,
            organization_id,
            gap_run_id,
            gap_id,
            control_id,
            title,
            status,
            priority,
            created_at,
            updated_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, NOW(), NOW())
          `,
          [
            taskId,
            organizationId,
            runId,
            gap.id,
            gap.control_id,
            `Add evidence coverage for control ${gap.control_id}`,
            gap.severity === "high" ? "high" : "medium",
          ],
        );
      }
    }

    const passCount = gapRows.filter((g: GapRow) => g.status === "pass").length;
    const gapCount = gapRows.length - passCount;

    await db.query(
      `
      UPDATE soc2_gap_runs
      SET
        status = 'completed',
        completed_at = NOW(),
        total_controls = $2,
        pass_count = $3,
        gap_count = $4,
        updated_at = NOW()
      WHERE id = $1
      `,
      [runId, gapRows.length, passCount, gapCount],
    );

    return {
      ok: true,
      data: {
        runId,
        organizationId,
        totalControls: gapRows.length,
        passCount,
        gapCount,
        taskCount: gapCount,
        startedAt,
        completedAt: safeNowIso(),
      },
    } as HandlerResult;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Unknown error in run_gap_analysis";
    return {
      ok: false,
      error: {
        code: "run_gap_analysis_failed",
        message,
      },
    } as HandlerResult;
  }
}
