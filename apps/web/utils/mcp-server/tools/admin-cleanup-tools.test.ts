import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { CleanAction } from "@/generated/prisma/enums";
import {
  adminCleanupCreateJob,
  adminCleanupListJobs,
} from "./admin-cleanup-tools";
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
vi.mock("next/server", () => ({ after: vi.fn((fn: () => unknown) => fn()) }));

vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(),
}));
vi.mock("@/utils/email/provider-types", () => ({
  isGoogleProvider: vi.fn(() => true),
}));
vi.mock("@/utils/user/get", () => ({
  getUserPremium: vi.fn(async () => ({ id: "p1" })),
}));
vi.mock("@/utils/premium", () => ({ isActivePremium: vi.fn(() => true) }));
vi.mock("@/utils/upstash", () => ({
  bulkPublishToQstash: vi.fn(async () => undefined),
}));
vi.mock("@/utils/assess", () => ({
  getUnhandledCount: vi.fn(async () => ({ type: "inbox" })),
}));

import { createEmailProvider } from "@/utils/email/provider";

const ctx: McpToolContext = {
  clientId: "c1",
  userId: "user_1",
  emailAccountId: "ea_1",
  scopes: ["admin"],
};

function defaultSkips() {
  return {
    reply: true,
    starred: true,
    calendar: true,
    receipt: false,
    attachment: false,
    conversation: false,
  };
}

function buildProvider(threadCount: number) {
  return {
    getOrCreateInboxZeroLabel: vi.fn(async () => ({ id: "lbl_1", name: "x" })),
    getThreadsWithQuery: vi.fn(async () => ({
      threads: Array.from({ length: threadCount }, (_, i) => ({ id: `t${i}` })),
      nextPageToken: null,
    })),
  };
}

describe("adminCleanupListJobs", () => {
  it("returns ok envelope with the job list scoped to the token's account", async () => {
    prisma.cleanupJob.findMany.mockResolvedValue([
      {
        id: "job_a",
        action: CleanAction.ARCHIVE,
        daysOld: 7,
        instructions: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        _count: { threads: 0 },
      },
    ] as never);
    prisma.cleanupJob.count.mockResolvedValue(1 as never);

    const result = await adminCleanupListJobs(ctx, {});

    expect(result.ok).toBe(true);
    if (result.ok && result.data) {
      expect(result.data.jobs).toHaveLength(1);
      expect(result.data.jobs[0].action).toBe(CleanAction.ARCHIVE);
      expect(result.data.total).toBe(1);
    }
  });

  it("returns VALIDATION_ERROR on bad input", async () => {
    const result = await adminCleanupListJobs(ctx, { limit: -1 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("adminCleanupCreateJob", () => {
  beforeEach(() => {
    vi.mocked(createEmailProvider).mockResolvedValue(buildProvider(2) as never);
    prisma.emailAccount.findUnique.mockResolvedValue({
      account: { provider: "google" },
    } as never);
  });

  it("dry-run returns preview and does not create a CleanupJob row", async () => {
    const result = await adminCleanupCreateJob(ctx, {
      action: CleanAction.ARCHIVE,
      daysOld: 7,
      skips: defaultSkips(),
      confirm: false,
    });

    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(true);
    const preview = result.preview as {
      matchedCount: number;
      previewToken: string;
    };
    expect(preview.matchedCount).toBe(2);
    expect(preview.previewToken).toBeTruthy();
    expect(prisma.cleanupJob.create).not.toHaveBeenCalled();
  });

  it("confirm:true creates the CleanupJob row", async () => {
    prisma.cleanupJob.create.mockResolvedValue({ id: "new_job" } as never);

    const result = await adminCleanupCreateJob(ctx, {
      action: CleanAction.ARCHIVE,
      daysOld: 7,
      skips: defaultSkips(),
      confirm: true,
    });

    expect(result.ok).toBe(true);
    expect(result.dryRun).toBe(false);
    if (result.ok && result.data) {
      expect(result.data.jobId).toBe("new_job");
    }
    expect(prisma.cleanupJob.create).toHaveBeenCalled();
  });

  it("returns STALE_STATE when drift > 10% with a previewToken", async () => {
    const dry = await adminCleanupCreateJob(ctx, {
      action: CleanAction.ARCHIVE,
      daysOld: 7,
      skips: defaultSkips(),
      confirm: false,
    });
    expect(dry.ok).toBe(true);
    const dryPreview = dry.preview as { previewToken: string };

    // Switch provider to return 100 threads for the next call.
    vi.mocked(createEmailProvider).mockResolvedValueOnce(
      buildProvider(100) as never,
    );

    const result = await adminCleanupCreateJob(ctx, {
      action: CleanAction.ARCHIVE,
      daysOld: 7,
      skips: defaultSkips(),
      confirm: true,
      previewToken: dryPreview.previewToken,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("STALE_STATE");
    expect(prisma.cleanupJob.create).not.toHaveBeenCalled();
  });

  it("returns VALIDATION_ERROR on bad input", async () => {
    const result = await adminCleanupCreateJob(ctx, {
      // missing action
      skips: defaultSkips(),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("admin_cleanup_create_job approval gate", () => {
  const action = prisma.cleanupJob.create;
  const run = (confirm: boolean) =>
    adminCleanupCreateJob(ctx, {
      action: CleanAction.ARCHIVE,
      daysOld: 7,
      skips: defaultSkips(),
      confirm,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isApprovalGateRequired).mockReset().mockReturnValue(true);
    vi.mocked(dharahilClient.runApprovalLoop).mockResolvedValue({
      action: "APPROVED",
    });
    vi.mocked(createEmailProvider).mockResolvedValue(buildProvider(2) as never);
    prisma.emailAccount.findUnique.mockResolvedValue({
      account: { provider: "google" },
    } as never);
    prisma.cleanupJob.create.mockResolvedValue({ id: "new_job" } as never);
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
        toolName: "admin_cleanup_create_job",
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

  it("masks the card args and leaves instructions off them", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue({
      email: "owner@example.com",
      account: { provider: "google" },
    } as never);

    await adminCleanupCreateJob(ctx, {
      action: CleanAction.ARCHIVE,
      skips: defaultSkips(),
      instructions: "keep bob@x.com https://x.com/a?t=secret",
      confirm: true,
    });

    const [request] = vi.mocked(dharahilClient.runApprovalLoop).mock.calls[0];
    expect(request.cardArgs).toMatchObject({ mailbox: "ow***@example.com" });
    expect(JSON.stringify(request.cardArgs)).not.toMatch(
      /owner@|bob@|\?|secret/,
    );
  });
});
