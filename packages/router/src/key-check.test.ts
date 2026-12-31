// SCO-915 follow-up: a revoked Modelglass key is noticed instead of failing
// every call with a bare 401. Tests the vscode-free half (shared/key-check.ts);
// the prompt itself lives in shared/auth.ts, which needs the Extension Host.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkStoredKey, isKeyRejectedError } from "@modelglass/vscode-shared/key-check.js";

function fakeFetch(status: number, body: unknown, seen?: { url?: string; init?: RequestInit }): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    if (seen) { seen.url = String(url); seen.init = init; }
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as typeof fetch;
}

test("isKeyRejectedError: matches the 401 every Modelglass fetch helper throws", () => {
  assert.equal(isKeyRejectedError(new Error('Modelglass API 401: {"ok":false,"error":{"code":"NOT_FOUND"}}')), true);
  assert.equal(isKeyRejectedError(new Error("Modelglass API 401 on /v1/keys")), true); // switch-check-lib's shape
  assert.equal(isKeyRejectedError("Modelglass API 401: x"), true);
});

test("isKeyRejectedError: ignores other statuses and other providers' 401s", () => {
  assert.equal(isKeyRejectedError(new Error("Modelglass API 429: rate limited")), false);
  assert.equal(isKeyRejectedError(new Error("Modelglass API 4010: odd")), false);
  assert.equal(isKeyRejectedError(new Error("Modelglass API 500: boom")), false);
  assert.equal(isKeyRejectedError(new Error("Runway 401: bad key")), false);
  assert.equal(isKeyRejectedError(undefined), false);
});

test("checkStoredKey: valid:false (revoked or unknown) is invalid", async () => {
  const seen: { url?: string; init?: RequestInit } = {};
  const r = await checkStoredKey("mg_free_devkey", fakeFetch(200, { ok: true, data: { valid: false } }, seen), "https://api.test");
  assert.equal(r, "invalid");
  assert.equal(seen.url, "https://api.test/v1/keys/validate");
  assert.equal(seen.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(seen.init?.body)), { key: "mg_free_devkey" });
});

test("checkStoredKey: valid:true is valid", async () => {
  assert.equal(await checkStoredKey("k", fakeFetch(200, { ok: true, data: { valid: true, tier: "free" } }), "https://api.test"), "valid");
});

test("checkStoredKey: fails open (unknown) on errors, so a working key is never thrown away", async () => {
  assert.equal(await checkStoredKey("k", fakeFetch(500, "oops"), "https://api.test"), "unknown");
  assert.equal(await checkStoredKey("k", fakeFetch(429, { ok: false }), "https://api.test"), "unknown");
  assert.equal(await checkStoredKey("k", fakeFetch(200, "not json"), "https://api.test"), "unknown");
  assert.equal(await checkStoredKey("k", fakeFetch(200, { ok: true, data: {} }), "https://api.test"), "unknown");
  const throwing = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
  assert.equal(await checkStoredKey("k", throwing, "https://api.test"), "unknown");
});

test("checkStoredKey: a hung request times out as unknown", async () => {
  const hanging = ((_u: unknown, init?: RequestInit) =>
    new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))))) as typeof fetch;
  assert.equal(await checkStoredKey("k", hanging, "https://api.test", 20), "unknown");
});
