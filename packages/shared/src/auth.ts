import * as vscode from "vscode";
import { MODELGLASS_API } from "./config.js";
import { checkStoredKey } from "./key-check.js";

/**
 * Replaces the upstream CLI's requireApiKey() (SCO-211) — that function reads
 * process.env and calls process.exit(1) on failure, which would take down the
 * whole Extension Host (every other running extension, not just this one) if
 * reused here. This module owns the key lifecycle instead: SecretStorage for
 * persistence, silent auto-provisioning via POST /v1/keys/provision on first
 * use (same pattern the Modelglass iOS app already uses), and a manual
 * entry/reset path via the modelglass.setApiKey command.
 *
 * SCO-434 — moved here from the router package's src/auth.ts unchanged
 * (only this import line changed) so both the router and the standalone
 * MCP extension share one key lifecycle instead of two divergent copies.
 */

const SECRET_KEY = "modelglassApiKey";
const SIGNUP_URL = "https://modelglass.com.au/signup";

interface ProvisionResponse {
  key: string;
  plan: string;
  rate_limit: number;
  warning?: string;
}

type ProvisionResult =
  | { ok: true; key: string }
  | { ok: false; reason: "network" | "rate_limited" | "other"; message: string };

/**
 * Shared across every command (SCO-216) — one "Modelglass" channel a user
 * finds in one place, rather than a per-command channel they'd have to know
 * to switch between. Created here since auth (this module) always runs
 * first on any command's first activation.
 */
export const output = vscode.window.createOutputChannel("Modelglass");

/**
 * SCO-260 quick-win #1 — this call had no bounded timeout: a hung Modelglass
 * API response left ensureApiKey (called from every command's first
 * activation) waiting indefinitely instead of reaching the "network" failure
 * branch's Retry/Enter-key-manually recovery path below. 15s, matching
 * pro-gate-lib.ts's DEFAULT_PRO_GATE_TIMEOUT_MS — this is the same class of
 * small metadata round-trip, not a model completion.
 */
export const DEFAULT_PROVISION_TIMEOUT_MS = 15_000;

function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === "AbortError";
}

async function callProvision(timeoutMs: number = DEFAULT_PROVISION_TIMEOUT_MS): Promise<ProvisionResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(`${MODELGLASS_API}/v1/keys/provision`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plan: "free" }),
      signal: controller.signal,
    });
  } catch (e) {
    if (isAbortError(e)) {
      return { ok: false, reason: "network", message: `timed out waiting for a response after ${timeoutMs}ms` };
    }
    return {
      ok: false,
      reason: "network",
      message: e instanceof Error ? e.message : String(e),
    };
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 429) {
    const body = await res.json().catch(() => null);
    return {
      ok: false,
      reason: "rate_limited",
      message: body?.error?.message ?? "Rate limited.",
    };
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    return { ok: false, reason: "other", message: `${res.status}: ${text}` };
  }

  const json = (await res.json()) as ProvisionResponse;
  if (json.warning) {
    // Server-side transient-storage caveat (KV not configured) — not
    // actionable by the user, so it goes to the output channel, not a popup.
    output.appendLine(`[auth] provision warning: ${json.warning}`);
  }
  return { ok: true, key: json.key };
}

/**
 * Silently provisions a free key on first use. Called from activate() —
 * because this extension activates only via contributes.commands (no
 * onStartupFinished/*), "on activation" and "on first command invocation"
 * are the same moment in practice; there's no earlier point to hook.
 *
 * Failure handling, distinct per cause (SCO-211's plan):
 *  - network error -> warning with [Retry] / [Enter key manually]
 *  - 429 rate limited -> point at manual signup, no auto-retry (won't help
 *    within the same window)
 *  - other 4xx/5xx -> generic error, same manual-entry fallback
 * No automatic retry loop in any case — one attempt per activation, the user
 * drives any further attempt via re-running a command.
 */
