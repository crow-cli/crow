# PLAN — LoopCD for Looped-Qwen4-35B-A3B in llama.cpp-qwen4

Goal: implement the trained loop (sliderforthewin/Looped-Qwen4-35B-A3B sidecar) +
LoopCD-Hidden in the fork's qwen4exp graph, benchmark prefill tok/s on gfx1151,
push branch to crow-cli/llama.cpp. USER: ONLY QWEN4 MATTERS (not Inkling).

## The recipe (verified from loopedqwen-next/src/looped_qwen_next/{loop_math,model}.py)
Base: Qwen4-35B-A3B (qwen4_moe), 40 layers, HC 4 streams x D=2048, PLE at L2.
Core L12..27 (16 layers), Prelude L0..11, Coda L28..39. T=3 trained (T=1 == stock).
Sidecar (36 tensors, ~/models/Looped-Qwen4-35B-A3B/loop_adapter_t3.safetensors):
  workspace_entry.{entry_a_t[16384,128], entry_b_t[128,8192], norm_a/norm_s[4,2048]}
  mixer.{15,19,23,27}.{mix_a_t[8192,128], mix_b_t[128,8192], norm[4,2048]}
  pass.{1,2}.workspace_entry.{gm, gs_tanh}[4,2048]  (tanh PRE-FOLDED, sushi_compat)
  pass.{1,2}.mixer.{lid}.{gamma, one_plus_dkappa}[4,2048] (pre-folded)
Algorithm (all per-stream ops on [4,2048] views of the flat 8192 HC state):
  anchor = prelude exit HC state (stays fixed across passes)
  pass0: core layers frozen -> s_0
  pass p=1..T-1:
    x = entry(anchor, s_prev): na=norm_a(anchor), ns=norm_s(s_prev) [RMSNorm*(1+w)]
        s_hat = rms_match(ns, anchor); delta = B(A(concat(ns,na))) [rank128]
        x = anchor + gs_tanh*(s_hat - anchor) + gm*rms_match(delta, anchor)
    for lid in 12..27:
      if lid in {15,19,23,27}: x = mixer(x, s_prev):
        u = norm(s_prev); delta = B(A(u)); x = one_plus_dkappa*x + gamma*rms_match(delta, x)
      x = layer[lid](x)   (base weights, zero LoRA in ckpt_best)
    s_prev = x
  LoopCD-Hidden before coda: ref = s_0 (first) | s_{T-2} (prev)
    coda_in = rms_match_per_stream(s_prev + omega*(s_prev - ref), s_prev)
  coda L28..39 -> hyper_connection_mixer -> norm -> lm_head
  rms_match(src,ref) = src*rms(ref)/rms(src), rms=sqrt(mean(x^2)+1e-6), per stream row.

## Items — ALL DONE (commit bbd5e2d87, pushed crow/loopcd-qwen4)
1. [done] Base = orphan snapshot branch unsloth-b12588 (tip 51cf22271): has BOTH
   qwen4exp and loop infra (block_count = visits, physical tensors, loop_layer/
   loop_visit aliasing, per-visit recurrent state). HEAD port rejected (±300-line
   core divergence). Created loopcd-qwen4 from it in llama.cpp-qwen4 worktree.
2. [done] conversion/remap_qwen4_loop_gguf.py: stock 41-layer 2-shard GGUF ->
   ~/models/Qwen4-35B-A3B-loopcd-t3.gguf (73 visits, 948 tensors = 912 physical +
   36 adapter; skips GGUF.*/split.*; norms folded 1+w; BF16 bridges transposed).
   Flags --loopcd-omega (default 0.15) / --loopcd-ref (0=first,1=penultimate),
   env LLAMA_ARG_LOOPCD_OMEGA/REF; also wired into llama-bench.
3. [done] qwen4exp graph: anchor/s0/s_prev capture, entry bridge at pass starts,
   mixers at ip 15/19/23/27, LoopCD-Hidden before coda. Gotchas fixed:
   ggml_mul(a,b) broadcasts b->a (activation must be arg 0); vocab needed
   'qwen4' pre-type (QWEN35 + ignore_merges, as upstream HEAD).
4. [done] Coherent greedy output: stock T=1, T=3 omega=0, T=3 omega=0.15
   (all continue "The capital of France is" sensibly; T=1 path provably inert).
5. [done] gfx1151 ROCm, Q4_K_M, ngl 99, b8192/ub2048, r3 (CORRECTED — the first
   run used b512/ub256 out of an unfounded OOM fear; HIP sees the full 125GB):
   pp512:  stock 1324.2 | T=3 omega=0 715.1 | omega=0.15 739.4 t/s
   pp2048: stock 1233.8 | T=3 omega=0.15 667.9 t/s
   pp4096: stock 1206.1 | T=3 omega=0.15 659.5 t/s
   T=3 ~= 41/73 of stock at every length (visit ratio) -> bridge overhead
   negligible; the cost is the extra core passes (per-visit device weight copies).
6. [done] bbd5e2d87 pushed to crow-cli/llama.cpp loopcd-qwen4 (14 files, +393/-5).
