/**
 * Plain folders outside the Papr Work folder (a notes vault, ~/Documents/contracts) in the on-device context index.
 * Opt-in per folder, like git repos (codeEmbed/repos.ts): consent lives in <dataDir>/code-embed/folders.json.
 *
 * Text is read on this Mac and only the vectors are kept in the context index (never uploaded). Searched with the same
 * keyword + papr-embed + Jev step that documents/ and chats use (search.ts).
 * .md/.markdown/.txt are read as text and .docx through mammoth. PDFs are not read yet (no text extractor ships).
 * PAPR_CONTEXT_FOLDERS=0 turns it off.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export const FOLDER_EXT = new Set([".md", ".markdown", ".txt", ".docx"]);
export const MAX_FOLDER_FILES = 5_000;
export const MAX_FOLDER_FILE_BYTES = 2_000_000;
const SKIP = new Set(["node_modules", "dist", "build", "out", "venv", "__pycache__", "Library", ".Trash"]);
const SECRET = /(^|\/)(\.env[^/]*|id_rsa[^/]*|[^/]*\.pem|[^/]*\.key|[^/]*secret[^/]*|[^/]*password[^/]*|[^/]*credentials[^/]*)$/i;

export function foldersEnabled(): boolean {
  return process.env.PAPR_CONTEXT_FOLDERS !== "0";
}

/** realpath of the deepest existing ancestor + the rest (a file that does not exist yet still gets /var -> /private/var). */
const real = (p: string): string => {
  const abs = path.resolve(p);
  let head = abs;
  const tail: string[] = [];
  while (head !== path.dirname(head)) {
    try {
      return path.join(fs.realpathSync(head), ...tail.reverse());
    } catch {
      tail.push(path.basename(head));
      head = path.dirname(head);
    }
  }
  return abs;
};
const expand = (p: string): string => path.resolve(p.replace(/^~(?=\/|$)/, os.homedir()));

export interface FolderConsent {
  allowed: string[];
  denied: string[];
}

export class FolderConsentStore {
  private file: string;
  private cache: FolderConsent | null = null;
  constructor(dataDir: string) {
    this.file = path.join(dataDir, "code-embed", "folders.json");
  }
  read(): FolderConsent {
    if (this.cache) return this.cache;
    try {
      const j = JSON.parse(fs.readFileSync(this.file, "utf8"));
      this.cache = { allowed: Array.isArray(j.allowed) ? j.allowed : [], denied: Array.isArray(j.denied) ? j.denied : [] };
    } catch {
      this.cache = { allowed: [], denied: [] };
    }
    return this.cache;
  }
  set(dir: string, allow: boolean): string {
    const key = real(expand(dir));
    const c = this.read();
    const next: FolderConsent = { allowed: c.allowed.filter((k) => k !== key), denied: c.denied.filter((k) => k !== key) };
    (allow ? next.allowed : next.denied).push(key);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.cache = next;
    return key;
  }
  /** The allowed folder a path is inside (deepest wins), or undefined. A denied folder nearer than that wins. */
  folderFor(p: string): string | undefined {
    const target = real(expand(p));
    const within = (root: string) => target === root || target.startsWith(root + path.sep);
    const c = this.read();
    const best = (xs: string[]) => xs.filter(within).sort((a, b) => b.length - a.length)[0];
    const a = best(c.allowed);
    const d = best(c.denied);
    return a && (!d || d.length <= a.length) ? a : undefined;
  }
}

export interface FolderFile {
  rel: string;
  abs: string;
  mtimeMs: number;
  size: number;
}

/** Text-like files of an allowed folder: skips dot folders, build/vendor dirs, secrets, big files and iCloud placeholders. */
export function listFolderFiles(root: string): FolderFile[] {
  const out: FolderFile[] = [];
  const walk = (dir: string): void => {
    if (out.length >= MAX_FOLDER_FILES) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (out.length >= MAX_FOLDER_FILES) return;
      if (e.name.startsWith(".") || e.name.startsWith("~$")) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP.has(e.name)) walk(abs);
      } else if (e.isFile() && FOLDER_EXT.has(path.extname(e.name).toLowerCase())) {
        const rel = path.relative(root, abs).split(path.sep).join("/");
        if (SECRET.test(rel)) continue;
        try {
          const st = fs.statSync(abs);
          // iCloud-offloaded placeholder (size but no blocks): reading it would force a download.
          if (st.size === 0 || st.size > MAX_FOLDER_FILE_BYTES || (process.platform === "darwin" && st.blocks === 0)) continue;
          out.push({ rel, abs, mtimeMs: st.mtimeMs, size: st.size });
        } catch {}
      }
    }
  };
  walk(root);
  return out;
}

/** The file's text, or null when it cannot be read. .docx goes through mammoth (lazy-loaded). */
export async function readFolderText(abs: string): Promise<string | null> {
  try {
    if (path.extname(abs).toLowerCase() === ".docx") {
      const mammoth: any = await import("mammoth");
      const r = await (mammoth.extractRawText ?? mammoth.default?.extractRawText)({ path: abs });
      return String(r?.value ?? "");
    }
    return fs.readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

/** What the index shows as the document's title: the folder's own name + the path inside it. */
export const folderTitle = (root: string, rel: string): string => `${path.basename(root)}/${rel}`;

/** The allowed folder a grep target is in (target resolved against cwd), or undefined. Never throws. */
export function folderForGrep(dataDir: string, target: string, cwd?: string): string | undefined {
  try {
    if (!foldersEnabled()) return undefined;
    const t = target.trim().match(/^"([^"]+)"|^'([^']+)'|^(\S+)/)?.slice(1).find(Boolean) ?? "";
    const tilde = t.replace(/^~(?=\/|$)/, os.homedir());
    const abs = path.isAbsolute(tilde) ? tilde : cwd ? path.resolve(cwd, tilde || ".") : "";
    return abs && fs.existsSync(abs) ? new FolderConsentStore(dataDir).folderFor(abs) : undefined;
  } catch {
    return undefined;
  }
}
