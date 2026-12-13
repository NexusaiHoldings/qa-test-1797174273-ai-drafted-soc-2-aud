/**
 * Gap analyzer (F1-006 — Gap Analysis & Remediation Board).
 *
 * Delivers the CEO briefing's key feature #3: "gap analysis that compares current
 * control evidence against SOC 2 Trust Service Criteria and surfaces prioritized
 * remediation tasks with owner assignments", and answers the Vanta gripe "we
 * still needed manual checks".
 *
 * A run:
 *   1. loads the org's collected evidence (soc2_evidence_artifacts) and buckets
 *      it per control;
 *   2. runs the DETERMINISTIC rules in lib/soc2/rules — hard verdicts like "root
 *      has no MFA" or "public S3 bucket" need no model;
 *   3. for ambiguous "partial" verdicts, calls score_control_gap (the gateway LLM
 *      judgment, with a deterministic fallback so a run never hard-fails offline)
 *      to refine severity and write the plain-English rationale;
 *   4. writes a soc2_gap_runs row (hero readiness score), one soc2_gaps row per
 *      control (status / severity / rationale / cited artifacts), and
 *      soc2_remediation_tasks (title, fix steps, suggested owner from org members,
 *      due date);
 *   5. flags critical failures via detect_critical_control_failure and fires an
 *      in-app alert through @nexus/notifications — liability_assessor requires
 *      human flagging of "critical security control failures".
 *
 * All model traffic goes through the zero-retention gateway proxy — no vendor SDK
 * is ever called directly. Server-only (runtime nodejs).
 */

import { randomUUID } from "node:crypto";
import type { Db } from "@nexus/identity-and-access/api/_lib/db";
import { handleSendNotification } from "@nexus/notifications";
import { buildEventBus } from "@/lib/events";
import {
  CONTROL_LIBRARY,
  controlsForResourceType,
  seedControlLibrary,
  type Soc2Control,
} from "./control-library";
import {
  detectCriticalControlFailure,
  evaluateControl,
  type EvidenceArtifact,
  type RuleEvaluation,
} from "./rules";
import {
  buildGapJudgmentPrompt,
  parseGapJudgment,
  type GapJudgmentSnapshot,
  type GapSeverity,
  type GapStatus,
  type ParsedGapJudgment,
} from "./prompts/gap";

/** Structured server-side log helper (never console.log left behind). */
function logEvent(event: string, fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ level: "info", event, ...fields }));
}

// ── row / result types ──────────────────────────────────────────────────────

/** A persisted soc2_gap_runs row as the pages read it. */
export interface GapRun {
  readonly id: string;
  readonly organizationId: string;
  readonly status: string;
  readonly readinessScore: number;
  readonly controlsEvaluated: number;
  readonly passCount: number;
  readonly partialCount: number;
  readonly failCount: number;
  readonly criticalCount: number;
  readonly taskCount: number;
  readonly evidenceCount: number;
  readonly summary: string | null;
  readonly model: string | null;
  readonly triggerSource: string;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly createdAt: string;
}

/** A cited artifact stored on a gap row. */
export interface CitedArtifact {
  readonly artifactId: string;
  readonly resourceType: string;
  readonly label: string;
}

/** A persisted soc2_gaps row. */
export interface GapRecord {
  readonly id: string;
  readonly runId: string;
  readonly controlId: string;
  readonly controlTitle: string;
  readonly status: GapStatus;
  readonly severity: GapSeverity;
  readonly isCritical: boolean;
  readonly rationale: string;
  readonly citedArtifacts: readonly CitedArtifact[];
  readonly evidenceCount: number;
  readonly method: string;
}

/** A persisted soc2_remediation_tasks row (a kanban card). */
export interface RemediationTask {
  readonly id: string;
  readonly runId: string;
  readonly gapId: string;
  readonly controlId: string;
  readonly title: string;
  readonly fixSteps: string;
  readonly severity: GapSeverity;
  readonly severityBucket: string;
  readonly status: string;
  readonly isCritical: boolean;
  readonly ownerUserId: string | null;
  readonly ownerEmail: string | null;
  readonly ownerRole: string | null;
  readonly dueDate: string | null;
}