export async function ensureApiKey(
  context: vscode.ExtensionContext,
): Promise<string | undefined> {
  const existing = await context.secrets.get(SECRET_KEY);
  if (existing) {
    // SCO-915 follow-up: check a stored key once per session, so a revoked
    // key gets a clear message and a new one instead of failing every call
    // with a bare 401. Fails open (see checkStoredKey).
    if (checkedKey === existing) return existing;
    const status = await checkStoredKey(existing);
    if (status !== "invalid") {
      if (status === "valid") checkedKey = existing;
      return existing;
    }
    output.appendLine("[auth] the stored Modelglass API key is no longer valid (revoked or replaced).");
    return recoverFromRejectedKey(context);
  }

  const result = await callProvision();
  if (result.ok) {
    await context.secrets.store(SECRET_KEY, result.key);
    output.appendLine("[auth] provisioned a free API key automatically.");
    return result.key;
  }

  if (result.reason === "network") {
    const choice = await vscode.window.showWarningMessage(
      "Modelglass: couldn't reach the pricing API to set up your free key.",
      "Retry",
      "Enter key manually",
    );
    if (choice === "Retry") return ensureApiKey(context);
    if (choice === "Enter key manually") return promptForKey(context);
    return undefined;
  }

  if (result.reason === "rate_limited") {
    const choice = await vscode.window.showWarningMessage(
      `Modelglass: free-key setup is rate-limited right now (${result.message}). ` +
        "Get one manually instead, or try again later.",
      "Open signup page",
      "Enter key manually",
    );
    if (choice === "Open signup page") {
      vscode.env.openExternal(vscode.Uri.parse(SIGNUP_URL));
    } else if (choice === "Enter key manually") {
      return promptForKey(context);
    }
    return undefined;
  }

  // reason === "other"
  const choice = await vscode.window.showErrorMessage(
    `Modelglass: couldn't set up your free key (${result.message}).`,
    "Enter key manually",
  );
  if (choice === "Enter key manually") return promptForKey(context);
  return undefined;
}

/** The stored key that /v1/keys/validate confirmed this session, if any. */
let checkedKey: string | undefined;

/** One recovery prompt at a time: concurrent failures share it. */
let recovery: Promise<string | undefined> | undefined;

/**
 * Called when the API rejects the stored key: at the session check above, or
 * when a call fails with a 401 mid-session (`isKeyRejectedError`). Clears the
 * stored key, says why, and offers a new free key in one click. Returns the
 * new key, or undefined if the user dismisses the message.
 */
export function recoverFromRejectedKey(context: vscode.ExtensionContext): Promise<string | undefined> {
  recovery ??= (async () => {
    try {
      await context.secrets.delete(SECRET_KEY);
      checkedKey = undefined;
      const choice = await vscode.window.showWarningMessage(
        "Modelglass: your API key no longer works. It may have been revoked or replaced. " +
          "Get a new free key to keep going.",
        "Get a new free key",
        "Enter key manually",
        "Open signup page",
      );
      if (choice === "Get a new free key") {
        const key = await ensureApiKey(context);
        if (key) vscode.window.showInformationMessage("Modelglass: new free API key saved. Run the command again.");
        return key;
      }
      if (choice === "Enter key manually") return promptForKey(context);
      if (choice === "Open signup page") vscode.env.openExternal(vscode.Uri.parse(SIGNUP_URL));
      return undefined;
    } finally {
      recovery = undefined;
    }
  })();
  return recovery;
}

/** Manual entry/reset path — bound to the modelglass.setApiKey command. */
export async function promptForKey(
  context: vscode.ExtensionContext,
): Promise<string | undefined> {
  const key = await vscode.window.showInputBox({
    title: "Modelglass API Key",
    prompt: `Paste an existing key, or get a free one at ${SIGNUP_URL}`,
    password: true,
    ignoreFocusOut: true,
    validateInput: (value) => (value.trim() ? undefined : "API key can't be empty"),
  });
  if (!key) return undefined;
  await context.secrets.store(SECRET_KEY, key.trim());
  checkedKey = undefined;
  vscode.window.showInformationMessage("Modelglass: API key saved.");
  return key.trim();
}

export async function clearApiKey(context: vscode.ExtensionContext): Promise<void> {
  await context.secrets.delete(SECRET_KEY);
  checkedKey = undefined;
}

/**
 * SCO-331 — a side-effect-free read: no provisioning network call, no
 * `showWarningMessage`/`showInputBox` prompts, ever. `ensureApiKey` above is
 * unsafe to call from `provideLanguageModelChatInformation` — vscode.lm can
 * invoke that with `options.silent: true` for background model-list
 * refreshes, and popping a dialog at an arbitrary background moment (as
 * `ensureApiKey`'s failure paths do) would be a startling, unprompted UX.
 * This is exactly what's needed there instead: read the key if one's
 * already stored, return undefined otherwise, never provision or prompt.
 * `provideLanguageModelChatResponse` (a genuinely user-initiated moment —
 * the user chose to send a chat message) still uses the full `ensureApiKey`,
 * matching every other command in this extension.
 */
export async function peekApiKey(context: vscode.ExtensionContext): Promise<string | undefined> {
  return context.secrets.get(SECRET_KEY);
}
