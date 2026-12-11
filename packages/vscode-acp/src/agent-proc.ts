import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as os from "node:os";
import * as readline from "node:readline";
import type { HarnessEntry } from "./settings.js";

/** The upstream side of a Conn: anything that carries JSON-RPC text frames.
 * ws.WebSocket satisfies this structurally; StdioLink implements it over a
 * shared harness child process. */
export type Upstream = {
  send(text: string): void;
  close(): void;
  on(event: string, cb: (...args: any[]) => void): void;
  once(event: string, cb: (...args: any[]) => void): void;
};

/**
 * One harness child process speaking ACP over stdio (ndjson JSON-RPC), shared
 * by every chat pane bound to that harness. The child is multi-tenant — one
 * agent, many sessions — so frames are multiplexed:
 *
 * - Downstream requests get their ids rewritten to `m<link>:<id>` (each
 *   webview runs its own numeric id counter; the pipe is one id space), and
 *   responses are restored to the original id before delivery.
 * - Agent-originated requests and session-scoped notifications route to the
 *   link whose connection owns the session (the Backend's owners map).
 * - Notifications without a session broadcast to every link.
 *
 * The child lives until dispose() or exit; an exit closes every link with a
 * reason, and the registry respawns on next demand. No ports, no readiness
 * race: requests queue in the stdin pipe while the agent imports.
 */
export class AgentProc {
  readonly child: ChildProcess;
  private readonly links = new Set<StdioLink>();
  private seq = 0;
  /** rewritten upstream id -> originating link + original id */
  private readonly pendingUp = new Map<string, { link: StdioLink; origId: unknown }>();
  /** agent-originated request id -> link it was delivered to */
  private readonly agentReqs = new Map<unknown, StdioLink>();
  /** session/resume (or v1 session/load) in flight: replay updates can arrive
   * before the response establishes ownership, so the resuming link is the
   * provisional owner until the response lands. */
  private readonly pendingResume = new Map<string, StdioLink>();
  private readonly resumeIds = new Map<string, string>();
  private exited = false;
  private spawnError?: Error;
  /** ACP v2 connections initialize exactly once — the backend owns that
   * handshake and answers every downstream initialize from the cache. */
  private readonly initResult: Promise<any>;
  private static readonly INIT_ID = "crow-proc-init";

