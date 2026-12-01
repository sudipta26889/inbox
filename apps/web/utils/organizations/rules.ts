import type {
  Action,
  Prisma,
  OrganizationRule,
  OrganizationRuleAction,
} from "@/generated/prisma/client";
import { ActionType } from "@/generated/prisma/enums";
import prisma from "@/utils/prisma";
import { SafeError } from "@/utils/error";
import { isDuplicateError } from "@/utils/prisma-helpers";
import type { Logger } from "@/utils/logger";
import type { EmailProvider } from "@/utils/email/types";
import type { OutlookFolder } from "@/utils/outlook/folders";
import { hasOrganizationAdminRole } from "@/utils/organizations/roles";
import type { RuleActionCreateData } from "@/utils/rule/rule";
import {
  isOrganizationRuleActionTypeAvailable,
  ORGANIZATION_RULE_ACTION_DISABLED_MESSAGE,
  ORGANIZATION_RULE_ACTION_TYPES,
} from "@/utils/organizations/rule-action-types";

export const RULE_MANAGED_BY_ORGANIZATION_ERROR =
  "This rule is managed by your organization and can't be edited here. Ask an organization admin to change it.";

// Only fields safe to materialize for every member; account-specific ids are resolved at execution.
export const ORGANIZATION_RULE_ACTION_COPY_FIELDS = [
  "type",
  "label",
  "subject",
  "content",
  "to",
  "cc",
  "bcc",
  "url",
  "folderName",
  "delayInMinutes",
  "staticAttachments",
] as const satisfies readonly (keyof OrganizationRuleAction &
  keyof RuleActionCreateData)[];

const MAX_NAME_CONFLICT_RETRIES = 5;

const UNSUPPORTED_ORGANIZATION_ACTION_TYPES: ActionType[] = [
  ActionType.NOTIFY_MESSAGING_CHANNEL,
  ActionType.DRAFT_MESSAGING_CHANNEL,
];

export type OrganizationRuleActionInput = Omit<
  Prisma.OrganizationRuleActionCreateManyOrganizationRuleInput,
  "createdAt" | "updatedAt"
>;

export type OrganizationRuleData = {
  name: string;
  instructions?: string | null;
  enabled?: boolean;
  runOnThreads?: boolean;
  conditionalOperator?: Prisma.OrganizationRuleCreateInput["conditionalOperator"];
  from?: string | null;
  to?: string | null;
  subject?: string | null;
  body?: string | null;
};

export function computeMemberRuleEnabled({
  orgEnabled,
  memberEnabled,
}: {
  orgEnabled: boolean;
  memberEnabled: boolean;
}): boolean {
  return orgEnabled && memberEnabled;
}

export function assertOrganizationRuleActionsSupported(
  actions: { id?: string; type: ActionType }[],
  existingActions: { id: string; type: ActionType }[] = [],
) {
  const messagingAction = actions.find((action) =>
    UNSUPPORTED_ORGANIZATION_ACTION_TYPES.includes(action.type),
  );
  if (messagingAction) {
    throw new SafeError(
      "Messaging channel actions can't be used in organization rules because each member needs their own channel.",
    );
  }

  const supportedActionTypes: readonly ActionType[] =
    ORGANIZATION_RULE_ACTION_TYPES;
  const unsupportedAction = actions.find(
    (action) => !supportedActionTypes.includes(action.type),
  );
  if (unsupportedAction) {
    throw new SafeError(
      "This action type can't be used in organization rules.",
    );
  }

  const actionIds = actions.flatMap((action) => (action.id ? [action.id] : []));
  if (new Set(actionIds).size !== actionIds.length) {
    throw new SafeError("Organization rule action specified more than once.");
  }

  const unknownAction = actions.find(
    (action) =>
      action.id &&
      !existingActions.some((existing) => existing.id === action.id),
  );
  if (unknownAction) {
    throw new SafeError("Organization rule action not found.");
  }

  const disabledAction = actions.find(
    (action) =>
      !isOrganizationRuleActionTypeAvailable(action.type) &&
      !existingActions.some(
        (existing) =>
          existing.id === action.id && existing.type === action.type,
      ),
  );
  if (disabledAction) {
    throw new SafeError(ORGANIZATION_RULE_ACTION_DISABLED_MESSAGE);
  }
}

