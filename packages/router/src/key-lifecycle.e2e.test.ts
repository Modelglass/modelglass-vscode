// SCO-915 follow-up (2027-01-01): both extensions end to end against a local
// mock of the Modelglass API. The real activate() of each extension runs, with
// the `vscode` module replaced by test-support/vscode-stub.mjs (scripted
// dialog answers, in-memory SecretStorage). Run with test-support/register.mjs.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error -- plain .mjs test helper, no types
import { startMockApi } from "../test-support/mock-api.mjs";

type Entry = { kind: string; message: string; actions?: string[] };
const S = () => (globalThis as any).__vscode as {
  log: Entry[]; answers: (string | undefined)[]; inputs: (string | undefined)[];
  commands: Map<string, () => Promise<void>>; mcpProviders: any[]; opened: string[];
};

let api: Awaited<ReturnType<typeof startMockApi>>;
let router: typeof import("./extension.js");
let mcp: any;
let vscode: any;

before(async () => {
  api = await startMockApi();
  process.env.MODELGLASS_API = api.base; // read once by shared/config.ts at import
  vscode = await import("vscode");
  router = await import("./extension.js");
  mcp = await import("../../mcp/src/extension.js");
});
after(async () => { await api.close(); });

function freshContext(stored?: string) {
  const secrets = new Map<string, string>();
  if (stored) secrets.set("modelglassApiKey", stored);
  return {
    subscriptions: [] as { dispose(): void }[],
    secrets: {
      get: async (k: string) => secrets.get(k),
      store: async (k: string, v: string) => { secrets.set(k, v); },
      delete: async (k: string) => { secrets.delete(k); },
    },
    extensionUri: { fsPath: "/ext", toString: () => "file:///ext" },
    globalState: { get: () => undefined, update: async () => undefined },
    stored: () => secrets.get("modelglassApiKey"),
  };
}

beforeEach(() => {
  const s = S();
  s.log.length = 0; s.answers.length = 0; s.inputs.length = 0; s.commands.clear(); s.mcpProviders.length = 0; s.opened.length = 0;
  Object.assign(api.state, { validKeys: new Set(), validate: "normal", provision: "ok", issued: 0, calls: [], force401: false, down: false });
});

async function routeTask(ctx: ReturnType<typeof freshContext>) {
  router.activate(ctx as any);
  await S().commands.get("modelglass.routeTask")!();
  await new Promise((r) => setTimeout(r, 20)); // let a fire-and-forget recovery prompt settle
}
const dialogs = () => S().log.filter((e) => e.kind === "warn" || e.kind === "error");

test("router: a revoked free key is cleared and replaced in one click", async () => {
  const ctx = freshContext("mg_free_revoked");
  S().answers.push("Get a new free key");
  await routeTask(ctx);
  const [w] = dialogs();
  assert.match(w.message, /no longer works/);
  assert.deepEqual(w.actions, ["Get a new free key", "Enter key manually", "Open signup page"]);
  assert.equal(ctx.stored(), "mg_free_new1");
  assert.deepEqual(api.state.calls.slice(0, 2), ["POST /v1/keys/validate", "POST /v1/keys/provision"]);
});

test("router: a revoked PAID key is kept and the user is asked for their key first", async () => {
  const ctx = freshContext("mg_pro_revoked");
  S().answers.push("Enter key manually");
  S().inputs.push("mg_pro_current");
  await routeTask(ctx);
  const [w] = dialogs();
  assert.match(w.message, /your Pro API key no longer works/);
  assert.deepEqual(w.actions, ["Enter key manually", "Open account page"]);
  assert.equal(ctx.stored(), "mg_pro_current");
  assert.ok(!api.state.calls.includes("POST /v1/keys/provision"), "never provisions a free key for a paid user");
});

test("router: a paid user who dismisses the prompt keeps their stored key", async () => {
  const ctx = freshContext("mg_starter_revoked");
  S().answers.push(undefined);
  await routeTask(ctx);
  assert.equal(ctx.stored(), "mg_starter_revoked");
  assert.ok(!api.state.calls.includes("POST /v1/keys/provision"));
});

