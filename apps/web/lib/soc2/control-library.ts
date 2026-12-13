/**
 * SOC 2 control library (F1-004).
 *
 * Seeds the 10 most-cited Common-Criteria controls into `soc2_controls` with
 * plain-English intent, the auditor expectation behind each, and the list of
 * evidence `artifact_types` that satisfy it. The library is the deterministic
 * backbone of the evidence mapper (lib/soc2/mapping.ts) AND the data source for
 * the /controls card grid and /controls/[id] narrative.
 *
 * The verdict helpers deliberately speak NON-expert language — the Vanta G2
 * gripe this product answers is "difficult to navigate for someone who is not a
 * compliance expert", so coverage is expressed as a one-line human sentence,
 * never raw CC jargon.
 */

import type { Db } from "@nexus/identity-and-access/api/_lib/db";

/** One seeded SOC 2 Common-Criteria control. */
export interface Soc2Control {
  /** Canonical CC identifier, e.g. "CC6.1". */
  readonly controlId: string;
  /** Short human title. */
  readonly title: string;
  /** Grouping — all seeds are the SOC 2 Common Criteria. */
  readonly category: string;
  /** Plain-English statement of what the control is for. */
  readonly intent: string;
  /** What an auditor expects to see to consider the control satisfied. */
  readonly auditorExpectations: string;
  /** Evidence resource_types that satisfy this control (drives mapping). */
  readonly artifactTypes: readonly string[];
}

/**
 * The seeded library. Order is the display order on /controls. Each
 * `artifactTypes` entry is a normalized evidence `resource_type` emitted by the
 * AWS / GitHub connectors — the mapper scores an artifact against a control by
 * matching these.
 */
export const CONTROL_LIBRARY: readonly Soc2Control[] = [
  {
    controlId: "CC6.1",
    title: "Logical Access Controls",
    category: "common_criteria",
    intent:
      "Only the right people and systems can reach your data, and that access is protected by strong authentication.",
    auditorExpectations:
      "Evidence that production access requires MFA, that the root account is locked down with MFA, and that a documented password policy is enforced.",
    artifactTypes: [
      "iam_account_mfa",
      "iam_root_mfa",
      "iam_mfa_device",
      "account_password_policy",
      "iam_policy",
      "iam_user",
    ],
  },
  {
    controlId: "CC6.2",
    title: "User Provisioning & Registration",
    category: "common_criteria",
    intent:
      "New accounts are created through an approved process and tied to a real, authorized person.",
    auditorExpectations:
      "Evidence that user accounts are provisioned from an authoritative identity source and that each credential maps to an approved individual.",
    artifactTypes: [
      "iam_user",
      "iam_access_key",
      "github_org_member",
      "sso_assignment",
    ],
  },
  {
    controlId: "CC6.3",
    title: "Access Removal & Least Privilege",
    category: "common_criteria",
    intent:
      "Access is removed promptly when someone leaves or changes roles, and nobody has more permission than they need.",
    auditorExpectations:
      "Evidence of timely deprovisioning on termination and periodic least-privilege reviews of IAM policies and roles.",
    artifactTypes: [
      "iam_access_key",
      "iam_user",
      "iam_role",
      "iam_policy",
      "github_org_member",
    ],
  },
  {
    controlId: "CC6.6",
    title: "Network Boundary Protection",
    category: "common_criteria",
    intent:
      "Your systems are shielded from the public internet except where you intend them to be reachable.",
    auditorExpectations:
      "Evidence that security groups and network ACLs restrict inbound access and that no sensitive ports are open to 0.0.0.0/0.",
    artifactTypes: [
      "security_group",
      "network_acl",
      "ec2_instance",
      "vpc",
      "load_balancer",
    ],
  },
  {
    controlId: "CC6.7",
    title: "Data Transmission & Encryption",
    category: "common_criteria",
    intent:
      "Data is encrypted while stored and while moving across the network so it can't be read if intercepted.",
    auditorExpectations:
      "Evidence that storage (S3, EBS, RDS) is encrypted at rest with KMS and that data in transit uses TLS.",
    artifactTypes: [
      "s3_bucket",
      "s3_bucket_encryption",
      "ebs_volume",
      "rds_instance",
      "kms_key",
    ],
  },
  {
    controlId: "CC7.1",
    title: "Configuration & Vulnerability Monitoring",
    category: "common_criteria",
    intent:
      "You continuously watch your infrastructure configuration for drift and known weaknesses.",
    auditorExpectations:
      "Evidence that AWS Config (or equivalent) records configuration state and that config rules flag non-compliant resources.",
    artifactTypes: [
      "config_recorder",
      "config_rule",
      "inspector_finding",
      "guardduty_detector",
    ],
  },
  {
    controlId: "CC7.2",
    title: "Security Event Logging & Monitoring",
    category: "common_criteria",
    intent:
      "Important actions across your systems are logged and watched so unusual activity gets noticed.",
    auditorExpectations:
      "Evidence that CloudTrail is enabled across regions, that logs are retained, and that alarms exist for security-relevant events.",
    artifactTypes: [
      "cloudtrail_trail",
      "cloudwatch_alarm",
      "log_group",
      "guardduty_detector",
    ],
  },
  {
    controlId: "CC7.3",
    title: "Incident Detection & Evaluation",
    category: "common_criteria",
    intent:
      "When something looks wrong, there is a way to detect it and decide whether it is a real security incident.",
    auditorExpectations:
      "Evidence of threat-detection tooling (GuardDuty), alerting pipelines, and a documented path from alert to evaluation.",
    artifactTypes: [
      "guardduty_detector",
      "guardduty_finding",
      "sns_topic",
      "cloudwatch_alarm",
    ],
  },
  {
    controlId: "CC8.1",
    title: "Change Management",
    category: "common_criteria",
    intent:
      "Changes to production go through review and approval before they ship, so bad changes are caught early.",
    auditorExpectations:
      "Evidence of branch protection, required reviews on pull requests, and a traceable approval record for infrastructure changes.",
    artifactTypes: [
      "github_repo",
      "github_branch_protection",
      "github_pull_request",
      "ci_pipeline",
      "cloudtrail_trail",
    ],
  },
  {
    controlId: "CC9.2",
    title: "Vendor & Third-Party Risk",
    category: "common_criteria",
    intent:
      "Outside vendors and integrations that can touch your data are inventoried and risk-reviewed.",
    auditorExpectations:
      "Evidence of an inventory of third-party integrations (OAuth grants, GitHub Apps, cross-account roles) with an associated risk review.",
    artifactTypes: [
      "github_app_installation",
      "oauth_grant",
      "iam_role",
      "cross_account_role",
    ],
  },
];

