/**
 * /controls — SOC 2 control library coverage grid (F1-004).
 *
 * A card grid, one card per seeded Common-Criteria control, each with a radial
 * coverage ring and a ONE-LINE verdict in non-expert language (the Vanta G2
 * gripe: "difficult to navigate for someone who is not a compliance expert").
 * Customer-scoped: a signed-in user sees only their organization's evidence.
 *
 * Server component — no client JS. The ring is inline SVG; the whole grid is
 * styled by the substrate's globals.css element + .card baseline.
 */

import type { JSX } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { buildDb } from "@/lib/db";
import { getSessionUser } from "@/lib/admin-auth";
import {
  getControlCoverage,
  resolveOrganizationId,
  seedControlLibrary,
  type ControlCoverage,
} from "@/lib/soc2/control-library";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Colour band for the ring — monochrome-safe accent by coverage level. */
function ringColor(coverage: number): string {
  if (coverage >= 0.75) return "#16a34a"; // solid
  if (coverage >= 0.34) return "#d97706"; // in progress
  return "#9ca3af"; // not started
}

/** Inline SVG radial coverage ring (server-rendered, no client JS). */
function CoverageRing({
  coverage,
  label,
}: {
  coverage: number;
  label: string;
}): JSX.Element {
  const size = 72;
  const stroke = 8;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const pct = Math.max(0, Math.min(1, coverage));
  const dash = circumference * pct;
  const color = ringColor(coverage);

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={`${label} — ${Math.round(pct * 100)}% covered`}
    >
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.15}
        strokeWidth={stroke}
      />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke={color}
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeDasharray={`${dash} ${circumference - dash}`}
        strokeDashoffset={circumference * 0.25}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
      <text
        x="50%"
        y="50%"
        dominantBaseline="central"
        textAnchor="middle"
        fontSize="15"
        fontWeight={600}
        fill="currentColor"
      >
        {Math.round(pct * 100)}%
      </text>
    </svg>
  );
}

function ControlCard({ item }: { item: ControlCoverage }): JSX.Element {
  const { control } = item;
  return (
    <Link
      href={`/controls/${encodeURIComponent(control.controlId)}`}
      className="card"
      style={{ display: "block", textDecoration: "none" }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: "1rem" }}>
        <CoverageRing coverage={item.coverage} label={control.controlId} />
        <div>
          <strong>
            {control.controlId} · {control.title}
          </strong>
          <p className="muted" style={{ margin: "0.25rem 0 0" }}>
            {item.verdict}
          </p>
        </div>
      </div>
      {(item.confirmedCount > 0 ||
        item.proposedCount > 0 ||
        item.reviewCount > 0) && (
        <p className="muted" style={{ marginTop: "0.75rem", fontSize: "0.85em" }}>
          {item.confirmedCount} confirmed · {item.proposedCount} proposed
          {item.reviewCount > 0 ? ` · ${item.reviewCount} to review` : ""}
        </p>
      )}
    </Link>
  );
}

export default async function ControlsPage(): Promise<JSX.Element> {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const db = buildDb();

  // Best-effort: keep the shared control library seeded so a brand-new company
  // sees all 10 controls immediately, before any evidence is collected.
  try {
    await seedControlLibrary(db);
  } catch {
    /* seeding is idempotent; a transient failure must not blank the page */
  }

  const organizationId = await resolveOrganizationId(db, user.id);

  let coverage: ControlCoverage[] = [];
  if (organizationId) {
    try {
      coverage = await getControlCoverage(db, organizationId);
    } catch {
      coverage = [];
    }
  }

  const hasAnyEvidence = coverage.some(
    (c) => c.confirmedCount > 0 || c.proposedCount > 0,
  );

  return (
    <main>
      <h1>Your SOC 2 controls</h1>
      <p>
        Each control below is a promise auditors want you to keep. The ring
        shows how much live evidence from your connected accounts already backs
        it up — in plain language, no compliance degree required.
      </p>

      {!organizationId ? (
        <div className="empty">
          <p>
            <strong>No workspace found.</strong>
          </p>
          <p className="muted">
            Join or create an organization to start tracking SOC 2 evidence.
          </p>
        </div>
      ) : !hasAnyEvidence ? (
        <div className="empty">
          <p aria-hidden="true" style={{ fontSize: "2.5rem", margin: 0 }}>
            🛡️
          </p>
          <p>
            <strong>No evidence yet — connect AWS or GitHub.</strong>
          </p>
          <p className="muted">
            Once you connect an account we read it (safely, read-only) and start
            filling these rings automatically. Every control is listed below so
            you can see what&apos;s coming.
          </p>
          <ul
            style={{
              listStyle: "none",
              padding: 0,
              display: "grid",
              gap: "0.75rem",
              maxWidth: "640px",
              margin: "1.5rem auto 0",
              textAlign: "left",
            }}
          >
            {coverage.map((item) => (
              <li key={item.control.controlId} className="muted">
                <strong>{item.control.controlId}</strong> · {item.control.title}
              </li>
            ))}
          </ul>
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
          {coverage.map((item) => (
            <ControlCard key={item.control.controlId} item={item} />
          ))}
        </div>
      )}
    </main>
  );
}
