import { chromium, type Frame } from "playwright";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { WebSocket } from "ws";
import { findPickerFrame, DEFAULT_LABEL } from "./picker";

// The UI-feedback sprint's proof, against the real product:
//  1. the SIDEBAR shows the top-of-pane harness selector (auto-launched default);
//  2. an editor pane mints eagerly on pick — model selector before any prompt;
//  3. the gear opens a real settings surface: add / edit / set-default / delete
//     round-trip settings.json, and the chat survives the visit (no remount);
//  4. the top selector switches harness — a fresh session on the new recipe;
//  5. deleting the selected harness falls the pane back to the picker.
const CROW_HOME = process.env.CROW_E2E_HOME ?? "/tmp/crow-e2e-home";
const SETTINGS = `${CROW_HOME}/settings.json`;
const CLI = "/home/thomas/.cargo/bin/uv --project /home/thomas/.agents/crow/src/crow-cli run crow-cli acp2 --model qwen4-max --no-default-tool";
const WORKSPACE = `/tmp/crow-harness-settings-${Date.now()}`;
mkdirSync(WORKSPACE, { recursive: true });
const browser = await chromium.launch({ channel: "chromium" });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
const log = (...a: unknown[]) => console.log("[harness-settings]", ...a);

async function backend(frame: Frame): Promise<any> {
  const settings = await frame.evaluate(() => JSON.parse(document.getElementById("crow-acp-settings")!.textContent!));
  const u = new URL(settings.endpoint); u.hostname = "127.0.0.1";
  return await new Promise<any>((resolve, reject) => {
    const ws = new WebSocket(u.toString());
    const t = setTimeout(() => { ws.terminate(); reject(new Error("backend status timeout")); }, 5000);
    ws.on("open", () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "_crow/backend/status" })));
    ws.on("message", (d) => { clearTimeout(t); const m = JSON.parse(d.toString()); ws.close(); resolve(m.result); });
    ws.on("error", (e) => { clearTimeout(t); reject(e); });
  });
}
async function palette(command: string) {
  await page.keyboard.press("Control+Shift+P");
  // sync on the widget, not a fixed sleep: under load the quick input can open
  // late, and typed text then leaks into the focused chat composer as a prompt
  await page.locator(".quick-input-widget").waitFor({ timeout: 10000 });
  await page.keyboard.type(command, { delay: 5 });
  await page.waitForTimeout(600);
  await page.keyboard.press("Enter");
}
async function waitTurn(frame: Frame, harnessId: string, want: string, timeoutMs = 180000): Promise<any> {
  const dl = Date.now() + timeoutMs;
  for (;;) {
    const st = await backend(frame);
    const s = (st.sessions as any[]).find((x) => x.harnessId === harnessId && x.state === "idle" && x.stopReason === "end_turn" && (x.lastAssistantMessage ?? "").includes(want));
    if (s) return s;
    if (Date.now() > dl) throw new Error(`turn never ended; sessions=` + JSON.stringify(st.sessions));
    await page.waitForTimeout(1500);
  }
}
const settingsDoc = () => JSON.parse(readFileSync(SETTINGS, "utf8"));
async function findFrameWith(selector: string, exclude: Frame[] = [], timeoutMs = 60000): Promise<Frame> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const f of page.frames()) {
      if (f === page.mainFrame() || exclude.includes(f)) continue;
      try { if (await f.locator(selector).first().isVisible()) return f; } catch {}
    }
    await page.waitForTimeout(1000);
  }
  throw new Error(`no frame with ${selector}`);
}

await page.goto(`http://127.0.0.1:8088/?folder=${WORKSPACE}`, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".monaco-workbench", { timeout: 60000 });
const manage = page.locator("a:has-text('Manage')").first();
if (await manage.waitFor({ timeout: 8000 }).then(() => true).catch(() => false)) {
  await manage.click();
  const trust = page.getByText("Trust", { exact: true }).first();
  await trust.waitFor({ timeout: 15000 });
  await trust.click();
  log("workspace trusted");
  await page.waitForTimeout(5000);
}

// 1. sidebar: auto-launched default, but the harness selector sits at the top
await palette("Crow ACP: Open Sidebar");
const sidebar = await findFrameWith('main[data-host="sidebar"]');
const sideSelect = sidebar.locator('select[aria-label="Harness"]');
await sideSelect.waitFor({ timeout: 90000 });
if ((await sideSelect.inputValue()) !== "crow-cli-v2") throw new Error("sidebar selector does not show the default harness");
await sidebar.locator('textarea[aria-label="Message input"]').waitFor({ timeout: 90000 });
log("sidebar shows the top harness selector on the auto-launched default");
await page.screenshot({ path: "/tmp/harness-settings-1-sidebar.png" });

// 2. editor pane: pick -> eager session + model selector + top selector
await palette("Crow ACP: Open Chat");
const pane = await findPickerFrame(page);
await pane.locator("li button").filter({ hasText: DEFAULT_LABEL }).first().click();
await pane.locator('textarea[aria-label="Message input"]').waitFor({ timeout: 90000 });
await pane.locator('[data-testid="model-selector"]').waitFor({ timeout: 30000 });
const paneSelect = pane.locator('select[aria-label="Harness"]');
await paneSelect.waitFor({ timeout: 15000 });
if ((await paneSelect.inputValue()) !== "crow-cli-v2") throw new Error("editor selector does not show the picked harness");
log("editor pane: eager session, model selector, top selector");