/** The "what changed since last run" delta between two runs. */
export interface RunDelta {
  readonly hasPrior: boolean;
  readonly priorRunId: string | null;
  readonly scoreChange: number;
  readonly improved: readonly string[];
  readonly regressed: readonly string[];
  readonly newCritical: readonly string[];
  readonly resolvedCritical: readonly string[];
}

/** The summary runGapAnalysis returns to its caller (the server action). */
export interface GapRunResult {
  readonly runId: string;
  readonly readinessScore: number;
  readonly criticalCount: number;
  readonly failCount: number;
  readonly taskCount: number;
}

// ── small helpers ───────────────────────────────────────────────────────────

/** Coerce a pg integer (sometimes a string) into a safe number. */
function toInt(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

/** Parse a JSONB column that may arrive as object or string. */
function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "object") return value as T;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}

/** Kanban column for a severity. */
function severityBucket(severity: GapSeverity): string {
  if (severity === "critical") return "Critical";
  if (severity === "high") return "High";
  return "Medium";
}

/** Numeric sort weight — critical first. */
function severityWeight(severity: GapSeverity): number {
  switch (severity) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    case "low":
      return 3;
    default:
      return 4;
  }
}

/** Days until a remediation task is due, by severity. */
function dueInDays(severity: GapSeverity): number {
  switch (severity) {
    case "critical":
      return 3;
    case "high":
      return 14;
    case "medium":
      return 30;
    default:
      return 60;
  }
}

