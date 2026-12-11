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

# TODO — UI feedback sprint

- [x] Eager session on harness pick (2026-12: acp-create-on-connect.test.ts 4/4; e2e assertion updated, run pending): `createOnConnect` in AcpThreadController +
      useAcpRuntime + ChatSession; editor panes mint on connect (attach-with-
      session still loads its carried session). Verify: controller test over
      FakeWs; harness-first e2e asserts session + model selector before prompt.
- [x] Top-of-pane harness selector (2026-12: HarnessHeader in vscode.tsx, both hosts; e2e run pending): (sidebar AND editor): header select switches
      harness (remounts ChatSession); gear button opens settings. Verify: e2e.
- [x] Settings UI panel (2026-12: harness-settings.tsx + hidden-mounted chat; harness-settings.test.tsx 5/5): in the webview: harness list with edit/delete/set-
      default, add form, "Open settings.json" link, close. ChatSession stays
      mounted (hidden) while open — no lost chat. Verify: component tests + e2e.
- [x] settings.ts writers (2026-12: settings.test.ts 21/21): updateHarness / removeHarness (atomic, unknown keys
      survive, default falls back on delete). Verify: settings.test.ts.
- [x] extension.ts: harness-update (2026-12: writeHarnessSettings shared path; typecheck green): / harness-remove postMessage handlers, shared
      write→reload→setHarnesses→broadcast path, harness-saved /
      harness-write-failed acks. Verify: typecheck + e2e round-trip.
- [x] backend.setHarnesses (2026-12: backend.test.ts 27/27 incl. 3 reload tests): dispose children whose recipe changed or vanished
      so an edited harness actually respawns. Verify: backend.test.ts.
- [x] Extract shared HarnessForm (2026-12: picker tests 4/4, chat 133/133): (picker create + settings add/edit). Verify:
      existing harness-picker tests still pass.
- [x] Update harness-first e2e + new harness-settings e2e written & registered (2026-12; full run pending): (session-after-pick assertion flips) + new
      harness-settings e2e registered in run-all. Verify: full e2e green.
- [x] Gates (2026-12: base typecheck+94 unit+8 integration; chat typecheck+138; e2e ALL 8 PASS).
- [x] Deploy to REH, restart the user's dev server (2026-12: hashes match, DEV SMOKE PASS on real settings — sidebar selector w/ 3 harnesses, model selector alibaba:qwen4-max before any prompt, settings panel round-trip; pid 1541280). Original note: (0.0.0.0:8088, real
      settings, no CROW_HOME), playwright smoke. Verify: hashes match, 200.
- [x] Commit with Session-Id trailer (2026-12).