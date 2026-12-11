import { describe, test, expect, afterEach } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { HarnessPicker, type HarnessInfo, type NewHarness } from "./harness-picker";

/**
 * The harness-first gate. A fresh pane must offer the settings.json harness
 * list and a create form BEFORE any ACP connection exists; the form's payload
 * is what the extension writes to settings.json, so its parsing (whitespace
 * command split, KEY=VALUE env lines) is the contract under test. The real
 * component and real Button render against happy-dom — no mocks.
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
  { id: "crow-v2", label: "Crow v2", command: "crow-cli", args: ["acp2", "--model", "m"], env: {}, protocol: 2 },
  { id: "remote", label: "Remote", command: "", args: [], env: {}, endpoint: "ws://host:9000", protocol: 2 },
];

async function mount(overrides: Partial<Parameters<typeof HarnessPicker>[0]> = {}) {
  installDom();
  const { createRoot } = await import("react-dom/client");
  const { act } = await import("react");
  const doc = (globalThis as any).document;
  const calls: { select: string[]; add: [NewHarness, boolean][]; makeDefault: string[]; settings: number } = {
    select: [], add: [], makeDefault: [], settings: 0,
  };
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container as any);
  const props = {
    harnesses: HARNESSES,
    defaultHarness: "crow-v2",
    onSelect: (id: string) => calls.select.push(id),
    onAdd: (h: NewHarness, makeDefault: boolean) => calls.add.push([h, makeDefault]),
    onMakeDefault: (id: string) => calls.makeDefault.push(id),
    onOpenSettings: () => calls.settings++,
    ...overrides,
  };
  await act(async () => root.render(<HarnessPicker {...props} />));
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

afterEach(restoreDom);

describe("HarnessPicker", () => {
  test("lists harnesses with command text and a default badge; clicking selects", async () => {
    const { doc, root, act, calls } = await mount();
    expect(doc.body.textContent).toContain("Crow v2");
    expect(doc.body.textContent).toContain("crow-cli acp2 --model m");
    expect(doc.body.textContent).toContain("ws://host:9000");
    expect(byText(doc, "span", "default")).toBeTruthy();
    await click(act, byText(doc, "button", "Crow v2default") ?? doc.querySelector("li button"));
    expect(calls.select).toEqual(["crow-v2"]);
    await act(async () => root.unmount());
  });

  test("create form splits the command on whitespace and parses KEY=VALUE env lines", async () => {
    const { doc, root, act, calls } = await mount();
    await click(act, byText(doc, "button", "New harness"));
    const inputs = doc.querySelectorAll("form input");
    await setInput(act, inputs[0], "my-harness");
    await setInput(act, inputs[1], "My Harness");
    await setInput(act, inputs[2], "  crow-cli   acp2 --model  m ");
    await setInput(act, doc.querySelector("form textarea"), "API_KEY=abc=123\n\nEMPTY=");
    await click(act, doc.querySelector('form input[type="checkbox"]'));
    await click(act, byText(doc, "form button", "Create & launch"));
    expect(calls.add).toEqual([[
      { id: "my-harness", label: "My Harness", command: "crow-cli", args: ["acp2", "--model", "m"], env: { API_KEY: "abc=123", EMPTY: "" } },
      true,
    ]]);
    await act(async () => root.unmount());
  });

  test("invalid env line and missing command surface errors, not a submit", async () => {
    const { doc, root, act, calls } = await mount();
    await click(act, byText(doc, "button", "New harness"));
    const inputs = doc.querySelectorAll("form input");
    await setInput(act, inputs[0], "x");
    await click(act, byText(doc, "form button", "Create & launch"));
    expect(doc.querySelector('[role="alert"]')?.textContent).toContain("command is required");
    await setInput(act, inputs[2], "crow-cli acp2");
    await setInput(act, doc.querySelector("form textarea"), "not-a-pair");
    await click(act, byText(doc, "form button", "Create & launch"));
    expect(doc.querySelector('[role="alert"]')?.textContent).toContain("KEY=VALUE");
    expect(calls.add).toEqual([]);
    await act(async () => root.unmount());
  });

  test("extension add failure shows the error; set-default and settings actions post through", async () => {
    const { doc, root, act, calls } = await mount({ error: "harness id already exists: crow-v2" });
    expect(doc.querySelector('[role="alert"]')?.textContent).toContain("already exists");
    await click(act, byText(doc, "button", "Set default"));
    expect(calls.makeDefault).toEqual(["remote"]);
    await click(act, byText(doc, "button", "Edit settings.json"));
    expect(calls.settings).toBe(1);
    await act(async () => root.unmount());
  });
});
