## **DO NOT ASK USER FOR FEEDBACK — THIS IS THE USER FEEDBACK.**
## **DO NOT ASK USER FOR NEXT STEPS — THESE ARE THE NEXT STEPS.**

# TODO — stdio-harness sprint (vscode-acp extension)

User mandate (2026): the extension's ACP client is flaky (WebSocket-to-daemon
connect failures, port cycling, developer-refresh fatigue). Make the extension
backend a proper ACP client that spawns harness processes over STDIO, exactly
like the Rust TUI (crates/crow-client) does from ~/.agents/crow/settings.json.
New chat panes must NOT auto-create a session: show a harness picker (list from
settings.json + create-new-harness form), then launch. settings.json is the
single source of truth — the crowAcp.* VS Code settings split is a crucial
error and must collapse into it.

(The previous v2-preview sprint recorded here is complete; preserved in git
history.)

## Scope

- [x] settings.ts module in vscode-acp: read/patch-preserve/atomic-write
      ~/.agents/crow/settings.json (mirror crates/crow-client/src/harness.rs +
      app/settings_io.rs semantics: defaultHarness with legacy activeHarness
      fallback, entries need id+command, unknown keys preserved). fs.watch for
      live reload. Verify: unit tests (parse, patch, preserve, corrupt-file
      quarantine not required — never rewrite wholesale).
- [ ] Stdio upstream transport in Backend: ndjson JSON-RPC over child
      stdin/stdout, one multi-tenant child per harness, lazy spawn, stderr to
      output channel, child exit closes only that harness's conns with a clear
      reason; next demand respawns. No port cycling / waitReady / pidForPort in
      spawn mode. Keep WS upstream for harness entries carrying `endpoint`
      (external mode survives, configured in settings.json not VS Code).
      Verify: stdio fake-agent unit tests + integration vs real crow-cli acp2
      stdio (initialize, session/new, session/list).
- [ ] Harness routing: webview conn binds a harness (?harness=<id> on proxy
      URL); control conn uses defaultHarness; session→harness attribution for
      resume/delegation. Backend methods: _crow/backend/harnesses (list+default),
      _crow/backend/harness/add, _crow/backend/harness/default. Verify: unit
      tests incl. delegation/loop suites still green.
- [ ] Extension wiring: strip crowAcp.* VS Code settings except cwd; inject
      harnesses+defaultHarness into the settings blob; mcpServers comes from
      settings.json (same shape as Rust mcp_supply); settings.json watch →
      re-render without window reload; package.json contributes updated.
      Verify: typecheck + unit tests + build.
- [ ] Chat webview: new editor pane without attach opens HarnessPicker (list +
      new-harness form: id/label/command/args/env), no session until launch;
      after pick, restoreOnConnect:false + lazy session/new on first prompt;
      ChatThread renders composer without sessionId; attach flow bypasses
      picker (backend supplies the session's harness). Sidebar keeps
      restore-on-connect on defaultHarness. Verify: chat tests + typecheck.
- [ ] End-to-end: build + package; real extension (serve-web, full Chromium per
      AGENTS.md): picker → launch crow-cli-v2 → prompt roundtrip; edit
      settings.json → picker updates without developer refresh; delegation
      pane still attaches. Verify: e2e evidence (screenshots/logs), commits.

## Key facts

- crow-cli acp2 is stdio by default; --http is opt-in (cli/main.py:167).
- Rust TUI harness semantics: crates/crow-client/src/harness.rs, runtime.rs,
  app/settings_io.rs (patch-preserve, atomic rename).
- Webview ACP runtime already supports restoreOnConnect:false + lazy
  session/new (aui/acp useAcpRuntime.ts:86).
- The flaky hop is upstream WS (spawnDaemon/waitReady/port cycling in
  backend.ts); the webview↔extension loopback proxy is reliable and stays.
- Headless-shell lies about postMessage — e2e must use full Chromium.