test("router: a single 401 mid-session keeps a key that validate still accepts", async () => {
  const ctx = freshContext("mg_pro_good");
  api.state.validKeys.add("mg_pro_good");
  api.state.force401 = true; // /v1/models answers 401, validate still says valid
  S().inputs.push("route this");
  await routeTask(ctx);
  assert.equal(ctx.stored(), "mg_pro_good");
  const ds = dialogs();
  assert.equal(ds.length, 1);
  assert.equal(ds[0].kind, "error");
  assert.match(ds[0].message, /couldn't fetch model data/);
  assert.ok(S().log.some((e) => e.kind === "output" && /says the key is valid; kept/.test(e.message)));
});

test("router: a key revoked mid-session (validated earlier) gets the recovery prompt", async () => {
  const ctx = freshContext("mg_free_old");
  api.state.validKeys.add("mg_free_old");
  S().inputs.push("first");
  await routeTask(ctx); // validated + used once
  api.state.validKeys.delete("mg_free_old"); // now revoked
  S().log.length = 0;
  S().inputs.push("second");
  S().answers.push("Get a new free key");
  await S().commands.get("modelglass.routeTask")!();
  await new Promise((r) => setTimeout(r, 50));
  const [w] = dialogs();
  assert.match(w.message, /no longer works/);
  assert.equal(ctx.stored(), "mg_free_new1");
});

for (const mode of ["500", "429", "hang"] as const) {
  test(`router: validate ${mode === "hang" ? "timing out" : "returning " + mode} keeps the key`, async () => {
    const ctx = freshContext("mg_pro_good");
    api.state.validKeys.add("mg_pro_good");
    api.state.validate = mode;
    S().inputs.push("task");
    const t0 = Date.now();
    await routeTask(ctx);
    assert.equal(ctx.stored(), "mg_pro_good");
    assert.ok(!dialogs().some((d) => /no longer works/.test(d.message)));
    if (mode === "hang") assert.ok(Date.now() - t0 < 15_000);
  });
}

test("router: API down entirely keeps the key", async () => {
  const ctx = freshContext("mg_pro_good");
  api.state.down = true; // every request is reset, validate included
  S().inputs.push("task");
  await routeTask(ctx);
  assert.equal(ctx.stored(), "mg_pro_good");
  assert.ok(!dialogs().some((d) => /no longer works/.test(d.message)));
  assert.ok(dialogs().some((d) => /couldn't fetch model data/.test(d.message)));
});

test("router: 'Get a new free key' shows the API's own limit message on 429", async () => {
  const ctx = freshContext("mg_free_revoked");
  api.state.provision = "429";
  S().answers.push("Get a new free key", undefined);
  await routeTask(ctx);
  const ds = dialogs();
  assert.equal(ds.length, 2);
  assert.equal(ds[1].message, "Modelglass: You've reached the free key limit for today. Please try again tomorrow, or email hello@modelglass.com.au.");
  assert.deepEqual(ds[1].actions, ["Open signup page", "Enter key manually"]);
  assert.equal(ctx.stored(), undefined);
});

test("mcp extension: starting the server with a revoked free key offers a new one, then sends it", async () => {
  const ctx = freshContext("mg_free_revoked");
  mcp.activate(ctx);
  const provider = S().mcpProviders[0];
  const [def] = await provider.provideMcpServerDefinitions({});
  assert.equal(def.headers.Authorization, "Bearer mg_free_revoked"); // eager list: no network, no prompt
  assert.equal(api.state.calls.length, 0);
  S().answers.push("Get a new free key");
  const resolved = await provider.resolveMcpServerDefinition(def, {});
  assert.equal(resolved.headers.Authorization, "Bearer mg_free_new1");
  assert.equal(String(resolved.uri), `${api.base}/mcp`);
});

test("mcp extension: a revoked paid key is kept; dismissing the prompt doesn't start the server", async () => {
  const ctx = freshContext("mg_pro_revoked");
  mcp.activate(ctx);
  const provider = S().mcpProviders[0];
  const [def] = await provider.provideMcpServerDefinitions({});
  S().answers.push(undefined);
  assert.equal(await provider.resolveMcpServerDefinition(def, {}), undefined);
  assert.equal(ctx.stored(), "mg_pro_revoked");
  assert.ok(!api.state.calls.includes("POST /v1/keys/provision"));
});

test("mcp extension: validate down keeps the key and starts the server with it", async () => {
  const ctx = freshContext("mg_pro_good");
  api.state.validate = "500";
  mcp.activate(ctx);
  const provider = S().mcpProviders[0];
  const [def] = await provider.provideMcpServerDefinitions({});
  const resolved = await provider.resolveMcpServerDefinition(def, {});
  assert.equal(resolved.headers.Authorization, "Bearer mg_pro_good");
  assert.equal(dialogs().length, 0);
});
