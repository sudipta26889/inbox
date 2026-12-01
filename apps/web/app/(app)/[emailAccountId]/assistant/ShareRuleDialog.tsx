"use client";

import { useState } from "react";
import { Trans, useLingui } from "@lingui/react/macro";
import { plural } from "@lingui/core/macro";
import { useAction } from "next-safe-action/hooks";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toastError, toastSuccess } from "@/components/Toast";
import { ActionType } from "@/generated/prisma/enums";
import { shareRuleWithOrganizationAction } from "@/utils/actions/organization-rule";
import { getActionErrorMessage } from "@/utils/error";
import { useAccount } from "@/providers/EmailAccountProvider";
import type { RulesResponse } from "@/app/api/user/rules/route";

export function ShareRuleDialog({
  rule,
  organizations,
  onClose,
  onSettled,
}: {
  rule: RulesResponse[number];
  organizations: { id: string; name: string }[];
  onClose: () => void;
  onSettled: () => void;
}) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const [organizationId, setOrganizationId] = useState(organizations[0]?.id);
  const organizationName =
    organizations.find(({ id }) => id === organizationId)?.name ?? "";
  const fixedRecipients = getFixedRecipients(rule.actions);
  const ruleName = rule.name;

  const { execute, isExecuting } = useAction(
    shareRuleWithOrganizationAction.bind(null, emailAccountId),
    {
      onSuccess: ({ data }) => {
        const renamedCount = data?.renamedCount ?? 0;
        toastSuccess({
          description: renamedCount
            ? t`${plural(renamedCount, {
                one: "Rule shared. # member already had a rule with this name, so their copy was renamed.",
                other:
                  "Rule shared. # members already had a rule with this name, so their copies were renamed.",
              })}`
            : t`Rule shared with the organization`,
        });
        onClose();
      },
      // Stays open so sharing again can finish a half-done share.
      onError: ({ error }) => {
        toastError({ description: getActionErrorMessage(error) });
      },
      onSettled,
    },
  );

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Share with organization</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>
              Every member of {organizationName} gets a copy of "{ruleName}". It
              can then only be edited on the organization's Rules page.
            </Trans>
          </DialogDescription>
        </DialogHeader>

        {organizations.length > 1 && (
          <Select value={organizationId} onValueChange={setOrganizationId}>
            <SelectTrigger aria-label={t`Organization`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {organizations.map(({ id, name }) => (
                <SelectItem key={id} value={id}>
                  {name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        {fixedRecipients.length > 0 && (
          <div className="text-sm">
            <p className="font-medium">
              <Trans>
                Matching mail from every member will be sent to these addresses:
              </Trans>
            </p>
            <ul className="mt-1 list-disc break-all pl-5">
              {fixedRecipients.map((recipient) => (
                <li key={recipient}>{recipient}</li>
              ))}
            </ul>
          </div>
        )}

        {!rule.enabled && (
          <p className="text-sm">
            <Trans>This rule is turned off. Sharing it turns it on.</Trans>
          </p>
        )}

        <p className="text-sm text-muted-foreground">
          <Trans>Learned sender patterns are not shared.</Trans>
        </p>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            <Trans>Cancel</Trans>
          </Button>
          <Button
            loading={isExecuting}
            onClick={() => {
              if (organizationId) execute({ ruleId: rule.id, organizationId });
            }}
          >
            <Trans>Share</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Addresses and URLs written into the rule, which every member's mail would go to.
function getFixedRecipients(actions: RulesResponse[number]["actions"]) {
  const sendingTypes: ActionType[] = [
    ActionType.FORWARD,
    ActionType.SEND_EMAIL,
    ActionType.REPLY,
  ];
  const recipients = actions.flatMap((action) => {
    if (action.type === ActionType.CALL_WEBHOOK) return [action.url];
    if (!sendingTypes.includes(action.type)) return [];
    return [action.to, action.cc, action.bcc];
  });
  return [...new Set(recipients.filter((value): value is string => !!value))];
}
