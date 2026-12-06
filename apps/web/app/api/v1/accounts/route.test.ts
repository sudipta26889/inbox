import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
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

describe("GET /api/v1/accounts", () => {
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
  });

  it("lists only the key's own account, even when its user has more", async () => {
    prisma.emailAccount.findMany.mockResolvedValue([
      {
        id: "account-1",
        email: "owner@example.com",
        account: { provider: "google" },
      },
      {
        id: "account-2",
        email: "second@example.com",
        account: { provider: "google" },
      },
    ] as never);

    const response = await GET(
      new NextRequest("http://localhost/api/v1/accounts", {
        headers: { "API-Key": "test-key" },
      }),
      { params: Promise.resolve({}) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      accounts: [
        {
          id: "account-1",
          email: "owner@example.com",
          provider: "google",
          is_default: true,
        },
      ],
    });
    expect(prisma.emailAccount.findMany).not.toHaveBeenCalled();
  });
});
