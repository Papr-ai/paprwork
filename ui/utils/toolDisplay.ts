/**
 * Shared tool call display utilities — used by MessageItem and ExploringCard.
 * Converts tool names and bash commands into user-friendly descriptions (ported from V1).
 */

import { unwrapDeferredToolCall } from "./deferredFromToolCall.js";

export function getDisplayFilename(path: string): string {
  if (!path) return "";

  const cleanPath = path.replace(/\\/g, "");
  const parts = cleanPath.split("/");
  let filename = parts[parts.length - 1];

  // UUID-like IDs → context-aware label (avoid "document" for jobs/apps paths)
  if (
    filename.match(
      /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/,
    )
  ) {
    if (/\/Jobs\//i.test(cleanPath)) {
      return "job folder";
    }
    if (/\/apps\//i.test(cleanPath)) {
      return "app folder";
    }
    if (/\/documents\//i.test(cleanPath)) {
      return "document";
    }
    return "folder";
  }

  filename = filename.replace(/-content\.md$/, "").replace(/\.md$/, "");

  if (filename.length > 30) {
    filename = filename.substring(0, 27) + "...";
  }

  return filename;
}

export function getBashCommandDescription(
  command: string,
  isRunning = true,
): string {
  const cmd = command.trim();
  const prefix = isRunning ? "Running" : "Ran";

  // Handle cd commands - show destination directory clearly
  // BUT: only match standalone cd, not cd in pipes/chains
  if (cmd.startsWith("cd ") && !cmd.includes("|") && !cmd.includes("&&") && !cmd.includes(";")) {
    const pathMatch = cmd.match(/cd\s+([^\s]+)/);  // Capture only the path argument
    if (pathMatch) {
      const fullPath = pathMatch[1].trim().replace(/["']/g, "");
      // Extract just the last 2-3 directory components for clarity
      const parts = fullPath.split("/").filter(p => p);
      let displayPath;
      
      if (parts.length > 3) {
        // Show last 3 parts with ellipsis: .../GitHub/repo-name/subfolder
        displayPath = ".../" + parts.slice(-3).join("/");
      } else if (parts.length > 0) {
        displayPath = parts.join("/");
      } else {
        displayPath = fullPath;
      }
      
      return isRunning 
        ? `Navigating to ${displayPath}` 
        : `Navigated to ${displayPath}`;
    }
    return isRunning ? "Navigating directory" : "Navigated to directory";
  }

  if (cmd.startsWith("curl")) {
    const urlMatch = cmd.match(/https?:\/\/[^\s]+/);
    if (urlMatch) {
      const domain = urlMatch[0].replace(/^https?:\/\//, "").split("/")[0];
      return isRunning
        ? `Getting info from ${domain}`
        : `Got info from ${domain}`;
    }
    return isRunning ? "Fetching web content" : "Fetched web content";
  }

  if (cmd.includes("cat >") && cmd.includes("<<")) {
    const pathMatch = cmd.match(/cat\s+>\s+((?:[^\s<]|\\.)+)/);
    if (pathMatch) {
      const filename = getDisplayFilename(pathMatch[1].replace(/\\/g, ""));
      if (filename)
        return isRunning ? `Updating ${filename}` : `Updated ${filename}`;
    }
    return isRunning ? "Updating document" : "Updated document";
  }

  if (cmd.startsWith("cat ") && !cmd.includes(">")) {
    const pathMatch = cmd.match(/cat\s+((?:[^\s|;&]|\\.)+)/);
    if (pathMatch) {
      const filename = getDisplayFilename(pathMatch[1].replace(/\\/g, ""));
      if (filename)
        return isRunning ? `Reading ${filename}` : `Read ${filename}`;
    }
    return isRunning ? "Reading file" : "Read file";
  }

  if (cmd.startsWith("head ") || cmd.startsWith("tail ")) {
    const byteLimitMatch = cmd.match(/(?:head|tail)\s+-c\s+\d+/);
    if (byteLimitMatch) {
      const fileMatch = cmd.match(
        /(?:head|tail)\s+-c\s+\d+\s+((?:[^\s|;&]|\\.)+)/,
      );
      if (fileMatch) {
        const filename = getDisplayFilename(fileMatch[1].replace(/\\/g, ""));
        if (filename) {
          return isRunning
            ? `Reading start of ${filename}`
            : `Read start of ${filename}`;
        }
      }
      return isRunning ? "Reading file excerpt" : "Read file excerpt";
    }

    const pathMatch = cmd.match(
      /(?:head|tail)\s+(?:-(?!c)[^\s]+\s+)*([^\s-|;&>]+)/,
    );
    if (pathMatch) {
      const filename = getDisplayFilename(pathMatch[1].replace(/\\/g, ""));
      if (filename)
        return isRunning ? `Reading ${filename}` : `Read ${filename}`;
    }
    return isRunning ? "Reading file" : "Read file";
  }

  if (cmd.startsWith("ls")) {
    if (/>/.test(cmd)) {
      const redirectMatch = cmd.match(/>\s*([^\s|;&]+)/);
      if (redirectMatch) {
        const rawTarget = redirectMatch[1].replace(/^["']|["']$/g, "").trim();
        const discardTarget =
          rawTarget === "null" ||
          rawTarget === "/dev/null" ||
          rawTarget.endsWith("/dev/null");
        if (!discardTarget) {
          const outfile = getDisplayFilename(rawTarget);
          if (outfile) {
            return isRunning
              ? `Saving listing to ${outfile}`
              : `Saved listing to ${outfile}`;
          }
        }
      }
      return isRunning ? "Saving directory listing" : "Saved directory listing";
    }

    const pathMatch = cmd.match(/ls\s+[^\s]*\s+([^\s|;&>]+)/);
    if (pathMatch) {
      const dirname = getDisplayFilename(pathMatch[1]);
      if (dirname)
        return isRunning ? `Listing ${dirname}` : `Listed ${dirname}`;
    }
    return isRunning ? "Listing files" : "Listed files";
  }

  if (cmd.startsWith("grep")) {
    const searchMatch = cmd.match(/grep.*["']([^"']+)["']/);
    if (searchMatch) {
      const searchTerm = searchMatch[1].substring(0, 20);
      return isRunning
        ? `Searching for "${searchTerm}"`
        : `Searched for "${searchTerm}"`;
    }
    if (cmd.includes("documents/"))
      return isRunning ? "Searching documents" : "Searched documents";
    return isRunning ? "Searching files" : "Searched files";
  }

  if (cmd.includes("sqlite3")) {
    const dbMatch = cmd.match(/sqlite3\s+([^\s]+)/);
    if (dbMatch) {
      const db = getDisplayFilename(dbMatch[1]);
      if (db) return isRunning ? `Querying ${db}` : `Queried ${db}`;
    }
    return isRunning ? "Querying database" : "Queried database";
  }

  if (cmd.includes("pip install") || cmd.includes("pip3 install")) {
    const pkgMatch = cmd.match(/pip3?\s+install\s+([^\s]+)/);
    if (pkgMatch)
      return isRunning
        ? `Installing ${pkgMatch[1]}`
        : `Installed ${pkgMatch[1]}`;
    return isRunning
      ? "Installing Python packages"
      : "Installed Python packages";
  }

  if (cmd.includes("npm install") || cmd.includes("yarn add")) {
    const pkgMatch = cmd.match(/(?:npm install|yarn add)\s+([^\s]+)/);
    if (pkgMatch)
      return isRunning
        ? `Installing ${pkgMatch[1]}`
        : `Installed ${pkgMatch[1]}`;
    return isRunning ? "Installing packages" : "Installed packages";
  }

  if (
    cmd.includes("npm run") ||
    (cmd.includes("yarn") && !cmd.includes("yarn add"))
  ) {
    return isRunning ? "Running build" : "Ran build";
  }

  if (cmd.startsWith("python") || cmd.startsWith("python3")) {
    const scriptMatch = cmd.match(/python3?\s+([^\s]+)/);
    if (scriptMatch) {
      const script = getDisplayFilename(scriptMatch[1]);
      if (script) return isRunning ? `Running ${script}` : `Ran ${script}`;
    }
    return isRunning ? "Running Python script" : "Ran Python script";
  }

  if (cmd.startsWith("node ")) {
    const scriptMatch = cmd.match(/node\s+([^\s]+)/);
    if (scriptMatch) {
      const script = getDisplayFilename(scriptMatch[1]);
      if (script) return isRunning ? `Running ${script}` : `Ran ${script}`;
    }
    return isRunning ? "Running Node script" : "Ran Node script";
  }

  if (cmd.startsWith("git clone")) {
    const urlMatch = cmd.match(
      /git clone\s+[^\s]*\/([^\s/]+?)(?:\.git)?(?:\s|$)/,
    );
    if (urlMatch)
      return isRunning ? `Cloning ${urlMatch[1]}` : `Cloned ${urlMatch[1]}`;
    return isRunning ? "Cloning repository" : "Cloned repository";
  }

  if (cmd.startsWith("git pull"))
    return isRunning ? "Updating repository" : "Updated repository";
  if (cmd.startsWith("git commit"))
    return isRunning ? "Committing changes" : "Committed changes";
  if (cmd.startsWith("git push"))
    return isRunning ? "Pushing to remote" : "Pushed to remote";
  if (cmd.startsWith("git "))
    return isRunning ? "Running git command" : "Ran git command";

  if (cmd.startsWith("mkdir")) {
    const pathMatch = cmd.match(/mkdir\s+(?:-p\s+)?([^\s]+)/);
    if (pathMatch) {
      const dirname = getDisplayFilename(pathMatch[1]);
      if (dirname)
        return isRunning ? `Creating ${dirname}` : `Created ${dirname}`;
    }
    return isRunning ? "Creating folder" : "Created folder";
  }

  if (cmd.startsWith("rm")) {
    const pathMatch = cmd.match(/rm\s+(?:-[rf]+\s+)?((?:[^\s]|\\.)+)/);
    if (pathMatch) {
      const filename = getDisplayFilename(pathMatch[1].replace(/\\/g, ""));
      if (filename)
        return isRunning ? `Deleting ${filename}` : `Deleted ${filename}`;
    }
    return isRunning ? "Deleting files" : "Deleted files";
  }

  if (cmd.startsWith("cp ")) {
    const pathMatch = cmd.match(
      /cp\s+(?:-[rf]+\s+)?((?:[^\s]|\\.)+)\s+((?:[^\s]|\\.)+)/,
    );
    if (pathMatch) {
      const filename = getDisplayFilename(pathMatch[2].replace(/\\/g, ""));
      if (filename)
        return isRunning ? `Copying to ${filename}` : `Copied to ${filename}`;
    }
    return isRunning ? "Copying files" : "Copied files";
  }

  if (cmd.startsWith("mv ")) {
    const pathMatch = cmd.match(/mv\s+((?:[^\s]|\\.)+)\s+((?:[^\s]|\\.)+)/);
    if (pathMatch) {
      const filename = getDisplayFilename(pathMatch[2].replace(/\\/g, ""));
      if (filename)
        return isRunning ? `Moving to ${filename}` : `Moved to ${filename}`;
    }
    return isRunning ? "Moving files" : "Moved files";
  }

  // Default: show first 120 chars of command (increased from 40 to show more context)
  const shortCmd = cmd.length > 120 ? cmd.substring(0, 120) + "..." : cmd;
  return `${prefix}: ${shortCmd}`;
}

export interface ToolCallLike {
  toolName?: string;
  args?: Record<string, unknown>;
  status?: string;
}

export const TOOL_DESCRIPTIONS: Record<
  string,
  { running: string; complete: string }
> = {
  // Bash
  bash: { running: "Running command", complete: "Command completed" },
  // Filesystem
  read_file: { running: "Reading file", complete: "File read" },
  write_file: { running: "Writing file", complete: "File written" },
  list_directory: {
    running: "Listing directory",
    complete: "Directory listed",
  },
  search_files: { running: "Searching files", complete: "Files searched" },
  search_app_files: { running: "Searching app files", complete: "App files searched" },
  open_app_beside_chat: { running: "Opening app beside chat", complete: "Opened app beside chat" },
  // Documents
  create_document: {
    running: "Creating document",
    complete: "Document created",
  },
  read_document: { running: "Reading document", complete: "Document read" },
  update_document: {
    running: "Updating document",
    complete: "Document updated",
  },
  list_documents: {
    running: "Listing documents",
    complete: "Documents listed",
  },
  import_document: {
    running: "Importing document",
    complete: "Document imported",
  },
  // Apps
  create_app: { running: "Creating app", complete: "App created" },
  list_apps: { running: "Listing apps", complete: "Apps listed" },
  edit_file: { running: "Editing file", complete: "File edited" },
  read_app_file: { running: "Reading app file", complete: "App file read" },
  list_app_files: {
    running: "Listing app files",
    complete: "App files listed",
  },
  link_app_data_source: {
    running: "Linking data source",
    complete: "Data source linked",
  },
  read_app_data_sources: {
    running: "Reading data sources",
    complete: "Data sources read",
  },
  // Cloud observability
  get_cloud_sync_status: {
    running: "Checking cloud sync",
    complete: "Cloud sync checked",
  },
  push_cloud_sync: {
    running: "Pushing cloud sync",
    complete: "Cloud sync pushed",
  },
  reset_writer_baseline_and_publish: {
    running: "Resetting publish baseline",
    complete: "Publish baseline reset",
  },
  query_cloud_turso: {
    running: "Querying cloud database",
    complete: "Cloud database queried",
  },
  papr_db_sync_status: {
    running: "Checking replica DB sync",
    complete: "Replica DB sync checked",
  },
  papr_db_push: {
    running: "Pushing replica DB to Turso",
    complete: "Replica DB pushed",
  },
  papr_db_pull: {
    running: "Pulling replica DB from Turso",
    complete: "Replica DB pulled",
  },
  papr_db_exec: {
    running: "Running replica DB query",
    complete: "Replica DB query done",
  },
  papr_db_apply_migration: {
    running: "Applying replica DB migration",
    complete: "Replica DB migration applied",
  },
  repair_cloud_sync: {
    running: "Repairing cloud sync",
    complete: "Cloud sync repaired",
  },
  find_tools: {
    running: "Looking up tools",
    complete: "Tools looked up",
  },
  run_deferred_tool: {
    running: "Running deferred tool",
    complete: "Deferred tool finished",
  },
  inspect_cloud_repo: {
    running: "Inspecting cloud repo",
    complete: "Cloud repo inspected",
  },
  // Jobs
  create_job: { running: "Creating job", complete: "Job created" },
  run_job: { running: "Running job", complete: "Job finished" },
  read_job_logs: { running: "Reading job logs", complete: "Job logs read" },
  list_jobs: { running: "Listing jobs", complete: "Jobs listed" },
  update_job: { running: "Updating job", complete: "Job updated" },
  delete_job: { running: "Deleting job", complete: "Job deleted" },
  list_job_files: {
    running: "Listing job files",
    complete: "Job files listed",
  },
  read_job_file: { running: "Reading job file", complete: "Job file read" },
  edit_job_file: { running: "Editing job file", complete: "Job file edited" },
  // Sub-agents
  create_sub_agent: {
    running: "Creating sub-agent",
    complete: "Sub-agent created",
  },
  list_sub_agents: {
    running: "Listing sub-agents",
    complete: "Sub-agents listed",
  },
  delete_sub_agent: {
    running: "Deleting sub-agent",
    complete: "Sub-agent deleted",
  },
  delegate_task: { running: "Delegating task", complete: "Task delegated" },
  get_delegation_run: {
    running: "Checking delegation",
    complete: "Delegation loaded",
  },
  list_delegation_runs: {
    running: "Listing delegations",
    complete: "Delegations listed",
  },
  // Planning
  create_plan: { running: "Creating plan", complete: "Plan created" },
  update_plan: { running: "Updating plan", complete: "Plan updated" },
  // Memory
  add_agent_memory: { running: "Saving to memory", complete: "Memory saved" },
  search_agent_memory: {
    running: "Searching memory",
    complete: "Memory loaded",
  },
  register_schema: {
    running: "Registering schema",
    complete: "Schema registered",
  },
  // Skills
  create_skill: { running: "Creating skill", complete: "Skill created" },
  read_skill: { running: "Reading skill", complete: "Skill loaded" },
  get_papr_api_reference: {
    running: "Looking up Papr APIs",
    complete: "API reference loaded",
  },
  list_media_models: {
    running: "Listing media models",
    complete: "Media models listed",
  },
  generate_media: {
    running: "Generating media",
    complete: "Media generated",
  },
  // Browser
  browser_navigate: {
    running: "Navigating browser",
    complete: "Browser navigated",
  },
  browser_snapshot: { running: "Reading page", complete: "Page read" },
  browser_click: { running: "Clicking element", complete: "Element clicked" },
  browser_type: { running: "Typing on page", complete: "Text entered" },
  browser_tabs: { running: "Checking tabs", complete: "Tabs loaded" },
  browser_console_logs: {
    running: "Reading console logs",
    complete: "Console logs read",
  },
  browser_network_logs: {
    running: "Reading network logs",
    complete: "Network logs read",
  },
  browser_test_script: {
    running: "Running browser test",
    complete: "Browser test done",
  },
  page_wait_for: {
    running: "Waiting for page",
    complete: "Page ready",
  },
  browser_wait_for: {
    running: "Waiting for page",
    complete: "Page ready",
  },
  webview_wait_for: {
    running: "Waiting on app preview",
    complete: "App preview ready",
  },
  // Webview
  webview_launch_app: {
    running: "Launching app preview",
    complete: "App preview ready",
  },
  webview_snapshot: {
    running: "Reading app preview",
    complete: "App preview read",
  },
  webview_execute: {
    running: "Running preview script",
    complete: "Preview script done",
  },
  webview_fill_form: {
    running: "Filling preview form",
    complete: "Preview form filled",
  },
  webview_click: {
    running: "Clicking in preview",
    complete: "Preview click done",
  },
  webview_get_console: {
    running: "Reading preview console",
    complete: "Preview console read",
  },
  webview_get_network: {
    running: "Reading preview network",
    complete: "Preview network read",
  },
  webview_list: { running: "Listing previews", complete: "Previews listed" },
  webview_close: { running: "Closing preview", complete: "Preview closed" },
};

/**
 * Get the display label for any tool call, with bash command parsing.
 */
export function getToolDisplayLabel(toolCall: ToolCallLike): string {
  const unwrapped = unwrapDeferredToolCall(toolCall);
  const effectiveCall: ToolCallLike = {
    ...toolCall,
    toolName: unwrapped.toolName,
    args: unwrapped.args,
  };

  const toolName = effectiveCall.toolName ?? "tool";
  const isRunning = effectiveCall.status === "calling";
  const isError = effectiveCall.status === "error";

  if (toolName === "bash" && typeof effectiveCall.args?.command === "string") {
    return getBashCommandDescription(effectiveCall.args.command, isRunning);
  }

  // Browser tools - show URL/domain
  if (toolName === "browser_navigate" && typeof effectiveCall.args?.url === "string") {
    const url = effectiveCall.args.url as string;
    try {
      const domain = new URL(url).hostname.replace(/^www\./, "");
      return isRunning ? `Navigating to ${domain}` : `Navigated to ${domain}`;
    } catch {
      return isRunning ? "Navigating browser" : "Browser navigated";
    }
  }

  if (toolName === "browser_snapshot") {
    return isRunning ? "Reading page" : "Page read";
  }

  if (toolName === "webview_launch_app") {
    const mode =
      effectiveCall.args?.previewTarget === "published" ? "Web" : "Local";
    return isRunning
      ? `Launching ${mode} app preview`
      : `${mode} app preview ready`;
  }

  if (toolName === "browser_click" && typeof effectiveCall.args?.ref === "string") {
    const ref = effectiveCall.args.ref as string;
    // Extract meaningful text if available (e.g., "ref-123 (Submit)")
    return isRunning ? "Clicking element" : "Clicked element";
  }

  if (toolName === "browser_type" && typeof effectiveCall.args?.text === "string") {
    const text = (effectiveCall.args.text as string).substring(0, 20);
    return isRunning ? `Typing "${text}"${text.length > 20 ? "..." : ""}` : "Text entered";
  }

  // Search tools - show what we're searching for
  if (toolName === "search_files" && typeof effectiveCall.args?.query === "string") {
    const query = (effectiveCall.args.query as string).substring(0, 30);
    return isRunning 
      ? `Searching for "${query}"${query.length > 30 ? "..." : ""}`
      : `Searched for "${query}"${query.length > 30 ? "..." : ""}`;
  }

  if (toolName === "search_agent_memory" && typeof effectiveCall.args?.query === "string") {
    const query = (effectiveCall.args.query as string).substring(0, 30);
    return isRunning 
      ? `Searching memory for "${query}"${query.length > 30 ? "..." : ""}`
      : `Found in memory`;
  }

  // File operations - show filename
  if ((toolName === "read_file" || toolName === "write_file") && typeof effectiveCall.args?.path === "string") {
    const filename = getDisplayFilename(effectiveCall.args.path as string);
    if (filename) {
      return toolName === "read_file"
        ? (isRunning ? `Reading ${filename}` : `Read ${filename}`)
        : (isRunning ? `Writing ${filename}` : `Wrote ${filename}`);
    }
  }

  if (toolName === "generate_media") {
    const modelId =
      typeof effectiveCall.args?.modelId === "string" ? effectiveCall.args.modelId : "";
    const kindHint = modelId.includes("veo") ? "video" : "image";
    const noun = kindHint === "video" ? "video" : "image";
    return isRunning ? `Generating ${noun}` : `Generated ${noun}`;
  }

  if (toolName === "list_directory" && typeof effectiveCall.args?.path === "string") {
    const dirname = getDisplayFilename(effectiveCall.args.path as string) || "directory";
    return isRunning ? `Listing ${dirname}` : `Listed ${dirname}`;
  }

  if (toolName === "push_cloud_sync") {
    const args = effectiveCall.args ?? {};
    const parts: string[] = [];
    const targets = Array.isArray(args.targets) ? args.targets as string[] : ["github", "turso"];
    if (targets.length === 1) {
      parts.push(targets[0] === "turso" ? "Turso" : "GitHub");
    }
    if (typeof args.alias === "string" && args.alias.length > 0) {
      parts.push(`db ${args.alias}`);
    } else if (typeof args.tursoDatabase === "string" && args.tursoDatabase.length > 0) {
      parts.push(`Turso ${args.tursoDatabase}`);
    }
    if (Array.isArray(args.tables) && args.tables.length > 0) {
      parts.push(`tables ${(args.tables as string[]).join(", ")}`);
    } else if (typeof args.jobId === "string" && args.jobId.length > 0) {
      parts.push(`job ${args.jobId.slice(0, 8)}…`);
    } else if (typeof args.appId === "string" && args.appId.length > 0) {
      parts.push(`app ${args.appId.slice(0, 8)}…`);
    }
    const scope = parts.length > 0 ? parts.join(" · ") : "scoped push";
    return isRunning ? `Pushing cloud sync (${scope})` : `Cloud sync pushed (${scope})`;
  }

  const desc = TOOL_DESCRIPTIONS[toolName];
  if (desc) {
    if (isError) {
      return `${desc.running} failed`;
    }
    return isRunning ? desc.running : desc.complete;
  }

  // Fallback: snake_case → Title Case words
  const friendly = toolName.replace(/_/g, " ");
  return isRunning ? `${friendly}...` : friendly;
}
