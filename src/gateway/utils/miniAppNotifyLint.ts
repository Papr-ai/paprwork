/**
 * validate_app: notifications go through papr.notify with kinds declared in metadata.json.
 *   error    papr.notify({ kind: "x" }) where x isn't in metadata.json notifications.kinds
 *   error    a declared kind that's malformed or reserved (it would be dropped at send)
 *   warning  notification.show / new Notification(): use papr.notify so users can turn the kind off
 */
import type { ValidationIssue } from "../services/AppService.js";
import { isValidKindId, parseAppKinds } from "../../core/notifications/appKinds.js";

const SOURCE_FILE = /\.(html|tsx?|jsx?)$/i;
const NOTIFY_CALL = /\bpapr\.notify\s*\(\s*\{[^}]*?\bkind\s*:\s*(['"`])([^'"`$]+)\1/g;
const OS_CALL = /(['"])notification\.show\1|\bnew\s+Notification\s*\(/g;

const lineOf = (src: string, i: number) => src.slice(0, i).split("\n").length;

export function checkMiniAppNotifyPatterns(fileContents: Map<string, string>, metadataJson: string | undefined): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  let meta: unknown = null;
  try { meta = metadataJson ? JSON.parse(metadataJson) : null; } catch { /* metadata lint reports bad JSON */ }
  const raw = (meta as { notifications?: { kinds?: unknown } } | null)?.notifications?.kinds;
  if (Array.isArray(raw)) {
    for (const k of raw) {
      const id = (k as { id?: unknown } | null)?.id;
      if (!isValidKindId(id)) {
        issues.push({ file: "metadata.json", severity: "error", rule: "notify-kind-invalid",
          message: `notifications.kinds: "${String(id)}" is not a valid kind id. Use lowercase dotted ids like "task.assigned"; app, chat, job, mention, billing… are reserved.` });
      }
    }
  }
  const declared = new Set(parseAppKinds(meta).map((k) => k.id));
  for (const [file, content] of fileContents) {
    if (!SOURCE_FILE.test(file) || file.startsWith("dist/")) continue;
    for (const m of content.matchAll(NOTIFY_CALL)) {
      if (declared.has(m[2])) continue;
      issues.push({ file, line: lineOf(content, m.index ?? 0), severity: "error", rule: "notify-kind-undeclared",
        message: `papr.notify kind "${m[2]}" is not declared. Add it to metadata.json: "notifications": { "kinds": [{ "id": "${m[2]}", "label": "<what it tells the user>", "level": "fyi" | "priority" }] }` });
    }
    for (const m of content.matchAll(OS_CALL)) {
      issues.push({ file, line: lineOf(content, m.index ?? 0), severity: "warning", rule: "notify-use-papr-notify",
        message: "Send notifications with papr.notify({ kind, title }) and declare the kind in metadata.json, so people can turn off just that kind. notification.show still works but all of an app's notices share one switch." });
    }
  }
  return issues;
}
