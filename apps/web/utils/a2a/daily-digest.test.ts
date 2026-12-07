import { describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import {
  getRemoteAgentUrls,
  resolveA2aEndpoint,
  sendA2aMessage,
} from "@/utils/a2a-client";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/a2a-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/a2a-client")>()),
  getRemoteAgentUrls: vi.fn(),
  resolveA2aEndpoint: vi.fn(),
  sendA2aMessage: vi.fn(),
}));
vi.mock("@/utils/morning-report/build", () => ({}));
vi.mock("@/utils/redis", () => ({ redis: {} }));

import {
  type DailyDigest,
  getLocalDate,
  getLocalHour,
  pushDailyDigestToRemoteAgents,
} from "./daily-digest";

const IST = "Asia/Calcutta";

describe("getLocalHour / getLocalDate", () => {
  // 23:30 UTC is 05:00 the NEXT day in IST (UTC+5:30). The digest must key
  // and fire on the IST day, not the UTC one.
  it("maps 23:30 UTC to 5am on the next IST day", () => {
    const at2330Utc = new Date("2026-09-06T23:30:00.000Z");

    expect(getLocalHour(IST, at2330Utc)).toBe(5);
    expect(getLocalDate(IST, at2330Utc)).toBe("2026-09-07");
    expect(getLocalHour("UTC", at2330Utc)).toBe(23);
    expect(getLocalDate("UTC", at2330Utc)).toBe("2026-09-06");
  });

  it("does not fire outside the target hour", () => {
    expect(getLocalHour(IST, new Date("2026-09-06T22:59:00.000Z"))).toBe(4);
    expect(getLocalHour(IST, new Date("2026-09-07T00:30:00.000Z"))).toBe(6);
  });

  it("reports midnight as hour 0, not 24", () => {
    expect(getLocalHour(IST, new Date("2026-09-06T18:30:00.000Z"))).toBe(0);
  });
});

describe("pushDailyDigestToRemoteAgents", () => {
  const digest = {
    userId: "user-1",
    date: "2026-12-06",
    generatedAt: "2026-12-06T06:50:00.000Z",
    since: "2026-12-05T06:50:00.000Z",
    text: "Card statement from Bank, due 12 Dec",
    accounts: [{ emailAccountId: "a", email: "me@example.com" }],
    readEmailAccountIds: ["a"],
    failures: [],
    uncheckedCount: 0,
  } satisfies DailyDigest;

  it("says why a push failed, without the digest, and keeps the counts", async () => {
    vi.mocked(getRemoteAgentUrls).mockReturnValue([
      "http://agent-one.test",
      "http://agent-two.test",
    ]);
    vi.mocked(resolveA2aEndpoint)
      .mockRejectedValueOnce(
        Object.assign(new Error("The operation was aborted due to timeout"), {
          name: "TimeoutError",
        }),
      )
      .mockResolvedValueOnce("http://agent-two.test/a2a");
    vi.mocked(sendA2aMessage).mockResolvedValue({ result: {} } as never);
    const logger = createTestLogger();
    const warn = vi.spyOn(logger, "warn");

    const counts = await pushDailyDigestToRemoteAgents({ digest, logger });

    expect(counts).toEqual({ pushed: 1, failed: 1 });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "Remote agent digest push failed",
      {
        agentUrl: "http://agent-one.test",
        error: "TimeoutError",
        message: "The operation was aborted due to timeout",
      },
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("Card statement");
  });

  // The remote agent runs its whole turn before it answers.
  it("waits 30 minutes for a remote agent to answer", async () => {
    vi.mocked(getRemoteAgentUrls).mockReturnValue(["http://agent-one.test"]);
    vi.mocked(resolveA2aEndpoint).mockResolvedValue(
      "http://agent-one.test/a2a",
    );
    vi.mocked(sendA2aMessage).mockResolvedValue({});

    await pushDailyDigestToRemoteAgents({ digest, logger: createTestLogger() });

    expect(sendA2aMessage).toHaveBeenCalledWith(
      "http://agent-one.test/a2a",
      expect.anything(),
      { timeoutMs: 30 * 60 * 1000 },
    );
  });

  it("cuts a long message", async () => {
    vi.mocked(getRemoteAgentUrls).mockReturnValue(["http://agent-one.test"]);
    vi.mocked(resolveA2aEndpoint).mockRejectedValue(new Error("x".repeat(500)));
    const logger = createTestLogger();
    const warn = vi.spyOn(logger, "warn");

    await pushDailyDigestToRemoteAgents({ digest, logger });

    expect(warn.mock.calls[0][1]).toMatchObject({ message: "x".repeat(200) });
  });
});
