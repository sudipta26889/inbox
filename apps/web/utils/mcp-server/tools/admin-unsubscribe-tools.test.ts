import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { NewsletterStatus } from "@/generated/prisma/enums";
import {
  adminUnsubscribeList,
  adminUnsubscribeRequest,
} from "./admin-unsubscribe-tools";
import type { McpToolContext } from "./registry";
import { dharahilClient } from "@/utils/dharahil/client";
import { isApprovalGateRequired } from "@/utils/dharahil/required";

vi.mock("@/utils/prisma");
vi.mock("@/utils/dharahil/required", () => ({
  isApprovalGateRequired: vi.fn(() => false),
}));
vi.mock("@/utils/dharahil/client", () => ({
  dharahilClient: {
    runApprovalLoop: vi.fn(),
    wasDenied: vi.fn((d: { action: string }) =>
      ["DENY", "REJECTED", "EXPIRED", "ERROR"].includes(d.action),
    ),
    shouldRevise: vi.fn(
      (d: { action: string }) => d.action === "REVISE_REQUESTED",
    ),
    shouldProceedUnedited: vi.fn(
      (d: { action: string; edited?: boolean }) =>
        ["ALLOW", "APPROVED", "AUTO_ALLOWED"].includes(d.action) && !d.edited,
    ),
  },
}));

vi.mock("@/utils/senders/unsubscribe", () => ({
  unsubscribeSenderAndMark: vi.fn(async () => ({
    senderEmail: "n@x.com",
    status: NewsletterStatus.UNSUBSCRIBED,
    unsubscribe: {
      attempted: true,
      success: true,
      method: "post",
      statusCode: 200,
    },
  })),
  setSenderStatus: vi.fn(async () => undefined),
}));

vi.mock("@/utils/parse/unsubscribe", () => ({
  getHttpUnsubscribeLink: vi.fn(),
}));

vi.mock("@/utils/senders/record", () => ({
  extractEmailOrThrow: (s: string) => s,
}));

import { unsubscribeSenderAndMark } from "@/utils/senders/unsubscribe";
import { getHttpUnsubscribeLink } from "@/utils/parse/unsubscribe";

const ctx: McpToolContext = {
  clientId: "c1",
  userId: "user_1",
  emailAccountId: "ea_1",
  scopes: ["admin"],
};

