/**
 * /controls/[id] — one control's narrative + stacked evidence ledger (F1-004).
 *
 * Two columns: the control narrative (plain-English intent + what an auditor
 * expects) on the LEFT, and a stacked evidence ledger on the RIGHT — each
 * artifact a card showing resource ARN, observed value, collection timestamp
 * and a confidence chip. Empty state: "No evidence yet — connect AWS or GitHub".
 *
 * Server component, customer-scoped. Styled by the substrate .card / element
 * baseline.
 */

import type { JSX } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { buildDb } from "@/lib/db";
import { getSessionUser } from "@/lib/admin-auth";
import {
  getControl,
  resolveOrganizationId,
  type Soc2Control,
} from "@/lib/soc2/control-library";
import {
  getEvidenceLedger,
  type EvidenceLedgerEntry,
} from "@/lib/soc2/mapping";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Human confidence band label + colour for the chip. */
function confidenceChip(confidence: number): { label: string; color: string } {
  if (confidence >= 0.85) return { label: "High confidence", color: "#16a34a" };
  if (confidence >= 0.7) return { label: "Good confidence", color: "#2563eb" };
  if (confidence > 0) return { label: "Needs review", color: "#d97706" };
  return { label: "Unscored", color: "#9ca3af" };
}

/** Status pill label in non-expert language. */
function statusLabel(status: EvidenceLedgerEntry["status"]): string {
  if (status === "confirmed") return "Confirmed by a reviewer";
  if (status === "rejected") return "Rejected";
  return "Proposed — awaiting sign-off";
}

/** Render observed value JSON compactly for the ledger card. */
function renderObserved(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value;
  try {
    const json = JSON.stringify(value);
    return json.length > 400 ? `${json.slice(0, 400)}…` : json;
  } catch {
    return String(value);
  }
}

/** Format an ISO timestamp as a readable, locale-stable date-time. */
function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function EvidenceCard({ entry }: { entry: EvidenceLedgerEntry }): JSX.Element {
  const chip = confidenceChip(entry.confidence);
  return (
    <li className="card" style={{ listStyle: "none" }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: "0.5rem",
        }}
      >
        <strong>{entry.resourceType}</strong>
        <span
          style={{
            color: chip.color,
            border: `1px solid ${chip.color}`,
            borderRadius: "999px",
            padding: "0.1rem 0.6rem",
            fontSize: "0.75em",
            whiteSpace: "nowrap",
          }}
        >
          {chip.label} · {Math.round(entry.confidence * 100)}%
        </span>
      </div>

      <dl style={{ margin: "0.5rem 0 0" }}>
        <dt className="muted" style={{ fontSize: "0.75em" }}>
          Resource ARN
        </dt>
        <dd style={{ margin: "0 0 0.5rem", wordBreak: "break-all" }}>
          <code>{entry.resourceArn ?? entry.resourceId ?? "—"}</code>
        </dd>

        <dt className="muted" style={{ fontSize: "0.75em" }}>
          Observed value
        </dt>
        <dd style={{ margin: "0 0 0.5rem", wordBreak: "break-word" }}>
          <code>{renderObserved(entry.observedValue)}</code>
        </dd>

        <dt className="muted" style={{ fontSize: "0.75em" }}>
          Collected
        </dt>
        <dd style={{ margin: "0 0 0.5rem" }}>
          {formatTimestamp(entry.collectedAt)} · via {entry.provider}
        </dd>
      </dl>

      <p className="muted" style={{ margin: 0, fontSize: "0.8em" }}>
        {statusLabel(entry.status)}
        {entry.rationale ? ` — ${entry.rationale}` : ""}
      </p>
    </li>
  );
}

function ControlNarrative({ control }: { control: Soc2Control }): JSX.Element {
  return (
    <section style={{ flex: "1 1 320px", minWidth: "280px" }}>
      <h2 style={{ marginTop: 0 }}>What this means</h2>
      <p>{control.intent}</p>

      <h3>What an auditor looks for</h3>
      <p className="muted">{control.auditorExpectations}</p>

      <h3>Evidence that satisfies it</h3>
      <ul>
        {control.artifactTypes.map((t) => (
          <li key={t}>
            <code>{t}</code>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default async function ControlDetailPage({
  params,
}: {
  params: { id: string };
}): Promise<JSX.Element> {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const controlId = decodeURIComponent(params.id).toUpperCase();
  const control = getControl(controlId);

  const db = buildDb();
  const organizationId = await resolveOrganizationId(db, user.id);

  let ledger: EvidenceLedgerEntry[] = [];
  if (control && organizationId) {
    try {
      ledger = await getEvidenceLedger(db, organizationId, control.controlId);
    } catch {
      ledger = [];
    }
  }

  if (!control) {
    return (
      <main>
        <Link href="/controls">← All controls</Link>
        <h1>Unknown control</h1>
        <div className="empty">
          <p>
            <strong>We don&apos;t recognise &ldquo;{controlId}&rdquo;.</strong>
          </p>
          <p className="muted">Pick a control from the library to see its evidence.</p>
        </div>
      </main>
    );
  }

  return (
    <main>
      <p>
        <Link href="/controls">← All controls</Link>
      </p>
      <h1>
        {control.controlId} · {control.title}
      </h1>
      <p>A plain-English look at this control and the live evidence backing it.</p>

      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: "2rem",
          alignItems: "flex-start",
          marginTop: "1.5rem",
        }}
      >
        <ControlNarrative control={control} />

        <section style={{ flex: "1 1 360px", minWidth: "300px" }}>
          <h2 style={{ marginTop: 0 }}>Evidence ledger</h2>
          {ledger.length === 0 ? (
            <div className="empty">
              <p aria-hidden="true" style={{ fontSize: "2.5rem", margin: 0 }}>
                🛡️
              </p>
              <p>
                <strong>No evidence yet — connect AWS or GitHub.</strong>
              </p>
              <p className="muted">
                When you connect an account we&apos;ll collect read-only evidence
                for this control and stack it here, newest first.
              </p>
            </div>
          ) : (
            <ul style={{ padding: 0, display: "grid", gap: "1rem" }}>
              {ledger.map((entry) => (
                <EvidenceCard key={entry.artifactId} entry={entry} />
              ))}
            </ul>
          )}
        </section>
      </div>
    </main>
  );
}
