/* @vitest-environment jsdom */
import { GatewayPayloadLimitError } from "@openclaw/gateway-client/browser";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { useFakeClock } from "../../test-helpers/fake-clock.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import {
  createStagedAttachment,
  reloadChatDocumentStorage,
} from "./chat-delivery-attachments.test-support.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost, requestCalls, requireRecord } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { admitHostQueueItems, idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { parkedChatQueueRows, setChatQueuePaused } from "./chat-queue-pause.ts";
import { markQueuedChatSendsWaitingForReconnect } from "./chat-queue-reconnect.ts";
import { keepVolatileQueuedMessage, removeQueuedMessage } from "./chat-queue.ts";
import {
  flushChatQueueForEvent,
  resumeStoredChatOutboxes,
  retryQueuedChatMessage,
} from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { queued } from "./chat-thread-fixtures.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { handleAbortChat } from "./run-lifecycle.ts";

useChatSendBrowserFixture();

const ack = (status: string) => (params: unknown) => ({
  runId: requireRecord(params, "send").idempotencyKey,
  status,
});

async function saveOffline(leaf: string | null | undefined, ...messages: string[]) {
  const prior = makeChatHost({
    connected: false,
    currentSessionId: "original",
    chatDisplayedLeafEntryId: leaf,
    requestHandlers: {},
  });
  for (const text of messages) {
    prior.chatMessage = text;
    await handleSendChat(prior);
  }
  expect(requestCalls(prior.request, "chat.send")).toHaveLength(0);
  expect(prior.chatQueue).toHaveLength(messages.length);
  return prior.chatQueue;
}

function advertiseIdle(host: ReturnType<typeof makeChatHost>) {
  host.hello = { ...host.hello!, features: { capabilities: ["chat.send.requireIdle"] } };
}

