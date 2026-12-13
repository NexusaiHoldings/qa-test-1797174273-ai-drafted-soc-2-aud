/**
 * run_gap_analysis — company-local agent tool (CTO-declared new_domain_tool,
 * csuite-agent-capability-composition-001 Phase B).
 *
 * Mutation-class, confirm-gated. The runtime approves the action, queues it in
 * its runtime_approved_actions ledger, and the app-pull half of the
 * cross-boundary mutation bridge (apps/web/app/api/cron/approved-actions) polls
 * the ledger and invokes THIS handler against the company's own runtime. A full
 * gap run is executed for one org: every SOC 2 Common-Criteria control is scored
 * against the evidence artifacts collected by the org's latest config snapshot,
 * controls that fall short of their required evidence coverage become gaps, and
 * each open gap gets a remediation task prioritized by severity. The handler
 * returns the gap-run header plus the gaps and remediation-tasks rows it
 * produced; the bridge persists them to soc2_gap_runs / soc2_gaps /
 * soc2_remediation_tasks from the returned payload, keeping this handler free of
 * cross-boundary DB coupling (same contract the sibling draft_policy tool uses).
 *
 * Determinism is the hallucination control the design mandates: the same
 * (controls, evidence) input always yields the same gaps, severities and tasks —
 * no sampling, no vector store — so a weekly-cron re-scan diff is meaningful and
 * every "audit-ready" signal remains gated on a human readiness attestation.
 *
 * Trigger provenance (manual run from /gaps vs. the weekly re-scan cron firing
 * after material drift) is threaded through so the operator review console can
 * tell an on-demand run from an automated one.
 */

import type { HandlerContext, HandlerResult } from "@nexus/identity-and-access";
import { createHash, randomUUID } from "node:crypto";

type Args = Record<string, unknown>;

type Severity = "high" | "medium" | "low";
type GapStatus = "open" | "partial";

/** A SOC 2 Common-Criteria control the gap run scores. */
interface ControlDef {
  readonly code: string;
  readonly title: string;
  readonly category: string;
  /** Snapshot resource_types whose artifacts constitute evidence for this control. */
  readonly resourceTypes: readonly string[];
  /** Minimum distinct evidence artifacts required for the control to be satisfied. */
  readonly requiredEvidence: number;
  /** Inherent criticality — caps the severity a gap on this control can reach. */
  readonly weight: Severity;
}

/** One normalized evidence artifact row from the org's latest snapshot. */
interface EvidenceInput {
  readonly id: string;
  readonly controlCode: string | null;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly summary: string | null;
}

/** A control that failed its evidence bar — one soc2_gaps row. */
interface GapFinding {
  readonly id: string;
  readonly controlCode: string;
  readonly title: string;
  readonly category: string;
  readonly severity: Severity;
  readonly status: GapStatus;
  readonly evidenceCount: number;
  readonly requiredEvidence: number;
  readonly matchedEvidenceIds: readonly string[];
  readonly recommendation: string;
}

/** A remediation task opened for an open/partial gap — one soc2_remediation_tasks row. */
interface RemediationTask {
  readonly id: string;
  readonly gapId: string;
  readonly controlCode: string;
  readonly title: string;
  readonly priority: Severity;
  readonly status: "open";
  readonly dueInDays: number;
}

interface ValidatedArgs {
  readonly organizationId: string;
  readonly trigger: string;
  readonly reason: string;
  readonly requestedBy: string | null;
  readonly snapshotId: string | null;
  readonly controls: readonly ControlDef[];
  readonly evidence: readonly EvidenceInput[];
}

/**
 * Default SOC 2 Common-Criteria control catalog. Used when the approved action
 * carries no explicit control set, so a gap run always produces a meaningful
 * result instead of scanning zero controls. Each control names the snapshot
 * resource_types that ground it and the number of distinct artifacts required
 * before the control is considered satisfied.
 */
