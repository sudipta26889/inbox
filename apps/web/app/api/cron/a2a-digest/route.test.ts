import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { buildDailyDigest, getLocalHour } from "@/utils/a2a/daily-digest";
import { alertDigestFailure } from "@/utils/a2a/digest-report";
import { redis } from "@/utils/redis";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/env", () => ({ env: { CRON_SECRET: "cron-secret" } }));
vi.mock("@/utils/error", () => ({ captureException: vi.fn() }));
vi.mock("@/utils/admin", () => ({ isAdmin: () => true }));
vi.mock("@/utils/redis", () => ({ redis: { set: vi.fn(), del: vi.fn() } }));
vi.mock("@/utils/a2a/daily-digest", () => ({
  buildDailyDigest: vi.fn(),
  getLocalDate: vi.fn(() => "2026-11-16"),
  getLocalHour: vi.fn(() => 9),
  pushDailyDigestToRemoteAgents: vi.fn(),
  saveDailyDigest: vi.fn(),
}));
vi.mock("@/utils/a2a/digest-report", () => ({
  alertDigestFailure: vi.fn(),
  findOwnerMessagingChannel: vi.fn(),
  recordDigestRun: vi.fn(),
}));
vi.mock("@/utils/automation-jobs/messaging", () => ({
  sendAutomationMessage: vi.fn(),
}));
vi.mock("@/utils/morning-report/build", () => ({ markReportSent: vi.fn() }));
vi.mock("@/utils/mqtt/events", () => ({ publishDigest: vi.fn() }));
vi.mock("@/utils/middleware", async () => {
  const { createWithErrorTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");
  return createWithErrorTestMiddleware();
});

import { GET } from "./route";

const URL_ = "http://localhost:3000/api/cron/a2a-digest";
const ROUTE_CONTEXT = { params: Promise.resolve({}) };

describe("a2a-digest cron route", () => {
  beforeEach(() => {
    prisma.user.findMany.mockResolvedValue([]);
  });

  it("rejects a request without the cron secret", async () => {
    const response = await GET(new NextRequest(URL_), ROUTE_CONTEXT);
    expect(response.status).toBe(401);
    expect(prisma.user.findMany).not.toHaveBeenCalled();
  });

  it("answers 2xx with the cron secret", async () => {
    const response = await GET(
      new NextRequest(URL_, {
        headers: { authorization: "Bearer cron-secret" },
      }),
      ROUTE_CONTEXT,
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      users: 0,
      owners: 0,
      generated: 0,
      skipped: 0,
      failed: 0,
    });
  });

  describe("digest window", () => {
    const keys = new Set<string>();

    beforeEach(() => {
      vi.clearAllMocks();
      keys.clear();
      prisma.user.findMany.mockResolvedValue([
        { id: "user-1", email: "owner@example.com", emailAccounts: [] },
      ] as never);
      vi.mocked(redis.set).mockImplementation(async (key, _value, options) => {
        if (options?.nx && keys.has(key)) return null;
        keys.add(key);
        return "OK";
      });
      vi.mocked(redis.del).mockImplementation(async (key) => {
        keys.delete(key);
        return 1;
      });
      vi.mocked(buildDailyDigest).mockRejectedValue(new Error("model failed"));
    });

    it.each([9, 10, 11])("generates at %i:xx with no latch", async (hour) => {
      vi.mocked(getLocalHour).mockReturnValue(hour);

      await runCron();

      expect(buildDailyDigest).toHaveBeenCalledOnce();
    });

    it.each([8, 12])("skips at %i:xx", async (hour) => {
      vi.mocked(getLocalHour).mockReturnValue(hour);

      await runCron();

      expect(buildDailyDigest).not.toHaveBeenCalled();
    });

    it("retries after a failure but alerts only once a day", async () => {
      vi.mocked(getLocalHour).mockReturnValue(10);

      await runCron();
      await runCron();

      expect(buildDailyDigest).toHaveBeenCalledTimes(2);
      expect(alertDigestFailure).toHaveBeenCalledOnce();
    });
  });
});

function runCron() {
  return GET(
    new NextRequest(URL_, {
      headers: { authorization: "Bearer cron-secret" },
    }),
    ROUTE_CONTEXT,
  );
}
