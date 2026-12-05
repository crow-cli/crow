/// <reference types="bun-types" />
import { describe, expect, it } from "bun:test";
import {
  EMPTY_ACP_THREAD_STATE,
  reduceAcpThreadState,
  type AcpAssistantMessage,
  type AcpThreadEvent,
  type AcpThreadState,
} from "../../../aui/acp/src/acpThreadState";
import type { AcpSessionUpdate } from "../../../aui/acp/src/types";

const assistant = (id: string): AcpAssistantMessage => ({
  role: "assistant",
  id,
  parentId: null,
  createdAt: 0,
  status: { type: "running" },
  content: [],
});

const reduce = (state: AcpThreadState, event: AcpThreadEvent) =>
  reduceAcpThreadState(state, event);

const running = (id = "a1") =>
  reduce(EMPTY_ACP_THREAD_STATE, { type: "run-start", message: assistant(id) });

const send = (state: AcpThreadState, update: AcpSessionUpdate) =>
  reduce(state, { type: "session-update", update });

const progress = (
  processed: number,
  extra?: { total?: number; cache?: number; timeMs?: number; done?: boolean },
): AcpSessionUpdate => ({
  sessionUpdate: "_prefill_progress",
  processed,
  total: 7500,
  cache: 120,
  timeMs: 3200,
  ...extra,
});

describe("prefill progress (_prefill_progress)", () => {
  it("stores the server's progress while prefilling", () => {
    const state = send(running(), progress(3000));
    expect(state.prefill).toEqual({
      processed: 3000,
      total: 7500,
      cache: 120,
      timeMs: 3200,
    });
  });

  it("absent optional fields read as null", () => {
    const state = send(running(), {
      sessionUpdate: "_prefill_progress",
      processed: 10,
      total: 100,
    });
    expect(state.prefill).toEqual({
      processed: 10,
      total: 100,
      cache: null,
      timeMs: null,
    });
  });

  it("done retires the gauge", () => {
    let state = send(running(), progress(3000));
    state = send(state, progress(7500, { done: true }));
    expect(state.prefill).toBeUndefined();
  });

  it("done with no open prefill is a no-op", () => {
    const state = running();
    expect(send(state, progress(7500, { done: true }))).toBe(state);
  });

  it("a turn that ends mid-prefill clears the gauge", () => {
    let state = send(running(), progress(3000));
    state = reduce(state, {
      type: "run-end",
      status: { type: "complete", reason: "stop" },
    });
    expect(state.prefill).toBeUndefined();
  });

  it("a cancelled turn clears the gauge", () => {
    let state = send(running(), progress(3000));
    state = reduce(state, {
      type: "run-end",
      status: { type: "incomplete", reason: "cancelled" },
    });
    expect(state.prefill).toBeUndefined();
  });

  it("an agent-origin turn's idle edge clears the gauge", () => {
    let state = send(EMPTY_ACP_THREAD_STATE, {
      sessionUpdate: "state_update",
      state: "running",
    });
    state = send(state, progress(3000));
    expect(state.prefill).toBeDefined();
    state = send(state, {
      sessionUpdate: "state_update",
      state: "idle",
      stopReason: "end_turn",
    });
    expect(state.prefill).toBeUndefined();
  });

  it("a thread switch clears the gauge", () => {
    let state = send(running(), progress(3000));
    state = reduce(state, { type: "reset-thread" });
    expect(state.prefill).toBeUndefined();
  });

  it("a transcript replace clears the gauge", () => {
    let state = send(running(), progress(3000));
    state = reduce(state, {
      type: "replace-messages",
      messages: [],
      headId: null,
    });
    expect(state.prefill).toBeUndefined();
  });
});