const DEFAULT_CONTROLS: readonly ControlDef[] = [
  {
    code: "CC1.1",
    title: "Control Environment & Governance",
    category: "Control Environment",
    resourceTypes: ["iam_policy", "iam_role", "organization"],
    requiredEvidence: 1,
    weight: "medium",
  },
  {
    code: "CC6.1",
    title: "Logical Access — Least Privilege",
    category: "Logical & Physical Access Controls",
    resourceTypes: ["iam_policy", "iam_role", "iam_user"],
    requiredEvidence: 2,
    weight: "high",
  },
  {
    code: "CC6.2",
    title: "Multi-Factor Authentication",
    category: "Logical & Physical Access Controls",
    resourceTypes: ["iam_user", "iam_mfa_device", "account_password_policy"],
    requiredEvidence: 1,
    weight: "high",
  },
  {
    code: "CC6.3",
    title: "Timely Access Deprovisioning",
    category: "Logical & Physical Access Controls",
    resourceTypes: ["iam_user", "iam_access_key"],
    requiredEvidence: 1,
    weight: "medium",
  },
  {
    code: "CC6.6",
    title: "Encryption of Data at Rest & in Transit",
    category: "Logical & Physical Access Controls",
    resourceTypes: ["s3_bucket", "kms_key", "rds_instance", "ebs_volume"],
    requiredEvidence: 2,
    weight: "high",
  },
  {
    code: "CC7.2",
    title: "Security Event Logging & Monitoring",
    category: "System Operations",
    resourceTypes: ["cloudtrail_trail", "config_recorder", "log_group"],
    requiredEvidence: 2,
    weight: "high",
  },
  {
    code: "CC7.3",
    title: "Incident Detection",
    category: "System Operations",
    resourceTypes: ["cloudtrail_trail", "log_group", "config_rule"],
    requiredEvidence: 1,
    weight: "medium",
  },
  {
    code: "CC8.1",
    title: "Change Authorization & Review",
    category: "Change Management",
    resourceTypes: ["github_repo", "github_branch_protection", "ci_pipeline"],
    requiredEvidence: 1,
    weight: "medium",
  },
  {
    code: "CC4.1",
    title: "Ongoing Control Monitoring",
    category: "Monitoring Activities",
    resourceTypes: ["config_recorder", "cloudtrail_trail", "log_group"],
    requiredEvidence: 1,
    weight: "low",
  },
];

const SEVERITY_RANK: Readonly<Record<Severity, number>> = { high: 3, medium: 2, low: 1 };
const DUE_IN_DAYS: Readonly<Record<Severity, number>> = { high: 7, medium: 30, low: 90 };

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed: string = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Read a string field under any of the provided snake/camel-case keys. */
function readField(row: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const found: string | null = asNonEmptyString(row[key]);
    if (found) return found;
  }
  return null;
}

