import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { syncBackendManifestVaultKeys } from "./backendManifestKeySync.js";
import { extractSelfSetEnvNames, extractVaultEnvReferences } from "./miniAppBackendLint.js";
import { isLocallyRebuiltAppPath } from "../services/syncV3/platformGeneratedAppPaths.js";

const HELPER = `import os, json\ndef set_scope(emails):\n    os.environ["SB_SRC_EMAILS"] = json.dumps(emails)\n`;
const HANDLER = `import os\nkey = os.environ.get("ISR_POOL_KEY")\nems = os.environ.get("SB_SRC_EMAILS") or "[]"\n`;

let app: string;
beforeEach(async () => {
  app = await fs.mkdtemp(path.join(os.tmpdir(), "selfset-"));
  await fs.mkdir(path.join(app, "backend/lib"), { recursive: true });
  await fs.writeFile(path.join(app, "backend/lib/sb.py"), HELPER);
  await fs.writeFile(path.join(app, "backend/mine.py"), HANDLER);
  await fs.writeFile(
    path.join(app, "backend/manifest.json"),
    JSON.stringify({ version: 1, actions: { mine: { handler: "mine.py", runtime: "python", keys: [] } } }),
  );
});
afterEach(async () => {
  await fs.rm(app, { recursive: true, force: true });
});

describe("env names the backend sets itself", () => {
  it("are found from assignments, not reads or comparisons", () => {
    const names = extractSelfSetEnvNames([HELPER, `if os.environ["X_FLAG"] == "1": pass\nprocess.env.JS_VAR = "a"`]);
    expect([...names].sort()).toEqual(["JS_VAR", "SB_SRC_EMAILS"]);
  });

  it("are not treated as vault keys", () => {
    const refs = extractVaultEnvReferences(HANDLER, new Set(["SB_SRC_EMAILS"]));
    expect([...refs]).toEqual(["ISR_POOL_KEY"]);
  });

  it("manifest key sync adds the real key only (helper sets SB_SRC_EMAILS in another file)", async () => {
    const res = await syncBackendManifestVaultKeys(app, "backend/mine.py", HANDLER);
    expect(res.addedKeys).toEqual(["ISR_POOL_KEY"]);
    const m = JSON.parse(await fs.readFile(path.join(app, "backend/manifest.json"), "utf8"));
    expect(m.actions.mine.keys).toEqual(["ISR_POOL_KEY"]);
  });
});

describe("python bytecode", () => {
  it("is a locally rebuilt path, never a proposable edit", () => {
    expect(isLocallyRebuiltAppPath("backend/lib/__pycache__/sf.cpython-315.pyc")).toBe(true);
    expect(isLocallyRebuiltAppPath("backend/x.pyc")).toBe(true);
    expect(isLocallyRebuiltAppPath("backend/lib/sf.py")).toBe(false);
  });
});
