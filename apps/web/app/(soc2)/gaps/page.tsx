/**
 * /gaps — SOC 2 Gap Analysis & Remediation Board (F1-006).
 *
 * Shows the latest run as a hero readiness score (one large numeral), a red
 * callout for any critical control failure (public S3, root without MFA), a
 * "what changed since last run" delta, and a severity-grouped kanban (Critical /
 * High / Medium) of remediation task cards with owner avatars and status pills.
 * Empty state is an illustrated "Run your first gap analysis" with a single
 * accent button; while a run is in progress the page shows it advancing
 * control-by-control and auto-refreshes.
 *
 * Server component — the only interactive bit is the run button, which posts the
 * runGapAnalysisAction server action. Customer-scoped: a user sees only their
 * organization's run.
 */

import type { JSX } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { buildDb } from "@/lib/db";
import { getSessionUser } from "@/lib/admin-auth";
import { CONTROL_LIBRARY, resolveOrganizationId } from "@/lib/soc2/control-library";
import {
  getLatestRun,
  getRunDelta,
  getRunGaps,
  getRunTasks,
  type GapRecord,
  type GapRun,
  type RemediationTask,
  type RunDelta,
} from "@/lib/soc2/gap-analyzer";
import { runGapAnalysisAction } from "./actions";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Accent colour for a readiness score band (monochrome-safe). */
function scoreColor(score: number): string {
  if (score >= 80) return "#16a34a";
  if (score >= 50) return "#d97706";
  return "#dc2626";
}

/** Accent colour for a severity. */
function severityColor(severity: string): string {
  switch (severity) {
    case "critical":
      return "#dc2626";
    case "high":
      return "#ea580c";
    case "medium":
      return "#d97706";
    case "low":
      return "#2563eb";
    default:
      return "#16a34a";
  }
}

/** Deterministic avatar background from an email/id so colours are stable. */
function avatarColor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) % 360;
  }
  return `hsl(${hash}, 45%, 42%)`;
}

/** Up-to-two-letter initials from an email address. */
function initials(email: string): string {
  const name = email.split("@")[0] || email || "?";
  const parts = name.split(/[._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return name.slice(0, 2).toUpperCase() || "?";
}

/** A round owner avatar with initials, or an "Unassigned" chip. */
function OwnerAvatar({ task }: { task: RemediationTask }): JSX.Element {
  if (!task.ownerEmail) {
    return (
      <span className="muted" style={{ fontSize: "0.8em" }}>
        Unassigned
      </span>
    );
  }
  return (
    <span
      style={{ display: "inline-flex", alignItems: "center", gap: "0.4rem" }}
      title={`${task.ownerEmail}${task.ownerRole ? ` · ${task.ownerRole}` : ""}`}
    >
      <span
        aria-hidden="true"
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: "1.75rem",
          height: "1.75rem",
          borderRadius: "999px",
          background: avatarColor(task.ownerEmail),
          color: "#fff",
          fontSize: "0.7rem",
          fontWeight: 700,
        }}
      >
        {initials(task.ownerEmail)}
      </span>
      <span className="muted" style={{ fontSize: "0.8em" }}>
        {task.ownerEmail}
      </span>
    </span>
  );
}

/** A small coloured status pill for a task/gap severity. */
function SeverityPill({ severity }: { severity: string }): JSX.Element {
  return (
    <span
      style={{
        display: "inline-block",
        padding: "0.1rem 0.5rem",
        borderRadius: "999px",
        fontSize: "0.7rem",
        fontWeight: 700,
        textTransform: "uppercase",
        letterSpacing: "0.03em",
        color: "#fff",
        background: severityColor(severity),
      }}
    >
      {severity}
    </span>
  );
}

/** The single accent button that kicks off a run (a server-action form). */
function RunButton({ label }: { label: string }): JSX.Element {
  return (
    <form action={runGapAnalysisAction} style={{ margin: 0 }}>
      <button type="submit">{label}</button>
    </form>
  );
}

/** The hero: one large readiness numeral plus the run's one-line summary. */
function ReadinessHero({ run }: { run: GapRun }): JSX.Element {
  const color = scoreColor(run.readinessScore);
  return (
    <div
      className="card"
      style={{
        display: "flex",
        alignItems: "center",
        gap: "1.5rem",
        flexWrap: "wrap",
      }}
    >
      <div style={{ lineHeight: 1 }}>
        <span style={{ fontSize: "4.5rem", fontWeight: 800, color }}>
          {run.readinessScore}
        </span>
        <span className="muted" style={{ fontSize: "1.5rem", fontWeight: 600 }}>
          /100
        </span>
      </div>
      <div style={{ flex: "1 1 240px", minWidth: "240px" }}>
        <strong style={{ fontSize: "1.1rem" }}>Audit readiness</strong>
        <p style={{ margin: "0.35rem 0 0" }}>{run.summary}</p>
        <p className="muted" style={{ margin: "0.5rem 0 0", fontSize: "0.85em" }}>
          {run.passCount} passing · {run.partialCount} partial · {run.failCount}{" "}
          failing · {run.criticalCount} critical — across {run.controlsEvaluated}{" "}
          controls.
        </p>
      </div>
    </div>
  );
}

