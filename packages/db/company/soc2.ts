/**
 * SOC 2 evidence-automation company schema (F1-002 — AWS Read-Only Evidence
 * Connector, and the F1-DT00x policy/gap-analysis handlers that read it).
 *
 * Every table is prefixed `soc2_` and every row is `organization_id`-scoped
 * (the customer-org boundary from @nexus/organizations-and-teams). Config
 * snapshots are stored as REDACTED JSONB; evidence artifacts are normalized
 * rows so retrieval is deterministic (by control_id / resource_type) — no
 * vector store at MVP (see tech-stack reasoning in the task contract).
 *
 * Picked up by packages/db/migrate.ts via the `*_DDL` constant convention and
 * run (CREATE TABLE IF NOT EXISTS, idempotent) before web#build. No CHECK
 * constraints on free-form text columns per the task constraints.
 */
export const SOC2_DDL = `
-- One connected cloud/source-control account per (organization, provider).
CREATE TABLE IF NOT EXISTS soc2_connections (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  provider          text NOT NULL DEFAULT 'aws',
  status            text NOT NULL DEFAULT 'pending',
  display_name      text,
  role_arn          text,
  external_id       text NOT NULL,
  aws_account_id    text,
  regions           jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_verified_at  timestamptz,
  last_error        text,
  created_by        uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT soc2_connections_org_provider_unique UNIQUE (organization_id, provider)
);
CREATE INDEX IF NOT EXISTS idx_soc2_connections_org
  ON soc2_connections (organization_id, provider);

-- Chunked, resumable ingestion jobs: one AWS service per (connection, region)
-- so each Vercel invocation stays inside the function timeout.
CREATE TABLE IF NOT EXISTS soc2_ingestion_jobs (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  connection_id     uuid NOT NULL,
  service           text NOT NULL,
  region            text NOT NULL,
  status            text NOT NULL DEFAULT 'queued',
  attempts          integer NOT NULL DEFAULT 0,
  denied_api        text,
  iam_fix           text,
  error             text,
  enqueued_at       timestamptz NOT NULL DEFAULT now(),
  started_at        timestamptz,
  finished_at       timestamptz,
  CONSTRAINT soc2_ingestion_jobs_unique UNIQUE (connection_id, service, region)
);
CREATE INDEX IF NOT EXISTS idx_soc2_ingestion_jobs_org
  ON soc2_ingestion_jobs (organization_id, status);
CREATE INDEX IF NOT EXISTS idx_soc2_ingestion_jobs_conn
  ON soc2_ingestion_jobs (connection_id, enqueued_at DESC);

-- One redacted configuration snapshot per ingestion pass.
CREATE TABLE IF NOT EXISTS soc2_config_snapshots (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  connection_id     uuid NOT NULL,
  provider          text NOT NULL DEFAULT 'aws',
  redacted_config   jsonb NOT NULL DEFAULT '{}'::jsonb,
  summary           jsonb NOT NULL DEFAULT '{}'::jsonb,
  captured_at       timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_soc2_config_snapshots_org
  ON soc2_config_snapshots (organization_id, captured_at DESC);

-- Normalized evidence rows (deterministic retrieval by control_id/resource_type).
CREATE TABLE IF NOT EXISTS soc2_evidence_artifacts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  snapshot_id       uuid NOT NULL,
  connection_id     uuid,
  control_id        text,
  resource_type     text NOT NULL,
  resource_id       text,
  resource_arn      text,
  artifact_type     text NOT NULL,
  observed_value    jsonb NOT NULL DEFAULT '{}'::jsonb,
  summary           text,
  status            text NOT NULL DEFAULT 'observed',
  collected_at      timestamptz NOT NULL DEFAULT now(),
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_soc2_evidence_artifacts_snapshot
  ON soc2_evidence_artifacts (snapshot_id);
CREATE INDEX IF NOT EXISTS idx_soc2_evidence_artifacts_lookup
  ON soc2_evidence_artifacts (organization_id, control_id, resource_type);
`;
