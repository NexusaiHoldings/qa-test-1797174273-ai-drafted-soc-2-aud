/**
 * SOC 2 control-to-evidence mapper (F1-004).
 *
 * Two-stage mapping, per the design:
 *   1. DETERMINISTIC rules handle unambiguous artifacts (e.g. a root-account
 *      MFA artifact → CC6.1 at high confidence). These are pure, repeatable and
 *      need no LLM call.
 *   2. The map_control_evidence AGENT TOOL handles ambiguous artifacts — ones
 *      whose resource_type maps to several controls or to none cleanly. The
 *      agent returns {control_id, confidence, rationale}; it is grounded on the
 *      closed candidate list so it can never invent a control.
 *
 * Every mapping is written to soc2_control_mappings as `proposed` with a 0-1
 * confidence. Mappings UNDER the 0.7 floor are additionally routed to the
 * operator review queue (liability_assessor: 'control-to-evidence mapping
 * sign-off') — no mapping is auto-confirmed; a human confirms/rejects.
 */

import type { Db } from "@nexus/identity-and-access/api/_lib/db";
import {
  CONTROL_LIBRARY,
  controlsForResourceType,
  getControl,
  type Soc2Control,
} from "./control-library";
import {
  buildMappingPrompt,
  parseMappingDecision,
  type MappableArtifact,
  type MappingDecision,
} from "./prompts/mapping";

/** Confidence at/above which a mapping is trusted enough to skip the review queue. */
export const CONFIDENCE_FLOOR = 0.7;

/** A normalized evidence artifact row read from soc2_evidence_artifacts. */
export interface EvidenceArtifactRow {
  id: string;
  organization_id: string;
  connection_id: string | null;
  provider: string;
  control_id: string | null;
  resource_type: string;
  resource_arn: string | null;
  resource_id: string | null;
  observed_value: unknown;
  summary: string | null;
  confidence: string | number | null;
  collected_at: string;
}

/** Outcome of mapping a single artifact. */
export interface MappingResult {
  readonly artifactId: string;
  readonly controlId: string | null;
  readonly confidence: number;
  readonly status: "proposed" | "confirmed" | "rejected";
  readonly method: "deterministic" | "agent";
  readonly rationale: string;
  readonly routedToReview: boolean;
  readonly mappingId: string | null;
}

/**
 * Deterministic rules keyed by resource_type. Only resource_types that map to
 * exactly ONE control unambiguously live here; multi-control types (iam_user,
 * iam_role, iam_policy, …) are intentionally omitted so they fall through to the
 * agent. A root-MFA / account-MFA artifact is the canonical example from the
 * spec: it maps straight to CC6.1.
 */
interface DeterministicRule {
  readonly controlId: string;
  readonly confidence: number;
  readonly rationale: string;
}

