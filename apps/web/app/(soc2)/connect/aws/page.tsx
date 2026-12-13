/**
 * /connect/aws — the three-step connect rail.
 *
 * Step 1: copy a CloudFormation OR Terraform snippet that creates a
 *         SecurityAudit-scoped role trusting our principal + a server-generated
 *         External ID.
 * Step 2: paste the Role ARN from the stack output.
 * Step 3: click Verify — a real STS AssumeRole runs server-side; the result is
 *         persisted and this page re-renders with the "role verified" state or
 *         the exact denied-API + IAM-fix error panel.
 *
 * Beside the rail sits the plain-English "what we read / what we never read"
 * panel. Once connected, the per-service ingestion timeline replaces the rail.
 */
import type { JSX } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { buildDb } from "@/lib/db";
import { getSoc2Principal, canManageConnections } from "@/lib/soc2/access";
import {
  AWS_SERVICE_CATALOG,
  buildCloudFormationTemplate,
  buildTerraformSnippet,
  getOrCreatePendingConnection,
  listIngestionJobs,
  type IngestionJob,
  type Soc2Service,
} from "@/lib/soc2/connectors/aws";
import { verifyAwsRoleAction } from "./actions";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type ServiceState = "done" | "partial" | "failed" | "running" | "queued";

interface ServiceProgress {
  service: Soc2Service;
  state: ServiceState;
  total: number;
  done: number;
  failed: number;
}

/** Roll a service's per-region jobs up to a single timeline state. */
function rollUp(service: Soc2Service, jobs: readonly IngestionJob[]): ServiceProgress {
  const mine = jobs.filter((j) => j.service === service.key);
  const total = mine.length;
  const done = mine.filter((j) => j.status === "done").length;
  const failed = mine.filter((j) => j.status === "failed").length;
  const running = mine.filter((j) => j.status === "running").length;

  let state: ServiceState = "queued";
  if (total > 0 && done === total) state = "done";
  else if (failed > 0 && done + failed === total) state = "failed";
  else if (done > 0 || failed > 0) state = "partial";
  else if (running > 0) state = "running";
  return { service, state, total, done, failed };
}

const STATE_META: Record<ServiceState, { label: string; tone: string }> = {
  done: { label: "Done", tone: "#0a7d32" },
  partial: { label: "Partial", tone: "#8a6d00" },
  failed: { label: "Failed", tone: "#b00020" },
  running: { label: "Running", tone: "#1a56c4" },
  queued: { label: "Queued", tone: "#666" },
};

