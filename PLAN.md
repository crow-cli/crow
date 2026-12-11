## **DO NOT ASK USER FOR FEEDBACK — THIS IS THE USER FEEDBACK.**
## **DO NOT ASK USER FOR NEXT STEPS — THESE ARE THE NEXT STEPS.**

User feedback on the stdio-harness dev instance (2026-12, three demands):
1. "I don't see anything like that in the sidebar. it should be something we
   select at top." → harness selector at the TOP of every chat pane, sidebar
   included (sidebar keeps auto-launching the default, but shows the selector).
2. "you seem to have gotten rid of the extension's settings entirely and
   replaced with a view of the settings.json, which is a choice" → a real
   settings UI (list/add/edit/delete harnesses, set default), still backed by
   settings.json as the single source of truth. Raw-file link stays as an extra.
3. "when I selected crow-cli v2, there's no model selector initially. we do in
   fact need to connect and create an agent when we've chosen that agent server
   so we can expose the model selector, otherwise we send first message to the
   default model every time" → after a harness pick, connect AND session/new
   immediately so configOptions/model selector exist BEFORE the first prompt.
   Supersedes lazy-mint; the picker gate itself stays (no session before pick).

# PLAN — UI feedback sprint

Build/gates (run from packages/vscode-acp unless noted):
  bun run typecheck && bun test test/unit
  bun test test/integration --timeout 180000
  (cd ../chat && bun run typecheck && bun test)
  bun run test:e2e   # needs e2e server recipe in e2e/run-all.ts

## Phase 1 — eager session on pick (the model-selector complaint)
1.1 [x 2026-12: controller test 4/4] AcpThreadController: `createOnConnect` option (ctor + updateOptions);
    doLoad: restoreOnConnect → restoreOrCreate, else createOnConnect →
    withSwitchLock(ensureSession). [test: new chat/src/lib controller test]
1.2 [x 2026-12: typecheck] useAcpRuntime: option, pass-through, effect deps.
1.3 [x 2026-12: typecheck] ChatSession: createOnConnect prop; fix stale lazy-mint comments.
1.4 [x 2026-12] vscode.tsx: createOnConnect for editor panes without attach.sessionId.
1.5 [x 2026-12: PASS] harness-first e2e: after pick assert sessionId exists + model selector
    visible BEFORE first prompt (was: no session).

## Phase 2 — top-of-pane harness selector
2.1 [x 2026-12: implemented, e2e pending] vscode.tsx header above the chat (both hosts): <select aria-label=
    "Harness"> + gear button; onChange remounts ChatSession (key=harness.id).
2.2 [x 2026-12: harness-settings e2e PASS] e2e: sidebar shows selector; switching harness remounts and mints a fresh
    session on the other harness; editor pane shows it too.

## Phase 3 — settings surface
3.1 [x 2026-12: settings.test.ts 21/21] settings.ts: updateHarness(file,id,raw), removeHarness(file,id) with
    default fallback (first remaining ?? null) + legacy activeHarness cleanup.
    [test: settings.test.ts]
3.2 [x 2026-12: backend.test.ts 27/27] backend.setHarnesses: dispose+drop children whose recipe changed or were
    removed. [test: backend.test.ts]
3.3 [x 2026-12: typecheck] extension.ts: harness-update/harness-remove handlers via a shared
    writeHarness helper; acks harness-saved/harness-write-failed.
3.4 [x 2026-12: chat 133/133 + panel tests 5/5] chat: extract HarnessForm; harness-settings.tsx panel; App keeps
    ChatSession mounted-hidden while panel open; picker link opens panel.
    [test: harness-settings.test.tsx + picker tests green]
3.5 [x 2026-12: PASS] e2e harness-settings.ts (register in run-all): gear → panel → add/edit/
    set-default/delete round-trip against hermetic CROW_HOME settings.json.

## Phase 4 — gates, deploy, commit
4.1 [x 2026-12] All gates green: unit 94, integration 8, chat 138, e2e ALL 8 PASS.
4.2 [x 2026-12: DEV SMOKE PASS, dev server pid 1541280] bun run build; cp extension.cjs + webview chat.js/css to REH; restart dev
    server (0.0.0.0:8088, --without-connection-token, real settings, data dir
    ~/.crow-dev-server-data); sha256 verify + playwright smoke.
4.3 [x 2026-12] Commit (Session-Id: immortal-savvy-nautilus-of-drama). AGENTS.md note:
    eager-mint broke 3 e2e suites' lazy-session assumptions (fixed).