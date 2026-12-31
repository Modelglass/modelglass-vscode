/**
 * The Modelglass API key lifecycle, with no `vscode` import (SCO-915
 * follow-up, 2027-01-01). auth.ts wires it to the real VS Code UI and
 * SecretStorage; tests drive it with a fake UI against a local mock API.
 *
 * What it does:
 *  - ensureApiKey: use the stored key, checked once per session with
 *    POST /v1/keys/validate; with no key, provision a free one silently.
 *  - A key is only treated as rejected after validate says `valid: false`.
 *    A 401 from some other call, a timeout, a 429 or a 5xx keeps the key.
 *  - A rejected FREE key is cleared, with one click to get a new free key.
 *  - A rejected PAID key (starter / pro / internal, from its `mg_<tier>_`
 *    prefix) is kept, and the user is asked to paste their current key
 *    first. They're never moved onto a free key without choosing it.
 *  - The bootstrap endpoint's own 429 message (e.g. the per-IP free-key
 *    limit) is shown as the API wrote it.
 */
import { checkStoredKey, isKeyRejectedError } from "./key-check.js";

export const SIGNUP_URL = "https://modelglass.com.au/signup";
export const ACCOUNT_URL = "https://modelglass.com.au/account";
export const DEFAULT_PROVISION_TIMEOUT_MS = 15_000;

export interface KeyUi {
  /** A warning with buttons; resolves to the button label clicked, or undefined. */
  warn(message: string, ...actions: string[]): Promise<string | undefined>;
  error(message: string, ...actions: string[]): Promise<string | undefined>;
  info(message: string): void;
  /** Password-style input box; resolves to the text entered, or undefined. */
  input(title: string, prompt: string): Promise<string | undefined>;
  openExternal(url: string): void;
  log(line: string): void;
}

export interface KeySecrets {
  get(): Promise<string | undefined>;
  store(value: string): Promise<void>;
  delete(): Promise<void>;
}

export interface KeyEnv {
  ui: KeyUi;
  secrets: KeySecrets;
  fetchImpl: typeof fetch;
  apiBase: string;
  provisionTimeoutMs?: number;
  validateTimeoutMs?: number;
}

type ProvisionResult =
  | { ok: true; key: string }
  | { ok: false; reason: "network" | "rate_limited" | "other"; message: string };

const PAID_TIERS = new Set(["starter", "pro", "internal"]);

/** The tier a raw key names in its `mg_<tier>_` prefix, if any. */
export function keyTier(key: string): string | undefined {
  return /^mg_([a-z]+)_/.exec(key.trim())?.[1];
}

export function isPaidKey(key: string): boolean {
  const tier = keyTier(key);
  return tier !== undefined && PAID_TIERS.has(tier);
}

function tierLabel(key: string): string {
  const tier = keyTier(key);
  return tier === "pro" ? "Pro" : tier === "starter" ? "Starter" : tier === "internal" ? "internal" : "";
}

export interface KeyLifecycle {
  ensureApiKey(): Promise<string | undefined>;
  promptForKey(): Promise<string | undefined>;
  clearApiKey(): Promise<void>;
  peekApiKey(): Promise<string | undefined>;
  /** Prompt for a key the API has confirmed is rejected. One prompt at a time. */
  recoverFromRejectedKey(rejectedKey: string): Promise<string | undefined>;
  /**
   * For a command's catch block. True when `e` was a Modelglass API 401 AND
   * validate confirms the stored key is rejected; the recovery prompt has
   * then been started, so the caller should stop. False otherwise: the key
   * is kept and the caller shows its normal error.
   */
  handleRejectedKeyError(e: unknown): Promise<boolean>;
}

