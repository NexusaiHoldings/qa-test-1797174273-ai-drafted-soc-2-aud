import type { HandlerContext, HandlerResult } from "@nexus/identity-and-access";

type Args = {
  organization_id?: unknown;
  policy_type?: unknown;
  confirmed?: unknown;
  actor_user_id?: unknown;
};

type SnapshotRow = {
  id: string;
  organization_id: string;
  snapshot_json: unknown;
};

type ArtifactRow = {
  id: string;
  control_id: string | null;
  resource_type: string;
  resource_id: string | null;
  title: string | null;
  summary: string | null;
  evidence_json: unknown;
  captured_at: string | null;
};

type Clause = {
  clause_id: string;
  title: string;
  body: string;
  citations: Array<{
    artifact_id: string;
    resource_type: string;
    resource_id: string | null;
    control_id: string | null;
    title: string | null;
  }>;
};

type PolicyDocument = {
  policy_type: string;
  generated_at: string;
  organization_id: string;
  source_snapshot_id: string;
  clauses: Clause[];
};

type DbLike = {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
};

function toNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed: string = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseBoolean(value: unknown): boolean {
  return value === true || value === "true" || value === 1 || value === "1";
}

function getDbFromContext(ctx: HandlerContext): DbLike {
  const candidate: unknown = (ctx as { db?: unknown }).db;
  if (
    candidate &&
    typeof candidate === "object" &&
    "query" in candidate &&
    typeof (candidate as { query: unknown }).query === "function"
  ) {
    return candidate as DbLike;
  }
  throw new Error("DB client missing from handler context");
}

function buildClauseBody(policyType: string, index: number, artifact: ArtifactRow): string {
  const heading: string = artifact.title ?? `${artifact.resource_type} control evidence`;
  const summary: string =
    artifact.summary ??
    `Configuration evidence from ${artifact.resource_type}${
      artifact.resource_id ? ` (${artifact.resource_id})` : ""
    }.`;
  return `(${policyType.toUpperCase()}-${index + 1}) ${heading}: ${summary}`;
}

function buildPolicyDocument(
  policyType: string,
  organizationId: string,
  snapshotId: string,
  artifacts: ArtifactRow[],
): PolicyDocument {
  const now: string = new Date().toISOString();
  const clauses: Clause[] = artifacts.slice(0, 25).map((artifact: ArtifactRow, index: number) => ({
    clause_id: crypto.randomUUID(),
    title: artifact.title ?? `Clause ${index + 1}`,
    body: buildClauseBody(policyType, index, artifact),
    citations: [
      {
        artifact_id: artifact.id,
        resource_type: artifact.resource_type,
        resource_id: artifact.resource_id,
        control_id: artifact.control_id,
        title: artifact.title,
      },
    ],
  }));

  if (clauses.length === 0) {
    clauses.push({
      clause_id: crypto.randomUUID(),
      title: `${policyType.toUpperCase()} policy baseline`,
      body: `No normalized artifacts were available at generation time. This draft includes baseline language and requires reviewer expansion.`,
      citations: [],
    });
  }

  return {
    policy_type: policyType,
    generated_at: now,
    organization_id: organizationId,
    source_snapshot_id: snapshotId,
    clauses,
  };
}

export async function handleDraftPolicyFromSnapshot(
  ctx: HandlerContext,
  args: Args,
): Promise<HandlerResult> {
  try {
    const organizationId: string | null = toNonEmptyString(args.organization_id);
    const policyType: string | null = toNonEmptyString(args.policy_type);
    const confirmed: boolean = parseBoolean(args.confirmed);
    const actorUserId: string | null = toNonEmptyString(args.actor_user_id);

    if (!organizationId || !policyType) {
      return {
        ok: false,
        error: "invalid_args",
        message: "organization_id and policy_type are required",
      } as HandlerResult;
    }

    if (!confirmed) {
      return {
        ok: false,
        error: "confirmation_required",
        message: "This mutation requires explicit confirmation",
        autonomy: "confirm",
      } as HandlerResult;
    }

    const db: DbLike = getDbFromContext(ctx);

    const snapshotRes = await db.query(
      `
      SELECT id, organization_id, snapshot_json
      FROM soc2_snapshots
      WHERE organization_id = $1
      ORDER BY created_at DESC
      LIMIT 1
      `,
      [organizationId],
    );

    if (snapshotRes.rows.length === 0) {
      return {
        ok: false,
        error: "no_snapshot",
        message: "No snapshot found for organization",
      } as HandlerResult;
    }

    const snapshot: SnapshotRow = snapshotRes.rows[0] as unknown as SnapshotRow;

    const artifactsRes = await db.query(
      `
      SELECT
        id,
        control_id,
        resource_type,
        resource_id,
        title,
        summary,
        evidence_json,
        captured_at
      FROM soc2_evidence_artifacts
      WHERE organization_id = $1
      ORDER BY captured_at DESC NULLS LAST, created_at DESC
      LIMIT 100
      `,
      [organizationId],
    );

    const artifacts: ArtifactRow[] = artifactsRes.rows as unknown as ArtifactRow[];
    const policyDocument: PolicyDocument = buildPolicyDocument(
      policyType,
      organizationId,
      snapshot.id,
      artifacts,
    );

    const versionId: string = crypto.randomUUID();

    await db.query(
      `
      INSERT INTO soc2_policy_versions (
        id,
        organization_id,
        policy_type,
        status,
        source_snapshot_id,
        document_json,
        created_by,
        created_at,
        updated_at
      ) VALUES ($1, $2, $3, 'draft', $4, $5::jsonb, $6, NOW(), NOW())
      `,
      [
        versionId,
        organizationId,
        policyType,
        snapshot.id,
        JSON.stringify(policyDocument),
        actorUserId,
      ],
    );

    return {
      ok: true,
      autonomy: "confirm",
      data: {
        policy_version_id: versionId,
        organization_id: organizationId,
        policy_type: policyType,
        status: "draft",
        source_snapshot_id: snapshot.id,
        clause_count: policyDocument.clauses.length,
      },
    } as HandlerResult;
  } catch (error: unknown) {
    const message: string = error instanceof Error ? error.message : "Unknown error";
    return {
      ok: false,
      error: "draft_policy_failed",
      message,
    } as HandlerResult;
  }
}
