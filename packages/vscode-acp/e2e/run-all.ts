import { spawnSync } from "node:child_process";

// Playwright gate: every suite drives the repo-built REH server on 8088 with
// a hermetic CROW_HOME whose settings.json carries the crow-cli-v2 harness
// (uv --project <crow-cli checkout> run crow-cli acp2 --model qwen4-max
// --no-default-tool). Start the server first; each suite is independent and
// order-free:
//
//   CROW_HOME=/tmp/crow-e2e-home \
//   packages/crow-gui/vscodium/vscode-reh-web-linux-x64/bin/crow-server \
//     --host 127.0.0.1 --port 8088 --without-connection-token \
//     --reconnection-grace-time 0 --accept-server-license-terms \
//     --server-data-dir /tmp/crow-e2e-server-data
//
// Deploy the extension first: bun run package, then unzip the vsix and copy
// extension/ over <reh>/extensions/crow-acp. grace-time 0 matters: the smoke
// suite asserts harness children die with the extension host on disconnect.
const SUITES = ["harness-first", "harness-settings", "sidebar-controls", "editor-sessions", "delegation-panes", "ide-smoke", "scroll-to-bottom", "error-bubble"];
const probe = await fetch("http://127.0.0.1:8088/").catch(() => undefined);
if (!probe) {
  console.error("[e2e] REH server not reachable on 127.0.0.1:8088 — start it first (PLAN.md gate)");
  process.exit(1);
}
let failed = 0;
for (const suite of SUITES) {
  console.log(`[e2e] === ${suite} ===`);
  const r = spawnSync("bun", [`e2e/${suite}.ts`], { stdio: "inherit", cwd: `${import.meta.dir}/..` });
  if (r.status === 0) console.log(`[e2e] PASS ${suite}`);
  else { failed++; console.error(`[e2e] FAIL ${suite} (exit ${r.status})`); }
}
console.log(failed ? `[e2e] ${failed}/${SUITES.length} suites failed` : `[e2e] ALL ${SUITES.length} SUITES PASS`);
process.exit(failed ? 1 : 0);
