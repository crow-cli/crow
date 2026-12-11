import { chromium, type Frame } from "playwright";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { WebSocket } from "ws";
import { findPickerFrame, pickHarness, DEFAULT_LABEL } from "./picker";

// The sprint's core proof, against the real product (serve-web + full
// Chromium — the headless shell lies about postMessage):
//  1. a fresh editor pane shows the harness picker and creates NO session;
//  2. picking connects AND mints a session eagerly — the model selector is
//     visible BEFORE the first prompt, which round-trips through the child;
//  3. editing settings.json live reaches an OPEN picker (no developer refresh);
//  4. the create-harness form writes settings.json through the extension and
//     launches the new recipe.
const CROW_HOME = process.env.CROW_E2E_HOME ?? "/tmp/crow-e2e-home";
const SETTINGS = `${CROW_HOME}/settings.json`;
const CLI = "/home/thomas/.cargo/bin/uv --project /home/thomas/.agents/crow/src/crow-cli run crow-cli acp2 --model qwen4-max --no-default-tool";
const WORKSPACE = `/tmp/crow-harness-first-${Date.now()}`;
mkdirSync(WORKSPACE, { recursive: true });
const browser = await chromium.launch({ channel: "chromium" });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
const log = (...a: unknown[]) => console.log("[harness-first]", ...a);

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
const patchSettings = (fn: (doc: any) => void) => {
  const doc = JSON.parse(readFileSync(SETTINGS, "utf8"));
  fn(doc);
  writeFileSync(SETTINGS, JSON.stringify(doc, null, 2) + "\n");
};
const settingsDoc = () => JSON.parse(readFileSync(SETTINGS, "utf8"));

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

// 1. fresh editor pane -> picker, NO session
await palette("Crow ACP: Open Chat");
const picker = await findPickerFrame(page);
await picker.getByText(DEFAULT_LABEL, { exact: false }).first().waitFor({ timeout: 30000 });
const badge = await picker.getByText("default", { exact: true }).first().isVisible();
if (!badge) throw new Error("default badge missing on the default harness");
const st0 = await backend(picker);
if ((st0.sessions as any[]).length !== 0) throw new Error("opening a pane auto-created a session: " + JSON.stringify(st0.sessions));
log("picker shown; no session exists");
await page.screenshot({ path: "/tmp/harness-first-1-picker.png" });

// 2. pick -> connect + eager session/new: model selector BEFORE first prompt
await picker.locator("li button").filter({ hasText: DEFAULT_LABEL }).first().click();
await picker.locator('textarea[aria-label="Message input"]').waitFor({ timeout: 90000 });
await picker.locator('[data-testid="model-selector"]').waitFor({ timeout: 30000 });
const st1 = await backend(picker);
const minted = (st1.sessions as any[]).find((x) => x.harnessId === "crow-cli-v2");
if (!minted) throw new Error("picking a harness did not mint a session: " + JSON.stringify(st1.sessions));
log("harness launched; session", minted.sessionId, "minted eagerly; model selector visible");
await picker.locator("textarea").first().fill("Reply with exactly: picker-one. Do not call any tools; reply directly.");
await picker.locator("textarea").first().press("Enter");
const one = await waitTurn(picker, "crow-cli-v2", "picker-one");
if (one.sessionId !== minted.sessionId) throw new Error(`first prompt used a different session: ${one.sessionId} != ${minted.sessionId}`);
await picker.locator('[data-role="assistant"]').getByText("picker-one", { exact: false }).first().waitFor({ timeout: 30000 });
log("first prompt round-tripped on the pre-minted session", one.sessionId);
await page.screenshot({ path: "/tmp/harness-first-2-turn.png" });

// 3. open a SECOND pane (picker), then edit settings.json live: the open
// picker must list the new harness without any reload
await palette("Crow ACP: Open Chat");
const picker2 = await findPickerFrame(page, [picker]);
patchSettings((doc) => {
  doc.harnesses = [...doc.harnesses, { id: "live-extra", label: "Live extra", command: "/home/thomas/.cargo/bin/uv", args: CLI.split(" ").slice(1), env: {} }];
});
await picker2.getByText("Live extra", { exact: false }).first().waitFor({ timeout: 15000 });
log("settings.json edit reached the OPEN picker live");
await page.screenshot({ path: "/tmp/harness-first-3-live.png" });

// 4. create-harness form: extension writes settings.json, acks, pane launches.
// Bring the new pane's tab frontmost first — an inactive webview iframe can
// otherwise overlay the picker and intercept the click.
await page.locator(".tabs-container .tab").last().click();
await page.waitForTimeout(800);
await picker2.getByRole("button", { name: "New harness" }).click();
const inputs = picker2.locator("form input");
await inputs.nth(0).fill("form-made");
await inputs.nth(1).fill("Form made");
await inputs.nth(2).fill(CLI);
await picker2.getByRole("button", { name: "Create & launch" }).click();
// the form itself contains an env textarea — wait for the COMPOSER, which
// only mounts once the extension acks harness-added
await picker2.locator('textarea[aria-label="Message input"]').waitFor({ timeout: 30000 });
const stored = settingsDoc().harnesses.find((h: any) => h.id === "form-made");
if (!stored || stored.command !== "/home/thomas/.cargo/bin/uv" || !stored.args.includes("acp2"))
  throw new Error("form did not write the recipe to settings.json: " + JSON.stringify(stored));
log("form wrote settings.json and launched:", JSON.stringify(stored.args));
await picker2.locator("textarea").first().fill("Reply with exactly: form-ok. Do not call any tools; reply directly.");
await picker2.locator("textarea").first().press("Enter");
await waitTurn(picker2, "form-made", "form-ok");
await picker2.locator('[data-role="assistant"]').getByText("form-ok", { exact: false }).first().waitFor({ timeout: 30000 });
log("form-made harness round-tripped its own turn");
// pane 1 kept its transcript through all of it — no remount, no refresh
if (await picker.locator('[data-role="assistant"]').getByText("picker-one", { exact: false }).count() === 0)
  throw new Error("pane 1 lost its transcript during live settings updates");
await page.screenshot({ path: "/tmp/harness-first-4-form.png" });

// leave settings.json as we found it
patchSettings((doc) => { doc.harnesses = doc.harnesses.filter((h: any) => !["live-extra", "form-made"].includes(h.id)); });
log("PAGEERRORS:", JSON.stringify(errors));
if (errors.length) throw new Error(`page errors: ${errors.join(" | ")}`);
await browser.close();
log("HARNESS-FIRST PASS");