const DETERMINISTIC_RULES: Readonly<Record<string, DeterministicRule>> = {
  iam_root_mfa: {
    controlId: "CC6.1",
    confidence: 0.98,
    rationale: "The root account has multi-factor authentication turned on.",
  },
  iam_account_mfa: {
    controlId: "CC6.1",
    confidence: 0.95,
    rationale: "Account sign-in is protected by multi-factor authentication.",
  },
  account_password_policy: {
    controlId: "CC6.1",
    confidence: 0.9,
    rationale: "A password strength policy is enforced for sign-in.",
  },
  s3_bucket_encryption: {
    controlId: "CC6.7",
    confidence: 0.95,
    rationale: "Stored data in this bucket is encrypted at rest.",
  },
  kms_key: {
    controlId: "CC6.7",
    confidence: 0.85,
    rationale: "An encryption key is managed for protecting stored data.",
  },
  ebs_volume: {
    controlId: "CC6.7",
    confidence: 0.8,
    rationale: "This disk volume's encryption-at-rest state is recorded.",
  },
  security_group: {
    controlId: "CC6.6",
    confidence: 0.9,
    rationale: "Network firewall rules control who can reach this system.",
  },
  network_acl: {
    controlId: "CC6.6",
    confidence: 0.85,
    rationale: "Network access-control rules restrict inbound traffic.",
  },
  config_recorder: {
    controlId: "CC7.1",
    confidence: 0.95,
    rationale: "Infrastructure configuration is being continuously recorded.",
  },
  config_rule: {
    controlId: "CC7.1",
    confidence: 0.9,
    rationale: "A rule automatically checks this configuration for drift.",
  },
  cloudtrail_trail: {
    controlId: "CC7.2",
    confidence: 0.95,
    rationale: "Account activity is being logged for monitoring.",
  },
  cloudwatch_alarm: {
    controlId: "CC7.2",
    confidence: 0.8,
    rationale: "An alarm watches for a security-relevant condition.",
  },
  guardduty_detector: {
    controlId: "CC7.3",
    confidence: 0.92,
    rationale: "Threat detection is enabled to spot suspicious activity.",
  },
  guardduty_finding: {
    controlId: "CC7.3",
    confidence: 0.85,
    rationale: "A threat-detection finding was captured for evaluation.",
  },
  github_branch_protection: {
    controlId: "CC8.1",
    confidence: 0.92,
    rationale: "Production branches require review before changes merge.",
  },
  github_app_installation: {
    controlId: "CC9.2",
    confidence: 0.85,
    rationale: "A third-party app with access is recorded for risk review.",
  },
  oauth_grant: {
    controlId: "CC9.2",
    confidence: 0.8,
    rationale: "A third-party OAuth integration is inventoried for risk review.",
  },
  iam_access_key: {
    controlId: "CC6.3",
    confidence: 0.75,
    rationale: "An access key's age/usage is tracked for timely removal.",
  },
};