export async function assertRuleIsNotOrgManaged({
  ruleId,
  emailAccountId,
}: {
  ruleId: string;
  emailAccountId: string;
}) {
  const rule = await prisma.rule.findUnique({
    where: { id_emailAccountId: { id: ruleId, emailAccountId } },
    select: { organizationRuleId: true },
  });
  if (rule?.organizationRuleId) {
    throw new SafeError(RULE_MANAGED_BY_ORGANIZATION_ERROR);
  }
}

export async function createOrganizationRule({
  organizationId,
  data,
  actions,
  logger,
}: {
  organizationId: string;
  data: OrganizationRuleData;
  actions: OrganizationRuleActionInput[];
  logger: Logger;
}) {
  assertOrganizationRuleActionsSupported(actions);

  const organizationRule = await prisma.organizationRule
    .create({
      data: {
        organizationId,
        name: data.name,
        instructions: data.instructions ?? undefined,
        enabled: data.enabled ?? undefined,
        runOnThreads: data.runOnThreads ?? undefined,
        conditionalOperator: data.conditionalOperator ?? undefined,
        from: data.from ?? undefined,
        to: data.to ?? undefined,
        subject: data.subject ?? undefined,
        body: data.body ?? undefined,
        actions: { createMany: { data: actions } },
      },
    })
    .catch(rethrowDuplicateNameError);

  await syncOrganizationRuleToMembers({
    organizationRuleId: organizationRule.id,
    logger,
  });

  return organizationRule;
}

// Turns a personal rule into an organization rule without leaving the sharer
// with a second copy: the source rule itself becomes their member copy.
export async function shareRuleWithOrganization({
  ruleId,
  organizationId,
  emailAccountId,
  getEmailProvider,
  logger,
}: {
  ruleId: string;
  organizationId: string;
  emailAccountId: string;
  getEmailProvider: () => Promise<EmailProvider>;
  logger: Logger;
}) {
  // By email account, so a user's other account can't lend its role.
  const member = await prisma.member.findUnique({
    where: {
      organizationId_emailAccountId: { organizationId, emailAccountId },
    },
    select: { role: true },
  });
  if (!member || !hasOrganizationAdminRole(member.role)) {
    throw new SafeError(
      "Only organization owners or admins can share rules with the organization.",
    );
  }

  const rule = await prisma.rule.findUnique({
    where: { id_emailAccountId: { id: ruleId, emailAccountId } },
    include: {
      actions: true,
      attachmentSources: { select: { id: true } },
      organizationRule: { select: { organizationId: true } },
    },
  });
  if (!rule) throw new SafeError("Rule not found");
  if (rule.systemType) {
    throw new SafeError("Default rules can't be shared with an organization.");
  }
  const hasCondition = [
    rule.instructions,
    rule.from,
    rule.to,
    rule.subject,
    rule.body,
  ].some((value) => value?.trim());
  if (!hasCondition) {
    throw new SafeError(
      "This rule only uses learned sender patterns, which aren't shared. Add instructions or a from, to, subject or body condition first.",
    );
  }
  const hasAttachments =
    rule.attachmentSources.length > 0 ||
    rule.actions.some(
      (action) =>
        Array.isArray(action.staticAttachments) &&
        action.staticAttachments.length > 0,
    );
  if (hasAttachments) {
    throw new SafeError(
      "Rules with attachments can't be shared because the files are in your own drive.",
    );
  }
  assertOrganizationRuleActionsSupported(
    rule.actions.map(({ type }) => ({ type })),
  );

  let organizationRuleId = rule.organizationRuleId;
  if (organizationRuleId) {
    // Already linked to this organization: finish a half-done share.
    if (rule.organizationRule?.organizationId !== organizationId) {
      throw new SafeError(RULE_MANAGED_BY_ORGANIZATION_ERROR);
    }
  } else {
    const actions = await toOrganizationRuleActions(
      rule.actions,
      getEmailProvider,
    );
    const updated = await prisma.rule
      .update({
        where: {
          id_emailAccountId: { id: ruleId, emailAccountId },
          organizationRuleId: null,
        },
        data: {
          organizationRuleMemberEnabled: true,
          organizationRule: {
            create: {
              organizationId,
              sharedFromEmailAccountId: emailAccountId,
              name: rule.name,
              instructions: rule.instructions,
              runOnThreads: rule.runOnThreads,
              conditionalOperator: rule.conditionalOperator,
              from: rule.from,
              to: rule.to,
              subject: rule.subject,
              body: rule.body,
              enabled: true,
              actions: { createMany: { data: actions } },
            },
          },
        },
        select: { organizationRuleId: true },
      })
      .catch(rethrowDuplicateNameError);
    organizationRuleId = updated.organizationRuleId!;
  }

  return syncOrganizationRuleToMembers({ organizationRuleId, logger });
}

