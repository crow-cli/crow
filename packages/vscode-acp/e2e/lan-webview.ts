import { chromium, type Frame } from "playwright";

// Regression probe for the blank-webview-over-LAN bug: http on a non-loopback
// host is NOT a secure context (no crypto.subtle, no service worker), so the
// workbench must mount webviews without parentOriginHash (patch 08) and run
// them in no-service-worker mode (patch 09). Loopback e2e can never catch this.
const BASE = process.env.CROW_LAN_URL ?? "http://192.168.1.157:8088";
const browser = await chromium.launch({ channel: "chromium" });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
const errors: string[] = [];
const failed: string[] = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
page.on("pageerror", (e) => errors.push(String(e)));
page.on("response", (r) => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url()}`); });
const log = (...a: unknown[]) => console.log("[lan-webview]", ...a);

await page.goto(`${BASE}/?folder=/home/thomas/crow-playground`, { waitUntil: "domcontentloaded" });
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
await page.keyboard.press("Control+Shift+P");
await page.locator(".quick-input-widget").waitFor({ timeout: 10000 });
await page.keyboard.type("Crow ACP: Open Sidebar", { delay: 5 });
await page.waitForTimeout(600);
await page.keyboard.press("Enter");

let sidebar: Frame | undefined;
const deadline = Date.now() + 90000;
while (Date.now() < deadline && !sidebar) {
  for (const f of page.frames()) {
    if (f === page.mainFrame()) continue;
    try {
      if (await f.locator('select[aria-label="Harness"]').first().isVisible()) { sidebar = f; break; }
    } catch {}
  }
  if (!sidebar) await page.waitForTimeout(1000);
}
if (!sidebar) {
  await page.screenshot({ path: "/tmp/crow-lan-fail.png" });
  console.log("FRAMES:", page.frames().map((f) => f.url()).join("\n"));
  console.log("CONSOLE ERRORS:", errors.join("\n"));
  console.log("FAILED REQUESTS:", failed.join("\n"));
  throw new Error("sidebar webview never rendered the harness selector over LAN");
}
await sidebar.locator('textarea[aria-label="Message input"]').waitFor({ timeout: 90000 });
const options = await sidebar.locator('select[aria-label="Harness"] option').allTextContents();
log("sidebar rendered; harness options:", JSON.stringify(options));
// the session actions sit in the SAME webview row as the selector, and the
// native view/title toolbar no longer duplicates them
for (const label of ["New Session", "Switch Session", "Move to Editor", "Harness settings"]) {
  await sidebar.locator(`button[aria-label="${label}"]`).waitFor({ timeout: 5000 });
}
if (await page.locator('.part.sidebar a.action-label[aria-label="New Session"]').count() !== 0)
  throw new Error("native view/title toolbar still carries New Session");
log("toolbar actions present next to the selector; native toolbar clean");
await page.screenshot({ path: "/tmp/crow-lan-fixed.png" });
const subtle = errors.filter((e) => e.includes("crypto.subtle"));
if (subtle.length) throw new Error("crypto.subtle errors still present: " + subtle.join("; "));
log("console errors:", errors.length ? errors.join("\n") : "(none)");
log("failed requests:", failed.length ? failed.join("\n") : "(none)");
await browser.close();
log("PASS");