describe("adminUnsubscribeList", () => {
  it("returns ok envelope with the candidate senders", async () => {
    prisma.newsletter.findMany.mockResolvedValue([
      {
        id: "n1",
        email: "n@x.com",
        name: null,
        status: NewsletterStatus.APPROVED,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ] as never);
    prisma.newsletter.count.mockResolvedValue(1 as never);

    const res = await adminUnsubscribeList(ctx, {});

    expect(res.ok).toBe(true);
    if (res.ok && res.data) {
      expect(res.data.total).toBe(1);
      expect(res.data.senders[0].email).toBe("n@x.com");
    }
  });

  it("returns VALIDATION_ERROR on bad input", async () => {
    const res = await adminUnsubscribeList(ctx, { limit: -5 });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("adminUnsubscribeRequest", () => {
  beforeEach(() => {
    vi.mocked(getHttpUnsubscribeLink).mockReturnValue(
      "https://example.com/unsub?u=42",
    );
    vi.mocked(unsubscribeSenderAndMark).mockClear();
    vi.mocked(unsubscribeSenderAndMark).mockResolvedValue({
      senderEmail: "n@x.com",
      status: NewsletterStatus.UNSUBSCRIBED,
      unsubscribe: {
        attempted: true,
        success: true,
        method: "post",
        statusCode: 200,
      },
    } as never);
    prisma.newsletter.findUnique.mockResolvedValue(null as never);
  });

  it("dry-run returns preview without firing HTTP request", async () => {
    const res = await adminUnsubscribeRequest(ctx, {
      newsletterEmail: "n@x.com",
      unsubscribeLink: "https://example.com/unsub?u=42",
      listUnsubscribeHeader: null,
      confirm: false,
    });

    expect(res.ok).toBe(true);
    expect(res.dryRun).toBe(true);
    const preview = res.preview as { targetEmail: string; method: string };
    expect(preview.targetEmail).toBe("n@x.com");
    expect(preview.method).toBe("http");
    expect(unsubscribeSenderAndMark).not.toHaveBeenCalled();
  });

  it("confirm:true fires the unsubscribe request", async () => {
    const res = await adminUnsubscribeRequest(ctx, {
      newsletterEmail: "n@x.com",
      unsubscribeLink: "https://example.com/unsub?u=42",
      listUnsubscribeHeader: null,
      confirm: true,
    });

    expect(res.ok).toBe(true);
    expect(res.dryRun).toBe(false);
    expect(unsubscribeSenderAndMark).toHaveBeenCalledTimes(1);
  });

  it("returns STALE_STATE when sender is already UNSUBSCRIBED", async () => {
    prisma.newsletter.findUnique.mockResolvedValue({
      status: NewsletterStatus.UNSUBSCRIBED,
    } as never);

    const res = await adminUnsubscribeRequest(ctx, {
      newsletterEmail: "n@x.com",
      unsubscribeLink: "https://example.com/unsub?u=42",
      listUnsubscribeHeader: null,
      confirm: true,
    });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("STALE_STATE");
    expect(unsubscribeSenderAndMark).not.toHaveBeenCalled();
  });

  it("returns CONFLICT when only mailto: is available on commit", async () => {
    vi.mocked(getHttpUnsubscribeLink).mockReturnValue(undefined);
    const res = await adminUnsubscribeRequest(ctx, {
      newsletterEmail: "n@x.com",
      unsubscribeLink: null,
      listUnsubscribeHeader: "<mailto:unsub@x.com>",
      confirm: true,
    });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("CONFLICT");
    expect(unsubscribeSenderAndMark).not.toHaveBeenCalled();
  });

  it("returns VALIDATION_ERROR on bad input", async () => {
    const res = await adminUnsubscribeRequest(ctx, {
      newsletterEmail: "not-an-email",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("admin_unsubscribe_request approval gate", () => {
  const action = vi.mocked(unsubscribeSenderAndMark);
  const run = (confirm: boolean) =>
    adminUnsubscribeRequest(ctx, {
      newsletterEmail: "n@x.com",
      unsubscribeLink: "https://example.com/unsub?u=secret",
      confirm,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isApprovalGateRequired).mockReset().mockReturnValue(true);
    vi.mocked(dharahilClient.runApprovalLoop).mockResolvedValue({
      action: "APPROVED",
    });
    vi.mocked(getHttpUnsubscribeLink).mockReturnValue(
      "https://example.com/unsub?u=secret",
    );
    prisma.newsletter.findUnique.mockResolvedValue(null as never);
  });

  it("does not ask for approval on a dry run", async () => {
    const res = await run(false);

    expect(res.dryRun).toBe(true);
    expect(res.preview).toBeTruthy();
    expect(dharahilClient.runApprovalLoop).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  });

  it("acts once after one HIGH risk approval", async () => {
    const res = await run(true);

    expect(res.ok).toBe(true);
    expect(dharahilClient.runApprovalLoop).toHaveBeenCalledTimes(1);
    expect(dharahilClient.runApprovalLoop).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "admin_unsubscribe_request",
        context: expect.objectContaining({ riskLevel: "HIGH" }),
      }),
    );
    expect(action).toHaveBeenCalledTimes(1);
  });

  it.each([
    { action: "REJECTED" },
    { action: "EXPIRED" },
    { action: "REVISE_REQUESTED" },
    { action: "ERROR" },
    { action: "APPROVED", edited: true },
  ] as const)("does not act on %o", async (decision) => {
    vi.mocked(dharahilClient.runApprovalLoop).mockResolvedValue(decision);

    const res = await run(true);

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("CONFLICT");
    expect(action).not.toHaveBeenCalled();
  });

  it("does not act when the approval call throws", async () => {
    vi.mocked(dharahilClient.runApprovalLoop).mockRejectedValue(
      new Error("timeout"),
    );

    const res = await run(true);

    expect(res.ok).toBe(false);
    expect(action).not.toHaveBeenCalled();
  });

  it("does not act when the gate is misconfigured", async () => {
    vi.mocked(isApprovalGateRequired).mockImplementation(() => {
      throw new Error("The approval gateway is not configured");
    });

    const res = await run(true);

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.message).toMatch("not configured");
    expect(action).not.toHaveBeenCalled();
  });

  it("acts without an approval call when the gate is off", async () => {
    vi.mocked(isApprovalGateRequired).mockReturnValue(false);

    const res = await run(true);

    expect(res.ok).toBe(true);
    expect(dharahilClient.runApprovalLoop).not.toHaveBeenCalled();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("separates two URLs on one host, and keeps the old run_id", async () => {
    const useLink = (url: string) =>
      vi.mocked(getHttpUnsubscribeLink).mockReturnValue(url);

    useLink("https://example.com/u?secret=1");
    await run(true);
    await run(true);
    useLink("https://example.com/u?secret=2");
    await run(true);

    const [first, again, changed] = vi
      .mocked(dharahilClient.runApprovalLoop)
      .mock.calls.map(([request]) => request);
    expect(again.toolArgs).toEqual(first.toolArgs);
    expect(changed.toolArgs.targetHost).toBe(first.toolArgs.targetHost);
    expect(changed.toolArgs.paramsHash).not.toBe(first.toolArgs.paramsHash);
    expect(first.context).toMatchObject({
      runId: "user_1",
      gateRunId: "admin_unsubscribe_request_ea_1",
    });
  });

  it("puts the host, not the URL query string, on the card", async () => {
    await run(true);

    const [request] = vi.mocked(dharahilClient.runApprovalLoop).mock.calls[0];
    expect(request.toolArgs).toMatchObject({
      senderEmail: "n@x.com",
      targetHost: "example.com",
    });
    expect(JSON.stringify(request)).not.toContain("secret");
  });

  it("masks the card args and keeps the URL query string off them", async () => {
    vi.mocked(getHttpUnsubscribeLink).mockImplementation((options) =>
      options.unsubscribeLink ? options.unsubscribeLink : undefined,
    );

    await run(true);

    const [request] = vi.mocked(dharahilClient.runApprovalLoop).mock.calls[0];
    expect(request.cardArgs).toEqual({
      senderEmail: "n***@x.com",
      method: "link",
      targetHost: "example.com",
    });
    expect(JSON.stringify(request.cardArgs)).not.toMatch(/n@x\.com|\?|secret/);
  });

  it("does not ask for approval when there is no unsubscribe method", async () => {
    vi.mocked(getHttpUnsubscribeLink).mockReturnValue(undefined);

    const res = await run(true);

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.message).toMatch("No unsubscribe URL");
    expect(dharahilClient.runApprovalLoop).not.toHaveBeenCalled();
    expect(action).not.toHaveBeenCalled();
  });
});
