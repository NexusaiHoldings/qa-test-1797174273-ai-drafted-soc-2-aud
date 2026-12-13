/**
 * Prompt for the draft_policy_from_snapshot agent tool (F1-005).
 *
 * The policy drafter (lib/soc2/policy-drafter.ts) assembles a deterministic
 * snapshot — the controls a policy covers, the confirmed/proposed evidence
 * artifacts for those controls, and any recalled auditor-correction patterns —
 * and hands it here to build a grounded, structured-output prompt. Grounding by
 * citation is the hallucination control the design mandates: the model is told
 * it may ONLY cite artifact ids present in the snapshot, and any clause it cannot
 * ground must be returned with an empty citation list so the drafter can flag it
 * `uncited` for human review rather than letting an unsupported claim pass.
 *
 * This module is pure (no DB, no network) and fully deterministic given its
 * inputs, mirroring prompts/mapping.ts.
 */

/** One evidence artifact available to ground a clause. */
export interface EvidenceRef {
  readonly artifactId: string;
  readonly controlId: string | null;
  readonly provider: string;
  readonly resourceType: string;
  readonly resourceArn: string | null;
  readonly resourceId: string | null;
  readonly summary: string | null;
  readonly status: string;
  readonly confidence: number;
}

/** One control a policy covers, with the evidence assembled for it. */
export interface PolicyControlContext {
  readonly controlId: string;
  readonly title: string;
  readonly intent: string;
  readonly auditorExpectations: string;
  readonly evidence: readonly EvidenceRef[];
}

/** A recalled auditor-correction pattern injected into the prompt. */
export interface PolicyCorrectionRef {
  readonly pattern: string;
  readonly guidance: string | null;
  readonly controlId: string | null;
}

/** The deterministic snapshot the drafter assembles and the prompt renders. */
export interface PolicySnapshot {
  readonly policyKey: string;
  readonly title: string;
  readonly description: string;
  readonly scope: string;
  readonly controls: readonly PolicyControlContext[];
  readonly corrections: readonly PolicyCorrectionRef[];
}

/** A clause parsed out of the model's structured reply. */
export interface ParsedClause {
  readonly heading: string;
  readonly body: string;
  readonly controlId: string | null;
  /** Artifact ids this clause cites — already validated against the snapshot. */
  readonly artifactIds: string[];
}

/** System prompt — fixed behavioural contract for the policy drafter. */
export const DRAFT_POLICY_SYSTEM = [
  "You are a SOC 2 policy-drafting assistant for a continuous-compliance product.",
  "You write clear, auditor-ready policy documents grounded ONLY in the evidence supplied to you.",
  "",
  "You are given one policy to draft, the SOC 2 controls it must cover, the real evidence",
  "collected from the customer's connected accounts for each control, and any auditor-correction",
  "patterns learned from previous reviews. Write the policy as a sequence of clauses.",
  "",
  "Hard rules:",
  "1. Return ONLY a single JSON object: {\"clauses\": [{\"heading\": string, \"body\": string, \"control_id\": string|null, \"artifact_ids\": string[]}]}.",
  "2. Every factual assertion about how the organization operates MUST be grounded: cite the artifact_ids (from the supplied evidence) that back it. Never cite an id that was not supplied.",
  "3. If you must write a clause you cannot ground in the supplied evidence (e.g. a purely procedural statement), return it with an empty artifact_ids array. Do NOT invent evidence to make a clause look grounded.",
  "4. Apply every auditor-correction pattern that is relevant to the clause you are writing.",
  "5. Write in plain, professional English a non-expert can follow. No markdown, no bullet syntax inside body text — use full sentences.",
  "6. Produce between 4 and 10 clauses. Open with a purpose/scope clause and cover each control with at least one clause.",
  "Do not add any commentary before or after the JSON.",
].join("\n");

/** System prompt for regenerating a single clause in place. */
export const REGENERATE_CLAUSE_SYSTEM = [
  "You are a SOC 2 policy-drafting assistant regenerating ONE clause of an existing policy.",
  "Keep the same intent as the clause heading but rewrite the body, grounded only in the supplied evidence.",
  "",
  "Hard rules:",
  "1. Return ONLY a single JSON object: {\"heading\": string, \"body\": string, \"control_id\": string|null, \"artifact_ids\": string[]}.",
  "2. Cite ONLY artifact_ids from the supplied evidence; never invent one.",
  "3. If the clause cannot be grounded, return an empty artifact_ids array rather than fabricating evidence.",
  "4. Apply any relevant auditor-correction pattern.",
  "Do not add any commentary before or after the JSON.",
].join("\n");

/** Render one evidence artifact compactly for the prompt. */
function describeEvidence(ev: EvidenceRef): string {
  const where = ev.resourceArn ?? ev.resourceId ?? "(no identifier)";
  const summary = ev.summary ?? ev.resourceType;
  return `    - id=${ev.artifactId} [${ev.status}, ${Math.round(ev.confidence * 100)}%] ${ev.resourceType} @ ${where}: ${summary}`;
}

/** Render one control block (intent, auditor expectations, evidence) for the prompt. */
function describeControl(control: PolicyControlContext): string {
  const lines: string[] = [
    `- ${control.controlId} — ${control.title}`,
    `  intent: ${control.intent}`,
    `  auditor expects: ${control.auditorExpectations}`,
  ];
  if (control.evidence.length === 0) {
    lines.push("  evidence: (none collected yet — any clause about this control will be uncited)");
  } else {
    lines.push("  evidence:");
    for (const ev of control.evidence) lines.push(describeEvidence(ev));
  }
  return lines.join("\n");
}