it("dispatches an anchored reconnect without loading the history fallback", async () => {
  const [item] = await saveOffline("anchor", "Reserved on the train");
  const first = createDeferred<string>();
  const release = createDeferred();
  const host = makeChatHost({
    currentSessionId: null,
    requestHandlers: {
      "chat.send": (params: unknown) => {
        first.resolve("send");
        return ack("ok")(params);
      },
    },
  });
  advertiseIdle(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  vi.doMock("./chat-outbox-readiness.ts", async (load) => {
    first.resolve("history");
    await release.promise;
    return load<typeof import("./chat-outbox-readiness.ts")>();
  });
  const drain = resumeStoredChatOutboxes(host);
  try {
    expect(await Promise.race([first.promise, drain.then(() => "stopped")])).toBe("send");
    expect(requestCalls(host.request, "chat.send")[0]?.[1]).toMatchObject({
      requireIdle: true,
      idempotencyKey: item!.sendRunId,
      expectedSessionId: "original",
      expectedLeafEntryId: "anchor",
    });
  } finally {
    release.resolve();
    vi.doUnmock("./chat-outbox-readiness.ts");
    await drain;
  }
});

it("starts the legacy idle check while loading recovery, but waits to deliver", async () => {
  const [item] = await saveOffline("anchor", "Waiting for the connection");
  const history = idleChatHistory();
  history.sessionInfo.sessionId = "original";
  const host = makeChatHost({
    currentSessionId: null,
    requestHandlers: {
      "sessions.describe": { session: history.sessionInfo },
      "chat.send": ack("ok"),
    },
  });
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  const started = createDeferred();
  const release = createDeferred();
  vi.doMock("./chat-outbox-readiness.ts", async (load) => {
    started.resolve();
    await release.promise;
    return load<typeof import("./chat-outbox-readiness.ts")>();
  });
  const drain = resumeStoredChatOutboxes(host);
  try {
    await Promise.race([started.promise, drain]);
    expect(requestCalls(host.request, "sessions.describe")).toHaveLength(1);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
  } finally {
    release.resolve();
    await drain;
    vi.doUnmock("./chat-outbox-readiness.ts");
  }
  const sends = requestCalls(host.request, "chat.send");
  expect(sends).toHaveLength(1);
  expect(sends[0]?.[1]).toMatchObject({
    idempotencyKey: item!.sendRunId,
    expectedLeafEntryId: "anchor",
  });
  expect(sends[0]?.[1]).not.toHaveProperty("requireIdle");
});

it.each([
  { capable: true, leaf: "anchor", first: "chat.send" },
  { capable: false, leaf: "anchor", first: "sessions.describe" },
  { capable: true, leaf: null, first: "chat.history" },
  { capable: true, leaf: undefined, first: "chat.history" },
])(
  "restores offline input before startup replies: capability $capable, leaf $leaf",
  async ({ capable, leaf, first }) => {
    const [input] = await saveOffline(leaf, "Retained input");
    const gate = createDeferred();
    const history = idleChatHistory();
    history.sessionInfo.sessionId = "original";
    const held = (value: unknown) => () => gate.promise.then(() => value);
    const host = makeChatHost({
      currentSessionId: null,
      requestHandlers: {
        "sessions.subscribe": held({ sessions: [] }),
        "chat.startup": held(history),
        "chat.history": held(history),
        "sessions.describe": held({ session: history.sessionInfo }),
        "chat.send": held({ runId: input!.sendRunId, status: "started", messageSeq: 1 }),
      },
    });
    if (capable) {
      advertiseIdle(host);
    }
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    expect(host.chatQueue[0]?.expectedLeafEntryId).toBe(leaf);
    const subscribe = host.client!.request("sessions.subscribe", {});
    const startup = loadChatHistory(host, { startup: true, deferBranches: true });
    const drain = resumeStoredChatOutboxes(host);
    try {
      await waitForFast(() => expect(host.request.mock.calls.length).toBeGreaterThanOrEqual(3));
      expect(host.request.mock.calls.map(([method]) => method)).toEqual([
        "sessions.subscribe",
        "chat.startup",
        first,
      ]);
      expect(listStoredChatOutboxes(host)[0]?.queue[0]?.sendRunId).toBe(input!.sendRunId);
    } finally {
      gate.resolve();
      await Promise.all([subscribe, startup, drain]);
    }
    const sends = requestCalls(host.request, "chat.send");
    expect(sends).toHaveLength(1);
    const params = requireRecord(sends[0]![1], "offline send");
    expect(params).toMatchObject({
      sessionId: "original",
      expectedSessionId: "original",
      idempotencyKey: input!.sendRunId,
    });
    expect(params.expectedLeafEntryId).toBe(leaf);
    expect(params.requireIdle).toBe(capable && leaf ? true : undefined);
    expect(listStoredChatOutboxes(host)).toEqual([]);
  },
);

it("does not request ordinary idle admission for an offline bang command", async () => {
  const [item] = await saveOffline("anchor", "!echo");
  const history = idleChatHistory();
  history.sessionInfo.sessionId = "original";
  const host = makeChatHost({
    currentSessionId: "original",
    requestHandlers: { "chat.history": history, "chat.send": ack("started") },
  });
  advertiseIdle(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  await resumeStoredChatOutboxes(host);
  const [send] = requestCalls(host.request, "chat.send");
  expect(send?.[1]).toMatchObject({ message: "!echo", idempotencyKey: item!.sendRunId });
  expect(send?.[1]).not.toHaveProperty("requireIdle");
  expect(requestCalls(host.request, "chat.history")).toHaveLength(1);
});

it.each(["original", "replacement", null])(
  "keeps the original target when idle history omits its ID (visible: %s)",
  async (currentSessionId) => {
    await saveOffline(undefined, "Queued behind an attachment");
    const host = makeChatHost({
      currentSessionId,
      requestHandlers: { "chat.history": idleChatHistory(), "chat.send": ack("started") },
    });
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    await resumeStoredChatOutboxes(host);
    const sends = requestCalls(host.request, "chat.send");
    if (currentSessionId === "original") {
      expect(sends.map(([, params]) => params)).toMatchObject([
        { sessionId: "original", expectedSessionId: "original" },
      ]);
    } else {
      expect(sends).toEqual([]);
      expect(host.chatQueue[0]?.sendState).toBe("failed");
    }
  },
);

it.each(["busy", "rejected"] as const)(
  "keeps the offline head ahead of later inputs after %s",
  async (mode) => {
    useFakeClock();
    const [a, b] = await saveOffline("anchor", "A", "B");
    const send = vi.fn(ack("ok")).mockRejectedValueOnce(
      new GatewayRequestError(
        mode === "busy"
          ? {
              code: "UNAVAILABLE",
              message: "Busy",
              retryable: true,
              details: { reason: "chat-session-busy" },
            }
          : { code: "INVALID_REQUEST", message: "Review the target" },
      ),
    );
    const history = idleChatHistory();
    history.sessionInfo.sessionId = "original";
    const host = makeChatHost({
      currentSessionId: "original",
      chatDisplayedLeafEntryId: "anchor",
      requestHandlers: { "chat.send": send, "chat.history": history },
    });
    advertiseIdle(host);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    await resumeStoredChatOutboxes(host);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      message: "A",
      requireIdle: true,
      idempotencyKey: a!.sendRunId,
    });
    expect(host.chatQueue.map((item) => item.id)).toEqual([a!.id, b!.id]);
    if (mode === "busy") {
      expect(host.chatQueue[0]?.sendAttempts).toBe(0);
      await vi.advanceTimersByTimeAsync(500);
      expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    } else {
      expect(host.chatQueue[0]?.sendState).toBe("failed");
      await resumeStoredChatOutboxes(host);
      expect(send).toHaveBeenCalledOnce();
      await retryQueuedChatMessage(host, a!.id, { source: "user" });
      const retry = requireRecord(send.mock.calls[1]?.[0], "reviewed retry");
      expect(retry).toMatchObject({
        message: "A",
        sessionId: "original",
        expectedSessionId: "original",
        expectedLeafEntryId: "anchor",
      });
      expect(retry.idempotencyKey).not.toBe(a!.sendRunId);
    }
    await waitForFast(() => expect(host.chatQueue).toEqual([]));
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2]?.[0]).toMatchObject({
      message: "B",
      idempotencyKey: b!.sendRunId,
      requireIdle: true,
    });
  },
);

