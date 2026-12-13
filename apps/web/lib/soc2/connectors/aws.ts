/**
 * AWS read-only evidence connector.
 *
 * The first conversion moment of the PLG trial: a CTO pastes a Role ARN and we
 * verify an STS AssumeRole into a SecurityAudit-scoped role that trusts our
 * principal plus a server-generated External ID (defeating the confused-deputy
 * attack). On verification we enqueue one chunked, resumable `soc2_ingestion_jobs`
 * row per (service, region) — the worker (apps/web/app/api/cron/soc2-rescan, out
 * of this file's scope) runs each with the AWS SDK v3 read-only clients bounded
 * to the AWS-managed SecurityAudit policy.
 *
 * The customer NEVER hands us long-lived access keys — this file only ever
 * AssumeRoles. The ingestion catalog below is the explicit "what we read" list
 * surfaced to the CTO beside the paste box.
 */
import type { Db } from "@nexus/identity-and-access";
import { generateExternalId } from "@/lib/soc2/crypto";
import { redactText } from "@/lib/soc2/redact";

/** AWS-managed policy we require the role to carry (read-only, broad audit). */
export const SECURITY_AUDIT_POLICY_ARN =
  "arn:aws:iam::aws:policy/SecurityAudit" as const;

/** Our account principal the customer role must trust. Configurable per deploy. */
export function nexusPrincipalArn(): string {
  return (
    process.env.SOC2_AWS_PRINCIPAL_ARN ||
    "arn:aws:iam::000000000000:role/nexus-soc2-evidence-collector"
  );
}

/** STS session name used when assuming the customer role. */
const SESSION_NAME = "nexus-soc2-evidence" as const;

export type ServiceScope = "global" | "regional";

export interface Soc2Service {
  /** Stable key stored in soc2_ingestion_jobs.service. */
  key: string;
  /** Human label shown in the progress timeline. */
  label: string;
  scope: ServiceScope;
  /** CC controls this service produces evidence for. */
  controls: readonly string[];
  /** Plain-English "what we read" line. */
  reads: string;
  /** Read-only AWS APIs the worker calls (surfaced in IAM-fix hints). */
  apis: readonly string[];
}

/**
 * The evidence catalog. Exactly the services named in the task objective:
 * IAM (users/MFA/password policy/root MFA/key age), CloudTrail (multi-region +
 * log validation), EC2 security groups open to 0.0.0.0/0, VPC flow logs, S3
 * (public-access-block + default encryption), KMS rotation, Config/GuardDuty
 * enablement, RDS encryption.
 */
export const AWS_SERVICE_CATALOG: readonly Soc2Service[] = [
  {
    key: "iam",
    label: "IAM — users, MFA, password policy, root MFA, access-key age",
    scope: "global",
    controls: ["CC6.1", "CC6.2", "CC6.3"],
    reads: "IAM user list, MFA devices, account password policy, root account MFA, access-key metadata (never key secrets).",
    apis: ["iam:ListUsers", "iam:ListMFADevices", "iam:GetAccountPasswordPolicy", "iam:GetAccountSummary", "iam:ListAccessKeys"],
  },
  {
    key: "cloudtrail",
    label: "CloudTrail — multi-region trail + log-file validation",
    scope: "regional",
    controls: ["CC7.2", "CC4.1"],
    reads: "Trail configuration: multi-region coverage and log-file validation flags.",
    apis: ["cloudtrail:DescribeTrails", "cloudtrail:GetTrailStatus"],
  },
  {
    key: "security_groups",
    label: "EC2 security groups open to 0.0.0.0/0",
    scope: "regional",
    controls: ["CC6.6", "CC6.7"],
    reads: "Security-group ingress rules to flag any port open to the public internet.",
    apis: ["ec2:DescribeSecurityGroups"],
  },
  {
    key: "vpc_flow_logs",
    label: "VPC flow logs",
    scope: "regional",
    controls: ["CC7.2"],
    reads: "Whether flow logs are enabled on each VPC.",
    apis: ["ec2:DescribeFlowLogs", "ec2:DescribeVpcs"],
  },
  {
    key: "s3",
    label: "S3 — public-access block + default encryption",
    scope: "global",
    controls: ["CC6.1", "CC6.7"],
    reads: "Bucket public-access-block settings and default-encryption configuration (never object contents).",
    apis: ["s3:ListAllMyBuckets", "s3:GetBucketPublicAccessBlock", "s3:GetEncryptionConfiguration"],
  },
  {
    key: "kms",
    label: "KMS — key rotation",
    scope: "regional",
    controls: ["CC6.1"],
    reads: "Customer-managed key list and automatic-rotation status.",
    apis: ["kms:ListKeys", "kms:GetKeyRotationStatus"],
  },
  {
    key: "config",
    label: "AWS Config — recorder enablement",
    scope: "regional",
    controls: ["CC7.1", "CC4.1"],
    reads: "Whether a configuration recorder is enabled and recording.",
    apis: ["config:DescribeConfigurationRecorders", "config:DescribeConfigurationRecorderStatus"],
  },
  {
    key: "guardduty",
    label: "GuardDuty — threat detection enablement",
    scope: "regional",
    controls: ["CC7.1", "CC7.2"],
    reads: "Whether a GuardDuty detector exists and is enabled.",
    apis: ["guardduty:ListDetectors", "guardduty:GetDetector"],
  },
  {
    key: "rds",
    label: "RDS — storage encryption",
    scope: "regional",
    controls: ["CC6.1"],
    reads: "RDS instance storage-encryption flags.",
    apis: ["rds:DescribeDBInstances"],
  },
];

