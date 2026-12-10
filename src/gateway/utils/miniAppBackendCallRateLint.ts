/**
 * Lint: backend actions called on every keystroke or on a short timer.
 *
 * inc-20261207-app-host-slo: an autosave sent the whole draft to a backend
 * action on each edit (~820 calls in a few hours from one rep), which queued
 * every other call on the instance past its timeout. Saves should be
 * local-first and flushed on idle (>= 2s), blur or page hide, one in flight.
 */

import type { ValidationIssue } from "../services/AppService.js";

const BACKEND_URL = /['"`]\/api\/app\/backend\//;
const MIN_IDLE_MS = 2_000;
const MIN_POLL_MS = 10_000;

/** Names of local helpers that wrap fetch('/api/app/backend/...'). */
function backendWrapperNames(content: string): string[] {
  const names = new Set<string>();
  const fnDecl =
    /(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{]+)?\{|(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/g;
  let m: RegExpExecArray | null;
  while ((m = fnDecl.exec(content)) !== null) {
    const body = content.slice(m.index, m.index + 600);
    if (BACKEND_URL.test(body)) names.add(m[1] ?? m[2]);
  }
  names.delete("undefined");
  return [...names];
}

function callsBackend(snippet: string, wrappers: string[]): boolean {
  if (BACKEND_URL.test(snippet)) return true;
  return wrappers.some((w) => new RegExp(`\\b${w.replace(/\$/g, "\\$")}\\s*\\(`).test(snippet));
}

/** True when the snippet defers the call by >= MIN_IDLE_MS or uses a save helper. */
function isDeferred(snippet: string): boolean {
  if (/papr\.autosave|\bautosave\s*\(|scheduleSave|flushSave|saveOnIdle|requestIdleCallback/.test(snippet)) {
    return true;
  }
  const timers = [...snippet.matchAll(/setTimeout\s*\([\s\S]{0,400}?,\s*([\d_]+)\s*\)/g)];
  return timers.some((t) => Number(t[1].replace(/_/g, "")) >= MIN_IDLE_MS);
}

function line(content: string, index: number): number {
  return content.slice(0, index).split("\n").length;
}

const INPUT_HANDLER =
  /\.on(?:input|keyup|keydown|keypress)\s*=|addEventListener\s*\(\s*['"`](?:input|keyup|keydown|keypress)['"`]|\bon(?:Input|KeyUp|KeyDown)\s*=\s*\{|\bon(?:input|keyup)\s*=\s*["']/g;

export function checkBackendCallRatePatterns(
  filename: string,
  content: string,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const wrappers = backendWrapperNames(content);
  if (wrappers.length === 0 && !BACKEND_URL.test(content)) return issues;

  let m: RegExpExecArray | null;
  const handlers = new RegExp(INPUT_HANDLER.source, "g");
  while ((m = handlers.exec(content)) !== null) {
    const snippet = content.slice(m.index, m.index + 700);
    if (callsBackend(snippet, wrappers) && !isDeferred(snippet)) {
      issues.push({
        file: filename,
        line: line(content, m.index),
        severity: "warning",
        message:
          "A backend action is called from an input/keyboard handler — that is one server call per keystroke and can overload the app host. " +
          "Keep edits local and save on idle (>= 2s), blur or pagehide with one save in flight, e.g. papr.autosave(key, getState, { idleMs: 3000 }).",
        rule: "backend-call-on-input",
      });
      break;
    }
  }

  const intervals = /setInterval\s*\(([\s\S]{0,600}?),\s*([\d_]+)\s*\)/g;
  while ((m = intervals.exec(content)) !== null) {
    const ms = Number(m[2].replace(/_/g, ""));
    if (ms < MIN_POLL_MS && callsBackend(m[1], wrappers)) {
      issues.push({
        file: filename,
        line: line(content, m.index),
        severity: "warning",
        message:
          `setInterval calls a backend action every ${ms}ms. Poll no faster than every ${MIN_POLL_MS / 1000}s, pause while document.hidden, ` +
          "or use subscribeJobEvents({ onDbChanged }) to refresh when data actually changes.",
        rule: "backend-call-on-input",
      });
      break;
    }
  }
  return issues;
}
