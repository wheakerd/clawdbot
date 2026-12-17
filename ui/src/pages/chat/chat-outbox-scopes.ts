import type { GatewayEventFrame } from "../../api/gateway.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import {
  listStoredChatOutboxes,
  readStoredChatOutbox,
  type StoredChatOutbox,
} from "../../lib/chat/outbox-store-projection.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import {
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
  normalizeAgentId,
  resolveUiConversationIdentity,
} from "../../lib/sessions/session-key.ts";
import { readSessionChangedEvent } from "../../lib/sessions/session-row-reconcile.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  chatOutboxOwner,
  chatOutboxPaneBinding,
  type ChatOutboxPaneBinding,
} from "./chat-outbox-owner.ts";
import type { ChatHost } from "./chat-send-contract.ts";

const recoveryPanes = new WeakMap<
  ChatOutboxPaneBinding,
  { host: ChatHost; isCurrent: () => boolean }
>();

export function noteRecoveryPane(host: ChatHost, owner = chatOutboxOwner(host)): void {
  const binding = chatOutboxPaneBinding(host);
  if (binding?.owner === owner && !recoveryPanes.get(binding)?.isCurrent()) {
    recoveryPanes.set(binding, { host, isCurrent: captureChatConnectionOwner(host) });
  }
}

export function captureOfflineDelivery(
  host: ChatHost,
  { sessionKey, agentId }: StoredChatOutboxScope,
) {
  const owner = chatOutboxOwner(host);
  const { ownerGatewayKey } = owner;
  const client = host.client;
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const matches = (pane: ChatHost) =>
    pane.client === client &&
    outboxOwnerKey(pane) === ownerGatewayKey &&
    visibleSessionMatches(pane, sessionKey, agentId);
  const attached = () =>
    chatOutboxPaneBinding(host) !== null &&
    connectionIsCurrent() &&
    outboxOwnerKey(host) === ownerGatewayKey;
  const ownsView = () => attached() && visibleSessionMatches(host, sessionKey, agentId);
  const resolve = () => {
    if (ownsView()) {
      return host;
    }
    for (const binding of owner.paneBindings()) {
      const candidate = recoveryPanes.get(binding);
      if (candidate?.isCurrent() && matches(candidate.host)) {
        return candidate.host;
      }
    }
    return undefined;
  };
  return {
    isCurrent: matches(host) ? ownsView : () => attached() && !resolve(),
    resolve,
  };
}

export function readChatOutboxLane(
  host: ChatHost,
  scope: StoredChatOutboxScope,
): StoredChatOutbox | null {
  const stored = readStoredChatOutbox(host, scope);
  const queue = chatOutboxOwner(host).snapshot(host, scope, stored?.queue ?? []);
  return queue.length ? { ...scope, queue } : null;
}

export function collectChatOutboxes(host: ChatHost, event?: GatewayEventFrame): StoredChatOutbox[] {
  const owner = chatOutboxOwner(host);
  owner.syncHost(host, { notify: false });
  noteRecoveryPane(host, owner);
  const eventScope = event ? readSessionChangedEvent(event.payload) : undefined;
  if (event && !eventScope) {
    return [];
  }
  const scopes = new Map(
    listStoredChatOutboxes(host).map((outbox) => [storedChatOutboxScopeKey(outbox), outbox]),
  );
  for (const item of owner.allItems(host)) {
    const scope = resolveUiConversationIdentity(
      host,
      item.sessionKey ?? host.sessionKey,
      item.agentId,
    );
    const key = storedChatOutboxScopeKey(scope);
    if (!scopes.has(key)) {
      const outbox = readChatOutboxLane(host, scope);
      if (outbox) {
        scopes.set(key, outbox);
      }
    }
  }
  return [...scopes.values()].filter(
    (outbox) =>
      !eventScope ||
      (areUiSessionKeysEquivalent(outbox.sessionKey, eventScope.key) &&
        (!isUiGlobalSessionKey(outbox.sessionKey) ||
          (eventScope.agentId !== null &&
            outbox.agentId === normalizeAgentId(eventScope.agentId)))),
  );
}
