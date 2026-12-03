#!/usr/bin/env node
/**
 * Download MinGit (Git for Windows, portable) into build/win-git so the
 * Windows installer ships Git Bash. The agent's bash tool runs through it on
 * Windows (src/core/utils/platform.ts → getAgentShellCommand), so commands
 * like ls/grep/sed/head work the same as on macOS.
 *
 * Pinned version + sha256. Bump both together.
 * Usage: node scripts/fetch-win-git.mjs   (idempotent; skips if present)
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "2.56.1.windows.2";
const FILE = "MinGit-2.56.1.2-64-bit.zip";
const SHA256 = "e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28";
const DOWNLOAD_URL = `https://github.com/git-for-windows/git/releases/download/v${VERSION}/${FILE}`;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "build", "win-git");
const marker = path.join(outDir, ".papr-version");

if (fs.existsSync(marker) && fs.readFileSync(marker, "utf8").trim() === VERSION) {
  console.log(`win-git ${VERSION} already present`);
  process.exit(0);
}

const res = await fetch(DOWNLOAD_URL);
if (!res.ok) throw new Error(`Download failed ${res.status} ${DOWNLOAD_URL}`);
const buf = Buffer.from(await res.arrayBuffer());
const got = createHash("sha256").update(buf).digest("hex");
if (got !== SHA256) throw new Error(`MinGit sha256 mismatch: ${got}`);

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
const zip = path.join(root, "build", FILE);
fs.writeFileSync(zip, buf);
// bsdtar reads zip. On Windows call System32's tar.exe explicitly: under Git Bash
// (as in release CI) "tar" is GNU tar, which reads "D:\\..." as a remote host.
const tar = process.platform === "win32"
  ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
  : "tar";
execFileSync(tar, ["-xf", zip, "-C", outDir], { stdio: "inherit" });
fs.rmSync(zip);

const sh = path.join(outDir, "usr", "bin", "sh.exe");
if (!fs.existsSync(sh)) throw new Error(`MinGit layout changed: ${sh} missing`);
fs.writeFileSync(marker, VERSION);
console.log(`win-git ${VERSION} → ${outDir}`);