/** Coerce a DB numeric/string confidence into a safe number in [0,1]. */
function toConfidence(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const n = typeof value === "number" ? value : Number.parseFloat(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/** Adapt a DB row into the agent tool's MappableArtifact shape. */
function toMappable(row: EvidenceArtifactRow): MappableArtifact {
  return {
    id: row.id,
    provider: row.provider,
    resourceType: row.resource_type,
    resourceArn: row.resource_arn,
    resourceId: row.resource_id,
    observedValue: row.observed_value,
    summary: row.summary,
  };
}

/** Apply the deterministic rule table; null when the type is ambiguous/unknown. */
export function applyDeterministicRule(
  row: EvidenceArtifactRow,
): MappingDecision | null {
  const rule = DETERMINISTIC_RULES[row.resource_type.trim().toLowerCase()];
  if (!rule) return null;
  // Guard against a rule pointing at a control that isn't in the library.
  if (!getControl(rule.controlId)) return null;
  return {
    controlId: rule.controlId,
    confidence: rule.confidence,
    rationale: rule.rationale,
  };
}

/**
 * Deterministic fallback used when no LLM gateway is configured (or the gateway
 * call fails). Scores the artifact against its candidate controls by how
 * specifically its resource_type and observed-value keywords match, so the
 * mapper still produces a sensible, review-gated proposal offline.
 */
function heuristicMapping(
  artifact: MappableArtifact,
  candidates: readonly Soc2Control[],
): MappingDecision {
  if (candidates.length === 0) {
    return {
      controlId: null,
      confidence: 0,
      rationale:
        "This evidence doesn't clearly match any SOC 2 control yet; a reviewer should take a look.",
    };
  }

  // The fewer controls a resource_type could satisfy, the more confident the
  // single best candidate is. A sole candidate is a near-certain fit.
  const best = candidates[0];
  const spread = candidates.length;
  const base = spread === 1 ? 0.72 : spread === 2 ? 0.55 : 0.45;

  // A matching keyword in the summary nudges confidence but never past the
  // review floor on its own — ambiguous artifacts stay human-reviewed.
  const haystack = `${artifact.summary ?? ""} ${artifact.resourceType}`.toLowerCase();
  const keywordHit = best.artifactTypes.some((t) =>
    haystack.includes(t.replace(/_/g, " ")),
  );
  const confidence = Math.min(0.69, base + (keywordHit ? 0.1 : 0));

  return {
    controlId: best.controlId,
    confidence,
    rationale: `This looks related to "${best.title.toLowerCase()}" but isn't a clear-cut match, so it's queued for review.`,
  };
}

/**
 * Invoke the map_control_evidence agent tool for an ambiguous artifact. If an
 * LLM gateway is configured (LLM_GATEWAY_URL), POST the grounded prompt and
 * parse the structured reply; otherwise (or on any error) fall back to the
 * deterministic heuristic so mapping never hard-fails. Never calls a vendor SDK
 * directly — all model traffic goes through the zero-retention gateway proxy.
 */
export async function callMapControlEvidence(
  artifact: MappableArtifact,
  candidates: readonly Soc2Control[],
): Promise<MappingDecision> {
  const gatewayUrl = process.env.LLM_GATEWAY_URL;
  if (!gatewayUrl) {
    return heuristicMapping(artifact, candidates);
  }

  const { system, user } = buildMappingPrompt(artifact, candidates);
  try {
    const res = await fetch(`${gatewayUrl.replace(/\/$/, "")}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${process.env.LLM_GATEWAY_TOKEN ?? ""}`,
      },
      body: JSON.stringify({
        model: process.env.LLM_GATEWAY_MODEL ?? "claude-sonnet-5",
        max_tokens: 400,
        temperature: 0,
        system,
        messages: [{ role: "user", content: user }],
      }),
    });

    if (!res.ok) {
      return heuristicMapping(artifact, candidates);
    }
    const payload = (await res.json()) as {
      content?: Array<{ text?: string }>;
      output_text?: string;
    };
    const text =
      payload.content?.map((c) => c.text ?? "").join("") ??
      payload.output_text ??
      "";
    const decision = parseMappingDecision(text);
    // The gateway may hallucinate a control outside the candidate set; keep only
    // a decision whose control is one of the candidates we offered.
    if (
      decision.controlId &&
      !candidates.some(
        (c) => c.controlId.toUpperCase() === decision.controlId,
      )
    ) {
      return heuristicMapping(artifact, candidates);
    }
    return decision;
  } catch {
    return heuristicMapping(artifact, candidates);
  }
}

/**
 * Persist a mapping decision for one artifact. Writes/updates the
 * soc2_control_mappings row as `proposed`, stamps the artifact's control_id,
 * and — when confidence is below the floor — routes it to the operator review
 * queue. Returns the structured result for logging / UI.
 */
