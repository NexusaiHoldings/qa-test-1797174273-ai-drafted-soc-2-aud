/**
 * Grounded policy drafter (F1-005).
 *
 * The core value loop: it replaces 40-60 hours of manual policy writing and a
 * $30-80K consultant engagement. For each of the 8 SOC 2 policies it:
 *   1. assembles a deterministic SNAPSHOT — the controls the policy covers, the
 *      confirmed/proposed evidence artifacts mapped to those controls, and any
 *      recalled auditor-correction patterns;
 *   2. invokes draft_policy_from_snapshot (the gateway LLM call, with a
 *      deterministic heuristic fallback so drafting never hard-fails offline);
 *   3. parses the output into clauses, persists them to soc2_policy_versions, and
 *      writes one soc2_policy_citations row per clause-to-artifact link.
 *
 * Grounding by citation is the hallucination control: a clause with zero
 * citations is marked `uncited`, and a version with ANY uncited clause cannot be
 * approved. Approval never marks the version 'approved' directly — it submits it
 * to the operator review queue (soc2_policy_reviews) and moves status to
 * 'in_review'; a human transitions it to 'approved' later.
 *
 * All model traffic goes through the zero-retention gateway proxy — no vendor SDK
 * is ever called directly.
 */

import { randomUUID } from "node:crypto";
import type { Db } from "@nexus/identity-and-access/api/_lib/db";
import { getControl } from "./control-library";
import {
  buildPolicyPrompt,
  buildRegenerateClausePrompt,
  parseClauseDraft,
  parsePolicyDraft,
  type EvidenceRef,
  type ParsedClause,
  type PolicyControlContext,
  type PolicyCorrectionRef,
  type PolicySnapshot,
} from "./prompts/policy";

/** Lifecycle statuses a policy version can hold. */
export type PolicyStatus = "draft" | "in_review" | "approved" | "archived";

/** One definition in the fixed 8-policy catalogue (shared reference data). */
export interface PolicyDefinition {
  /** Stable catalogue key used in URLs and storage. */
  readonly policyKey: string;
  /** Human title shown on the shelf and editor. */
  readonly title: string;
  /** One-line description for the cover card. */
  readonly description: string;
  /** Plain-English scope statement seeded into the draft. */
  readonly scope: string;
  /** The SOC 2 controls this policy must cover (CC ids from the library). */
  readonly controlIds: readonly string[];
}

/**
 * The 8 policies every SOC 2 customer needs. Order is the display order on the
 * /policies shelf. Each maps to controls from lib/soc2/control-library so the
 * drafter can assemble real evidence for them.
 */
export const POLICY_CATALOG: readonly PolicyDefinition[] = [
  {
    policyKey: "access_control",
    title: "Access Control Policy",
    description:
      "Who can reach your systems and data, how access is granted, and how it is taken away.",
    scope:
      "Covers how the organization authenticates users, provisions and removes access, and enforces least privilege across production systems and source control.",
    controlIds: ["CC6.1", "CC6.2", "CC6.3"],
  },
  {
    policyKey: "change_management",
    title: "Change Management Policy",
    description:
      "How changes to production are reviewed, approved and traced before they ship.",
    scope:
      "Covers how code and infrastructure changes are proposed, peer-reviewed, approved and recorded so that unauthorized or risky changes are caught before release.",
    controlIds: ["CC8.1"],
  },
  {
    policyKey: "incident_response",
    title: "Incident Response Policy",
    description:
      "How security events are detected, evaluated, escalated and resolved.",
    scope:
      "Covers how the organization detects potential security incidents, decides whether they are real, assigns ownership, and communicates and recovers from them.",
    controlIds: ["CC7.3", "CC7.2"],
  },
  {
    policyKey: "logging_monitoring",
    title: "Logging & Monitoring Policy",
    description:
      "What activity is logged, how long logs are kept, and how they are watched.",
    scope:
      "Covers the logging of security-relevant activity across infrastructure, the retention of those logs, and the alerting that surfaces anomalies for review.",
    controlIds: ["CC7.1", "CC7.2"],
  },
  {
    policyKey: "acceptable_use",
    title: "Acceptable Use Policy",
    description:
      "The rules everyone follows when using company systems, accounts and data.",
    scope:
      "Covers the responsibilities of everyone with access to company systems — strong authentication, protecting credentials, and using only the access they are granted.",
    controlIds: ["CC6.1", "CC6.3"],
  },
  {
    policyKey: "data_classification_encryption",
    title: "Data Classification & Encryption Policy",
    description:
      "How data is classified and protected, at rest and in transit.",
    scope:
      "Covers how the organization classifies the data it holds and the encryption and network controls that protect it while stored and while moving across the network.",
    controlIds: ["CC6.7", "CC6.6"],
  },
  {
    policyKey: "vendor_management",
    title: "Vendor Management Policy",
    description:
      "How third parties that can touch your data are inventoried and risk-reviewed.",
    scope:
      "Covers how the organization inventories third-party integrations, apps and cross-account access, and reviews the risk each one introduces.",
    controlIds: ["CC9.2"],
  },
  {
    policyKey: "business_continuity",
    title: "Business Continuity Policy",
    description:
      "How the organization stays resilient and recovers when something goes wrong.",
    scope:
      "Covers how the organization monitors for disruption, responds to incidents that threaten availability, and recovers operations and data.",
    controlIds: ["CC7.3", "CC7.1"],
  },
];

