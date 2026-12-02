"use client";

import { useLingui } from "@lingui/react/macro";
import { useState } from "react";
import Image from "next/image";
import { Button } from "@/components/ui/button";
import { useAccount } from "@/providers/EmailAccountProvider";
import { toastError } from "@/components/Toast";
import { captureException } from "@/utils/error";
import type { GetCalendarAuthUrlResponse } from "@/app/api/google/calendar/auth-url/route";
import { fetchWithAccount } from "@/utils/fetch";
import { CALENDAR_ONBOARDING_RETURN_COOKIE } from "@/utils/calendar/constants";
import { useProductAnalytics } from "@/hooks/useProductAnalytics";
import type { AppPage } from "@/utils/analytics/product";
import { redirectToSafeUrl } from "@/utils/redirect";

export function ConnectCalendar({
  analyticsPage,
  onboardingReturnPath,
}: {
  analyticsPage?: AppPage;
  onboardingReturnPath?: string;
}) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const analytics = useProductAnalytics(analyticsPage);
  const [isConnectingGoogle, setIsConnectingGoogle] = useState(false);
  const [isConnectingMicrosoft, setIsConnectingMicrosoft] = useState(false);

  const setOnboardingReturnCookie = () => {
    if (onboardingReturnPath) {
      document.cookie = `${CALENDAR_ONBOARDING_RETURN_COOKIE}=${encodeURIComponent(onboardingReturnPath)}; path=/; max-age=180; SameSite=Lax; Secure`;
    }
  };

  const handleConnectGoogle = async () => {
    analytics.captureAction("calendar_connect_started", {
      provider: "google",
      has_onboarding_return_path: Boolean(onboardingReturnPath),
    });
    setIsConnectingGoogle(true);
    try {
      const url = await fetchCalendarAuthUrl("google", emailAccountId);
      setOnboardingReturnCookie();
      redirectToSafeUrl(url, { allowExternal: true });
    } catch (error) {
      analytics.captureAction("calendar_connect_start_failed", {
        provider: "google",
      });
      captureException(error, {
        extra: { context: "Google Calendar OAuth initiation" },
      });
      toastError({
        title: t`Error initiating Google calendar connection`,
        description:
          getKnownErrorMessage(error) ?? t`Please try again or contact support`,
      });
      setIsConnectingGoogle(false);
    }
  };

  const handleConnectMicrosoft = async () => {
    analytics.captureAction("calendar_connect_started", {
      provider: "microsoft",
      has_onboarding_return_path: Boolean(onboardingReturnPath),
    });
    setIsConnectingMicrosoft(true);
    try {
      const url = await fetchCalendarAuthUrl("microsoft", emailAccountId);
      setOnboardingReturnCookie();
      redirectToSafeUrl(url, { allowExternal: true });
    } catch (error) {
      analytics.captureAction("calendar_connect_start_failed", {
        provider: "microsoft",
      });
      captureException(error, {
        extra: { context: "Microsoft Calendar OAuth initiation" },
      });
      toastError({
        title: t`Error initiating Microsoft calendar connection`,
        description:
          getKnownErrorMessage(error) ?? t`Please try again or contact support`,
      });
      setIsConnectingMicrosoft(false);
    }
  };

  return (
    <div className="flex gap-2 flex-wrap md:flex-nowrap">
      <Button
        onClick={handleConnectGoogle}
        disabled={isConnectingGoogle || isConnectingMicrosoft}
        variant="outline"
        className="flex items-center gap-2 w-full md:w-auto"
      >
        <Image
          src="/images/google.svg"
          alt="Google"
          width={16}
          height={16}
          unoptimized
        />
        {isConnectingGoogle ? t`Connecting...` : t`Add Google Calendar`}
      </Button>

      <Button
        onClick={handleConnectMicrosoft}
        disabled={isConnectingGoogle || isConnectingMicrosoft}
        variant="outline"
        className="flex items-center gap-2 w-full md:w-auto"
      >
        <Image
          src="/images/microsoft.svg"
          alt="Microsoft"
          width={16}
          height={16}
          unoptimized
        />
        {isConnectingMicrosoft ? t`Connecting...` : t`Add Outlook Calendar`}
      </Button>
    </div>
  );
}

export async function fetchCalendarAuthUrl(
  provider: "google" | "microsoft",
  emailAccountId: string,
) {
  const path = provider === "google" ? "google" : "outlook";
  const response = await fetchWithAccount({
    url: `/api/${path}/calendar/auth-url`,
    emailAccountId,
    init: { headers: { "Content-Type": "application/json" } },
  });

  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw Object.assign(
      new Error(`Failed to initiate ${provider} calendar connection`),
      { knownError: body?.isKnownError ? body.error : undefined },
    );
  }

  const data: GetCalendarAuthUrlResponse = await response.json();
  return data.url;
}

export function getKnownErrorMessage(error: unknown): string | undefined {
  return (error as { knownError?: string }).knownError;
}