/**
 * Resolve the organization a session user belongs to. SOC 2 data is strictly
 * org-scoped; a customer user sees exactly their org's controls and evidence.
 * Picks the user's most-recently-joined membership (a single-org customer has
 * exactly one). Returns null for users with no org — the pages then render the
 * empty state rather than leaking another org's evidence. `org_members` /
 * `organizations` are owned by the organizations-and-teams lego schema.
 */
export async function resolveOrganizationId(
  db: Db,
  userId: string,
): Promise<string | null> {
  if (!userId) return null;
  const rows = await db.query<{ org_id: string }>(
    `SELECT org_id
       FROM org_members
      WHERE user_id = $1
      ORDER BY joined_at DESC
      LIMIT 1`,
    userId,
  );
  return rows[0]?.org_id ?? null;
}

/** Fast lookup of a seeded control by its CC id (case-insensitive). */
export function getControl(controlId: string): Soc2Control | undefined {
  const target = controlId.trim().toUpperCase();
  return CONTROL_LIBRARY.find((c) => c.controlId.toUpperCase() === target);
}

/** The set of controls (by id) that an artifact resource_type can satisfy. */
export function controlsForResourceType(resourceType: string): Soc2Control[] {
  const target = resourceType.trim().toLowerCase();
  return CONTROL_LIBRARY.filter((c) =>
    c.artifactTypes.some((t) => t.toLowerCase() === target),
  );
}

/**
 * Idempotently seed / refresh the control library in `soc2_controls`. Safe to
 * call on every deploy or request: it upserts by `control_id` so re-running
 * never duplicates and always lands the latest intent / expectation copy.
 */
export async function seedControlLibrary(db: Db): Promise<number> {
  let written = 0;
  for (let i = 0; i < CONTROL_LIBRARY.length; i += 1) {
    const control = CONTROL_LIBRARY[i];
    await db.execute(
      `INSERT INTO soc2_controls
         (control_id, title, category, intent, auditor_expectations, artifact_types, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
       ON CONFLICT (control_id) DO UPDATE SET
         title = EXCLUDED.title,
         category = EXCLUDED.category,
         intent = EXCLUDED.intent,
         auditor_expectations = EXCLUDED.auditor_expectations,
         artifact_types = EXCLUDED.artifact_types,
         sort_order = EXCLUDED.sort_order,
         updated_at = now()`,
      control.controlId,
      control.title,
      control.category,
      control.intent,
      control.auditorExpectations,
      JSON.stringify(control.artifactTypes),
      i,
    );
    written += 1;
  }
  return written;
}

