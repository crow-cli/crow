import { describe, test, expect, afterEach } from "bun:test";
import * as net from "node:net";
import * as path from "node:path";
import { FakeAgent } from "../fake-agent.js";
import { TestClient, makeBackend, waitFor, sleep } from "../helpers.js";
import type { Backend } from "../../src/backend.js";

const FAKE_STDIO_PATH = path.join(import.meta.dir, "..", "fake-agent-stdio.ts");

function stdioHarness(id = "fake", args: string[] = []) {
  return { id, label: id, command: "bun", args: [FAKE_STDIO_PATH, ...args], env: {} };
}

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.reverse()) await c();
  cleanups = [];
});

async function setup(opts: { acceptDelayMs?: number; autoTurn?: boolean } = {}) {
  const agent = new FakeAgent(opts);
  await agent.listening();
  const { backend, logs, start } = makeBackend({ external: agent.url });
  const endpoint = await start();
  cleanups.push(async () => {
    backend.dispose();
    await agent.close();
  });
  return { agent, backend, logs, endpoint };
}

async function connect(endpoint: string): Promise<TestClient> {
  const client = new TestClient(endpoint);
  await client.opened();
  cleanups.push(() => client.close());
  return client;
}

async function newSession(client: TestClient, cwd = "/tmp/fake-cwd"): Promise<string> {
  const res = await client.request("session/new", { cwd, mcpServers: [] });
  return res.sessionId;
}

function ownerSocket(agent: FakeAgent): import("ws").WebSocket {
  expect(agent.sockets.size).toBe(1);
  return [...agent.sockets][0];
}

describe("proxy forwarding", () => {
  test("frames pass through verbatim both directions", async () => {
    const { agent, endpoint } = await setup();
    const client = await connect(endpoint);
    const params = { protocolVersion: 2, info: { name: "test", version: "0" } };
    const result = await client.request("initialize", params);
    expect(result.protocolVersion).toBe(2);
    const seen = agent.framesOf("initialize");
    expect(seen.length).toBe(1);
    expect(seen[0].frame.params).toEqual(params);
  });

  test("frames sent before the upstream opens are queued in order", async () => {
    const { agent, endpoint } = await setup({ acceptDelayMs: 200 });
    const client = await connect(endpoint);
    client.notify("session/cancel", { sessionId: "s1" });
    client.notify("session/cancel", { sessionId: "s2" });
    client.notify("session/cancel", { sessionId: "s3" });
    await waitFor(() => agent.framesOf("session/cancel").length === 3, "queued cancels to arrive");
    expect(agent.framesOf("session/cancel").map((r) => r.frame.params.sessionId)).toEqual(["s1", "s2", "s3"]);
  });

  test("harness death closes the webview connection", async () => {
    const { backend, start } = makeBackend({ harnesses: [stdioHarness()] });
    cleanups.push(() => backend.dispose());
    const endpoint = await start();
    const client = await connect(endpoint);
    await client.request("initialize", { protocolVersion: 2, info: { name: "t", version: "0" } });
    const pid = (backend.status().agents as any[])[0].pid as number;
    expect(pid).toBeGreaterThan(0);
    process.kill(pid, "SIGKILL");
    await waitFor(() => client.isClosed, "client close after harness death");
  });
});