function readPositiveInt(value: unknown, fallback: number): number {
  const parsed: number = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function isSeverity(value: string | null): value is Severity {
  return value === "high" || value === "medium" || value === "low";
}

/** The lower (less severe) of two severities — used to cap a gap by control weight. */
function capSeverity(a: Severity, b: Severity): Severity {
  return SEVERITY_RANK[a] <= SEVERITY_RANK[b] ? a : b;
}

/**
 * Normalize caller-supplied controls. Rows missing a code are dropped; resource
 * types and thresholds fall back to sane defaults so a partial control row never
 * crashes the run. When the caller supplies nothing usable, the default SOC 2
 * catalog is used instead.
 */
function normalizeControls(raw: unknown): readonly ControlDef[] {
  if (!Array.isArray(raw)) return DEFAULT_CONTROLS;

  const controls: ControlDef[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const code: string | null = readField(row, ["code", "control_code", "controlCode", "id"]);
    if (!code) continue;

    const resourceTypesRaw = row.resource_types ?? row.resourceTypes;
    const resourceTypes: string[] = Array.isArray(resourceTypesRaw)
      ? resourceTypesRaw.map((t) => asNonEmptyString(t)).filter((t): t is string => t !== null)
      : [];
    const weightRaw: string | null = readField(row, ["weight", "criticality"]);

    controls.push({
      code,
      title: readField(row, ["title", "name"]) ?? code,
      category: readField(row, ["category", "domain"]) ?? "Common Criteria",
      resourceTypes,
      requiredEvidence: readPositiveInt(row.required_evidence ?? row.requiredEvidence, 1),
      weight: isSeverity(weightRaw) ? weightRaw : "medium",
    });
  }

  return controls.length > 0 ? controls : DEFAULT_CONTROLS;
}

/**
 * Normalize the evidence artifacts the bridge passes in. Rows carrying neither a
 * control code nor a resource type have no grounding value and are dropped so
 * they can never masquerade as coverage.
 */
function normalizeEvidence(raw: unknown): readonly EvidenceInput[] {
  if (!Array.isArray(raw)) return [];

  const evidence: EvidenceInput[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    const controlCode: string | null = readField(row, ["control_code", "controlCode", "control_id", "controlId"]);
    const resourceType: string | null = readField(row, ["resource_type", "resourceType"]);
    if (!controlCode && !resourceType) continue;

    evidence.push({
      id: readField(row, ["id", "artifact_id", "artifactId"]) ?? randomUUID(),
      controlCode,
      resourceType: resourceType ?? "unknown",
      resourceId: readField(row, ["resource_id", "resourceId"]),
      summary: readField(row, ["summary", "description", "detail"]),
    });
  }
  return evidence;
}

function validateArgs(args: Args): ValidatedArgs {
  const organizationId: string | null = readField(args, ["organization_id", "organizationId", "org_id", "orgId"]);
  if (!organizationId) {
    throw new Error("invalid_arguments: organization_id is required");
  }

  return {
    organizationId,
    trigger: readField(args, ["trigger", "source"]) ?? "manual",
    reason: readField(args, ["reason", "note"]) ?? "gap_analysis_requested",
    requestedBy: readField(args, ["requested_by", "requestedBy", "actor_user_id", "userId"]),
    snapshotId: readField(args, ["snapshot_id", "snapshotId"]),
    controls: normalizeControls(args.controls ?? args.control_catalog ?? args.controlCatalog),
    evidence: normalizeEvidence(args.evidence ?? args.evidence_artifacts ?? args.evidenceArtifacts ?? args.artifacts),
  };
}

/**
 * Deterministic coverage: an artifact covers a control when it attests to the
 * control's code OR describes one of the control's named resource types. Returns
 * the distinct artifact ids that count as evidence for the control.
 */
function matchEvidence(control: ControlDef, evidence: readonly EvidenceInput[]): string[] {
  const resourceTypes = new Set<string>(control.resourceTypes.map((t) => t.toLowerCase()));
  const matched = new Set<string>();

  for (const artifact of evidence) {
    const codeMatch: boolean =
      artifact.controlCode !== null && artifact.controlCode.toUpperCase() === control.code.toUpperCase();
    const resourceMatch: boolean = resourceTypes.has(artifact.resourceType.toLowerCase());
    if (codeMatch || resourceMatch) {
      matched.add(artifact.id);
    }
  }
  return [...matched];
}

function recommendFor(control: ControlDef, evidenceCount: number): string {
  const need: number = Math.max(control.requiredEvidence - evidenceCount, 1);
  const types: string = control.resourceTypes.length > 0 ? control.resourceTypes.join(", ") : "relevant resources";
  return (
    `Collect ${need} more evidence artifact(s) for ${control.code} (${control.title}) ` +
    `from the latest snapshot — expected resource types: ${types}. ` +
    `This control currently has ${evidenceCount}/${control.requiredEvidence} required artifacts.`
  );
}

/** Score one control into a gap finding, or null when the control is satisfied. */
function evaluateControl(control: ControlDef, evidence: readonly EvidenceInput[]): GapFinding | null {
  const matchedEvidenceIds: string[] = matchEvidence(control, evidence);
  const evidenceCount: number = matchedEvidenceIds.length;
  if (evidenceCount >= control.requiredEvidence) {
    return null; // satisfied — not a gap
  }

  const deficit: Severity = evidenceCount === 0 ? "high" : "medium";
  const severity: Severity = capSeverity(deficit, control.weight);
  const status: GapStatus = evidenceCount === 0 ? "open" : "partial";

  return {
    id: randomUUID(),
    controlCode: control.code,
    title: control.title,
    category: control.category,
    severity,
    status,
    evidenceCount,
    requiredEvidence: control.requiredEvidence,
    matchedEvidenceIds,
    recommendation: recommendFor(control, evidenceCount),
  };
}

function buildRemediationTask(gap: GapFinding): RemediationTask {
  return {
    id: randomUUID(),
    gapId: gap.id,
    controlCode: gap.controlCode,
    title: `Remediate ${gap.controlCode}: ${gap.title}`,
    priority: gap.severity,
    status: "open",
    dueInDays: DUE_IN_DAYS[gap.severity],
  };
}

/** Stable hash over the citable substance of the run — lets the bridge dedupe
 * identical re-scans and the cron diff two runs. */
function computeContentHash(organizationId: string, gaps: readonly GapFinding[]): string {
  const canonical = {
    organizationId,
    gaps: gaps
      .map((g) => ({
        control: g.controlCode,
        severity: g.severity,
        status: g.status,
        evidence: [...g.matchedEvidenceIds].sort(),
      }))
      .sort((a, b) => a.control.localeCompare(b.control)),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function countBySeverity(gaps: readonly GapFinding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { high: 0, medium: 0, low: 0 };
  for (const gap of gaps) counts[gap.severity] += 1;
  return counts;
}

/**
 * Handler entry point. Signature matches the lego handler shape the bridge
 * dispatch expects: `(ctx, args) => Promise<HandlerResult>`.
 */
export async function handleRunGapAnalysis(ctx: HandlerContext, args: Args): Promise<HandlerResult> {
  let parsed: ValidatedArgs;
  try {
    parsed = validateArgs(args);
  } catch (error: unknown) {
    const message: string = error instanceof Error ? error.message : "invalid_arguments";
    return { status: 400, body: message };
  }

  try {
    const runId: string = randomUUID();
    const now: string = new Date().toISOString();

    const gaps: GapFinding[] = parsed.controls
      .map((control) => evaluateControl(control, parsed.evidence))
      .filter((gap): gap is GapFinding => gap !== null);

    const remediationTasks: RemediationTask[] = gaps.map((gap) => buildRemediationTask(gap));

    const severityCounts: Record<Severity, number> = countBySeverity(gaps);
    const contentHash: string = computeContentHash(parsed.organizationId, gaps);

    // Serialized rows use snake_case column names matching the gap-run, gaps
    // and remediation-task tables, so the bridge persists them without remapping.
    const gapRun = {
      id: runId,
      organization_id: parsed.organizationId,
      status: "completed" as const,
      trigger: parsed.trigger,
      reason: parsed.reason,
      requested_by: parsed.requestedBy,
      snapshot_id: parsed.snapshotId,
      started_at: now,
      completed_at: now,
      controls_scanned: parsed.controls.length,
      gaps_found: gaps.length,
      tasks_created: remediationTasks.length,
      content_hash: contentHash,
      summary: {
        controls_scanned: parsed.controls.length,
        controls_satisfied: parsed.controls.length - gaps.length,
        gaps_found: gaps.length,
        tasks_created: remediationTasks.length,
        severity_breakdown: severityCounts,
        evidence_artifacts_considered: parsed.evidence.length,
      },
    };

    const gapRows = gaps.map((gap) => ({
      id: gap.id,
      organization_id: parsed.organizationId,
      run_id: runId,
      control_code: gap.controlCode,
      title: gap.title,
      category: gap.category,
      severity: gap.severity,
      status: gap.status,
      evidence_count: gap.evidenceCount,
      required_evidence: gap.requiredEvidence,
      matched_evidence_ids: gap.matchedEvidenceIds,
      recommendation: gap.recommendation,
    }));

    const taskRows = remediationTasks.map((task) => ({
      id: task.id,
      organization_id: parsed.organizationId,
      run_id: runId,
      gap_id: task.gapId,
      control_code: task.controlCode,
      title: task.title,
      priority: task.priority,
      status: task.status,
      due_in_days: task.dueInDays,
    }));

    // Fire-and-forget domain event so the operator review console / analytics
    // can surface the run and flag high-severity gaps for human attention.
    await ctx.events
      .publish("soc2.gap_run.completed", {
        run_id: runId,
        organization_id: parsed.organizationId,
        trigger: parsed.trigger,
        controls_scanned: gapRun.controls_scanned,
        gaps_found: gapRun.gaps_found,
        tasks_created: gapRun.tasks_created,
        high_severity_gaps: severityCounts.high,
        requires_human_review: severityCounts.high > 0,
      })
      .catch(() => {
        /* fire-and-forget — event-bus availability must not fail the mutation */
      });

    return {
      status: 200,
      body: {
        ok: true,
        tool: "run_gap_analysis",
        autonomy: "confirm",
        requires_human_review: severityCounts.high > 0,
        gap_run: gapRun,
        gaps: gapRows,
        remediation_tasks: taskRows,
      },
    };
  } catch (error: unknown) {
    const message: string = error instanceof Error ? error.message : "run_gap_analysis_failed";
    return { status: 500, body: message };
  }
}
