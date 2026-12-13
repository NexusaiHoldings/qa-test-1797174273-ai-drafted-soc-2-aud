"use server";

/**
 * Server actions for the policy workspace (F1-005).
 *
 * These are the only mutating entry points the /policies shelf and the
 * /policies/[id] reading editor use: generate a fresh draft, regenerate one
 * clause, and submit a version for operator approval. Each resolves the session
 * user and their organization, performs the mutation through lib/soc2/
 * policy-drafter, then revalidates and redirects back to the relevant surface
 * with a human-readable message. All DB access is org-scoped; a user without a
 * workspace is bounced with a clear message rather than touching another org's
 * data.
 */

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { buildDb } from "@/lib/db";
import { getSessionUser } from "@/lib/admin-auth";
import { resolveOrganizationId } from "@/lib/soc2/control-library";
import {
  approvePolicyVersion,
  generatePolicyDraft,
  getPolicyDefinition,
  regenerateClause,
} from "@/lib/soc2/policy-drafter";

/** Structured server-side log helper (never console.log left behind). */
function logEvent(event: string, fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ level: "info", event, ...fields }));
}

/** Read a trimmed string field from a submitted FormData. */
function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Generate (or regenerate from scratch) a draft of one policy. Lands the new
 * draft version and redirects the user into the reading editor for it.
 */
export async function generateDraftAction(formData: FormData): Promise<void> {
  const policyKey = field(formData, "policy_key");
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const definition = getPolicyDefinition(policyKey);
  if (!definition) redirect("/policies?err=unknown-policy");

  const db = buildDb();
  const organizationId = await resolveOrganizationId(db, user.id);
  if (!organizationId) redirect("/policies?err=no-workspace");

  const target = `/policies/${encodeURIComponent(definition.policyKey)}`;
  let redirectTo = `${target}?msg=draft-generated`;
  try {
    const version = await generatePolicyDraft(
      db,
      organizationId,
      definition.policyKey,
      user.id,
    );
    logEvent("policy_draft_generated", {
      policyKey: definition.policyKey,
      versionId: version.id,
      versionNumber: version.versionNumber,
      clauseCount: version.clauseCount,
      uncited: version.uncitedClauseCount,
    });
  } catch (err) {
    logEvent("policy_draft_failed", {
      policyKey: definition.policyKey,
      error: String(err),
    });
    redirectTo = `${target}?err=generate-failed`;
  }

  revalidatePath("/policies");
  revalidatePath(target);
  redirect(redirectTo);
}

/**
 * Regenerate a single clause of a draft version in place. Only drafts are
 * editable; a submitted/approved version is left untouched by the drafter.
 */
export async function regenerateClauseAction(formData: FormData): Promise<void> {
  const policyKey = field(formData, "policy_key");
  const versionId = field(formData, "version_id");
  const clauseId = field(formData, "clause_id");
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const definition = getPolicyDefinition(policyKey);
  const target = definition
    ? `/policies/${encodeURIComponent(definition.policyKey)}`
    : "/policies";

  if (!definition || !versionId || !clauseId) {
    redirect(`${target}?err=invalid-request`);
  }

  const db = buildDb();
  const organizationId = await resolveOrganizationId(db, user.id);
  if (!organizationId) redirect("/policies?err=no-workspace");

  let redirectTo = `${target}?msg=clause-regenerated`;
  try {
    const version = await regenerateClause(
      db,
      organizationId,
      versionId,
      clauseId,
      user.id,
    );
    if (!version) {
      redirectTo = `${target}?err=clause-not-found`;
    } else {
      logEvent("policy_clause_regenerated", {
        policyKey,
        versionId,
        clauseId,
        status: version.status,
      });
    }
  } catch (err) {
    logEvent("policy_clause_regenerate_failed", {
      policyKey,
      versionId,
      clauseId,
      error: String(err),
    });
    redirectTo = `${target}?err=regenerate-failed`;
  }

  revalidatePath(target);
  redirect(redirectTo);
}

/**
 * Submit a draft for operator approval. Never marks the version approved — it is
 * routed to the operator review queue and moved to 'in_review'. Blocks when any
 * clause is uncited, surfacing the reason to the editor.
 */
export async function approveAction(formData: FormData): Promise<void> {
  const policyKey = field(formData, "policy_key");
  const versionId = field(formData, "version_id");
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const definition = getPolicyDefinition(policyKey);
  const target = definition
    ? `/policies/${encodeURIComponent(definition.policyKey)}`
    : "/policies";

  if (!definition || !versionId) {
    redirect(`${target}?err=invalid-request`);
  }

  const db = buildDb();
  const organizationId = await resolveOrganizationId(db, user.id);
  if (!organizationId) redirect("/policies?err=no-workspace");

  let redirectTo = `${target}?msg=submitted-for-review`;
  try {
    const result = await approvePolicyVersion(
      db,
      organizationId,
      versionId,
      user.id,
    );
    if (!result.ok) {
      redirectTo = `${target}?err=${encodeURIComponent(result.error ?? "approval-blocked")}`;
    } else {
      logEvent("policy_submitted_for_review", { policyKey, versionId });
    }
  } catch (err) {
    logEvent("policy_approve_failed", { policyKey, versionId, error: String(err) });
    redirectTo = `${target}?err=approval-failed`;
  }

  revalidatePath("/policies");
  revalidatePath(target);
  redirect(redirectTo);
}