it.each(["legacy Retry", "history Discard", "second rejection"])(
  "keeps rejected A ahead of B until a user decision (%s)",
  async (scenario) => {
    const [a, b] = await saveOffline("anchor", "A", "B");
    const history = idleChatHistory();
    history.sessionInfo.sessionId = "original";
    const refusal = new GatewayRequestError({
      code: "INVALID_REQUEST",
      message: "Review the target",
    });
    const send = vi.fn(ack("ok")).mockRejectedValueOnce(refusal);
    const host = makeChatHost({
      currentSessionId: "original",
      chatDisplayedLeafEntryId: "anchor",
      requestHandlers: {
        "sessions.describe": scenario === "history Discard" ? {} : { session: history.sessionInfo },
        "chat.history": history,
        "chat.send": send,
      },
    });
    if (scenario === "second rejection") {
      advertiseIdle(host);
      send.mockRejectedValueOnce(refusal);
    }
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    await resumeStoredChatOutboxes(host);
    expect(send).toHaveBeenCalledOnce();
    expect(host.chatQueue[0]?.sendState).toBe("failed");
    if (scenario !== "history Discard") {
      await retryQueuedChatMessage(host, a!.id, { source: "user" });
      const retry = requireRecord(send.mock.calls[1]?.[0], "reviewed retry");
      expect(retry.message).toBe("A");
      expect(retry.idempotencyKey).not.toBe(a!.sendRunId);
    }
    if (scenario !== "legacy Retry") {
      expect(send).toHaveBeenCalledTimes(scenario === "second rejection" ? 2 : 1);
      expect(host.chatQueue[0]?.sendState).toBe("failed");
      expect(removeQueuedMessage(host, a!.id, { discard: true })).toBe("removed");
      await resumeStoredChatOutboxes(host);
    }
    await waitForFast(() => expect(host.chatQueue).toEqual([]));
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({
      message: "B",
      idempotencyKey: b!.sendRunId,
    });
  },
);

it("uses legacy checks after a definite busy refusal, with the same key", async () => {
  useFakeClock();
  const [input] = await saveOffline("anchor", "A");
  const history = idleChatHistory();
  history.sessionInfo.sessionId = "original";
  const send = vi.fn(ack("started")).mockRejectedValueOnce(busyRefusal());
  const first = makeChatHost({ requestHandlers: { "chat.send": send } });
  advertiseIdle(first);
  const stop = chatOutboxOwner(first).subscribe(first);
  await resumeStoredChatOutboxes(first);
  expect(send.mock.calls[0]?.[0]).toMatchObject({
    requireIdle: true,
    idempotencyKey: input!.sendRunId,
  });
  first.connected = false;
  stop();
  const next = makeChatHost({
    requestHandlers: { "chat.send": send, "sessions.describe": { session: history.sessionInfo } },
  });
  onTestFinished(chatOutboxOwner(next).subscribe(next));
  await resumeStoredChatOutboxes(next);
  expect(requestCalls(next.request, "sessions.describe")).toHaveLength(1);
  expect(send.mock.calls[1]?.[0]).toMatchObject({
    expectedSessionId: "original",
    expectedLeafEntryId: "anchor",
    idempotencyKey: input!.sendRunId,
  });
  expect(send.mock.calls[1]?.[0]).not.toHaveProperty("requireIdle");
});

function busyRefusal() {
  return new GatewayRequestError({
    code: "UNAVAILABLE",
    message: "Busy",
    retryable: true,
    details: { reason: "chat-session-busy" },
  });
}

it("does not accelerate A's busy retry when B is submitted", async () => {
  useFakeClock();
  const [input] = await saveOffline("anchor", "A");
  const history = idleChatHistory();
  history.sessionInfo.sessionId = "original";
  const send = vi.fn(ack("ok")).mockRejectedValueOnce(busyRefusal());
  const host = makeChatHost({
    currentSessionId: "original",
    chatDisplayedLeafEntryId: "anchor",
    requestHandlers: { "chat.history": history, "chat.send": send },
  });
  advertiseIdle(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  await resumeStoredChatOutboxes(host);
  expect(send).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(200);
  host.chatMessage = "B";
  await handleSendChat(host);
  await vi.advanceTimersByTimeAsync(299);
  expect(send).toHaveBeenCalledOnce();
  expect(host.chatQueue.map((item) => item.text)).toEqual(["A", "B"]);
  await vi.advanceTimersByTimeAsync(1);
  await waitForFast(() => expect(send).toHaveBeenCalledTimes(3));
  expect(send.mock.calls[1]?.[0]).toMatchObject({
    message: "A",
    idempotencyKey: input!.sendRunId,
    requireIdle: true,
  });
  expect(send.mock.calls[2]?.[0]).toMatchObject({ message: "B" });
});

it.each(
  ["busy", "rejected"].flatMap((mode) =>
    ([undefined, "steer", "interrupt"] as const).map((queueMode) => ({ mode, queueMode })),
  ),
)(
  "keeps a $mode offline head ahead of a provisional $queueMode submission if startup proves idle",
  async ({ mode, queueMode }) => {
    useFakeClock();
    const [a] = await saveOffline("anchor", "A");
    const gate = createDeferred();
    const history = idleChatHistory();
    history.sessionInfo.sessionId = "original";
    const send = vi
      .fn(ack("ok"))
      .mockRejectedValueOnce(
        mode === "busy"
          ? busyRefusal()
          : new GatewayRequestError({ code: "INVALID_REQUEST", message: "Review the target" }),
      );
    const host = makeChatHost({
      currentSessionId: null,
      chatFollowUpMode: queueMode,
      requestHandlers: {
        "chat.send": send,
        "chat.startup": () => gate.promise.then(() => ({ ...history, sessionId: "original" })),
        "chat.history": history,
      },
    });
    advertiseIdle(host);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    const startup = loadChatHistory(host, { startup: true, deferBranches: true });
    await resumeStoredChatOutboxes(host);
    expect(send).toHaveBeenCalledOnce();
    expect(host.chatLoading).toBe(true);
    host.chatMessage = "B";
    const submit = handleSendChat(host);
    try {
      await vi.advanceTimersByTimeAsync(30);
      expect(host.chatQueue.map((item) => item.text)).toEqual(["A", "B"]);
      expect(host.chatQueue[1]?.queueMode).toBe(queueMode);
    } finally {
      gate.resolve();
      await Promise.all([startup, submit]);
    }
    expect(send).toHaveBeenCalledOnce();
    if (mode === "busy") {
      await vi.advanceTimersByTimeAsync(470);
      await waitForFast(() => expect(send).toHaveBeenCalledTimes(3));
      expect(send.mock.calls[1]?.[0]).toMatchObject({ message: "A", idempotencyKey: a!.sendRunId });
    } else {
      expect(host.chatQueue[0]?.sendState).toBe("failed");
      expect(removeQueuedMessage(host, a!.id, { discard: true })).toBe("removed");
      await resumeStoredChatOutboxes(host);
      expect(send).toHaveBeenCalledTimes(2);
    }
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ message: "B" });
    expect(send.mock.calls.at(-1)?.[0]).not.toHaveProperty("queueMode");
  },
);