/** One citation stored inline on a clause (and mirrored to the citations table). */
export interface ClauseCitation {
  readonly artifactId: string;
  readonly controlId: string | null;
  readonly snippet: string;
}

/** A clause as stored in the version's `clauses` JSONB and returned to the UI. */
export interface PolicyClause {
  readonly id: string;
  readonly index: number;
  readonly heading: string;
  readonly body: string;
  readonly controlId: string | null;
  readonly uncited: boolean;
  readonly citations: ClauseCitation[];
}

/** A persisted policy version. */
export interface PolicyVersion {
  readonly id: string;
  readonly policyKey: string;
  readonly title: string;
  readonly versionNumber: number;
  readonly status: PolicyStatus;
  readonly summary: string | null;
  readonly clauses: PolicyClause[];
  readonly clauseCount: number;
  readonly citedClauseCount: number;
  readonly uncitedClauseCount: number;
  readonly citationCoverage: number;
  readonly model: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** A card on the /policies document shelf. */
export interface PolicyShelfCard {
  readonly definition: PolicyDefinition;
  readonly versionNumber: number | null;
  readonly status: PolicyStatus | null;
  readonly citationCoverage: number;
  readonly clauseCount: number;
  readonly uncitedClauseCount: number;
  readonly updatedAt: string | null;
}

/** An artifact rendered in the sticky evidence rail. */
export interface EvidenceRailArtifact {
  readonly artifactId: string;
  readonly provider: string;
  readonly resourceType: string;
  readonly resourceArn: string | null;
  readonly resourceId: string | null;
  readonly summary: string | null;
  readonly controlId: string | null;
}

/** Everything the reading editor needs for one policy. */
export interface PolicyDetail {
  readonly definition: PolicyDefinition;
  readonly version: PolicyVersion | null;
  readonly evidenceRail: EvidenceRailArtifact[];
}

/** Resolve a policy definition by its catalogue key. */
export function getPolicyDefinition(policyKey: string): PolicyDefinition | undefined {
  const key = policyKey.trim().toLowerCase();
  return POLICY_CATALOG.find((p) => p.policyKey === key);
}

/** Coerce a pg numeric/string into a safe number in [0,1]. */
function toUnit(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const n = typeof value === "number" ? value : Number.parseFloat(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

/** Coerce a pg integer/string into a safe non-negative integer. */
function toInt(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const n = typeof value === "number" ? value : Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** A short human label for an evidence artifact, used as a citation snippet. */
function evidenceSnippet(ev: EvidenceRef): string {
  const where = ev.resourceArn ?? ev.resourceId ?? "";
  const summary = ev.summary ?? ev.resourceType;
  return where ? `${ev.resourceType} — ${summary} (${where})` : `${ev.resourceType} — ${summary}`;
}

interface EvidenceQueryRow {
  id: string;
  control_id: string | null;
  provider: string;
  resource_type: string;
  resource_arn: string | null;
  resource_id: string | null;
  summary: string | null;
  status: string | null;
  confidence: string | number | null;
}

interface CorrectionQueryRow {
  pattern: string;
  guidance: string | null;
  control_id: string | null;
}

/**
 * Assemble the deterministic drafting snapshot for one policy: its controls, the
 * evidence mapped to each (confirmed first, then proposed — never rejected), and
 * the recalled auditor-correction patterns scoped to this policy or global.
 */
export async function assemblePolicySnapshot(
  db: Db,
  organizationId: string,
  definition: PolicyDefinition,
): Promise<PolicySnapshot> {
  const controlIds = definition.controlIds.map((c) => c.toUpperCase());

  const evidenceRows = await db.query<EvidenceQueryRow>(
    `SELECT a.id AS id,
            m.control_id AS control_id,
            a.provider AS provider,
            a.resource_type AS resource_type,
            a.resource_arn AS resource_arn,
            a.resource_id AS resource_id,
            a.summary AS summary,
            m.status AS status,
            COALESCE(m.confidence, a.confidence) AS confidence
       FROM soc2_control_mappings m
       JOIN soc2_evidence_artifacts a
         ON a.id = m.artifact_id AND a.organization_id = m.organization_id
      WHERE m.organization_id = $1
        AND m.control_id = ANY($2::text[])
        AND m.status <> 'rejected'
      ORDER BY (m.status = 'confirmed') DESC, COALESCE(m.confidence, a.confidence) DESC NULLS LAST`,
    organizationId,
    controlIds,
  );

  const byControl = new Map<string, EvidenceRef[]>();
  for (const row of evidenceRows) {
    const controlId = (row.control_id ?? "").toUpperCase();
    const ref: EvidenceRef = {
      artifactId: row.id,
      controlId: controlId || null,
      provider: row.provider,
      resourceType: row.resource_type,
      resourceArn: row.resource_arn,
      resourceId: row.resource_id,
      summary: row.summary,
      status: row.status ?? "proposed",
      confidence: toUnit(row.confidence),
    };
    const list = byControl.get(controlId) ?? [];
    list.push(ref);
    byControl.set(controlId, list);
  }

  const controls: PolicyControlContext[] = definition.controlIds.map((cid) => {
    const control = getControl(cid);
    return {
      controlId: cid.toUpperCase(),
      title: control?.title ?? cid,
      intent: control?.intent ?? "",
      auditorExpectations: control?.auditorExpectations ?? "",
      evidence: byControl.get(cid.toUpperCase()) ?? [],
    };
  });

  const correctionRows = await db.query<CorrectionQueryRow>(
    `SELECT pattern, guidance, control_id
       FROM soc2_auditor_corrections
      WHERE organization_id = $1
        AND (policy_key = $2 OR policy_key IS NULL)
      ORDER BY created_at DESC
      LIMIT 25`,
    organizationId,
    definition.policyKey,
  );
  const corrections: PolicyCorrectionRef[] = correctionRows.map((r) => ({
    pattern: r.pattern,
    guidance: r.guidance,
    controlId: r.control_id ? r.control_id.toUpperCase() : null,
  }));

  return {
    policyKey: definition.policyKey,
    title: definition.title,
    description: definition.description,
    scope: definition.scope,
    controls,
    corrections,
  };
}

/** Flatten every evidence ref in a snapshot into one lookup by artifact id. */
function indexEvidence(snapshot: PolicySnapshot): Map<string, EvidenceRef> {
  const map = new Map<string, EvidenceRef>();
  for (const control of snapshot.controls) {
    for (const ev of control.evidence) map.set(ev.artifactId, ev);
  }
  return map;
}

/**
 * Deterministic fallback used when no LLM gateway is configured (or the call
 * fails): writes a grounded policy straight from the snapshot. A purpose clause
 * cites the strongest evidence across the whole policy; each control gets a
 * clause citing its own evidence. Controls with no evidence produce an honest
 * uncited clause rather than a fabricated one.
 */
function heuristicDraft(snapshot: PolicySnapshot): ParsedClause[] {
  const clauses: ParsedClause[] = [];

  // Representative evidence for the purpose clause — top item per control.
  const representative: string[] = [];
  for (const control of snapshot.controls) {
    if (control.evidence.length > 0) representative.push(control.evidence[0].artifactId);
  }

  clauses.push({
    heading: "1. Purpose & Scope",
    body: `${snapshot.scope} This policy is grounded in the evidence collected from the organization's connected accounts and is reviewed on a regular cadence. ${
      representative.length > 0
        ? "It reflects the systems and configurations currently observed in the environment."
        : "No evidence has been collected for this policy yet, so this scope statement is provisional until connected-account evidence is available."
    }`,
    controlId: null,
    artifactIds: representative.slice(0, 3),
  });

  let n = 2;
  for (const control of snapshot.controls) {
    const ids = control.evidence.map((e) => e.artifactId).slice(0, 6);
    const grounded = control.evidence.length > 0;
    const evidenceSentence = grounded
      ? `The organization satisfies this through the controls observed in its environment: ${control.evidence
          .slice(0, 4)
          .map((e) => evidenceSnippet(e))
          .join("; ")}.`
      : "No evidence has yet been collected for this control, so this clause is unsupported and must be resolved before approval.";
    clauses.push({
      heading: `${n}. ${control.title} (${control.controlId})`,
      body: `${control.intent} ${control.auditorExpectations} ${evidenceSentence}`.trim(),
      controlId: control.controlId,
      artifactIds: ids,
    });
    n += 1;
  }

  return clauses;
}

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
 * Invoke draft_policy_from_snapshot. POSTs the grounded prompt to the LLM gateway
 * when LLM_GATEWAY_URL is configured and parses the structured reply; otherwise
 * (or on any error / empty parse) falls back to the deterministic heuristic so
 * drafting always produces a grounded document. Never calls a vendor SDK.
 */
export async function draftPolicyFromSnapshot(
  snapshot: PolicySnapshot,
): Promise<{ clauses: ParsedClause[]; model: string | null }> {
  const validIds = new Set(indexEvidence(snapshot).keys());
  const gatewayUrl = process.env.LLM_GATEWAY_URL;
  if (!gatewayUrl) {
    return { clauses: heuristicDraft(snapshot), model: null };
  }

  const model = process.env.LLM_GATEWAY_MODEL ?? "claude-sonnet-5";
  const { system, user } = buildPolicyPrompt(snapshot);
  try {
    const res = await fetch(`${gatewayUrl.replace(/\/$/, "")}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${process.env.LLM_GATEWAY_TOKEN ?? ""}`,
      },
      body: JSON.stringify({
        model,
        max_tokens: 2400,
        temperature: 0,
        system,
        messages: [{ role: "user", content: user }],
      }),
    });
    if (!res.ok) {
      return { clauses: heuristicDraft(snapshot), model: null };
    }
    const payload = (await res.json()) as GatewayReply;
    const clauses = parsePolicyDraft(readGatewayText(payload), validIds);
    if (clauses.length === 0) {
      return { clauses: heuristicDraft(snapshot), model: null };
    }
    return { clauses, model };
  } catch {
    return { clauses: heuristicDraft(snapshot), model: null };
  }
}

/** Turn parsed clauses into stored clauses, resolving citation snippets. */
function materializeClauses(
  parsed: ParsedClause[],
  evidenceById: Map<string, EvidenceRef>,
): PolicyClause[] {
  return parsed.map((clause, index) => {
    const citations: ClauseCitation[] = [];
    for (const artifactId of clause.artifactIds) {
      const ev = evidenceById.get(artifactId);
      if (!ev) continue; // grounding guard: only cite artifacts actually in the snapshot
      citations.push({
        artifactId,
        controlId: ev.controlId ?? clause.controlId,
        snippet: evidenceSnippet(ev),
      });
    }
    return {
      id: randomUUID(),
      index,
      heading: clause.heading,
      body: clause.body,
      controlId: clause.controlId,
      uncited: citations.length === 0,
      citations,
    };
  });
}

/** Coverage = share of clauses that carry at least one citation. */
function citationCoverage(clauses: PolicyClause[]): number {
  if (clauses.length === 0) return 0;
  const cited = clauses.filter((c) => !c.uncited).length;
  return cited / clauses.length;
}

/** Write the per-clause citation rows for a version (replacing any prior rows). */
async function writeCitations(
  db: Db,
  organizationId: string,
  versionId: string,
  policyKey: string,
  clauses: PolicyClause[],
): Promise<void> {
  await db.execute(
    `DELETE FROM soc2_policy_citations WHERE organization_id = $1 AND version_id = $2`,
    organizationId,
    versionId,
  );
  for (const clause of clauses) {
    for (const citation of clause.citations) {
      await db.execute(
        `INSERT INTO soc2_policy_citations
           (organization_id, version_id, policy_key, clause_id, artifact_id, control_id, snippet)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (version_id, clause_id, artifact_id) DO UPDATE SET
           control_id = EXCLUDED.control_id,
           snippet = EXCLUDED.snippet`,
        organizationId,
        versionId,
        policyKey,
        clause.id,
        citation.artifactId,
        citation.controlId,
        citation.snippet,
      );
    }
  }
}

interface VersionRow {
  id: string;
  policy_key: string;
  title: string;
  version_number: number | string;
  status: string;
  summary: string | null;
  clauses: unknown;
  clause_count: number | string | null;
  cited_clause_count: number | string | null;
  uncited_clause_count: number | string | null;
  citation_coverage: number | string | null;
  model: string | null;
  created_at: string;
  updated_at: string;
}

/** Parse the stored clauses JSONB into typed PolicyClause objects. */
function parseStoredClauses(raw: unknown): PolicyClause[] {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  return value.map((entry, index) => {
    const obj = (entry ?? {}) as Record<string, unknown>;
    const citationsRaw = Array.isArray(obj.citations) ? obj.citations : [];
    const citations: ClauseCitation[] = citationsRaw.map((c) => {
      const co = (c ?? {}) as Record<string, unknown>;
      return {
        artifactId: String(co.artifactId ?? ""),
        controlId: co.controlId ? String(co.controlId) : null,
        snippet: String(co.snippet ?? ""),
      };
    }).filter((c) => c.artifactId.length > 0);
    return {
      id: String(obj.id ?? randomUUID()),
      index: typeof obj.index === "number" ? obj.index : index,
      heading: String(obj.heading ?? "Clause"),
      body: String(obj.body ?? ""),
      controlId: obj.controlId ? String(obj.controlId) : null,
      uncited: obj.uncited === true || citations.length === 0,
      citations,
    };
  });
}

/** Map a raw version row into a typed PolicyVersion. */
function rowToVersion(row: VersionRow): PolicyVersion {
  const statusRaw = row.status as PolicyStatus;
  const status: PolicyStatus =
    statusRaw === "in_review" || statusRaw === "approved" || statusRaw === "archived"
      ? statusRaw
      : "draft";
  return {
    id: row.id,
    policyKey: row.policy_key,
    title: row.title,
    versionNumber: toInt(row.version_number) || 1,
    status,
    summary: row.summary,
    clauses: parseStoredClauses(row.clauses),
    clauseCount: toInt(row.clause_count),
    citedClauseCount: toInt(row.cited_clause_count),
    uncitedClauseCount: toInt(row.uncited_clause_count),
    citationCoverage: toUnit(row.citation_coverage),
    model: row.model,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Columns selected for a version row, kept in one place for consistency. */
const VERSION_COLUMNS = `id, policy_key, title, version_number, status, summary,
  clauses, clause_count, cited_clause_count, uncited_clause_count,
  citation_coverage, model, created_at, updated_at`;

/**
 * Generate a fresh draft version of one policy. Assembles the snapshot, drafts
 * (gateway or heuristic), materializes clauses + citations, and inserts a new
 * version row with the next version number. Always lands as status 'draft'.
 */
export async function generatePolicyDraft(
  db: Db,
  organizationId: string,
  policyKey: string,
  userId: string | null,
): Promise<PolicyVersion> {
  const definition = getPolicyDefinition(policyKey);
  if (!definition) {
    throw new Error(`Unknown policy: ${policyKey}`);
  }

  const snapshot = await assemblePolicySnapshot(db, organizationId, definition);
  const evidenceById = indexEvidence(snapshot);
  const { clauses: parsed, model } = await draftPolicyFromSnapshot(snapshot);
  const clauses = materializeClauses(parsed, evidenceById);

  const uncited = clauses.filter((c) => c.uncited).length;
  const cited = clauses.length - uncited;
  const coverage = citationCoverage(clauses);

  const nextRows = await db.query<{ next: number | string }>(
    `SELECT COALESCE(MAX(version_number), 0) + 1 AS next
       FROM soc2_policy_versions
      WHERE organization_id = $1 AND policy_key = $2`,
    organizationId,
    definition.policyKey,
  );
  const versionNumber = toInt(nextRows[0]?.next) || 1;

  const summary = `Draft v${versionNumber} — ${cited}/${clauses.length} clauses grounded in evidence.`;

  const inserted = await db.query<VersionRow>(
    `INSERT INTO soc2_policy_versions
       (organization_id, policy_key, title, version_number, status, summary,
        clauses, clause_count, cited_clause_count, uncited_clause_count,
        citation_coverage, model, generated_by)
     VALUES ($1, $2, $3, $4, 'draft', $5, $6::jsonb, $7, $8, $9, $10, $11, $12)
     RETURNING ${VERSION_COLUMNS}`,
    organizationId,
    definition.policyKey,
    definition.title,
    versionNumber,
    summary,
    JSON.stringify(clauses),
    clauses.length,
    cited,
    uncited,
    coverage,
    model,
    userId,
  );

  const version = rowToVersion(inserted[0]);
  await writeCitations(db, organizationId, version.id, definition.policyKey, clauses);
  return version;
}

/** Fetch the latest version of one policy for an org, or null if none exists. */
export async function getLatestVersion(
  db: Db,
  organizationId: string,
  policyKey: string,
): Promise<PolicyVersion | null> {
  const rows = await db.query<VersionRow>(
    `SELECT ${VERSION_COLUMNS}
       FROM soc2_policy_versions
      WHERE organization_id = $1 AND policy_key = $2
      ORDER BY version_number DESC
      LIMIT 1`,
    organizationId,
    policyKey,
  );
  return rows.length > 0 ? rowToVersion(rows[0]) : null;
}

interface ShelfRow {
  policy_key: string;
  version_number: number | string;
  status: string;
  citation_coverage: number | string | null;
  clause_count: number | string | null;
  uncited_clause_count: number | string | null;
  updated_at: string;
}

/**
 * Build the /policies document shelf: one card per catalogue policy, carrying the
 * latest version's number, status and citation coverage (or nulls when the policy
 * has never been drafted — the empty state).
 */
export async function getPolicyShelf(
  db: Db,
  organizationId: string,
): Promise<PolicyShelfCard[]> {
  const rows = await db.query<ShelfRow>(
    `SELECT DISTINCT ON (policy_key)
            policy_key, version_number, status, citation_coverage,
            clause_count, uncited_clause_count, updated_at
       FROM soc2_policy_versions
      WHERE organization_id = $1
      ORDER BY policy_key, version_number DESC`,
    organizationId,
  );
  const byKey = new Map<string, ShelfRow>();
  for (const row of rows) byKey.set(row.policy_key, row);

  return POLICY_CATALOG.map((definition) => {
    const row = byKey.get(definition.policyKey);
    if (!row) {
      return {
        definition,
        versionNumber: null,
        status: null,
        citationCoverage: 0,
        clauseCount: 0,
        uncitedClauseCount: 0,
        updatedAt: null,
      };
    }
    const statusRaw = row.status as PolicyStatus;
    const status: PolicyStatus =
      statusRaw === "in_review" || statusRaw === "approved" || statusRaw === "archived"
        ? statusRaw
        : "draft";
    return {
      definition,
      versionNumber: toInt(row.version_number) || 1,
      status,
      citationCoverage: toUnit(row.citation_coverage),
      clauseCount: toInt(row.clause_count),
      uncitedClauseCount: toInt(row.uncited_clause_count),
      updatedAt: row.updated_at,
    };
  });
}

interface RailRow {
  id: string;
  provider: string;
  resource_type: string;
  resource_arn: string | null;
  resource_id: string | null;
  summary: string | null;
  control_id: string | null;
}

/** Read the distinct artifacts cited across a version for the evidence rail. */
export async function getEvidenceRail(
  db: Db,
  organizationId: string,
  versionId: string,
): Promise<EvidenceRailArtifact[]> {
  const rows = await db.query<RailRow>(
    `SELECT DISTINCT ON (a.id)
            a.id AS id,
            a.provider AS provider,
            a.resource_type AS resource_type,
            a.resource_arn AS resource_arn,
            a.resource_id AS resource_id,
            a.summary AS summary,
            c.control_id AS control_id
       FROM soc2_policy_citations c
       JOIN soc2_evidence_artifacts a
         ON a.id = c.artifact_id AND a.organization_id = c.organization_id
      WHERE c.organization_id = $1 AND c.version_id = $2
      ORDER BY a.id, c.control_id`,
    organizationId,
    versionId,
  );
  return rows.map((row) => ({
    artifactId: row.id,
    provider: row.provider,
    resourceType: row.resource_type,
    resourceArn: row.resource_arn,
    resourceId: row.resource_id,
    summary: row.summary,
    controlId: row.control_id ? row.control_id.toUpperCase() : null,
  }));
}

/** Assemble the full reading-editor payload for one policy. */
export async function getPolicyDetail(
  db: Db,
  organizationId: string,
  policyKey: string,
): Promise<PolicyDetail | null> {
  const definition = getPolicyDefinition(policyKey);
  if (!definition) return null;

  const version = await getLatestVersion(db, organizationId, policyKey);
  const evidenceRail = version
    ? await getEvidenceRail(db, organizationId, version.id)
    : [];

  return { definition, version, evidenceRail };
}

/**
 * Regenerate a single clause in a DRAFT version. Re-assembles the snapshot,
 * re-drafts just that clause (gateway or heuristic), rewrites its citations, and
 * recomputes the version's coverage counts. Returns the updated version, or null
 * if the version/clause is missing or the version is not a draft.
 */
export async function regenerateClause(
  db: Db,
  organizationId: string,
  versionId: string,
  clauseId: string,
  userId: string | null,
): Promise<PolicyVersion | null> {
  const rows = await db.query<VersionRow>(
    `SELECT ${VERSION_COLUMNS}
       FROM soc2_policy_versions
      WHERE organization_id = $1 AND id = $2`,
    organizationId,
    versionId,
  );
  if (rows.length === 0) return null;
  const version = rowToVersion(rows[0]);
  if (version.status !== "draft") return version; // only drafts are editable

  const definition = getPolicyDefinition(version.policyKey);
  if (!definition) return version;
  const target = version.clauses.find((c) => c.id === clauseId);
  if (!target) return version;

  const snapshot = await assemblePolicySnapshot(db, organizationId, definition);
  const evidenceById = indexEvidence(snapshot);
  const validIds = new Set(evidenceById.keys());

  let parsed: ParsedClause | null = null;
  const gatewayUrl = process.env.LLM_GATEWAY_URL;
  if (gatewayUrl) {
    const { system, user } = buildRegenerateClausePrompt(
      snapshot,
      target.heading,
      target.body,
      target.controlId,
    );
    try {
      const res = await fetch(`${gatewayUrl.replace(/\/$/, "")}/v1/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${process.env.LLM_GATEWAY_TOKEN ?? ""}`,
        },
        body: JSON.stringify({
          model: process.env.LLM_GATEWAY_MODEL ?? "claude-sonnet-5",
          max_tokens: 800,
          temperature: 0,
          system,
          messages: [{ role: "user", content: user }],
        }),
      });
      if (res.ok) {
        const payload = (await res.json()) as GatewayReply;
        parsed = parseClauseDraft(readGatewayText(payload), validIds);
      }
    } catch {
      parsed = null;
    }
  }

  // Heuristic fallback: re-ground the clause from its control's current evidence.
  if (!parsed) {
    const control = snapshot.controls.find((c) => c.controlId === target.controlId);
    const ids = control ? control.evidence.map((e) => e.artifactId).slice(0, 6) : [];
    const grounded = ids.length > 0 && control;
    const body = grounded
      ? `${control!.intent} ${control!.auditorExpectations} The organization satisfies this through: ${control!.evidence
          .slice(0, 4)
          .map((e) => evidenceSnippet(e))
          .join("; ")}.`
      : `${target.body}`;
    parsed = {
      heading: target.heading,
      body: body.trim(),
      controlId: target.controlId,
      artifactIds: ids,
    };
  }

  // Rebuild this clause, preserving its id and index.
  const citations: ClauseCitation[] = [];
  for (const artifactId of parsed.artifactIds) {
    const ev = evidenceById.get(artifactId);
    if (!ev) continue;
    citations.push({
      artifactId,
      controlId: ev.controlId ?? parsed.controlId,
      snippet: evidenceSnippet(ev),
    });
  }
  const rebuilt: PolicyClause = {
    id: target.id,
    index: target.index,
    heading: parsed.heading || target.heading,
    body: parsed.body || target.body,
    controlId: parsed.controlId ?? target.controlId,
    uncited: citations.length === 0,
    citations,
  };

  const nextClauses = version.clauses.map((c) => (c.id === clauseId ? rebuilt : c));
  const uncited = nextClauses.filter((c) => c.uncited).length;
  const cited = nextClauses.length - uncited;
  const coverage = citationCoverage(nextClauses);

  const updated = await db.query<VersionRow>(
    `UPDATE soc2_policy_versions
        SET clauses = $3::jsonb,
            cited_clause_count = $4,
            uncited_clause_count = $5,
            citation_coverage = $6,
            generated_by = COALESCE($7, generated_by),
            updated_at = now()
      WHERE organization_id = $1 AND id = $2
      RETURNING ${VERSION_COLUMNS}`,
    organizationId,
    versionId,
    JSON.stringify(nextClauses),
    cited,
    uncited,
    coverage,
    userId,
  );
  if (updated.length === 0) return version;

  const result = rowToVersion(updated[0]);
  await writeCitations(db, organizationId, result.id, version.policyKey, nextClauses);
  return result;
}

/** Outcome of an approval attempt. */
export interface ApprovalResult {
  readonly ok: boolean;
  readonly error?: string;
}

/**
 * Submit a draft version for approval. The version is NOT marked 'approved' —
 * that is reserved for the operator review console. Instead it is routed to the
 * operator review queue (soc2_policy_reviews) and its status moves to
 * 'in_review'. Blocks when any clause is uncited (grounding gate).
 */
export async function approvePolicyVersion(
  db: Db,
  organizationId: string,
  versionId: string,
  userId: string | null,
): Promise<ApprovalResult> {
  const rows = await db.query<VersionRow>(
    `SELECT ${VERSION_COLUMNS}
       FROM soc2_policy_versions
      WHERE organization_id = $1 AND id = $2`,
    organizationId,
    versionId,
  );
  if (rows.length === 0) return { ok: false, error: "Policy version not found." };
  const version = rowToVersion(rows[0]);

  if (version.status === "in_review") {
    return { ok: false, error: "This version is already in review." };
  }
  if (version.status === "approved") {
    return { ok: false, error: "This version is already approved." };
  }
  if (version.clauses.length === 0) {
    return { ok: false, error: "Generate a draft before sending it for approval." };
  }
  if (version.uncitedClauseCount > 0) {
    return {
      ok: false,
      error: `${version.uncitedClauseCount} clause${
        version.uncitedClauseCount === 1 ? "" : "s"
      } still lack an evidence citation. Resolve or regenerate them before approval.`,
    };
  }

  await db.execute(
    `UPDATE soc2_policy_versions
        SET status = 'in_review', submitted_at = now(), updated_at = now()
      WHERE organization_id = $1 AND id = $2`,
    organizationId,
    versionId,
  );

  await db.execute(
    `INSERT INTO soc2_policy_reviews
       (organization_id, version_id, policy_key, status, submitted_by, reason)
     VALUES ($1, $2, $3, 'open', $4, $5)
     ON CONFLICT (organization_id, version_id) DO UPDATE SET
       status = 'open',
       submitted_by = EXCLUDED.submitted_by,
       reason = EXCLUDED.reason,
       resolved_by = NULL,
       resolved_at = NULL`,
    organizationId,
    versionId,
    version.policyKey,
    userId,
    `Customer submitted ${version.title} v${version.versionNumber} for approval.`,
  );

  return { ok: true };
}
