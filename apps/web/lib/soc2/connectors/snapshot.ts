/**
 * Snapshot + evidence normalization.
 *
 * The ingestion worker produces a raw per-service config blob. This module:
 *   1. redacts secrets (redact.ts) and writes ONE `soc2_config_snapshots` row
 *      with the redacted JSONB + a lightweight summary;
 *   2. normalizes the findings into `soc2_evidence_artifacts` rows — one per
 *      observed resource — with (resource_arn, artifact_type, observed_value,
 *      collected_at) plus the control_id/resource_type that make retrieval
 *      deterministic for the policy-drafting and gap-analysis handlers.
 *
 * The snapshot row is written first (RETURNING its id); every evidence artifact
 * is then inserted against that id, so a snapshot always exists before anything
 * references it and retrieval stays deterministic by (snapshot_id, control_id).
 */
import type { Db } from "@nexus/identity-and-access";
import { redactSecrets } from "@/lib/soc2/redact";

/** A single observed resource the worker found for a service. */
export interface RawFinding {
  /** Service key (matches aws.ts AWS_SERVICE_CATALOG[].key). */
  service: string;
  resourceType: string;
  resourceId?: string | null;
  resourceArn?: string | null;
  /** CC control this observation attests to. */
  controlId?: string | null;
  /** Classifier, e.g. "iam_user_mfa", "s3_public_access_block". */
  artifactType: string;
  /** Arbitrary observed facts (will be redacted before persisting). */
  observed: Record<string, unknown>;
  /** Short human summary. */
  summary?: string | null;
  /** 'observed' (default) | 'pass' | 'fail' | 'partial'. */
  status?: string | null;
}

export interface RawSnapshotInput {
  organizationId: string;
  connectionId: string;
  provider?: string;
  /** The full raw config keyed by service (redacted before storage). */
  rawConfig: Record<string, unknown>;
  findings: RawFinding[];
}

export interface WriteSnapshotResult {
  snapshotId: string;
  artifactCount: number;
}

interface SnapshotIdRow {
  id: string;
}

/**
 * Build the summary object persisted alongside the redacted config: per-service
 * and pass/fail counts so the UI/timeline can render without re-scanning the
 * blob.
 */
function buildSummary(findings: readonly RawFinding[]): Record<string, unknown> {
  const byService: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  for (const f of findings) {
    byService[f.service] = (byService[f.service] ?? 0) + 1;
    const status = (f.status ?? "observed").toLowerCase();
    byStatus[status] = (byStatus[status] ?? 0) + 1;
  }
  return {
    totalFindings: findings.length,
    services: Object.keys(byService).sort(),
    byService,
    byStatus,
  };
}

/**
 * Redact, write the snapshot, and normalize every finding into an evidence
 * artifact row via the substrate `Db` adapter (pooled `pg`).
 */
export async function writeSnapshot(
  db: Db,
  input: RawSnapshotInput,
): Promise<WriteSnapshotResult> {
  const provider = input.provider ?? "aws";
  const redactedConfig = redactSecrets(input.rawConfig);
  const summary = buildSummary(input.findings);

  const snapshotRows = await db.query<SnapshotIdRow>(
    `INSERT INTO soc2_config_snapshots
       (organization_id, connection_id, provider, redacted_config, summary, captured_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, now())
     RETURNING id`,
    input.organizationId,
    input.connectionId,
    provider,
    JSON.stringify(redactedConfig),
    JSON.stringify(summary),
  );
  const snapshotId = snapshotRows[0]?.id;
  if (!snapshotId) {
    throw new Error("writeSnapshot: failed to persist snapshot row");
  }

  let artifactCount = 0;
  for (const finding of input.findings) {
    await writeArtifact(db, input, snapshotId, finding);
    artifactCount += 1;
  }

  return { snapshotId, artifactCount };
}

/** Insert a single normalized evidence artifact (observed value is redacted). */
async function writeArtifact(
  db: Db,
  input: RawSnapshotInput,
  snapshotId: string,
  finding: RawFinding,
): Promise<void> {
  const observed = redactSecrets(finding.observed ?? {});
  await db.execute(
    `INSERT INTO soc2_evidence_artifacts
       (organization_id, snapshot_id, connection_id, control_id, resource_type,
        resource_id, resource_arn, artifact_type, observed_value, summary, status, collected_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, now())`,
    input.organizationId,
    snapshotId,
    input.connectionId,
    finding.controlId ?? null,
    finding.resourceType,
    finding.resourceId ?? null,
    finding.resourceArn ?? null,
    finding.artifactType,
    JSON.stringify(observed),
    finding.summary ?? null,
    (finding.status ?? "observed").toLowerCase(),
  );
}

interface ArtifactRow {
  id: string;
  control_id: string | null;
  resource_type: string;
  resource_id: string | null;
  resource_arn: string | null;
  artifact_type: string;
  summary: string | null;
  status: string;
  collected_at: string;
}

export interface EvidenceArtifact {
  id: string;
  controlId: string | null;
  resourceType: string;
  resourceId: string | null;
  resourceArn: string | null;
  artifactType: string;
  summary: string | null;
  status: string;
  collectedAt: string;
}

/**
 * Deterministic retrieval of evidence for a snapshot, optionally filtered by
 * control id — the exact access path the policy-drafting handler relies on.
 */
export async function listEvidenceForSnapshot(
  db: Db,
  organizationId: string,
  snapshotId: string,
  controlId?: string,
): Promise<EvidenceArtifact[]> {
  const rows = controlId
    ? await db.query<ArtifactRow>(
        `SELECT id, control_id, resource_type, resource_id, resource_arn,
                artifact_type, summary, status, collected_at
           FROM soc2_evidence_artifacts
          WHERE organization_id = $1 AND snapshot_id = $2 AND control_id = $3
          ORDER BY resource_type ASC, collected_at ASC`,
        organizationId,
        snapshotId,
        controlId,
      )
    : await db.query<ArtifactRow>(
        `SELECT id, control_id, resource_type, resource_id, resource_arn,
                artifact_type, summary, status, collected_at
           FROM soc2_evidence_artifacts
          WHERE organization_id = $1 AND snapshot_id = $2
          ORDER BY resource_type ASC, collected_at ASC`,
        organizationId,
        snapshotId,
      );

  return rows.map((r) => ({
    id: r.id,
    controlId: r.control_id,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    resourceArn: r.resource_arn,
    artifactType: r.artifact_type,
    summary: r.summary,
    status: r.status,
    collectedAt: r.collected_at,
  }));
}

/** Most-recent snapshot id for an org (for the latest-evidence read path). */
export async function latestSnapshotId(
  db: Db,
  organizationId: string,
): Promise<string | null> {
  const rows = await db.query<SnapshotIdRow>(
    `SELECT id FROM soc2_config_snapshots
      WHERE organization_id = $1
      ORDER BY captured_at DESC
      LIMIT 1`,
    organizationId,
  );
  return rows[0]?.id ?? null;
}