it.each(["steer", "interrupt"] as const)(
  "keeps an explicit %s when startup confirms active work behind a rejected input",
  async (queueMode) => {
    const [a] = await saveOffline("anchor", "A");
    const gate = createDeferred();
    const sessionInfo = {
      ...idleChatHistory().sessionInfo,
      sessionId: "original",
      hasActiveRun: true,
      activeRunIds: ["current"],
      status: "running",
    };
    const send = vi
      .fn(ack("in_flight"))
      .mockRejectedValueOnce(
        new GatewayRequestError({ code: "INVALID_REQUEST", message: "Review the target" }),
      );
    const host = makeChatHost({
      currentSessionId: null,
      chatFollowUpMode: queueMode,
      requestHandlers: {
        "chat.send": send,
        "chat.startup": () =>
          gate.promise.then(() => ({ messages: [], sessionId: "original", sessionInfo })),
      },
    });
    advertiseIdle(host);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    const startup = loadChatHistory(host, { startup: true, deferBranches: true });
    await resumeStoredChatOutboxes(host);
    host.chatMessage = "B";
    const submit = handleSendChat(host);
    try {
      await waitForFast(() => expect(host.chatQueue[1]?.queueMode).toBe(queueMode));
      expect(send).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      await Promise.all([submit, startup]);
    }
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({ message: "B", queueMode });
    expect(host.chatQueue[0]).toMatchObject({ id: a!.id, sendState: "failed" });
  },
);

it.each(["original", "replacement"])(
  "binds Retry only to the reviewed session after a branch refresh (%s)",
  async (sessionId) => {
    const [input] = await saveOffline("anchor", "A");
    const gate = createDeferred();
    const history = idleChatHistory();
    history.sessionInfo.sessionId = sessionId;
    history.sessionInfo.activeLeafEntryId = "refreshed-leaf";
    const send = vi.fn(ack("started")).mockRejectedValueOnce(
      new GatewayRequestError({
        code: "INVALID_REQUEST",
        message: "Review the target",
        details: { reason: "active-leaf-changed" },
      }),
    );
    const host = makeChatHost({
      currentSessionId: "original",
      chatDisplayedLeafEntryId: "anchor",
      requestHandlers: {
        "chat.send": send,
        "chat.history": () => gate.promise.then(() => ({ ...history, sessionId })),
        "sessions.branches.list": { branches: [] },
      },
    });
    advertiseIdle(host);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    await resumeStoredChatOutboxes(host);
    expect(host.chatQueue[0]?.sendState).toBe("failed");
    expect(host.chatLoading).toBe(true);
    const retry = retryQueuedChatMessage(host, input!.id, { source: "user" });
    try {
      await vi.dynamicImportSettled();
      expect(send).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      await retry;
    }
    expect(host.chatDisplayedLeafEntryId).toBe("refreshed-leaf");
    expect(host.currentSessionId).toBe(sessionId);
    if (sessionId !== "original") {
      expect(send).toHaveBeenCalledOnce();
      expect(host.chatQueue[0]).toMatchObject({
        sendState: "failed",
        sendRunId: input!.sendRunId,
        sessionId: "original",
      });
      await retryQueuedChatMessage(host, input!.id, { source: "user" });
    }
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      message: "A",
      sessionId,
      expectedSessionId: sessionId,
      expectedLeafEntryId: "refreshed-leaf",
    });
    expect(requireRecord(send.mock.calls[1]?.[0], "retry").idempotencyKey).not.toBe(
      input!.sendRunId,
    );
  },
);

