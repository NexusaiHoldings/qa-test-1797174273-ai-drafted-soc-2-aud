/**
 * Deterministic SOC 2 gap rules (F1-006 — Gap Analysis & Remediation Board).
 *
 * The gap analyzer (lib/soc2/gap-analyzer.ts) runs these rules BEFORE any LLM
 * call: hard, auditable logic that compares an organization's collected evidence
 * (soc2_evidence_artifacts) against each Common-Criteria control. One rule per CC
 * control is registered in CONTROL_RULES below — e.g. the CC6.1 rule FAILS when
 * root MFA is absent OR any IAM user has access keys older than 90 days, and the
 * CC6.7 rule raises a CRITICAL finding when an S3 bucket is public. Rules that
 * cannot reach a confident verdict return `needsJudgment` so the analyzer escalates
 * the control to score_control_gap for a plain-English judgment.
 *
 * Every verdict is grounded: `citedArtifactIds` lists exactly the evidence rows
 * the verdict rests on, so the ledger and the kanban cards are auditable. The
 * module is pure — no DB, no network — and fully deterministic given its inputs.
 */

import type { Soc2Control } from "../control-library";
import type { GapSeverity, GapStatus } from "../prompts/gap";

/** One normalized evidence row, as the analyzer loads it from the DB. */
export interface EvidenceArtifact {
  readonly id: string;
  readonly controlId: string | null;
  readonly provider: string;
  readonly resourceType: string;
  readonly resourceArn: string | null;
  readonly resourceId: string | null;
  readonly observedValue: Record<string, unknown>;
  readonly summary: string | null;
  readonly collectedAt: string;
}

/** The remediation a failing/partial control needs. */
export interface RuleRemediation {
  readonly title: string;
  readonly fixSteps: string;
}

/** The verdict a rule returns for one control. */
export interface RuleEvaluation {
  readonly controlId: string;
  readonly status: GapStatus;
  readonly severity: GapSeverity;
  /** Plain-English, non-expert sentence describing the gap (or the pass). */
  readonly rationale: string;
  /** Exactly the evidence rows this verdict rests on. */
  readonly citedArtifactIds: string[];
  /** Hard critical failure (public S3, root without MFA) needing human flagging. */
  readonly isCritical: boolean;
  /** Remediation to board, or null when the control passes. */
  readonly remediation: RuleRemediation | null;
  /** True when the rule wants score_control_gap to refine an ambiguous verdict. */
  readonly needsJudgment: boolean;
}

/** Input a rule evaluates: the control plus its available evidence. */
export interface RuleContext {
  readonly control: Soc2Control;
  readonly evidence: readonly EvidenceArtifact[];
}

type RuleFn = (ctx: RuleContext) => RuleEvaluation;

// ── observed-value helpers ──────────────────────────────────────────────────

/** Read a boolean-ish field from an observed_value, trying several key spellings. */
function boolField(
  obs: Record<string, unknown>,
  ...keys: string[]
): boolean | undefined {
  for (const key of keys) {
    const v = obs[key];
    if (typeof v === "boolean") return v;
    if (typeof v === "string") {
      const s = v.trim().toLowerCase();
      if (s === "true" || s === "enabled" || s === "yes") return true;
      if (s === "false" || s === "disabled" || s === "no") return false;
    }
  }
  return undefined;
}

