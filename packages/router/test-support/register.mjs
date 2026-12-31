// Test-only: map the bare "vscode" import to test-support/vscode-stub.mjs.
import { register } from "node:module";
register("./vscode-loader.mjs", import.meta.url);
