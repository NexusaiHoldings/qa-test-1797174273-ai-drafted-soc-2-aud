/**
 * /policies/[id] — the reading-first, two-pane policy editor (F1-005).
 *
 * Left pane: the policy as a readable document — generous measure and
 * line-height, one clause after another. Right pane: a sticky evidence rail. When
 * a clause is hovered the artifact(s) it cites light up in the rail (and vice
 * versa) via server-generated :has() CSS, so no client JS is needed for the
 * highlight. Each clause carries an inline comment thread (via
 * @nexus/social-and-engagement) and, while the version is a draft, a
 * "Regenerate clause" action that appears on hover. A disclaimer strip is pinned
 * at the top at all times. Empty state: a ghosted policy outline with a single
 * accent "Generate first draft" action.
 *
 * Server component, customer-scoped. CommentThread is the only client island.
 */

import type { JSX } from "react";
import Link from "next/link";
import { redirect } from "next/navigation";
import { CommentThread } from "@nexus/social-and-engagement";
import { buildDb } from "@/lib/db";
import { getSessionUser } from "@/lib/admin-auth";
import { resolveOrganizationId } from "@/lib/soc2/control-library";
import {
  getPolicyDetail,
  type EvidenceRailArtifact,
  type PolicyClause,
  type PolicyDetail,
  type PolicyStatus,
} from "@/lib/soc2/policy-drafter";
import {
  POLICY_DISCLAIMER,
  POLICY_DISCLAIMER_LONG,
  POLICY_GENERATION_NOTICE,
} from "@/lib/soc2/disclaimer";
import { approveAction, generateDraftAction, regenerateClauseAction } from "./actions";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Human status label + colour for the version badge. */
function statusBadge(status: PolicyStatus): { label: string; color: string } {
  switch (status) {
    case "approved":
      return { label: "Approved", color: "#16a34a" };
    case "in_review":
      return { label: "In review", color: "#d97706" };
    case "archived":
      return { label: "Archived", color: "#9ca3af" };
    default:
      return { label: "Draft", color: "#2563eb" };
  }
}

