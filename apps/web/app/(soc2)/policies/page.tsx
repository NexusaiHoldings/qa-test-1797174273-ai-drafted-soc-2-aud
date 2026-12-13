/**
 * /policies — the SOC 2 policy document shelf (F1-005).
 *
 * A shelf of 8 cover-cards, one per policy in the catalogue. Each card shows the
 * policy title, its latest version number, lifecycle status (Draft / In review /
 * Approved) and the citation-coverage percent — how much of the draft is grounded
 * in real evidence. Policies that have never been drafted show a calm
 * "Not started" state with a single accent action to generate the first draft.
 *
 * Server component, customer-scoped: a signed-in user sees only their org's
 * policies. Styled by the substrate globals.css element + .card baseline.
 */

import type { JSX } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { buildDb } from "@/lib/db";
import { getSessionUser } from "@/lib/admin-auth";
import { resolveOrganizationId } from "@/lib/soc2/control-library";
import {
  getPolicyShelf,
  POLICY_CATALOG,
  type PolicyShelfCard,
  type PolicyStatus,
} from "@/lib/soc2/policy-drafter";
import { POLICY_DISCLAIMER, POLICY_DISCLAIMER_LONG } from "@/lib/soc2/disclaimer";
import { generateDraftAction } from "./[id]/actions";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Human-readable status label + monochrome-safe accent colour. */
function statusBadge(status: PolicyStatus | null): { label: string; color: string } {
  switch (status) {
    case "approved":
      return { label: "Approved", color: "#16a34a" };
    case "in_review":
      return { label: "In review", color: "#d97706" };
    case "draft":
      return { label: "Draft", color: "#2563eb" };
    case "archived":
      return { label: "Archived", color: "#9ca3af" };
    default:
      return { label: "Not started", color: "#9ca3af" };
  }
}

/** A thin inline coverage bar (server-rendered, no client JS). */
function CoverageBar({ coverage }: { coverage: number }): JSX.Element {
  const pct = Math.round(Math.max(0, Math.min(1, coverage)) * 100);
  const color = pct >= 75 ? "#16a34a" : pct >= 34 ? "#d97706" : "#9ca3af";
  return (
    <div style={{ marginTop: "0.75rem" }}>
      <div
        aria-hidden="true"
        style={{
          height: "8px",
          borderRadius: "999px",
          background: "currentColor",
          opacity: 0.12,
          position: "relative",
        }}
      >
        <div
          style={{
            position: "absolute",
            inset: 0,
            width: `${pct}%`,
            background: color,
            borderRadius: "999px",
            opacity: 1,
          }}
        />
      </div>
      <p className="muted" style={{ margin: "0.4rem 0 0", fontSize: "0.8em" }}>
        {pct}% of clauses grounded in evidence
      </p>
    </div>
  );
}

function PolicyCard({ card }: { card: PolicyShelfCard }): JSX.Element {
  const { definition } = card;
  const badge = statusBadge(card.status);
  const href = `/policies/${encodeURIComponent(definition.policyKey)}`;
  const started = card.versionNumber !== null;

  return (
    <div className="card" style={{ display: "flex", flexDirection: "column" }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: "0.5rem",
        }}
      >
        <strong>{definition.title}</strong>
        <span
          style={{
            color: badge.color,
            border: `1px solid ${badge.color}`,
            borderRadius: "999px",
            padding: "0.1rem 0.6rem",
            fontSize: "0.72em",
            whiteSpace: "nowrap",
          }}
        >
          {badge.label}
        </span>
      </div>

      <p className="muted" style={{ margin: "0.4rem 0 0" }}>
        {definition.description}
      </p>

      {started ? (
        <>
          <CoverageBar coverage={card.citationCoverage} />
          <p className="muted" style={{ margin: "0.5rem 0 0", fontSize: "0.8em" }}>
            Version {card.versionNumber} · {card.clauseCount} clause
            {card.clauseCount === 1 ? "" : "s"}
            {card.uncitedClauseCount > 0
              ? ` · ${card.uncitedClauseCount} uncited`
              : ""}
          </p>
          <div style={{ marginTop: "auto", paddingTop: "1rem" }}>
            <Link href={href} className="btn secondary">
              Open policy
            </Link>
          </div>
        </>
      ) : (
        <div style={{ marginTop: "auto", paddingTop: "1rem" }}>
          <p className="muted" style={{ marginTop: 0, fontSize: "0.85em" }}>
            No draft yet — generate one grounded in your evidence.
          </p>
          <form action={generateDraftAction}>
            <input type="hidden" name="policy_key" value={definition.policyKey} />
            <button type="submit">Generate first draft</button>
          </form>
        </div>
      )}
    </div>
  );
}

export default async function PoliciesPage(): Promise<JSX.Element> {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const db = buildDb();
  const organizationId = await resolveOrganizationId(db, user.id);

  let shelf: PolicyShelfCard[] = [];
  if (organizationId) {
    try {
      shelf = await getPolicyShelf(db, organizationId);
    } catch {
      shelf = [];
    }
  }
  // If the query failed or returned nothing, still render the full catalogue so
  // the customer sees all 8 policies with a generate action.
  if (shelf.length === 0) {
    shelf = POLICY_CATALOG.map((definition) => ({
      definition,
      versionNumber: null,
      status: null,
      citationCoverage: 0,
      clauseCount: 0,
      uncitedClauseCount: 0,
      updatedAt: null,
    }));
  }

  return (
    <main>
      <h1>Your SOC 2 policies</h1>
      <p>
        Eight policies auditors expect, drafted from the live evidence in your
        connected accounts. Every clause cites the evidence it relies on, so your
        policies stay honest and audit-ready.
      </p>

      <div
        role="note"
        style={{
          border: "1px solid currentColor",
          borderRadius: "8px",
          padding: "0.6rem 0.9rem",
          margin: "1rem 0",
          fontSize: "0.85em",
          opacity: 0.85,
        }}
      >
        <strong>{POLICY_DISCLAIMER}.</strong>{" "}
        <span className="muted">{POLICY_DISCLAIMER_LONG}</span>
      </div>

      {!organizationId ? (
        <div className="empty">
          <p>
            <strong>No workspace found.</strong>
          </p>
          <p className="muted">
            Join or create an organization to start drafting SOC 2 policies.
          </p>
        </div>
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))",
            gap: "1rem",
            marginTop: "1.5rem",
          }}
        >
          {shelf.map((card) => (
            <PolicyCard key={card.definition.policyKey} card={card} />
          ))}
        </div>
      )}
    </main>
  );
}