describe("session observation", () => {
  test("session/new registers the session with cwd and idle state", async () => {
    const { endpoint } = await setup();
    const client = await connect(endpoint);
    const sessionId = await newSession(client, "/tmp/some-cwd");
    const status = await client.request("_crow/backend/status");
    expect(status.sessions).toEqual([
      expect.objectContaining({ sessionId, state: "idle", cwd: "/tmp/some-cwd" }),
    ]);
  });

  test("state_update drives the table; onSessionIdle fires only on work->idle", async () => {
    const { agent, backend, endpoint } = await setup();
    const client = await connect(endpoint);
    const sessionId = await newSession(client);
    await waitFor(() => agent.sockets.size === 1, "upstream socket");
    const sock = ownerSocket(agent);
    const idles: any[] = [];
    backend.onSessionIdle((info) => idles.push(info));

    agent.state(sock, sessionId, "running");
    await waitFor(() => (backend.status().sessions as any[])[0]?.state === "running", "running state");
    expect(idles.length).toBe(0);

    agent.state(sock, sessionId, "idle", "end_turn");
    await waitFor(() => idles.length === 1, "idle event");
    expect(idles[0]).toMatchObject({ sessionId, state: "idle", stopReason: "end_turn" });

    agent.state(sock, sessionId, "idle"); // park idle: no transition, no event
    await sleep(80);
    expect(idles.length).toBe(1);
  });

  test("two clients get independent sessions in one table", async () => {
    const { agent, endpoint } = await setup({ autoTurn: true });
    const a = await connect(endpoint);
    const b = await connect(endpoint);
    const s1 = await newSession(a, "/tmp/one");
    const s2 = await newSession(b, "/tmp/two");
    const result = await b.request("_crow/backend/prompt", { sessionId: s1, prompt: [{ type: "text", text: "go" }] });
    expect(result).toMatchObject({ stopReason: "end_turn" });
    const sessions = (await a.request("_crow/backend/status")).sessions as any[];
    expect(sessions.length).toBe(2);
    const byId = Object.fromEntries(sessions.map((s) => [s.sessionId, s]));
    expect(byId[s1]).toMatchObject({ state: "idle", stopReason: "end_turn", cwd: "/tmp/one" });
    expect(byId[s2]).toMatchObject({ state: "idle", cwd: "/tmp/two" });
    expect(byId[s2].stopReason).toBeUndefined();
  });
});

describe("backend extension methods", () => {
  test("status is answered by the backend, never forwarded to the agent", async () => {
    const { agent, endpoint } = await setup();
    const client = await connect(endpoint);
    const status = await client.request("_crow/backend/status");
    expect(status.proxy.endpoint).toBe(endpoint);
    expect((status.agents as any[])[0]).toMatchObject({ id: "external", command: agent.url });
    expect(agent.framesOf("_crow/backend/status").length).toBe(0);
  });

  test("unknown backend method is -32601", async () => {
    const { endpoint } = await setup();
    const client = await connect(endpoint);
    await expect(client.request("_crow/backend/nope")).rejects.toMatchObject({ code: -32601 });
  });

  test("agent-originated backend request is answered upstream, not shown to the webview", async () => {
    const { agent, endpoint } = await setup();
    const client = await connect(endpoint);
    await newSession(client);
    await waitFor(() => agent.sockets.size === 1, "upstream socket");
    const sock = ownerSocket(agent);
    agent.send(sock, { jsonrpc: "2.0", id: 999, method: "_crow/backend/status" });
    await waitFor(
      () => agent.received.some((r) => r.frame.id === 999 && r.frame.result),
      "backend answer to agent request",
    );
    const answer = agent.received.find((r) => r.frame.id === 999 && r.frame.result)!.frame;
    expect(answer.result.sessions.length).toBe(1);
    expect(client.frames.some((f) => f.id === 999 || f.method === "_crow/backend/status")).toBe(false);
  });
});