it("keeps the first guarded terminal timeout on the original key without admission proof", async () => {
  const [input] = await saveOffline("anchor", "A", "B");
  const send = vi.fn(ack("timeout"));
  const host = makeChatHost({ requestHandlers: { "chat.send": send } });
  advertiseIdle(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  await resumeStoredChatOutboxes(host);
  expect(host.chatQueue[0]).toMatchObject({ sendState: "held", sendRunId: input!.sendRunId });
  await retryQueuedChatMessage(host, input!.id, { source: "user" });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(host.chatQueue).toHaveLength(2);
});

async function loseGuardedAck() {
  const [input] = await saveOffline("anchor", "Lost receipt");
  const first = makeChatHost({
    requestHandlers: {
      "chat.send": () => {
        throw new Error("gateway closed (1006)");
      },
    },
  });
  advertiseIdle(first);
  const stop = chatOutboxOwner(first).subscribe(first);
  await resumeStoredChatOutboxes(first);
  stop();
  const before = requestCalls(first.request, "chat.send");
  expect(before).toHaveLength(1);
  expect(before[0]?.[1]).toMatchObject({
    sessionId: "original",
    expectedSessionId: "original",
    expectedLeafEntryId: "anchor",
    idempotencyKey: input!.sendRunId,
    requireIdle: true,
  });
  return { input: input!, sent: before[0]![1] };
}

it.each([
  "retry",
  "peer stop",
  "reload",
  "receipt",
  "busy",
  "stale owner",
  "legacy",
  "in flight reload",
  "live disconnect",
  "live receipt",
  "late proof",
])("requires live user consent after a proven guarded stop (%s)", async (scenario) => {
  const { input, sent } = await loseGuardedAck();
  const retryAbortedAttempt = crypto.randomUUID();
  const stopped = {
    runId: input.sendRunId,
    status: "timeout",
    summary: "aborted",
    stopReason: "rpc",
    endedAt: Date.now(),
    retryAbortedAttempt,
  };
  const send = vi.fn<(params: unknown) => unknown>(ack("started"));
  if (scenario === "late proof") {
    send.mockReturnValueOnce({ ...stopped, retryAbortedAttempt: undefined });
  }
  send.mockReturnValueOnce(stopped);
  const history = {
    ...idleChatHistory(),
    sessionId: "original",
    inputReceipts: [{ runId: input.sendRunId, state: "consumed", consumedByEventId: "turn" }],
  };
  history.sessionInfo.sessionId = "original";
  const host = makeChatHost({
    currentSessionId: "original",
    chatDisplayedLeafEntryId: "anchor",
    requestHandlers: {
      "chat.send": send,
      "chat.history": history,
      "chat.abort": { aborted: true },
    },
  });
  advertiseIdle(host);
  const detach = chatOutboxOwner(host).subscribe(host);
  onTestFinished(detach);
  await resumeStoredChatOutboxes(host);
  if (scenario === "late proof") {
    expect(host.chatQueue[0]).toMatchObject({ sendState: "held", sendRunId: input.sendRunId });
    expect(send.mock.calls).toEqual([[sent]]);
    send.mockClear();
    await retryQueuedChatMessage(host, input.id, { source: "user" });
  }
  const held = { sendRunId: input.sendRunId, sendState: "held", retryAbortedAttempt };
  expect(host.chatQueue[0]).toMatchObject(held);
  await retryQueuedChatMessage(host, input.id, { source: "automatic", canDispatch: () => true });
  await resumeStoredChatOutboxes(host);
  expect(send.mock.calls).toEqual([[sent]]);
  if (scenario === "live disconnect" || scenario === "live receipt") {
    const response = createDeferred();
    send.mockImplementationOnce(() =>
      response.promise.then(() => ({ runId: input.sendRunId, status: "started" })),
    );
    const waiting = retryQueuedChatMessage(host, input.id, { source: "user" });
    try {
      await waitForFast(() => expect(send).toHaveBeenCalledTimes(2));
      host.connected = false;
      host.connectionEpoch += 1;
      markQueuedChatSendsWaitingForReconnect(host);
      host.chatSending = false;
      host.chatSendingScopeKey = null;
    } finally {
      response.resolve();
      await waiting;
    }
    host.connected = true;
    await resumeStoredChatOutboxes(host);
    expect(send).toHaveBeenCalledTimes(2);
    expect(host.chatQueue[0]).toMatchObject(held);
    if (scenario === "live receipt") {
      await loadChatHistory(host, { deferBranches: true });
      expect(listStoredChatOutboxes(host)).toEqual([]);
      await retryQueuedChatMessage(host, input.id, { source: "user" });
      expect(send).toHaveBeenCalledTimes(2);
      return;
    }
    detach();
    reloadChatDocumentStorage([]);
    const next = makeChatHost({
      currentSessionId: "original",
      requestHandlers: { "chat.send": send },
    });
    onTestFinished(chatOutboxOwner(next).subscribe(next));
    await resumeStoredChatOutboxes(next);
    expect(send).toHaveBeenCalledTimes(2);
    expect(next.chatQueue[0]).toMatchObject(held);
    await retryQueuedChatMessage(next, input.id, { source: "user" });
    const confirmation = { ...requireRecord(sent, "original"), retryAbortedAttempt };
    expect(send.mock.calls).toEqual([[sent], [confirmation], [confirmation]]);
    expect(listStoredChatOutboxes(next)).toEqual([]);
    return;
  }
  if (scenario === "in flight reload") {
    const response = createDeferred();
    send.mockImplementationOnce(() =>
      response.promise.then(() => ({ runId: input.sendRunId, status: "started" })),
    );
    const waiting = retryQueuedChatMessage(host, input.id, { source: "user" });
    try {
      await waitForFast(() => expect(send).toHaveBeenCalledTimes(2));
      host.connected = false;
      detach();
      reloadChatDocumentStorage([]);
      const next = makeChatHost({
        currentSessionId: "original",
        requestHandlers: { "chat.send": send },
      });
      onTestFinished(chatOutboxOwner(next).subscribe(next));
      await resumeStoredChatOutboxes(next);
      expect(send).toHaveBeenCalledTimes(2);
      expect(next.chatQueue[0]).toMatchObject(held);
    } finally {
      response.resolve();
      await waiting;
    }
    return;
  }
  if (scenario === "legacy") {
    send.mockImplementationOnce(() => {
      throw new GatewayRequestError({
        code: "INVALID_REQUEST",
        message: "unexpected property 'retryAbortedAttempt'",
      });
    });
    await retryQueuedChatMessage(host, input.id, { source: "user" });
    await resumeStoredChatOutboxes(host);
    expect(host.chatQueue[0]).toMatchObject({ sendRunId: input.sendRunId, sendState: "held" });
    expect(send.mock.calls).toEqual([
      [sent],
      [{ ...requireRecord(sent, "original"), retryAbortedAttempt }],
    ]);
    return;
  }
  if (scenario === "busy") {
    host.chatRunId = "other";
    await retryQueuedChatMessage(host, input.id, { source: "user" });
    host.chatRunId = null;
    await resumeStoredChatOutboxes(host);
    expect(send).toHaveBeenCalledOnce();
    expect(host.chatQueue[0]).toMatchObject(held);
  }
  if (
    scenario === "peer stop" ||
    scenario === "stale owner" ||
    scenario === "reload" ||
    scenario === "receipt"
  ) {
    const patch = createDeferred<boolean>();
    detach();
    const pending = makeChatHost({
      currentSessionId: "original",
      pendingSettingsPatches: { "agent:main": patch.promise },
      requestHandlers: {
        "chat.send": send,
        "chat.history": history,
        "chat.abort": { aborted: true },
      },
    });
    const release = chatOutboxOwner(pending).subscribe(pending);
    onTestFinished(release);
    const waiting = retryQueuedChatMessage(pending, input.id, { source: "user" });
    try {
      await vi.dynamicImportSettled();
      expect(listStoredChatOutboxes(pending)[0]?.queue[0]).toMatchObject(held);
      if (scenario === "peer stop") {
        const peer = makeChatHost({ currentSessionId: "original", requestHandlers: {} });
        peer.client = pending.client;
        onTestFinished(chatOutboxOwner(peer).subscribe(peer));
        await handleAbortChat(peer, { scope: "session" });
      } else if (scenario === "receipt") {
        await loadChatHistory(pending, { deferBranches: true });
      } else {
        pending.connected = false;
        if (scenario === "reload") {
          release();
          reloadChatDocumentStorage([]);
        }
      }
    } finally {
      patch.resolve(true);
      await waiting;
    }
    const restored = makeChatHost({
      currentSessionId: "original",
      requestHandlers: { "chat.send": send },
    });
    onTestFinished(chatOutboxOwner(restored).subscribe(restored));
    await resumeStoredChatOutboxes(restored);
    expect(send).toHaveBeenCalledOnce();
    if (scenario === "receipt") {
      expect(listStoredChatOutboxes(restored)).toEqual([]);
    } else {
      expect(restored.chatQueue[0]).toMatchObject(held);
    }
    return;
  }
  await retryQueuedChatMessage(host, input.id, { source: "user" });
  expect(send.mock.calls).toEqual([
    [sent],
    [{ ...requireRecord(sent, "original"), retryAbortedAttempt }],
  ]);
  expect(host.chatRunId).toBe(input.sendRunId);
  expect(listStoredChatOutboxes(host)).toEqual([]);
});

it("keeps a guarded send identical after losing the ACK and reconnecting without the capability", async () => {
  const { sent } = await loseGuardedAck();
  const next = makeChatHost({
    currentSessionId: "different",
    chatDisplayedLeafEntryId: "different-leaf",
    requestHandlers: { "chat.send": ack("in_flight") },
  });
  onTestFinished(chatOutboxOwner(next).subscribe(next));
  await resumeStoredChatOutboxes(next);
  expect(requestCalls(next.request, "chat.send").map(([, p]) => p)).toEqual([sent]);
  expect(listStoredChatOutboxes(next)).toEqual([]);
});

it("keeps a guarded replay under review after legacy validation until its receipt arrives", async () => {
  const { input, sent } = await loseGuardedAck();
  const send = vi.fn((params: unknown) => {
    if ("requireIdle" in requireRecord(params, "legacy send")) {
      throw new GatewayRequestError({
        code: "INVALID_REQUEST",
        message: "invalid chat.send params: at root: unexpected property 'requireIdle'",
      });
    }
    return ack("started")(params);
  });
  const legacy = makeChatHost({ requestHandlers: { "chat.send": send } });
  const stop = chatOutboxOwner(legacy).subscribe(legacy);
  await resumeStoredChatOutboxes(legacy);
  stop();

  const history = { ...idleChatHistory(), sessionId: "original" };
  history.sessionInfo.sessionId = "original";
  const host = makeChatHost({
    currentSessionId: "original",
    chatDisplayedLeafEntryId: "newer-leaf",
    requestHandlers: {
      "chat.send": send,
      "chat.history": vi
        .fn()
        .mockReturnValueOnce(history)
        .mockReturnValue({
          ...history,
          inputReceipts: [{ runId: input.sendRunId, state: "consumed", consumedByEventId: "turn" }],
        }),
    },
  });
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  await resumeStoredChatOutboxes(host);
  await loadChatHistory(host, { deferBranches: true });
  expect(send).toHaveBeenCalledOnce();
  await retryQueuedChatMessage(host, input.id, { source: "user" });
  expect(send.mock.calls).toEqual([[sent], [sent]]);
  expect(host.chatQueue[0]).toMatchObject({ sendState: "held", sendRunId: input.sendRunId });
  await loadChatHistory(host, { deferBranches: true });
  expect(requestCalls(host.request, "chat.history").at(-1)?.[1]).toMatchObject({
    inputRunIds: [input.sendRunId],
  });
  expect(listStoredChatOutboxes(host)).toEqual([]);
  await retryQueuedChatMessage(host, input.id, { source: "user" });
  expect(send).toHaveBeenCalledTimes(2);
});

it.each(["payload", "attachment", "capable peer"])(
  "keeps the guarded request after a legacy refusal and a subsequent %s rejection",
  async (mode) => {
    const first = makeChatHost({
      connected: false,
      currentSessionId: "original",
      chatDisplayedLeafEntryId: "anchor",
      chatMessage: "Retained input",
      chatAttachments: [createStagedAttachment("retained")],
      requestHandlers: {
        "chat.send": () => {
          throw new Error("gateway closed (1006)");
        },
      },
    });
    await handleSendChat(first);
    const input = first.chatQueue[0]!;
    advertiseIdle(first);
    const stop = chatOutboxOwner(first).subscribe(first);
    first.connected = true;
    await resumeStoredChatOutboxes(first);
    stop();
    const sent = requestCalls(first.request, "chat.send")[0]![1];
    expect(sent).toMatchObject({ requireIdle: true, idempotencyKey: input.sendRunId });

    const send = vi.fn(ack("in_flight")).mockRejectedValueOnce(
      new GatewayRequestError({
        code: "INVALID_REQUEST",
        message: "invalid chat.send params: at root: unexpected property 'requireIdle'",
      }),
    );
    const next = makeChatHost({ requestHandlers: { "chat.send": send } });
    const detach = chatOutboxOwner(next).subscribe(next);
    await resumeStoredChatOutboxes(next);
    expect(send.mock.calls).toEqual([[sent]]);
    expect(next.chatQueue[0]?.sendState).toBe("held");
    advertiseIdle(next);
    if (mode === "attachment") {
      next.hello = {
        ...next.hello!,
        policy: { attachments: { maxBytes: 1, maxImageBytes: 1 } },
      };
    } else {
      send.mockRejectedValueOnce(
        mode === "payload"
          ? new GatewayPayloadLimitError(1000, 500)
          : new GatewayRequestError({ code: "INVALID_REQUEST", message: "Review the target" }),
      );
    }
    await retryQueuedChatMessage(next, input.id, { source: "user" });
    expect(send).toHaveBeenCalledTimes(mode === "attachment" ? 1 : 2);
    detach();

    const restored = makeChatHost({
      currentSessionId: "different",
      chatDisplayedLeafEntryId: "newer-leaf",
      requestHandlers: { "chat.send": send },
    });
    advertiseIdle(restored);
    onTestFinished(chatOutboxOwner(restored).subscribe(restored));
    await resumeStoredChatOutboxes(restored);
    expect(send).toHaveBeenCalledTimes(mode === "attachment" ? 1 : 2);
    expect(restored.chatQueue[0]).toMatchObject({
      sendState: "held",
      sendRunId: input.sendRunId,
      sendAttempts: 1,
      offlineTarget: "guarded",
      sessionId: "original",
      expectedLeafEntryId: "anchor",
    });
    await retryQueuedChatMessage(restored, input.id, { source: "user" });
    expect(send).toHaveBeenCalledTimes(mode === "attachment" ? 2 : 3);
    expect(send.mock.calls.at(-1)).toEqual([sent]);
    expect(listStoredChatOutboxes(restored)).toEqual([]);
  },
);

it.each(["retry", "receipt", "unattempted"])(
  "preserves guarded custody across reload during a picker wait (%s)",
  async (scenario) => {
    const replay = scenario === "unattempted" ? undefined : await loseGuardedAck();
    const input = replay?.input ?? (await saveOffline("anchor", "New input"))[0]!;
    if (replay) {
      const legacy = makeChatHost({
        requestHandlers: {
          "chat.send": () => {
            throw new GatewayRequestError({
              code: "INVALID_REQUEST",
              message: "invalid chat.send params: at root: unexpected property 'requireIdle'",
            });
          },
        },
      });
      const stop = chatOutboxOwner(legacy).subscribe(legacy);
      await resumeStoredChatOutboxes(legacy);
      stop();
      expect(legacy.chatQueue[0]?.sendState).toBe("held");
    }
    const patch = createDeferred<boolean>();
    const pending = makeChatHost({
      currentSessionId: "original",
      pendingSettingsPatches: { "agent:main": patch.promise },
      requestHandlers: {},
    });
    advertiseIdle(pending);
    const detach = chatOutboxOwner(pending).subscribe(pending);
    const dispatch = replay
      ? retryQueuedChatMessage(pending, input.id, { source: "user" })
      : resumeStoredChatOutboxes(pending);
    try {
      await waitForFast(() => expect(pending.chatQueue[0]?.sendState).toBe("waiting-model"));
      expect(requestCalls(pending.request, "chat.send")).toEqual([]);
      const stored = listStoredChatOutboxes(pending)[0]!.queue[0]!;
      expect.soft(stored).toMatchObject({
        sendState: replay ? "held" : "failed",
        sendRunId: input.sendRunId,
        sendAttempts: replay ? 1 : 0,
      });
      pending.connected = false;
      detach();
      reloadChatDocumentStorage([]);
      const restored = makeChatHost({
        currentSessionId: scenario === "receipt" ? "original" : "replacement",
        chatDisplayedLeafEntryId: "newer-leaf",
        requestHandlers: {
          "chat.send": ack("in_flight"),
          "chat.history": {
            ...idleChatHistory(),
            sessionId: "original",
            inputReceipts: [
              { runId: input.sendRunId, state: "consumed", consumedByEventId: "turn" },
            ],
          },
        },
      });
      advertiseIdle(restored);
      onTestFinished(chatOutboxOwner(restored).subscribe(restored));
      await resumeStoredChatOutboxes(restored);
      expect(requestCalls(restored.request, "chat.send")).toEqual([]);
      if (scenario === "receipt") {
        await loadChatHistory(restored, { deferBranches: true });
        expect(listStoredChatOutboxes(restored)).toEqual([]);
      }
      await retryQueuedChatMessage(restored, input.id, { source: "user" });
      const sends = requestCalls(restored.request, "chat.send").map(([, params]) => params);
      if (replay) {
        expect(sends).toEqual(scenario === "receipt" ? [] : [replay.sent]);
      } else {
        expect(sends).toMatchObject([
          {
            sessionId: "replacement",
            expectedLeafEntryId: "newer-leaf",
            idempotencyKey: expect.not.stringMatching(input.sendRunId!),
          },
        ]);
      }
    } finally {
      patch.resolve(false);
      await dispatch;
    }
  },
);

it("holds unbound attempted sends until review has a conversation identity", async () => {
  const host = makeChatHost({
    currentSessionId: "reviewed-physical-session",
    chatQueue: [
      queued("unbound-attempt", "Retained input", 1, "waiting-reconnect", {
        sendRunId: "original-unbound-key",
        sendAttempts: 1,
      }),
    ],
    requestHandlers: { "chat.send": ack("ok") },
  });
  const sessionKey = host.sessionKey;
  admitHostQueueItems(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));

  await resumeStoredChatOutboxes(host);

  expect(requestCalls(host.request, "chat.send")).toEqual([]);
  expect(host.chatQueue[0]).toMatchObject({
    text: "Retained input",
    sendState: "held",
    sendRunId: "original-unbound-key",
    sendAttempts: 1,
  });
  host.currentSessionId = null;
  await retryQueuedChatMessage(host, "unbound-attempt", { source: "user" });
  expect(requestCalls(host.request, "chat.send")).toEqual([]);
  expect(listStoredChatOutboxes(host)[0]?.queue[0]?.sendState).toBe("held");
  host.currentSessionId = "reviewed-physical-session";
  chatOutboxOwner(host).syncHost(host);

  await retryQueuedChatMessage(host, "unbound-attempt", { source: "user" });

  const sends = requestCalls(host.request, "chat.send");
  expect(sends).toHaveLength(1);
  expect(sends[0]?.[1]).toMatchObject({
    sessionKey,
    sessionId: "reviewed-physical-session",
    idempotencyKey: "original-unbound-key",
    message: "Retained input",
  });
  await waitForFast(() => expect(host.chatQueue).toEqual([]));
});

