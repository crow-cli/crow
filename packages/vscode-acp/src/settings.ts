import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * crow's settings.json — the single source of truth the extension shares with
 * the Rust TUI (crates/crow-client/src/harness.rs + app/settings_io.rs).
 * Harness recipes, the default harness, and the MCP tool supply live here;
 * VS Code settings carry only IDE-local values (the workspace cwd).
 *
 * Semantics mirrored from the TUI: `defaultHarness` names an entry, with the
 * legacy `activeHarness` honored only while `defaultHarness` is absent;
 * malformed entries are skipped, never fatal; every writer patches the parsed
 * document so unknown keys survive; writes are atomic (tmp + rename) and a
 * non-empty unparseable file is quarantined, never silently replaced.
 */

export type HarnessEntry = {
  id: string;
  label: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Proxy an existing daemon instead of spawning (extension-only extra). */
  endpoint?: string;
  /** ACP protocol version: explicit entry field, else inferred from args
   * (`acp2` -> 2, `acp` -> 1), else 2. */
  protocol: 1 | 2;
};

export function crowHome(): string {
  const explicit = process.env.CROW_HOME;
  if (explicit) return explicit;
  return path.join(os.homedir(), ".agents", "crow");
}

export function settingsPath(): string {
  return path.join(crowHome(), "settings.json");
}

/** The parsed document when it is an object, otherwise `{}`. Never throws. */
export function loadSettings(file = settingsPath()): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return {};
  }
  try {
    const doc = JSON.parse(text);
    return typeof doc === "object" && doc !== null && !Array.isArray(doc) ? doc : {};
  } catch {
    return {};
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function envPairs(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(value))
    if (key && typeof v === "string") out[key] = v;
  return out;
}

function isNpx(command: string): boolean {
  const base = path.basename(command).toLowerCase();
  return base === "npx" || base === "npx.cmd" || base === "npx.bat" || base === "npx.exe";
}

/** One usable entry, or undefined. An entry needs a non-empty id and either a
 * spawnable command or an endpoint to proxy; anything else is skipped so one
 * broken recipe never blanks the picker. */
function entry(raw: unknown): HarnessEntry | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const doc = raw as Record<string, unknown>;
  const id = typeof doc.id === "string" ? doc.id.trim() : "";
  if (!id) return undefined;
  const endpoint = typeof doc.endpoint === "string" ? doc.endpoint.trim() : "";
  const command = typeof doc.command === "string" ? doc.command.trim() : "";
  if (!command && !endpoint) return undefined;
  const label = typeof doc.label === "string" && doc.label.trim() ? doc.label.trim() : id;
  let args = strings(doc.args);
  // npx re-resolves the package per spawn; drop the host's offline pins the
  // same way the TUI does.
  if (isNpx(command)) args = args.filter((a) => a !== "--yes" && a !== "--prefer-offline");
  const declared = doc.protocol === 1 || doc.protocol === "1" ? 1 : doc.protocol === 2 || doc.protocol === "2" ? 2 : undefined;
  const protocol: 1 | 2 = declared ?? (args.includes("acp") && !args.includes("acp2") ? 1 : 2);
  return { id, label, command, args, env: envPairs(doc.env), protocol, ...(endpoint ? { endpoint } : {}) };
}

/** Every harness the file offers, in file order. */
export function resolveHarnesses(settings: Record<string, unknown>): HarnessEntry[] {
  const raw = Array.isArray(settings.harnesses) ? settings.harnesses : [];
  const out: HarnessEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const e = entry(item);
    if (e && !seen.has(e.id)) {
      seen.add(e.id);
      out.push(e);
    }
  }
  return out;
}

/** `defaultHarness` when a string, legacy `activeHarness` only while
 * `defaultHarness` is absent entirely (an explicit null selects nothing). */
export function defaultHarnessId(settings: Record<string, unknown>): string | undefined {
  if ("defaultHarness" in settings)
    return typeof settings.defaultHarness === "string" ? settings.defaultHarness : undefined;
  return typeof settings.activeHarness === "string" ? settings.activeHarness : undefined;
}

export function selectedHarness(settings: Record<string, unknown>): HarnessEntry | undefined {
  const id = defaultHarnessId(settings);
  if (id == null) return undefined;
  return resolveHarnesses(settings).find((e) => e.id === id);
}

/** The MCP tool supply, passed through untouched (the webview's parseMcpConfig
 * reads the JSON dict). Absent key = undefined, so callers can fall through to
 * crow-cli's own config.yaml supply. */
export function mcpServers(settings: Record<string, unknown>): Record<string, unknown> | undefined {
  const raw = settings.mcpServers;
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
}