/** ISO date (YYYY-MM-DD) `days` from now, for a DATE column. */
function dueDateFromNow(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** A short human label for a cited evidence artifact. */
function artifactLabel(row: EvidenceArtifact): string {
  if (row.summary && row.summary.trim().length > 0) return row.summary.trim();
  const ref = row.resourceArn || row.resourceId;
  return ref ? `${row.resourceType} ${ref}` : row.resourceType;
}

// ── evidence loading ────────────────────────────────────────────────────────

interface EvidenceRow {
  id: string;
  control_id: string | null;
  provider: string;
  resource_type: string;
  resource_arn: string | null;
  resource_id: string | null;
  observed_value: unknown;
  summary: string | null;
  collected_at: string | Date;
}

/**
 * Load every evidence artifact for an org and bucket it per control. An artifact
 * belongs to a control when its own `control_id` names that control OR its
 * `resource_type` is one the control's library entry lists as satisfying it —
 * deterministic retrieval, no vector store. Returns the per-control map plus the
 * total distinct-artifact count for the run header.
 */
async function loadEvidenceByControl(
  db: Db,
  organizationId: string,
): Promise<{ byControl: Map<string, EvidenceArtifact[]>; total: number }> {
  const rows = await db.query<EvidenceRow>(
    `SELECT id, control_id, provider, resource_type, resource_arn, resource_id,
            observed_value, summary, collected_at
       FROM soc2_evidence_artifacts
      WHERE organization_id = $1
      ORDER BY collected_at DESC`,
    organizationId,
  );

  const byControl = new Map<string, EvidenceArtifact[]>();
  for (const control of CONTROL_LIBRARY) {
    byControl.set(control.controlId.toUpperCase(), []);
  }

  const seenPerControl = new Map<string, Set<string>>();
  const pushUnique = (controlId: string, artifact: EvidenceArtifact): void => {
    const key = controlId.toUpperCase();
    const bucket = byControl.get(key);
    if (!bucket) return;
    let seen = seenPerControl.get(key);
    if (!seen) {
      seen = new Set<string>();
      seenPerControl.set(key, seen);
    }
    if (seen.has(artifact.id)) return;
    seen.add(artifact.id);
    bucket.push(artifact);
  };

  for (const row of rows) {
    const artifact: EvidenceArtifact = {
      id: row.id,
      controlId: row.control_id,
      provider: row.provider,
      resourceType: row.resource_type,
      resourceArn: row.resource_arn,
      resourceId: row.resource_id,
      observedValue: parseJson<Record<string, unknown>>(row.observed_value, {}),
      summary: row.summary,
      collectedAt:
        row.collected_at instanceof Date
          ? row.collected_at.toISOString()
          : String(row.collected_at),
    };

    if (row.control_id) {
      pushUnique(row.control_id, artifact);
    }
    for (const control of controlsForResourceType(row.resource_type)) {
      pushUnique(control.controlId, artifact);
    }
  }

  return { byControl, total: rows.length };
}

// ── score_control_gap (gateway LLM judgment) ────────────────────────────────

/** Shape of the gateway chat-completion reply this module tolerates. */
interface GatewayReply {
  content?: Array<{ text?: string }>;
  output_text?: string;
}

/** Extract the assistant text from a gateway reply payload. */
function readGatewayText(payload: GatewayReply): string {
  return (
    payload.content?.map((c) => c.text ?? "").join("") ??
    payload.output_text ??
    ""
  );
}

/**
 * Invoke score_control_gap. POSTs the grounded judgment prompt to the LLM gateway
 * when LLM_GATEWAY_URL is configured and parses the structured reply; returns
 * null on any missing config / error / unparseable reply so the caller keeps the
 * deterministic verdict. Never calls a vendor SDK; grounding allow-list is the
 * set of artifact ids actually in the snapshot.
 */
export async function scoreControlGap(
  snapshot: GapJudgmentSnapshot,
): Promise<{ judgment: ParsedGapJudgment; model: string } | null> {
  const gatewayUrl = process.env.LLM_GATEWAY_URL;
  if (!gatewayUrl) return null;

  const validIds = new Set(snapshot.evidence.map((e) => e.artifactId));
  const model = process.env.LLM_GATEWAY_MODEL ?? "claude-sonnet-5";
  const { system, user } = buildGapJudgmentPrompt(snapshot);
  try {
    const res = await fetch(`${gatewayUrl.replace(/\/$/, "")}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${process.env.LLM_GATEWAY_TOKEN ?? ""}`,
      },
      body: JSON.stringify({
        model,
        max_tokens: 600,
        temperature: 0,
        system,
        messages: [{ role: "user", content: user }],
      }),
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as GatewayReply;
    const judgment = parseGapJudgment(
      readGatewayText(payload),
      validIds,
      snapshot.prior,
    );
    if (!judgment) return null;
    return { judgment, model };
  } catch (error) {
    logEvent("score_control_gap_error", {
      controlId: snapshot.controlId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

// ── owner resolution (from org members) ─────────────────────────────────────

interface OrgMember {
  readonly userId: string;
  readonly email: string;
  readonly role: string;
}

interface MemberRow {
  user_id: string;
  email: string | null;
  role: string | null;
}

/**
 * Load the org's members (joined to users for the email shown on the avatar),
 * owners/admins first so critical fixes default to a privileged owner. Owned by
 * the organizations-and-teams lego schema — read, never written here.
 */
async function loadOrgMembers(
  db: Db,
  organizationId: string,
): Promise<OrgMember[]> {
  const rows = await db.query<MemberRow>(
    `SELECT m.user_id AS user_id, u.email AS email, m.role AS role
       FROM org_members m
       LEFT JOIN users u ON u.id = m.user_id
      WHERE m.org_id = $1
      ORDER BY
        CASE m.role
          WHEN 'owner' THEN 0
          WHEN 'admin' THEN 1
          WHEN 'member' THEN 2
          ELSE 3
        END,
        m.joined_at ASC`,
    organizationId,
  );
  return rows.map((r) => ({
    userId: r.user_id,
    email: r.email ?? "",
    role: r.role ?? "member",
  }));
}

/**
 * Deterministic owner picker. Critical and high items go to the most privileged
 * member (first in the list); everything else is round-robined across the full
 * member list so remediation is spread, not dumped on one person. Returns null
 * when the org has no members (a solo founder with no membership row).
 */
function pickOwner(
  members: readonly OrgMember[],
  severity: GapSeverity,
  index: number,
): OrgMember | null {
  if (members.length === 0) return null;
  if (severity === "critical" || severity === "high") return members[0];
  return members[index % members.length];
}

// ── critical-failure alert (via @nexus/notifications) ───────────────────────

/**
 * Fire an in-app alert to the org's members for the critical findings. Uses the
 * notifications lego's dispatch handler through the substrate Db + EventBus
 * adapters. Best-effort: liability_assessor wants the human flagged, but a
 * transient notification failure must never roll back a completed run, so every
 * error is swallowed and logged.
 */
async function alertCriticalFailures(
  db: Db,
  recipients: readonly OrgMember[],
  critical: readonly RuleEvaluation[],
): Promise<void> {
  if (critical.length === 0 || recipients.length === 0) return;

  const headline =
    critical.length === 1
      ? critical[0].rationale
      : `${critical.length} critical security control failures were found in your latest SOC 2 gap analysis.`;
  const listItems = critical
    .map((c) => `<li>${c.controlId}: ${c.rationale}</li>`)
    .join("");
  const html = `<h2>Critical SOC 2 control failure</h2><p>${headline}</p><ul>${listItems}</ul><p>Open the Gaps board to assign and fix these now.</p>`;
  // The lego's HandlerContext.db/events are shape-identical to the substrate
  // adapters — the notifications shims build the exact same ctx (see
  // apps/web/app/api/notifications/inbox/route.ts).
  const ctx = { db, events: buildEventBus() };

  for (const member of recipients) {
    if (!member.userId) continue;
    try {
      await handleSendNotification({
        body: {
          user_id: member.userId,
          template_name: "soc2_critical_gap",
          category: "transactional",
          to_email: member.email || undefined,
          html_template: html,
          variables: {},
        },
        config: { default_channels: ["in_app"] },
        ctx,
      });
    } catch (error) {
      logEvent("critical_alert_send_failed", {
        userId: member.userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

// ── readiness score ─────────────────────────────────────────────────────────

/**
 * Translate per-control verdicts into a 0-100 readiness score. Pass is full
 * weight, partial is half, fail is zero. Any critical failure hard-caps the
 * score at 40 — you are never "nearly audit-ready" with your root account
 * unprotected, no matter how many other controls pass.
 */
function computeReadiness(
  evaluations: readonly RuleEvaluation[],
  hasCritical: boolean,
): number {
  if (evaluations.length === 0) return 0;
  let earned = 0;
  for (const e of evaluations) {
    if (e.status === "pass") earned += 1;
    else if (e.status === "partial") earned += 0.5;
  }
  const base = Math.round((earned / evaluations.length) * 100);
  return hasCritical ? Math.min(base, 40) : base;
}

/** Plain-English one-liner for the run summary, by score + critical state. */
function summarize(
  score: number,
  criticalCount: number,
  failCount: number,
): string {
  if (criticalCount > 0) {
    return `${criticalCount} critical issue${criticalCount === 1 ? "" : "s"} must be fixed before you can call yourself audit-ready — start there.`;
  }
  if (score >= 85) {
    return "You're in strong shape — a few low-risk items left to tidy up.";
  }
  if (score >= 60) {
    return `Solid progress at ${score}% ready; ${failCount} control${failCount === 1 ? "" : "s"} still need${failCount === 1 ? "s" : ""} work.`;
  }
  return `Early days at ${score}% ready — work the remediation board top to bottom to climb fast.`;
}

// ── the run ─────────────────────────────────────────────────────────────────

/** One fully-resolved verdict the persistence step writes out. */
interface ResolvedGap {
  readonly evaluation: RuleEvaluation;
  readonly control: Soc2Control;
  readonly method: "deterministic" | "llm_judgment";
  readonly citedArtifacts: CitedArtifact[];
  readonly evidenceCount: number;
}

/**
 * Run a full gap analysis for an organization. Creates the run row up front
 * (status 'running' so the loading UI can show progress), evaluates every control,
 * persists gaps + remediation tasks, marks the run complete, and alerts on
 * critical failures. Returns a compact result for the caller to redirect on.
 */
export async function runGapAnalysis(
  db: Db,
  organizationId: string,
  triggeredBy: string | null,
  triggerSource: "manual" | "cron" | "drift" = "manual",
): Promise<GapRunResult> {
  try {
    await seedControlLibrary(db);
  } catch {
    /* idempotent seed; a transient failure must not abort the run */
  }

  const runId = randomUUID();
  const { byControl, total: evidenceCount } = await loadEvidenceByControl(
    db,
    organizationId,
  );

  await db.execute(
    `INSERT INTO soc2_gap_runs
       (id, organization_id, status, evidence_count, triggered_by, trigger_source)
     VALUES ($1, $2, 'running', $3, $4, $5)`,
    runId,
    organizationId,
    evidenceCount,
    triggeredBy,
    triggerSource,
  );

  const members = await loadOrgMembers(db, organizationId);

  // 1. Evaluate every control (deterministic rules, then LLM judgment where asked).
  const resolved: ResolvedGap[] = [];
  let modelUsed: string | null = null;
  for (const control of CONTROL_LIBRARY) {
    const evidence = byControl.get(control.controlId.toUpperCase()) ?? [];
    let evaluation = evaluateControl(control, evidence);
    let method: "deterministic" | "llm_judgment" = "deterministic";

    if (evaluation.needsJudgment) {
      const snapshot: GapJudgmentSnapshot = {
        controlId: control.controlId,
        title: control.title,
        intent: control.intent,
        auditorExpectations: control.auditorExpectations,
        prior: {
          status: evaluation.status,
          severity: evaluation.severity,
          rationale: evaluation.rationale,
        },
        evidence: evidence.map((e) => ({
          artifactId: e.id,
          resourceType: e.resourceType,
          resourceArn: e.resourceArn,
          resourceId: e.resourceId,
          summary: e.summary,
          observed: e.observedValue,
        })),
      };
      const judged = await scoreControlGap(snapshot);
      if (judged) {
        modelUsed = judged.model;
        evaluation = applyJudgment(evaluation, judged.judgment, evidence);
        method = "llm_judgment";
      }
    }

    const byId = new Map(evidence.map((e) => [e.id, e] as const));
    const citedArtifacts: CitedArtifact[] = [];
    for (const id of evaluation.citedArtifactIds) {
      const row = byId.get(id);
      if (!row) continue;
      citedArtifacts.push({
        artifactId: id,
        resourceType: row.resourceType,
        label: artifactLabel(row),
      });
    }

    resolved.push({
      evaluation,
      control,
      method,
      citedArtifacts,
      evidenceCount: evidence.length,
    });
  }

  // 2. Tally + score.
  const evaluations = resolved.map((r) => r.evaluation);
  const critical = detectCriticalControlFailure(evaluations);
  const hasCritical = critical.length > 0;
  const passCount = evaluations.filter((e) => e.status === "pass").length;
  const partialCount = evaluations.filter((e) => e.status === "partial").length;
  const failCount = evaluations.filter((e) => e.status === "fail").length;
  const readiness = computeReadiness(evaluations, hasCritical);

  // 3. Persist gaps + remediation tasks.
  const taskCount = await persistGapsAndTasks(
    db,
    organizationId,
    runId,
    resolved,
    members,
  );

  // 4. Close the run.
  const summary = summarize(readiness, critical.length, failCount);
  await db.execute(
    `UPDATE soc2_gap_runs
        SET status = 'complete',
            readiness_score = $2,
            controls_evaluated = $3,
            pass_count = $4,
            partial_count = $5,
            fail_count = $6,
            critical_count = $7,
            task_count = $8,
            summary = $9,
            model = $10,
            completed_at = now()
      WHERE id = $1`,
    runId,
    readiness,
    evaluations.length,
    passCount,
    partialCount,
    failCount,
    critical.length,
    taskCount,
    summary,
    modelUsed,
  );

  // 5. Alert on critical failures (best-effort, never rolls back the run).
  if (hasCritical) {
    await alertCriticalFailures(db, members, critical);
  }

  logEvent("gap_run_complete", {
    runId,
    organizationId,
    readiness,
    passCount,
    partialCount,
    failCount,
    criticalCount: critical.length,
    taskCount,
    model: modelUsed,
  });

  return {
    runId,
    readinessScore: readiness,
    criticalCount: critical.length,
    failCount,
    taskCount,
  };
}

/**
 * Merge an LLM judgment onto a deterministic evaluation. The model may soften a
 * "partial" to "pass" or sharpen the severity and rationale, but it can NEVER
 * clear a hard critical flag the rules raised (root MFA / public S3 are decided
 * deterministically) and it may only cite artifacts in the snapshot.
 */
function applyJudgment(
  base: RuleEvaluation,
  judgment: ParsedGapJudgment,
  evidence: readonly EvidenceArtifact[],
): RuleEvaluation {
  const status: GapStatus = base.isCritical ? base.status : judgment.status;
  const severity: GapSeverity = base.isCritical
    ? base.severity
    : judgment.severity;
  const cited =
    judgment.citedArtifactIds.length > 0
      ? [...judgment.citedArtifactIds]
      : base.citedArtifactIds;
  const validIds = new Set(evidence.map((e) => e.id));
  const citedArtifactIds = cited.filter((id) => validIds.has(id));

  // If the judgment upgrades the control to a pass, retire its remediation.
  const remediation =
    status === "pass" ? null : base.remediation ?? defaultRemediation(base);

  return {
    ...base,
    status,
    severity,
    rationale: judgment.rationale || base.rationale,
    citedArtifactIds,
    remediation,
  };
}

/** A safety-net remediation when a non-pass verdict somehow lacks one. */
function defaultRemediation(
  evaluation: RuleEvaluation,
): { title: string; fixSteps: string } {
  return {
    title: `Address the gap in ${evaluation.controlId}`,
    fixSteps: evaluation.rationale,
  };
}

// ── persistence ─────────────────────────────────────────────────────────────

/**
 * Write one soc2_gaps row per evaluated control and one soc2_remediation_task per
 * control that is not a clean pass, assigning each task a suggested owner from the
 * org's members and a severity-driven due date. Returns the number of remediation
 * tasks written (for the run header). Tasks are ordered so the kanban reads
 * Critical → High → Medium top-to-bottom.
 */
async function persistGapsAndTasks(
  db: Db,
  organizationId: string,
  runId: string,
  resolved: readonly ResolvedGap[],
  members: readonly OrgMember[],
): Promise<number> {
  // Deterministic board ordering: severity first, then control id.
  const ordered = resolved
    .slice()
    .sort((a, b) => {
      const w = severityWeight(a.evaluation.severity) - severityWeight(b.evaluation.severity);
      if (w !== 0) return w;
      return a.control.controlId.localeCompare(b.control.controlId);
    });

  let taskCount = 0;
  let taskIndex = 0;
  for (const item of ordered) {
    const { evaluation, control, method, citedArtifacts, evidenceCount } = item;
    const gapId = randomUUID();

    await db.execute(
      `INSERT INTO soc2_gaps
         (id, organization_id, run_id, control_id, control_title, status, severity,
          is_critical, rationale, cited_artifacts, evidence_count, method)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)
       ON CONFLICT (run_id, control_id) DO NOTHING`,
      gapId,
      organizationId,
      runId,
      control.controlId,
      control.title,
      evaluation.status,
      evaluation.severity,
      evaluation.isCritical,
      evaluation.rationale,
      JSON.stringify(citedArtifacts),
      evidenceCount,
      method,
    );

    if (evaluation.status === "pass" || !evaluation.remediation) continue;

    const owner = pickOwner(members, evaluation.severity, taskIndex);
    const due = dueDateFromNow(dueInDays(evaluation.severity));
    await db.execute(
      `INSERT INTO soc2_remediation_tasks
         (id, organization_id, run_id, gap_id, control_id, title, fix_steps,
          severity, severity_bucket, status, is_critical, suggested_owner_user_id,
          suggested_owner_email, suggested_owner_role, due_date, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'open', $10, $11, $12, $13, $14, $15)`,
      randomUUID(),
      organizationId,
      runId,
      gapId,
      control.controlId,
      evaluation.remediation.title,
      evaluation.remediation.fixSteps,
      evaluation.severity,
      severityBucket(evaluation.severity),
      evaluation.isCritical,
      owner?.userId ?? null,
      owner?.email ?? null,
      owner?.role ?? null,
      due,
      taskIndex,
    );
    taskCount += 1;
    taskIndex += 1;
  }

  return taskCount;
}

// ── loaders (read side, used by the pages) ──────────────────────────────────

interface RunRow {
  id: string;
  organization_id: string;
  status: string;
  readiness_score: number | string;
  controls_evaluated: number | string;
  pass_count: number | string;
  partial_count: number | string;
  fail_count: number | string;
  critical_count: number | string;
  task_count: number | string;
  evidence_count: number | string;
  summary: string | null;
  model: string | null;
  trigger_source: string;
  started_at: string | Date;
  completed_at: string | Date | null;
  created_at: string | Date;
}

/** Coerce a timestamp column into an ISO string (or null). */
function isoOrNull(value: string | Date | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

/** Map a raw run row into the GapRun shape the pages consume. */
function mapRun(row: RunRow): GapRun {
  return {
    id: row.id,
    organizationId: row.organization_id,
    status: row.status,
    readinessScore: toInt(row.readiness_score),
    controlsEvaluated: toInt(row.controls_evaluated),
    passCount: toInt(row.pass_count),
    partialCount: toInt(row.partial_count),
    failCount: toInt(row.fail_count),
    criticalCount: toInt(row.critical_count),
    taskCount: toInt(row.task_count),
    evidenceCount: toInt(row.evidence_count),
    summary: row.summary,
    model: row.model,
    triggerSource: row.trigger_source,
    startedAt: isoOrNull(row.started_at) ?? "",
    completedAt: isoOrNull(row.completed_at),
    createdAt: isoOrNull(row.created_at) ?? "",
  };
}

const RUN_COLUMNS = `id, organization_id, status, readiness_score, controls_evaluated,
  pass_count, partial_count, fail_count, critical_count, task_count, evidence_count,
  summary, model, trigger_source, started_at, completed_at, created_at`;

/** The most recent run for an org (any status), or null if none has run. */
export async function getLatestRun(
  db: Db,
  organizationId: string,
): Promise<GapRun | null> {
  const rows = await db.query<RunRow>(
    `SELECT ${RUN_COLUMNS}
       FROM soc2_gap_runs
      WHERE organization_id = $1
      ORDER BY created_at DESC
      LIMIT 1`,
    organizationId,
  );
  return rows[0] ? mapRun(rows[0]) : null;
}

/** One run by id, scoped to the org so a user can't read another org's run. */
export async function getRun(
  db: Db,
  organizationId: string,
  runId: string,
): Promise<GapRun | null> {
  const rows = await db.query<RunRow>(
    `SELECT ${RUN_COLUMNS}
       FROM soc2_gap_runs
      WHERE organization_id = $1 AND id = $2`,
    organizationId,
    runId,
  );
  return rows[0] ? mapRun(rows[0]) : null;
}

/** The completed run immediately before `beforeCreatedAt`, for the delta. */
async function getPriorRun(
  db: Db,
  organizationId: string,
  beforeCreatedAt: string,
): Promise<GapRun | null> {
  const rows = await db.query<RunRow>(
    `SELECT ${RUN_COLUMNS}
       FROM soc2_gap_runs
      WHERE organization_id = $1
        AND status = 'complete'
        AND created_at < $2
      ORDER BY created_at DESC
      LIMIT 1`,
    organizationId,
    beforeCreatedAt,
  );
  return rows[0] ? mapRun(rows[0]) : null;
}

interface GapRowRaw {
  id: string;
  run_id: string;
  control_id: string;
  control_title: string;
  status: string;
  severity: string;
  is_critical: boolean;
  rationale: string;
  cited_artifacts: unknown;
  evidence_count: number | string;
  method: string;
}

/** Map a raw gap row into the GapRecord shape. */
function mapGap(row: GapRowRaw): GapRecord {
  return {
    id: row.id,
    runId: row.run_id,
    controlId: row.control_id,
    controlTitle: row.control_title,
    status: row.status as GapStatus,
    severity: row.severity as GapSeverity,
    isCritical: row.is_critical,
    rationale: row.rationale,
    citedArtifacts: parseJson<CitedArtifact[]>(row.cited_artifacts, []),
    evidenceCount: toInt(row.evidence_count),
    method: row.method,
  };
}

/** All gap rows for a run, ordered worst-first (the ledger order). */
export async function getRunGaps(
  db: Db,
  organizationId: string,
  runId: string,
): Promise<GapRecord[]> {
  const rows = await db.query<GapRowRaw>(
    `SELECT id, run_id, control_id, control_title, status, severity, is_critical,
            rationale, cited_artifacts, evidence_count, method
       FROM soc2_gaps
      WHERE organization_id = $1 AND run_id = $2
      ORDER BY
        CASE status WHEN 'fail' THEN 0 WHEN 'partial' THEN 1 ELSE 2 END,
        CASE severity
          WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2
          WHEN 'low' THEN 3 ELSE 4 END,
        control_id`,
    organizationId,
    runId,
  );
  return rows.map(mapGap);
}

interface TaskRowRaw {
  id: string;
  run_id: string;
  gap_id: string;
  control_id: string;
  title: string;
  fix_steps: string;
  severity: string;
  severity_bucket: string;
  status: string;
  is_critical: boolean;
  suggested_owner_user_id: string | null;
  suggested_owner_email: string | null;
  suggested_owner_role: string | null;
  due_date: string | Date | null;
}

/** Map a raw task row into the RemediationTask shape. */
function mapTask(row: TaskRowRaw): RemediationTask {
  return {
    id: row.id,
    runId: row.run_id,
    gapId: row.gap_id,
    controlId: row.control_id,
    title: row.title,
    fixSteps: row.fix_steps,
    severity: row.severity as GapSeverity,
    severityBucket: row.severity_bucket,
    status: row.status,
    isCritical: row.is_critical,
    ownerUserId: row.suggested_owner_user_id,
    ownerEmail: row.suggested_owner_email,
    ownerRole: row.suggested_owner_role,
    dueDate:
      row.due_date instanceof Date
        ? row.due_date.toISOString().slice(0, 10)
        : row.due_date
          ? String(row.due_date).slice(0, 10)
          : null,
  };
}

/** All remediation tasks for a run, in board order. */
export async function getRunTasks(
  db: Db,
  organizationId: string,
  runId: string,
): Promise<RemediationTask[]> {
  const rows = await db.query<TaskRowRaw>(
    `SELECT id, run_id, gap_id, control_id, title, fix_steps, severity,
            severity_bucket, status, is_critical, suggested_owner_user_id,
            suggested_owner_email, suggested_owner_role, due_date
       FROM soc2_remediation_tasks
      WHERE organization_id = $1 AND run_id = $2
      ORDER BY sort_order ASC, control_id ASC`,
    organizationId,
    runId,
  );
  return rows.map(mapTask);
}

/**
 * Compute the "what changed since last run" delta: score movement and which
 * controls improved, regressed, or newly became / stopped being critical since
 * the prior completed run. Returns hasPrior=false when this is the first run.
 */
export async function getRunDelta(
  db: Db,
  organizationId: string,
  run: GapRun,
): Promise<RunDelta> {
  const prior = await getPriorRun(db, organizationId, run.createdAt);
  if (!prior) {
    return {
      hasPrior: false,
      priorRunId: null,
      scoreChange: 0,
      improved: [],
      regressed: [],
      newCritical: [],
      resolvedCritical: [],
    };
  }

  const [current, previous] = await Promise.all([
    getRunGaps(db, organizationId, run.id),
    getRunGaps(db, organizationId, prior.id),
  ]);

  const rank: Record<string, number> = { fail: 0, partial: 1, pass: 2 };
  const prevById = new Map(previous.map((g) => [g.controlId.toUpperCase(), g]));

  const improved: string[] = [];
  const regressed: string[] = [];
  const newCritical: string[] = [];
  const resolvedCritical: string[] = [];

  for (const cur of current) {
    const key = cur.controlId.toUpperCase();
    const prev = prevById.get(key);
    if (!prev) continue;
    const curRank = rank[cur.status] ?? 0;
    const prevRank = rank[prev.status] ?? 0;
    if (curRank > prevRank) improved.push(cur.controlId);
    else if (curRank < prevRank) regressed.push(cur.controlId);
    if (cur.isCritical && !prev.isCritical) newCritical.push(cur.controlId);
    if (!cur.isCritical && prev.isCritical) resolvedCritical.push(cur.controlId);
  }

  return {
    hasPrior: true,
    priorRunId: prior.id,
    scoreChange: run.readinessScore - prior.readinessScore,
    improved,
    regressed,
    newCritical,
    resolvedCritical,
  };
}

/** Recent runs for an org, newest first (history / trend sparkline source). */
export async function listRuns(
  db: Db,
  organizationId: string,
  limit = 10,
): Promise<GapRun[]> {
  const rows = await db.query<RunRow>(
    `SELECT ${RUN_COLUMNS}
       FROM soc2_gap_runs
      WHERE organization_id = $1
      ORDER BY created_at DESC
      LIMIT $2`,
    organizationId,
    limit,
  );
  return rows.map(mapRun);
}
