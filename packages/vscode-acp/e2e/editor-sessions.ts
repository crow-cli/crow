import { chromium, type Frame } from "playwright";
import { WebSocket } from "ws";
import { mkdirSync } from "node:fs";
import { pickHarness } from "./picker";

// A unique workspace per run: session lists are per-cwd, so a fresh folder
// guarantees no persisted history can masquerade as this run's turns.
// Harness recipes live in the server's CROW_HOME settings.json (single source
// of truth); the workspace only needs to exist and be trusted.
const WORKSPACE = `/tmp/crow-ide-editor-${Date.now()}`;
mkdirSync(WORKSPACE, { recursive: true });
const IDE_URL = `http://127.0.0.1:8088/?folder=${WORKSPACE}`;
const browser = await chromium.launch({ channel: "chromium" });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(String(e)));
const log = (...a: unknown[]) => console.log("[editor-e2e]", ...a);

async function findChatFrame(timeoutMs = 90000): Promise<Frame> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const f of page.frames()) {
      if (f === page.mainFrame()) continue;
      try {
        if (await f.locator("textarea").first().isVisible()) return f;
      } catch {}
    }
    await page.waitForTimeout(1000);
  }
  throw new Error("no chat frame with a textarea");
}

async function backend(frame: Frame): Promise<{ port: number; status: any }> {
  const settings = await frame.evaluate(() =>
    JSON.parse(document.getElementById("crow-acp-settings")!.textContent!));
  const port = Number(new URL(settings.endpoint).port);
  return await new Promise<any>((resolve, reject) => {
    const u = new URL(settings.endpoint); u.hostname = "127.0.0.1";
    const ws = new WebSocket(u.toString());
    const timer = setTimeout(() => { ws.terminate(); reject(new Error("backend status timeout")); }, 5000);
    ws.on("open", () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "_crow/backend/status" })));
    ws.on("message", (d) => {
      clearTimeout(timer);
      try { const msg = JSON.parse(d.toString()); ws.close(); resolve({ port, status: msg.result }); }
      catch (e) { ws.close(); reject(e); }
    });
    ws.on("error", (e) => { clearTimeout(timer); reject(e); });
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

async function waitTurnEnd(frame: Frame, timeoutMs = 180000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { status } = await backend(frame);
    const sess = (status.sessions as any[]).find((s) => s.state === "idle" && s.stopReason === "end_turn");
    if (sess) return sess;
    if (Date.now() > deadline) throw new Error("turn never ended");
    await page.waitForTimeout(1500);
  }
}

await page.goto(IDE_URL, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".monaco-workbench", { timeout: 60000 });
const manage = page.locator("a:has-text('Manage')").first();
const banner = await manage.waitFor({ timeout: 8000 }).then(() => true).catch(() => false);
if (banner) {
  await manage.click();
  const trust = page.getByText("Trust", { exact: true }).first();
  await trust.waitFor({ timeout: 15000 });
  await trust.click();
  log("workspace trusted");
  await page.waitForTimeout(5000);
}

// 1. open the EDITOR pane chat (no sidebar in this test)
await palette("Crow ACP: Open Chat");
await pickHarness(page);
const chat = await findChatFrame();
log("editor chat frame found");
await page.waitForTimeout(3000);
const { port } = await backend(chat);
log("backend on port", port);
await page.screenshot({ path: "/tmp/editor-1-open.png" });

// the pane's top toolbar must carry the session actions next to the selector
const newBtn = chat.locator('button[aria-label="New Session"]');
const switchBtn = chat.locator('button[aria-label="Switch Session"]');
await newBtn.waitFor({ timeout: 15000 });
await switchBtn.waitFor({ timeout: 15000 });
log("editor toolbar shows New Session + Switch Session buttons");

// 2. first turn in the pane's own client
await chat.locator("textarea").first().fill("Reply with exactly: editor-one. Do not call any tools; reply directly.");
await chat.locator("textarea").first().press("Enter");
const one = await waitTurnEnd(chat);
log("session one:", one.sessionId, one.lastAssistantMessage);
await chat.locator('[data-role="assistant"]').getByText("editor-one", { exact: false }).first().waitFor({ timeout: 30000 });
await page.screenshot({ path: "/tmp/editor-2-first-turn.png" });

