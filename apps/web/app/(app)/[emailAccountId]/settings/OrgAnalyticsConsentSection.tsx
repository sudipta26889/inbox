"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { useCallback } from "react";
import { useAction } from "next-safe-action/hooks";
import { Switch } from "@/components/ui/switch";
import { LoadingContent } from "@/components/LoadingContent";
import {
  Item,
  ItemContent,
  ItemTitle,
  ItemDescription,
  ItemActions,
  ItemSeparator,
} from "@/components/ui/item";
import { toastSuccess, toastError } from "@/components/Toast";
import { getActionErrorMessage } from "@/utils/error";
import { updateAnalyticsConsentAction } from "@/utils/actions/organization";
import { useOrganizationMembership } from "@/hooks/useOrganizationMembership";
import { useUser } from "@/hooks/useUser";

export function OrgAnalyticsConsentSection({
  emailAccountId,
}: {
  emailAccountId: string;
}) {
  const { data: user } = useUser();
  const memberships = user?.members?.filter(
    (member) => member.emailAccountId === emailAccountId,
  );

  return memberships?.map(({ organizationId }) => (
    <OrgAnalyticsConsentItem
      key={organizationId}
      emailAccountId={emailAccountId}
      organizationId={organizationId}
    />
  ));
}

function OrgAnalyticsConsentItem({
  emailAccountId,
  organizationId,
}: {
  emailAccountId: string;
  organizationId: string;
}) {
  const { t } = useLingui();
  const { data, isLoading, error, mutate } = useOrganizationMembership(
    emailAccountId,
    organizationId,
  );

  const { execute, isExecuting } = useAction(
    updateAnalyticsConsentAction.bind(null, emailAccountId),
    {
      onSuccess: () => {
        toastSuccess({ description: t`Settings updated!` });
      },
      onError: (error) => {
        mutate();
        toastError({
          description: getActionErrorMessage(error.error, {
            prefix: t`Failed to update settings`,
          }),
        });
      },
      onSettled: () => {
        mutate();
      },
    },
  );

  const handleToggle = useCallback(
    (checked: boolean) => {
      if (!data) return;

      const optimisticData = {
        ...data,
        allowOrgAdminAnalytics: checked,
      };
      mutate(optimisticData, false);
      execute({ organizationId, allowOrgAdminAnalytics: checked });
    },
    [data, execute, mutate, organizationId],
  );

  if (!isLoading && !error && !data?.organizationId) {
    return null;
  }

  return (
    <LoadingContent loading={isLoading} error={error}>
      {data?.organizationId && (
        <>
          <ItemSeparator />
          <Item size="sm">
            <ItemContent>
              <ItemTitle>
                <Trans>Organization Analytics</Trans>
              </ItemTitle>
              <ItemDescription>
                {data.organizationName ? (
                  <Trans>
                    Allow organization admins from {data.organizationName} to
                    view your usage
                  </Trans>
                ) : (
                  <Trans>Allow organization admins to view your usage</Trans>
                )}
              </ItemDescription>
            </ItemContent>
            <ItemActions>
              <Switch
                checked={data.allowOrgAdminAnalytics}
                onCheckedChange={handleToggle}
                disabled={isExecuting}
              />
            </ItemActions>
          </Item>
        </>
      )}
    </LoadingContent>
  );
}