/** Red-bordered callout surfacing critical control failures for human action. */
function CriticalCallout({ gaps }: { gaps: readonly GapRecord[] }): JSX.Element {
  return (
    <div
      role="alert"
      className="card"
      style={{
        border: "2px solid #dc2626",
        background: "rgba(220, 38, 38, 0.06)",
      }}
    >
      <strong style={{ color: "#dc2626" }}>
        ⚠ {gaps.length} critical security control failure
        {gaps.length === 1 ? "" : "s"} — fix before claiming audit-readiness
      </strong>
      <ul style={{ margin: "0.6rem 0 0" }}>
        {gaps.map((g) => (
          <li key={g.id}>
            <strong>{g.controlId}</strong> · {g.rationale}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The "what changed since last run" delta strip. */
function DeltaStrip({ delta }: { delta: RunDelta }): JSX.Element {
  if (!delta.hasPrior) {
    return (
      <p className="muted" style={{ marginTop: "0.5rem" }}>
        This is your first completed run — future runs will show what changed
        here.
      </p>
    );
  }
  const sign = delta.scoreChange > 0 ? "+" : "";
  const changeColor =
    delta.scoreChange > 0
      ? "#16a34a"
      : delta.scoreChange < 0
        ? "#dc2626"
        : "#6b7280";
  return (
    <div className="card" style={{ marginTop: "0.5rem" }}>
      <strong>What changed since last run</strong>
      <p style={{ margin: "0.35rem 0 0" }}>
        Readiness{" "}
        <span style={{ color: changeColor, fontWeight: 700 }}>
          {sign}
          {delta.scoreChange}
        </span>{" "}
        points.
      </p>
      <ul className="muted" style={{ margin: "0.5rem 0 0" }}>
        <li>
          Improved: {delta.improved.length > 0 ? delta.improved.join(", ") : "—"}
        </li>
        <li>
          Regressed:{" "}
          {delta.regressed.length > 0 ? delta.regressed.join(", ") : "—"}
        </li>
        {delta.newCritical.length > 0 && (
          <li style={{ color: "#dc2626" }}>
            New critical: {delta.newCritical.join(", ")}
          </li>
        )}
        {delta.resolvedCritical.length > 0 && (
          <li style={{ color: "#16a34a" }}>
            Resolved critical: {delta.resolvedCritical.join(", ")}
          </li>
        )}
      </ul>
    </div>
  );
}

/** One remediation task card inside a kanban column. */
function TaskCard({ task }: { task: RemediationTask }): JSX.Element {
  return (
    <div
      className="card"
      style={{
        borderLeft: `4px solid ${severityColor(task.severity)}`,
        marginBottom: "0.75rem",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "0.5rem",
        }}
      >
        <strong style={{ fontSize: "0.95rem" }}>{task.title}</strong>
        <SeverityPill severity={task.severity} />
      </div>
      <p className="muted" style={{ margin: "0.4rem 0 0", fontSize: "0.85em" }}>
        {task.controlId} · {task.fixSteps}
      </p>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "0.5rem",
          marginTop: "0.6rem",
          flexWrap: "wrap",
        }}
      >
        <OwnerAvatar task={task} />
        {task.dueDate && (
          <span className="muted" style={{ fontSize: "0.78em" }}>
            Due {task.dueDate}
          </span>
        )}
      </div>
    </div>
  );
}

/** One kanban column for a severity bucket. */
function KanbanColumn({
  bucket,
  tasks,
}: {
  bucket: string;
  tasks: readonly RemediationTask[];
}): JSX.Element {
  return (
    <div>
      <h3 style={{ marginBottom: "0.5rem" }}>
        {bucket}{" "}
        <span className="muted" style={{ fontSize: "0.8em" }}>
          ({tasks.length})
        </span>
      </h3>
      {tasks.length === 0 ? (
        <p className="muted" style={{ fontSize: "0.85em" }}>
          Nothing here — good.
        </p>
      ) : (
        tasks.map((t) => <TaskCard key={t.id} task={t} />)
      )}
    </div>
  );
}

/** Progress view shown while a run is still executing control-by-control. */
function RunningView({ run }: { run: GapRun }): JSX.Element {
  const done = run.controlsEvaluated;
  const total = CONTROL_LIBRARY.length;
  return (
    <div className="card">
      {/* Cheap client-free refresh: re-fetch until the run flips to complete. */}
      <meta httpEquiv="refresh" content="3" />
      <strong>Running your gap analysis…</strong>
      <p className="muted" style={{ marginTop: "0.35rem" }}>
        Checking each control against your evidence. This page refreshes
        automatically.
      </p>
      <ul style={{ marginTop: "0.75rem" }}>
        {CONTROL_LIBRARY.map((c, i) => (
          <li key={c.controlId} className={i < done ? undefined : "muted"}>
            {i < done ? "✓" : "…"} {c.controlId} — {c.title}
          </li>
        ))}
      </ul>
      <p className="muted" style={{ fontSize: "0.8em" }}>
        {Math.min(done, total)} of {total} controls evaluated.
      </p>
    </div>
  );
}

/** Banner for the ?msg / ?err query the action redirects with. */
function Banner({
  msg,
  err,
}: {
  msg?: string;
  err?: string;
}): JSX.Element | null {
  if (err === "no-workspace") {
    return (
      <p role="alert" style={{ color: "#dc2626" }}>
        You need a workspace before running a gap analysis.
      </p>
    );
  }
  if (err === "run-failed") {
    return (
      <p role="alert" style={{ color: "#dc2626" }}>
        The run hit an error and didn&apos;t finish — please try again.
      </p>
    );
  }
  if (msg === "run-complete") {
    return <p style={{ color: "#16a34a" }}>Gap analysis complete.</p>;
  }
  return null;
}

/** First value of a possibly-array search param. */
function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function GapsPage({
  searchParams,
}: {
  searchParams?: { [key: string]: string | string[] | undefined };
}): Promise<JSX.Element> {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const db = buildDb();
  const organizationId = await resolveOrganizationId(db, user.id);

  const banner = (
    <Banner msg={firstParam(searchParams?.msg)} err={firstParam(searchParams?.err)} />
  );

  if (!organizationId) {
    return (
      <main>
        <h1>Gap analysis</h1>
        <p>
          Compare your current controls against the SOC 2 criteria and get a
          prioritized fix list.
        </p>
        {banner}
        <div className="empty">
          <p>
            <strong>No workspace found.</strong>
          </p>
          <p className="muted">
            Join or create an organization to run a gap analysis.
          </p>
        </div>
      </main>
    );
  }

  const run = await getLatestRun(db, organizationId);

  // Empty state — no run has ever happened.
  if (!run) {
    return (
      <main>
        <h1>Gap analysis</h1>
        <p>
          We check your connected evidence against every SOC 2 control and hand
          you a prioritized remediation board — no compliance degree required.
        </p>
        {banner}
        <div className="empty">
          <p aria-hidden="true" style={{ fontSize: "3rem", margin: 0 }}>
            🧭
          </p>
          <p>
            <strong>Run your first gap analysis</strong>
          </p>
          <p className="muted">
            It takes a moment. We&apos;ll score your audit readiness, flag any
            critical failures, and build an owner-assigned fix list.
          </p>
          <div style={{ marginTop: "1rem", display: "inline-block" }}>
            <RunButton label="Run your first gap analysis" />
          </div>
        </div>
      </main>
    );
  }

  // In-progress run — show the control-by-control progress view.
  if (run.status === "running") {
    return (
      <main>
        <h1>Gap analysis</h1>
        <p>Your readiness check is in progress.</p>
        {banner}
        <RunningView run={run} />
      </main>
    );
  }

  const [gaps, tasks, delta] = await Promise.all([
    getRunGaps(db, organizationId, run.id),
    getRunTasks(db, organizationId, run.id),
    getRunDelta(db, organizationId, run),
  ]);

  const criticalGaps = gaps.filter((g) => g.isCritical);
  const buckets: readonly string[] = ["Critical", "High", "Medium"];
  const tasksByBucket = new Map<string, RemediationTask[]>();
  for (const bucket of buckets) tasksByBucket.set(bucket, []);
  for (const task of tasks) {
    const list = tasksByBucket.get(task.severityBucket) ?? tasksByBucket.get("Medium");
    list?.push(task);
  }

  return (
    <main>
      <h1>Gap analysis</h1>
      <p>
        Your latest readiness check against the SOC 2 Trust Service Criteria,
        with a prioritized, owner-assigned remediation board.
      </p>
      {banner}

      <div
        style={{
          display: "flex",
          gap: "0.75rem",
          alignItems: "center",
          flexWrap: "wrap",
          margin: "0.5rem 0 1rem",
        }}
      >
        <RunButton label="Re-run gap analysis" />
        <Link className="btn secondary" href={`/gaps/${run.id}`}>
          View full control ledger
        </Link>
      </div>

      <ReadinessHero run={run} />

      {criticalGaps.length > 0 && (
        <div style={{ marginTop: "1rem" }}>
          <CriticalCallout gaps={criticalGaps} />
        </div>
      )}

      <div style={{ marginTop: "1rem" }}>
        <DeltaStrip delta={delta} />
      </div>

      <h2 style={{ marginTop: "1.5rem" }}>Remediation board</h2>
      {tasks.length === 0 ? (
        <div className="empty">
          <p>
            <strong>No open remediation tasks — every control passed.</strong>
          </p>
          <p className="muted">
            Re-run after your next evidence collection to keep this current.
          </p>
        </div>
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
            gap: "1.25rem",
            marginTop: "0.75rem",
          }}
        >
          {buckets.map((bucket) => (
            <KanbanColumn
              key={bucket}
              bucket={bucket}
              tasks={tasksByBucket.get(bucket) ?? []}
            />
          ))}
        </div>
      )}
    </main>
  );
}
