import {
  normalizeSessionProjectionRunId,
  readAssistantStreamSegmentIdentity,
  readSessionMessageIdentity,
  readSessionMessageSequence,
} from "@openclaw/gateway-client/browser";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { readPluginNoticeView } from "../../../../src/shared/plugin-notice.js";
import { accumulatedStreamText, trimAccumulatedStreamPrefix } from "../../lib/chat/chat-types.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { normalizeRoleForGrouping } from "../../lib/chat/message-normalizer.ts";
import { resolveChatAgentId } from "./chat-agent-id.ts";
import { hasNestedAutomationCreationCall } from "./chat-automation-projection-loader.ts";
import { retainPersistedStreamPrefix } from "./chat-history-live-stream.ts";
import type { ChatState } from "./chat-state-contract.ts";
import {
  getChatRunProjection,
  getChatSessionProjection,
  readChatSessionProjectionScope,
  reduceChatSessionProjection,
  setActiveChatRun,
} from "./history-merge.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";
import { prunePersistedAssistantStreamSegments } from "./stream-segment-pruning.ts";
import { buildToolStreamIdentity, extractToolMessageRefs } from "./tool-stream-identity.ts";
import { resetToolStreamRun } from "./tool-stream-state.ts";

type SessionMessageApplySource =
  | { kind: "history-delta" }
  | { kind: "live"; activeRunId: string | null };

