/**
 * draft_policy_from_snapshot — company-local agent tool (CTO-declared
 * new_domain_tool, csuite-agent-capability-composition-001 Phase B).
 *
 * Mutation-class, confirm-gated. The runtime approves the action, queues it in
 * its runtime_approved_actions ledger, and the app-pull half of the
 * cross-boundary mutation bridge (apps/web/app/api/cron/approved-actions) polls
 * the ledger and invokes THIS handler against the company's own runtime. The
 * handler builds a full policy document for one policy_type from the org's
 * latest config snapshot — a clause per SOC 2 Common-Criteria control, each
 * clause grounded in the evidence artifacts the snapshot collected — and
 * returns the resulting draft policy version (status "draft").
 *
 * Grounding-by-citation (not fine-tuning) is the hallucination control the
 * design mandates: deterministic retrieval over the normalized evidence
 * artifacts feeds each clause exactly the artifacts relevant to its control,
 * and any clause that lands with zero citations is flagged `uncited` so the
 * operator review console routes it to a human before any "ready" signal. The
 * snapshot + evidence rows are supplied by the bridge in `args` (the approved
 * action captured them at generation time); the persisted soc2_policy_versions
 * row is written by the bridge from the returned payload, keeping this handler
 * free of cross-boundary DB coupling.
 */

import type { HandlerContext, HandlerResult } from "@nexus/identity-and-access";
import { createHash } from "node:crypto";

type Args = Record<string, unknown>;

/** One normalized evidence artifact row from the org's latest snapshot. */
interface EvidenceArtifact {
  readonly id: string;
  readonly controlId: string;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly summary: string | null;
}

/** A citation attached to a clause — the artifact that grounds it. */
interface Citation {
  readonly artifactId: string;
  readonly controlId: string;
  readonly resourceType: string;
  readonly resourceId: string | null;
  readonly summary: string | null;
}

/** A rendered policy clause plus its grounding citations. */
interface Clause {
  readonly key: string;
  readonly controlId: string;
  readonly title: string;
  readonly body: string;
  readonly citations: Citation[];
  readonly uncited: boolean;
}

/** Static clause scaffold for a policy_type (control + matching resources). */
interface ClauseTemplate {
  readonly key: string;
  readonly controlId: string;
  readonly title: string;
  readonly statement: string;
  readonly resourceTypes: readonly string[];
}

interface ValidatedArgs {
  readonly organizationId: string;
  readonly policyType: string;
  readonly snapshotId: string | null;
  readonly artifacts: EvidenceArtifact[];
  readonly actorUserId: string | null;
}

/** The draft policy version the bridge persists as a soc2_policy_versions row. */
interface PolicyVersionDraft {
  readonly id: string;
  readonly organizationId: string;
  readonly policyType: string;
  readonly snapshotId: string | null;
  readonly status: "draft";
  readonly version: number;
  readonly title: string;
  readonly clauses: Clause[];
  readonly clauseCount: number;
  readonly citedClauseCount: number;
  readonly uncitedClauseCount: number;
  readonly uncitedClauseKeys: string[];
  readonly contentHash: string;
  readonly createdBy: string | null;
}

/**
 * Clause scaffolds keyed by policy_type. Each clause names the SOC 2 Common
 * Criteria control it attests to and the snapshot resource_types whose evidence
 * artifacts ground it. DEFAULT is used for any policy_type without a bespoke
 * scaffold so the tool degrades gracefully instead of producing an empty draft.
 */