it.each(["idle", "active"] as const)(
  "retries only the selected stopped message once the session is idle (initially %s)",
  async (initialState) => {
    const history = idleChatHistory();
    const host = makeChatHost({
      chatRunId: initialState === "active" ? "ongoing-run" : null,
      chatQueue: [
        queued("sibling", "Leave this parked", 1, "waiting-idle"),
        queued("target", "Retry this prompt", 2, "held"),
      ],
      requestHandlers: {
        "sessions.abort": { status: "aborted" },
        "chat.history": (): typeof history =>
          host.chatRunId
            ? {
                ...history,
                sessionInfo: { ...history.sessionInfo, hasActiveRun: true, status: "running" },
              }
            : history,
        "chat.send": ack("ok"),
      },
    });
    admitHostQueueItems(host);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    onTestFinished(() => setChatQueuePaused(host, false));

    await handleAbortChat(host, { scope: "session" });
    expect(parkedChatQueueRows(host)).toEqual(new Set(["sibling", "target"]));
    await retryQueuedChatMessage(host, "target", { source: "automatic", canDispatch: () => true });
    expect(requestCalls(host.request, "chat.send")).toEqual([]);
    expect(host.chatQueue.find((row) => row.id === "target")?.sendState).toBe("held");
    await retryQueuedChatMessage(host, "target", { source: "user" });
    if (initialState === "active") {
      expect(requestCalls(host.request, "chat.send")).toEqual([]);
      host.chatRunId = null;
      await flushChatQueueForEvent(host);
    }

    expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toMatchObject([
      { message: "Retry this prompt" },
    ]);
    expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([{ id: "sibling" }]);
    expect(parkedChatQueueRows(host)?.has("sibling")).toBe(true);
  },
);