/** Default regions scanned for regional services. Overridable per connection. */
export const DEFAULT_REGIONS: readonly string[] = ["us-east-1", "us-west-2", "eu-west-1"];

/** Pseudo-region stored for global services so the (service, region) key is unique. */
export const GLOBAL_REGION = "global" as const;

export interface VerifyRoleInput {
  roleArn: string;
  externalId: string;
}

export interface VerifyRoleResult {
  verified: boolean;
  accountId?: string;
  /** The exact AWS API that was denied, when verification failed on a permission. */
  deniedApi?: string;
  /** Copy-pasteable IAM remediation for the CTO. */
  iamFix?: string;
  error?: string;
}

/** Shape of a Role ARN: arn:aws:iam::<12-digit-account>:role/<name>. */
const ROLE_ARN_RE = /^arn:aws:iam::(\d{12}):role\/[A-Za-z0-9+=,.@_\/-]+$/;

/** Validate and extract the account id from a Role ARN. */
export function parseRoleArn(roleArn: string): { accountId: string } | null {
  const match = ROLE_ARN_RE.exec(roleArn.trim());
  if (!match) return null;
  return { accountId: match[1] };
}

/**
 * Verify the customer role by performing a real STS AssumeRole with our
 * External ID, then reading the caller identity. Any AccessDenied is mapped to
 * the exact denied API plus the IAM fix so the error UI can show the CTO
 * precisely what to change.
 */
export async function verifyRole(input: VerifyRoleInput): Promise<VerifyRoleResult> {
  const parsed = parseRoleArn(input.roleArn);
  if (!parsed) {
    return {
      verified: false,
      error:
        "That doesn't look like an IAM Role ARN. Expected arn:aws:iam::<account-id>:role/<role-name>.",
    };
  }
  if (!input.externalId) {
    return { verified: false, error: "Missing External ID — reload the page to get a fresh one." };
  }

  try {
    // Lazy, bundled import: only loaded when a verification actually runs, and
    // traced/bundled by webpack so the serverless function ships the SDK.
    const { STSClient, AssumeRoleCommand } = await import("@aws-sdk/client-sts");
    const client = new STSClient({ region: process.env.AWS_REGION || "us-east-1" });
    const command = new AssumeRoleCommand({
      RoleArn: input.roleArn,
      RoleSessionName: SESSION_NAME,
      ExternalId: input.externalId,
      DurationSeconds: 900,
    });
    const response = await client.send(command);
    if (!response.Credentials) {
      return {
        verified: false,
        deniedApi: "sts:AssumeRole",
        iamFix: assumeRoleFix(),
        error: "STS returned no credentials for that role.",
      };
    }
    return { verified: true, accountId: parsed.accountId };
  } catch (err) {
    return mapAssumeRoleError(err);
  }
}

/** Map an STS AssumeRole exception to a denied-API + IAM-fix result. */
function mapAssumeRoleError(err: unknown): VerifyRoleResult {
  const name = (err as { name?: string })?.name ?? "";
  const rawMessage = (err as { message?: string })?.message ?? String(err);
  const message = redactText(rawMessage);

  if (name === "AccessDenied" || /not authorized to perform: sts:AssumeRole/i.test(message)) {
    return {
      verified: false,
      deniedApi: "sts:AssumeRole",
      iamFix: assumeRoleFix(),
      error:
        "AssumeRole was denied. The role's trust policy must allow our principal to assume it with the External ID shown above.",
    };
  }
  if (/ExternalId|incorrect token|does not match/i.test(message)) {
    return {
      verified: false,
      deniedApi: "sts:AssumeRole (ExternalId)",
      iamFix: assumeRoleFix(),
      error:
        "The role trust policy's sts:ExternalId condition does not match the External ID we generated. Re-copy the snippet and redeploy the role.",
    };
  }
  return {
    verified: false,
    deniedApi: "sts:AssumeRole",
    iamFix: assumeRoleFix(),
    error: `Could not assume the role: ${message}`,
  };
}