/** First non-array search param value, or "". */
function firstParam(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

/** Map a known message/error code to friendly copy (or pass through decoded text). */
function friendlyMessage(code: string): string {
  const map: Record<string, string> = {
    "draft-generated": "Fresh draft generated from your latest evidence.",
    "clause-regenerated": "Clause regenerated.",
    "submitted-for-review": "Sent to the operator review queue. You'll see it marked approved once a reviewer signs off.",
    "generate-failed": "We couldn't generate a draft just now. Please try again.",
    "regenerate-failed": "We couldn't regenerate that clause. Please try again.",
    "approval-failed": "We couldn't submit the policy for approval. Please try again.",
    "clause-not-found": "That clause no longer exists.",
    "invalid-request": "That request was missing information.",
    "no-workspace": "No workspace found for your account.",
    "unknown-policy": "Unknown policy.",
    "approval-blocked": "This policy can't be approved yet.",
  };
  if (map[code]) return map[code];
  try {
    return decodeURIComponent(code);
  } catch {
    return code;
  }
}

/** Build the :has()-based highlight + hover-action CSS for this version. */
function buildHighlightCss(clauses: readonly PolicyClause[]): string {
  const rules: string[] = [];
  const highlight =
    "outline:2px solid #2563eb;outline-offset:2px;background:rgba(37,99,235,0.08);";
  for (const clause of clauses) {
    for (const citation of clause.citations) {
      const c = clause.id;
      const a = citation.artifactId;
      // Hovering the clause highlights its cited artifact(s).
      rules.push(
        `.policy-editor:has([data-clause="${c}"]:hover) [data-artifact="${a}"]{${highlight}}`,
      );
      // Hovering the artifact highlights the clause(s) that cite it.
      rules.push(
        `.policy-editor:has([data-artifact="${a}"]:hover) [data-clause="${c}"]{${highlight}}`,
      );
    }
  }
  // The regenerate action is revealed on clause hover (and kept visible on focus
  // for keyboard users).
  rules.push(".clause .clause-actions{opacity:0;transition:opacity .15s ease;}");
  rules.push(".clause:hover .clause-actions,.clause:focus-within .clause-actions{opacity:1;}");
  return rules.join("\n");
}

function CitationChips({ clause }: { clause: PolicyClause }): JSX.Element {
  return (
    <p style={{ margin: "0.5rem 0 0", display: "flex", flexWrap: "wrap", gap: "0.4rem" }}>
      {clause.citations.map((citation) => (
        <a
          key={citation.artifactId}
          href={`#artifact-${citation.artifactId}`}
          style={{
            fontSize: "0.72em",
            border: "1px solid #16a34a",
            color: "#16a34a",
            borderRadius: "999px",
            padding: "0.1rem 0.55rem",
            textDecoration: "none",
            whiteSpace: "nowrap",
          }}
          title={citation.snippet}
        >
          cites {citation.controlId ?? "evidence"}
        </a>
      ))}
    </p>
  );
}

function ClauseBlock({
  clause,
  detail,
  version,
  userId,
}: {
  clause: PolicyClause;
  detail: PolicyDetail;
  version: NonNullable<PolicyDetail["version"]>;
  userId: string;
}): JSX.Element {
  const isDraft = version.status === "draft";
  return (
    <article
      className="clause"
      data-clause={clause.id}
      style={{
        padding: "1.25rem 0",
        borderBottom: "1px solid currentColor",
        borderBottomColor: "rgba(127,127,127,0.2)",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          gap: "1rem",
        }}
      >
        <h2 style={{ margin: 0, fontSize: "1.15rem" }}>{clause.heading}</h2>
        {isDraft && (
          <div className="clause-actions">
            <form action={regenerateClauseAction}>
              <input type="hidden" name="policy_key" value={detail.definition.policyKey} />
              <input type="hidden" name="version_id" value={version.id} />
              <input type="hidden" name="clause_id" value={clause.id} />
              <button
                type="submit"
                className="btn secondary"
                style={{ fontSize: "0.78em", padding: "0.2rem 0.6rem" }}
              >
                Regenerate clause
              </button>
            </form>
          </div>
        )}
      </div>

      <p style={{ margin: "0.6rem 0 0", lineHeight: 1.75, fontSize: "1.02rem" }}>
        {clause.body}
      </p>

      {clause.uncited ? (
        <p
          style={{
            margin: "0.6rem 0 0",
            fontSize: "0.78em",
            color: "#d97706",
            border: "1px solid #d97706",
            borderRadius: "6px",
            padding: "0.3rem 0.6rem",
            display: "inline-block",
          }}
        >
          ⚠ Uncited — no evidence backs this clause yet. It must be resolved before
          approval.
        </p>
      ) : (
        <CitationChips clause={clause} />
      )}

      <details style={{ marginTop: "0.75rem" }}>
        <summary className="muted" style={{ cursor: "pointer", fontSize: "0.85em" }}>
          Comments
        </summary>
        <div style={{ marginTop: "0.5rem" }}>
          <CommentThread
            entityType="soc2_policy_clause"
            entityId={clause.id}
            userId={userId}
          />
        </div>
      </details>
    </article>
  );
}

function EvidenceRailCard({ artifact }: { artifact: EvidenceRailArtifact }): JSX.Element {
  return (
    <li
      id={`artifact-${artifact.artifactId}`}
      data-artifact={artifact.artifactId}
      className="card"
      style={{ listStyle: "none", scrollMarginTop: "6rem" }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          gap: "0.5rem",
        }}
      >
        <strong style={{ fontSize: "0.9rem" }}>{artifact.resourceType}</strong>
        {artifact.controlId && (
          <span className="muted" style={{ fontSize: "0.72em" }}>
            {artifact.controlId}
          </span>
        )}
      </div>
      <p className="muted" style={{ margin: "0.3rem 0 0", fontSize: "0.78em", wordBreak: "break-all" }}>
        <code>{artifact.resourceArn ?? artifact.resourceId ?? "—"}</code>
      </p>
      {artifact.summary && (
        <p style={{ margin: "0.4rem 0 0", fontSize: "0.82em" }}>{artifact.summary}</p>
      )}
      <p className="muted" style={{ margin: "0.3rem 0 0", fontSize: "0.72em" }}>
        via {artifact.provider}
      </p>
    </li>
  );
}

