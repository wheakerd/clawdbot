import { computeBackoff } from "@openclaw/retry";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ChatHost } from "./chat-send-contract.ts";

export type RetryGuard = {
  resolveOwner?: () => ChatHost | undefined;
  awaitingIdle?: boolean;
  interruptDelayMs?: number;
  interruptId?: string;
  resume?: () => void;
  matchesSession?: (sessionKey: string) => boolean;
};

type RetryTimer = {
  timer: ReturnType<typeof setTimeout>;
  connectionEpoch: number | undefined;
  host: ChatHost;
  guard?: RetryGuard;
};

type RetryState = {
  attempts: Map<string | undefined, number>;
  timers: Map<string | undefined, RetryTimer>;
};

export const CHAT_OUTBOX_RETRY_DEFAULT_MS = 500;
const RETRY_MAX_MS = 30_000;
const retryStates = new WeakMap<GatewayBrowserClient, Map<string, RetryState>>();

function retryState(client: GatewayBrowserClient, scopeKey: string): RetryState {
  const scopes = retryStates.get(client) ?? new Map<string, RetryState>();
  retryStates.set(client, scopes);
  const state = scopes.get(scopeKey) ?? { attempts: new Map(), timers: new Map() };
  scopes.set(scopeKey, state);
  return state;
}

function retryOwnerStale(client: GatewayBrowserClient, retry: RetryTimer): boolean {
  return (
    !retry.host.connected ||
    retry.host.client !== client ||
    retry.connectionEpoch !== retry.host.connectionEpoch
  );
}

function retryOwner(client: GatewayBrowserClient, retry: RetryTimer) {
  if (retry.guard?.resolveOwner) {
    return retry.guard.resolveOwner();
  }
  return retryOwnerStale(client, retry) ? undefined : retry.host;
}

export function retryableGatewayDelayMs(err: unknown): number | null {
  if (!(err instanceof GatewayRequestError) || !err.retryable) {
    return null;
  }
  return Math.min(Math.max(err.retryAfterMs ?? CHAT_OUTBOX_RETRY_DEFAULT_MS, 100), RETRY_MAX_MS);
}

export function hasScheduledInterruptRetry(host: ChatHost, scopeKey: string, id: string) {
  const client = host.client;
  const retry = client && retryStates.get(client)?.get(scopeKey)?.timers.get(id);
  return Boolean(client && retry && !retryOwnerStale(client, retry));
}

export function scheduleChatOutboxRetry(
  host: ChatHost,
  scopeKey: string,
  delayMs: number,
  wake: (host: ChatHost) => void,
  guard?: RetryGuard,
): void {
  const client = host.client;
  if (!host.connected || !client) {
    return;
  }
  const state = retryState(client, scopeKey);
  const key = guard?.interruptId;
  if (state.timers.has(key)) {
    return;
  }
  const attempt = (state.attempts.get(key) ?? 0) + 1;
  const retryDelayMs = computeBackoff(
    { initialMs: delayMs, maxMs: RETRY_MAX_MS, factor: 2, jitter: 0 },
    attempt,
  );
  state.attempts.set(key, attempt);
  const retry: RetryTimer = {
    timer: setTimeout(() => {
      state.timers.delete(key);
      const owner = retryOwner(client, retry);
      if (owner) {
        wake(owner);
      } else if (guard?.resolveOwner || key) {
        state.attempts.delete(key);
        if (!state.attempts.size) {
          retryStates.get(client)?.delete(scopeKey);
        }
      }
    }, retryDelayMs),
    connectionEpoch: host.connectionEpoch,
    host,
    guard,
  };
  state.timers.set(key, retry);
}

export function consumeChatOutboxRetry(
  host: ChatHost,
  scopeKey: string,
  candidateOwnsScope: boolean,
  itemId?: string,
): boolean {
  const client = host.client;
  if (!client) {
    return false;
  }
  const state = retryStates.get(client)?.get(scopeKey);
  if (!state) {
    return false;
  }
  const key = state.timers.has(itemId) ? itemId : undefined;
  const retry = state.timers.get(key);
  if (!retry) {
    return false;
  }
  if (retry.guard?.resolveOwner && !itemId) {
    return true;
  }
  const ownerStale = retryOwnerStale(client, retry);
  if (!ownerStale && candidateOwnsScope) {
    retry.connectionEpoch = host.connectionEpoch;
    retry.host = host;
  }
  if (!itemId && !ownerStale) {
    return true;
  }
  clearTimeout(retry.timer);
  state.timers.delete(key);
  state.attempts.delete(key);
  return false;
}

export function releaseIdleChatOutboxRetry(
  client: GatewayBrowserClient,
  scopeKey: string,
  sessionKey: string,
): ChatHost | undefined {
  const state = retryStates.get(client)?.get(scopeKey);
  if (!state) {
    return undefined;
  }
  for (const [key, retry] of state.timers) {
    if (!retry.guard?.awaitingIdle || !retry.guard.matchesSession?.(sessionKey)) {
      continue;
    }
    const owner = retryOwner(client, retry);
    if (owner) {
      clearTimeout(retry.timer);
      state.timers.delete(key);
      retry.guard.resume?.();
      return owner;
    }
  }
  return undefined;
}

export function settleChatOutboxRetry(client: GatewayBrowserClient, scopeKey: string): void {
  const scopes = retryStates.get(client);
  const state = scopes?.get(scopeKey);
  if (!state?.timers.size) {
    scopes?.delete(scopeKey);
    return;
  }
  for (const key of state.attempts.keys()) {
    if (!state.timers.has(key)) {
      state.attempts.delete(key);
    }
  }
}
