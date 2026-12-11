import { chromium, type Frame } from "playwright";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { WebSocket } from "ws";
import { startStubAgent } from "../../web/dev/stub-agent";
import { pickHarness } from "./picker";

// Error turns in the real product: a normal turn through the default stdio
// harness, then a failed turn through an EXTERNAL endpoint harness (the stub
// emits crow-cli's exact failed-turn shape: running -> "agent error: …" ->
// idle stopReason error). The stub harness is appended to the server's
// CROW_HOME settings.json LIVE — the open window's picker must offer it
// without a developer refresh.
const CROW_HOME = process.env.CROW_E2E_HOME ?? "/tmp/crow-e2e-home";
const SETTINGS = `${CROW_HOME}/settings.json`;
const WS = `/tmp/crow-error-bubble-${Date.now()}`;
mkdirSync(WS, { recursive: true });
const browser = await chromium.launch({ channel: "chromium" });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const log = (...a: unknown[]) => console.log("[error-bubble]", ...a);
async function chatFrame(timeoutMs = 90000): Promise<Frame> {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) {
    for (const f of page.frames()) {
      if (f === page.mainFrame()) continue;
      try { if (await f.locator("textarea").first().isVisible()) return f; } catch {}
    }
    await page.waitForTimeout(1000);
  }
  throw new Error("no chat frame");
}
async function proxy(frame: Frame): Promise<any> {
  const settings = await frame.evaluate(() => JSON.parse(document.getElementById("crow-acp-settings")!.textContent!));
  const u = new URL(settings.endpoint);
  u.hostname = "127.0.0.1";
  return await new Promise<any>((res, rej) => {
    const ws = new WebSocket(u.toString());
    const t = setTimeout(() => { ws.terminate(); rej(new Error("status timeout")); }, 5000);
    ws.on("open", () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "_crow/backend/status" })));
    ws.on("message", (d) => { clearTimeout(t); const m = JSON.parse(d.toString()); ws.close(); res(m.result); });
    ws.on("error", (e) => { clearTimeout(t); rej(e); });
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
async function trust() {
  await page.waitForSelector(".monaco-workbench", { timeout: 60000 });
  const manage = page.locator("a:has-text('Manage')").first();
  if (await manage.waitFor({ timeout: 8000 }).then(() => true).catch(() => false)) {
    await manage.click();
    const trust = page.getByText("Trust", { exact: true }).first();
    await trust.waitFor({ timeout: 15000 });
    await trust.click();
    await page.waitForTimeout(4000);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(800);
  }
}
async function turnEnd(frame: Frame, want: string, harnessId?: string, timeoutMs = 180000): Promise<any> {
  const dl = Date.now() + timeoutMs;
  for (;;) {
    const st = await proxy(frame);
    const s = (st.sessions as any[]).find((x) =>
      x.state === "idle" && x.stopReason === want && (!harnessId || x.harnessId === harnessId));
    if (s) return s;
    if (Date.now() > dl) throw new Error(`turn never reached idle(${want}); last=` + JSON.stringify(st.sessions));
    await page.waitForTimeout(1500);
  }
}
const patchSettings = (fn: (doc: any) => void) => {
  const doc = JSON.parse(readFileSync(SETTINGS, "utf8"));
  fn(doc);
  writeFileSync(SETTINGS, JSON.stringify(doc, null, 2) + "\n");
};

await page.goto(`http://127.0.0.1:8088/?folder=${WS}`, { waitUntil: "domcontentloaded" });
await trust();
await palette("Crow ACP: Open Sidebar");
const chat = await chatFrame();
const st = await proxy(chat);
log("agents:", JSON.stringify(st.agents));
const agent = st.agents[0];
if (!agent?.running) throw new Error("default harness child not running");
const cmdline = execSync(`cat /proc/${agent.pid}/cmdline`).toString().replace(/\0/g, " ");
log("harness cmdline:", cmdline);
if (!cmdline.includes("crow-cli") || !cmdline.includes("acp2")) throw new Error("harness child is not crow-cli acp2");
await chat.locator("textarea").first().fill("Reply with exactly: spin-ok. Do not call any tools; reply directly.");
await chat.locator("textarea").first().press("Enter");
await turnEnd(chat, "end_turn");
await chat.locator('[data-role="assistant"]').getByText("spin-ok", { exact: false }).first().waitFor({ timeout: 30000 });
log("NORMAL TURN OK in real webview");
await page.screenshot({ path: "/tmp/error_bubble_normal.png" });

// Error turn through an EXTERNAL endpoint harness appended to settings.json
// live: the open window's next picker must list it without any reload.
const stub = startStubAgent({ port: 0, delay: 10, quiet: true });
patchSettings((doc) => {
  doc.harnesses = [...(doc.harnesses ?? []), { id: "error-stub", label: "Error stub", command: "", args: [], env: {}, endpoint: stub.url, protocol: 2 }];
});
await palette("Crow ACP: Open Chat");
const errPane = await pickHarness(page, "Error stub");
log("live settings: picker offered the freshly appended endpoint harness");
await errPane.locator("textarea").first().fill("hello from the spin");
await errPane.locator("textarea").first().press("Enter");
await turnEnd(errPane, "end_turn", "error-stub");
const sid = stub.snapshot().at(-1)!.sessionId;
stub.fail(sid, "provider exploded: 404 Model not exist");
log("error turn injected on", sid);
await turnEnd(errPane, "error", "error-stub");
const bubble = errPane.locator(".aui-message-error-root");
await bubble.waitFor({ timeout: 30000 });
const btxt = await bubble.textContent();
log("ERROR BUBBLE TEXT:", btxt);
if (!btxt || !btxt.includes("provider exploded")) throw new Error("bubble missing error text");
const copy = bubble.getByRole("button", { name: "Copy error" });
await copy.waitFor({ timeout: 10000 });
log("COPY BUTTON PRESENT in real webview");
await page.screenshot({ path: "/tmp/error_bubble_error.png" });

// leave settings.json as we found it
patchSettings((doc) => { doc.harnesses = (doc.harnesses ?? []).filter((h: any) => h.id !== "error-stub"); });
stub.stop();
log("ALL REAL-PRODUCT CHECKS PASS");
await browser.close();
process.exit(0);
