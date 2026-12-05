import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createEmailProvider } from "@/utils/email/provider";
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
vi.mock("@/utils/email/provider", () => ({ createEmailProvider: vi.fn() }));

describe("GET /api/v1/emails/{messageId}", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.apiKey.findUnique.mockResolvedValue({
      id: "key-1",
      userId: "user-1",
      emailAccountId: "account-1",
      expiresAt: null,
      scopes: [],
      emailAccount: {
        id: "account-1",
        userId: "user-1",
        email: "owner@example.com",
        account: { id: "login-1", userId: "user-1", provider: "google" },
      },
    } as never);
    prisma.apiKey.update.mockResolvedValue({} as never);
    // Any other account would be found: the user owns or was shared it.
    prisma.emailAccount.findFirst.mockResolvedValue({
      id: "account-2",
      account: { provider: "google" },
    } as never);
    vi.mocked(createEmailProvider).mockResolvedValue({
      getMessagesWithPagination: vi.fn().mockResolvedValue({ messages: [] }),
      getMessage: vi.fn().mockResolvedValue({
        id: "msg-1",
        threadId: "thread-1",
        headers: {},
      }),
      getLabels: vi.fn().mockResolvedValue([]),
    } as never);
  });

  it.each([
    undefined,
    "account-1",
    "OWNER@Example.com",
  ])("reads the key's own mailbox when account is %s", async (account) => {
    const response = await call(account);

    expect(response.status).toBe(200);
    expect(createEmailProvider).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        emailAccountId: "account-1",
        provider: "google",
      }),
    );
  });

  it.each([
    ["another account the user owns, by id", "account-2"],
    ["another account the user owns, by address", "second@example.com"],
    ["an account shared with the user", "shared@example.com"],
  ])("refuses %s", async (_, account) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const response = await call(account);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: "This API key cannot read that account" },
    });
    expect(createEmailProvider).not.toHaveBeenCalled();
    const refusal = warn.mock.calls
      .map((args) => args.join(" "))
      .find((line) => line.includes("API key asked for another account"));
    expect(refusal).toContain("key-1");
    expect(refusal).not.toMatch(/@|account-2/);
    warn.mockRestore();
  });
});

function call(account: string | undefined) {
  const url = new URL("http://localhost/api/v1/emails/msg-1");
  if (account !== undefined) url.searchParams.set("account", account);
  return GET(new NextRequest(url, { headers: { "API-Key": "test-key" } }), {
    params: Promise.resolve({ messageId: "msg-1" }),
  });
}