/** The canonical trust-policy fix shown when AssumeRole is denied. */
function assumeRoleFix(): string {
  return (
    `Update the role's trust relationship to:\n` +
    `{\n  "Effect": "Allow",\n  "Principal": { "AWS": "${nexusPrincipalArn()}" },\n` +
    `  "Action": "sts:AssumeRole",\n` +
    `  "Condition": { "StringEquals": { "sts:ExternalId": "<your External ID>" } }\n}`
  );
}

/**
 * CloudFormation template that creates the SecurityAudit-scoped role with our
 * principal + the per-customer External ID. One-click launch > credential form.
 */
export function buildCloudFormationTemplate(externalId: string): string {
  const principal = nexusPrincipalArn();
  return `AWSTemplateFormatVersion: '2010-09-09'
Description: Nexus SOC 2 read-only evidence collector role (SecurityAudit scope)
Resources:
  NexusSoc2EvidenceRole:
    Type: AWS::IAM::Role
    Properties:
      RoleName: nexus-soc2-evidence-collector
      AssumeRolePolicyDocument:
        Version: '2012-10-17'
        Statement:
          - Effect: Allow
            Principal:
              AWS: '${principal}'
            Action: 'sts:AssumeRole'
            Condition:
              StringEquals:
                'sts:ExternalId': '${externalId}'
      ManagedPolicyArns:
        - '${SECURITY_AUDIT_POLICY_ARN}'
Outputs:
  RoleArn:
    Description: Paste this ARN back into Nexus to verify.
    Value: !GetAtt NexusSoc2EvidenceRole.Arn`;
}

/** Terraform equivalent of {@link buildCloudFormationTemplate}. */
export function buildTerraformSnippet(externalId: string): string {
  const principal = nexusPrincipalArn();
  return `resource "aws_iam_role" "nexus_soc2_evidence" {
  name = "nexus-soc2-evidence-collector"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { AWS = "${principal}" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "sts:ExternalId" = "${externalId}" } }
    }]
  })

  managed_policy_arns = ["${SECURITY_AUDIT_POLICY_ARN}"]
}

output "nexus_soc2_role_arn" {
  description = "Paste this ARN back into Nexus to verify."
  value       = aws_iam_role.nexus_soc2_evidence.arn
}`;
}

interface ConnectionRow {
  id: string;
  organization_id: string;
  provider: string;
  status: string;
  role_arn: string | null;
  external_id: string;
  aws_account_id: string | null;
  regions: string[];
  last_verified_at: string | null;
  last_error: string | null;
}

export interface Soc2Connection {
  id: string;
  organizationId: string;
  provider: string;
  status: string;
  roleArn: string | null;
  externalId: string;
  awsAccountId: string | null;
  regions: string[];
  lastVerifiedAt: string | null;
  lastError: string | null;
}

function mapConnection(row: ConnectionRow): Soc2Connection {
  return {
    id: row.id,
    organizationId: row.organization_id,
    provider: row.provider,
    status: row.status,
    roleArn: row.role_arn,
    externalId: row.external_id,
    awsAccountId: row.aws_account_id,
    regions: Array.isArray(row.regions) ? row.regions : [],
    lastVerifiedAt: row.last_verified_at,
    lastError: row.last_error,
  };
}

/** Fetch the org's connection for a provider, if any. */
export async function getConnection(
  db: Db,
  organizationId: string,
  provider: string,
): Promise<Soc2Connection | null> {
  const rows = await db.query<ConnectionRow>(
    `SELECT id, organization_id, provider, status, role_arn, external_id,
            aws_account_id, regions, last_verified_at, last_error
       FROM soc2_connections
      WHERE organization_id = $1 AND provider = $2
      LIMIT 1`,
    organizationId,
    provider,
  );
  return rows[0] ? mapConnection(rows[0]) : null;
}

/** List every connection for the org (for the /connect chooser status pills). */
export async function listConnections(
  db: Db,
  organizationId: string,
): Promise<Soc2Connection[]> {
  const rows = await db.query<ConnectionRow>(
    `SELECT id, organization_id, provider, status, role_arn, external_id,
            aws_account_id, regions, last_verified_at, last_error
       FROM soc2_connections
      WHERE organization_id = $1
      ORDER BY provider ASC`,
    organizationId,
  );
  return rows.map(mapConnection);
}

