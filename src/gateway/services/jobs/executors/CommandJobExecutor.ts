import { runSetupCommand } from "../../../../core/utils/runSetupCommand.js";
import { substituteAppIdPlaceholder } from "../appIdPlaceholder.js";
import { spawn } from "child_process";
import { existsSync } from "fs";
import path from "path";
import type { JobType } from "../types.js";
import { runtimeParamsForJobEnv } from "../../../utils/normalizeRuntimeParams.js";
import type {
  ExecutorLaunchParams,
  ExecutorLaunchResult,
  IJobExecutor,
} from "./IJobExecutor.js";
import { getShellCommand, wrapCommandWithVenv } from "../../../../core/utils/platform.js";
import { withHomebrewPath } from "../../../../core/utils/macToolPath.js";
import {
  jobWriteDatabaseEnv,
  requireJobWriteTargets,
} from "../../jobAppDatabase.js";
import { STANDALONE_APP_ID } from "../appIds.js";
import { jobSdkEnv } from "../jobSdkEnv.js";
import { leaseJobDbProxyEnv } from "../jobDbProxyEnv.js";
import { leaseNotifyGrant } from "../../notifications/notifyGrants.js";
import { ensureJobRuntime, defaultRuntimesRoot } from "../runtime/jobRuntime.js";
import { platformCdpEnvForRun } from "../../../utils/platformCdpBridge.js";

export class CommandJobExecutor implements IJobExecutor {
  private supportedTypes: Set<JobType>;

  constructor(types: JobType[]) {
    this.supportedTypes = new Set(types);
  }

  canExecute(type: JobType): boolean {
    return this.supportedTypes.has(type);
  }

