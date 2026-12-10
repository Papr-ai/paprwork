/**
 * Chats that have received Gmail/Drive content. Once a chat holds Google data
 * it stays marked: every later turn (any model) re-sends that history, so the
 * route rule keeps applying, and the chat stays out of training sync and
 * memory extraction.
 *
 * A small JSON file in the workspace's user-data folder, beside app-state.db.
 */
import fs from "node:fs";
import path from "node:path";
import { resolvePaprUserDataPath } from "../../../core/utils/paprWorkspace.js";

let filePath: string | null = null;
let chats: Set<string> | null = null;

function resolveFile(): string {
  if (filePath) return filePath;
  filePath = path.join(resolvePaprUserDataPath(), "google-data-chats.json");
  return filePath;
}

function load(): Set<string> {
  if (chats) return chats;
  try {
    const raw = JSON.parse(fs.readFileSync(resolveFile(), "utf8")) as unknown;
    chats = new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : []);
  } catch {
    chats = new Set();
  }
  return chats;
}

export function chatHasGoogleData(chatId: string | null | undefined): boolean {
  return !!chatId && load().has(chatId);
}

export function markChatHasGoogleData(chatId: string | null | undefined): void {
  if (!chatId) return;
  const set = load();
  if (set.has(chatId)) return;
  set.add(chatId);
  try {
    fs.mkdirSync(path.dirname(resolveFile()), { recursive: true });
    fs.writeFileSync(resolveFile(), JSON.stringify([...set]));
  } catch (e) {
    console.warn("[googleDataGuard] could not persist chat mark:", (e as Error).message);
  }
}

export function setGoogleDataChatsFileForTests(p: string | null): void {
  filePath = p;
  chats = null;
}