it("replays attempted durable and memory-only sends FIFO with their original keys", async () => {
  const attempted = (id: string, createdAt: number, text = `Attempted ${id}`): ChatQueueItem => ({
    id,
    text,
    createdAt,
    sendState: "waiting-reconnect",
    sendRunId: `run-${id}`,
    sessionId: "original-physical-session",
    sendAttempts: 1,
    sendRequestStartedAtMs: createdAt,
  });
  const host = makeChatHost({
    connected: false,
    currentSessionId: "original-physical-session",
    chatRunId: "stale-local-run",
    chatStream: "The socket missed this run's terminal event",
    chatQueue: [attempted("a", 1), attempted("c", 3)],
    requestHandlers: { "chat.send": ack("in_flight") },
  });
  admitHostQueueItems(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  keepVolatileQueuedMessage(
    host,
    host.sessionKey,
    { ...attempted("b", 2, "Memory-only attempt"), orderKey: 2 },
    undefined,
    { retryable: true },
  );

  await resumeStoredChatOutboxes(host);
  expect(requestCalls(host.request, "chat.send")).toEqual([]);

  host.connected = true;
  host.connectionEpoch += 1;
  await resumeStoredChatOutboxes(host);

  expect(
    requestCalls(host.request, "chat.send").map(
      (call) => requireRecord(call[1], "replayed send").idempotencyKey,
    ),
  ).toEqual(["run-a", "run-b", "run-c"]);
  expect(listStoredChatOutboxes(host)).toEqual([]);
  expect(host.chatQueue).toEqual([]);
  expect(chatOutboxOwner(host).hasVolatile(host, "b")).toBe(false);
});