describe("prompt wrapper", () => {
  test("routes through the owning connection and settles on idle(end_turn)", async () => {
    const { agent, endpoint } = await setup();
    const owner = await connect(endpoint);
    const caller = await connect(endpoint);
    const sessionId = await newSession(owner);
    await waitFor(() => agent.sockets.size === 2, "both upstream sockets");

    const pending = caller.request("_crow/backend/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
    await waitFor(() => agent.framesOf("session/prompt").length === 1, "prompt at agent");
    const promptFrame = agent.framesOf("session/prompt")[0];
    const newFrame = agent.framesOf("session/new")[0];
    expect(promptFrame.conn).toBe(newFrame.conn); // routed via the owner, not the caller
    expect(String(promptFrame.frame.id).startsWith("crow-backend-")).toBe(true); // no id collision

    const sock = promptFrame.conn;
    agent.chunk(sock, sessionId, "hello");
    agent.state(sock, sessionId, "idle", "end_turn");
    expect(await pending).toMatchObject({ stopReason: "end_turn" });
    // the owning webview saw the whole turn
    const updates = owner.frames.filter((f) => f.method === "session/update" && f.params.sessionId === sessionId);
    expect(updates.map((u) => u.params.update.sessionUpdate)).toEqual(["state_update", "agent_message_chunk", "state_update"]);
    expect(updates[2].params.update.stopReason).toBe("end_turn");
  });

  test("park idle without stopReason does not settle a pending prompt", async () => {
    const { agent, endpoint } = await setup();
    const owner = await connect(endpoint);
    const caller = await connect(endpoint);
    const sessionId = await newSession(owner);
    let settled = false;
    const pending = caller.request("_crow/backend/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] }).then((v) => {
      settled = true;
      return v;
    });
    await waitFor(() => agent.framesOf("session/prompt").length === 1, "prompt at agent");
    const sock = agent.framesOf("session/prompt")[0].conn;
    agent.state(sock, sessionId, "idle"); // park
    await sleep(120);
    expect(settled).toBe(false);
    agent.state(sock, sessionId, "idle", "end_turn");
    expect(await pending).toMatchObject({ stopReason: "end_turn" });
  });

  test("orphaned session is resumed on the control connection with its cwd", async () => {
    const { agent, endpoint } = await setup({ autoTurn: true });
    const owner = await connect(endpoint);
    const sessionId = await newSession(owner, "/tmp/orphan-cwd");
    owner.close();
    await waitFor(() => agent.framesOf("session/new").length === 1 && agent.sockets.size === 0, "owner upstream gone");

    const caller = await connect(endpoint);
    const result = await caller.request("_crow/backend/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
    expect(result).toMatchObject({ stopReason: "end_turn" });

    const resumes = agent.framesOf("session/resume");
    expect(resumes.length).toBe(1);
    expect(resumes[0].frame.params).toMatchObject({ sessionId, cwd: "/tmp/orphan-cwd" });
    const controlSock = resumes[0].conn;
    // initialize, resume and prompt all happened on the one control connection
    expect(agent.framesOf("initialize").some((r) => r.conn === controlSock)).toBe(true);
    expect(agent.framesOf("session/prompt")[0].conn).toBe(controlSock);
  });

  test("prompt for an unknown session without cwd is -32602", async () => {
    const { endpoint } = await setup();
    const client = await connect(endpoint);
    await expect(
      client.request("_crow/backend/prompt", { sessionId: "ghost", prompt: [{ type: "text", text: "hi" }] }),
    ).rejects.toMatchObject({ code: -32602 });
  });
});

describe("cancel wrapper", () => {
  test("cancel reaches the owning connection and settles the turn cancelled", async () => {
    const { agent, endpoint } = await setup();
    const owner = await connect(endpoint);
    const caller = await connect(endpoint);
    const sessionId = await newSession(owner);
    const pending = caller.request("_crow/backend/prompt", { sessionId, prompt: [{ type: "text", text: "long work" }] });
    await waitFor(() => agent.framesOf("session/prompt").length === 1, "prompt at agent");

    const ack = await caller.request("_crow/backend/cancel", { sessionId });
    expect(ack).toEqual({});
    await waitFor(() => agent.framesOf("session/cancel").length === 1, "cancel at agent");
    const cancelFrame = agent.framesOf("session/cancel")[0];
    expect(cancelFrame.frame.id).toBeUndefined(); // notification, not request
    expect(cancelFrame.conn).toBe(agent.framesOf("session/new")[0].conn);
    expect(await pending).toMatchObject({ stopReason: "cancelled" });
  });

  test("cancel without a live connection is -32602", async () => {
    const { endpoint } = await setup();
    const client = await connect(endpoint);
    await expect(client.request("_crow/backend/cancel", { sessionId: "ghost" })).rejects.toMatchObject({ code: -32602 });
  });
});

describe("harness lifecycle (stdio)", () => {
  test("child spawns lazily on first connection and serves initialize", async () => {
    const { backend, start } = makeBackend({ harnesses: [stdioHarness()] });
    cleanups.push(() => backend.dispose());
    const endpoint = await start();
    expect((backend.status().agents as any[])[0].running).toBe(false); // nothing spawned yet
    const client = await connect(endpoint);
    const res = await client.request("initialize", { protocolVersion: 2, info: { name: "t", version: "0" } });
    expect(res.protocolVersion).toBe(2);
    const agent = (backend.status().agents as any[])[0];
    expect(agent.running).toBe(true);
    expect(agent.pid).toBeGreaterThan(0);
  });

  test("two panes share one child; colliding numeric ids stay independent", async () => {
    const { backend, start } = makeBackend({ harnesses: [stdioHarness()] });
    cleanups.push(() => backend.dispose());
    const endpoint = await start();
    const a = await connect(endpoint);
    const b = await connect(endpoint);
    // Both TestClients start their id counters at 1: the multiplexer must keep
    // the two id spaces apart on the one stdin pipe.
    const [ra, rb] = await Promise.all([
      a.request("initialize", { protocolVersion: 2, info: { name: "a", version: "0" } }),
      b.request("initialize", { protocolVersion: 2, info: { name: "b", version: "0" } }),
    ]);
    expect(ra.agentInfo.name).toBe("fake-stdio");
    expect(rb.agentInfo.name).toBe("fake-stdio");
    const sa = await newSession(a, "/tmp/a");
    const sb = await newSession(b, "/tmp/b");
    expect(sa).not.toBe(sb);
    const agents = backend.status().agents as any[];
    expect(agents.length).toBe(1);
    expect(agents[0].running).toBe(true);
  });

  test("session updates route only to the owning pane", async () => {
    const { backend, start } = makeBackend({ harnesses: [stdioHarness()] });
    cleanups.push(() => backend.dispose());
    const endpoint = await start();
    const a = await connect(endpoint);
    const b = await connect(endpoint);
    const sa = await newSession(a, "/tmp/a");
    await newSession(b, "/tmp/b");
    a.notify("_test/finish", { sessionId: sa, text: "for-a" });
    await waitFor(() => a.frames.some((f) => f.method === "session/update" && f.params.sessionId === sa && f.params.update.sessionUpdate === "agent_message_chunk"), "chunk at owner");
    expect(b.frames.some((f) => f.method === "session/update" && f.params.sessionId === sa)).toBe(false);
  });

  test("agent-originated requests reach the owner and the answer returns", async () => {
    const { backend, start } = makeBackend({ harnesses: [stdioHarness()] });
    cleanups.push(() => backend.dispose());
    const endpoint = await start();
    const a = await connect(endpoint);
    const b = await connect(endpoint);
    const sa = await newSession(a, "/tmp/a");
    await newSession(b, "/tmp/b");
    a.notify("_test/agentRequest", { sessionId: sa });
    await waitFor(() => a.frames.some((f) => f.method === "session/request_permission"), "permission at owner");
    const req = a.frames.find((f) => f.method === "session/request_permission");
    expect(b.frames.some((f) => f.method === "session/request_permission")).toBe(false);
    a.ws.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { outcome: "approved" } }));
    await waitFor(() => a.frames.some((f) => f.method === "_test/agentResponse" && f.params.result?.outcome === "approved"), "answer back at agent");
  });

  test("dispose kills the spawned child", async () => {
    const { backend, start } = makeBackend({ harnesses: [stdioHarness()] });
    const endpoint = await start();
    const client = await connect(endpoint);
    await client.request("initialize", { protocolVersion: 2, info: { name: "t", version: "0" } });
    const pid = (backend.status().agents as any[])[0].pid as number;
    backend.dispose();
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, "child process exit");
  });

  test("spawn failure closes the webview with the reason in the log", async () => {
    const { backend, logs, start } = makeBackend({
      harnesses: [{ id: "broken", label: "broken", command: "/nonexistent/crow-cli", args: [], env: {} }],
    });
    cleanups.push(() => backend.dispose());
    const endpoint = await start();
    const client = new TestClient(endpoint);
    cleanups.push(() => client.close());
    await waitFor(() => client.isClosed, "client close after spawn failure");
    await waitFor(() => logs.some((l) => l.includes("/nonexistent/crow-cli")), "spawn error logged");
  });

  test("a dead harness respawns on the next connection", async () => {
    const { backend, start } = makeBackend({ harnesses: [stdioHarness()] });
    cleanups.push(() => backend.dispose());
    const endpoint = await start();
    const first = await connect(endpoint);
    await first.request("initialize", { protocolVersion: 2, info: { name: "t", version: "0" } });
    const pid1 = (backend.status().agents as any[])[0].pid as number;
    process.kill(pid1, "SIGKILL");
    await waitFor(() => first.isClosed, "first client closed");
    const second = await connect(endpoint);
    const res = await second.request("initialize", { protocolVersion: 2, info: { name: "t", version: "0" } });
    expect(res.protocolVersion).toBe(2);
    const pid2 = (backend.status().agents as any[])[0].pid as number;
    expect(pid2).not.toBe(pid1);
  });

  test("two harnesses are isolated: one dies, the other keeps serving", async () => {
    const { backend, start } = makeBackend({ harnesses: [stdioHarness("one"), stdioHarness("two")] });
    cleanups.push(() => backend.dispose());
    const endpoint = await start();
    const a = new TestClient(`${endpoint}?harness=one`);
    await a.opened();
    cleanups.push(() => a.close());
    const b = new TestClient(`${endpoint}?harness=two`);
    await b.opened();
    cleanups.push(() => b.close());
    await a.request("initialize", { protocolVersion: 2, info: { name: "t", version: "0" } });
    await b.request("initialize", { protocolVersion: 2, info: { name: "t", version: "0" } });
    const agents = backend.status().agents as any[];
    const pidOne = agents.find((x) => x.id === "one").pid as number;
    process.kill(pidOne, "SIGKILL");
    await waitFor(() => a.isClosed, "pane on dead harness closed");
    expect(b.isClosed).toBe(false);
    const res = await b.request("session/new", { cwd: "/tmp/two", mcpServers: [] });
    expect(typeof res.sessionId).toBe("string");
  });

  test("unknown harness id falls back to the default", async () => {
    const { backend, start } = makeBackend({ harnesses: [stdioHarness("one"), stdioHarness("two")], defaultHarness: "two" });
    cleanups.push(() => backend.dispose());
    const endpoint = await start();
    const client = new TestClient(`${endpoint}?harness=ghost`);
    await client.opened();
    cleanups.push(() => client.close());
    await client.request("initialize", { protocolVersion: 2, info: { name: "t", version: "0" } });
    const agents = backend.status().agents as any[];
    expect(agents.find((x) => x.id === "two").running).toBe(true);
    expect(agents.find((x) => x.id === "one").running).toBe(false);
  });
});

