/**
 * Prompt for the map_control_evidence agent tool (F1-004).
 *
 * The mapper (lib/soc2/mapping.ts) handles unambiguous artifacts with
 * deterministic rules; only genuinely ambiguous artifacts reach the LLM. This
 * module builds the grounded, structured-output prompt the gateway call uses —
 * grounding-by-citation is the hallucination control the design mandates, so
 * the model is told to map ONLY to a control from the supplied candidate list
 * and to express uncertainty as a numeric confidence rather than inventing a
 * fit.
 */

import { CONTROL_LIBRARY, type Soc2Control } from "../control-library";

/** The normalized evidence artifact handed to the mapper. */
export interface MappableArtifact {
  readonly id: string;
  readonly provider: string;
  readonly resourceType: string;
  readonly resourceArn: string | null;
  readonly resourceId: string | null;
  readonly observedValue: unknown;
  readonly summary: string | null;
}

/** The structured decision the agent tool must return. */
export interface MappingDecision {
  /** Candidate control CC id, or null if no control fits. */
  readonly controlId: string | null;
  /** Model confidence 0-1 that the artifact is evidence for controlId. */
  readonly confidence: number;
  /** One-sentence, non-expert rationale. */
  readonly rationale: string;
}

/** System prompt — fixed behavioural contract for the mapping agent. */
export const MAP_CONTROL_EVIDENCE_SYSTEM = [
  "You are a SOC 2 evidence-mapping assistant for a continuous-compliance product.",
  "You are given ONE piece of evidence collected from a customer's cloud or source-control account,",
  "and a closed list of candidate SOC 2 Common-Criteria controls.",
  "Your job: decide which single candidate control this evidence best supports, and how confident you are.",
  "",
  "Hard rules:",
  "1. You may ONLY choose a control_id from the supplied candidate list. Never invent a control.",
  "2. If no candidate genuinely fits, return control_id = null with confidence 0.",
  "3. confidence is a number between 0 and 1. Be honest: borderline fits score below 0.7 so a human reviews them.",
  "4. rationale is ONE sentence in plain, non-expert English — no SOC 2 jargon, no control numbers.",
  "5. Respond with a single JSON object: {\"control_id\": string|null, \"confidence\": number, \"rationale\": string}.",
  "Do not add commentary before or after the JSON.",
].join("\n");

/** Render a compact description of a candidate control for the prompt. */
function describeControl(control: Soc2Control): string {
  const types = control.artifactTypes.join(", ");
  return [
    `- ${control.controlId} — ${control.title}`,
    `  intent: ${control.intent}`,
    `  typical evidence: ${types}`,
  ].join("\n");
}

/**
 * Build the user-message content for one artifact. `candidateControls` narrows
 * the closed list to the controls whose artifact_types plausibly relate to the
 * artifact; when empty, the full library is offered so the model can still
 * decline cleanly (returning null).
 */
export function buildMappingUserPrompt(
  artifact: MappableArtifact,
  candidateControls: readonly Soc2Control[],
): string {
  const candidates =
    candidateControls.length > 0 ? candidateControls : CONTROL_LIBRARY;

  let observed: string;
  try {
    observed = JSON.stringify(artifact.observedValue ?? {}, null, 0);
  } catch {
    observed = "{}";
  }
  // Keep the observed blob bounded so one noisy artifact can't blow the context.
  if (observed.length > 1200) observed = `${observed.slice(0, 1200)}…`;

  return [
    "## Evidence artifact",
    `provider: ${artifact.provider}`,
    `resource_type: ${artifact.resourceType}`,
    `resource_arn: ${artifact.resourceArn ?? "(none)"}`,
    `resource_id: ${artifact.resourceId ?? "(none)"}`,
    `summary: ${artifact.summary ?? "(none)"}`,
    `observed_value: ${observed}`,
    "",
    "## Candidate controls (choose at most one)",
    candidates.map(describeControl).join("\n"),
    "",
    "Return the JSON object described in the system prompt.",
  ].join("\n");
}

/** Convenience: assemble the full chat payload for a gateway completion call. */
export function buildMappingPrompt(
  artifact: MappableArtifact,
  candidateControls: readonly Soc2Control[],
): { system: string; user: string } {
  return {
    system: MAP_CONTROL_EVIDENCE_SYSTEM,
    user: buildMappingUserPrompt(artifact, candidateControls),
  };
}

/**
 * Parse and defensively validate the agent's JSON reply into a MappingDecision.
 * Tolerates the model wrapping the JSON in prose or fences; clamps confidence
 * into [0,1]; falls back to a safe "no decision" result on any malformed reply
 * so a bad completion never crashes the mapper.
 */
export function parseMappingDecision(raw: string): MappingDecision {
  const fallback: MappingDecision = {
    controlId: null,
    confidence: 0,
    rationale: "The assistant did not return a usable mapping decision.",
  };
  if (typeof raw !== "string" || raw.trim().length === 0) return fallback;

  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return fallback;

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return fallback;
  }

  const rawControl = parsed.control_id ?? parsed.controlId;
  const controlId =
    typeof rawControl === "string" && rawControl.trim().length > 0
      ? rawControl.trim().toUpperCase()
      : null;

  const rawConfidence = parsed.confidence;
  let confidence =
    typeof rawConfidence === "number" && Number.isFinite(rawConfidence)
      ? rawConfidence
      : 0;
  confidence = Math.max(0, Math.min(1, confidence));

  const rawRationale = parsed.rationale;
  const rationale =
    typeof rawRationale === "string" && rawRationale.trim().length > 0
      ? rawRationale.trim()
      : "Mapped by the evidence assistant.";

  // A control the model invented (not in the library) is discarded.
  const valid =
    controlId !== null &&
    CONTROL_LIBRARY.some((c) => c.controlId.toUpperCase() === controlId);

  return {
    controlId: valid ? controlId : null,
    confidence: valid ? confidence : 0,
    rationale,
  };
}
