/**
 * Prompt for the score_control_gap agent tool (F1-006 — Gap Analysis &
 * Remediation Board).
 *
 * The gap analyzer (lib/soc2/gap-analyzer.ts) runs DETERMINISTIC rules first
 * (lib/soc2/rules) — those produce the hard verdicts (root without MFA, public
 * S3 bucket, stale access keys). When a rule returns a verdict it is NOT fully
 * sure of (a "partial" with ambiguous evidence), the analyzer hands the control
 * snapshot here to build a grounded judgment prompt for the gateway LLM, which
 * refines the severity and writes the plain-English rationale a non-expert can
 * act on. Grounding is the hallucination control: the model may ONLY cite
 * artifact ids present in the snapshot, and the analyzer discards any id the
 * model invents.
 *
 * This module is pure (no DB, no network) and fully deterministic given its
 * inputs — it mirrors prompts/policy.ts and prompts/mapping.ts.
 */

/** Verdict a control can hold after evaluation. */
export type GapStatus = "pass" | "partial" | "fail";

/** Severity of a gap — drives kanban grouping and due dates. */
export type GapSeverity = "critical" | "high" | "medium" | "low" | "none";

/** One evidence artifact available to ground a judgment. */
export interface GapEvidenceRef {
  readonly artifactId: string;
  readonly resourceType: string;
  readonly resourceArn: string | null;
  readonly resourceId: string | null;
  readonly summary: string | null;
  /** Compact, redacted view of the observed configuration. */
  readonly observed: Record<string, unknown>;
}

/** The deterministic rule result that triggered the judgment call. */
export interface GapRulePrior {
  readonly status: GapStatus;
  readonly severity: GapSeverity;
  readonly rationale: string;
}

/** A single control snapshot handed to score_control_gap. */
export interface GapJudgmentSnapshot {
  readonly controlId: string;
  readonly title: string;
  readonly intent: string;
  readonly auditorExpectations: string;
  readonly evidence: readonly GapEvidenceRef[];
  readonly prior: GapRulePrior;
}

/** A judgment parsed out of the model's structured reply. */
export interface ParsedGapJudgment {
  readonly status: GapStatus;
  readonly severity: GapSeverity;
  readonly rationale: string;
  readonly citedArtifactIds: readonly string[];
}

const VALID_STATUS = new Set<GapStatus>(["pass", "partial", "fail"]);
const VALID_SEVERITY = new Set<GapSeverity>([
  "critical",
  "high",
  "medium",
  "low",
  "none",
]);

/** Clamp an arbitrary string to a known GapStatus, defaulting to `fallback`. */
function coerceStatus(value: unknown, fallback: GapStatus): GapStatus {
  const s = typeof value === "string" ? value.trim().toLowerCase() : "";
  return VALID_STATUS.has(s as GapStatus) ? (s as GapStatus) : fallback;
}

/** Clamp an arbitrary string to a known GapSeverity, defaulting to `fallback`. */
function coerceSeverity(value: unknown, fallback: GapSeverity): GapSeverity {
  const s = typeof value === "string" ? value.trim().toLowerCase() : "";
  return VALID_SEVERITY.has(s as GapSeverity) ? (s as GapSeverity) : fallback;
}

/** Render one evidence artifact as a compact, model-readable bullet. */
function renderEvidence(ev: GapEvidenceRef): string {
  const ref = ev.resourceArn || ev.resourceId || ev.artifactId;
  const observed = JSON.stringify(ev.observed ?? {});
  const summary = ev.summary ? ` — ${ev.summary}` : "";
  return `- id=${ev.artifactId} type=${ev.resourceType} ref=${ref}${summary}\n  observed: ${observed}`;
}

/**
 * Build the grounded score_control_gap prompt. The model is asked for a strict
 * JSON object so the reply parses deterministically; it is explicitly forbidden
 * from citing evidence not in the snapshot.
 */
export function buildGapJudgmentPrompt(snapshot: GapJudgmentSnapshot): {
  system: string;
  user: string;
} {
  const system = [
    "You are a SOC 2 readiness assessor. You judge whether a single Trust",
    "Service Criteria control is satisfied by the evidence provided, and you",
    "explain the verdict in plain English a non-expert founder can act on.",
    "",
    "Rules:",
    '- Reply with ONE JSON object only: {"status","severity","rationale","cited_artifact_ids"}.',
    '- status is one of "pass", "partial", "fail".',
    '- severity is one of "critical", "high", "medium", "low", "none".',
    "- Use severity \"none\" only when status is \"pass\".",
    "- cited_artifact_ids MUST be a subset of the artifact ids listed in the",
    "  evidence; never invent an id. If you cannot ground a claim, cite nothing.",
    "- rationale is 1-2 sentences, concrete, no compliance jargon, naming what",
    "  is missing or what to fix.",
  ].join("\n");

  const evidenceBlock =
    snapshot.evidence.length > 0
      ? snapshot.evidence.map(renderEvidence).join("\n")
      : "(no evidence collected for this control)";

  const user = [
    `Control: ${snapshot.controlId} — ${snapshot.title}`,
    `Intent: ${snapshot.intent}`,
    `Auditor expectation: ${snapshot.auditorExpectations}`,
    "",
    "Deterministic pre-assessment (refine or confirm it):",
    `  status=${snapshot.prior.status} severity=${snapshot.prior.severity}`,
    `  note: ${snapshot.prior.rationale}`,
    "",
    "Evidence:",
    evidenceBlock,
    "",
    "Return the JSON judgment now.",
  ].join("\n");

  return { system, user };
}

/** Pull the first balanced JSON object out of a free-form model reply. */
function extractJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Parse the score_control_gap reply into a validated judgment. `validIds` is the
 * grounding allow-list — cited ids outside it are dropped. Returns null when the
 * reply has no parseable JSON so the caller keeps the deterministic verdict.
 */
export function parseGapJudgment(
  text: string,
  validIds: ReadonlySet<string>,
  prior: GapRulePrior,
): ParsedGapJudgment | null {
  const raw = extractJsonObject(text);
  if (!raw) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }

  const status = coerceStatus(parsed.status, prior.status);
  let severity = coerceSeverity(parsed.severity, prior.severity);
  // A passing control never carries a non-none severity.
  if (status === "pass") severity = "none";
  // A failing/partial control must carry some weight.
  if (status !== "pass" && severity === "none") severity = "medium";

  const rationaleRaw =
    typeof parsed.rationale === "string" ? parsed.rationale.trim() : "";
  const rationale = rationaleRaw.length > 0 ? rationaleRaw : prior.rationale;

  const citedRaw = Array.isArray(parsed.cited_artifact_ids)
    ? parsed.cited_artifact_ids
    : [];
  const cited: string[] = [];
  for (const id of citedRaw) {
    if (typeof id === "string" && validIds.has(id) && !cited.includes(id)) {
      cited.push(id);
    }
  }

  return { status, severity, rationale, citedArtifactIds: cited };
}
