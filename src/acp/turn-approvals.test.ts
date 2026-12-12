import { afterEach, expect, it, vi } from "vitest";
import type { AdmittedRunContext } from "../agents/admitted-run-context.js";
import { clearNativeHookRelayPermissionsForTests } from "../agents/harness/native-hook-relay-permissions.js";
import { createAcpTurnApprovals, type AcpTurnApprovalAttempt } from "./turn-approvals.js";

const broker = vi.hoisted(() => ({
  owners: [] as string[],
  requestApproval: vi.fn(),
  waitForApproval: vi.fn(),
}));

vi.mock("../agents/harness/gateway-approval-broker.js", () => ({
  createGatewayApprovalBroker: ({ pluginId }: { pluginId: string }) => {
    broker.owners.push(pluginId);
    return { requestApproval: broker.requestApproval, waitForApproval: broker.waitForApproval };
  },
}));
vi.mock("../agents/tools/gateway-caller-context.js", () => ({
  createAdmittedGatewayToolCallerIdentity: () => ({}),
  withGatewayToolCallerIdentity: async (_identity: unknown, run: () => Promise<unknown>) =>
    await run(),
}));

afterEach(() => {
  clearNativeHookRelayPermissionsForTests();
  broker.owners.length = 0;
  vi.clearAllMocks();
});

const binder = () =>
  createAcpTurnApprovals({
    admittedRunContext: {} as AdmittedRunContext,
    agentId: "main",
    sessionKey: "agent:main:acp:chat",
    turnSource: { channel: "webchat" },
    isActive: () => true,
  });

const attempt = (overrides: Partial<AcpTurnApprovalAttempt> = {}): AcpTurnApprovalAttempt => ({
  ownerPluginId: "acpx",
  chatId: "chat-1",
  signal: new AbortController().signal,
  assertCurrent: () => {},
  beginWait: () => ({ close: () => {} }),
  ...overrides,
});

const request = {
  title: "ACP agent permission request",
  description: "Run echo hi",
  toolName: "execute",
  canAllow: true,
  signal: new AbortController().signal,
};

it("binds the approval to the selected backend owner and keeps allow-for-chat host side", async () => {
  broker.requestApproval.mockResolvedValue({ id: "approval-1", expiresAtMs: Date.now() + 1000 });
  broker.waitForApproval.mockResolvedValue({ decision: "allow-always" });
  const approvals = binder();
  const failover = approvals.bind(attempt({ ownerPluginId: "fallback-backend" }));

  await expect(failover.request(request)).resolves.toEqual({ decision: "allow" });
  expect(broker.owners).toEqual(["fallback-backend"]);
  expect(broker.requestApproval).toHaveBeenCalledWith(
    expect.objectContaining({ allowedDecisions: ["allow-once", "allow-always", "deny"] }),
  );

  await expect(failover.request(request)).resolves.toEqual({ decision: "allow" });
  expect(broker.requestApproval).toHaveBeenCalledTimes(1);

  broker.waitForApproval.mockResolvedValue({ decision: "deny" });
  await expect(failover.request({ ...request, toolName: "edit" })).resolves.toEqual({
    decision: "deny",
  });
  const resetChat = approvals.bind(
    attempt({ ownerPluginId: "fallback-backend", chatId: "chat-2" }),
  );
  await expect(resetChat.request(request)).resolves.toEqual({ decision: "deny" });
  expect(broker.requestApproval).toHaveBeenCalledTimes(3);
});

it("reports an immediate no-route reply instead of treating it as a deny", async () => {
  broker.requestApproval.mockResolvedValue({ id: "approval-1", decision: null });
  await expect(binder().bind(attempt()).request(request)).resolves.toEqual({
    decision: null,
    reason: "no-route",
  });
  expect(broker.waitForApproval).not.toHaveBeenCalled();
});

it("cancels a pending approval when the backend attempt ends", async () => {
  const ended = new AbortController();
  const waits: number[] = [];
  broker.requestApproval.mockResolvedValue({ id: "approval-1", expiresAtMs: 42 });
  broker.waitForApproval.mockImplementation(
    async ({ signal }: { signal: AbortSignal }) =>
      await new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        ended.abort(new Error("attempt cleanup"));
      }),
  );
  const pending = binder()
    .bind(
      attempt({
        signal: ended.signal,
        beginWait: (deadlineAtMs) => {
          waits.push(deadlineAtMs);
          return { close: () => {} };
        },
      }),
    )
    .request(request);

  await expect(pending).resolves.toEqual({ decision: null, reason: "cancelled" });
  expect(waits.at(-1)).toBe(42);
});