export async function persistMapping(
  db: Db,
  organizationId: string,
  artifact: EvidenceArtifactRow,
  decision: MappingDecision,
  method: "deterministic" | "agent",
): Promise<MappingResult> {
  // No control matched — nothing to persist; the artifact stays unmapped so a
  // later pass (or a human) can revisit it.
  if (!decision.controlId) {
    return {
      artifactId: artifact.id,
      controlId: null,
      confidence: 0,
      status: "proposed",
      method,
      rationale: decision.rationale,
      routedToReview: false,
      mappingId: null,
    };
  }

  const confidence = Math.max(0, Math.min(1, decision.confidence));
  const rows = await db.query<{ id: string }>(
    `INSERT INTO soc2_control_mappings
       (organization_id, control_id, artifact_id, confidence, status, method, rationale)
     VALUES ($1, $2, $3, $4, 'proposed', $5, $6)
     ON CONFLICT (organization_id, control_id, artifact_id) DO UPDATE SET
       confidence = EXCLUDED.confidence,
       method = EXCLUDED.method,
       rationale = EXCLUDED.rationale,
       status = CASE
         WHEN soc2_control_mappings.status = 'rejected' THEN soc2_control_mappings.status
         ELSE 'proposed'
       END,
       updated_at = now()
     RETURNING id`,
    organizationId,
    decision.controlId,
    artifact.id,
    confidence,
    method,
    decision.rationale,
  );
  const mappingId = rows[0]?.id ?? null;

  // Stamp the artifact with its resolved control for deterministic retrieval.
  await db.execute(
    `UPDATE soc2_evidence_artifacts
        SET control_id = $1, confidence = $2
      WHERE id = $3 AND organization_id = $4`,
    decision.controlId,
    confidence,
    artifact.id,
    organizationId,
  );

  let routedToReview = false;
  if (mappingId && confidence < CONFIDENCE_FLOOR) {
    await db.execute(
      `INSERT INTO soc2_review_queue
         (organization_id, item_type, mapping_id, control_id, artifact_id, reason, confidence, status)
       VALUES ($1, 'control_mapping', $2, $3, $4, $5, $6, 'open')
       ON CONFLICT (organization_id, mapping_id) DO UPDATE SET
         reason = EXCLUDED.reason,
         confidence = EXCLUDED.confidence,
         control_id = EXCLUDED.control_id,
         artifact_id = EXCLUDED.artifact_id,
         status = 'open'`,
      organizationId,
      mappingId,
      decision.controlId,
      artifact.id,
      `Low-confidence mapping (${confidence.toFixed(2)}) needs sign-off: ${decision.rationale}`,
      confidence,
    );
    routedToReview = true;
  }

  return {
    artifactId: artifact.id,
    controlId: decision.controlId,
    confidence,
    status: "proposed",
    method,
    rationale: decision.rationale,
    routedToReview,
    mappingId,
  };
}

/**
 * Map ONE artifact: deterministic rule first, agent tool for the ambiguous
 * ones, then persist. Returns the structured result.
 */
export async function mapArtifact(
  db: Db,
  organizationId: string,
  artifact: EvidenceArtifactRow,
): Promise<MappingResult> {
  const deterministic = applyDeterministicRule(artifact);
  if (deterministic) {
    return persistMapping(db, organizationId, artifact, deterministic, "deterministic");
  }

  const candidates = controlsForResourceType(artifact.resource_type);
  const decision = await callMapControlEvidence(toMappable(artifact), candidates);
  return persistMapping(db, organizationId, artifact, decision, "agent");
}

/**
 * Map every still-unmapped evidence artifact for an organization. Bounded by
 * `limit` so a single serverless invocation stays inside Vercel's timeout; the
 * weekly re-scan cron calls this repeatedly until it drains.
 */
export async function mapEvidenceForOrg(
  db: Db,
  organizationId: string,
  limit = 200,
): Promise<MappingResult[]> {
  const artifacts = await db.query<EvidenceArtifactRow>(
    `SELECT id, organization_id, connection_id, provider, control_id,
            resource_type, resource_arn, resource_id, observed_value, summary,
            confidence, collected_at
       FROM soc2_evidence_artifacts
      WHERE organization_id = $1
        AND control_id IS NULL
      ORDER BY collected_at ASC
      LIMIT $2`,
    organizationId,
    limit,
  );

  const results: MappingResult[] = [];
  for (const artifact of artifacts) {
    try {
      results.push(await mapArtifact(db, organizationId, artifact));
    } catch {
      // One bad artifact must not abort the whole batch — skip and continue.
      results.push({
        artifactId: artifact.id,
        controlId: null,
        confidence: 0,
        status: "proposed",
        method: "deterministic",
        rationale: "Mapping failed for this artifact and will be retried.",
        routedToReview: false,
        mappingId: null,
      });
    }
  }
  return results;
}