const POLICY_TEMPLATES: Record<string, readonly ClauseTemplate[]> = {
  information_security: [
    {
      key: "governance",
      controlId: "CC1.1",
      title: "Security Governance & Accountability",
      statement:
        "The organization maintains a documented information security program with assigned ownership and board-level oversight.",
      resourceTypes: ["iam_policy", "iam_role", "organization"],
    },
    {
      key: "encryption",
      controlId: "CC6.1",
      title: "Encryption of Data at Rest and in Transit",
      statement:
        "Customer and system data is encrypted at rest and in transit using organization-approved cryptographic controls.",
      resourceTypes: ["s3_bucket", "kms_key", "rds_instance", "ebs_volume"],
    },
    {
      key: "logging",
      controlId: "CC7.2",
      title: "Security Event Logging & Monitoring",
      statement:
        "Security-relevant events across cloud infrastructure are logged, retained, and monitored for anomalous activity.",
      resourceTypes: ["cloudtrail_trail", "config_recorder", "log_group"],
    },
  ],
  access_control: [
    {
      key: "least_privilege",
      controlId: "CC6.1",
      title: "Least-Privilege Access",
      statement:
        "Access to systems and data is granted on a least-privilege basis and reviewed on a recurring cadence.",
      resourceTypes: ["iam_policy", "iam_role", "iam_user"],
    },
    {
      key: "mfa",
      controlId: "CC6.2",
      title: "Multi-Factor Authentication",
      statement:
        "Privileged and remote access to production systems requires multi-factor authentication.",
      resourceTypes: ["iam_user", "iam_mfa_device", "account_password_policy"],
    },
    {
      key: "deprovisioning",
      controlId: "CC6.3",
      title: "Timely Access Deprovisioning",
      statement:
        "Access is revoked promptly upon role change or termination, evidenced by identity-provider and cloud IAM state.",
      resourceTypes: ["iam_user", "iam_access_key"],
    },
  ],
  change_management: [
    {
      key: "sdlc",
      controlId: "CC8.1",
      title: "Change Authorization & Review",
      statement:
        "Changes to production systems follow a documented review and approval process before deployment.",
      resourceTypes: ["github_repo", "github_branch_protection", "ci_pipeline"],
    },
    {
      key: "infra_change",
      controlId: "CC8.1",
      title: "Infrastructure Change Control",
      statement:
        "Infrastructure changes are version-controlled and traceable to an approved change record.",
      resourceTypes: ["cloudtrail_trail", "config_recorder", "ec2_instance"],
    },
  ],
  risk_assessment: [
    {
      key: "risk_identification",
      controlId: "CC3.1",
      title: "Risk Identification",
      statement:
        "The organization identifies risks to the achievement of its objectives across its infrastructure and data stores.",
      resourceTypes: ["config_recorder", "security_group", "s3_bucket"],
    },
    {
      key: "risk_mitigation",
      controlId: "CC3.2",
      title: "Risk Mitigation & Monitoring",
      statement:
        "Identified risks are assessed, mitigated, and continuously monitored against the organization's risk tolerance.",
      resourceTypes: ["cloudtrail_trail", "security_group", "config_rule"],
    },
  ],
  vendor_management: [
    {
      key: "vendor_inventory",
      controlId: "CC9.2",
      title: "Vendor Inventory & Risk Review",
      statement:
        "Third-party vendors with access to systems or data are inventoried and risk-reviewed prior to onboarding.",
      resourceTypes: ["iam_role", "github_app_installation", "oauth_grant"],
    },
  ],
  incident_response: [
    {
      key: "detection",
      controlId: "CC7.3",
      title: "Incident Detection",
      statement:
        "Security incidents are detected through monitoring of infrastructure and application telemetry.",
      resourceTypes: ["cloudtrail_trail", "log_group", "config_rule"],
    },
    {
      key: "response",
      controlId: "CC7.4",
      title: "Incident Response & Recovery",
      statement:
        "Detected incidents are triaged, contained, and recovered following a documented response plan.",
      resourceTypes: ["cloudtrail_trail", "sns_topic", "backup_plan"],
    },
  ],
  DEFAULT: [
    {
      key: "control_environment",
      controlId: "CC1.1",
      title: "Control Environment",
      statement:
        "The organization maintains a control environment appropriate to this policy, supported by the latest configuration snapshot.",
      resourceTypes: ["iam_policy", "cloudtrail_trail", "config_recorder"],
    },
    {
      key: "monitoring",
      controlId: "CC4.1",
      title: "Ongoing Monitoring",
      statement:
        "Controls relevant to this policy are monitored on an ongoing basis against evidence collected from connected accounts.",
      resourceTypes: ["config_recorder", "cloudtrail_trail", "log_group"],
    },
  ],
};

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed: string = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asOptionalString(value: unknown): string | null {
  const result: string | null = asNonEmptyString(value);
  return result;
}