/** The ghosted empty-state outline shown when a policy has never been drafted. */
function EmptyOutline({ detail }: { detail: PolicyDetail }): JSX.Element {
  return (
    <div className="empty" style={{ textAlign: "left" }}>
      <p style={{ textAlign: "center" }}>
        <strong>No draft yet.</strong>
      </p>
      <p className="muted" style={{ textAlign: "center" }}>
        {POLICY_GENERATION_NOTICE}
      </p>

      <div
        aria-hidden="true"
        style={{ opacity: 0.4, margin: "1.5rem 0", filter: "blur(0.3px)" }}
      >
        <div
          style={{
            height: "1.4rem",
            width: "60%",
            background: "currentColor",
            opacity: 0.15,
            borderRadius: "4px",
            marginBottom: "1rem",
          }}
        />
        {detail.definition.controlIds.map((cid) => (
          <div key={cid} style={{ marginBottom: "1.25rem" }}>
            <div
              style={{
                height: "1rem",
                width: "40%",
                background: "currentColor",
                opacity: 0.15,
                borderRadius: "4px",
                marginBottom: "0.5rem",
              }}
            />
            <div
              style={{
                height: "0.7rem",
                width: "95%",
                background: "currentColor",
                opacity: 0.1,
                borderRadius: "4px",
                marginBottom: "0.4rem",
              }}
            />
            <div
              style={{
                height: "0.7rem",
                width: "88%",
                background: "currentColor",
                opacity: 0.1,
                borderRadius: "4px",
              }}
            />
          </div>
        ))}
      </div>

      <div style={{ textAlign: "center" }}>
        <form action={generateDraftAction}>
          <input type="hidden" name="policy_key" value={detail.definition.policyKey} />
          <button type="submit">Generate first draft</button>
        </form>
      </div>
    </div>
  );
}

