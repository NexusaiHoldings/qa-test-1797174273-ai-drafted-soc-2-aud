"use server";

/**
 * Server action for the AWS connect flow.
 *
 * `verifyAwsRoleAction` is the "Verify" button's target. It re-derives the
 * principal + connection server-side (never trusting the client for the org or
 * External ID), performs the real STS AssumeRole verification, and on success
 * flips the connection to `connected` and enqueues the per-(service, region)
 * ingestion jobs. Result + any exact-denied-API / IAM-fix detail is PERSISTED on
 * the connection row (status, last_error) so the revalidated page renders the
 * live "role verified" state or the precise error panel after the round-trip.
 *
 * Used as a plain Server Action form target, so it runs inside the page's own
 * server component with no extra client bundle.
 */
import { revalidatePath } from "next/cache";
import { buildDb } from "@/lib/db";
import { requireConnectionManager, type Soc2Principal } from "@/lib/soc2/access";
import {
  enqueueIngestionJobs,
  getOrCreatePendingConnection,
  markConnectionError,
  markConnectionVerified,
  verifyRole,
} from "@/lib/soc2/connectors/aws";

/**
 * Verify the pasted Role ARN. Plain Server Action (FormData → void): all
 * user-facing result state is persisted on soc2_connections and read back by
 * the revalidated page.
 */
export async function verifyAwsRoleAction(formData: FormData): Promise<void> {
  const roleArn = String(formData.get("roleArn") ?? "").trim();

  let principal: Soc2Principal;
  try {
    principal = await requireConnectionManager();
  } catch {
    // Not authorized / not signed in — the page gate also redirects; nothing to
    // persist against an org we cannot resolve.
    revalidatePath("/connect/aws");
    return;
  }

  const db = buildDb();
  const connection = await getOrCreatePendingConnection(
    db,
    principal.organizationId,
    principal.userId,
  );

  if (!roleArn) {
    await markConnectionError(
      db,
      connection.id,
      principal.organizationId,
      "Paste the Role ARN from the stack output before verifying.",
    );
    revalidatePath("/connect/aws");
    return;
  }

  // The browser never supplies the External ID — we re-derive it server-side so
  // a client cannot verify against another tenant's ExternalId.
  const result = await verifyRole({ roleArn, externalId: connection.externalId });

  if (!result.verified) {
    const detail = [result.error, result.deniedApi ? `Denied API: ${result.deniedApi}` : null, result.iamFix]
      .filter(Boolean)
      .join("\n\n");
    await markConnectionError(db, connection.id, principal.organizationId, detail);
    console.info(
      JSON.stringify({
        evt: "soc2.aws.verify_failed",
        organization_id: principal.organizationId,
        connection_id: connection.id,
        denied_api: result.deniedApi ?? null,
      }),
    );
    revalidatePath("/connect/aws");
    revalidatePath("/connect");
    return;
  }

  await markConnectionVerified(
    db,
    connection.id,
    principal.organizationId,
    roleArn,
    result.accountId ?? "",
  );

  const enqueue = await enqueueIngestionJobs(db, {
    organizationId: principal.organizationId,
    connectionId: connection.id,
    regions: connection.regions,
  });

  console.info(
    JSON.stringify({
      evt: "soc2.aws.verified",
      organization_id: principal.organizationId,
      connection_id: connection.id,
      account_id: result.accountId,
      jobs_enqueued: enqueue.enqueued,
    }),
  );

  revalidatePath("/connect/aws");
  revalidatePath("/connect");
}
