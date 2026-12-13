/**
 * /connect — the two-card connector chooser (AWS, GitHub) with live status
 * pills. The AWS card is the first conversion moment of the PLG trial; GitHub
 * is the second MVP source. Each card shows the org's current connection state
 * so a returning CTO sees "Connected" at a glance.
 */
import type { JSX } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { buildDb } from "@/lib/db";
import { getSoc2Principal, canManageConnections } from "@/lib/soc2/access";
import { listConnections } from "@/lib/soc2/connectors/aws";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface ProviderCard {
  provider: string;
  name: string;
  blurb: string;
  href: string | null;
  available: boolean;
}

const PROVIDERS: readonly ProviderCard[] = [
  {
    provider: "aws",
    name: "Amazon Web Services",
    blurb:
      "Read-only evidence via an STS AssumeRole into a SecurityAudit-scoped role. No access keys, ever.",
    href: "/connect/aws",
    available: true,
  },
  {
    provider: "github",
    name: "GitHub",
    blurb:
      "Branch protection, required reviews, and SSO evidence via a GitHub App installation. Coming soon.",
    href: null,
    available: false,
  },
];

function statusLabel(status: string | undefined): { label: string; tone: string } {
  switch (status) {
    case "connected":
      return { label: "Connected", tone: "#0a7d32" };
    case "pending":
      return { label: "Setup started", tone: "#8a6d00" };
    case "error":
      return { label: "Action needed", tone: "#b00020" };
    default:
      return { label: "Not connected", tone: "#666" };
  }
}

export default async function ConnectPage(): Promise<JSX.Element> {
  const principal = await getSoc2Principal();
  if (!principal) redirect("/login");

  const db = buildDb();
  let statusByProvider: Record<string, string> = {};
  try {
    const connections = await listConnections(db, principal.organizationId);
    statusByProvider = Object.fromEntries(connections.map((c) => [c.provider, c.status]));
  } catch {
    statusByProvider = {};
  }

  const canManage = canManageConnections(principal.role);

  return (
    <main>
      <h1>Connect a source</h1>
      <p>
        Connect your infrastructure so Nexus can collect SOC 2 evidence and draft your
        first policy in under 24 hours. We only ever read configuration — never your data.
      </p>

      {!canManage && (
        <p className="muted">
          You can view connection status, but only an organization owner or admin can set
          up a new connection.
        </p>
      )}

      <div className="toolbar" style={{ display: "block" }}>
        {PROVIDERS.map((card) => {
          const pill = statusLabel(statusByProvider[card.provider]);
          return (
            <section className="card" key={card.provider} style={{ marginBottom: "1rem" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                <h2 style={{ margin: 0 }}>{card.name}</h2>
                <span
                  aria-label={`Status: ${pill.label}`}
                  style={{
                    color: pill.tone,
                    border: `1px solid ${pill.tone}`,
                    borderRadius: "999px",
                    padding: "0.1rem 0.6rem",
                    fontSize: "0.8rem",
                    whiteSpace: "nowrap",
                  }}
                >
                  {pill.label}
                </span>
              </div>
              <p className="muted">{card.blurb}</p>
              {card.available && card.href ? (
                <Link className="btn" href={card.href}>
                  {statusByProvider[card.provider] === "connected" ? "Manage" : "Connect"}
                </Link>
              ) : (
                <span className="btn secondary" aria-disabled="true" style={{ opacity: 0.6 }}>
                  Coming soon
                </span>
              )}
            </section>
          );
        })}
      </div>
    </main>
  );
}
