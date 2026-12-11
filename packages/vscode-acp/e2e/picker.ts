import type { Frame, Page } from "playwright";

// The harness-first gate: a fresh editor pane renders the picker (no textarea
// until a harness is picked), so frame finders keyed on the composer must be
// preceded by a pick. The sidebar auto-launches the default harness and never
// shows the picker unless settings.json has no harnesses at all.
export const DEFAULT_LABEL = "Crow CLI v2";

export async function findPickerFrame(page: Page, exclude: Frame[] = [], timeoutMs = 90000): Promise<Frame> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const f of page.frames()) {
      if (f === page.mainFrame() || exclude.includes(f)) continue;
      try {
        if (await f.locator('[aria-label="Choose a harness"]').first().isVisible()) return f;
      } catch {}
    }
    await page.waitForTimeout(1000);
  }
  throw new Error("no harness picker frame appeared");
}

/** Pick a harness by its label in the (first) picker pane; returns that frame. */
export async function pickHarness(page: Page, label = DEFAULT_LABEL, exclude: Frame[] = []): Promise<Frame> {
  const frame = await findPickerFrame(page, exclude);
  await frame.locator("li button").filter({ hasText: label }).first().click();
  await frame.locator('textarea[aria-label="Message input"]').waitFor({ timeout: 90000 });
  return frame;
}
