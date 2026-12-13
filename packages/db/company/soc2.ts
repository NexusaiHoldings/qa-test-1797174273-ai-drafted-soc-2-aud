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

/**
 * soc2_policy_versions — one row per generated version of one of the 8 policies
 * (F1-005 Grounded Policy Drafting Workspace). `policy_key` is the stable
 * catalogue key (e.g. 'access_control'); `version_number` increments per policy
 * per org. `clauses` holds the parsed clause objects as JSONB (each with a
 * stable clause id, heading, body and the artifact ids it cites) so the reading
 * editor can render the document without a second round-trip, while the
 * normalized soc2_policy_citations table makes "which clause cites which
 * artifact" deterministically queryable for the evidence rail. A clause with
 * zero citations is `uncited`; a version with any uncited clause CANNOT be
 * approved. `status` is a free-form lifecycle label (draft / in_review /
 * approved / archived) — the customer never sees 'approved' until the operator
 * review console transitions it, so drafting here only ever sets 'draft' or,
 * on submit, 'in_review'.
 */
export const SOC2_POLICY_VERSIONS_DDL = `
CREATE TABLE IF NOT EXISTS soc2_policy_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  policy_key text NOT NULL,
  title text NOT NULL,
  version_number integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'draft',
  summary text,
  clauses jsonb NOT NULL DEFAULT '[]'::jsonb,
  clause_count integer NOT NULL DEFAULT 0,
  cited_clause_count integer NOT NULL DEFAULT 0,
  uncited_clause_count integer NOT NULL DEFAULT 0,
  citation_coverage numeric(5,4) NOT NULL DEFAULT 0,
  model text,
  generated_by uuid,
  submitted_at timestamptz,
  approved_by uuid,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT soc2_policy_versions_unique UNIQUE (organization_id, policy_key, version_number)
);
CREATE INDEX IF NOT EXISTS idx_soc2_policy_versions_latest
  ON soc2_policy_versions (organization_id, policy_key, version_number DESC);
`;

/**
 * soc2_policy_citations — the grounding ledger: every clause-to-artifact link.
 * One row per (version, clause, artifact). `control_id` records which control
 * the cited artifact satisfies; `snippet` is a short human label of the cited
 * evidence shown in the sticky evidence rail. This is what makes the drafting
 * "grounded" — a clause with no row here is uncited and blocks approval.
 */
export const SOC2_POLICY_CITATIONS_DDL = `
CREATE TABLE IF NOT EXISTS soc2_policy_citations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  version_id uuid NOT NULL,
  policy_key text NOT NULL,
  clause_id text NOT NULL,
  artifact_id uuid NOT NULL,
  control_id text,
  snippet text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT soc2_policy_citations_unique UNIQUE (version_id, clause_id, artifact_id)
);
CREATE INDEX IF NOT EXISTS idx_soc2_policy_citations_version
  ON soc2_policy_citations (organization_id, version_id);
CREATE INDEX IF NOT EXISTS idx_soc2_policy_citations_artifact
  ON soc2_policy_citations (organization_id, artifact_id);
`;

/**
 * soc2_policy_reviews — the operator review queue for policy approvals. When a
 * customer approves a draft, the version is NOT marked approved; instead it is
 * submitted here as 'open' and the version status moves to 'in_review'. A human
 * operator (review.ts, a separate feature) later transitions it, at which point
 * the version becomes 'approved' and the customer finally sees the badge. The
 * liability_assessor flags 'final policy approval' and 'any ready determination'
 * as human-in-loop-required, which is exactly what this queue enforces.
 */
export const SOC2_POLICY_REVIEWS_DDL = `
CREATE TABLE IF NOT EXISTS soc2_policy_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  version_id uuid NOT NULL,
  policy_key text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  submitted_by uuid,
  reason text,
  resolved_by uuid,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT soc2_policy_reviews_version_unique UNIQUE (organization_id, version_id)
);
CREATE INDEX IF NOT EXISTS idx_soc2_policy_reviews_open
  ON soc2_policy_reviews (organization_id, status, created_at DESC);
`;

/**
 * soc2_auditor_corrections — durable auditor-correction patterns recalled at
 * draft time. The CEO briefing asks for a "feedback loop where auditor
 * corrections are used to fine-tune the generation pipeline"; rather than a
 * fine-tune job, operator corrections are captured here (and mirrored into
 * @nexus/memory-and-knowledge) and injected into the drafting prompt so the next
 * draft already reflects them. `policy_key` NULL means the correction applies to
 * every policy; a set `control_id` scopes it to one control's clauses.
 */