/** Read a string field under any of the provided snake/camel-case keys. */
function readField(row: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const found: string | null = asNonEmptyString(row[key]);
    if (found) return found;
  }
  return null;
}

/**
 * Defensively normalize the evidence artifacts the bridge passes in. Rows that
 * lack both a control id and a resource type carry no grounding value and are
 * dropped so they can never masquerade as a citation.
 */
function normalizeArtifacts(raw: unknown): EvidenceArtifact[] {
  if (!Array.isArray(raw)) return [];

  const artifacts: EvidenceArtifact[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;

    const controlId: string | null = readField(row, ["controlId", "control_id"]);
    const resourceType: string | null = readField(row, ["resourceType", "resource_type"]);
    if (!controlId && !resourceType) continue;

    artifacts.push({
      id: readField(row, ["id", "artifactId", "artifact_id"]) ?? crypto.randomUUID(),
      controlId: controlId ?? "UNMAPPED",
      resourceType: resourceType ?? "unknown",
      resourceId: readField(row, ["resourceId", "resource_id"]),
      summary: readField(row, ["summary", "description", "detail"]),
    });
  }
  return artifacts;
}

function validateArgs(args: Args): ValidatedArgs {
  const organizationId: string | null = asNonEmptyString(args.organizationId ?? args.organization_id);
  const policyType: string | null = asNonEmptyString(args.policyType ?? args.policy_type);

  if (!organizationId) {
    throw new Error("invalid_arguments: organizationId is required");
  }
  if (!policyType) {
    throw new Error("invalid_arguments: policyType is required");
  }

  return {
    organizationId,
    policyType,
    snapshotId: asOptionalString(args.snapshotId ?? args.snapshot_id),
    artifacts: normalizeArtifacts(args.artifacts ?? args.evidence ?? args.evidenceArtifacts),
    actorUserId: asOptionalString(args.actorUserId ?? args.actor_user_id ?? args.userId),
  };
}

function selectTemplate(policyType: string): readonly ClauseTemplate[] {
  const normalized: string = policyType.toLowerCase().replace(/[\s-]+/g, "_");
  return POLICY_TEMPLATES[normalized] ?? POLICY_TEMPLATES.DEFAULT;
}

/**
 * Deterministic retrieval: an artifact grounds a clause when it attests to the
 * clause's control OR describes one of the clause's named resource types. The
 * match is pure and repeatable so the same snapshot always yields the same
 * citations (no vector store, no sampling).
 */
function matchArtifacts(
  template: ClauseTemplate,
  artifacts: readonly EvidenceArtifact[],
): Citation[] {
  const resourceTypes = new Set<string>(template.resourceTypes.map((t) => t.toLowerCase()));
  const citations: Citation[] = [];
  const seen = new Set<string>();

  for (const artifact of artifacts) {
    const controlMatch: boolean = artifact.controlId.toUpperCase() === template.controlId.toUpperCase();
    const resourceMatch: boolean = resourceTypes.has(artifact.resourceType.toLowerCase());
    if (!controlMatch && !resourceMatch) continue;
    if (seen.has(artifact.id)) continue;
    seen.add(artifact.id);

    citations.push({
      artifactId: artifact.id,
      controlId: artifact.controlId,
      resourceType: artifact.resourceType,
      resourceId: artifact.resourceId,
      summary: artifact.summary,
    });
  }
  return citations;
}

