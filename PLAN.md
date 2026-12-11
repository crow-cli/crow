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
- [x] 2.1 DONE: Upstream seam + AgentProc multiplexer (id rewrite, owner routing, provisional resume ownership, backend-owned initialize — v2 initializes once). 24 backend unit tests incl. stdio fake-agent.
      (sendText/onFrame/onClose/close) instead of a raw WebSocket; WS impl kept
      for `endpoint` harnesses; stdio impl = ndjson over child stdin/stdout.
      Test: stdio fake-agent (test/fake-agent-stdio.ts, a spawned node script)
      drives the existing backend unit suites. Gate: unit green.
- [x] 2.2 DONE: lazy spawn/exit/respawn, harness isolation, dispose kills children; control conn per harness. Unit tests green.
      exit closes that harness's conns (reason names the harness), respawn on
      next demand; dispose kills children. Control conn = defaultHarness.
      Gate: unit tests (spawn/exit/respawn, two harnesses isolated).
- [x] 2.3 DONE: 5/5 daemon integration (handshake, real turn, cancel+revive, orphan resume+replay, endpoint death); mcp coordination + session-identity green. mcp2->mcp (retired upstream).
      session/list through Backend. Gate: bun test test/integration.

## Phase 3 — extension wiring + settings collapse
- [x] 3.1 DONE (revised): ?harness=<id> binding + session→harness attribution + attach.harnessId landed. Harness list/add/default ride postMessage (picker exists BEFORE any ACP connection, so _crow/backend methods are unreachable there); extension writes settings.json synchronously then acks.
      proxy URL ?harness=<id> binds the conn; session→harness attribution for
      resume/attach. Gate: unit tests; delegation/loop suites green.
- [x] 3.2 DONE: settings.json watched live → postMessage to panes (no remount); blob carries harnesses/defaultHarness/mcpServers; contributes collapsed to crowAcp.cwd; legacy server-entry code+tests deleted. typecheck+86 unit+build gates.
      renderAll (no window reload); inject harnesses/defaultHarness/mcpServers
      into blob; strip crowAcp.* contributes except cwd; delete
      resolveServerEntry/daemonArgv legacy paths + their tests. Gate: typecheck
      + unit + build.

## Phase 4 — chat webview harness-first flow
- [x] 4.1 DONE: HarnessPicker (list + create form; writes ride postMessage
      harness-add/harness-default since the picker predates any ACP conn —
      extension writes settings.json, updates backend, acks harness-added).
      Fresh editor pane shows picker; ChatSession mounts on pick with
      ?harness=id + restoreOnConnect:false (lazy session/new); ChatThread
      gates on connection state, not sessionId; attach carries harnessId;
      sidebar restores on defaultHarness. Gates: chat 129/129 (4 new picker
      tests), ext 86/86, both typechecks green.

## Phase 5 — end-to-end proof
- [ ] 5.1 Build + package; serve-web e2e with full Chromium: picker → launch
      crow-cli-v2 → prompt roundtrip; settings.json edit live-updates picker;
      delegation attach still works. Evidence: screenshots + logs. Commit.
