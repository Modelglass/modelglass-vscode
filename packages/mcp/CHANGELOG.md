# Changelog

## 0.1.2 — 2027-01-02

**A revoked API key now says so and offers a new one (SCO-915 follow-up).**
If your stored Modelglass key stops working (revoked or replaced), the
extension used to fail every command with "Modelglass API 401" until you
found "Set API Key -> Clear the stored key". It now checks the stored key
once per session with POST /v1/keys/validate. A key is only treated as
rejected when that check says so: a 401 from another call, a timeout, a 429
or a 5xx keeps the key.
- A rejected **free** key is cleared, with **Get a new free key**,
  **Enter key manually** and **Open signup page**.
- A rejected **Starter or Pro** key is kept, and you're asked for your
  current key first (**Enter key manually**, **Open account page**). The
  extension never swaps a paid key for a free one on its own.
- If the free-key limit has been reached, the API's own message is shown.

## 0.1.1 — 2026-08-14

Docs only, no functional change. The README screenshot didn't render on
the Marketplace listing — `vsce` rewrites relative README image links to
GitHub raw URLs, but doesn't account for `repository.directory` in this
monorepo, so it dropped the `packages/mcp/` path segment and pointed at a
404. Fixed by using an explicit absolute `raw.githubusercontent.com` URL
instead of a relative path.

## 0.1.0 — 2026-08-14

Initial release (SCO-434). Registers the live Modelglass HTTP MCP transport
(`POST /mcp`) via `vscode.lm.registerMcpServerDefinitionProvider`, so all
seven Modelglass tools appear automatically in Copilot Chat's agent mode.
Shares SecretStorage-backed auth with Cost-Aware Router (same account, same
free-key auto-provisioning on first use). No Free-tier gating.
