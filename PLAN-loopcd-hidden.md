# PLAN — LoopCD-Hidden in llama.cpp-loopcd (paper arXiv:2610.02185)

Goal: implement the paper's exact LoopCD-Hidden recipe in the Inkling loop fork,
benchmark prefill tok/s on gfx1151, push to crow-cli/llama.cpp branch.

Formula: h_cd = rms_match(m_{T-1} + omega*(m_{T-1} - m_ref), m_{T-1})
  ref=first -> m_0 ; ref=prev -> m_{T-2} ; omega default 0.15 (prev) / 0.25 (first)
  rms_match(x,t) = x * rms(t)/rms(x), rms(v)=sqrt(mean(v^2)+eps)
Applied to the hidden state feeding the output head (before final mix+norm+lm_head).

## STATUS: ALL DONE — pushed crow-cli/llama.cpp branch loopcd-hidden (commit 571387cdb)

Results (gfx1151 Strix Halo, Inkling-2-Mini UD-Q4_K_M remapped, 3 passes, ~2k-token prompt):
- stock prefill 314.5-315.1 t/s; hidden prev w=0.15: 312.8 t/s; hidden first w=0.25: 311.2 t/s
- LoopCD-Hidden overhead ~1% (within run noise). omega=0 generation == stock (verified).
- Extra work needed: unsloth GGUF format differs from fork layout -> wrote
  conversion/remap_unsloth_loop_gguf.py (gate renames, msg-query fusion, visit-count
  block_count + per-layer KV arrays; tensors stay physical, visits alias weights).
  Also: inkling2_loop arch alias, pre-existing common.cpp LLAMA_LOG_WARN build fix.
- Remapped model: ~/src/self-host/rocm/Inkling-2-Mini-GGUF/Inkling-2-Mini-UD-Q4_K_M-loopcd.gguf

## Items (test criteria)
1. Recon build setup + Inkling GGUF loop_n_pass + ggml ops (sum_rows/rms_norm). [done when known]
2. Add params/cparams: loopcd_hidden, loopcd_omega, loopcd_ref (arg.cpp/common.h/llama-context). [builds]
3. inkling2.cpp: capture m_first (pass1 start) / m_prev (last pass start); extrapolate
   cur at FIRST CODA LAYER (paper: "right before Coda"; inkspren does the same at LOOP_END),
   coda+mix+norm+head then run on h_cd. omega=0 skips entirely (bitwise stock).
   Ops: sub/scale/add/sqr/sum_rows/scale_bias(=SCALE+bias, HIP-native)/div/sqrt/mul.
   Plumbing: llama.h + llama-cparams.h + llama-context.cpp (copy AND default-init) +
   common.h + common.cpp + arg.cpp. llama-bench has own parser -> bench via llama-cli -n 0.
   [graph builds, runs]
4. Build remote gfx1151 HIP. [binary produced]
5. Correctness: omega=0 == stock logits (bitwise-ish); hidden mode runs, sane output. [pass]
6. Benchmark prefill pp tok/s: T=1 vs looped, omega off vs 0.15. [numbers]
7. Commit + push crow-cli/llama.cpp branch loopcd-hidden. [pushed]