export const SOC2_AUDITOR_CORRECTIONS_DDL = `
CREATE TABLE IF NOT EXISTS soc2_auditor_corrections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  policy_key text,
  control_id text,
  pattern text NOT NULL,
  guidance text,
  source text NOT NULL DEFAULT 'operator_review',
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_soc2_auditor_corrections_scope
  ON soc2_auditor_corrections (organization_id, policy_key);
`;

/**
 * soc2_gap_runs — one row per gap-analysis run (F1-006 — Gap Analysis &
 * Remediation Board). A run compares the org's current evidence against the SOC
 * 2 Trust Service Criteria (the seeded soc2_controls library) and produces a
 * hero `readiness_score` (0-100), per-control `soc2_gaps`, and prioritized
 * `soc2_remediation_tasks`. `control_counts` caches the pass/partial/fail tally
 * for the /gaps hero so the dashboard renders without a re-aggregation. The run
 * is the anchor the "what changed since last run" delta diffs against the prior
 * completed run for the same org.
 */
export const SOC2_GAP_RUNS_DDL = `
CREATE TABLE IF NOT EXISTS soc2_gap_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'running',
  readiness_score integer NOT NULL DEFAULT 0,
  controls_evaluated integer NOT NULL DEFAULT 0,
  pass_count integer NOT NULL DEFAULT 0,
  partial_count integer NOT NULL DEFAULT 0,
  fail_count integer NOT NULL DEFAULT 0,
  critical_count integer NOT NULL DEFAULT 0,
  task_count integer NOT NULL DEFAULT 0,
  evidence_count integer NOT NULL DEFAULT 0,
  summary text,
  model text,
  triggered_by uuid,
  trigger_source text NOT NULL DEFAULT 'manual',
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_soc2_gap_runs_latest
  ON soc2_gap_runs (organization_id, created_at DESC);
`;

/**
 * soc2_gaps — the per-control ledger a run produces. One row per evaluated
 * control. `status` is pass / partial / fail; `severity` is critical / high /
 * medium / low / none; `rationale` is a plain-English sentence a non-expert can
 * act on (the Vanta gripe: "difficult to navigate for someone who is not a
 * compliance expert"). `cited_artifacts` is the JSONB list of evidence artifact
 * references the verdict is grounded on, so every finding is auditable. `method`
 * records whether a deterministic rule or the score_control_gap judgment call
 * produced the verdict. `is_critical` is set by detect_critical_control_failure
 * (public S3 bucket, root without MFA) — these drive the red callout + the alert.
 */
export const SOC2_GAPS_DDL = `
CREATE TABLE IF NOT EXISTS soc2_gaps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  run_id uuid NOT NULL,
  control_id text NOT NULL,
  control_title text NOT NULL,
  status text NOT NULL DEFAULT 'fail',
  severity text NOT NULL DEFAULT 'medium',
  is_critical boolean NOT NULL DEFAULT false,
  rationale text NOT NULL,
  cited_artifacts jsonb NOT NULL DEFAULT '[]'::jsonb,
  evidence_count integer NOT NULL DEFAULT 0,
  method text NOT NULL DEFAULT 'deterministic',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT soc2_gaps_run_control_unique UNIQUE (run_id, control_id)
);
CREATE INDEX IF NOT EXISTS idx_soc2_gaps_run
  ON soc2_gaps (organization_id, run_id, severity);
`;

/**
 * soc2_remediation_tasks — the prioritized remediation board a run produces.
 * One row per fix a failing / partial control needs. `title` + `fix_steps` are
 * the actionable plan; `suggested_owner_user_id` / `suggested_owner_email` is an
 * org member resolved from @nexus/organizations-and-teams (org_members joined to
 * users) so the kanban card can show an owner avatar; `due_date` is derived from
 * severity (critical items are due sooner). `severity_bucket` (Critical / High /
 * Medium) is the kanban column. Tasks are regenerated per run but keyed so the
 * delta can diff a control's remediation state against the prior run.
 */
export const SOC2_REMEDIATION_TASKS_DDL = `
CREATE TABLE IF NOT EXISTS soc2_remediation_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  run_id uuid NOT NULL,
  gap_id uuid NOT NULL,
  control_id text NOT NULL,
  title text NOT NULL,
  fix_steps text NOT NULL,
  severity text NOT NULL DEFAULT 'medium',
  severity_bucket text NOT NULL DEFAULT 'Medium',
  status text NOT NULL DEFAULT 'open',
  is_critical boolean NOT NULL DEFAULT false,
  suggested_owner_user_id uuid,
  suggested_owner_email text,
  suggested_owner_role text,
  due_date date,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_soc2_remediation_tasks_run
  ON soc2_remediation_tasks (organization_id, run_id, sort_order);
`;
