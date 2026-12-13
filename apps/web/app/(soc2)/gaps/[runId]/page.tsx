/**
 * /gaps/[runId] — the full per-control ledger for one gap-analysis run (F1-006).
 *
 * Where /gaps is the dashboard (hero + kanban + delta), this is the complete
 * audit trail: every evaluated control with its pass/partial/fail status,
 * severity, plain-English rationale, the exact evidence artifacts the verdict is
 * grounded on, and the remediation task (with owner + due date) it produced.
 * Critical failures are surfaced in a red callout at the top.
 *
 * Server component. Customer-scoped: the run is looked up by id AND org, so a
 * user can never read another organization's ledger.
 */

import type { JSX } from "react";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { buildDb } from "@/lib/db";
import { getSessionUser } from "@/lib/admin-auth";
import { resolveOrganizationId } from "@/lib/soc2/control-library";
import {
  getRun,
  getRunGaps,
  getRunTasks,
  type GapRecord,
  type RemediationTask,
} from "@/lib/soc2/gap-analyzer";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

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

/** Accent colour for a status. */
function statusColor(status: string): string {
  switch (status) {
    case "pass":
      return "#16a34a";
    case "partial":
      return "#d97706";
    default:
      return "#dc2626";
  }
}

/** A small coloured pill. */
function Pill({ text, color }: { text: string; color: string }): JSX.Element {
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
        background: color,
      }}
    >
      {text}
    </span>
  );
}

/** One control's full ledger entry: verdict, rationale, evidence, remediation. */
function LedgerRow({
  gap,
  task,
}: {
  gap: GapRecord;
  task: RemediationTask | undefined;
}): JSX.Element {
  return (
    <div
      className="card"
      style={{
        borderLeft: `4px solid ${severityColor(gap.severity)}`,
        marginBottom: "1rem",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: "0.6rem",
          flexWrap: "wrap",
        }}
      >
        <strong style={{ fontSize: "1.05rem" }}>
          {gap.controlId} · {gap.controlTitle}
        </strong>
        <Pill text={gap.status} color={statusColor(gap.status)} />
        {gap.status !== "pass" && (
          <Pill text={gap.severity} color={severityColor(gap.severity)} />
        )}
        {gap.isCritical && <Pill text="critical" color="#dc2626" />}
        <span className="muted" style={{ fontSize: "0.75em" }}>
          {gap.method === "llm_judgment" ? "rule + judgment" : "deterministic rule"}
        </span>
      </div>

      <p style={{ margin: "0.5rem 0 0" }}>{gap.rationale}</p>

      <p className="muted" style={{ margin: "0.5rem 0 0", fontSize: "0.85em" }}>
        <strong>Cited evidence:</strong>{" "}
        {gap.citedArtifacts.length === 0
          ? "none collected for this control yet"
          : gap.citedArtifacts.map((a) => a.label).join("; ")}
      </p>

      {task && (
        <div
          style={{
            marginTop: "0.75rem",
            paddingTop: "0.75rem",
            borderTop: "1px solid rgba(128,128,128,0.25)",
          }}
        >
          <strong>Remediation:</strong> {task.title}
          <p className="muted" style={{ margin: "0.3rem 0 0", fontSize: "0.85em" }}>
            {task.fixSteps}
          </p>
          <p className="muted" style={{ margin: "0.3rem 0 0", fontSize: "0.8em" }}>
            Owner: {task.ownerEmail ?? "unassigned"}
            {task.ownerRole ? ` (${task.ownerRole})` : ""}
            {task.dueDate ? ` · due ${task.dueDate}` : ""}
          </p>
        </div>
      )}
    </div>
  );
}

export default async function RunLedgerPage({
  params,
}: {
  params: { runId: string };
}): Promise<JSX.Element> {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const db = buildDb();
  const organizationId = await resolveOrganizationId(db, user.id);
  if (!organizationId) redirect("/gaps?err=no-workspace");

  const run = await getRun(db, organizationId, params.runId);
  if (!run) notFound();

  const [gaps, tasks] = await Promise.all([
    getRunGaps(db, organizationId, run.id),
    getRunTasks(db, organizationId, run.id),
  ]);

  const taskByGap = new Map<string, RemediationTask>();
  for (const task of tasks) taskByGap.set(task.gapId, task);

  const criticalGaps = gaps.filter((g) => g.isCritical);
  const scoreColor =
    run.readinessScore >= 80
      ? "#16a34a"
      : run.readinessScore >= 50
        ? "#d97706"
        : "#dc2626";

  return (
    <main>
      <p style={{ marginBottom: "0.25rem" }}>
        <Link className="muted" href="/gaps">
          ← Back to the board
        </Link>
      </p>
      <h1>Control ledger</h1>
      <p>
        Every control this run evaluated, with the evidence behind each verdict
        and the fix it produced.
      </p>

      <div
        className="card"
        style={{ display: "flex", alignItems: "center", gap: "1.25rem", flexWrap: "wrap" }}
      >
        <span style={{ fontSize: "2.75rem", fontWeight: 800, color: scoreColor }}>
          {run.readinessScore}
          <span className="muted" style={{ fontSize: "1rem", fontWeight: 600 }}>
            /100
          </span>
        </span>
        <span className="muted">
          {run.passCount} passing · {run.partialCount} partial · {run.failCount}{" "}
          failing · {run.criticalCount} critical ·{" "}
          {run.completedAt ? `run ${run.completedAt.slice(0, 10)}` : "in progress"}
        </span>
      </div>

      {criticalGaps.length > 0 && (
        <div
          role="alert"
          className="card"
          style={{
            marginTop: "1rem",
            border: "2px solid #dc2626",
            background: "rgba(220, 38, 38, 0.06)",
          }}
        >
          <strong style={{ color: "#dc2626" }}>
            ⚠ {criticalGaps.length} critical security control failure
            {criticalGaps.length === 1 ? "" : "s"} require human sign-off
          </strong>
          <ul style={{ margin: "0.6rem 0 0" }}>
            {criticalGaps.map((g) => (
              <li key={g.id}>
                <strong>{g.controlId}</strong> · {g.rationale}
              </li>
            ))}
          </ul>
        </div>
      )}

      <h2 style={{ marginTop: "1.5rem" }}>Controls</h2>
      {gaps.length === 0 ? (
        <div className="empty">
          <p>
            <strong>This run has no control results.</strong>
          </p>
          <p className="muted">
            It may still be in progress — head back to the board to re-run.
          </p>
        </div>
      ) : (
        <div style={{ marginTop: "0.75rem" }}>
          {gaps.map((gap) => (
            <LedgerRow key={gap.id} gap={gap} task={taskByGap.get(gap.id)} />
          ))}
        </div>
      )}
    </main>
  );
}
