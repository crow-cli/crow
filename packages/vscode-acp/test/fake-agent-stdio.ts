import * as readline from "node:readline";

/**
 * A deterministic ACP v2 agent over STDIO (ndjson), the transport the backend
 * now spawns harnesses with. Same turn contract as the WS FakeAgent: prompt
 * acknowledges, states travel as session/update, park idles carry no
 * stopReason, cancel answers idle(cancelled). Test-only notifications drive
 * the edges a real agent leaves to the model:
 *   _test/finish {sessionId, stopReason?, text?}  — end a held turn
 *   _test/agentRequest {sessionId}                — ask the owner for permission
 *   _test/exit                                    — leave (respawn tests)
 * --auto-turn completes prompts without prodding.
 */
const autoTurn = process.argv.includes("--auto-turn");
let nextSession = 0;
let nextAgentReq = 0;
const held = new Set<string>();

function send(frame: unknown): void {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}
function update(sessionId: string, update: unknown): void {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}
function state(sessionId: string, state: string, stopReason?: string): void {
  update(sessionId, { sessionUpdate: "state_update", state, ...(stopReason ? { stopReason } : {}) });
}
function chunk(sessionId: string, text: string): void {
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id != null && msg.method == null) {
    // Response to an agent-originated request: publish it so tests can assert.
    send({ jsonrpc: "2.0", method: "_test/agentResponse", params: { id: msg.id, result: msg.result, error: msg.error } });
    return;
  }
  if (typeof msg.method !== "string") return;
  if (msg.id == null) {
    switch (msg.method) {
      case "session/cancel": {
        const sid = msg.params?.sessionId;
        if (held.has(sid)) {
          held.delete(sid);
          state(sid, "idle", "cancelled");
        }
        return;
      }
      case "_test/finish": {
        const { sessionId, stopReason, text } = msg.params ?? {};
        held.delete(sessionId);
        chunk(sessionId, text ?? "ok");
        state(sessionId, "idle", stopReason ?? "end_turn");
        return;
      }
      case "_test/agentRequest": {
        const id = `agent-req-${++nextAgentReq}`;
        send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: msg.params?.sessionId, options: [] } });
        return;
      }
      case "_test/exit":
        process.exit(0);
        return;
    }
    return;
  }
  const reply = (result: unknown) => send({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      reply({ protocolVersion: 2, agentInfo: { name: "fake-stdio", version: "0" }, agentCapabilities: {} });
      return;
    case "session/new":
      reply({ sessionId: `fake-${nextSession++}` });
      return;
    case "session/resume":
      reply({});
      state(msg.params.sessionId, "idle");
      return;
    case "session/prompt": {
      const sid = msg.params.sessionId;
      reply({ messageId: `m-${sid}` });
      state(sid, "running");
      if (autoTurn) {
        chunk(sid, "ok");
        state(sid, "idle", "end_turn");
      } else {
        held.add(sid);
      }
      return;
    }
    case "session/list":
      reply({ sessions: [] });
      return;
    case "session/close":
      reply({});
      return;
    default:
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } });
  }
});