export async function updateOrganizationRule({
  organizationRuleId,
  organizationId,
  data,
  actions,
  logger,
}: {
  organizationRuleId: string;
  organizationId: string;
  data: OrganizationRuleData;
  actions: OrganizationRuleActionInput[];
  logger: Logger;
}) {
  const existing = await prisma.organizationRule.findFirst({
    where: { id: organizationRuleId, organizationId },
    select: { id: true, actions: { select: { id: true, type: true } } },
  });
  if (!existing) throw new SafeError("Organization rule not found");

  assertOrganizationRuleActionsSupported(actions, existing.actions);
  const actionsCreateData = actions.map(withoutOrganizationRuleActionId);

  const organizationRule = await prisma.organizationRule
    .update({
      where: { id: organizationRuleId },
      data: {
        name: data.name,
        instructions: data.instructions ?? null,
        runOnThreads: data.runOnThreads,
        conditionalOperator: data.conditionalOperator ?? undefined,
        from: data.from ?? null,
        to: data.to ?? null,
        subject: data.subject ?? null,
        body: data.body ?? null,
        actions: { deleteMany: {}, createMany: { data: actionsCreateData } },
      },
    })
    .catch(rethrowDuplicateNameError);

  await syncOrganizationRuleToMembers({ organizationRuleId, logger });

  return organizationRule;
}

export async function deleteOrganizationRuleAndMemberCopies({
  organizationRuleId,
  organizationId,
}: {
  organizationRuleId: string;
  organizationId: string;
}) {
  const organizationRule = await prisma.organizationRule.findFirst({
    where: { id: organizationRuleId, organizationId },
    select: { sharedFromEmailAccountId: true },
  });
  if (!organizationRule) return;

  const where = { id: organizationRuleId, organizationId };
  const { sharedFromEmailAccountId } = organizationRule;
  if (!sharedFromEmailAccountId) {
    await prisma.organizationRule.deleteMany({ where });
    return;
  }

  // Detach first, or the cascade would delete the sharer's own rule.
  await prisma.$transaction([
    prisma.rule.updateMany({
      where: { organizationRuleId, emailAccountId: sharedFromEmailAccountId },
      data: { organizationRuleId: null, organizationRuleMemberEnabled: null },
    }),
    prisma.organizationRule.deleteMany({ where }),
  ]);
}

// Removes the materialized org-rule copies for a member leaving an organization.
// Personal rules (organizationRuleId null) never match the relation filter.
// Rules this member shared become personal again instead of being removed.
export async function deleteMemberOrganizationRuleCopies({
  emailAccountId,
  organizationId,
}: {
  emailAccountId: string;
  organizationId: string;
}) {
  await prisma.$transaction([
    prisma.rule.updateMany({
      where: {
        emailAccountId,
        organizationRule: {
          organizationId,
          sharedFromEmailAccountId: emailAccountId,
        },
      },
      data: { organizationRuleId: null, organizationRuleMemberEnabled: null },
    }),
    // The org rule no longer has a source rule to protect.
    prisma.organizationRule.updateMany({
      where: { organizationId, sharedFromEmailAccountId: emailAccountId },
      data: { sharedFromEmailAccountId: null },
    }),
    prisma.rule.deleteMany({
      where: { emailAccountId, organizationRule: { organizationId } },
    }),
  ]);
}

export async function setOrganizationRuleEnabled({
  organizationRuleId,
  organizationId,
  enabled,
}: {
  organizationRuleId: string;
  organizationId: string;
  enabled: boolean;
}) {
  const updated = await prisma.organizationRule.updateMany({
    where: { id: organizationRuleId, organizationId },
    data: { enabled },
  });
  if (updated.count === 0) throw new SafeError("Organization rule not found");

  // Re-derive each copy's enabled from the new org state and the member's opt-in.
  if (enabled) {
    await prisma.rule.updateMany({
      where: {
        organizationRuleId,
        NOT: { organizationRuleMemberEnabled: false },
      },
      data: { enabled: true },
    });
    await prisma.rule.updateMany({
      where: { organizationRuleId, organizationRuleMemberEnabled: false },
      data: { enabled: false },
    });
  } else {
    await prisma.rule.updateMany({
      where: { organizationRuleId },
      data: { enabled: false },
    });
  }
}

