## **DO NOT ASK USER FOR FEEDBACK — THIS IS THE USER FEEDBACK.**
## **DO NOT ASK USER FOR NEXT STEPS — THESE ARE THE NEXT STEPS.**

# PLAN — stdio-harness sprint (vscode-acp extension)

Scope: packages/vscode-acp + packages/chat ONLY. The Rust TUI is reference
material for settings.json semantics, not a work target.

Build/gates:
    cd packages/vscode-acp && bun run typecheck && bun test test/unit
    bun test test/integration --timeout 120000
    cd ../chat && bun run typecheck && bun test
    bun run build   (vscode-acp)

Trajectory: 1 -> 2 -> 3 -> 4 -> 5.

## Phase 1 — settings.json module
- [x] 1.1 DONE: src/settings.ts + 16 unit tests green (bun test test/unit/settings.test.ts): load/resolve harnesses (id+command required,
      defaultHarness w/ legacy activeHarness fallback), patch-preserve atomic
      write (tmp+rename), mcpServers passthrough. Unit tests: resolution,
      preserve-unknown-keys, add-harness, set-default. Gate: bun test test/unit.

## Phase 2 — stdio upstream
- [ ] 2.1 Upstream transport seam in backend.ts: Conn takes a transport
      (sendText/onFrame/onClose/close) instead of a raw WebSocket; WS impl kept
      for `endpoint` harnesses; stdio impl = ndjson over child stdin/stdout.
      Test: stdio fake-agent (test/fake-agent-stdio.ts, a spawned node script)
      drives the existing backend unit suites. Gate: unit green.
- [ ] 2.2 Per-harness child registry: lazy spawn on first demand, stderr→log,
      exit closes that harness's conns (reason names the harness), respawn on
      next demand; dispose kills children. Control conn = defaultHarness.
      Gate: unit tests (spawn/exit/respawn, two harnesses isolated).
- [ ] 2.3 Integration vs real crow-cli acp2 stdio: initialize + session/new +
      session/list through Backend. Gate: bun test test/integration.

## Phase 3 — extension wiring + settings collapse
- [ ] 3.1 Backend methods _crow/backend/harnesses|/harness/add|/harness/default;
      proxy URL ?harness=<id> binds the conn; session→harness attribution for
      resume/attach. Gate: unit tests; delegation/loop suites green.
- [ ] 3.2 extension.ts: read settings.json via settings.ts, watch file →
      renderAll (no window reload); inject harnesses/defaultHarness/mcpServers
      into blob; strip crowAcp.* contributes except cwd; delete
      resolveServerEntry/daemonArgv legacy paths + their tests. Gate: typecheck
      + unit + build.

## Phase 4 — chat webview harness-first flow
- [ ] 4.1 HarnessPicker component (list + new-harness form writing via backend
      method); new editor pane without attach shows picker, mounts ChatSession
      only after pick (?harness=id, restoreOnConnect:false); ChatThread renders
      composer without sessionId; attach flow bypasses picker; sidebar keeps
      restore on defaultHarness. Gate: chat tests + typecheck.

## Phase 5 — end-to-end proof
- [ ] 5.1 Build + package; serve-web e2e with full Chromium: picker → launch
      crow-cli-v2 → prompt roundtrip; settings.json edit live-updates picker;
      delegation attach still works. Evidence: screenshots + logs. Commit.
