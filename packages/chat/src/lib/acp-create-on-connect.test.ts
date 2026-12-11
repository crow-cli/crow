/// <reference types="bun-types" />
/**
 * createOnConnect: picking an agent server must mint a session as part of
 * connecting, so the session's configOptions (model selector) exist BEFORE
 * the first prompt — otherwise every first message goes to the default model.
 * Drives the real controller + AcpClientV2 over a fake transport.
 */
import { describe, expect, it } from "bun:test";
import { AcpThreadController } from "../../../aui/acp/src/AcpThreadController";
import { AcpClientV2 } from "../../../aui/acp/src/AcpClientV2";
import type { AcpWebSocketLike } from "../../../aui/acp/src/AcpClient";

type Frame = { id?: number | string; method?: string; params?: any; result?: any };

class FakeWs implements AcpWebSocketLike {
  onopen: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event?: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;
  requests: Frame[] = [];
  latest: string | undefined;

  send(data: string): void {
    const frame = JSON.parse(data) as Frame;
    if (frame.id === undefined || !frame.method) return;
    this.requests.push(frame);
    const respond = (result: any) => this.deliver({ id: frame.id, result });
    switch (frame.method) {
      case "initialize":
        return respond({
          protocolVersion: 2,
          info: { name: "fake", version: "0" },
          capabilities: { session: { prompt: {}, mcp: { http: {} } } },
        });
      case "session/new":
        return respond({
          sessionId: "minted",
          configOptions: [
            { configId: "model", name: "Model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "m1" }] },
          ],
        });
      case "session/resume":
        return respond({ configOptions: [] });
      case "session/list":
        return respond({ sessions: this.latest ? [{ sessionId: this.latest, title: "old" }] : [] });
      default:
        return respond({});
    }
  }
  close(): void {}
  open(): void {
    this.onopen?.();
  }
  deliver(frame: Frame): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

async function loadedController(options: { createOnConnect?: boolean; restoreOnConnect?: boolean; latest?: string }) {
  const ws = new FakeWs();
  ws.latest = options.latest;
  const client = new AcpClientV2({ url: "ws://fake", cwd: "/", webSocketFactory: () => ws });
  const controller = new AcpThreadController({
    client,
    createOnConnect: options.createOnConnect,
    restoreOnConnect: options.restoreOnConnect,
  });
  const loading = controller.load();
  ws.open();
  await loading;
  return { controller, client, ws };
}

describe("AcpThreadController createOnConnect", () => {
  it("mints a session on connect and exposes its config options", async () => {
    const { controller, client, ws } = await loadedController({ createOnConnect: true });
    expect(ws.requests.some((f) => f.method === "session/new")).toBe(true);
    expect(controller.getState().sessionId).toBe("minted");
    expect(client.configOptions?.some((o) => o.id === "model")).toBe(true);
    await controller.dispose();
    client.dispose();
  });

  it("stays lazy when neither flag is set (no session/new on load)", async () => {
    const { controller, client, ws } = await loadedController({});
    expect(ws.requests.some((f) => f.method === "session/new")).toBe(false);
    expect(controller.getState().sessionId).toBeUndefined();
    await controller.dispose();
    client.dispose();
  });

  it("restoreOnConnect wins: resumes the latest instead of minting", async () => {
    const { controller, client, ws } = await loadedController({ createOnConnect: true, restoreOnConnect: true, latest: "old-session" });
    expect(ws.requests.some((f) => f.method === "session/resume")).toBe(true);
    expect(ws.requests.some((f) => f.method === "session/new")).toBe(false);
    expect(controller.getState().sessionId).toBe("old-session");
    await controller.dispose();
    client.dispose();
  });

  it("a delegation switch racing the mint never leaves a stray session", async () => {
    const ws = new FakeWs();
    const client = new AcpClientV2({ url: "ws://fake", cwd: "/", webSocketFactory: () => ws });
    const controller = new AcpThreadController({ client, createOnConnect: true });
    const loading = controller.load();
    ws.open();
    // Switch races the mint; the switch lock serializes them. Whichever wins,
    // the pane must end on the carried session and no mint may land after it.
    const switching = controller.switchToThread("carried");
    await Promise.all([loading, switching]);
    expect(controller.getState().sessionId).toBe("carried");
    const methods = ws.requests.filter((f) => f.method === "session/new" || f.method === "session/resume").map((f) => f.method);
    expect(methods.lastIndexOf("session/resume")).toBe(methods.length - 1);
    expect(methods.filter((m) => m === "session/new").length).toBeLessThanOrEqual(1);
    await controller.dispose();
    client.dispose();
  });
});