export async function setMemberOrganizationRuleEnabled({
  ruleId,
  emailAccountId,
  enabled,
}: {
  ruleId: string;
  emailAccountId: string;
  enabled: boolean;
}) {
  const rule = await prisma.rule.findUnique({
    where: { id_emailAccountId: { id: ruleId, emailAccountId } },
    select: {
      organizationRuleId: true,
      organizationRule: { select: { enabled: true } },
    },
  });

  if (!rule?.organizationRuleId || !rule.organizationRule) {
    throw new SafeError("This rule is not managed by your organization.");
  }

  await prisma.rule.update({
    where: { id_emailAccountId: { id: ruleId, emailAccountId } },
    data: {
      organizationRuleMemberEnabled: enabled,
      enabled: computeMemberRuleEnabled({
        orgEnabled: rule.organizationRule.enabled,
        memberEnabled: enabled,
      }),
    },
  });
}

export async function syncOrganizationRuleToMembers({
  organizationRuleId,
  logger,
}: {
  organizationRuleId: string;
  logger: Logger;
}) {
  const organizationRule = await prisma.organizationRule.findUnique({
    where: { id: organizationRuleId },
    include: { actions: true },
  });
  if (!organizationRule) throw new SafeError("Organization rule not found");

  const members = await prisma.member.findMany({
    where: { organizationId: organizationRule.organizationId },
    select: { emailAccountId: true },
  });

  const actionsCreateData = mapOrganizationRuleActions(
    organizationRule.actions,
  );

  let renamedCount = 0;
  for (const member of members) {
    const name = await materializeMemberRuleCopy({
      organizationRule,
      emailAccountId: member.emailAccountId,
      actionsCreateData,
      logger,
    });
    if (name && name !== organizationRule.name) renamedCount++;
  }

  return { renamedCount };
}

export async function syncOrganizationRulesForNewMember({
  organizationId,
  emailAccountId,
  logger,
}: {
  organizationId: string;
  emailAccountId: string;
  logger: Logger;
}) {
  const organizationRules = await prisma.organizationRule.findMany({
    where: { organizationId },
    include: { actions: true },
  });

  for (const organizationRule of organizationRules) {
    await materializeMemberRuleCopy({
      organizationRule,
      emailAccountId,
      actionsCreateData: mapOrganizationRuleActions(organizationRule.actions),
      logger,
    });
  }
}

function rethrowDuplicateNameError(error: unknown): never {
  if (isDuplicateError(error, "name")) {
    throw new SafeError("An organization rule with this name already exists.");
  }
  throw error;
}

function withoutOrganizationRuleActionId({
  id: _id,
  ...action
}: OrganizationRuleActionInput) {
  return action;
}

function mapOrganizationRuleActions(
  actions: Pick<
    OrganizationRuleAction,
    (typeof ORGANIZATION_RULE_ACTION_COPY_FIELDS)[number]
  >[],
): RuleActionCreateData[] {
  return actions.map((action) => {
    const data: Record<string, unknown> = {};
    for (const field of ORGANIZATION_RULE_ACTION_COPY_FIELDS) {
      const value = action[field];
      if (value !== null && value !== undefined) {
        data[field] = value;
      }
    }
    return data as RuleActionCreateData;
  });
}