/** Render the recalled auditor-correction patterns for the prompt. */
function describeCorrections(corrections: readonly PolicyCorrectionRef[]): string {
  if (corrections.length === 0) {
    return "(none recalled for this policy)";
  }
  return corrections
    .map((c) => {
      const scope = c.controlId ? ` (applies to ${c.controlId})` : "";
      const how = c.guidance ? ` — ${c.guidance}` : "";
      return `- ${c.pattern}${scope}${how}`;
    })
    .join("\n");
}

/** Build the user-message content for drafting a whole policy from a snapshot. */
export function buildPolicyUserPrompt(snapshot: PolicySnapshot): string {
  return [
    `## Policy to draft: ${snapshot.title}`,
    snapshot.description,
    "",
    `## Scope`,
    snapshot.scope,
    "",
    "## Controls this policy must cover (with their evidence)",
    snapshot.controls.map(describeControl).join("\n"),
    "",
    "## Auditor-correction patterns to apply",
    describeCorrections(snapshot.corrections),
    "",
    "Return the JSON object described in the system prompt.",
  ].join("\n");
}

/** Convenience: assemble the full chat payload for a draft completion call. */
export function buildPolicyPrompt(snapshot: PolicySnapshot): {
  system: string;
  user: string;
} {
  return {
    system: DRAFT_POLICY_SYSTEM,
    user: buildPolicyUserPrompt(snapshot),
  };
}

/** Build the chat payload for regenerating a single clause. */
export function buildRegenerateClausePrompt(
  snapshot: PolicySnapshot,
  clauseHeading: string,
  currentBody: string,
  focusControlId: string | null,
): { system: string; user: string } {
  const controls = focusControlId
    ? snapshot.controls.filter((c) => c.controlId === focusControlId)
    : snapshot.controls;
  const user = [
    `## Policy: ${snapshot.title}`,
    `## Clause to regenerate: ${clauseHeading}`,
    "",
    "## Current body",
    currentBody || "(empty)",
    "",
    "## Controls and evidence available to ground this clause",
    (controls.length > 0 ? controls : snapshot.controls)
      .map(describeControl)
      .join("\n"),
    "",
    "## Auditor-correction patterns to apply",
    describeCorrections(snapshot.corrections),
    "",
    "Return the JSON object described in the system prompt.",
  ].join("\n");
  return { system: REGENERATE_CLAUSE_SYSTEM, user };
}

/** Coerce an unknown JSON value into a trimmed string, or "". */
function asText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  return "";
}

/**
 * Keep only artifact ids that were actually offered in the snapshot — the single
 * most important grounding guard: a model that hallucinates an id cannot smuggle
 * it into a citation, so a clause citing only invented ids becomes uncited.
 */
function validateArtifactIds(raw: unknown, validIds: ReadonlySet<string>): string[] {
  if (!Array.isArray(raw)) return [];
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const id = asText(entry);
    if (id && validIds.has(id) && !seen.has(id)) {
      seen.add(id);
      kept.push(id);
    }
  }
  return kept;
}

/** Normalize one raw clause object into a ParsedClause (or null if unusable). */
function normalizeClause(
  raw: unknown,
  validIds: ReadonlySet<string>,
): ParsedClause | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const heading = asText(obj.heading);
  const body = asText(obj.body);
  if (!body && !heading) return null;
  const controlRaw = asText(obj.control_id ?? obj.controlId);
  const controlId = controlRaw.length > 0 ? controlRaw.toUpperCase() : null;
  const artifactIds = validateArtifactIds(obj.artifact_ids ?? obj.artifactIds, validIds);
  return {
    heading: heading || "Clause",
    body,
    controlId,
    artifactIds,
  };
}

/** Extract the outermost JSON object/array substring from a possibly-noisy reply. */
function extractJson(raw: string): string | null {
  const firstBrace = raw.indexOf("{");
  const firstBracket = raw.indexOf("[");
  const start =
    firstBracket !== -1 && (firstBrace === -1 || firstBracket < firstBrace)
      ? firstBracket
      : firstBrace;
  if (start === -1) return null;
  const open = raw[start];
  const close = open === "[" ? "]" : "}";
  const end = raw.lastIndexOf(close);
  if (end <= start) return null;
  return raw.slice(start, end + 1);
}

/**
 * Parse and defensively validate the model's reply into clauses, dropping any
 * citation that is not in `validArtifactIds`. Tolerates the model wrapping the
 * JSON in prose or fences and accepts either {clauses:[...]} or a bare array.
 * Returns [] on any malformed reply so a bad completion never crashes drafting.
 */
export function parsePolicyDraft(
  raw: string,
  validArtifactIds: ReadonlySet<string>,
): ParsedClause[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  const slice = extractJson(raw);
  if (!slice) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(slice);
  } catch {
    return [];
  }

  let rawClauses: unknown;
  if (Array.isArray(parsed)) {
    rawClauses = parsed;
  } else if (parsed && typeof parsed === "object") {
    rawClauses = (parsed as Record<string, unknown>).clauses;
  }
  if (!Array.isArray(rawClauses)) return [];

  const clauses: ParsedClause[] = [];
  for (const entry of rawClauses) {
    const clause = normalizeClause(entry, validArtifactIds);
    if (clause) clauses.push(clause);
  }
  return clauses;
}

/** Parse the single-clause regeneration reply, or null on a malformed reply. */
export function parseClauseDraft(
  raw: string,
  validArtifactIds: ReadonlySet<string>,
): ParsedClause | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  const slice = extractJson(raw);
  if (!slice) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(slice);
  } catch {
    return null;
  }
  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      const clause = normalizeClause(entry, validArtifactIds);
      if (clause) return clause;
    }
    return null;
  }
  return normalizeClause(parsed, validArtifactIds);
}
