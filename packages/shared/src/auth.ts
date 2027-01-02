import * as vscode from "vscode";
import { MODELGLASS_API } from "./config.js";
import { createKeyLifecycle, DEFAULT_PROVISION_TIMEOUT_MS, type KeyLifecycle } from "./key-lifecycle.js";

/**
 * Replaces the upstream CLI's requireApiKey() (SCO-211) — that function reads
 * process.env and calls process.exit(1) on failure, which would take down the
 * whole Extension Host if reused here. This module owns the key lifecycle
 * instead: SecretStorage for persistence, silent auto-provisioning via
 * POST /v1/keys/provision on first use (same pattern as the Modelglass iOS
 * app), and a manual entry/reset path via the modelglass.setApiKey command.
 *
 * SCO-434 moved it here so the router and the standalone MCP extension share
 * one key lifecycle. SCO-915 follow-up (2027-01-01): the logic itself now
 * lives in key-lifecycle.ts, which has no `vscode` import, so it can be
 * tested against a mock API; this file only wires it to VS Code.
 */

const SECRET_KEY = "modelglassApiKey";

export { DEFAULT_PROVISION_TIMEOUT_MS };

/**
 * Shared across every command (SCO-216) — one "Modelglass" channel a user
 * finds in one place.
 */
export const output = vscode.window.createOutputChannel("Modelglass");

const lifecycles = new WeakMap<vscode.ExtensionContext, KeyLifecycle>();

function lifecycle(context: vscode.ExtensionContext): KeyLifecycle {
  let lc = lifecycles.get(context);
  if (!lc) {
    lc = createKeyLifecycle({
      apiBase: MODELGLASS_API,
      fetchImpl: (...args) => fetch(...args),
      secrets: {
        get: () => Promise.resolve(context.secrets.get(SECRET_KEY)),
        store: (v) => Promise.resolve(context.secrets.store(SECRET_KEY, v)),
        delete: () => Promise.resolve(context.secrets.delete(SECRET_KEY)),
      },
      ui: {
        warn: (m, ...a) => Promise.resolve(vscode.window.showWarningMessage(m, ...a)),
        error: (m, ...a) => Promise.resolve(vscode.window.showErrorMessage(m, ...a)),
        info: (m) => void vscode.window.showInformationMessage(m),
        input: (title, prompt) =>
          Promise.resolve(
            vscode.window.showInputBox({
              title,
              prompt,
              password: true,
              ignoreFocusOut: true,
              validateInput: (value) => (value.trim() ? undefined : "API key can't be empty"),
            }),
          ),
        openExternal: (url) => void vscode.env.openExternal(vscode.Uri.parse(url)),
        log: (line) => output.appendLine(line),
      },
    });
    lifecycles.set(context, lc);
  }
  return lc;
}

/**
 * The key every user-initiated command starts with. Checks a stored key once
 * per session; provisions a free key silently when there's none. Failure
 * handling, distinct per cause (SCO-211): network -> Retry / Enter key
 * manually; 429 -> the API's own message + signup page; other -> manual entry.
 */
export function ensureApiKey(context: vscode.ExtensionContext): Promise<string | undefined> {
  return lifecycle(context).ensureApiKey();
}

/** Manual entry/reset path — bound to the modelglass.setApiKey command. */
export function promptForKey(context: vscode.ExtensionContext): Promise<string | undefined> {
  return lifecycle(context).promptForKey();
}

export function clearApiKey(context: vscode.ExtensionContext): Promise<void> {
  return lifecycle(context).clearApiKey();
}

/**
 * SCO-331 — a side-effect-free read: no network call and no prompts, ever.
 * For provideLanguageModelChatInformation and provideMcpServerDefinitions,
 * which VS Code can call in the background.
 */
export function peekApiKey(context: vscode.ExtensionContext): Promise<string | undefined> {
  return lifecycle(context).peekApiKey();
}

/**
 * For a command's catch block: true when the error was a Modelglass API 401
 * and /v1/keys/validate confirms the stored key is rejected (the recovery
 * prompt has started; stop). False keeps the key; show the normal error.
 */
export function handleRejectedKeyError(context: vscode.ExtensionContext, e: unknown): Promise<boolean> {
  return lifecycle(context).handleRejectedKeyError(e);
}
