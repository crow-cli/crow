import { randomUUID } from "node:crypto";
import * as net from "node:net";
import { watchPid, pidForPort, type PidWatcher } from "./pidfd.js";
import { attachMcp } from "./mcp.js";
import { AgentProc, StdioLink, type Upstream } from "./agent-proc.js";
import type { HarnessEntry } from "./settings.js";
import * as http from "node:http";
import { WebSocketServer, WebSocket } from "ws";

/** What the backend knows about one agent session, from state_update alone. */
export type SessionInfo = {
  sessionId: string;
  state: string;
  stopReason?: string;
  cwd?: string;
  /** The turn's final assistant text, published on idle with a stop reason. */
  lastAssistantMessage?: string;
  updatedAt: number;
};

export type BackendOptions = {
  log: (line: string) => void;
  /** Harness recipes from settings.json, in file order. */
  harnesses: HarnessEntry[];
  /** The id `defaultHarness` selects; absent means the first harness. */
  defaultHarness?: string;
  /** Visible-chat seam. When present, prompts are delivered through the
   * webview that owns the session (or a freshly opened editor pane) instead
   * of the headless control connection — every delegated turn is on screen. */
  clientBridge?: ClientBridge;
  /** Interface the ACP/MCP proxy listens on. Defaults to loopback. Set to
   * "0.0.0.0" when the chat webview runs on another machine (serve-web); the
   * proxy then requires its capability token on every request. */
  listenHost?: string;
};

export type ClientBridge = {
  /** Bind a visible chat client to the session, opening an editor pane when
   * no open window owns it. Omit sessionId to mint a fresh visible session.
   * Resolves with the sessionId once the client is attached, BEFORE any
   * prompt is sent, so the backend can register its turn waiter first. */
  attach(sessionId?: string): Promise<string>;
  /** Deliver the prompt through the attached client's own ACP connection —
   * the same path a typed message takes. */
  send(sessionId: string, prompt: unknown): Promise<void>;
};

class Emitter<T> {
  private listeners = new Set<(value: T) => void>();
  readonly event = (cb: (value: T) => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };
  fire(value: T): void {
    for (const cb of [...this.listeners]) cb(value);
  }
  dispose(): void {
    this.listeners.clear();
  }
}

class MethodError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

type Pending = { resolve: (value: any) => void; reject: (err: Error) => void };
type TurnWaiter = Pending & { cancel: () => void };

/**
 * One upstream agent connection, optionally paired with a downstream webview
 * socket. The upstream is either a stdio link multiplexed over a shared
 * harness child (AgentProc) or a WebSocket to an `endpoint` harness. Frames
 * pass through verbatim; the backend parses copies to track sessions.
 * Backend-originated requests use string ids (`crow-backend-N`) so they
 * cannot collide with the webview's numeric id counter, and their responses
 * are consumed here instead of reaching the webview.
 */
class Conn {
  private upOpen = false;
  private queue: string[] = [];
  readonly pending = new Map<string, Pending>();
  readonly pendingNew = new Map<number | string, string | undefined>();
  readonly pendingResume = new Map<number | string, string>();
  readonly pendingClose = new Map<number | string, string>();
  private nextId = 0;
  closed = false;
  readonly owned = new Set<string>();

