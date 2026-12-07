/// <reference types="bun-types" />
/**
 * Regression: the client must keep a lock on its session id.
 *
 * The backend proxies EVERY session the connection owns down one socket (a
 * thread switch resumes the new session without closing the old), so a pane
 * can receive `session/update` for a session it is not showing. Before the
 * lock, `AcpClientV2.handleNotification` forwarded all of them: a foreign
 * session's chunks painted into the visible thread and a foreign idle settled
 * the local prompt waiter — "the session switched mid-turn with zero
 * notification". These tests drive the real client over a fake transport and
 * demand that only the bound session's updates land.
 */
import { describe, expect, it } from "bun:test";
import { AcpClientV2 } from "../../../aui/acp/src/AcpClientV2";
import type { AcpWebSocketLike } from "../../../aui/acp/src/AcpClient";
import type { AcpSessionUpdate } from "../../../aui/acp/src/types";

type Frame = { id?: number | string; method?: string; params?: any; result?: any };

/** A WebSocket that answers the client's lifecycle requests and lets the test
 * inject arbitrary `session/update` notifications. */
class FakeWs implements AcpWebSocketLike {
  onopen: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event?: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;
  requests: Frame[] = [];

  send(data: string): void {
    const frame = JSON.parse(data) as Frame;
    if (frame.id === undefined || !frame.method) return; // notification from client
    this.requests.push(frame);
    const respond = (result: any) =>
      this.deliver({ id: frame.id, result });
    switch (frame.method) {
      case "initialize":
        return respond({
          protocolVersion: 2,
          info: { name: "fake", version: "0" },
          capabilities: { session: { prompt: {}, mcp: { http: {} }, delete: {} } },
        });
      case "session/new":
        return respond({ sessionId: "mine", configOptions: [] });
      case "session/resume": {
        // The agent streams the replay BEFORE it answers the resume.
        this.notify(frame.params.sessionId, {
          sessionUpdate: "agent_message_chunk",
          messageId: "replay",
          content: { type: "text", text: `replay-of-${frame.params.sessionId}` },
        });
        return respond({ configOptions: [] });
      }
      case "session/prompt":
        return respond({ messageId: "m1" });
      case "session/list":
        return respond({ sessions: [] });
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
  notify(sessionId: string, update: AcpSessionUpdate): void {
    this.deliver({ method: "session/update", params: { sessionId, update } });
  }
}

const chunk = (text: string, messageId = "m1"): AcpSessionUpdate => ({
  sessionUpdate: "agent_message_chunk",
  messageId,
  content: { type: "text", text },
});
const idle = (stopReason = "end_turn"): AcpSessionUpdate => ({
  sessionUpdate: "state_update",
  state: "idle",
  stopReason,
} as AcpSessionUpdate);

async function connectedClient(): Promise<{ client: AcpClientV2; ws: FakeWs }> {
  const ws = new FakeWs();
  const client = new AcpClientV2({
    url: "ws://fake",
    cwd: "/",
    webSocketFactory: () => ws,
  });
  const connecting = client.connect();
  ws.open();
  await connecting;
  await client.ensureSession(); // mints "mine"
  return { client, ws };
}

describe("AcpClientV2 session-id lock", () => {
  it("delivers the bound session's updates and drops a foreign session's", async () => {
    const { client, ws } = await connectedClient();
    const seen: { sessionId: string; update: AcpSessionUpdate }[] = [];
    client.subscribeSessionUpdate((sessionId, update) => seen.push({ sessionId, update }));

    ws.notify("mine", chunk("hello"));
    ws.notify("other", chunk("INTRUDER"));
    ws.notify("mine", chunk(" world"));

    expect(seen.map((s) => s.sessionId)).toEqual(["mine", "mine"]);
    const text = seen
      .map((s) => (s.update as any).content?.text ?? "")
      .join("");
    expect(text).toBe("hello world");
    expect(text).not.toContain("INTRUDER");
    client.dispose();
  });

  it("a foreign idle does not settle the bound session's prompt", async () => {
    const { client, ws } = await connectedClient();
    const turn = client.prompt([{ type: "text", text: "go" }]);
    let settled: string | undefined;
    void turn.then((reason) => {
      settled = reason;
    });
    // The prompt waiter is registered before session/prompt goes on the wire;
    // wait for that frame so the foreign idle below lands on a live waiter.
    const deadline = Date.now() + 2000;
    while (!ws.requests.some((f) => f.method === "session/prompt")) {
      if (Date.now() > deadline) throw new Error("prompt never sent");
      await new Promise((r) => setTimeout(r, 5));
    }

    // A different session going idle must not end this turn.
    ws.notify("other", idle("end_turn"));
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBeUndefined();

    // The bound session's idle is the real turn boundary.
    ws.notify("mine", idle("end_turn"));
    expect(await turn).toBe("end_turn");
    client.dispose();
  });

  it("loadSession accepts the target's replay but still rejects foreign frames", async () => {
    const { client, ws } = await connectedClient();
    const seen: { sessionId: string; update: AcpSessionUpdate }[] = [];
    client.subscribeSessionUpdate((sessionId, update) => seen.push({ sessionId, update }));

    // FakeWs streams a replay for the resume target before answering; a foreign
    // frame injected in the same window must still be dropped.
    const loading = client.loadSession("target");
    ws.notify("other", chunk("INTRUDER"));
    await loading;

    expect(client.sessionId).toBe("target");
    expect(seen.some((s) => s.sessionId === "target")).toBe(true);
    expect(seen.some((s) => s.sessionId === "other")).toBe(false);
    const replayText = seen
      .filter((s) => s.sessionId === "target")
      .map((s) => (s.update as any).content?.text ?? "")
      .join("");
    expect(replayText).toContain("replay-of-target");
    client.dispose();
  });
});