export function createKeyLifecycle(env: KeyEnv): KeyLifecycle {
  const { ui, secrets } = env;
  let checkedKey: string | undefined;
  let recovery: Promise<string | undefined> | undefined;

  async function callProvision(): Promise<ProvisionResult> {
    const timeoutMs = env.provisionTimeoutMs ?? DEFAULT_PROVISION_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await env.fetchImpl(`${env.apiBase}/v1/keys/provision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ plan: "free" }),
        signal: controller.signal,
      });
    } catch (e) {
      const aborted = e instanceof Error && e.name === "AbortError";
      return {
        ok: false,
        reason: "network",
        message: aborted ? `timed out waiting for a response after ${timeoutMs}ms` : e instanceof Error ? e.message : String(e),
      };
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 429) {
      const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      return { ok: false, reason: "rate_limited", message: body?.error?.message?.trim() ?? "" };
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      return { ok: false, reason: "other", message: `${res.status}: ${text}` };
    }
    const json = (await res.json()) as { key: string; warning?: string };
    if (json.warning) ui.log(`[auth] provision warning: ${json.warning}`);
    return { ok: true, key: json.key };
  }

  async function promptForKey(): Promise<string | undefined> {
    const key = await ui.input("Modelglass API Key", `Paste an existing key, or get a free one at ${SIGNUP_URL}`);
    if (!key?.trim()) return undefined;
    await secrets.store(key.trim());
    checkedKey = undefined;
    ui.info("Modelglass: API key saved.");
    return key.trim();
  }

  async function provisionFreeKey(): Promise<string | undefined> {
    const result = await callProvision();
    if (result.ok) {
      await secrets.store(result.key);
      checkedKey = result.key;
      ui.log("[auth] provisioned a free API key automatically.");
      return result.key;
    }
    if (result.reason === "network") {
      const choice = await ui.warn(
        "Modelglass: couldn't reach the pricing API to set up your free key.",
        "Retry",
        "Enter key manually",
      );
      if (choice === "Retry") return provisionFreeKey();
      if (choice === "Enter key manually") return promptForKey();
      return undefined;
    }
    if (result.reason === "rate_limited") {
      // Show the API's own wording (e.g. #1263's per-IP limit message) as-is.
      const message = result.message
        ? `Modelglass: ${result.message}`
        : "Modelglass: free-key setup is rate-limited right now. Get one manually instead, or try again later.";
      const choice = await ui.warn(message, "Open signup page", "Enter key manually");
      if (choice === "Open signup page") ui.openExternal(SIGNUP_URL);
      else if (choice === "Enter key manually") return promptForKey();
      return undefined;
    }
    const choice = await ui.error(`Modelglass: couldn't set up your free key (${result.message}).`, "Enter key manually");
    if (choice === "Enter key manually") return promptForKey();
    return undefined;
  }

  function recoverFromRejectedKey(rejectedKey: string): Promise<string | undefined> {
    recovery ??= (async () => {
      try {
        checkedKey = undefined;
        if (isPaidKey(rejectedKey)) {
          // Keep the stored key: deleting it would make the next command
          // provision a free key silently. Ask for their current key first.
          ui.log(`[auth] the stored ${tierLabel(rejectedKey)} key was rejected by /v1/keys/validate; kept, asking for the current one.`);
          const choice = await ui.warn(
            `Modelglass: your ${tierLabel(rejectedKey)} API key no longer works. It may have been rolled, replaced or revoked. ` +
              "Paste your current key: it's on your Modelglass account page.",
            "Enter key manually",
            "Open account page",
          );
          if (choice === "Enter key manually") return promptForKey();
          if (choice === "Open account page") ui.openExternal(ACCOUNT_URL);
          return undefined;
        }
        await secrets.delete();
        ui.log("[auth] the stored free key was rejected by /v1/keys/validate (revoked or replaced); cleared.");
        const choice = await ui.warn(
          "Modelglass: your API key no longer works. It may have been revoked or replaced. Get a new free key to keep going.",
          "Get a new free key",
          "Enter key manually",
          "Open signup page",
        );
        if (choice === "Get a new free key") {
          const key = await provisionFreeKey();
          if (key) ui.info("Modelglass: new free API key saved. Run the command again.");
          return key;
        }
        if (choice === "Enter key manually") return promptForKey();
        if (choice === "Open signup page") ui.openExternal(SIGNUP_URL);
        return undefined;
      } finally {
        recovery = undefined;
      }
    })();
    return recovery;
  }

  async function ensureApiKey(): Promise<string | undefined> {
    const existing = await secrets.get();
    if (!existing) return provisionFreeKey();
    if (checkedKey === existing) return existing;
    const status = await checkStoredKey(existing, env.fetchImpl, env.apiBase, env.validateTimeoutMs);
    if (status === "valid") checkedKey = existing;
    if (status !== "invalid") return existing; // valid, or couldn't tell: keep it
    return recoverFromRejectedKey(existing);
  }

  async function handleRejectedKeyError(e: unknown): Promise<boolean> {
    if (!isKeyRejectedError(e)) return false;
    const stored = await secrets.get();
    if (!stored) return false;
    const status = await checkStoredKey(stored, env.fetchImpl, env.apiBase, env.validateTimeoutMs);
    if (status !== "invalid") {
      ui.log(`[auth] a call returned 401, but /v1/keys/validate says the key is ${status === "valid" ? "valid" : "unverifiable right now"}; kept.`);
      return false;
    }
    void recoverFromRejectedKey(stored);
    return true;
  }

  return {
    ensureApiKey,
    promptForKey,
    clearApiKey: async () => { await secrets.delete(); checkedKey = undefined; },
    peekApiKey: () => secrets.get(),
    recoverFromRejectedKey,
    handleRejectedKeyError,
  };
}