/** Per-control coverage, computed from confirmed/proposed mappings for an org. */
export interface ControlCoverage {
  readonly control: Soc2Control;
  /** Distinct artifacts whose mapping to this control is confirmed. */
  readonly confirmedCount: number;
  /** Distinct artifacts proposed (awaiting sign-off) for this control. */
  readonly proposedCount: number;
  /** Mappings routed to the operator review queue for this control. */
  readonly reviewCount: number;
  /** 0-1 coverage score used to fill the radial ring. */
  readonly coverage: number;
  /** One-line, non-expert verdict for the card. */
  readonly verdict: string;
}

interface CoverageRow {
  control_id: string;
  confirmed_count: string | number | null;
  proposed_count: string | number | null;
  review_count: string | number | null;
}

/** Coerce a pg bigint (returned as string) / numeric into a safe integer. */
function toInt(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const n = typeof value === "number" ? value : Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Translate raw mapping counts into a 0-1 coverage score. Confirmed evidence is
 * worth full weight; proposed (not yet signed off) evidence is worth partial
 * weight so a control with only proposals reads as "in progress", not "done".
 * The score saturates once a control has enough confirmed evidence.
 */
function scoreCoverage(confirmed: number, proposed: number): number {
  const EVIDENCE_TARGET = 2; // enough confirmed artifacts to consider a control solidly covered
  const effective = confirmed + proposed * 0.4;
  const score = effective / EVIDENCE_TARGET;
  return Math.max(0, Math.min(1, score));
}

/** Non-expert, one-line verdict for a control given its evidence state. */
function verdictFor(confirmed: number, proposed: number, review: number): string {
  if (confirmed === 0 && proposed === 0) {
    return "No evidence collected yet — connect AWS or GitHub to start.";
  }
  if (confirmed === 0 && proposed > 0) {
    return `${proposed} piece${proposed === 1 ? "" : "s"} of evidence found, waiting on your review.`;
  }
  if (review > 0) {
    return `Covered by ${confirmed} confirmed item${confirmed === 1 ? "" : "s"}, with ${review} needing a quick review.`;
  }
  if (confirmed >= 2) {
    return `Looking good — ${confirmed} confirmed pieces of evidence back this up.`;
  }
  return `One confirmed item so far — add a little more evidence to feel solid.`;
}

/**
 * Compute coverage for every seeded control for one organization in a single
 * aggregate query. Returns one entry per control in display order; controls
 * with zero evidence come back with a 0 ring and the empty-state verdict.
 */
export async function getControlCoverage(
  db: Db,
  organizationId: string,
): Promise<ControlCoverage[]> {
  const rows = await db.query<CoverageRow>(
    `SELECT
        m.control_id AS control_id,
        COUNT(DISTINCT m.artifact_id) FILTER (WHERE m.status = 'confirmed') AS confirmed_count,
        COUNT(DISTINCT m.artifact_id) FILTER (WHERE m.status = 'proposed')  AS proposed_count,
        COUNT(DISTINCT q.id) FILTER (WHERE q.status = 'open') AS review_count
       FROM soc2_control_mappings m
       LEFT JOIN soc2_review_queue q
         ON q.mapping_id = m.id AND q.organization_id = m.organization_id
      WHERE m.organization_id = $1
        AND m.status <> 'rejected'
      GROUP BY m.control_id`,
    organizationId,
  );

  const byControl = new Map<string, CoverageRow>();
  for (const row of rows) {
    byControl.set(row.control_id.toUpperCase(), row);
  }

  return CONTROL_LIBRARY.map((control) => {
    const row = byControl.get(control.controlId.toUpperCase());
    const confirmed = toInt(row?.confirmed_count);
    const proposed = toInt(row?.proposed_count);
    const review = toInt(row?.review_count);
    return {
      control,
      confirmedCount: confirmed,
      proposedCount: proposed,
      reviewCount: review,
      coverage: scoreCoverage(confirmed, proposed),
      verdict: verdictFor(confirmed, proposed, review),
    };
  });
}