export function applySessionMessagePayload(
  state: ChatState,
  payload: unknown,
  runActive: boolean | undefined,
  source: SessionMessageApplySource,
): void {
  const event = asNonArrayRecord(payload);
  const sourceMessage = event.message;
  const sourceRecord = asNonArrayRecord(sourceMessage);
  const sourceMetadata = asNonArrayRecord(sourceRecord["__openclaw"]);
  const incoming = readSessionMessageIdentity(sourceMessage, event);
  if (!incoming) {
    return;
  }
  const isAssistant = incoming.role === "assistant";
  const scope = readChatSessionProjectionScope(state, { agentId: resolveChatAgentId(state) });
  const producerRunId =
    incoming.runId === normalizeSessionProjectionRunId(event.runId ?? sourceMetadata.runId)
      ? incoming.runId
      : null;
  let assistantOwnerRunId: string | null = null;
  const isLiveNotice = incoming.id && !incoming.isImported && readPluginNoticeView(sourceRecord);
  if (source.kind === "live" && incoming.role !== "user" && !isLiveNotice) {
    const isPreviousRunAssistant =
      isAssistant &&
      incoming.sequence !== null &&
      incoming.runId &&
      source.activeRunId &&
      incoming.runId !== source.activeRunId;
    if (!isPreviousRunAssistant) {
      const ownedMessage = incoming.id && !incoming.isImported;
      const ownedProducer = ownedMessage && incoming.sequence !== null && producerRunId;
      const nestedAutomationCreation =
        ownedProducer &&
        incoming.role === "custom" &&
        hasNestedAutomationCreationCall(sourceRecord);
      let ownerRunId: string | null = null;
      if (
        ownedMessage &&
        (isAssistant
          ? producerRunId || (!incoming.runId && runActive !== true)
          : nestedAutomationCreation ||
            (ownedProducer && normalizeRoleForGrouping(incoming.role) === "tool"))
      ) {
        const recent = state.lastLocalTerminalReconcile;
        ownerRunId =
          source.activeRunId || (recent?.sessionKey === state.sessionKey ? recent.runId : null);
        if (producerRunId) {
          if (producerRunId !== ownerRunId) {
            ownerRunId = null;
          }
        } else if (ownerRunId && !source.activeRunId) {
          const projectedText = extractText(
            getChatSessionProjection(state, scope).runs[ownerRunId]?.message,
          )?.trim();
          if (!projectedText || projectedText !== extractText(sourceMessage)?.trim()) {
            ownerRunId = null;
          }
        }
      }
      assistantOwnerRunId = isAssistant ? ownerRunId : null;
      if (!ownerRunId) {
        const deliveryMirror = asNonArrayRecord(sourceRecord.openclawDeliveryMirror);
        if (
          !isAssistant ||
          source.activeRunId ||
          !ownedProducer ||
          deliveryMirror.kind !== "message-tool-source-reply" ||
          deliveryMirror.final !== false
        ) {
          return;
        }
      }
    }
  }
  if (
    incoming.isImported &&
    !incoming.externalSource &&
    readSessionMessageSequence(sourceMessage) === null
  ) {
    return;
  }
  if (!incoming.id && !incoming.idempotencyKey && incoming.sequence === null) {
    return;
  }
  const message = {
    ...sourceRecord,
    __openclaw: {
      ...sourceMetadata,
      ...(incoming.id ? { id: incoming.id } : {}),
      ...(incoming.idempotencyKey ? { idempotencyKey: incoming.idempotencyKey } : {}),
      ...(incoming.sequence !== null ? { seq: incoming.sequence } : {}),
      ...(producerRunId ? { runId: producerRunId } : {}),
    },
  };
  const previousMessages = state.chatMessages;
  const projection = reduceChatSessionProjection(
    state,
    {
      type: "messagePersisted",
      message,
      envelope: assistantOwnerRunId ? { ...event, runId: assistantOwnerRunId } : event,
    },
    { scope, runActive },
  );
  if (isAssistant && projection.messages.includes(message)) {
    prunePersistedAssistantStreamSegments(state, message);
    const messageSeq = incoming.sequence;
    let preserveTail = false;
    if (assistantOwnerRunId && sourceRecord.stopReason === "toolUse" && messageSeq !== null) {
      const saved = extractText(message);
      const refs = extractToolMessageRefs(message);
      const segments = state.chatStreamSegments;
      const index = segments.findIndex(
        (part) =>
          !part.itemId &&
          part.runId === assistantOwnerRunId &&
          refs.some(({ id }) => part.toolCallId === id),
      );
      const bound = segments[index];
      const snapshot = bound?.text ?? state.chatStream;
      const prefix = accumulatedStreamText(bound ? segments.slice(0, index) : segments);
      if (saved && snapshot && saved === trimAccumulatedStreamPrefix(snapshot, prefix)) {
        if (bound) {
          state.chatStreamSegments = segments.with(index, { ...bound, persisted: true });
          const call =
            bound.toolCallId &&
            state.toolStreamById.get(
              buildToolStreamIdentity(assistantOwnerRunId, bound.toolCallId),
            );
          preserveTail =
            bound.persisted === true ||
            state.chatStream !== snapshot ||
            Boolean(
              call &&
              call.widgetLeadingTextSeq !== undefined &&
              call.widgetLeadingTextSeq !== getChatRunProjection(state, assistantOwnerRunId)?.seq,
            );
          if (!preserveTail) {
            state.chatStream = null;
            state.chatStreamStartedAt = null;
          }
        } else {
          const calls = refs.flatMap(({ id }) => {
            const call = state.toolStreamById.get(buildToolStreamIdentity(assistantOwnerRunId, id));
            return call ? [call] : [];
          });
          const sequence = getChatRunProjection(state, assistantOwnerRunId)?.seq;
          const committed = calls.length
            ? calls.some(
                (call) =>
                  !call.resultReceived &&
                  (call.widgetLeadingTextSeq === undefined ||
                    call.widgetLeadingTextSeq === sequence),
              )
            : refs.length > 0 &&
              state.chatRunId === assistantOwnerRunId &&
              projection.messages.at(-1) === message &&
              !readAssistantStreamSegmentIdentity(message) &&
              !previousMessages.some(
                (entry) => (readSessionMessageSequence(entry) ?? -1) >= messageSeq,
              );
          if (committed) {
            retainPersistedStreamPrefix(state);
          }
        }
      }
    }
    if (
      assistantOwnerRunId &&
      (runActive === false ||
        (!preserveTail &&
          (normalizeSessionProjectionRunId(event.runId) === assistantOwnerRunId ||
            incoming.idempotencyKey === `cli-assistant:${assistantOwnerRunId}`) &&
          !readAssistantStreamSegmentIdentity(message)))
    ) {
      state.chatStream = null;
      state.chatStreamStartedAt = null;
      if (runActive === false) {
        resetToolStreamRun(state, assistantOwnerRunId, { preserveInlineViews: true });
      }
    }
  }
  const steerTargetRunId = persistedSteerTargetRunId(message);
  const currentRunId = state.chatRunId;
  if (
    incoming.role === "user" &&
    (runActive === true || (runActive === undefined && currentRunId === steerTargetRunId)) &&
    incoming.runId &&
    steerTargetRunId &&
    (!currentRunId || currentRunId === steerTargetRunId || currentRunId === incoming.runId)
  ) {
    setActiveChatRun(state, steerTargetRunId);
  }
}