  constructor(
    readonly harness: HarnessEntry,
    private readonly log: (line: string) => void,
    /** The link owning a session, from the Backend's owners map. */
    private readonly ownerOf: (sessionId: string) => StdioLink | undefined,
  ) {
    // The extension host's cwd can be a since-deleted directory; crow-cli
    // evaluates os.getcwd() at import. Spawn where existence is guaranteed.
    this.child = spawn(harness.command, harness.args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: os.homedir(),
      env: { ...process.env, ...harness.env },
    });
    this.child.once("error", (err) => {
      this.spawnError = err;
      this.log(`harness ${harness.id}: spawn error: ${err.message}`);
      this.initReject?.(err);
      for (const link of [...this.links]) link.fail(err);
    });
    this.child.stderr!.on("data", (d) => this.log(`[${harness.id}] ${d.toString().trimEnd()}`));
    const lines = readline.createInterface({ input: this.child.stdout! });
    lines.on("line", (line) => this.onAgentLine(line));
    this.child.once("exit", (code, signal) => {
      this.exited = true;
      this.log(`harness ${harness.id} exited (code=${code} signal=${signal})`);
      this.initReject?.(new Error(`harness ${harness.id} exited before initialize (code=${code})`));
      for (const link of [...this.links]) link.agentClosed();
    });
    this.log(`harness ${harness.id} spawned pid ${this.child.pid}: ${harness.command} ${harness.args.join(" ")}`);
    this.initResult = new Promise((resolve, reject) => {
      this.initResolve = resolve;
      this.initReject = reject;
    });
    // Keep the rejection handled even when no pane ever asks for initialize.
    this.initResult.catch(() => {});
    this.writeLine(JSON.stringify({
      jsonrpc: "2.0", id: AgentProc.INIT_ID, method: "initialize",
      params: { protocolVersion: harness.protocol, info: { name: "crow-backend", version: "0.1.0" } },
    }));
  }

  private initResolve!: (result: any) => void;
  private initReject!: (err: Error) => void;

  get running(): boolean {
    return !this.exited && this.spawnError == null && this.child.exitCode === null;
  }

  /** Bind a new downstream connection to this child. */
  attach(): StdioLink {
    if (!this.running) throw new Error(this.spawnError?.message ?? `harness ${this.harness.id} is not running`);
    const link = new StdioLink(this, ++this.seq);
    this.links.add(link);
    return link;
  }

  /** @internal */ detach(link: StdioLink): void {
    this.links.delete(link);
    for (const [id, p] of this.pendingUp) if (p.link === link) this.pendingUp.delete(id);
    for (const [id, l] of this.agentReqs) if (l === link) this.agentReqs.delete(id);
    for (const [sid, l] of this.pendingResume) if (l === link) this.pendingResume.delete(sid);
  }

  /** @internal Downstream frame: rewrite request ids, pass the rest. */
  fromLink(link: StdioLink, text: string): void {
    if (!this.running) throw new Error(`harness ${this.harness.id} is not running`);
    let msg: any;
    try { msg = JSON.parse(text); } catch { this.writeLine(text); return; }
    if (msg?.method === "initialize" && msg.id != null) {
      const id = msg.id;
      this.initResult.then(
        (result) => link.deliver(JSON.stringify({ jsonrpc: "2.0", id, result })),
        (err) => link.deliver(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: String(err?.message ?? err) } })),
      );
      return;
    }
    if (msg?.id != null && typeof msg.method === "string") {
      const upId = `m${link.seq}:${String(msg.id)}`;
      this.pendingUp.set(upId, { link, origId: msg.id });
      if ((msg.method === "session/resume" || msg.method === "session/load") && typeof msg.params?.sessionId === "string") {
        this.pendingResume.set(msg.params.sessionId, link);
        this.resumeIds.set(upId, msg.params.sessionId);
      }
      msg.id = upId;
      this.writeLine(JSON.stringify(msg));
      return;
    }
    if (msg?.id != null && msg.method == null) this.agentReqs.delete(msg.id);
    this.writeLine(text);
  }

  private writeLine(text: string): void {
    this.child.stdin!.write(text.endsWith("\n") ? text : `${text}\n`);
  }

  private onAgentLine(line: string): void {
    const text = line.trim();
    if (!text) return;
    let msg: any;
    try { msg = JSON.parse(text); } catch {
      this.log(`[${this.harness.id}] non-JSON stdout: ${text.slice(0, 200)}`);
      return;
    }
    if (msg?.id != null && msg.method == null) {
      if (msg.id === AgentProc.INIT_ID) {
        if (msg.error) this.initReject(new Error(msg.error.message ?? "initialize failed"));
        else this.initResolve(msg.result);
        return;
      }
      const p = this.pendingUp.get(msg.id);
      if (!p) {
        this.log(`harness ${this.harness.id}: response for unknown id ${JSON.stringify(msg.id)}`);
        return;
      }
      this.pendingUp.delete(msg.id);
      const resuming = this.resumeIds.get(msg.id);
      if (resuming != null) this.resumeIds.delete(msg.id);
      msg.id = p.origId;
      p.link.deliver(JSON.stringify(msg));
      // Ownership now lives in the Backend's owners map (observeAgent ran
      // synchronously during deliver); drop the provisional claim.
      if (resuming != null) this.pendingResume.delete(resuming);
      return;
    }
    if (msg?.id != null && typeof msg.method === "string") {
      const sessionId = msg.params?.sessionId;
      const link = typeof sessionId === "string" ? (this.pendingResume.get(sessionId) ?? this.ownerOf(sessionId)) : undefined;
      if (!link) {
        this.log(`harness ${this.harness.id}: ${msg.method} for unowned session ${sessionId} — rejecting`);
        this.writeLine(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `no owning connection for session ${sessionId}` } }));
        return;
      }
      this.agentReqs.set(msg.id, link);
      link.deliver(text);
      return;
    }
    if (typeof msg?.method === "string") {
      const sessionId = msg.params?.sessionId;
      if (typeof sessionId === "string") {
        (this.pendingResume.get(sessionId) ?? this.ownerOf(sessionId))?.deliver(text);
        return;
      }
      for (const link of this.links) link.deliver(text);
    }
  }

  dispose(): void {
    for (const link of [...this.links]) link.agentClosed();
    const child = this.child;
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      const force = setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 3000);
      force.unref();
    }
  }
}

/** One downstream connection's virtual upstream over the shared child. */
export class StdioLink extends EventEmitter implements Upstream {
  private closed = false;
  constructor(readonly proc: AgentProc, readonly seq: number) {
    super();
    // stdio has no handshake: the link is open the moment it exists.
    queueMicrotask(() => { if (!this.closed) this.emit("open"); });
  }

  send(text: string): void {
    this.proc.fromLink(this, text);
  }

  /** @internal A frame routed to this link by the multiplexer. */
  deliver(text: string): void {
    if (!this.closed) this.emit("message", text);
  }

  /** @internal The child exited: close like a dropped upstream socket. */
  agentClosed(): void {
    if (this.closed) return;
    this.closed = true;
    this.proc.detach(this);
    this.emit("close");
  }

  /** @internal Spawn failed before/while this link was attached. */
  fail(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.proc.detach(this);
    this.emit("error", err);
    this.emit("close");
  }

  /** Detach from the child; the child lives on for the other panes. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.proc.detach(this);
    this.emit("close");
  }
}
