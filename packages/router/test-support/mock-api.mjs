// A local stand-in for the Modelglass API (tests only). Behaviour is set per
// test through the returned `state`; every request is logged in `state.calls`.
import http from "node:http";

export async function startMockApi() {
  const state = {
    validKeys: new Set(),       // keys /v1/keys/validate and Bearer auth accept
    validate: "normal",         // "normal" | "429" | "500" | "hang"
    provision: "ok",            // "ok" | "429"
    provisionMessage: "You've reached the free key limit for today. Please try again tomorrow, or email hello@modelglass.com.au.",
    issued: 0,
    calls: [],
  };
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const path = req.url.split("?")[0];
    state.calls.push(`${req.method} ${path}`);
    if (state.down) return req.socket.destroy(); // connection reset, like an unreachable API
    const send = (status, obj) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (path === "/v1/keys/validate") {
      if (state.validate === "hang") return; // never answers
      if (state.validate === "429") return send(429, { ok: false, error: { code: "RATE_LIMITED", message: "slow down" } });
      if (state.validate === "500") return send(500, { ok: false });
      const key = JSON.parse(body || "{}").key;
      return send(200, state.validKeys.has(key) ? { ok: true, data: { valid: true, tier: key.split("_")[1] } } : { ok: true, data: { valid: false } });
    }
    if (path === "/v1/keys/provision") {
      if (state.provision === "429") return send(429, { ok: false, error: { code: "RATE_LIMITED", message: state.provisionMessage } });
      const key = `mg_free_new${++state.issued}`;
      state.validKeys.add(key);
      return send(200, { key, plan: "free", rate_limit: 100 });
    }
    // Every other /v1 route: Bearer auth like the real API (401 NOT_FOUND for an unknown/revoked key).
    const token = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (!token || !state.validKeys.has(token) || state.force401) return send(401, { ok: false, error: { code: "NOT_FOUND", message: "Invalid or unknown API key" } });
    return send(200, { ok: true, data: [] });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { state, base, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}
