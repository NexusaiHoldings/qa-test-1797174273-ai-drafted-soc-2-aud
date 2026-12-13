/**
 * Secret redaction for SOC 2 config snapshots.
 *
 * liability_assessor rates ingested configs/credentials as a CRITICAL asset, so
 * NOTHING secret may ever land in a `soc2_config_snapshots` JSONB blob. This
 * module deep-walks an arbitrary cloud-config object and replaces any value
 * whose KEY looks sensitive, or whose VALUE matches a known secret shape (AWS
 * access-key ids, long high-entropy tokens, PEM private keys, bearer tokens),
 * with a stable `[REDACTED]` marker — BEFORE snapshot.ts persists it.
 *
 * Pure + side-effect-free: returns a redacted deep copy, never mutates input.
 */

/** Marker written in place of any redacted value. */
export const REDACTED = "[REDACTED]" as const;

/** Key names (case-insensitive substring match) whose values are always secret. */
const SENSITIVE_KEY_PATTERNS: readonly string[] = [
  "password",
  "passwd",
  "secret",
  "token",
  "apikey",
  "api_key",
  "accesskey",
  "access_key",
  "secretaccesskey",
  "secret_access_key",
  "sessiontoken",
  "session_token",
  "privatekey",
  "private_key",
  "credential",
  "authorization",
  "signature",
  "clientsecret",
  "client_secret",
  "passphrase",
  "pem",
];

/** Value shapes that indicate a leaked secret regardless of the key name. */
const SENSITIVE_VALUE_PATTERNS: readonly RegExp[] = [
  /\bA(?:KIA|SIA|GPA|IDA|ROA|NPA|NVA|IPA)[0-9A-Z]{16}\b/, // AWS access key id
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, // PEM private key block
  /\bBearer\s+[A-Za-z0-9._\-]{16,}\b/, // bearer token
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, // slack token
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, // JWT
];

function keyIsSensitive(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_PATTERNS.some((p) => lower.includes(p));
}

function valueLooksSecret(value: string): boolean {
  if (SENSITIVE_VALUE_PATTERNS.some((re) => re.test(value))) return true;
  // Long, mixed-character, whitespace-free strings are almost certainly
  // credentials/keys, not human-readable config.
  if (value.length >= 40 && !/\s/.test(value) && /[A-Za-z]/.test(value) && /[0-9+/=_-]/.test(value)) {
    return true;
  }
  return false;
}

/**
 * Redact a single scalar when it looks like a secret; otherwise return it
 * unchanged.
 */
function redactScalar(value: string, keyIsSecret: boolean): string {
  if (keyIsSecret) return REDACTED;
  return valueLooksSecret(value) ? REDACTED : value;
}

/**
 * Recursively redact secrets from an arbitrary JSON-like value. `keyIsSecret`
 * carries down whether the enclosing key was itself sensitive (so a nested
 * object stored under e.g. `credentials` is fully scrubbed).
 */
function redactValue(value: unknown, keyIsSecret: boolean, depth: number): unknown {
  if (depth > 64) return REDACTED; // guard against pathological cycles/depth
  if (value === null || value === undefined) return value;

  if (typeof value === "string") {
    return redactScalar(value, keyIsSecret);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return keyIsSecret ? REDACTED : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, keyIsSecret, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const childSecret = keyIsSecret || keyIsSensitive(k);
      out[k] = redactValue(v, childSecret, depth + 1);
    }
    return out;
  }
  // functions / symbols / bigint — not JSON-serializable; drop defensively.
  return REDACTED;
}

/**
 * Public entry point. Returns a deep, redacted copy of `config` safe to persist
 * as `soc2_config_snapshots.redacted_config`.
 */
export function redactSecrets<T>(config: T): T {
  return redactValue(config, false, 0) as T;
}

/**
 * Convenience for redacting a free-text string (e.g. an error message that may
 * echo a credential back from an AWS SDK exception).
 */
export function redactText(text: string): string {
  let out = text;
  for (const re of SENSITIVE_VALUE_PATTERNS) {
    out = out.replace(new RegExp(re, "g"), REDACTED);
  }
  return out;
}
