import { hasOperatorSelfReadAccess } from "../../app/operator-access.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import type { SessionSelectionHost } from "../../lib/sessions/navigation.ts";
import type { ChatOutboxHost } from "./chat-outbox-owner.projection.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import type { ChatState } from "./chat-state-contract.ts";

type SendingState = ChatOutboxHost & { chatSending: boolean };

export function syncChatSending(host: SendingState & Pick<ChatState, "hello">): void {
  const auth = host.hello?.auth;
  if (
    host.connected &&
    host.client?.recoveryScopeReady === false &&
    !host.client.offlineRecoveryRetired &&
    auth?.recoveryScope &&
    auth.recoveryScope === host.client.recoveryScope &&
    hasOperatorSelfReadAccess(auth) &&
    host.chatQueue.length
  ) {
    const scope = JSON.stringify([
      host.settings?.gatewayUrl?.trim() || "default",
      auth.recoveryScope,
    ]);
    if (host.chatQueue.every((item) => item.storageScope === scope)) {
      return;
    }
  }
  chatOutboxOwner(host).syncSending(host);
}

export function resetChatSending(host: SendingState): void {
  chatOutboxOwner(host).resetSending(host);
}

export function beginChatSending(
  host: SendingState,
  matchesSelection: (selection: SessionSelectionHost) => boolean,
  scope?: StoredChatOutboxScope,
): () => void {
  return chatOutboxOwner(host).beginSending(host, matchesSelection, scope);
}