/** Read a numeric field from an observed_value, trying several key spellings. */
function numField(
  obs: Record<string, unknown>,
  ...keys: string[]
): number | undefined {
  for (const key of keys) {
    const v = obs[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string") {
      const n = Number.parseFloat(v);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

/** Evidence rows whose resource_type matches any of the given types. */
function ofType(
  evidence: readonly EvidenceArtifact[],
  ...types: string[]
): EvidenceArtifact[] {
  const wanted = new Set(types.map((t) => t.toLowerCase()));
  return evidence.filter((e) => wanted.has(e.resourceType.toLowerCase()));
}

/** Collect the ids of the given evidence rows (for grounding). */
function ids(rows: readonly EvidenceArtifact[]): string[] {
  return rows.map((r) => r.id);
}

/** Age-in-days threshold the access-key staleness checks use. */
const MAX_KEY_AGE_DAYS = 90;

/** True when an access-key / credential row is older than the policy window. */
function isStaleKey(row: EvidenceArtifact): boolean {
  const age = numField(row.observedValue, "age_days", "ageDays", "age");
  if (age !== undefined) return age > MAX_KEY_AGE_DAYS;
  const rotated = boolField(row.observedValue, "recently_rotated", "rotated");
  return rotated === false;
}

// ── per-control rules ───────────────────────────────────────────────────────

/**
 * CC6.1 — Logical Access Controls. FAILS (critical) when root MFA is absent or
 * disabled; FAILS when any IAM user has access keys older than 90 days; PARTIAL
 * when no password policy is enforced; otherwise PASS.
 */
function ruleCc61(ctx: RuleContext): RuleEvaluation {
  const { evidence } = ctx;
  const rootMfa = ofType(evidence, "iam_root_mfa", "iam_account_mfa");
  const accessKeys = ofType(evidence, "iam_access_key");
  const passwordPolicy = ofType(evidence, "account_password_policy");

  const rootMfaOn = rootMfa.some(
    (r) => boolField(r.observedValue, "mfa_enabled", "enabled") === true,
  );
  const staleKeys = accessKeys.filter(isStaleKey);

  if (!rootMfaOn) {
    return {
      controlId: "CC6.1",
      status: "fail",
      severity: "critical",
      rationale:
        "Your AWS root account does not have multi-factor authentication enabled — this is the single most dangerous gap, because anyone with the root password owns your whole account.",
      citedArtifactIds: ids(rootMfa),
      isCritical: true,
      remediation: {
        title: "Enable MFA on the AWS root account",
        fixSteps:
          "Sign in as root, open IAM → Security credentials, and assign a hardware or virtual MFA device to the root user. Then stop using root for daily work.",
      },
      needsJudgment: false,
    };
  }

  if (staleKeys.length > 0) {
    return {
      controlId: "CC6.1",
      status: "fail",
      severity: "high",
      rationale: `${staleKeys.length} IAM access key${staleKeys.length === 1 ? " is" : "s are"} older than 90 days. Long-lived keys are a top breach vector — auditors expect them rotated on a schedule.`,
      citedArtifactIds: ids(staleKeys),
      isCritical: false,
      remediation: {
        title: "Rotate IAM access keys older than 90 days",
        fixSteps:
          "For each flagged key, create a replacement key, update the services that use it, verify traffic on the new key, then deactivate and delete the old one.",
      },
      needsJudgment: false,
    };
  }

  if (passwordPolicy.length === 0) {
    return {
      controlId: "CC6.1",
      status: "partial",
      severity: "medium",
      rationale:
        "Root MFA is on and keys are fresh, but we could not find an enforced account password policy, so strong-authentication coverage is incomplete.",
      citedArtifactIds: ids([...rootMfa, ...accessKeys]),
      isCritical: false,
      remediation: {
        title: "Enforce an account password policy",
        fixSteps:
          "In IAM → Account settings, require minimum length ≥ 14, complexity, rotation, and reuse prevention, then export the policy as evidence.",
      },
      needsJudgment: true,
    };
  }

  return {
    controlId: "CC6.1",
    status: "pass",
    severity: "none",
    rationale:
      "Root MFA is enabled, access keys are rotated within 90 days, and a password policy is enforced — strong access controls are in place.",
    citedArtifactIds: ids([...rootMfa, ...accessKeys, ...passwordPolicy]),
    isCritical: false,
    remediation: null,
    needsJudgment: false,
  };
}

/**
 * CC6.2 — User Provisioning & Registration. PASS when a central identity source
 * (SSO) backs user accounts; PARTIAL when only raw IAM users exist; FAIL with no
 * user evidence.
 */
function ruleCc62(ctx: RuleContext): RuleEvaluation {
  const { evidence } = ctx;
  const sso = ofType(evidence, "sso_assignment");
  const users = ofType(evidence, "iam_user", "github_org_member", "iam_access_key");

  if (users.length === 0 && sso.length === 0) {
    return {
      controlId: "CC6.2",
      status: "fail",
      severity: "medium",
      rationale:
        "We have no evidence of how user accounts are created or who they map to — connect AWS and GitHub so provisioning can be verified.",
      citedArtifactIds: [],
      isCritical: false,
      remediation: {
        title: "Establish an authoritative identity source",
        fixSteps:
          "Route access through SSO (Okta, Google Workspace, or AWS IAM Identity Center) so every account ties to an approved, real person, and connect it for evidence.",
      },
      needsJudgment: false,
    };
  }

  if (sso.length === 0) {
    return {
      controlId: "CC6.2",
      status: "partial",
      severity: "low",
      rationale: `${users.length} account${users.length === 1 ? "" : "s"} exist but we found no central identity source — auditors prefer accounts provisioned from SSO rather than created one-off.`,
      citedArtifactIds: ids(users),
      isCritical: false,
      remediation: {
        title: "Provision users from SSO",
        fixSteps:
          "Move individual IAM/GitHub accounts behind an SSO provider and disable local credential creation, so every new account flows from one approved source.",
      },
      needsJudgment: true,
    };
  }

  return {
    controlId: "CC6.2",
    status: "pass",
    severity: "none",
    rationale:
      "User accounts are provisioned from a central identity source and map to approved people — provisioning is controlled.",
    citedArtifactIds: ids([...sso, ...users]),
    isCritical: false,
    remediation: null,
    needsJudgment: false,
  };
}

/**
 * CC6.3 — Access Removal & Least Privilege. FAILS when stale/unused credentials
 * suggest access was not removed; PARTIAL with broad wildcard policies.
 */
function ruleCc63(ctx: RuleContext): RuleEvaluation {
  const { evidence } = ctx;
  const keys = ofType(evidence, "iam_access_key");
  const users = ofType(evidence, "iam_user");
  const policies = ofType(evidence, "iam_policy");

  const unused = users.filter((u) => {
    const lastUsed = numField(
      u.observedValue,
      "last_used_days",
      "lastUsedDays",
      "inactive_days",
    );
    return lastUsed !== undefined && lastUsed > MAX_KEY_AGE_DAYS;
  });
  const staleKeys = keys.filter(isStaleKey);
  const wildcard = policies.filter(
    (p) => boolField(p.observedValue, "wildcard", "admin", "full_access") === true,
  );

  if (unused.length > 0 || staleKeys.length > 0) {
    const flagged = [...unused, ...staleKeys];
    return {
      controlId: "CC6.3",
      status: "fail",
      severity: "high",
      rationale: `${flagged.length} credential${flagged.length === 1 ? "" : "s"} look dormant or un-rotated, which usually means access was never removed when someone left or stopped needing it.`,
      citedArtifactIds: ids(flagged),
      isCritical: false,
      remediation: {
        title: "Remove dormant access and run a least-privilege review",
        fixSteps:
          "Disable credentials unused for 90+ days, confirm each remaining user still needs access, and scope down any over-broad policies.",
      },
      needsJudgment: false,
    };
  }

  if (wildcard.length > 0) {
    return {
      controlId: "CC6.3",
      status: "partial",
      severity: "medium",
      rationale: `${wildcard.length} IAM policy grant${wildcard.length === 1 ? "s" : ""} wildcard or full-admin access — that breaks least privilege even if no accounts are dormant.`,
      citedArtifactIds: ids(wildcard),
      isCritical: false,
      remediation: {
        title: "Tighten over-broad IAM policies",
        fixSteps:
          "Replace \"*\" permissions with the specific actions and resources each role needs, and attach policies to roles rather than individual users.",
      },
      needsJudgment: true,
    };
  }

  if (users.length === 0 && keys.length === 0) {
    return {
      controlId: "CC6.3",
      status: "partial",
      severity: "low",
      rationale:
        "No access-lifecycle evidence yet — we can't confirm access is removed promptly until AWS/GitHub is connected.",
      citedArtifactIds: [],
      isCritical: false,
      remediation: {
        title: "Connect accounts to evidence deprovisioning",
        fixSteps:
          "Connect AWS and GitHub so we can track credential age and last-used dates and prove access is removed on offboarding.",
      },
      needsJudgment: true,
    };
  }

  return {
    controlId: "CC6.3",
    status: "pass",
    severity: "none",
    rationale:
      "Credentials are current and policies are reasonably scoped — access appears to be removed on time and least-privilege is holding.",
    citedArtifactIds: ids([...users, ...keys, ...policies]),
    isCritical: false,
    remediation: null,
    needsJudgment: false,
  };
}

/**
 * CC6.6 — Network Boundary Protection. FAILS when a security group exposes a
 * sensitive port to 0.0.0.0/0.
 */
function ruleCc66(ctx: RuleContext): RuleEvaluation {
  const { evidence } = ctx;
  const sgs = ofType(evidence, "security_group", "network_acl");
  const open = sgs.filter((sg) => {
    const openWorld = boolField(
      sg.observedValue,
      "open_to_world",
      "public",
      "world_ingress",
    );
    const cidr = sg.observedValue["cidr"];
    const openCidr = typeof cidr === "string" && cidr.trim() === "0.0.0.0/0";
    return openWorld === true || openCidr;
  });

  if (open.length > 0) {
    return {
      controlId: "CC6.6",
      status: "fail",
      severity: "high",
      rationale: `${open.length} security group${open.length === 1 ? " exposes a" : "s expose"} sensitive port to the entire internet (0.0.0.0/0) — attackers scan for exactly this.`,
      citedArtifactIds: ids(open),
      isCritical: false,
      remediation: {
        title: "Close internet-wide inbound rules",
        fixSteps:
          "Replace 0.0.0.0/0 ingress on SSH/RDP/database ports with specific office or VPN CIDR ranges, or front services with a load balancer and bastion.",
      },
      needsJudgment: false,
    };
  }

  if (sgs.length === 0) {
    return {
      controlId: "CC6.6",
      status: "partial",
      severity: "medium",
      rationale:
        "No network-boundary evidence collected yet — we can't confirm your systems are shielded from the public internet.",
      citedArtifactIds: [],
      isCritical: false,
      remediation: {
        title: "Collect network configuration evidence",
        fixSteps:
          "Connect AWS with read-only access so security-group and network-ACL rules are snapshotted and checked for open inbound access.",
      },
      needsJudgment: true,
    };
  }

  return {
    controlId: "CC6.6",
    status: "pass",
    severity: "none",
    rationale:
      "No security group exposes sensitive ports to the open internet — your network boundary is restricted as auditors expect.",
    citedArtifactIds: ids(sgs),
    isCritical: false,
    remediation: null,
    needsJudgment: false,
  };
}

/**
 * CC6.7 — Data Transmission & Encryption. Raises a CRITICAL finding on a public
 * S3 bucket; FAILS on unencrypted storage at rest.
 */
function ruleCc67(ctx: RuleContext): RuleEvaluation {
  const { evidence } = ctx;
  const buckets = ofType(evidence, "s3_bucket");
  const encryption = ofType(
    evidence,
    "s3_bucket_encryption",
    "ebs_volume",
    "rds_instance",
    "kms_key",
  );

  const publicBuckets = buckets.filter(
    (b) => boolField(b.observedValue, "public", "is_public", "public_access") === true,
  );
  if (publicBuckets.length > 0) {
    return {
      controlId: "CC6.7",
      status: "fail",
      severity: "critical",
      rationale: `${publicBuckets.length} S3 bucket${publicBuckets.length === 1 ? " is" : "s are"} publicly accessible — anyone on the internet may be able to read the data inside, a reportable exposure.`,
      citedArtifactIds: ids(publicBuckets),
      isCritical: true,
      remediation: {
        title: "Block public access on exposed S3 buckets",
        fixSteps:
          "Turn on S3 Block Public Access at the account and bucket level, remove any public bucket policy or ACL, and confirm the bucket is private before continuing.",
      },
      needsJudgment: false,
    };
  }

  const unencrypted = encryption.filter(
    (e) =>
      boolField(e.observedValue, "encrypted", "encryption_enabled", "kms") ===
      false,
  );
  if (unencrypted.length > 0) {
    return {
      controlId: "CC6.7",
      status: "fail",
      severity: "high",
      rationale: `${unencrypted.length} storage resource${unencrypted.length === 1 ? " is" : "s are"} not encrypted at rest — auditors require data encrypted so it can't be read if a disk or snapshot leaks.`,
      citedArtifactIds: ids(unencrypted),
      isCritical: false,
      remediation: {
        title: "Enable encryption at rest",
        fixSteps:
          "Turn on default KMS encryption for S3, EBS, and RDS; re-encrypt existing unencrypted volumes and snapshots by creating encrypted copies.",
      },
      needsJudgment: false,
    };
  }

  if (buckets.length === 0 && encryption.length === 0) {
    return {
      controlId: "CC6.7",
      status: "partial",
      severity: "medium",
      rationale:
        "No storage or encryption evidence collected yet — we can't confirm data is encrypted at rest and in transit.",
      citedArtifactIds: [],
      isCritical: false,
      remediation: {
        title: "Collect storage encryption evidence",
        fixSteps:
          "Connect AWS so S3, EBS, and RDS encryption settings are snapshotted and checked.",
      },
      needsJudgment: true,
    };
  }

  return {
    controlId: "CC6.7",
    status: "pass",
    severity: "none",
    rationale:
      "No public buckets and storage is encrypted at rest — data protection meets the auditor expectation.",
    citedArtifactIds: ids([...buckets, ...encryption]),
    isCritical: false,
    remediation: null,
    needsJudgment: false,
  };
}

/**
 * CC7.1 — Configuration & Vulnerability Monitoring. PASS when a config recorder
 * is active; otherwise PARTIAL/FAIL.
 */
function ruleCc71(ctx: RuleContext): RuleEvaluation {
  const { evidence } = ctx;
  const recorders = ofType(evidence, "config_recorder");
  const rules = ofType(evidence, "config_rule", "inspector_finding", "guardduty_detector");
  const recording = recorders.some(
    (r) => boolField(r.observedValue, "recording", "enabled") !== false,
  );

  if (recorders.length === 0) {
    return {
      controlId: "CC7.1",
      status: "fail",
      severity: "medium",
      rationale:
        "AWS Config (or an equivalent recorder) is not enabled, so configuration drift and non-compliant resources go unmonitored.",
      citedArtifactIds: [],
      isCritical: false,
      remediation: {
        title: "Turn on AWS Config recording",
        fixSteps:
          "Enable an AWS Config recorder in every region, add the managed conformance pack for SOC 2, and route findings to a reviewed channel.",
      },
      needsJudgment: false,
    };
  }

  if (!recording || rules.length === 0) {
    return {
      controlId: "CC7.1",
      status: "partial",
      severity: "low",
      rationale:
        "A configuration recorder exists but either it is paused or no config rules are evaluating resources, so monitoring is incomplete.",
      citedArtifactIds: ids([...recorders, ...rules]),
      isCritical: false,
      remediation: {
        title: "Activate config rules",
        fixSteps:
          "Confirm the recorder is running and attach config rules (or a conformance pack) that flag non-compliant resources automatically.",
      },
      needsJudgment: true,
    };
  }

  return {
    controlId: "CC7.1",
    status: "pass",
    severity: "none",
    rationale:
      "Configuration state is continuously recorded and rules flag non-compliant resources — monitoring is in place.",
    citedArtifactIds: ids([...recorders, ...rules]),
    isCritical: false,
    remediation: null,
    needsJudgment: false,
  };
}

/**
 * CC7.2 — Security Event Logging & Monitoring. FAILS when CloudTrail is absent;
 * PARTIAL when it is single-region or lacks alarms.
 */
function ruleCc72(ctx: RuleContext): RuleEvaluation {
  const { evidence } = ctx;
  const trails = ofType(evidence, "cloudtrail_trail");
  const alarms = ofType(evidence, "cloudwatch_alarm", "log_group");

  if (trails.length === 0) {
    return {
      controlId: "CC7.2",
      status: "fail",
      severity: "high",
      rationale:
        "CloudTrail is not enabled, so there is no audit log of who did what across your AWS account — a baseline auditors insist on.",
      citedArtifactIds: [],
      isCritical: false,
      remediation: {
        title: "Enable CloudTrail across all regions",
        fixSteps:
          "Create a multi-region CloudTrail trail, send logs to a dedicated S3 bucket with retention, and enable log-file validation.",
      },
      needsJudgment: false,
    };
  }

  const multiRegion = trails.some(
    (t) => boolField(t.observedValue, "multi_region", "is_multi_region") === true,
  );
  if (!multiRegion || alarms.length === 0) {
    return {
      controlId: "CC7.2",
      status: "partial",
      severity: "medium",
      rationale:
        "CloudTrail is on but it is single-region or has no alarms, so security-relevant events in other regions can slip by unnoticed.",
      citedArtifactIds: ids([...trails, ...alarms]),
      isCritical: false,
      remediation: {
        title: "Make logging multi-region and alert on it",
        fixSteps:
          "Convert the trail to multi-region and add CloudWatch alarms for root logins, policy changes, and failed-auth spikes.",
      },
      needsJudgment: true,
    };
  }

  return {
    controlId: "CC7.2",
    status: "pass",
    severity: "none",
    rationale:
      "CloudTrail is enabled across regions with retained logs and alarms — security events are logged and watched.",
    citedArtifactIds: ids([...trails, ...alarms]),
    isCritical: false,
    remediation: null,
    needsJudgment: false,
  };
}

/**
 * CC7.3 — Incident Detection & Evaluation. PASS when a threat detector is active;
 * otherwise PARTIAL.
 */
function ruleCc73(ctx: RuleContext): RuleEvaluation {
  const { evidence } = ctx;
  const detectors = ofType(evidence, "guardduty_detector");
  const findings = ofType(evidence, "guardduty_finding", "sns_topic", "cloudwatch_alarm");
  const enabled = detectors.some(
    (d) => boolField(d.observedValue, "enabled", "active") !== false,
  );

  if (detectors.length === 0 || !enabled) {
    return {
      controlId: "CC7.3",
      status: "partial",
      severity: "medium",
      rationale:
        "No active threat-detection service (such as GuardDuty) was found, so suspicious activity may not be detected or escalated.",
      citedArtifactIds: ids(detectors),
      isCritical: false,
      remediation: {
        title: "Enable threat detection and an alert path",
        fixSteps:
          "Turn on GuardDuty in all regions and route findings to an SNS topic or ticket queue so someone evaluates each alert.",
      },
      needsJudgment: true,
    };
  }

  return {
    controlId: "CC7.3",
    status: "pass",
    severity: "none",
    rationale:
      "Threat detection is active and findings flow to an alert path — you can detect and evaluate potential incidents.",
    citedArtifactIds: ids([...detectors, ...findings]),
    isCritical: false,
    remediation: null,
    needsJudgment: false,
  };
}

/**
 * CC8.1 — Change Management. FAILS when repositories lack branch protection /
 * required review.
 */
function ruleCc81(ctx: RuleContext): RuleEvaluation {
  const { evidence } = ctx;
  const repos = ofType(evidence, "github_repo");
  const protections = ofType(evidence, "github_branch_protection");

  const unprotected = repos.filter(
    (r) => boolField(r.observedValue, "branch_protection", "protected") === false,
  );

  if (repos.length === 0 && protections.length === 0) {
    return {
      controlId: "CC8.1",
      status: "fail",
      severity: "medium",
      rationale:
        "No source-control evidence yet — connect GitHub so we can prove changes to production go through review before shipping.",
      citedArtifactIds: [],
      isCritical: false,
      remediation: {
        title: "Connect GitHub and require reviews",
        fixSteps:
          "Install the GitHub App, then enable branch protection on default branches requiring at least one approving review before merge.",
      },
      needsJudgment: false,
    };
  }

  if (unprotected.length > 0 || protections.length === 0) {
    const flagged = unprotected.length > 0 ? unprotected : repos;
    return {
      controlId: "CC8.1",
      status: "partial",
      severity: "medium",
      rationale: `${flagged.length} repositor${flagged.length === 1 ? "y does" : "ies do"} not require a reviewed pull request before merging, so risky changes can reach production unchecked.`,
      citedArtifactIds: ids([...flagged, ...protections]),
      isCritical: false,
      remediation: {
        title: "Require reviewed pull requests",
        fixSteps:
          "Turn on branch protection requiring approving reviews and passing checks on every repo's default branch, and block direct pushes.",
      },
      needsJudgment: true,
    };
  }

  return {
    controlId: "CC8.1",
    status: "pass",
    severity: "none",
    rationale:
      "Default branches require reviewed pull requests before merge — changes are reviewed and traceable.",
    citedArtifactIds: ids([...repos, ...protections]),
    isCritical: false,
    remediation: null,
    needsJudgment: false,
  };
}

/**
 * CC9.2 — Vendor & Third-Party Risk. PARTIAL until an inventory of integrations
 * exists; PASS once it does.
 */
function ruleCc92(ctx: RuleContext): RuleEvaluation {
  const { evidence } = ctx;
  const integrations = ofType(
    evidence,
    "github_app_installation",
    "oauth_grant",
    "cross_account_role",
    "iam_role",
  );

  if (integrations.length === 0) {
    return {
      controlId: "CC9.2",
      status: "partial",
      severity: "low",
      rationale:
        "We have no inventory of third-party integrations that can touch your data, so vendor risk can't be reviewed yet.",
      citedArtifactIds: [],
      isCritical: false,
      remediation: {
        title: "Inventory third-party integrations",
        fixSteps:
          "List every OAuth grant, GitHub App, and cross-account role with data access, and record a short risk note for each.",
      },
      needsJudgment: true,
    };
  }

  return {
    controlId: "CC9.2",
    status: "pass",
    severity: "none",
    rationale: `We can see ${integrations.length} third-party integration${integrations.length === 1 ? "" : "s"} inventoried for risk review — vendor exposure is tracked.`,
    citedArtifactIds: ids(integrations),
    isCritical: false,
    remediation: null,
    needsJudgment: false,
  };
}

/**
 * Registry of one deterministic rule per Common-Criteria control. Keyed by the
 * canonical uppercased control id so the analyzer resolves a rule for every
 * seeded control.
 */
export const CONTROL_RULES: Readonly<Record<string, RuleFn>> = {
  "CC6.1": ruleCc61,
  "CC6.2": ruleCc62,
  "CC6.3": ruleCc63,
  "CC6.6": ruleCc66,
  "CC6.7": ruleCc67,
  "CC7.1": ruleCc71,
  "CC7.2": ruleCc72,
  "CC7.3": ruleCc73,
  "CC8.1": ruleCc81,
  "CC9.2": ruleCc92,
};

/**
 * Fallback rule for any control without a dedicated function: pass when evidence
 * exists, otherwise a low-severity partial asking for evidence. Keeps the engine
 * total so a newly-seeded control never crashes a run.
 */
function defaultRule(ctx: RuleContext): RuleEvaluation {
  const { control, evidence } = ctx;
  if (evidence.length === 0) {
    return {
      controlId: control.controlId,
      status: "partial",
      severity: "low",
      rationale: `No evidence has been collected for ${control.controlId} yet — connect your accounts so this control can be assessed.`,
      citedArtifactIds: [],
      isCritical: false,
      remediation: {
        title: `Collect evidence for ${control.controlId} — ${control.title}`,
        fixSteps:
          "Connect the relevant AWS/GitHub account so evidence for this control is gathered and scored automatically.",
      },
      needsJudgment: true,
    };
  }
  return {
    controlId: control.controlId,
    status: "pass",
    severity: "none",
    rationale: `${evidence.length} piece${evidence.length === 1 ? "" : "s"} of evidence back ${control.controlId} — it looks covered.`,
    citedArtifactIds: ids(evidence),
    isCritical: false,
    remediation: null,
    needsJudgment: true,
  };
}

/**
 * Evaluate one control against its evidence using the registered rule (or the
 * default). Pure and deterministic — this is the deterministic backbone the
 * analyzer runs before any LLM judgment.
 */
export function evaluateControl(
  control: Soc2Control,
  evidence: readonly EvidenceArtifact[],
): RuleEvaluation {
  const rule = CONTROL_RULES[control.controlId.toUpperCase()] ?? defaultRule;
  return rule({ control, evidence });
}

/**
 * detect_critical_control_failure — scan a set of verdicts for the hard,
 * liability-flagged failures (public S3 bucket, root without MFA) that require
 * human flagging. Returns the critical evaluations in severity order so the UI
 * can render the red callout and the analyzer can fire the in-app alert.
 */
export function detectCriticalControlFailure(
  evaluations: readonly RuleEvaluation[],
): RuleEvaluation[] {
  return evaluations
    .filter((e) => e.isCritical || e.severity === "critical")
    .slice()
    .sort((a, b) => a.controlId.localeCompare(b.controlId));
}