// 3. NEW SESSION via the toolbar button
const idsBefore = ((await backend(chat)).status.sessions as any[]).map((s) => s.sessionId);
await newBtn.click();
await page.waitForTimeout(3000);
const st2 = await backend(chat);
const ids2 = (st2.status.sessions as any[]).map((s) => s.sessionId);
const freshIds = ids2.filter((id) => !idsBefore.includes(id));
if (freshIds.length !== 1) throw new Error(`expected exactly one new session, got ${JSON.stringify(freshIds)}`);
const twoId = freshIds[0];
log("new session minted in the pane:", twoId);
await chat.locator("textarea").first().fill("Reply with exactly: editor-two. Do not call any tools; reply directly.");
await chat.locator("textarea").first().press("Enter");
const deadline2 = Date.now() + 180000;
let two: any;
for (;;) {
  const { status } = await backend(chat);
  two = (status.sessions as any[]).find((s) => s.sessionId === twoId && s.state === "idle" && s.stopReason === "end_turn");
  if (two) break;
  if (Date.now() > deadline2) throw new Error("session two turn never ended");
  await page.waitForTimeout(1500);
}
log("session two replied:", two.lastAssistantMessage);
await chat.locator('[data-role="assistant"]').getByText("editor-two", { exact: false }).first().waitFor({ timeout: 30000 });
await page.screenshot({ path: "/tmp/editor-3-new-session.png" });

// 4. LOAD PREVIOUS SESSION via the toolbar history button -> quick pick
await switchBtn.click();
const pick = page.locator(".quick-input-widget");
await pick.waitFor({ timeout: 15000 });
const row = pick.locator(".monaco-list-row", { hasText: one.sessionId }).first();
await row.waitFor({ timeout: 15000 });
log("quick pick lists the previous session");
await page.screenshot({ path: "/tmp/editor-4-picker.png" });
await row.click();
await chat.locator('[data-role="user"]').getByText("Reply with exactly: editor-one", { exact: false }).first().waitFor({ timeout: 30000 });
const twoGone = await chat.locator('[data-role="user"]').getByText("Reply with exactly: editor-two", { exact: false }).count();
if (twoGone !== 0) throw new Error("pane still shows session two after switching to one");
log("pane loaded session one's transcript");
await page.screenshot({ path: "/tmp/editor-5-loaded.png" });

// 5. headed crow_prompt without sessionId opens ANOTHER visible pane with a
// clean single-turn transcript (fresh workspace, no persisted history)
// the backend's own MCP endpoint carries the serve-web gate token (?tkn=)
const mcpUrl = (await chat.evaluate(() => JSON.parse(document.getElementById("crow-acp-settings")!.textContent!).mcpEndpoint as string)).replace("localhost", "127.0.0.1");
const init = await fetch(mcpUrl, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "editor-e2e", version: "0" } } }),
});
const mcpSid = init.headers.get("mcp-session-id")!;
const res = await fetch(mcpUrl, {
  method: "POST", headers: { "content-type": "application/json", "mcp-session-id": mcpSid },
  body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "crow_prompt", arguments: { prompt: "Reply with exactly: pane-fresh. Do not call any tools; reply directly." } } }),
  signal: AbortSignal.timeout(180000),
});
const body = await res.json() as any;
if (body.result?.isError) throw new Error(`crow_prompt: ${body.result.content[0].text}`);
const fresh = JSON.parse(body.result.content[0].text);
log("fresh pane session:", JSON.stringify(fresh));
let paneFrame: Frame | undefined;
const paneDeadline = Date.now() + 30000;
while (Date.now() < paneDeadline && !paneFrame) {
  for (const f of page.frames()) {
    if (f === page.mainFrame() || f === chat) continue;
    try {
      if (await f.locator('[data-role="user"]').getByText("Reply with exactly: pane-fresh", { exact: false }).first().isVisible()) { paneFrame = f; break; }
    } catch {}
  }
  if (!paneFrame) await page.waitForTimeout(1000);
}
if (!paneFrame) throw new Error("no second visible pane for the fresh session");
await paneFrame.locator('[data-role="assistant"]').getByText("pane-fresh", { exact: false }).first().waitFor({ timeout: 60000 });
for (const strayText of ["editor-one", "editor-two"]) {
  const stray = await paneFrame.locator('[data-role="user"]').getByText(strayText, { exact: false }).count();
  if (stray !== 0) throw new Error(`fresh pane shows another session's history (${strayText})`);
}
log("second editor pane shows ONLY the fresh prompt + reply");
await page.screenshot({ path: "/tmp/editor-6-fresh-pane.png" });

log("PAGEERRORS:", JSON.stringify(errors));
if (errors.length) throw new Error(`page errors: ${errors.join(" | ")}`);
await browser.close();
log("EDITOR SESSIONS PASS");