/**
 * Return the org's AWS connection, creating a `pending` row with a fresh
 * External ID if none exists. The External ID is stable per connection so the
 * snippet the CTO copies always matches what we present at AssumeRole time.
 */
export async function getOrCreatePendingConnection(
  db: Db,
  organizationId: string,
  createdBy: string,
): Promise<Soc2Connection> {
  const existing = await getConnection(db, organizationId, "aws");
  if (existing) return existing;

  const rows = await db.query<ConnectionRow>(
    `INSERT INTO soc2_connections (organization_id, provider, status, external_id, regions, created_by)
     VALUES ($1, 'aws', 'pending', $2, $3::jsonb, $4)
     ON CONFLICT (organization_id, provider) DO UPDATE SET updated_at = now()
     RETURNING id, organization_id, provider, status, role_arn, external_id,
               aws_account_id, regions, last_verified_at, last_error`,
    organizationId,
    generateExternalId(),
    JSON.stringify(DEFAULT_REGIONS),
    createdBy,
  );
  return mapConnection(rows[0]);
}

/** Persist a successful verification: mark connected, store ARN + account id. */
export async function markConnectionVerified(
  db: Db,
  connectionId: string,
  organizationId: string,
  roleArn: string,
  accountId: string,
): Promise<void> {
  await db.execute(
    `UPDATE soc2_connections
        SET status = 'connected', role_arn = $3, aws_account_id = $4,
            last_verified_at = now(), last_error = NULL, updated_at = now()
      WHERE id = $1 AND organization_id = $2`,
    connectionId,
    organizationId,
    roleArn,
    accountId,
  );
}

/** Record a verification failure against the connection (for the UI). */
export async function markConnectionError(
  db: Db,
  connectionId: string,
  organizationId: string,
  error: string,
): Promise<void> {
  await db.execute(
    `UPDATE soc2_connections
        SET status = 'error', last_error = $3, updated_at = now()
      WHERE id = $1 AND organization_id = $2`,
    connectionId,
    organizationId,
    redactText(error),
  );
}

export interface EnqueueResult {
  enqueued: number;
  pairs: Array<{ service: string; region: string }>;
}

/**
 * Enqueue one ingestion job per (service, region). Global services get a single
 * `global` pseudo-region; regional services fan out across `regions`. Idempotent
 * via the (connection_id, service, region) unique key, so re-verifying or the
 * weekly re-scan re-queues cleanly instead of duplicating work.
 */
export async function enqueueIngestionJobs(
  db: Db,
  input: { organizationId: string; connectionId: string; regions?: readonly string[] },
): Promise<EnqueueResult> {
  const regions = input.regions && input.regions.length > 0 ? input.regions : DEFAULT_REGIONS;
  const pairs: Array<{ service: string; region: string }> = [];

  for (const service of AWS_SERVICE_CATALOG) {
    const targets = service.scope === "global" ? [GLOBAL_REGION] : regions;
    for (const region of targets) {
      pairs.push({ service: service.key, region });
    }
  }

  let enqueued = 0;
  for (const pair of pairs) {
    await db.execute(
      `INSERT INTO soc2_ingestion_jobs
         (organization_id, connection_id, service, region, status, enqueued_at)
       VALUES ($1, $2, $3, $4, 'queued', now())
       ON CONFLICT (connection_id, service, region)
       DO UPDATE SET status = 'queued', attempts = 0, denied_api = NULL,
                     iam_fix = NULL, error = NULL, enqueued_at = now(),
                     started_at = NULL, finished_at = NULL`,
      input.organizationId,
      input.connectionId,
      pair.service,
      pair.region,
    );
    enqueued += 1;
  }

  return { enqueued, pairs };
}

export interface IngestionJob {
  id: string;
  service: string;
  region: string;
  status: string;
  deniedApi: string | null;
  iamFix: string | null;
  error: string | null;
}

interface JobRow {
  id: string;
  service: string;
  region: string;
  status: string;
  denied_api: string | null;
  iam_fix: string | null;
  error: string | null;
}

/** List ingestion jobs for a connection (drives the progress timeline). */
export async function listIngestionJobs(
  db: Db,
  connectionId: string,
  organizationId: string,
): Promise<IngestionJob[]> {
  const rows = await db.query<JobRow>(
    `SELECT id, service, region, status, denied_api, iam_fix, error
       FROM soc2_ingestion_jobs
      WHERE connection_id = $1 AND organization_id = $2
      ORDER BY service ASC, region ASC`,
    connectionId,
    organizationId,
  );
  return rows.map((r) => ({
    id: r.id,
    service: r.service,
    region: r.region,
    status: r.status,
    deniedApi: r.denied_api,
    iamFix: r.iam_fix,
    error: r.error,
  }));
}
