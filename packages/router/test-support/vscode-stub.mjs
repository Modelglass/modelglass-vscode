// Test-only stand-in for the `vscode` module (SCO-915 follow-up), so each
// extension's real activate() and commands can run in plain node against a
// local mock API. Scripted answers and a call log live on globalThis.__vscode.
const S = (globalThis.__vscode ??= {
  log: [],            // [{ kind, message, actions }]
  answers: [],        // queued answers for warn/error/info dialogs (button label or undefined)
  inputs: [],         // queued answers for showInputBox
  commands: new Map(),
  mcpProviders: [],
  opened: [],
});

function dialog(kind) {
  return async (message, ...rest) => {
    const actions = rest.filter((x) => typeof x === "string");
    S.log.push({ kind, message, actions });
    return actions.length ? S.answers.shift() : undefined;
  };
}

export const window = {
  showWarningMessage: dialog("warn"),
  showErrorMessage: dialog("error"),
  showInformationMessage: dialog("info"),
  showInputBox: async (opts) => { S.log.push({ kind: "input", message: opts?.title ?? "" }); return S.inputs.shift(); },
  showQuickPick: async (items) => (await items)[0],
  withProgress: async (_opts, cb) => cb({ report() {} }, { isCancellationRequested: false }),
  createOutputChannel: () => ({ appendLine: (l) => S.log.push({ kind: "output", message: l }), show() {}, dispose() {} }),
  registerWebviewViewProvider: () => ({ dispose() {} }),
  activeTextEditor: undefined,
  showTextDocument: async () => undefined,
  showOpenDialog: async () => undefined,
};
export const env = { openExternal: async (uri) => { S.opened.push(String(uri)); return true; } };
export const Uri = {
  parse: (s) => ({ toString: () => s, fsPath: s }),
  file: (s) => ({ toString: () => `file://${s}`, fsPath: s }),
  joinPath: (base, ...p) => ({ toString: () => [String(base), ...p].join("/"), fsPath: [base.fsPath, ...p].join("/") }),
};
export const commands = {
  registerCommand: (id, fn) => { S.commands.set(id, fn); return { dispose() {} }; },
  executeCommand: async () => undefined,
};
export class McpHttpServerDefinition {
  constructor(label, uri, headers) { this.label = label; this.uri = uri; this.headers = headers; }
}
export const lm = {
  registerLanguageModelChatProvider: () => ({ dispose() {} }),
  registerMcpServerDefinitionProvider: (_id, provider) => { S.mcpProviders.push(provider); return { dispose() {} }; },
};
export class LanguageModelTextPart { constructor(value) { this.value = value; } }
export const LanguageModelChatMessageRole = { User: 1, Assistant: 2 };
export const ProgressLocation = { Notification: 15 };
export const ViewColumn = { Beside: -2 };
export const workspace = { workspaceFolders: undefined, fs: {}, asRelativePath: (p) => String(p), openTextDocument: async () => ({}) };
