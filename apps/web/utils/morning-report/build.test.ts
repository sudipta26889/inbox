import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");

const { mockRedis } = vi.hoisted(() => ({
  mockRedis: { get: vi.fn(), set: vi.fn() },
}));
vi.mock("@/utils/redis", () => ({ redis: mockRedis }));

const { mockGenerateObject } = vi.hoisted(() => ({
  mockGenerateObject: vi.fn(),
}));
vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  generateObject: mockGenerateObject,
}));
vi.mock("@/utils/usage", () => ({ saveAiUsage: vi.fn() }));
vi.mock("@/utils/llms/model-usage-guard", () => ({
  assertTrialAiUsageAllowed: vi.fn(),
  shouldForceNanoModel: vi.fn().mockResolvedValue({ shouldForce: false }),
}));
vi.mock("@/utils/llms/model", () => ({
  getInteractiveModel: vi.fn(),
  getModel: vi.fn(() => ({
    provider: "openai",
    modelName: "test-model",
    model: {},
    fallbackModels: [],
  })),
}));
vi.mock("@/utils/user/get", async () => {
  const { getEmailAccount } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  return { getEmailAccountWithAi: vi.fn(async () => getEmailAccount()) };
});
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));
vi.mock("@/utils/ai/assistant/agent-context", () => ({
  loadAgentContext: vi.fn(async () => ({ memories: [] })),
}));
vi.mock("./health", () => ({ findConnectionProblems: vi.fn(async () => []) }));
vi.mock("./calendar", () => ({
  fetchTodayEvents: vi.fn(async () => ({ events: [], failed: false })),
}));
vi.mock("./reply-state", () => ({
  collectReplyState: vi.fn(async () => ({
    items: [],
    staleCount: 0,
    unverifiedCount: 0,
  })),
}));
vi.mock("./candidates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./candidates")>()),
  collectCandidates: vi.fn(async () => ({
    candidates: [
      {
        id: "1.1",
        accountEmail: "me@gmail.com",
        from: "Bank",
        subject: "Card statement",
        snippet: "",
        date: new Date("2026-10-13T02:00:00Z"),
        rules: [],
        count: 1,
      },
    ],
    bulkCounts: {},
    truncated: false,
  })),
}));

import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/__mocks__/prisma";
import {
  buildMorningReport,
  getReportWindowStart,
  markReportSent,
} from "./build";

const logger = createScopedLogger("test");
const now = new Date("2026-10-13T03:30:00Z");

describe("report window", () => {
  beforeEach(() => vi.clearAllMocks());

  it("defaults to 24 hours when no report was ever sent", async () => {
    mockRedis.get.mockResolvedValue(null);
    expect(
      await getReportWindowStart({ emailAccountId: "a", now, logger }),
    ).toEqual(new Date("2026-10-12T03:30:00Z"));
  });

  it("starts at the last successful send, so failed days are covered", async () => {
    mockRedis.get.mockResolvedValue("2026-10-09T03:31:00.000Z");
    expect(
      await getReportWindowStart({ emailAccountId: "a", now, logger }),
    ).toEqual(new Date("2026-10-09T03:31:00.000Z"));
  });

  it("never reaches back more than 7 days", async () => {
    mockRedis.get.mockResolvedValue("2026-09-01T00:00:00.000Z");
    expect(
      await getReportWindowStart({ emailAccountId: "a", now, logger }),
    ).toEqual(new Date("2026-10-06T03:30:00Z"));
  });

  it("falls back to 24 hours when the stored value is not a date", async () => {
    mockRedis.get.mockResolvedValue("garbage");
    expect(
      await getReportWindowStart({ emailAccountId: "a", now, logger }),
    ).toEqual(new Date("2026-10-12T03:30:00Z"));
  });

  it("treats a future stored value as invalid and warns", async () => {
    mockRedis.get.mockResolvedValue("2026-10-20T00:00:00.000Z");
    const warn = vi.spyOn(logger, "warn");
    expect(
      await getReportWindowStart({ emailAccountId: "a", now, logger }),
    ).toEqual(new Date("2026-10-12T03:30:00Z"));
    expect(warn).toHaveBeenCalledWith(
      "Morning report anchor is in the future; using 24h",
      expect.objectContaining({ lastSent: "2026-10-20T00:00:00.000Z" }),
    );
  });

  it("stores the send time without expiry", async () => {
    await markReportSent({ emailAccountIds: ["a", "b"], at: now });
    for (const id of ["a", "b"]) {
      expect(mockRedis.set).toHaveBeenCalledWith(
        `morning-report:last-sent:${id}`,
        now.toISOString(),
      );
    }
  });
});

describe("buildMorningReport", () => {
  it("still returns a report when the model call fails", async () => {
    mockRedis.get.mockResolvedValue(null);
    mockGenerateObject.mockRejectedValue(new Error("model down"));
    prisma.emailAccount.findMany.mockResolvedValue([
      {
        id: "a",
        email: "me@gmail.com",
        timezone: "Asia/Kolkata",
        account: { provider: "google" },
      },
    ] as never);

    const report = await buildMorningReport({ userId: "u", now, logger });

    expect(report.text).toContain("AI sorting was unavailable");
    expect(report.text).toContain("• Bank — Card statement [gmail]");
    expect(report.readEmailAccountIds).toEqual(["a"]);
    expect(report.uncheckedCount).toBe(1);
  });
});