// a turn whose transcript must survive the settings visit
await pane.locator('textarea[aria-label="Message input"]').fill("Reply with exactly: settings-ok. Do not call any tools; reply directly.");
await pane.locator('textarea[aria-label="Message input"]').press("Enter");
const turn = await waitTurn(pane, "crow-cli-v2", "settings-ok");
await pane.locator('[data-role="assistant"]').getByText("settings-ok", { exact: false }).first().waitFor({ timeout: 30000 });
log("turn landed on", turn.sessionId);

// 3. gear -> settings panel; add a second harness (no launch)
await pane.locator('button[aria-label="Harness settings"]').click();
await pane.getByText("Stored in settings.json", { exact: false }).waitFor({ timeout: 15000 });
await pane.getByRole("button", { name: "New harness" }).click();
const addInputs = pane.locator('[aria-label="Harness settings"] form input');
await addInputs.nth(0).fill("switch-target");
await addInputs.nth(1).fill("Switch target");
await addInputs.nth(2).fill(CLI);
await pane.getByRole("button", { name: "Add harness" }).click();
await pane.locator('[aria-label="Harness settings"]').getByText("Switch target", { exact: false }).first().waitFor({ timeout: 15000 });
let stored = settingsDoc().harnesses.find((h: any) => h.id === "switch-target");
if (!stored || !stored.args.includes("acp2")) throw new Error("add did not write settings.json: " + JSON.stringify(stored));
log("settings panel added switch-target to settings.json");

// close: the chat (and its transcript) is exactly where we left it
await pane.locator('[aria-label="Close settings"]').click();
await pane.locator('[data-role="assistant"]').getByText("settings-ok", { exact: false }).first().waitFor({ timeout: 15000 });
if ((await backend(pane)).sessions.find((s: any) => s.sessionId === turn.sessionId) == null)
  throw new Error("settings visit killed the pane's session");
log("chat survived the settings visit");
await page.screenshot({ path: "/tmp/harness-settings-2-panel.png" });

// 4. top selector switches harness: fresh eager session on the new recipe
await paneSelect.selectOption("switch-target");
await pane.locator('[data-testid="model-selector"]').waitFor({ timeout: 90000 });
const st = await backend(pane);
const switched = (st.sessions as any[]).find((x) => x.harnessId === "switch-target");
if (!switched) throw new Error("switching harness did not mint a session on it: " + JSON.stringify(st.sessions));
if ((await paneSelect.inputValue()) !== "switch-target") throw new Error("selector did not follow the switch");
log("switched harness; fresh session", switched.sessionId, "on switch-target");

// 5. edit the label, set default, set it back — all through the panel
await pane.locator('button[aria-label="Harness settings"]').click();
await pane.getByText("Stored in settings.json", { exact: false }).waitFor({ timeout: 15000 });
const row = pane.locator('[aria-label="Harness settings"] li').filter({ hasText: "Switch target" });
await row.getByRole("button", { name: "Edit" }).click();
const editInputs = pane.locator('[aria-label="Harness settings"] form input');
if ((await editInputs.nth(0).inputValue()) !== "switch-target") throw new Error("edit form id not prefilled");
if (!(await editInputs.nth(0).isDisabled())) throw new Error("edit form id must be locked");
await editInputs.nth(1).fill("Renamed target");
await pane.getByRole("button", { name: "Save" }).click();
await pane.locator('[aria-label="Harness settings"]').getByText("Renamed target", { exact: false }).first().waitFor({ timeout: 15000 });
stored = settingsDoc().harnesses.find((h: any) => h.id === "switch-target");
if (stored.label !== "Renamed target") throw new Error("edit did not write settings.json: " + JSON.stringify(stored));
const renamedRow = pane.locator('[aria-label="Harness settings"] li').filter({ hasText: "Renamed target" });
await renamedRow.getByRole("button", { name: "Set default" }).click();
await page.waitForTimeout(1000);
if (settingsDoc().defaultHarness !== "switch-target") throw new Error("set-default did not write settings.json");
const v2row = pane.locator('[aria-label="Harness settings"] li').filter({ hasText: DEFAULT_LABEL });
await v2row.getByRole("button", { name: "Set default" }).click();
await page.waitForTimeout(1000);
if (settingsDoc().defaultHarness !== "crow-cli-v2") throw new Error("set-default back failed");
log("edit + set-default round-tripped settings.json");

// 6. delete (two-step) the selected harness; the pane falls back to the picker
await renamedRow.getByRole("button", { name: "Delete" }).click();
if (!settingsDoc().harnesses.some((h: any) => h.id === "switch-target"))
  throw new Error("first Delete click removed the harness without confirmation");
await renamedRow.getByRole("button", { name: "Confirm delete" }).click();
await page.waitForTimeout(1000);
if (settingsDoc().harnesses.some((h: any) => h.id === "switch-target"))
  throw new Error("confirm delete did not write settings.json");
await pane.locator('[aria-label="Close settings"]').click();
await pane.locator('[aria-label="Choose a harness"]').waitFor({ timeout: 15000 });
log("deleted the selected harness; pane fell back to the picker");
await page.screenshot({ path: "/tmp/harness-settings-3-deleted.png" });

// leave settings.json as we found it
const doc = settingsDoc();
doc.harnesses = doc.harnesses.filter((h: any) => h.id !== "switch-target");
doc.defaultHarness = "crow-cli-v2";
writeFileSync(SETTINGS, JSON.stringify(doc, null, 2) + "\n");
log("PAGEERRORS:", JSON.stringify(errors));
if (errors.length) throw new Error(`page errors: ${errors.join(" | ")}`);
await browser.close();
log("HARNESS-SETTINGS PASS");