async function materializeMemberRuleCopy({
  organizationRule,
  emailAccountId,
  actionsCreateData,
  logger,
}: {
  organizationRule: OrganizationRule;
  emailAccountId: string;
  actionsCreateData: RuleActionCreateData[];
  logger: Logger;
}): Promise<string | undefined> {
  const existing = await prisma.rule.findFirst({
    where: { emailAccountId, organizationRuleId: organizationRule.id },
    select: { id: true, organizationRuleMemberEnabled: true },
  });

  const memberEnabled = existing?.organizationRuleMemberEnabled ?? true;
  const enabled = computeMemberRuleEnabled({
    orgEnabled: organizationRule.enabled,
    memberEnabled,
  });

  const writeCopy = (name: string) => {
    const data = {
      name,
      instructions: organizationRule.instructions,
      runOnThreads: organizationRule.runOnThreads,
      conditionalOperator: organizationRule.conditionalOperator,
      from: organizationRule.from,
      to: organizationRule.to,
      subject: organizationRule.subject,
      body: organizationRule.body,
      enabled,
      organizationRuleMemberEnabled: memberEnabled,
    };
    return existing
      ? prisma.rule.update({
          where: { id: existing.id, emailAccountId },
          data: {
            ...data,
            actions: {
              deleteMany: {},
              createMany: { data: actionsCreateData },
            },
          },
        })
      : prisma.rule.create({
          data: {
            ...data,
            emailAccountId,
            organizationRuleId: organizationRule.id,
            actions: { createMany: { data: actionsCreateData } },
          },
        });
  };

  for (let attempt = 0; attempt < MAX_NAME_CONFLICT_RETRIES; attempt++) {
    const name =
      attempt === 0
        ? organizationRule.name
        : await availableRuleName({
            emailAccountId,
            desiredName: organizationRule.name,
            excludeOrganizationRuleId: organizationRule.id,
          });
    try {
      await writeCopy(name);
      return name;
    } catch (error) {
      // A concurrent sync already materialized this copy.
      if (isDuplicateError(error, ["emailAccountId", "organizationRuleId"])) {
        return;
      }
      if (isDuplicateError(error, "name")) continue;
      throw error;
    }
  }

  // Use a stable suffix as a final fallback after repeated concurrent conflicts.
  logger.warn(
    "Using fallback name for org rule copy after repeated conflicts",
    {
      organizationRuleId: organizationRule.id,
      emailAccountId,
    },
  );
  try {
    const name = await availableRuleName({
      emailAccountId,
      desiredName: `${organizationRule.name} (${organizationRule.id})`,
      excludeOrganizationRuleId: organizationRule.id,
    });
    await writeCopy(name);
    return name;
  } catch (error) {
    if (isDuplicateError(error, ["emailAccountId", "organizationRuleId"])) {
      return;
    }
    throw error;
  }
}

// Copies keep names only, so read the current ones: a stored name goes stale
// when the label or folder is renamed.
async function toOrganizationRuleActions(
  actions: Action[],
  getEmailProvider: () => Promise<EmailProvider>,
) {
  const needsProvider = actions.some(
    (action) => action.labelId || action.folderId,
  );
  const provider = needsProvider ? await getEmailProvider() : null;
  const labels = actions.some((action) => action.labelId)
    ? await provider!.getLabels({ includeHidden: true })
    : [];
  const folders = actions.some((action) => action.folderId)
    ? flattenFolders(await provider!.getFolders())
    : [];

  return mapOrganizationRuleActions(
    actions.map((action) => {
      const label =
        labels.find(({ id }) => id === action.labelId)?.name ?? action.label;
      const folderName =
        folders.find(({ id }) => id === action.folderId)?.displayName ??
        action.folderName;
      if ((action.labelId && !label) || (action.folderId && !folderName)) {
        throw new SafeError(
          "A label or folder used by this rule no longer exists. Edit the rule and try again.",
        );
      }
      return { ...action, label, folderName };
    }),
  ) as Prisma.OrganizationRuleActionCreateManyOrganizationRuleInput[];
}

function flattenFolders(folders: OutlookFolder[]): OutlookFolder[] {
  return folders.flatMap((folder) => [
    folder,
    ...flattenFolders(folder.childFolders ?? []),
  ]);
}

async function availableRuleName({
  emailAccountId,
  desiredName,
  excludeOrganizationRuleId,
}: {
  emailAccountId: string;
  desiredName: string;
  excludeOrganizationRuleId: string;
}): Promise<string> {
  const rules = await prisma.rule.findMany({
    where: {
      emailAccountId,
      name: { startsWith: desiredName },
      NOT: { organizationRuleId: excludeOrganizationRuleId },
    },
    select: { name: true },
  });
  const taken = new Set(rules.map((rule) => rule.name));
  if (!taken.has(desiredName)) return desiredName;

  let suffix = 2;
  while (taken.has(`${desiredName} (${suffix})`)) suffix++;
  return `${desiredName} (${suffix})`;
}
