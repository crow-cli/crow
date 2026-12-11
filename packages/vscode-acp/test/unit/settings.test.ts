import { describe, test, expect, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  loadSettings, resolveHarnesses, defaultHarnessId, selectedHarness, mcpServers,
  patchSettings, addHarness, updateHarness, removeHarness, setDefaultHarness, watchSettings, validateHarness,
} from "../../src/settings.js";

/**
 * settings.json is shared with the Rust TUI; these tests pin the semantics
 * mirrored from crates/crow-client/src/harness.rs and app/settings_io.rs:
 * defaultHarness with legacy activeHarness fallback, malformed entries
 * skipped, patch-preserve writes, quarantine instead of silent replacement.
 */

const dirs: string[] = [];
function tmpSettings(content?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crow-settings-"));
  dirs.push(dir);
  const file = path.join(dir, "settings.json");
  if (content !== undefined) fs.writeFileSync(file, content);
  return file;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const CROW = JSON.stringify({
  harnesses: [
    { id: "crow-cli", label: "crow-cli", command: "/bin/crow-cli", args: ["acp"], env: {} },
    { id: "crow-cli-v2", label: "crow-cli (ACP v2)", command: "/bin/crow-cli", args: ["acp2"], env: { K: "v" } },
  ],
  defaultHarness: "crow-cli-v2",
  theme: "catppuccin-macchiato",
  customKey: 7,
});

describe("resolution", () => {
  test("absent or unreadable file resolves to empty settings", () => {
    const file = tmpSettings();
    expect(loadSettings(file)).toEqual({});
    expect(resolveHarnesses(loadSettings(file))).toEqual([]);
    expect(selectedHarness(loadSettings(file))).toBeUndefined();
  });

  test("harnesses resolve in file order with label fallback and env pairs", () => {
    const settings = loadSettings(tmpSettings(CROW));
    const all = resolveHarnesses(settings);
    expect(all.map((e) => e.id)).toEqual(["crow-cli", "crow-cli-v2"]);
    expect(all[1].env).toEqual({ K: "v" });
    const noLabel = resolveHarnesses({ harnesses: [{ id: "x", command: "/bin/x" }] });
    expect(noLabel[0].label).toBe("x");
    expect(noLabel[0].args).toEqual([]);
  });

  test("malformed entries are skipped, never fatal", () => {
    const settings = {
      harnesses: [
        { id: "", command: "/bin/a" },
        { id: "no-command" },
        { command: "/bin/no-id" },
        "junk",
        { id: "ok", command: "/bin/ok", args: ["--flag", 3, "tail"] },
        { id: "ok", command: "/bin/duplicate" },
      ],
    };
    const all = resolveHarnesses(settings);
    expect(all.map((e) => e.id)).toEqual(["ok"]);
    expect(all[0].args).toEqual(["--flag", "tail"]);
    expect(all[0].command).toBe("/bin/ok");
  });

  test("endpoint entries are offered without a command", () => {
    const all = resolveHarnesses({ harnesses: [{ id: "remote", endpoint: "ws://host:2771/acp" }] });
    expect(all[0].endpoint).toBe("ws://host:2771/acp");
    expect(all[0].command).toBe("");
  });

  test("defaultHarness wins; activeHarness only while defaultHarness is absent", () => {
    expect(defaultHarnessId({ defaultHarness: "a", activeHarness: "b" })).toBe("a");
    expect(defaultHarnessId({ activeHarness: "b" })).toBe("b");
    expect(defaultHarnessId({ defaultHarness: null, activeHarness: "b" })).toBeUndefined();
    expect(defaultHarnessId({})).toBeUndefined();
  });

  test("selectedHarness follows the default id", () => {
    const settings = loadSettings(tmpSettings(CROW));
    expect(selectedHarness(settings)?.id).toBe("crow-cli-v2");
    expect(selectedHarness({ ...settings, defaultHarness: "gone" })).toBeUndefined();
  });

  test("npx offline pins are dropped like the TUI drops them", () => {
    const all = resolveHarnesses({ harnesses: [{ id: "n", command: "/usr/bin/npx", args: ["--yes", "-y", "pkg", "--prefer-offline"] }] });
    expect(all[0].args).toEqual(["-y", "pkg"]);
  });

  test("mcpServers passes through untouched; absent key is undefined", () => {
    const supply = { "crow-mcp": { transport: "stdio", command: "crow-cli", args: ["mcp2"] } };
    expect(mcpServers({ mcpServers: supply })).toEqual(supply);
    expect(mcpServers({})).toBeUndefined();
    expect(mcpServers({ mcpServers: [1] })).toBeUndefined();
  });
});

describe("writing", () => {
  test("patch preserves unknown keys and writes valid JSON", () => {
    const file = tmpSettings(CROW);
    patchSettings(file, (doc) => { doc.theme = "iceberg"; });
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(saved.theme).toBe("iceberg");
    expect(saved.customKey).toBe(7);
    expect(saved.harnesses.length).toBe(2);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["settings.json"]);
  });

  test("addHarness appends and rejects duplicate ids without touching the file", () => {
    const file = tmpSettings(CROW);
    const added = addHarness(file, { id: "research", label: "research", command: "/bin/py", args: ["orch.py"], env: { A: "b" } });
    expect(added.id).toBe("research");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(saved.harnesses.map((h: any) => h.id)).toEqual(["crow-cli", "crow-cli-v2", "research"]);
    expect(saved.defaultHarness).toBe("crow-cli-v2");
    const before = fs.readFileSync(file, "utf8");
    expect(() => addHarness(file, { id: "research", command: "/bin/other" })).toThrow(/already exists/);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  test("validateHarness demands id and command-or-endpoint", () => {
    expect(() => validateHarness({ id: "x" })).toThrow();
    expect(() => validateHarness({ command: "/bin/x" })).toThrow();
    expect(validateHarness({ id: "x", command: "/bin/x" }).id).toBe("x");
    expect(validateHarness({ id: "x", endpoint: "ws://h/acp" }).id).toBe("x");
  });

  test("setDefaultHarness points the default and keeps everything else", () => {
    const file = tmpSettings(CROW);
    setDefaultHarness(file, "crow-cli");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(saved.defaultHarness).toBe("crow-cli");
    expect(saved.customKey).toBe(7);
  });

  test("updateHarness replaces in place, keeps order and unknown keys", () => {
    const file = tmpSettings(CROW);
    const updated = updateHarness(file, "crow-cli", { id: "crow-cli", label: "Renamed", command: "/bin/new", args: ["acp2", "--flag"], env: { A: "1" } });
    expect(updated.label).toBe("Renamed");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(saved.harnesses.map((h: any) => h.id)).toEqual(["crow-cli", "crow-cli-v2"]);
    expect(saved.harnesses[0]).toEqual({ id: "crow-cli", label: "Renamed", command: "/bin/new", args: ["acp2", "--flag"], env: { A: "1" } });
    expect(saved.harnesses[1].env).toEqual({ K: "v" });
    expect(saved.defaultHarness).toBe("crow-cli-v2");
    expect(saved.customKey).toBe(7);
    expect(resolveHarnesses(loadSettings(file))[0].protocol).toBe(2);
  });

  test("updateHarness refuses a missing id or an id change, file untouched", () => {
    const file = tmpSettings(CROW);
    const before = fs.readFileSync(file, "utf8");
    expect(() => updateHarness(file, "ghost", { id: "ghost", command: "/bin/x" })).toThrow(/not found/);
    expect(() => updateHarness(file, "crow-cli", { id: "other", command: "/bin/x" })).toThrow(/cannot change/);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  test("removeHarness drops the entry and falls the default back to the first remaining", () => {
    const file = tmpSettings(CROW);
    removeHarness(file, "crow-cli-v2");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(saved.harnesses.map((h: any) => h.id)).toEqual(["crow-cli"]);
    expect(saved.defaultHarness).toBe("crow-cli");
    expect(saved.customKey).toBe(7);
  });

  test("removing the last harness nulls the default; legacy activeHarness is cleaned", () => {
    const file = tmpSettings(JSON.stringify({
      harnesses: [{ id: "only", command: "/bin/x" }],
      defaultHarness: "only", activeHarness: "only",
    }));
    removeHarness(file, "only");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(saved.harnesses).toEqual([]);
    expect(saved.defaultHarness).toBeNull();
    expect(saved.activeHarness).toBeUndefined();
    expect(defaultHarnessId(saved)).toBeUndefined();
  });

  test("removeHarness on a missing id throws and leaves the file alone", () => {
    const file = tmpSettings(CROW);
    const before = fs.readFileSync(file, "utf8");
    expect(() => removeHarness(file, "ghost")).toThrow(/not found/);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  test("a corrupt non-empty file is quarantined, not silently replaced", () => {
    const file = tmpSettings("{not json");
    setDefaultHarness(file, "x");
    const dir = path.dirname(file);
    const quarantined = fs.readdirSync(dir).filter((n) => n.startsWith("settings.json.corrupt-"));
    expect(quarantined.length).toBe(1);
    expect(fs.readFileSync(path.join(dir, quarantined[0]), "utf8")).toBe("{not json");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).defaultHarness).toBe("x");
  });

  test("a valid non-object document is quarantined too", () => {
    const file = tmpSettings("[1,2,3]");
    setDefaultHarness(file, "x");
    expect(fs.readdirSync(path.dirname(file)).some((n) => n.includes(".corrupt-"))).toBe(true);
  });

  test("absent directory is created on write", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crow-settings-"));
    dirs.push(dir);
    const file = path.join(dir, "nested", "settings.json");
    setDefaultHarness(file, "x");
    expect(JSON.parse(fs.readFileSync(file, "utf8")).defaultHarness).toBe("x");
  });
});

describe("watching", () => {
  test("atomic replacement fires the watcher", async () => {
    const file = tmpSettings(CROW);
    let fired = 0;
    const stop = watchSettings(file, () => { fired++; });
    try {
      setDefaultHarness(file, "crow-cli");
      await new Promise((r) => setTimeout(r, 200));
      expect(fired).toBeGreaterThan(0);
    } finally {
      stop();
    }
  });
});