  async launch(params: ExecutorLaunchParams): Promise<ExecutorLaunchResult> {
    if (params.job.type === "agent" || params.job.type === "subagent") {
      throw new Error("CommandJobExecutor cannot execute agent jobs");
    }

    const rawCommand =
      params.job.command || params.defaultCommandByType[params.job.type];
    const command = rawCommand
      ? substituteAppIdPlaceholder(rawCommand, params.job.appIds)
      : rawCommand;
    if (!command) {
      throw new Error(`Missing command for job type: ${params.job.type}`);
    }

    // ── Make the job's declared runtime real (every job type) ─────────────────
    // requirements.txt / runtime.json -> venv + pip, shared node packages, tool
    // preflight. Throws MissingDependencyError instead of failing opaquely later.
    if (params.job.type === "node") {
      await this.ensureNodeModules(params);
    }
    const runtime = await ensureJobRuntime({
      jobDir: params.jobDir,
      jobType: params.job.type,
      baseEnv: this.getNvmEnv(),
      appendLog: params.appendLog,
      signal: params.signal,
      pythonCommand: () => this.getPythonCommand(params.signal),
      forcePythonVenv: params.job.type === "python",
      runtimesRoot: defaultRuntimesRoot(),
    });
    // ─────────────────────────────────────────────────────────────────────────

    params.signal?.throwIfAborted();

    // Wrap command with venv activation for Python jobs
    let finalCommand =
      params.job.type === "python"
        ? this.wrapWithVenv(command, params.jobDir)
        : command;

    // ── Resolve custom API keys ───────────────────────────────────────────────
    // SECURITY: Jobs receive secrets as child-process env vars only.
    // Secrets are never substituted into the command string.
    let sanitizationValues: string[] = [];
    const keyEnvVars: Record<string, string> = {};
    try {
      const result = await this.resolveCustomKeys(finalCommand, params);
      finalCommand = result.command;
      sanitizationValues = result.sanitizationValues;
      // Inject resolved keys as env vars to child process
      Object.assign(keyEnvVars, result.keyEnvVars);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to resolve API keys: ${message}`);
    }
    // ─────────────────────────────────────────────────────────────────────────

    const platformCdpEnv = await platformCdpEnvForRun(params.job, params.appendLog);

    const jobDbPath = path.join(params.jobDir, "data", "data.db");
    const [shellPath, shellArgs] = getShellCommand(finalCommand);

    const linkedAppId = (params.job.appIds ?? []).find(
      (id) => id !== STANDALONE_APP_ID,
    );
    // Started from Preview: write the test copy Preview shows, not the team's data.
    const { applyJobDataTarget } = await import("../../previewData/jobPreviewTargets.js");
    const dataTarget = await applyJobDataTarget(
      await requireJobWriteTargets(params.job),
      linkedAppId,
      params.runtimeParams,
    );
    const writeTargets = dataTarget.targets;
    if (dataTarget.note) await params.appendLog(dataTarget.note);

    const nvmEnv = this.getNvmEnv();

    // Replica-managed databases: hand the job proxy credentials so papr_db
    // writes through the gateway instead of opening a raw write handle, which
    // would truncate the WAL and wedge the sync engine.
    const dbLease = leaseJobDbProxyEnv(writeTargets, linkedAppId);
    // papr_notify sends as this job's app (never an app the script names).
    const notifyGrant = leaseNotifyGrant(linkedAppId);
    const dbProxy = {
      env: { ...dbLease.env, ...notifyGrant.env },
      release: () => { dbLease.release(); notifyGrant.release(); },
    };

    const env: NodeJS.ProcessEnv = {
      ...nvmEnv,
      ...runtime.env,
      JOB_DIR: params.jobDir,
      JOB_DB: jobDbPath,
      // The job's own app, so scripts never hard-code it (copies get their own id).
      ...(linkedAppId ? { PAPR_APP_ID: linkedAppId } : {}),
      // papr_files / papr_mcp reach the gateway here; honors a non-default port.
      PAPR_GATEWAY_URL:
        process.env.PAPR_GATEWAY_URL ?? `http://127.0.0.1:${process.env.GATEWAY_PORT ?? 18789}`,
      // `from papr_files import add` without vendoring the helper per job.
      ...jobSdkEnv(nvmEnv.PYTHONPATH ?? process.env.PYTHONPATH),
      ...(writeTargets.length > 0
        ? jobWriteDatabaseEnv(writeTargets, linkedAppId)
        : {}),
      ...dbProxy.env,
      ...platformCdpEnv,
      ...(runtimeParamsForJobEnv(params.runtimeParams)),
      ...keyEnvVars,
    };
    
    // ── Plan A: block sqlite3 writes to registry DB paths ─────────────────────
    const { detectReplicaRegistrySqliteBlock } = await import(
      "../../../../core/utils/replicaBashSqliteGuard.js"
    );
    const { detectReplicaJobScriptSqliteBlock } = await import(
      "../../../../core/utils/replicaJobScriptGuard.js"
    );
    const guardCtx = {
      env,
      jobDb: jobDbPath,
      appDb: writeTargets[0]?.dbPath,
    };
    const replicaBlock =
      detectReplicaRegistrySqliteBlock(finalCommand, guardCtx) ??
      detectReplicaJobScriptSqliteBlock(finalCommand, params.jobDir, guardCtx);
    if (replicaBlock) {
      throw new Error(replicaBlock.message);
    }
    // ─────────────────────────────────────────────────────────────────────────

    // Resource governor: a memory-heavy job (model load, local LLM, docker) waits for room instead of starting on a
    // machine that is already short of memory. Light and medium jobs start immediately and are only measured.
    const { admitBashCommand } = await import("../../../../core/system/bashGovernor.js");
    const admission = await admitBashCommand(finalCommand, `job:${params.job.id}`, { waitMs: 10 * 60_000 });
    if (!admission.ok) {
      dbProxy.release();
      throw new Error(admission.message);
    }

    // spawn() throws SYNCHRONOUSLY for EBADF/EMFILE on macOS (posix_spawn
    // file-action setup fails before a child exists). Release the DB proxy
    // lease ourselves — the "error" listener below is never attached.
    let proc: ReturnType<typeof spawn>;
    try {
      params.signal?.throwIfAborted();
      proc = spawn(shellPath, shellArgs, {
        cwd: params.jobDir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (spawnError) {
      dbProxy.release();
      admission.handle.done();
      throw spawnError;
    }
    admission.handle.onSpawn(proc.pid);
    proc.once("close", () => { admission.handle.done(); });
    proc.once("error", () => { admission.handle.done(); });

    // Revoke the proxy session with the process rather than on a timer, so a
    // finished job cannot keep writing. "close" (not "exit") waits for stdio,
    // and both listeners are needed because a spawn failure emits only "error".
    proc.once("close", dbProxy.release);
    proc.once("error", dbProxy.release);

    return {
      mode: "process",
      command: finalCommand,
      process: proc,
      sanitizationValues,
    };
  }

  /**
   * Resolve custom API keys referenced in the command template.
   * Keys are returned as env vars for child process injection.
   * For keys with permission "ask", requests user approval before injection.
   *
   * SECURITY: Keys are injected as env vars to the child process.
   * They are NEVER substituted into the command string.
   *
   * @returns Object with sanitized command and key env vars
   * @throws Error if permission denied for an "ask" key
   */
  private async resolveCustomKeys(
    command: string,
    params: ExecutorLaunchParams,
  ): Promise<{ command: string; keyEnvVars: Record<string, string>; sanitizationValues: string[] }> {
    const customKeys: Record<string, string> = {};
    const job = params.job;
    const requiredKeys = new Set(job.requiredKeys ?? []);

    // 1. Add keys from environment only when explicitly required or referenced
    const commonKeyVars = [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "PAPR_API_KEY",
      "GOOGLE_API_KEY",
      "GITHUB_TOKEN",
      "GITLAB_TOKEN",
    ];
    for (const varName of commonKeyVars) {
      if (!requiredKeys.has(varName) && !command.includes(`\${${varName}}`)) continue;
      const value = process.env[varName];
      if (value) customKeys[varName] = value;
    }

    // 2. Add keys from CustomKeysStorage (Settings)
    const askKeys: string[] = [];
    try {
      const { getCustomKeysService } =
        await import("../../../services/CustomKeysService.js");
      const service = getCustomKeysService();
      const storedKeys = await service.listKeys();

      for (const keyMeta of storedKeys) {
        if (!requiredKeys.has(keyMeta.name) && !command.includes(`\${${keyMeta.name}}`)) continue;

        const value = await service.getKeyByName(keyMeta.name);
        if (!value) continue;

        const permission =
          (keyMeta as { permission?: string }).permission ?? "always";
        if (permission === "always") {
          customKeys[keyMeta.name] = value;
        } else if (permission === "ask") {
          askKeys.push(keyMeta.name);
        }
      }
    } catch (error) {
      console.warn("[CommandJobExecutor] Failed to load custom keys:", error);
    }

    // 3. Request permission for "ask" keys
    if (askKeys.length > 0 && params.requestKeyPermission) {
      await params.onWaitingPermission?.(askKeys);

      for (const keyName of askKeys) {
        const approved = await params.requestKeyPermission(keyName, {
          jobId: job.id,
          jobName: job.name,
        });
        if (!approved) {
          throw new Error(
            `Job "${job.name}" requires permission for API key ${keyName}. ` +
              `User denied. Change the key to "Always allow" in Settings → API Keys, or run the job again to approve.`,
          );
        }
        const { getCustomKeysService } =
          await import("../../../services/CustomKeysService.js");
        const value = await getCustomKeysService().getKeyByName(keyName);
        if (value) customKeys[keyName] = value;
      }

      await params.onResumingAfterPermission?.();
    } else if (askKeys.length > 0 && !params.requestKeyPermission) {
      throw new Error(
        `Job "${job.name}" needs permission for: ${askKeys.join(", ")}. ` +
          `Run from chat or use an app with permission prompts. Or change keys to "Always allow" in Settings → API Keys.`,
      );
    }

    // The stored OPENAI_/ANTHROPIC_API_KEY can lag the user's live sign-in (or
    // hold an API key they saved, then switched away from). Use the credential
    // chat uses: the live OAuth token whenever the user is on OAuth.
    const { applyLiveProviderAuth } =
      await import("../../../utils/scriptProviderCredential.js");
    await applyLiveProviderAuth(customKeys);

    for (const keyName of requiredKeys) {
      if (!customKeys[keyName]) {
        throw new Error(
          `Required API key "${keyName}" is missing. Add it in Settings → API Keys → Custom API Keys.`,
        );
      }
    }

    // 4. Strip ${KEY_NAME} placeholders — keys are injected via env vars
    // The command seen by the agent/logs shows placeholders, never values
    let result = command;
    if (command.includes("${")) {
      for (const name of Object.keys(customKeys)) {
        // Remove --flag "${KEY_NAME}" arg pairs
        const flagRe = new RegExp(
          `\\s+--[a-z][-a-z]*\\s+["']?\\$\\{${this.escapeRegex(name)}\\}["']?`, "g",
        );
        if (flagRe.test(result)) {
          result = result.replace(flagRe, "");
        } else {
          const re = new RegExp(`["']?\\$\\{${this.escapeRegex(name)}\\}["']?`, "g");
          result = result.replace(re, "");
        }
      }
      result = result.replace(/  +/g, " ").trim();
    }
    const sanitizationValues = Object.values(customKeys).filter(
      (v) => v && v.length > 0,
    );
    return { command: result, keyEnvVars: customKeys, sanitizationValues };
  }

  /**
   * Escape special regex characters for safe regex creation.
   */
  private escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  /**
   * Ensure node_modules exists for Node jobs with a package.json.
   */
  private async ensureNodeModules(params: ExecutorLaunchParams): Promise<void> {
    const packageJson = path.join(params.jobDir, "package.json");
    const nodeModules = path.join(params.jobDir, "node_modules");

    if (existsSync(packageJson) && !existsSync(nodeModules)) {
      await params.appendLog("Installing Node dependencies...");
      try {
        await runSetupCommand("npm install --production 2>&1", {
            diagnosticName: "npm-install",
          cwd: params.jobDir,
          signal: params.signal,
          timeout: 120_000,
          encoding: "utf8",
          env: this.getNvmEnv(),
        });
        await params.appendLog("Node dependencies installed.");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await params.appendLog(`npm install failed: ${message}`);
      }
    }
  }

  /**
   * Wrap a command to use the job's venv Python if it exists.
   * - `python3 script.py` → `.venv/bin/python3 script.py` (Unix) or `.venv\Scripts\python.exe script.py` (Windows)
   * - Other commands get the venv activated via platform-specific activation script
   */
  private wrapWithVenv(command: string, jobDir: string): string {
    const venvDir = path.join(jobDir, ".venv");
    if (!existsSync(venvDir)) {
      return command;
    }

    return wrapCommandWithVenv(command, venvDir);
  }

  /**
   * Get the appropriate Python command for the current platform.
   * On Windows, attempts auto-install if Python not found.
   * - Windows: 'python' (modern installations alias python3 as python)
   * - Unix: 'python3' (explicit version to avoid Python 2)
   */
  private async getPythonCommand(signal?: AbortSignal): Promise<string> {
    if (process.platform === "win32") {
      // On Windows, check if Python exists, auto-install if missing
      try {
        // Try 'python' first (most common)
        try {
          await runSetupCommand('python --version', { timeout: 5000, stdio: 'pipe', signal });
          return "python";
        } catch {
          // Try 'py' launcher
          try {
            await runSetupCommand('py --version', { timeout: 5000, stdio: 'pipe', signal });
            return "py -3";
          } catch {
            // Python not found - return 'python' and let the error handling deal with it
            // The error message will guide users to install Python
            console.warn('[CommandJobExecutor] Python not found on Windows');
            return "python";
          }
        }
      } catch (error) {
        console.error('[CommandJobExecutor] Failed to check Python:', error);
        return "python";
      }
    }
    // Unix-like systems: use python3 explicitly to avoid Python 2
    return "python3";
  }

  /**
   * Get environment with correct Node version from nvm.
   * Ensures jobs use the Node version specified in .nvmrc to prevent native module mismatches.
   */
  private getNvmEnv(): NodeJS.ProcessEnv {
    // macOS: Homebrew python/curl (OpenSSL, post-quantum TLS) ahead of Apple's copies;
    // nvm's node is prepended below, so it still wins.
    const env: NodeJS.ProcessEnv = withHomebrewPath({ ...process.env });
    
    // Windows uses nvm-windows with different structure, Unix uses nvm
    const isWindows = process.platform === 'win32';
    const pathSeparator = isWindows ? ';' : ':';
    
    if (isWindows) {
      // Windows: nvm-windows uses NVM_HOME or NVM_SYMLINK
      const nvmHome = process.env.NVM_HOME || process.env.NVM_SYMLINK;
      if (nvmHome && existsSync(nvmHome)) {
        // nvm-windows creates a symlink at NVM_SYMLINK pointing to the active version
        // Just ensure it's in PATH
        const currentPath = env.PATH || '';
        if (!currentPath.includes(nvmHome)) {
          env.PATH = `${nvmHome}${pathSeparator}${currentPath}`;
        }
      }
    } else {
      // Unix: Use nvm with .nvmrc version
      const nvmDir = process.env.NVM_DIR || path.join(process.env.HOME || '', '.nvm');
      const nvmrcPath = path.join(process.cwd(), '.nvmrc');
      
      if (existsSync(nvmDir) && existsSync(nvmrcPath)) {
        try {
          const { readFileSync } = require('fs') as typeof import('fs');
          const nvmVersion = readFileSync(nvmrcPath, 'utf8').trim();
          const nvmNodePath = path.join(nvmDir, 'versions', 'node', `v${nvmVersion}`, 'bin');
          
          if (existsSync(nvmNodePath)) {
            // Prepend nvm's Node path to ensure it takes priority over system Node
            env.PATH = `${nvmNodePath}${pathSeparator}${env.PATH || ''}`;
          }
        } catch {
          // If we can't read .nvmrc, just use current environment
        }
      }
    }
    
    return env;
  }
}