/** Render a clause body that threads its citations into the control statement. */
function renderClauseBody(template: ClauseTemplate, citations: readonly Citation[]): string {
  if (citations.length === 0) {
    return (
      `${template.statement} No evidence artifact was found in the latest snapshot ` +
      `for control ${template.controlId}; this clause is uncited and requires human review ` +
      `before the policy can be marked ready.`
    );
  }

  const evidence: string = citations
    .map((c) => {
      const resource: string = c.resourceId ? `${c.resourceType}:${c.resourceId}` : c.resourceType;
      return c.summary ? `${resource} (${c.summary})` : resource;
    })
    .join("; ");

  return (
    `${template.statement} This is evidenced under control ${template.controlId} by ` +
    `the following artifacts from the latest configuration snapshot: ${evidence}.`
  );
}

function buildClause(template: ClauseTemplate, artifacts: readonly EvidenceArtifact[]): Clause {
  const citations: Citation[] = matchArtifacts(template, artifacts);
  return {
    key: template.key,
    controlId: template.controlId,
    title: template.title,
    body: renderClauseBody(template, citations),
    citations,
    uncited: citations.length === 0,
  };
}

/** Stable content hash over the citable substance of the document version. */
function computeContentHash(organizationId: string, policyType: string, clauses: readonly Clause[]): string {
  const canonical = {
    organizationId,
    policyType,
    clauses: clauses.map((clause) => ({
      key: clause.key,
      controlId: clause.controlId,
      body: clause.body,
      citations: clause.citations.map((c) => c.artifactId).sort(),
    })),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function buildPolicyVersion(parsed: ValidatedArgs, clauses: Clause[]): PolicyVersionDraft {
  const uncited: Clause[] = clauses.filter((clause) => clause.uncited);
  const title: string = `${parsed.policyType.replace(/[_-]+/g, " ").replace(/\b\w/g, (m) => m.toUpperCase())} Policy`;

  return {
    id: crypto.randomUUID(),
    organizationId: parsed.organizationId,
    policyType: parsed.policyType,
    snapshotId: parsed.snapshotId,
    status: "draft",
    version: 1,
    title,
    clauses,
    clauseCount: clauses.length,
    citedClauseCount: clauses.length - uncited.length,
    uncitedClauseCount: uncited.length,
    uncitedClauseKeys: uncited.map((clause) => clause.key),
    contentHash: computeContentHash(parsed.organizationId, parsed.policyType, clauses),
    createdBy: parsed.actorUserId,
  };
}

/**
 * Handler entry point. Signature matches the lego handler shape the bridge
 * dispatch expects: `(ctx, args) => Promise<HandlerResult>`.
 */
export async function handleDraftPolicyFromSnapshot(
  ctx: HandlerContext,
  args: Args,
): Promise<HandlerResult> {
  let parsed: ValidatedArgs;
  try {
    parsed = validateArgs(args);
  } catch (error: unknown) {
    const message: string =
      error instanceof Error ? error.message : "invalid_arguments";
    return { status: 400, body: message };
  }

  try {
    const template: readonly ClauseTemplate[] = selectTemplate(parsed.policyType);
    const clauses: Clause[] = template.map((t) => buildClause(t, parsed.artifacts));
    const policyVersion: PolicyVersionDraft = buildPolicyVersion(parsed, clauses);

    // Fire-and-forget domain event so the operator review console / analytics
    // can surface the new draft (and flag drafts that need human review).
    await ctx.events
      .publish("soc2.policy.drafted", {
        policy_version_id: policyVersion.id,
        organization_id: policyVersion.organizationId,
        policy_type: policyVersion.policyType,
        snapshot_id: policyVersion.snapshotId,
        status: policyVersion.status,
        uncited_clause_count: policyVersion.uncitedClauseCount,
        requires_human_review: policyVersion.uncitedClauseCount > 0,
      })
      .catch(() => {
        /* fire-and-forget — event-bus availability must not fail the mutation */
      });

    return {
      status: 200,
      body: {
        ok: true,
        tool: "draft_policy_from_snapshot",
        autonomy: "confirm",
        status: "draft",
        requires_human_review: policyVersion.uncitedClauseCount > 0,
        policy_version: policyVersion as unknown as Record<string, unknown>,
      },
    };
  } catch (error: unknown) {
    const message: string =
      error instanceof Error ? error.message : "failed_to_draft_policy";
    return { status: 500, body: message };
  }
}
