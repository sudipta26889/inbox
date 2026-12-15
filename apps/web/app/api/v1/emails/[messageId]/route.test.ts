import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { getGmailClientForEmail } from "@/utils/email-account-client";
import { emailDetailResponseSchema } from "@/app/api/v1/emails/validation";
import { GET } from "./route";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/env", async (importOriginal) => {
  const { env } = await importOriginal<typeof import("@/env")>();
  return {
    env: {
      ...env,
      NEXT_PUBLIC_EXTERNAL_API_ENABLED: true,
      API_KEY_SALT: "test-salt",
    },
  };
});
vi.mock("@/utils/email-account-client", () => ({
  getGmailClientForEmail: vi.fn(),
}));

vi.mock("@/utils/redis/email-provider-rate-limit", () => ({
  getEmailProviderRateLimitStateFromRedis: vi.fn().mockResolvedValue(null),
  setEmailProviderRateLimitStateInRedis: vi.fn(),
  deleteEmailProviderRateLimitStateFromRedis: vi.fn(),
  isEmailProviderRateLimitRedisConfigured: vi.fn().mockReturnValue(false),
}));

const messagesGet = vi.fn();
const labelsList = vi.fn();

describe("GET /api/v1/emails/{messageId}", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useKey();
    vi.mocked(getGmailClientForEmail).mockResolvedValue({
      users: {
        messages: { get: messagesGet },
        labels: { list: labelsList },
      },
    } as never);
    labelsList.mockResolvedValue({ data: { labels: [] } });
  });

  it("returns cc and the threading headers, whatever the header case", async () => {
    messagesGet.mockResolvedValue({
      data: message([
        { name: "Subject", value: "Quarterly report" },
        { name: "To", value: "to@example.com" },
        {
          name: "CC",
          value: '"Doe, Jane" <jane@example.com>, bob@example.com',
        },
        { name: "Message-ID", value: "<abc123@mail.example.com>" },
        { name: "In-Reply-To", value: "<parent@mail.example.com>" },
        {
          name: "References",
          value: "<root@mail.example.com> <parent@mail.example.com>",
        },
      ]),
    });

    const response = await call();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.cc).toEqual(["jane@example.com", "bob@example.com"]);
    expect(body.message_id).toBe("<abc123@mail.example.com>");
    expect(body.in_reply_to).toBe("<parent@mail.example.com>");
    expect(body.references).toBe(
      "<root@mail.example.com> <parent@mail.example.com>",
    );
    expect(emailDetailResponseSchema.safeParse(body).success).toBe(true);
  });

  it("returns an empty cc for an empty Cc header", async () => {
    messagesGet.mockResolvedValue({
      data: message([
        { name: "Cc", value: "" },
        { name: "Message-ID", value: "   " },
      ]),
    });

    const body = await (await call()).json();

    expect(body.cc).toEqual([]);
    expect(body.message_id).toBeNull();
  });

  it("returns an empty cc and null ids when the headers are absent", async () => {
    messagesGet.mockResolvedValue({
      data: message([{ name: "Subject", value: "Hello" }]),
    });

    const response = await call();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.cc).toEqual([]);
    expect(body.message_id).toBeNull();
    expect(body.in_reply_to).toBeNull();
    expect(body.references).toBeNull();
    expect(emailDetailResponseSchema.safeParse(body).success).toBe(true);
  });
});

function call() {
  return GET(
    new NextRequest(
      new URL("http://localhost/api/v1/emails/msg-1?account=account-1"),
      { headers: { "API-Key": "test-key" } },
    ),
    { params: Promise.resolve({ messageId: "msg-1" }) },
  );
}

function useKey() {
  prisma.apiKey.findUnique.mockResolvedValue({
    id: "key-1",
    userId: "user-1",
    emailAccountId: "account-1",
    expiresAt: null,
    scopes: ["EMAILS_READ"],
    emailAccount: {
      id: "account-1",
      userId: "user-1",
      email: "owner@example.com",
      account: { id: "login-1", userId: "user-1", provider: "google" },
    },
  } as never);
  prisma.apiKey.update.mockResolvedValue({} as never);
  prisma.emailAccount.findFirst.mockResolvedValue({
    id: "account-1",
    account: { provider: "google" },
  } as never);
}

function message(headers: { name: string; value: string }[]) {
  return {
    id: "msg-1",
    threadId: "thread-1",
    internalDate: "1765800000000",
    snippet: "hi",
    labelIds: [],
    payload: { mimeType: "text/plain", headers, body: { size: 0 } },
  };
}
