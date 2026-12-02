import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import { sharedUserRefusal } from "@/utils/email-account-access";
import prisma from "@/utils/prisma";
import { getCalendarOAuth2Client } from "@/utils/calendar/client";
import { CALENDAR_STATE_COOKIE_NAME } from "@/utils/calendar/constants";
import { CALENDAR_SCOPES } from "@/utils/gmail/scopes";
import {
  generateSignedOAuthState,
  oauthStateCookieOptions,
} from "@/utils/oauth/state";

export type GetCalendarAuthUrlResponse = { url: string };

const getAuthUrl = ({
  emailAccountId,
  reconnectOnly,
}: {
  emailAccountId: string;
  reconnectOnly: boolean;
}) => {
  const oauth2Client = getCalendarOAuth2Client();

  const state = generateSignedOAuthState({
    emailAccountId,
    type: "calendar",
    ...(reconnectOnly && { reconnectOnly: true }),
  });

  const url = oauth2Client.generateAuthUrl({
    access_type: "offline",
    scope: CALENDAR_SCOPES,
    state,
    prompt: "consent",
  });

  return { url, state };
};

export const GET = withEmailAccount(
  "google/calendar/auth-url",
  async (request) => {
    const refusal = sharedUserRefusal(request.auth);
    const { emailAccountId } = request.auth;
    // A shared user may only refresh a connection the account already has: a new
    // one would outlive the share.
    if (refusal) {
      const existingConnection = await prisma.calendarConnection.findFirst({
        where: { emailAccountId, provider: "google" },
        select: { id: true },
      });
      if (!existingConnection) return refusal;
    }
    const { url, state } = getAuthUrl({
      emailAccountId,
      reconnectOnly: Boolean(refusal),
    });

    const res: GetCalendarAuthUrlResponse = { url };
    const response = NextResponse.json(res);

    response.cookies.set(
      CALENDAR_STATE_COOKIE_NAME,
      state,
      oauthStateCookieOptions,
    );

    return response;
  },
);