  constructor(
    private readonly backend: Backend,
    readonly down: WebSocket | null,
    readonly up: Upstream,
    readonly harnessId: string,
  ) {
    up.on("open", () => {
      this.upOpen = true;
      for (const frame of this.queue) this.up.send(frame);
      this.queue.length = 0;
    });
    up.on("message", (data) => this.backend.onUpstreamFrame(this, data.toString()));
    up.on("close", () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error("connection closed"));
      this.pending.clear();
      this.backend.onConnClosed(this);
      this.down?.close(1011, "crow daemon connection closed");
    });
    up.on("error", (err) => {
      this.backend.log(`upstream error: ${err.message}`);
      if (this.down?.readyState === WebSocket.OPEN) this.down.close(1011, "crow daemon unreachable");
    });
    if (down) {
      down.on("message", (data) => this.backend.onDownstreamFrame(this, data.toString()));
      down.on("close", () => {
        this.backend.clients.delete(down);
        this.up.close();
      });
      down.on("error", () => this.up.close());
    }
  }

  opened(): Promise<void> {
    if (this.upOpen) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.up.once("open", resolve);
      this.up.once("error", reject);
    });
  }

  sendText(text: string): void {
    if (this.upOpen) this.up.send(text);
    else this.queue.push(text);
  }

  request(method: string, params: unknown): Promise<any> {
    const id = `crow-backend-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.sendText(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  notify(method: string, params: unknown): void {
    this.sendText(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  respond(id: number | string, result: unknown): void {
    this.up.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  respondError(id: number | string, code: number, message: string): void {
    this.up.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
  }
}

/**
 * The window's coordination backend and ACP client. Harness recipes come from
 * settings.json; each harness spawns one multi-tenant child process speaking
 * ACP over stdio (endpoint entries proxy a WebSocket instead). Every webview
 * connection is proxied through here, because ACP only sends session updates
 * to the owning connection — a backend off to the side would see nothing.
 *
 * Coordination rides extension methods, answered here in both directions:
 * `_crow/backend/status`, `_crow/backend/prompt` (a session/prompt wrapper
 * that settles on the turn's idle state_update) and `_crow/backend/cancel`
 * (session/cancel). Prompts route through the connection that owns the
 * session so its webview keeps seeing updates; orphaned sessions are resumed
 * on a backend-held control connection. The daemon lives and dies with the
 * window: dispose() kills it.
 */
export class Backend {
  /** One stdio child per harness, spawned lazily on first demand. */
  private readonly procs = new Map<string, AgentProc>();
  private readonly endpointWatchers = new Map<string, PidWatcher>();
  private readonly endpointState = new Map<string, { pid?: number; dead: boolean }>();
  private wss?: WebSocketServer;
  private httpServer?: http.Server;
  private proxyPort?: number;
  private readonly proxyToken = randomUUID();
  private readonly controls = new Map<string, Conn>();
  private readonly controlStarting = new Map<string, Promise<Conn>>();
  private starting?: Promise<string>;
  private disposed = false;
  readonly clients = new Set<WebSocket>();
  readonly conns = new Set<Conn>();
  private readonly owners = new Map<string, Conn>();
  private readonly sessions = new Map<string, SessionInfo>();
  /** Which harness a session belongs to, so resume/attach find its agent. */
  private readonly sessionHarness = new Map<string, string>();
  /** Per-session assistant text for the current turn. A new messageId starts
   * a new message; `running` clears it; idle(end_turn) publishes it. */
  private readonly transcripts = new Map<string, { messageId?: string; text: string }>();
  private loop?: { conductor: string; worker: string; cycles: number; workerCalledThisTurn: boolean };
  private readonly turnWaiters = new Map<string, TurnWaiter[]>();
  /** callee -> caller for async delegations awaiting a result delivery. */
  private readonly delegations = new Map<string, string>();
  /** caller -> queued delegation results, delivered one per caller idle. */
  private readonly outbox = new Map<string, { sessionId: string; stopReason: string; message: string }[]>();
  private readonly idle = new Emitter<SessionInfo>();
  /** Fires when a working session goes idle with a stop reason. */
  readonly onSessionIdle = this.idle.event;

  constructor(private readonly opts: BackendOptions) {}

  /** True when the proxy is exposed beyond loopback and gated by token. */
  private get gated(): boolean {
    return this.opts.listenHost != null && this.opts.listenHost !== "127.0.0.1";
  }

  get endpoint(): string | undefined {
    return this.proxyPort ? `ws://127.0.0.1:${this.proxyPort}/acp${this.gated ? `?tkn=${this.proxyToken}` : ""}` : undefined;
  }

  get mcpEndpoint(): string | undefined {
    return this.proxyPort ? `http://127.0.0.1:${this.proxyPort}/mcp${this.gated ? `?tkn=${this.proxyToken}` : ""}` : undefined;
  }

  /** The harness recipes, for the extension's injected settings blob. */
  get harnesses(): HarnessEntry[] {
    return this.opts.harnesses;
  }

  /** defaultHarness when it names a configured entry, else the first entry. */
  get defaultHarnessId(): string | undefined {
    const id = this.opts.defaultHarness;
    if (id && this.opts.harnesses.some((h) => h.id === id)) return id;
    return this.opts.harnesses[0]?.id;
  }

  /** Live settings reload: unchanged recipes keep their running children;
   * a changed or removed recipe disposes its child (links close, panes
   * reconnect) so the next connection really runs the edited command. */
  setHarnesses(harnesses: HarnessEntry[], defaultHarness?: string): void {
    const recipe = (h: HarnessEntry) => JSON.stringify([h.command, h.args, h.env, h.endpoint ?? null]);
    const next = new Map(harnesses.map((h) => [h.id, h]));
    for (const old of this.opts.harnesses) {
      const cur = next.get(old.id);
      if (cur && recipe(cur) === recipe(old)) continue;
      const proc = this.procs.get(old.id);
      if (proc) {
        proc.dispose();
        this.procs.delete(old.id);
      }
      this.endpointWatchers.get(old.id)?.stop();
      this.endpointWatchers.delete(old.id);
      this.endpointState.delete(old.id);
      for (const conn of this.conns)
        if (conn.harnessId === old.id) conn.down?.close(1011, cur ? "harness recipe changed" : "harness removed");
      this.log(`harness ${old.id} ${cur ? "recipe changed; child respawns on next connection" : "removed"}`);
    }
    this.opts.harnesses = harnesses;
    this.opts.defaultHarness = defaultHarness;
  }

  harnessOf(sessionId: string): string | undefined {
    return this.sessionHarness.get(sessionId);
  }

  start(): Promise<string> {
    this.starting ??= this.doStart().catch((err) => {
      this.starting = undefined;
      throw err;
    });
    return this.starting;
  }

  status(): Record<string, unknown> {
    return {
      agents: this.opts.harnesses.map((h) => {
        const proc = this.procs.get(h.id);
        return {
          id: h.id,
          label: h.label,
          command: h.endpoint ?? [h.command, ...h.args].join(" "),
          pid: h.endpoint ? this.endpointState.get(h.id)?.pid : proc?.child.pid,
          running: h.endpoint
            ? (this.endpointState.get(h.id)?.pid != null ? !this.endpointState.get(h.id)!.dead : undefined)
            : (proc?.running ?? false),
        };
      }),
      defaultHarness: this.defaultHarnessId,
      proxy: { port: this.proxyPort, endpoint: this.endpoint, mcp: this.mcpEndpoint, headed: this.opts.clientBridge != null },
      control: { connected: [...this.controls.values()].some((c) => !c.closed) },
      sessions: [...this.sessions.values()].map((s) => ({ ...s, harnessId: this.sessionHarness.get(s.sessionId) })),
      loop: this.loopStatus(),
    };
  }

  private async doStart(): Promise<string> {
    const httpServer = http.createServer();
    const tokenOk = (url: string | undefined) =>
      new URL(url ?? "/", "http://proxy").searchParams.get("tkn") === this.proxyToken;
    attachMcp(httpServer, this, "/mcp", this.gated ? (req) => tokenOk(req.url) : undefined);
    const wss = new WebSocketServer({
      server: httpServer,
      path: "/acp",
      verifyClient: this.gated ? (info: { req: http.IncomingMessage }) => tokenOk(info.req.url) : undefined,
    });
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(0, this.opts.listenHost ?? "127.0.0.1", resolve);
    });
    if (this.disposed) {
      httpServer.close();
      throw new Error("backend disposed during startup");
    }
    this.httpServer = httpServer;
    this.wss = wss;
    this.proxyPort = (httpServer.address() as net.AddressInfo).port;
    wss.on("connection", (down, req) => {
      this.clients.add(down);
      const url = new URL(req.url ?? "/", "http://proxy");
      const requested = url.searchParams.get("harness") ?? undefined;
      void this.bind(down, requested).catch((err) => {
        this.log(`bind failed: ${err.message}`);
        down.close(1011, String(err.message).slice(0, 120));
      });
    });
    this.log(`proxy listening on ${this.endpoint} (harnesses: ${this.opts.harnesses.map((h) => h.id).join(", ") || "none"})`);
    return this.endpoint!;
  }

  /** Bind a downstream socket (or a headless control conn) to a harness:
   * a stdio link on the shared child, or a WebSocket for endpoint entries. */
  private async bind(down: WebSocket | null, harnessId?: string): Promise<Conn> {
    const id = harnessId && this.opts.harnesses.some((h) => h.id === harnessId) ? harnessId : this.defaultHarnessId;
    const harness = this.opts.harnesses.find((h) => h.id === id);
    if (!harness) throw new Error("no harnesses configured — add one in Crow settings (settings.json)");
    let up: Upstream;
    if (harness.endpoint) {
      up = new WebSocket(harness.endpoint);
      this.watchEndpoint(harness);
    } else {
      up = this.procFor(harness).attach();
    }
    const conn = new Conn(this, down, up, harness.id);
    this.conns.add(conn);
    return conn;
  }

  private procFor(harness: HarnessEntry): AgentProc {
    let proc = this.procs.get(harness.id);
    if (proc?.running) return proc;
    if (proc) {
      proc.dispose();
      this.procs.delete(harness.id);
    }
    proc = new AgentProc(harness, (line) => this.log(line), (sessionId) => {
      const up = this.owners.get(sessionId)?.up;
      return up instanceof StdioLink && up.proc === proc ? up : undefined;
    });
    this.procs.set(harness.id, proc);
    return proc;
  }

  /** pidfd death detection for an endpoint harness, once per harness. */
  private watchEndpoint(harness: HarnessEntry): void {
    if (this.endpointWatchers.has(harness.id)) return;
    const port = Number(new URL(harness.endpoint!).port);
    const pid = pidForPort(port);
    if (pid == null) {
      this.log(`no readable listener for ${harness.endpoint}; death detection falls back to the socket`);
      this.endpointState.set(harness.id, { dead: false });
      return;
    }
    this.endpointState.set(harness.id, { pid, dead: false });
    const watcher = watchPid(pid, () => {
      this.endpointState.get(harness.id)!.dead = true;
      this.log(`endpoint harness ${harness.id} (pid ${pid}) exited`);
      for (const conn of this.conns)
        if (conn.harnessId === harness.id) conn.down?.close(1011, "crow daemon exited");
    }, { onError: (err) => this.log(`pidfd watcher: ${err.message}`) });
    this.endpointWatchers.set(harness.id, watcher);
    this.log(`watching endpoint harness ${harness.id} pid ${pid} on port ${port}`);
  }

  // -- frame paths ---------------------------------------------------------

  /** @internal */ onDownstreamFrame(conn: Conn, text: string): void {
    let msg: any;
    try { msg = JSON.parse(text); } catch { conn.sendText(text); return; }
    if (typeof msg?.method === "string" && msg.method.startsWith("_crow/backend/")) {
      if (msg.id == null) return;
      void this.dispatch(msg.method, msg.params).then(
        (result) => conn.down?.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })),
        (err) => conn.down?.send(JSON.stringify({
          jsonrpc: "2.0", id: msg.id,
          error: { code: err instanceof MethodError ? err.code : -32603, message: String(err?.message ?? err) },
        })),
      );
      return;
    }
    this.observeClient(conn, msg);
    conn.sendText(text);
  }

  /** @internal */ onUpstreamFrame(conn: Conn, text: string): void {
    let msg: any;
    try { msg = JSON.parse(text); } catch { if (conn.down?.readyState === WebSocket.OPEN) conn.down.send(text); return; }
    if (msg?.id != null && conn.pending.has(msg.id)) {
      const p = conn.pending.get(msg.id)!;
      conn.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message ?? "request failed"));
      else p.resolve(msg.result);
      return;
    }
    if (typeof msg?.method === "string" && msg.method.startsWith("_crow/backend/") && msg.id != null) {
      void this.dispatch(msg.method, msg.params).then(
        (result) => conn.respond(msg.id, result),
        (err) => conn.respondError(msg.id, err instanceof MethodError ? err.code : -32603, String(err?.message ?? err)),
      );
      return;
    }
    this.observeAgent(conn, msg);
    if (conn.down?.readyState === WebSocket.OPEN) conn.down.send(text);
  }

  /** @internal */ onConnClosed(conn: Conn): void {
    this.conns.delete(conn);
    if (this.controls.get(conn.harnessId) === conn) {
      this.controls.delete(conn.harnessId);
      this.controlStarting.delete(conn.harnessId);
    }
    for (const sessionId of conn.owned) {
      if (this.owners.get(sessionId) === conn) this.owners.delete(sessionId);
      this.rejectTurns(sessionId, "owning connection closed");
    }
    conn.owned.clear();
  }

  private async dispatch(method: string, params: any): Promise<unknown> {
    switch (method) {
      case "_crow/backend/status": return this.status();
      case "_crow/backend/prompt": return await this.prompt(params ?? {});
      case "_crow/backend/cancel": return await this.cancel(params ?? {});
      case "_crow/backend/loop/arm": return this.loopArm(params ?? {});
      case "_crow/backend/loop/disarm": return this.loopDisarm();
      case "_crow/backend/loop/status": return this.loopStatus();
      default: throw new MethodError(-32601, `Method not supported: ${method}`);
    }
  }

  // -- coordination wrappers -----------------------------------------------

  /** Wrap session/prompt: route through the owning connection (or resume the
   * session on the control connection), ack, then settle on the turn's idle
   * state_update. Park idles carry no stopReason and do not settle it. */
  async prompt(params: { sessionId?: string; prompt?: unknown; cwd?: string }): Promise<{ stopReason: string; sessionId: string }> {
    const { sessionId, turn } = await this.beginPrompt(params, true);
    return { ...(await turn!.promise), sessionId };
  }

  /** Async delegation: deliver the prompt through the visible client and
   * return immediately. When the called session finishes, its final message
   * travels back to the caller as a fresh prompt, queued until the caller is
   * idle — the backend controls when session/prompt lands on both agents. */
  async promptAsync(params: { sessionId?: string; prompt?: unknown; cwd?: string; callerSessionId?: string }): Promise<{ sessionId: string }> {
    const { sessionId } = await this.beginPrompt(params, false);
    const caller = params.callerSessionId;
    if (typeof caller === "string" && caller !== sessionId) {
      this.delegations.set(sessionId, caller);
      this.log(`delegation armed: ${caller} -> ${sessionId}`);
    }
    return { sessionId };
  }

  private async beginPrompt(params: { sessionId?: string; prompt?: unknown; cwd?: string }, trackTurn: boolean): Promise<{ sessionId: string; turn?: { promise: Promise<{ stopReason: string }>; cancel: () => void } }> {
    if (params.prompt == null) throw new MethodError(-32602, "prompt requires prompt");
    const bridge = this.opts.clientBridge;
    if (bridge) {
      const sessionId = await bridge.attach(typeof params.sessionId === "string" ? params.sessionId : undefined);
      const turn = trackTurn ? this.waitForTurnEnd(sessionId) : undefined;
      // The waiter can reject (dispose, owner drop) while send is still in
      // flight; keep that rejection handled until the await below claims it.
      turn?.promise.catch(() => {});
      try {
        await bridge.send(sessionId, params.prompt);
      } catch (err) {
        turn?.cancel();
        throw err;
      }
      return { sessionId, turn };
    }
    const sessionId = params?.sessionId;
    if (typeof sessionId !== "string") throw new MethodError(-32602, "prompt requires sessionId");
    const conn = await this.routeSession(sessionId, params.cwd);
    const turn = trackTurn ? this.waitForTurnEnd(sessionId) : undefined;
    turn?.promise.catch(() => {});
    try {
      await conn.request("session/prompt", { sessionId, prompt: params.prompt });
    } catch (err) {
      turn?.cancel();
      throw err;
    }
    return { sessionId, turn };
  }

  /** Send without settling a turn: delegation results ride this. */
  private async deliverPrompt(sessionId: string, prompt: unknown): Promise<void> {
    const bridge = this.opts.clientBridge;
    if (bridge) await bridge.send(sessionId, prompt);
    else {
      const conn = await this.routeSession(sessionId);
      await conn.request("session/prompt", { sessionId, prompt });
    }
  }

  /** Wrap session/cancel. The confirmation is the idle(cancelled)
   * state_update, which also settles any pending prompt wrapper. */
  async cancel(params: { sessionId?: string }): Promise<Record<string, never>> {
    const sessionId = params?.sessionId;
    if (typeof sessionId !== "string") throw new MethodError(-32602, "cancel requires sessionId");
    const control = this.controls.get(this.sessionHarness.get(sessionId) ?? this.defaultHarnessId ?? "");
    const conn = this.owners.get(sessionId) ?? (control && !control.closed ? control : undefined);
    if (!conn || conn.closed) throw new MethodError(-32602, `session ${sessionId} has no live connection`);
    conn.notify("session/cancel", { sessionId });
    return {};
  }

  private async routeSession(sessionId: string, cwd?: string): Promise<Conn> {
    let conn = this.owners.get(sessionId);
    if (!conn || conn.closed) {
      conn = await this.control(this.sessionHarness.get(sessionId));
      const dir = cwd ?? this.sessions.get(sessionId)?.cwd;
      if (!dir) throw new MethodError(-32602, `no cwd known for session ${sessionId}; pass cwd`);
      await conn.request("session/resume", { sessionId, cwd: dir });
      this.owners.set(sessionId, conn);
      conn.owned.add(sessionId);
    }
    return conn;
  }

  // -- conductor/worker loop -------------------------------------------------

  loopArm(params: { conductorSessionId?: string; workerSessionId?: string }): Record<string, unknown> {
    const conductor = params?.conductorSessionId;
    const worker = params?.workerSessionId;
    if (typeof conductor !== "string" || typeof worker !== "string")
      throw new MethodError(-32602, "arm requires conductorSessionId and workerSessionId");
    if (conductor === worker) throw new MethodError(-32602, "conductor and worker must be different sessions");
    for (const sid of [conductor, worker])
      if (!this.sessions.has(sid)) throw new MethodError(-32602, `unknown session ${sid}`);
    this.loop = { conductor, worker, cycles: 0, workerCalledThisTurn: false };
    this.log(`loop armed: conductor ${conductor} worker ${worker}`);
    return this.loopStatus();
  }

  loopDisarm(): Record<string, never> {
    if (this.loop) this.log(`loop disarmed after ${this.loop.cycles} cycles`);
    this.loop = undefined;
    return {};
  }

  loopStatus(): Record<string, unknown> {
    const loop = this.loop;
    if (!loop) return { armed: false };
    return {
      armed: true,
      conductor: { sessionId: loop.conductor, state: this.sessions.get(loop.conductor)?.state },
      worker: { sessionId: loop.worker, state: this.sessions.get(loop.worker)?.state },
      cycles: loop.cycles,
      workerCalledThisTurn: loop.workerCalledThisTurn,
    };
  }

  /** The conductor's MCP tool: hand work to the worker, return on the worker's
   * ack. The answer travels back as a fresh conductor prompt when the worker's
   * turn ends — the loop carries it, not the tool result. */
  async promptWorker(params: { prompt?: unknown }): Promise<{ accepted: true }> {
    const loop = this.loop;
    if (!loop) throw new MethodError(-32602, "no loop armed");
    if (params?.prompt == null) throw new MethodError(-32602, "prompt_worker requires prompt");
    const prompt = typeof params.prompt === "string" ? [{ type: "text", text: params.prompt }] : params.prompt;
    const bridge = this.opts.clientBridge;
    if (bridge) {
      const sid = await bridge.attach(loop.worker);
      await bridge.send(sid, prompt);
    } else {
      const conn = await this.routeSession(loop.worker);
      await conn.request("session/prompt", { sessionId: loop.worker, prompt });
    }
    if (this.loop === loop) loop.workerCalledThisTurn = true;
    return { accepted: true };
  }

  private onLoopIdle(info: SessionInfo): void {
    const loop = this.loop;
    if (!loop || info.stopReason !== "end_turn") return;
    if (info.sessionId === loop.worker) {
      loop.cycles += 1;
      const message = this.transcripts.get(loop.worker)?.text ?? "";
      this.log(`loop cycle ${loop.cycles}: worker -> conductor`);
      void this.promptAsync({ sessionId: loop.conductor, prompt: [{ type: "text", text: message }] })
        .catch((err) => this.log(`loop handoff failed: ${err.message}`));
    } else if (info.sessionId === loop.conductor) {
      const called = loop.workerCalledThisTurn;
      loop.workerCalledThisTurn = false;
      if (!called) {
        this.log("loop: conductor ended a turn without prompt_worker — reprimand");
        void this.promptAsync({ sessionId: loop.conductor, prompt: [{ type: "text", text: REPRIMAND }] })
          .catch((err) => this.log(`loop reprimand failed: ${err.message}`));
      }
    }
  }

  private onDelegationIdle(info: SessionInfo): void {
    const caller = this.delegations.get(info.sessionId);
    if (caller) {
      this.delegations.delete(info.sessionId);
      const queue = this.outbox.get(caller) ?? [];
      queue.push({ sessionId: info.sessionId, stopReason: info.stopReason ?? "", message: info.lastAssistantMessage ?? "" });
      this.outbox.set(caller, queue);
      this.log(`delegation result queued: ${info.sessionId} -> ${caller}`);
      this.flushOutbox(caller);
    }
    this.flushOutbox(info.sessionId);
  }

  /** One result per caller idle: the delivery itself starts a turn, and the
   * next idle settles the next item. Never lands mid-turn. */
  private flushOutbox(sessionId: string): void {
    const queue = this.outbox.get(sessionId);
    if (!queue?.length) return;
    if (this.sessions.get(sessionId)?.state !== "idle") return;
    const item = queue.shift()!;
    if (!queue.length) this.outbox.delete(sessionId);
    const text = `[delegation result] session ${item.sessionId} finished (${item.stopReason}):\n${item.message}`;
    this.log(`delegation result delivered to ${sessionId}`);
    void this.deliverPrompt(sessionId, [{ type: "text", text }]).catch((err) => this.log(`delegation delivery failed: ${err.message}`));
  }

  /** A headless control connection on the given harness (default harness
   * when absent), for resuming orphaned sessions and delivering results. */
  private async control(harnessId?: string): Promise<Conn> {
    const id = harnessId ?? this.defaultHarnessId;
    if (!id) throw new MethodError(-32602, "no harnesses configured");
    const existing = this.controls.get(id);
    if (existing && !existing.closed) return existing;
    let starting = this.controlStarting.get(id);
    if (!starting) {
      starting = (async () => {
        const conn = await this.bind(null, id);
        this.controls.set(id, conn);
        await conn.opened();
        await conn.request("initialize", { protocolVersion: 2, info: { name: "crow-backend", version: "0.1.0" } });
        return conn;
      })().catch((err) => {
        this.controlStarting.delete(id);
        throw err;
      });
      this.controlStarting.set(id, starting);
    }
    return starting;
  }

  private waitForTurnEnd(sessionId: string): { promise: Promise<{ stopReason: string }>; cancel: () => void } {
    let waiter!: TurnWaiter;
    const promise = new Promise<{ stopReason: string }>((resolve, reject) => {
      waiter = {
        resolve: (v) => resolve(v),
        reject,
        cancel: () => {
          const list = this.turnWaiters.get(sessionId);
          if (!list) return;
          const i = list.indexOf(waiter);
          if (i >= 0) list.splice(i, 1);
        },
      };
      const list = this.turnWaiters.get(sessionId) ?? [];
      list.push(waiter);
      this.turnWaiters.set(sessionId, list);
    });
    return { promise, cancel: () => waiter.cancel() };
  }

  private settleTurn(sessionId: string, stopReason: string): void {
    const list = this.turnWaiters.get(sessionId);
    const waiter = list?.shift();
    if (waiter) waiter.resolve({ stopReason });
  }

  private rejectTurns(sessionId: string, reason: string): void {
    const list = this.turnWaiters.get(sessionId) ?? [];
    this.turnWaiters.delete(sessionId);
    for (const w of list) w.reject(new Error(reason));
  }

  // -- observation ----------------------------------------------------------

  private observeClient(conn: Conn, msg: any): void {
    if (msg?.id == null || typeof msg.method !== "string") return;
    if (msg.method === "session/new") conn.pendingNew.set(msg.id, msg.params?.cwd);
    else if (msg.method === "session/resume") conn.pendingResume.set(msg.id, msg.params?.sessionId);
    else if (msg.method === "session/close") conn.pendingClose.set(msg.id, msg.params?.sessionId);
  }

  private observeAgent(conn: Conn, msg: any): void {
    if (msg?.id != null) {
      if (conn.pendingNew.has(msg.id)) {
        const cwd = conn.pendingNew.get(msg.id);
        conn.pendingNew.delete(msg.id);
        const sessionId = msg.result?.sessionId;
        if (typeof sessionId === "string") {
          this.owners.set(sessionId, conn);
          conn.owned.add(sessionId);
          this.sessionHarness.set(sessionId, conn.harnessId);
          this.setState(sessionId, "idle", undefined, typeof cwd === "string" ? cwd : undefined);
        }
        return;
      }
      if (conn.pendingResume.has(msg.id)) {
        const sessionId = conn.pendingResume.get(msg.id)!;
        conn.pendingResume.delete(msg.id);
        if (!msg.error && typeof sessionId === "string") {
          this.owners.set(sessionId, conn);
          conn.owned.add(sessionId);
          this.sessionHarness.set(sessionId, conn.harnessId);
        }
        return;
      }
      if (conn.pendingClose.has(msg.id)) {
        const sessionId = conn.pendingClose.get(msg.id)!;
        conn.pendingClose.delete(msg.id);
        if (!msg.error && typeof sessionId === "string") {
          if (this.owners.get(sessionId) === conn) this.owners.delete(sessionId);
          conn.owned.delete(sessionId);
          this.sessions.delete(sessionId);
          this.sessionHarness.delete(sessionId);
          this.transcripts.delete(sessionId);
        }
        return;
      }
      return;
    }
    if (msg?.method !== "session/update") return;
    const { sessionId, update } = msg.params ?? {};
    if (typeof sessionId !== "string") return;
    if (update?.sessionUpdate === "state_update") {
      this.setState(sessionId, update.state, update.stopReason ?? undefined);
    } else if (update?.sessionUpdate === "agent_message_chunk") {
      this.appendAssistant(sessionId, update.messageId, update.content);
    } else if (update?.sessionUpdate === "agent_message") {
      this.wholeAssistant(sessionId, update.messageId, update.content);
    }
  }

  /** One streamed piece of assistant text. Chunks of one message concatenate;
   * a new messageId is a new assistant message within the turn. Non-text
   * blocks are ignored. */
  private appendAssistant(sessionId: string, messageId: unknown, content: any): void {
    if (content?.type !== "text" || typeof content.text !== "string") return;
    const id = typeof messageId === "string" ? messageId : undefined;
    const cur = this.transcripts.get(sessionId);
    if (!cur || cur.messageId !== id) this.transcripts.set(sessionId, { messageId: id, text: content.text });
    else cur.text += content.text;
  }

  /** A whole assistant message (the replay upsert): content is a block array.
   * It replaces the accumulation and is immediately the last assistant
   * message — replay must not corrupt, nor be corrupted by, live turns. */
  private wholeAssistant(sessionId: string, messageId: unknown, content: unknown): void {
    const blocks = Array.isArray(content) ? content : [];
    const text = blocks
      .filter((b: any) => b?.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("");
    const id = typeof messageId === "string" ? messageId : undefined;
    this.transcripts.set(sessionId, { messageId: id, text });
    const info = this.sessions.get(sessionId);
    if (info) info.lastAssistantMessage = text;
  }

  private setState(sessionId: string, state: string, stopReason?: string, cwd?: string): void {
    const prev = this.sessions.get(sessionId);
    if (state === "running") this.transcripts.delete(sessionId);
    const info: SessionInfo = {
      sessionId, state, stopReason,
      cwd: cwd ?? prev?.cwd,
      lastAssistantMessage: prev?.lastAssistantMessage,
      updatedAt: Date.now(),
    };
    if (state === "idle" && stopReason != null) {
      info.lastAssistantMessage = this.transcripts.get(sessionId)?.text ?? "";
    }
    this.sessions.set(sessionId, info);
    if (state !== "idle") return;
    if (stopReason != null) this.settleTurn(sessionId, stopReason);
    if (prev != null && prev.state !== "idle") {
      this.log(`session ${sessionId} idle${stopReason ? ` (${stopReason})` : ""}`);
      this.idle.fire(info);
      this.onLoopIdle(info);
      this.onDelegationIdle(info);
    }
  }

  log(line: string): void {
    this.opts.log(`[backend] ${line}`);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.loop = undefined;
    this.delegations.clear();
    this.outbox.clear();
    for (const conn of this.conns) {
      conn.down?.close(1001, "window closed");
      conn.up.close();
    }
    this.conns.clear();
    for (const ws of this.clients) ws.close(1001, "window closed");
    this.clients.clear();
    this.wss?.close();
    this.httpServer?.close();
    for (const watcher of this.endpointWatchers.values()) watcher.stop();
    this.endpointWatchers.clear();
    for (const sessionId of [...this.turnWaiters.keys()]) this.rejectTurns(sessionId, "backend disposed");
    this.idle.dispose();
    for (const proc of this.procs.values()) proc.dispose();
    this.procs.clear();
  }
}

const REPRIMAND = "[System reminder] you have to prompt worker with the prompt_worker tool to continue the loop.";


