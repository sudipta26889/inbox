import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { holdApprovalFiles } from "./approval-attachments";
import { requireSendApproval, SendNotApprovedError } from "./send-approval";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("./approval-attachments", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("./approval-attachments")>();
  return {
    ...original,
    holdApprovalFiles: vi.fn(original.holdApprovalFiles),
  };
});

const { mockEnv, mockRunApprovalLoop, store, mockRedis } = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    mockEnv: {
      DHARAHIL_BASE_URL: "https://gateway.test",
      DHARAHIL_API_KEY: "key",
      DHARAHIL_GATE_TRANSPORT: "on" as string | undefined,
    },
    mockRunApprovalLoop: vi.fn(),
    store,
    mockRedis: {
      // SET NX GET: stores only a new key and returns what was there.
      set: vi.fn(async (key: string, value: string) => {
        const held = store.get(key) ?? null;
        if (held === null) store.set(key, value);
        return held;
      }),
      expire: vi.fn(async () => 1),
      del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
    },
  };
});

vi.mock("@/env", () => ({ env: mockEnv }));
vi.mock("@/utils/redis", () => ({ redis: mockRedis }));
vi.mock("@/utils/dharahil/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/dharahil/client")>()),
  dharahilClient: {
    runApprovalLoop: mockRunApprovalLoop,
    shouldProceed: (decision: { action: string }) =>
      decision.action === "APPROVED",
  },
}));

const key = "approval-open:acct-1:op-1";
const request = {
  operation: "send_email",
  provider: "gmail" as const,
  to: "someone@example.com",
  emailAccountId: "acct-1",
  operationId: "op-1",
  subject: "hello",
  bodyText: "body",
};

