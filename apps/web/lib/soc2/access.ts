/**
 * SOC 2 access boundary.
 *
 * Every SOC 2 page/action is scoped to a CUSTOMER ORG (@nexus/organizations-
 * and-teams). This module resolves the current session user, their org, and
 * their role, so handlers can enforce "owner/admin may connect; everyone may
 * view" without each caller re-deriving the boundary.
 *
 * Auth source: the identity lego session (via admin-auth's getSessionUser,
 * which validates the session_token cookie). Org source: the org_members table
 * the organizations-and-teams lego ships.
 */
import { getSessionUser } from "@/lib/admin-auth";
import { buildDb } from "@/lib/db";

export interface Soc2Principal {
  userId: string;
  email: string;
  organizationId: string;
  organizationName: string;
  role: string;
}

/** Roles permitted to create/verify connections and mutate connector state. */
const WRITE_ROLES: ReadonlySet<string> = new Set(["owner", "admin"]);

interface MemberRow {
  org_id: string;
  role: string;
  name: string | null;
}

/**
 * Resolve the current principal (session user + their primary org). Returns
 * null for anonymous traffic or a logged-in user who belongs to no org.
 *
 * "Primary org" = the org the user owns if any, else the earliest-joined
 * membership — deterministic so repeat loads land on the same tenant.
 */
export async function getSoc2Principal(): Promise<Soc2Principal | null> {
  const user = await getSessionUser();
  if (!user || !user.id) return null;

  const db = buildDb();
  let rows: MemberRow[] = [];
  try {
    rows = await db.query<MemberRow>(
      `SELECT m.org_id, m.role, o.name
         FROM org_members m
         JOIN organizations o ON o.id = m.org_id
        WHERE m.user_id = $1
        ORDER BY (m.role = 'owner') DESC, m.joined_at ASC
        LIMIT 1`,
      user.id,
    );
  } catch {
    rows = [];
  }

  const membership = rows[0];
  if (!membership) return null;

  return {
    userId: user.id,
    email: user.email,
    organizationId: membership.org_id,
    organizationName: membership.name ?? "Your organization",
    role: membership.role,
  };
}

/** True when the role may create/verify connections or enqueue ingestion. */
export function canManageConnections(role: string): boolean {
  return WRITE_ROLES.has(role.toLowerCase());
}

/**
 * Resolve a principal and assert write access. Throws a typed Error the caller
 * (server action) maps to a user-facing message. Keeps the authorization check
 * in one place so no mutating path forgets it.
 */
export async function requireConnectionManager(): Promise<Soc2Principal> {
  const principal = await getSoc2Principal();
  if (!principal) {
    throw new Error("unauthenticated: sign in to connect an account");
  }
  if (!canManageConnections(principal.role)) {
    throw new Error(
      "forbidden: only an organization owner or admin can connect an account",
    );
  }
  return principal;
}
