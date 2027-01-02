/**
 * SCO-915 follow-up (2027-01-01) — vscode-free helpers for a stored Modelglass
 * key that the API no longer accepts (revoked, replaced, or deleted).
 *
 * Before this, a revoked key stayed in SecretStorage and every command failed
 * with "Modelglass API 401: …" until the user found "Set API Key → Clear the
 * stored key" on their own. auth.ts uses these two helpers to notice that and
 * offer a new key instead.
 *
 * Kept out of auth.ts because auth.ts imports `vscode` at module scope, so it
 * can't be loaded by the plain-node test runner (same split as config.ts).
 */
import { MODELGLASS_API } from "./config.js";

/**
 * Every Modelglass API call in the router throws `Modelglass API <status>…`
 * on a non-2xx response (lib.ts, routing-engine.ts, media-routing-lib.ts,
 * switch-check-lib.ts). The API answers 401 for a missing, unknown or revoked
 * Bearer key, so a 401 from one of those calls means the stored key is bad.
 */
const KEY_REJECTED_PATTERN = /\bModelglass API 401\b/;

export function isKeyRejectedError(e: unknown): boolean {
  const message = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  return KEY_REJECTED_PATTERN.test(message);
}

export type StoredKeyStatus = "valid" | "invalid" | "unknown";

export const DEFAULT_KEY_CHECK_TIMEOUT_MS = 10_000;

/**
 * Asks the public `POST /v1/keys/validate` endpoint (always 200; `valid:false`
 * for a revoked or unknown key) whether a stored key still works.
 *
 * Fails open: a network error, timeout, non-2xx or unreadable body returns
 * "unknown", and the caller keeps using the key. Only a definite
 * `valid: false` returns "invalid", so a flaky connection never throws away a
 * working key.
 */
export async function checkStoredKey(
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
  apiBaseUrl: string = MODELGLASS_API,
  timeoutMs: number = DEFAULT_KEY_CHECK_TIMEOUT_MS,
): Promise<StoredKeyStatus> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${apiBaseUrl}/v1/keys/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: apiKey }),
      signal: controller.signal,
    });
    if (!res.ok) return "unknown";
    const json = (await res.json().catch(() => null)) as { ok?: boolean; data?: { valid?: unknown } } | null;
    if (json?.ok !== true) return "unknown";
    if (json.data?.valid === true) return "valid";
    if (json.data?.valid === false) return "invalid";
    return "unknown";
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}
