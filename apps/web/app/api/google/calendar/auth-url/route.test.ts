import { NextRequest, type NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { CALENDAR_STATE_COOKIE_NAME } from "@/utils/calendar/constants";
import { OWNER_ONLY_MESSAGE } from "@/utils/email-account-access";
import { parseSignedOAuthState } from "@/utils/oauth/state";

const { authState } = vi.hoisted(() => ({
  authState: { actorUserId: "owner" },
}));

vi.mock("@/utils/prisma");
vi.mock("@/env", () => ({
  env: {
    AUTH_SECRET: "test-auth-secret",
    NEXT_PUBLIC_BASE_URL: "http://localhost:3000",
  },
}));
vi.mock("@/utils/middleware", async () => {
  const { createWithEmailAccountTestMiddleware } = await vi.importActual<
    typeof import("@/__tests__/helpers")
  >("@/__tests__/helpers");

  return createWithEmailAccountTestMiddleware({
    auth: {
      userId: "owner",
      get actorUserId() {
        return authState.actorUserId;
      },
      emailAccountId: "acct-1",
      email: "mailbox@example.com",
    },
  });
});
vi.mock("@/utils/calendar/client", () => ({
  getCalendarOAuth2Client: () => ({
    generateAuthUrl: () => "https://auth.example.com/authorize",
  }),
}));

import { GET } from "./route";

describe("GET /api/google/calendar/auth-url", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.actorUserId = "owner";
  });

  it("refuses a shared user when there is no google connection", async () => {
    authState.actorUserId = "shared-user";

    const response = await callRoute();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: OWNER_ONLY_MESSAGE,
    });
    expect(prisma.calendarConnection.findFirst).toHaveBeenCalledWith({
      where: { emailAccountId: "acct-1", provider: "google" },
      select: { id: true },
    });
  });

  it("lets a shared user reconnect an existing connection only", async () => {
    authState.actorUserId = "shared-user";
    prisma.calendarConnection.findFirst.mockResolvedValue({
      id: "connection-id",
    } as never);

    const response = await callRoute();

    expect(response.status).toBe(200);
    expect(readState(response)).toMatchObject({
      emailAccountId: "acct-1",
      reconnectOnly: true,
    });
  });

  it("gives the owner an authorize URL", async () => {
    const response = await callRoute();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      url: "https://auth.example.com/authorize",
    });
    expect(readState(response)).not.toHaveProperty("reconnectOnly");
  });
});

function callRoute() {
  return GET(
    new NextRequest("http://localhost:3000/api/google/calendar/auth-url"),
    {} as never,
  );
}

function readState(response: Response) {
  const { cookies } = response as NextResponse;
  return parseSignedOAuthState(cookies.get(CALENDAR_STATE_COOKIE_NAME)!.value);
}