export default async function ConnectAwsPage(): Promise<JSX.Element> {
  const principal = await getSoc2Principal();
  if (!principal) redirect("/login");

  const canManage = canManageConnections(principal.role);
  const db = buildDb();

  const connection = await getOrCreatePendingConnection(
    db,
    principal.organizationId,
    principal.userId,
  );

  const cfnTemplate = buildCloudFormationTemplate(connection.externalId);
  const tfSnippet = buildTerraformSnippet(connection.externalId);

  let jobs: IngestionJob[] = [];
  try {
    jobs = await listIngestionJobs(db, connection.id, principal.organizationId);
  } catch {
    jobs = [];
  }

  const isConnected = connection.status === "connected";
  const isError = connection.status === "error";
  const progress = AWS_SERVICE_CATALOG.map((s) => rollUp(s, jobs));

  return (
    <main>
      <style>{`
        @keyframes soc2-pop { 0% { transform: scale(0.6); opacity: 0; } 60% { transform: scale(1.15); } 100% { transform: scale(1); opacity: 1; } }
        .soc2-check { display:inline-block; animation: soc2-pop 480ms ease-out both; }
        @keyframes soc2-pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.45; } }
        .soc2-running { animation: soc2-pulse 1.1s ease-in-out infinite; }
      `}</style>

      <h1>Connect AWS</h1>
      <p>
        Grant read-only access with an STS AssumeRole — no access keys. Copy the snippet,
        deploy it, paste the Role ARN, and we verify in seconds.
      </p>

      {isConnected ? (
        <section className="card" aria-live="polite">
          <h2>
            <span className="soc2-check" aria-hidden="true" style={{ color: "#0a7d32" }}>
              ✓
            </span>{" "}
            Role verified
          </h2>
          <p className="muted">
            Connected to AWS account <strong>{connection.awsAccountId ?? "—"}</strong>. Evidence
            collection is underway across {jobs.length} jobs.
          </p>
          <Link className="btn" href="/connect">
            Back to sources
          </Link>
        </section>
      ) : (
        <ConnectRail
          externalId={connection.externalId}
          cfnTemplate={cfnTemplate}
          tfSnippet={tfSnippet}
          canManage={canManage}
          isError={isError}
          lastError={connection.lastError}
        />
      )}

      {/* Progress timeline — services, per-service done/partial/failed. */}
      {jobs.length > 0 && (
        <section style={{ marginTop: "2rem" }}>
          <h2>Evidence collection</h2>
          <p className="muted">
            One job per service and region. Each runs read-only against the SecurityAudit scope.
          </p>
          <table>
            <thead>
              <tr>
                <th>Service</th>
                <th>Controls</th>
                <th>Status</th>
                <th>Jobs</th>
              </tr>
            </thead>
            <tbody>
              {progress.map((p) => {
                const meta = STATE_META[p.state];
                return (
                  <tr key={p.service.key}>
                    <td>{p.service.label}</td>
                    <td className="muted">{p.service.controls.join(", ")}</td>
                    <td>
                      <span
                        className={p.state === "running" ? "soc2-running" : undefined}
                        style={{
                          color: meta.tone,
                          border: `1px solid ${meta.tone}`,
                          borderRadius: "999px",
                          padding: "0.1rem 0.6rem",
                          fontSize: "0.8rem",
                        }}
                      >
                        {meta.label}
                      </span>
                    </td>
                    <td className="muted">
                      {p.done}/{p.total}
                      {p.failed > 0 ? ` · ${p.failed} failed` : ""}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      )}

      {/* What we read / what we never read. */}
      <section style={{ marginTop: "2rem" }}>
        <h2>What we read — and what we never read</h2>
        <div className="card">
          <h3 style={{ marginTop: 0 }}>We read (configuration only)</h3>
          <ul>
            {AWS_SERVICE_CATALOG.map((s) => (
              <li key={s.key}>
                <strong>{s.label.split(" — ")[0]}:</strong> {s.reads}
              </li>
            ))}
          </ul>
          <h3>We never read</h3>
          <ul>
            <li>Your application data, database rows, or S3 object contents.</li>
            <li>Secrets, access keys, passwords, or private keys — stripped before storage.</li>
            <li>Anything requiring write access — the role is bounded to AWS-managed SecurityAudit.</li>
          </ul>
        </div>
      </section>
    </main>
  );
}

interface ConnectRailProps {
  externalId: string;
  cfnTemplate: string;
  tfSnippet: string;
  canManage: boolean;
  isError: boolean;
  lastError: string | null;
}

/** The three-step rail shown until the role is verified. */
function ConnectRail(props: ConnectRailProps): JSX.Element {
  return (
    <>
      {/* Illustrated empty-state hero (shown before first verification). */}
      <section
        className="empty"
        style={{ marginBottom: "1.5rem" }}
        aria-label="Get started with AWS"
      >
        <p style={{ fontSize: "2rem", margin: 0 }} aria-hidden="true">
          ☁️→🛡️
        </p>
        <p style={{ fontWeight: 600 }}>
          Connect AWS to generate your first policy in under 24 hours
        </p>
      </section>

      <ol style={{ listStyle: "none", paddingLeft: 0 }}>
        <li className="card" style={{ marginBottom: "1rem" }}>
          <h2>Step 1 — Create the read-only role</h2>
          <p className="muted">
            Deploy either snippet in your AWS account. Both create a role named{" "}
            <code>nexus-soc2-evidence-collector</code> scoped to the AWS-managed SecurityAudit
            policy and locked to your External ID.
          </p>
          <p>
            <strong>Your External ID:</strong> <code>{props.externalId}</code>
          </p>
          <h3>CloudFormation (YAML)</h3>
          <pre>
            <code>{props.cfnTemplate}</code>
          </pre>
          <details>
            <summary>Prefer Terraform? Expand for HCL</summary>
            <pre>
              <code>{props.tfSnippet}</code>
            </pre>
          </details>
        </li>

        <li className="card" style={{ marginBottom: "1rem" }}>
          <h2>Step 2 &amp; 3 — Paste the Role ARN and verify</h2>
          <p className="muted">
            Copy the <code>RoleArn</code> stack output and paste it below, then click Verify.
          </p>
          <form action={verifyAwsRoleAction}>
            <label htmlFor="roleArn">Role ARN</label>
            <input
              id="roleArn"
              name="roleArn"
              type="text"
              placeholder="arn:aws:iam::123456789012:role/nexus-soc2-evidence-collector"
              required
              disabled={!props.canManage}
            />
            <button type="submit" disabled={!props.canManage}>
              Verify role
            </button>
          </form>
          {!props.canManage && (
            <p className="muted">Only an organization owner or admin can verify a connection.</p>
          )}
        </li>
      </ol>

      {props.isError && props.lastError && (
        <section
          className="card"
          role="alert"
          style={{ borderColor: "#b00020" }}
        >
          <h2 style={{ color: "#b00020", marginTop: 0 }}>Verification failed</h2>
          <p className="muted">Fix the issue below, redeploy the role if needed, and verify again.</p>
          <pre>
            <code>{props.lastError}</code>
          </pre>
        </section>
      )}
    </>
  );
}