/** One entry in a control's evidence ledger (artifact + its mapping). */
export interface EvidenceLedgerEntry {
  readonly artifactId: string;
  readonly mappingId: string | null;
  readonly provider: string;
  readonly resourceType: string;
  readonly resourceArn: string | null;
  readonly resourceId: string | null;
  readonly observedValue: unknown;
  readonly summary: string | null;
  readonly collectedAt: string;
  readonly confidence: number;
  readonly status: "proposed" | "confirmed" | "rejected";
  readonly method: string;
  readonly rationale: string | null;
}

interface LedgerRow {
  artifact_id: string;
  mapping_id: string | null;
  provider: string;
  resource_type: string;
  resource_arn: string | null;
  resource_id: string | null;
  observed_value: unknown;
  summary: string | null;
  collected_at: string;
  confidence: string | number | null;
  status: string | null;
  method: string | null;
  rationale: string | null;
}

/**
 * Read the stacked evidence ledger for one control in one org — every artifact
 * mapped to the control, newest evidence first, with its mapping confidence and
 * status for the /controls/[id] right-hand column.
 */
export async function getEvidenceLedger(
  db: Db,
  organizationId: string,
  controlId: string,
): Promise<EvidenceLedgerEntry[]> {
  const rows = await db.query<LedgerRow>(
    `SELECT
        a.id AS artifact_id,
        m.id AS mapping_id,
        a.provider AS provider,
        a.resource_type AS resource_type,
        a.resource_arn AS resource_arn,
        a.resource_id AS resource_id,
        a.observed_value AS observed_value,
        a.summary AS summary,
        a.collected_at AS collected_at,
        COALESCE(m.confidence, a.confidence) AS confidence,
        m.status AS status,
        m.method AS method,
        m.rationale AS rationale
       FROM soc2_control_mappings m
       JOIN soc2_evidence_artifacts a
         ON a.id = m.artifact_id AND a.organization_id = m.organization_id
      WHERE m.organization_id = $1
        AND m.control_id = $2
        AND m.status <> 'rejected'
      ORDER BY a.collected_at DESC`,
    organizationId,
    controlId.toUpperCase(),
  );

  return rows.map((row) => {
    const status: EvidenceLedgerEntry["status"] =
      row.status === "confirmed" || row.status === "rejected"
        ? row.status
        : "proposed";
    return {
      artifactId: row.artifact_id,
      mappingId: row.mapping_id,
      provider: row.provider,
      resourceType: row.resource_type,
      resourceArn: row.resource_arn,
      resourceId: row.resource_id,
      observedValue: row.observed_value,
      summary: row.summary,
      collectedAt: row.collected_at,
      confidence: toConfidence(row.confidence),
      status,
      method: row.method ?? "deterministic",
      rationale: row.rationale,
    };
  });
}

/**
 * Operator sign-off entry point: confirm or reject a mapping and close its
 * review-queue item. Returns true when a row was updated. Used by the operator
 * review console (and safe to call from a server action).
 */
export async function setMappingStatus(
  db: Db,
  organizationId: string,
  mappingId: string,
  status: "confirmed" | "rejected",
  reviewerUserId: string | null,
): Promise<boolean> {
  const rows = await db.query<{ id: string }>(
    `UPDATE soc2_control_mappings
        SET status = $1, reviewed_by = $2, reviewed_at = now(), updated_at = now()
      WHERE id = $3 AND organization_id = $4
      RETURNING id`,
    status,
    reviewerUserId,
    mappingId,
    organizationId,
  );
  if (rows.length === 0) return false;

  await db.execute(
    `UPDATE soc2_review_queue
        SET status = 'resolved', resolved_by = $1, resolved_at = now()
      WHERE organization_id = $2 AND mapping_id = $3 AND status = 'open'`,
    reviewerUserId,
    organizationId,
    mappingId,
  );
  return true;
}

/** Re-export the library so pages can import controls + mapping from one module. */
export { CONTROL_LIBRARY };