describe("live settings reload", () => {
  const init = { protocolVersion: 2, info: { name: "t", version: "0" } };
  const pidOf = (backend: Backend, id: string) =>
    (backend.status().agents as any[]).find((x) => x.id === id)?.pid as number | undefined;

  test("a changed recipe disposes its child; the next connection respawns it", async () => {
    const { backend, start } = makeBackend({ harnesses: [stdioHarness("a"), stdioHarness("b")] });
    cleanups.push(() => backend.dispose());
    const endpoint = await start();
    const client = await connect(`${endpoint}?harness=a`);
    await client.request("initialize", init);
    const oldPid = pidOf(backend, "a");
    expect(oldPid).toBeGreaterThan(0);
    backend.setHarnesses([{ ...stdioHarness("a"), env: { CHANGED: "1" } }, stdioHarness("b")]);
    await waitFor(() => client.isClosed, "pane close after recipe change");
    expect(pidOf(backend, "a")).toBeUndefined();
    const client2 = await connect(`${endpoint}?harness=a`);
    await client2.request("initialize", init);
    const newPid = pidOf(backend, "a");
    expect(newPid).toBeGreaterThan(0);
    expect(newPid).not.toBe(oldPid);
  });

  test("an unchanged recipe keeps its running child and its panes", async () => {
    const { backend, start } = makeBackend({ harnesses: [stdioHarness("a")] });
    cleanups.push(() => backend.dispose());
    const endpoint = await start();
    const client = await connect(`${endpoint}?harness=a`);
    await client.request("initialize", init);
    const pid = pidOf(backend, "a");
    expect(pid).toBeGreaterThan(0);
    // Label is display-only: not part of the spawn recipe.
    backend.setHarnesses([{ ...stdioHarness("a"), label: "Renamed" }]);
    await sleep(150);
    expect(client.isClosed).toBe(false);
    expect(pidOf(backend, "a")).toBe(pid);
  });

  test("a removed harness closes its panes and disappears from status", async () => {
    const { backend, start } = makeBackend({ harnesses: [stdioHarness("a"), stdioHarness("b")] });
    cleanups.push(() => backend.dispose());
    const endpoint = await start();
    const client = await connect(`${endpoint}?harness=a`);
    await client.request("initialize", init);
    expect(pidOf(backend, "a")).toBeGreaterThan(0);
    backend.setHarnesses([stdioHarness("b")]);
    await waitFor(() => client.isClosed, "pane close after harness removal");
    expect((backend.status().agents as any[]).map((x) => x.id)).toEqual(["b"]);
  });
});

