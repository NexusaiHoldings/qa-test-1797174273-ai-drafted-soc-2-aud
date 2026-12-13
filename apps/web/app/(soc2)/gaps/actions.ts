"use server";

/**
 * Server actions for the gap-analysis board (F1-006).
 *
 * The /gaps hero's single accent button and the empty-state CTA both post here
 * to kick off a fresh run. The action resolves the session user and their org,
 * runs the analysis through lib/soc2/gap-analyzer (deterministic rules →
 * score_control_gap judgment → persisted gaps + remediation tasks + critical
 * alert), then revalidates and redirects into the new run's ledger. All access
 * is org-scoped; a user without a workspace is bounced with a clear message
 * rather than touching another org's data.
 */

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { buildDb } from "@/lib/db";
import { getSessionUser } from "@/lib/admin-auth";
import { resolveOrganizationId } from "@/lib/soc2/control-library";
import { runGapAnalysis } from "@/lib/soc2/gap-analyzer";

/** Structured server-side log helper (never console.log left behind). */
function logEvent(event: string, fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ level: "info", event, ...fields }));
}

/**
 * Run a new gap analysis for the current user's organization. Redirects into the
 * new run's full ledger on success (or back to /gaps with an error code when the
 * user has no workspace or the run throws). Never silently swallows a failure —
 * the user always lands somewhere with a message.
 */
export async function runGapAnalysisAction(): Promise<void> {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const db = buildDb();
  const organizationId = await resolveOrganizationId(db, user.id);
  if (!organizationId) redirect("/gaps?err=no-workspace");

  let runId: string | null = null;
  try {
    const result = await runGapAnalysis(db, organizationId, user.id, "manual");
    runId = result.runId;
    logEvent("gap_run_triggered", {
      organizationId,
      userId: user.id,
      runId: result.runId,
      readiness: result.readinessScore,
      critical: result.criticalCount,
      tasks: result.taskCount,
    });
  } catch (error) {
    logEvent("gap_run_failed", {
      organizationId,
      userId: user.id,
      error: error instanceof Error ? error.message : String(error),
    });
    redirect("/gaps?err=run-failed");
  }

  revalidatePath("/gaps");
  if (runId) {
    revalidatePath(`/gaps/${runId}`);
    redirect(`/gaps/${runId}?msg=run-complete`);
  }
  redirect("/gaps?msg=run-complete");
}