// -- writing ----------------------------------------------------------------

/** A non-empty file that is not a JSON object is quarantined for manual
 * recovery (`settings.json.corrupt-<ts>`), never silently replaced. */
function quarantine(file: string): void {
  try {
    fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
  } catch {
    /* best effort */
  }
}

/** Patch the parsed document and write it back atomically. Unknown keys
 * survive; a crash or full disk never leaves a truncated settings.json. */
export function patchSettings(file: string, patch: (doc: Record<string, unknown>) => void): void {
  let doc: Record<string, unknown> = {};
  try {
    const text = fs.readFileSync(file, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) doc = parsed as Record<string, unknown>;
    else if (text.trim()) quarantine(file);
  } catch {
    /* absent file: start from {} */
  }
  patch(doc);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

/** Validate a new-harness recipe the way the picker form submits it. */
export function validateHarness(raw: unknown): HarnessEntry {
  const e = entry(raw);
  if (!e) throw new Error("a harness needs a non-empty id and a command (or an endpoint)");
  return e;
}

/** Append a harness, preserving every other key. Duplicate ids are an error,
 * not a silent replace — the picker offers edit-free append. */
export function addHarness(file: string, raw: unknown): HarnessEntry {
  const e = validateHarness(raw);
  patchSettings(file, (doc) => {
    const list = Array.isArray(doc.harnesses) ? doc.harnesses : [];
    if (list.some((item) => typeof item === "object" && item !== null && (item as any).id === e.id))
      throw new Error(`harness id already exists: ${e.id}`);
    const stored: Record<string, unknown> = { id: e.id, label: e.label, command: e.command, args: e.args, env: e.env };
    if (e.endpoint) stored.endpoint = e.endpoint;
    if ((raw as Record<string, unknown>).protocol != null) stored.protocol = e.protocol;
    doc.harnesses = [...list, stored];
  });
  return e;
}

/** Replace the entry `id` in place, preserving every other key and the file
 * order. The id itself is immutable — recipes are keyed by it everywhere
 * (sessions, children, the default). Missing id is an error. */
export function updateHarness(file: string, id: string, raw: unknown): HarnessEntry {
  const e = validateHarness(raw);
  if (e.id !== id) throw new Error(`harness id cannot change: ${id} -> ${e.id}`);
  patchSettings(file, (doc) => {
    const list = Array.isArray(doc.harnesses) ? doc.harnesses : [];
    const idx = list.findIndex((item) => typeof item === "object" && item !== null && (item as any).id === id);
    if (idx < 0) throw new Error(`harness not found: ${id}`);
    const stored: Record<string, unknown> = { id: e.id, label: e.label, command: e.command, args: e.args, env: e.env };
    if (e.endpoint) stored.endpoint = e.endpoint;
    if ((raw as Record<string, unknown>).protocol != null) stored.protocol = e.protocol;
    doc.harnesses = list.map((item, i) => (i === idx ? stored : item));
  });
  return e;
}

/** Drop the entry `id`. When it was the default, the default falls back to
 * the first remaining harness (null when none is left — selects nothing). */
export function removeHarness(file: string, id: string): void {
  patchSettings(file, (doc) => {
    const list = Array.isArray(doc.harnesses) ? doc.harnesses : [];
    const remaining = list.filter((item) => !(typeof item === "object" && item !== null && (item as any).id === id));
    if (remaining.length === list.length) throw new Error(`harness not found: ${id}`);
    doc.harnesses = remaining;
    if (doc.defaultHarness === id) {
      const first = remaining.find((item) => typeof item === "object" && item !== null && typeof (item as any).id === "string");
      doc.defaultHarness = first ? (first as any).id : null;
    }
    if (doc.activeHarness === id) delete doc.activeHarness;
  });
}

/** Point `defaultHarness` at `id`, preserving every other key. */
export function setDefaultHarness(file: string, id: string): void {
  patchSettings(file, (doc) => {
    doc.defaultHarness = id;
  });
}

/** Watch the settings file for changes (atomic renames included — the watch
 * is on the parent directory). Debounced; returns a stop function. */
export function watchSettings(file: string, onChange: () => void): () => void {
  const dir = path.dirname(file);
  const name = path.basename(file);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watcher: fs.FSWatcher;
  try {
    watcher = fs.watch(dir, (_event, filename) => {
      if (filename && filename !== name && !filename.startsWith(`${name}.`)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(onChange, 50);
    });
  } catch {
    return () => {};
  }
  return () => {
    if (timer) clearTimeout(timer);
    watcher.close();
  };
}
