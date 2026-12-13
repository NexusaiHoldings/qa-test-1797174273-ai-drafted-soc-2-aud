/**
 * SOC 2 company schema (F1-004 — Control Library & Evidence Mapper).
 *
 * Company-owned tables for the SOC 2 compliance domain. Every row that belongs
 * to a customer is `organization_id`-scoped; the control LIBRARY itself
 * (`soc2_controls`) is shared reference data — the SOC 2 Common Criteria are
 * identical for every customer, so the library is seeded once and read by all
 * orgs.
 *
 * Picked up by packages/db/migrate.ts via the *_DDL constant convention — every
 * table this domain's code (apps/web/lib/soc2/*, apps/web/app/(soc2)/*) queries
 * MUST have its CREATE TABLE IF NOT EXISTS here or the TABLE-REF gate fails the
 * build. Tables queried but owned by legos (organizations, org_members) live in
 * their lego schema and are intentionally NOT re-declared here.
 */

/**
 * soc2_controls — the seeded SOC 2 Common-Criteria control library. Shared
 * reference data (not org-scoped). `control_id` is the canonical CC identifier
 * (e.g. 'CC6.1'); `artifact_types` lists the evidence resource_types that
 * satisfy the control so the mapper can score candidates deterministically.
 */
export const SOC2_CONTROLS_DDL = `
CREATE TABLE IF NOT EXISTS soc2_controls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  control_id text UNIQUE NOT NULL,
  title text NOT NULL,
  category text NOT NULL DEFAULT 'common_criteria',
  intent text NOT NULL,
  auditor_expectations text NOT NULL,
  artifact_types jsonb NOT NULL DEFAULT '[]'::jsonb,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_soc2_controls_sort ON soc2_controls (sort_order, control_id);
`;

/**
 * soc2_evidence_artifacts — normalized, deterministically-retrievable evidence
 * rows collected from a customer's connected AWS / GitHub accounts. One row per
 * observed resource fact (an ARN, an observed value, a collection timestamp).
 * `control_id` is nullable: it is set once the mapper associates the artifact
 * with a control, left NULL for raw/ambiguous artifacts awaiting mapping.
 */
export const SOC2_EVIDENCE_ARTIFACTS_DDL = `
CREATE TABLE IF NOT EXISTS soc2_evidence_artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  connection_id uuid,
  provider text NOT NULL DEFAULT 'aws',
  control_id text,
  resource_type text NOT NULL,
  resource_arn text,
  resource_id text,
  observed_value jsonb NOT NULL DEFAULT '{}'::jsonb,
  summary text,
  confidence numeric(4,3),
  collected_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_soc2_evidence_org
  ON soc2_evidence_artifacts (organization_id, control_id);
CREATE INDEX IF NOT EXISTS idx_soc2_evidence_org_resource
  ON soc2_evidence_artifacts (organization_id, resource_type);
`;

/**
 * soc2_control_mappings — a scored association between one evidence artifact and
 * one control. `confidence` is 0-1; `status` is proposed/confirmed/rejected;
 * `method` records whether a deterministic rule or the map_control_evidence
 * agent tool produced the mapping. Mappings under the 0.7 confidence floor are
 * routed to the operator review queue (see soc2_review_queue) for sign-off.
 */
export const SOC2_CONTROL_MAPPINGS_DDL = `
CREATE TABLE IF NOT EXISTS soc2_control_mappings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  control_id text NOT NULL,
  artifact_id uuid NOT NULL,
  confidence numeric(4,3) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'proposed',
  method text NOT NULL DEFAULT 'deterministic',
  rationale text,
  reviewed_by uuid,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT soc2_control_mappings_unique UNIQUE (organization_id, control_id, artifact_id)
);
CREATE INDEX IF NOT EXISTS idx_soc2_mappings_org_control
  ON soc2_control_mappings (organization_id, control_id, status);
CREATE INDEX IF NOT EXISTS idx_soc2_mappings_artifact
  ON soc2_control_mappings (organization_id, artifact_id);
`;

/**
 * soc2_review_queue — the operator review console's work list. Low-confidence
 * mappings (liability_assessor: 'control-to-evidence mapping sign-off') land
 * here as 'open' items until a human confirms or rejects them.
 */
export const SOC2_REVIEW_QUEUE_DDL = `
CREATE TABLE IF NOT EXISTS soc2_review_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  item_type text NOT NULL DEFAULT 'control_mapping',
  mapping_id uuid,
  control_id text,
  artifact_id uuid,
  reason text NOT NULL,
  confidence numeric(4,3),
  status text NOT NULL DEFAULT 'open',
  resolved_by uuid,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT soc2_review_queue_mapping_unique UNIQUE (organization_id, mapping_id)
);
CREATE INDEX IF NOT EXISTS idx_soc2_review_queue_open
  ON soc2_review_queue (organization_id, status, created_at DESC);
`;
