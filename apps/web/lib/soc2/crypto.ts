/**
 * SOC 2 connector crypto helpers.
 *
 * - External IDs: a server-generated, high-entropy token the customer bakes
 *   into their CloudFormation/Terraform role trust policy. STS AssumeRole only
 *   succeeds when our call presents the SAME ExternalId, which defeats the
 *   confused-deputy attack (another tenant cannot assume the role by guessing
 *   the ARN).
 * - At-rest protection for any secret material we must persist uses AES-256-GCM
 *   keyed from SOC2_ENCRYPTION_KEY (falls back to NEXTAUTH_SECRET so the helper
 *   works in every provisioned environment).
 *
 * Node's built-in `crypto` is available in the Node.js runtime (these helpers
 * run only in server components / server actions, never in the browser bundle).
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

const GCM_ALGO = "aes-256-gcm" as const;
const IV_BYTES = 12;
const KEY_BYTES = 32;

/** Stable 32-byte key derived from the environment secret. */
function encryptionKey(): Buffer {
  const secret =
    process.env.SOC2_ENCRYPTION_KEY ||
    process.env.NEXTAUTH_SECRET ||
    "soc2-connector-development-key";
  return createHash("sha256").update(secret, "utf8").digest().subarray(0, KEY_BYTES);
}

/** Opaque v4 UUID — used for ids generated outside of Postgres defaults. */
export function newId(): string {
  return randomUUID();
}

/**
 * Generate an AWS ExternalId: 32 random bytes rendered as URL-safe base64 and
 * prefixed so it is self-describing in audit logs. ~192 bits of entropy.
 */
export function generateExternalId(): string {
  const token = randomBytes(32).toString("base64url");
  return `nexus-soc2-${token}`;
}

/**
 * Encrypt a UTF-8 string with AES-256-GCM. The output packs
 * iv:authTag:ciphertext as a single base64url string so it round-trips through
 * a single text/JSONB column.
 */
export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(GCM_ALGO, encryptionKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return [
    iv.toString("base64url"),
    authTag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(":");
}

/**
 * Reverse {@link encryptSecret}. Throws on a malformed payload or a failed
 * auth-tag check (tampering / wrong key) rather than returning garbage.
 */
export function decryptSecret(packed: string): string {
  const parts = packed.split(":");
  if (parts.length !== 3) {
    throw new Error("decryptSecret: malformed ciphertext envelope");
  }
  const [ivB64, tagB64, dataB64] = parts;
  const iv = Buffer.from(ivB64, "base64url");
  const authTag = Buffer.from(tagB64, "base64url");
  const ciphertext = Buffer.from(dataB64, "base64url");
  const decipher = createDecipheriv(GCM_ALGO, encryptionKey(), iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}

/** Constant-time string equality (for comparing external ids / tokens). */
export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