export default async function PolicyDetailPage({
  params,
  searchParams,
}: {
  params: { id: string };
  searchParams?: { [key: string]: string | string[] | undefined };
}): Promise<JSX.Element> {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const policyKey = decodeURIComponent(params.id);
  const db = buildDb();
  const organizationId = await resolveOrganizationId(db, user.id);

  let detail: PolicyDetail | null = null;
  if (organizationId) {
    try {
      detail = await getPolicyDetail(db, organizationId, policyKey);
    } catch {
      detail = null;
    }
  }

  if (!detail) {
    return (
      <main>
        <p>
          <Link href="/policies">← All policies</Link>
        </p>
        <h1>Unknown policy</h1>
        <div className="empty">
          <p>
            <strong>We don&apos;t recognise that policy.</strong>
          </p>
          <p className="muted">Pick a policy from the shelf to start drafting.</p>
        </div>
      </main>
    );
  }

  const { definition, version, evidenceRail } = detail;
  const msg = firstParam(searchParams?.msg);
  const err = firstParam(searchParams?.err);
  const badge = version ? statusBadge(version.status) : null;

  return (
    <main style={{ maxWidth: "1100px" }}>
      {version && <style dangerouslySetInnerHTML={{ __html: buildHighlightCss(version.clauses) }} />}

      <p>
        <Link href="/policies">← All policies</Link>
      </p>

      {/* Always-visible disclaimer strip, pinned to the top of the viewport. */}
      <div
        role="note"
        style={{
          position: "sticky",
          top: 0,
          zIndex: 5,
          background: "var(--substrate-bg, #fff)",
          border: "1px solid #d97706",
          borderRadius: "8px",
          padding: "0.5rem 0.9rem",
          margin: "0 0 1rem",
          fontSize: "0.85em",
        }}
        title={POLICY_DISCLAIMER_LONG}
      >
        <strong style={{ color: "#d97706" }}>{POLICY_DISCLAIMER}</strong>
      </div>

      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          gap: "1rem",
          flexWrap: "wrap",
        }}
      >
        <h1 style={{ margin: 0 }}>{definition.title}</h1>
        {badge && version && (
          <span
            style={{
              color: badge.color,
              border: `1px solid ${badge.color}`,
              borderRadius: "999px",
              padding: "0.15rem 0.7rem",
              fontSize: "0.8em",
              whiteSpace: "nowrap",
            }}
          >
            {badge.label} · v{version.versionNumber}
          </span>
        )}
      </div>
      <p>{definition.scope}</p>

      {(msg || err) && (
        <div
          role="status"
          style={{
            border: `1px solid ${err ? "#dc2626" : "#16a34a"}`,
            color: err ? "#dc2626" : "#16a34a",
            borderRadius: "8px",
            padding: "0.5rem 0.9rem",
            margin: "0.5rem 0 1rem",
            fontSize: "0.88em",
          }}
        >
          {friendlyMessage(err || msg)}
        </div>
      )}

      {!version ? (
        <EmptyOutline detail={detail} />
      ) : (
        <div
          className="policy-editor"
          style={{
            display: "flex",
            gap: "2.5rem",
            alignItems: "flex-start",
            marginTop: "1rem",
          }}
        >
          {/* LEFT — the reading document. */}
          <section style={{ flex: "1 1 600px", minWidth: "320px", maxWidth: "68ch" }}>
            {version.clauses.length === 0 ? (
              <div className="empty">
                <p className="muted">This draft has no clauses. Regenerate it from the shelf.</p>
              </div>
            ) : (
              version.clauses.map((clause) => (
                <ClauseBlock
                  key={clause.id}
                  clause={clause}
                  detail={detail}
                  version={version}
                  userId={user.id}
                />
              ))
            )}

            <div style={{ marginTop: "1.5rem", display: "flex", gap: "0.75rem", flexWrap: "wrap" }}>
              {version.status === "draft" && (
                <form action={approveAction}>
                  <input type="hidden" name="policy_key" value={definition.policyKey} />
                  <input type="hidden" name="version_id" value={version.id} />
                  <button type="submit" disabled={version.uncitedClauseCount > 0}>
                    {version.uncitedClauseCount > 0
                      ? `Resolve ${version.uncitedClauseCount} uncited clause${
                          version.uncitedClauseCount === 1 ? "" : "s"
                        } to approve`
                      : "Submit for approval"}
                  </button>
                </form>
              )}
              <form action={generateDraftAction}>
                <input type="hidden" name="policy_key" value={definition.policyKey} />
                <button type="submit" className="btn secondary">
                  Regenerate whole policy
                </button>
              </form>
            </div>

            {version.status === "in_review" && (
              <p className="muted" style={{ marginTop: "1rem" }}>
                Submitted for operator review. The customer only sees “Approved”
                once a reviewer signs off.
              </p>
            )}
          </section>

          {/* RIGHT — the sticky evidence rail. */}
          <aside
            style={{
              flex: "0 0 320px",
              position: "sticky",
              top: "4rem",
              maxHeight: "calc(100vh - 5rem)",
              overflowY: "auto",
            }}
          >
            <h2 style={{ marginTop: 0, fontSize: "1rem" }}>Evidence</h2>
            <p className="muted" style={{ fontSize: "0.8em", marginTop: 0 }}>
              Hover a clause to see the evidence it cites.
            </p>
            {evidenceRail.length === 0 ? (
              <div className="empty">
                <p className="muted" style={{ fontSize: "0.85em" }}>
                  No evidence is cited yet. Connect AWS or GitHub, then regenerate.
                </p>
              </div>
            ) : (
              <ul style={{ padding: 0, margin: 0, display: "grid", gap: "0.75rem" }}>
                {evidenceRail.map((artifact) => (
                  <EvidenceRailCard key={artifact.artifactId} artifact={artifact} />
                ))}
              </ul>
            )}
          </aside>
        </div>
      )}
    </main>
  );
}