describe("one open approval card for each send operation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store.clear();
    mockEnv.DHARAHIL_GATE_TRANSPORT = "on";
    mockRunApprovalLoop.mockResolvedValue({ action: "APPROVED" });
    prisma.emailAccount.findUnique.mockResolvedValue({
      email: "me@example.com",
    } as never);
  });

  it("refuses different content for the operation while its card is open", async () => {
    const first = openCard();
    const waiting = requireSendApproval(request);
    await first.opened;

    const changed = requireSendApproval({ ...request, bodyText: "other" });

    await expect(changed).rejects.toThrow(SendNotApprovedError);
    await expect(changed).rejects.toThrow("approval service is unavailable");
    expect(mockRunApprovalLoop).toHaveBeenCalledTimes(1);
    expect(store.has(key)).toBe(true);

    first.approve();
    await waiting;
    expect(store.has(key)).toBe(false);
  });

  it("lets a retry of the same content through", async () => {
    const first = openCard();
    const waiting = requireSendApproval(request);
    await first.opened;

    await expect(requireSendApproval(request)).resolves.toEqual({});

    first.approve();
    await waiting;
  });

  it("frees the operation after the loop ends, even on a refusal", async () => {
    mockRunApprovalLoop.mockResolvedValueOnce({ action: "REJECTED" });

    await expect(requireSendApproval(request)).rejects.toThrow("denied");

    expect(store.has(key)).toBe(false);
    await expect(
      requireSendApproval({ ...request, bodyText: "other" }),
    ).resolves.toEqual({});
  });

  it("frees the operation when the approval wait fails to start", async () => {
    mockRunApprovalLoop.mockImplementationOnce(() => {
      throw new Error("card builder failed");
    });

    await expect(requireSendApproval(request)).rejects.toThrow(
      "card builder failed",
    );

    expect(store.has(key)).toBe(false);
    await expect(
      requireSendApproval({ ...request, bodyText: "other" }),
    ).resolves.toEqual({});
  });

  it("frees the operation when holding the files fails", async () => {
    vi.mocked(holdApprovalFiles).mockImplementationOnce(() => {
      throw new Error("hold failed");
    });
    const withFile = {
      ...request,
      attachments: [
        {
          filename: "a.txt",
          contentType: "text/plain",
          size: 1,
          load: async () => Buffer.from("a"),
        },
      ],
    };

    await expect(requireSendApproval(withFile)).rejects.toThrow("hold failed");

    expect(store.has(key)).toBe(false);
    await expect(
      requireSendApproval({ ...request, bodyText: "other" }),
    ).resolves.toEqual({});
  });

  it("expires the key with the card", async () => {
    mockRunApprovalLoop.mockImplementationOnce(async ({ onDeadline }) => {
      await onDeadline(Date.now() + 600_000);
      return { action: "APPROVED" };
    });

    await requireSendApproval(request);

    expect(mockRedis.set).toHaveBeenCalledWith(
      key,
      expect.stringMatching(/^[0-9a-f]{64}$/),
      { ex: 4500, nx: true, get: true },
    );
    expect(mockRedis.expire).toHaveBeenCalledWith(key, 600);
  });

  it("does not send when the key cannot be written", async () => {
    mockRedis.set.mockRejectedValueOnce(new Error("redis down"));

    await expect(requireSendApproval(request)).rejects.toThrow(
      SendNotApprovedError,
    );
    expect(mockRunApprovalLoop).not.toHaveBeenCalled();
  });

  it("holds no key while the gate transport is off", async () => {
    mockEnv.DHARAHIL_GATE_TRANSPORT = undefined;

    await requireSendApproval(request);

    expect(mockRedis.set).not.toHaveBeenCalled();
  });

  it.each([
    [{ operationId: "op-1", threadId: "thread-1" }, /^op-1$/],
    [{ operationId: undefined, threadId: "thread-1" }, /^thread-1$/],
    [{ operationId: undefined }, /^send_email_\d+$/],
  ])("keeps the old run_id for %j", async (ids, expected) => {
    await requireSendApproval({ ...request, ...ids });

    expect(mockRunApprovalLoop.mock.calls[0][0].context.runId).toMatch(
      expected,
    );
  });

  it.each([
    ["HTML the card shows the same", { bodyHtml: '<p class="b">Hi</p>' }],
    ["thread", { threadId: "thread-2" }],
    ["replied-to message", { sourceRef: { messageId: "message-2" } }],
    ["mailbox", { emailAccountId: "acct-2" }],
  ])("separates sends that differ only in the %s", async (_, change) => {
    const send = {
      ...request,
      operationId: undefined,
      bodyHtml: '<p class="a">Hi</p>',
      threadId: "thread-1",
      sourceRef: { messageId: "message-1" },
    };

    await requireSendApproval(send);
    await requireSendApproval(send);
    await requireSendApproval({ ...send, ...change });

    const [first, again, changed] = mockRunApprovalLoop.mock.calls.map(
      ([call]) => call.toolArgs,
    );
    expect(again).toEqual(first);
    expect(changed.body).toBe(first.body);
    expect(changed.paramsHash).not.toBe(first.paramsHash);
    expect(mockRunApprovalLoop.mock.calls[0][0].cardArgs.paramsHash).toBe(
      "***",
    );
  });

  it.each([
    [{ operationId: "op-1", threadId: "thread-1" }, /^op-1$/],
    [{ operationId: undefined, threadId: "thread-1" }, /^thread-1$/],
    [{ operationId: undefined }, /^send_[0-9a-f]{16}$/],
  ])("keys the gate run for %j", async (ids, expected) => {
    await requireSendApproval({ ...request, ...ids });
    await requireSendApproval({ ...request, ...ids });

    const [first, second] = mockRunApprovalLoop.mock.calls.map(
      ([call]) => call.context.gateRunId,
    );
    expect(first).toMatch(expected);
    expect(second).toBe(first);
  });
});

/** A card that stays open until approved; later calls answer at once. */
function openCard() {
  const opened = Promise.withResolvers<void>();
  const decision = Promise.withResolvers<{ action: string }>();
  mockRunApprovalLoop.mockImplementationOnce(() => {
    opened.resolve();
    return decision.promise;
  });
  return {
    opened: opened.promise,
    approve: () => decision.resolve({ action: "APPROVED" }),
  };
}
