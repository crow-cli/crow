import { describe, test, expect, afterEach } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { HarnessSettings } from "./harness-settings";
import type { HarnessInfo, NewHarness } from "./harness-picker";

/**
 * The settings surface: a view of settings.json's harnesses with add / edit /
 * delete / set-default. Every mutation must leave through the callbacks (the
 * extension owns the file); delete is two-step so a stray click never drops a
 * recipe. Real component + real Button against happy-dom — no mocks.
 */
const DOM_GLOBALS = [
  "window", "document", "navigator", "HTMLElement", "HTMLInputElement",
  "HTMLTextAreaElement", "Element", "Node", "Text", "Comment", "DocumentFragment",
  "SVGElement", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
  "MutationObserver", "Event", "CustomEvent", "FocusEvent", "KeyboardEvent",
  "MouseEvent", "PointerEvent", "InputEvent", "history", "location",
] as const;

const saved = new Map<string, unknown>();

function installDom() {
  const win = new HappyWindow({ url: "http://localhost/" });
  for (const key of DOM_GLOBALS) {
    if (!saved.has(key)) saved.set(key, (globalThis as any)[key]);
    const value = (win as any)[key];
    if (value !== undefined) (globalThis as any)[key] = value;
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  return win;
}

function restoreDom() {
  for (const [key, value] of saved) {
    if (value === undefined) delete (globalThis as any)[key];
    else (globalThis as any)[key] = value;
  }
  saved.clear();
}

const HARNESSES: HarnessInfo[] = [
  { id: "crow-v2", label: "Crow v2", command: "crow-cli", args: ["acp2", "--model", "m"], env: { K: "v" }, protocol: 2 },
  { id: "remote", label: "Remote", command: "", args: [], env: {}, endpoint: "ws://host:9000", protocol: 2 },
];

async function mount(overrides: Partial<Parameters<typeof HarnessSettings>[0]> = {}) {
  installDom();
  const { createRoot } = await import("react-dom/client");
  const { act } = await import("react");
  const doc = (globalThis as any).document;
  const calls: {
    close: number; add: NewHarness[]; update: [string, NewHarness][];
    remove: string[]; makeDefault: string[]; openFile: number;
  } = { close: 0, add: [], update: [], remove: [], makeDefault: [], openFile: 0 };
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container as any);
  const props = {
    harnesses: HARNESSES,
    defaultHarness: "crow-v2",
    onClose: () => calls.close++,
    onAdd: (h: NewHarness) => calls.add.push(h),
    onUpdate: (id: string, h: NewHarness) => calls.update.push([id, h]),
    onRemove: (id: string) => calls.remove.push(id),
    onMakeDefault: (id: string) => calls.makeDefault.push(id),
    onOpenFile: () => calls.openFile++,
    ...overrides,
  };
  await act(async () => root.render(<HarnessSettings {...props} />));
  return { doc, root, act, calls };
}

const setInput = async (act: any, el: any, value: string) => {
  const proto = el.tagName === "TEXTAREA"
    ? (globalThis as any).HTMLTextAreaElement.prototype
    : (globalThis as any).HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new (globalThis as any).Event("input", { bubbles: true }));
  });
};

const click = async (act: any, el: any) => {
  await act(async () => el.dispatchEvent(new (globalThis as any).MouseEvent("click", { bubbles: true })));
};

const byText = (doc: any, selector: string, text: string) =>
  [...doc.querySelectorAll(selector)].find((el: any) => el.textContent?.trim() === text);

const rowOf = (doc: any, label: string) =>
  [...doc.querySelectorAll("li")].find((el: any) => el.textContent?.includes(label));

afterEach(restoreDom);

describe("HarnessSettings", () => {
  test("lists harnesses with the default badge; close and open-file post through", async () => {
    const { doc, root, act, calls } = await mount();
    expect(doc.querySelector('[aria-label="Harness settings"]')).toBeTruthy();
    expect(doc.body.textContent).toContain("Crow v2");
    expect(doc.body.textContent).toContain("crow-cli acp2 --model m");
    expect(doc.body.textContent).toContain("ws://host:9000");
    expect(byText(doc, "span", "default")).toBeTruthy();
    await click(act, doc.querySelector('[aria-label="Close settings"]'));
    expect(calls.close).toBe(1);
    await click(act, byText(doc, "button", "Open settings.json"));
    expect(calls.openFile).toBe(1);
    await act(async () => root.unmount());
  });

  test("edit opens a prefilled form with a locked id; Save posts the parsed recipe", async () => {
    const { doc, root, act, calls } = await mount();
    await click(act, byText(doc, "li button", "Edit"));
    const inputs = doc.querySelectorAll("form input");
    expect(inputs[0].value).toBe("crow-v2");
    expect(inputs[0].disabled).toBe(true);
    expect(inputs[1].value).toBe("Crow v2");
    expect(inputs[2].value).toBe("crow-cli acp2 --model m");
    expect(doc.querySelector("form textarea").value).toBe("K=v");
    await setInput(act, inputs[2], "crow-cli acp2 --model other");
    await click(act, byText(doc, "form button", "Save"));
    expect(calls.update).toEqual([["crow-v2", {
      id: "crow-v2", label: "Crow v2", command: "crow-cli", args: ["acp2", "--model", "other"], env: { K: "v" },
    }]]);
    expect(doc.querySelector("form")).toBeNull();
    await act(async () => root.unmount());
  });

  test("delete is two-step: Delete alone never removes, Confirm delete does", async () => {
    const { doc, root, act, calls } = await mount();
    const row = rowOf(doc, "Remote");
    await click(act, byText(row, "button", "Delete"));
    expect(calls.remove).toEqual([]);
    await click(act, byText(row, "button", "Confirm delete"));
    expect(calls.remove).toEqual(["remote"]);
    await act(async () => root.unmount());
  });

  test("add form posts a new recipe; set-default posts for non-default rows", async () => {
    const { doc, root, act, calls } = await mount();
    await click(act, byText(doc, "button", "New harness"));
    const inputs = doc.querySelectorAll("form input");
    await setInput(act, inputs[0], "extra");
    await setInput(act, inputs[2], "crow-cli acp");
    await click(act, byText(doc, "form button", "Add harness"));
    expect(calls.add).toEqual([{ id: "extra", label: "extra", command: "crow-cli", args: ["acp"], env: {} }]);
    await click(act, byText(doc, "li button", "Set default"));
    expect(calls.makeDefault).toEqual(["remote"]);
    await act(async () => root.unmount());
  });

  test("a write failure from the extension surfaces as an alert", async () => {
    const { doc, root, act } = await mount({ error: "harness id already exists: extra" });
    expect(doc.querySelector('[role="alert"]')?.textContent).toContain("already exists");
    await act(async () => root.unmount());
  });
});
