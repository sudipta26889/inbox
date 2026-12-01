import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { Prisma } from "@/generated/prisma/client";
import { ActionType, LogicalOperator } from "@/generated/prisma/enums";
import { createTestLogger } from "@/__tests__/helpers";
import { createMockEmailProvider } from "@/utils/__mocks__/email-provider";
import {
  assertOrganizationRuleActionsSupported,
  assertRuleIsNotOrgManaged,
  computeMemberRuleEnabled,
  deleteMemberOrganizationRuleCopies,
  deleteOrganizationRuleAndMemberCopies,
  setMemberOrganizationRuleEnabled,
  setOrganizationRuleEnabled,
  shareRuleWithOrganization,
  syncOrganizationRuleToMembers,
  syncOrganizationRulesForNewMember,
} from "./rules";

const { mockEnv } = vi.hoisted(() => ({
  mockEnv: {
    autoDraftDisabled: false,
    emailSendEnabled: true,
    webhookActionEnabled: true,
    deleteEmailActionEnabled: true,
  },
}));

vi.mock("@/env", () => ({
  env: {
    get NEXT_PUBLIC_AUTO_DRAFT_DISABLED() {
      return mockEnv.autoDraftDisabled;
    },
    get NEXT_PUBLIC_EMAIL_SEND_ENABLED() {
      return mockEnv.emailSendEnabled;
    },
    get NEXT_PUBLIC_WEBHOOK_ACTION_ENABLED() {
      return mockEnv.webhookActionEnabled;
    },
    get NEXT_PUBLIC_DELETE_EMAIL_ACTION_ENABLED() {
      return mockEnv.deleteEmailActionEnabled;
    },
  },
}));

vi.mock("@/utils/prisma");

const logger = createTestLogger();

function orgAction(overrides: Record<string, unknown> = {}) {
  return {
    id: "org-action-1",
    organizationRuleId: "org-rule-1",
    type: ActionType.LABEL,
    label: "Invoices",
    subject: null,
    content: null,
    to: null,
    cc: null,
    bcc: null,
    url: null,
    folderName: null,
    delayInMinutes: null,
    staticAttachments: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    labelId: "admin-label-id",
    folderId: "admin-folder-id",
    messagingChannelId: "admin-channel-id",
    ...overrides,
  };
}

function orgRule(overrides: Record<string, unknown> = {}) {
  return {
    id: "org-rule-1",
    organizationId: "org-1",
    enabled: true,
    name: "Invoices",
    instructions: "Emails that look like invoices",
    runOnThreads: false,
    conditionalOperator: LogicalOperator.AND,
    from: null,
    to: null,
    subject: null,
    body: null,
    actions: [orgAction()],
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe("computeMemberRuleEnabled", () => {
  it.each([
    { orgEnabled: true, memberEnabled: true, expected: true },
    { orgEnabled: true, memberEnabled: false, expected: false },
    { orgEnabled: false, memberEnabled: true, expected: false },
    { orgEnabled: false, memberEnabled: false, expected: false },
  ])("org=$orgEnabled member=$memberEnabled -> $expected", ({
    orgEnabled,
    memberEnabled,
    expected,
  }) => {
    expect(computeMemberRuleEnabled({ orgEnabled, memberEnabled })).toBe(
      expected,
    );
  });
});

describe("assertOrganizationRuleActionsSupported", () => {
  beforeEach(() => {
    mockEnv.autoDraftDisabled = false;
    mockEnv.emailSendEnabled = true;
    mockEnv.webhookActionEnabled = true;
    mockEnv.deleteEmailActionEnabled = true;
  });

  it("rejects messaging channel actions", () => {
    expect(() =>
      assertOrganizationRuleActionsSupported([
        { type: ActionType.NOTIFY_MESSAGING_CHANNEL },
      ]),
    ).toThrow();
    expect(() =>
      assertOrganizationRuleActionsSupported([
        { type: ActionType.DRAFT_MESSAGING_CHANNEL },
      ]),
    ).toThrow();
  });

  it("allows non-messaging actions", () => {
    expect(() =>
      assertOrganizationRuleActionsSupported([
        { type: ActionType.LABEL },
        { type: ActionType.ARCHIVE },
      ]),
    ).not.toThrow();
  });

  it("rejects draft actions when auto-drafting is disabled", () => {
    mockEnv.autoDraftDisabled = true;

    expect(() =>
      assertOrganizationRuleActionsSupported([
        { type: ActionType.DRAFT_EMAIL },
      ]),
    ).toThrow();
  });

  it("allows an unchanged persisted action after it is disabled", () => {
    mockEnv.autoDraftDisabled = true;

    expect(() =>
      assertOrganizationRuleActionsSupported(
        [{ id: "organization-action-1", type: ActionType.DRAFT_EMAIL }],
        [{ id: "organization-action-1", type: ActionType.DRAFT_EMAIL }],
      ),
    ).not.toThrow();
  });

  it("rejects changing a persisted action to a disabled type", () => {
    mockEnv.autoDraftDisabled = true;

    expect(() =>
      assertOrganizationRuleActionsSupported(
        [{ id: "organization-action-1", type: ActionType.DRAFT_EMAIL }],
        [{ id: "organization-action-1", type: ActionType.LABEL }],
      ),
    ).toThrow();
  });

  it("rejects repeated persisted action ids", () => {
    expect(() =>
      assertOrganizationRuleActionsSupported(
        [
          { id: "organization-action-1", type: ActionType.LABEL },
          { id: "organization-action-1", type: ActionType.LABEL },
        ],
        [{ id: "organization-action-1", type: ActionType.LABEL }],
      ),
    ).toThrow();
  });

  it("rejects outbound actions when email sending is disabled", () => {
    mockEnv.emailSendEnabled = false;

    for (const type of [
      ActionType.REPLY,
      ActionType.FORWARD,
      ActionType.SEND_EMAIL,
    ]) {
      expect(() =>
        assertOrganizationRuleActionsSupported([{ type }]),
      ).toThrow();
    }
  });
});

describe("syncOrganizationRuleToMembers", () => {
  beforeEach(() => {
    prisma.organizationRule.findUnique.mockResolvedValue(orgRule() as never);
    prisma.member.findMany.mockResolvedValue([
      { emailAccountId: "ea-1" },
      { emailAccountId: "ea-2" },
    ] as never);
  });

  it("creates one member copy per member with org link and member opt-in", async () => {
    prisma.rule.findFirst.mockResolvedValue(null as never);
    prisma.rule.create.mockResolvedValue({} as never);

    await syncOrganizationRuleToMembers({
      organizationRuleId: "org-rule-1",
      logger,
    });

    expect(prisma.rule.create).toHaveBeenCalledTimes(2);

    const createData = prisma.rule.create.mock.calls[0]?.[0]?.data as Record<
      string,
      unknown
    >;
    expect(createData).toMatchObject({
      emailAccountId: "ea-1",
      organizationRuleId: "org-rule-1",
      organizationRuleMemberEnabled: true,
      enabled: true,
      name: "Invoices",
    });
  });

  it("copies only portable action fields, never provider-specific ids", async () => {
    prisma.rule.findFirst.mockResolvedValue(null as never);
    prisma.rule.create.mockResolvedValue({} as never);

    await syncOrganizationRuleToMembers({
      organizationRuleId: "org-rule-1",
      logger,
    });

    const createData = prisma.rule.create.mock.calls[0]?.[0]?.data as {
      actions: { createMany: { data: Record<string, unknown>[] } };
    };
    const action = createData.actions.createMany.data[0];

    expect(action).toMatchObject({ type: ActionType.LABEL, label: "Invoices" });
    expect(action).not.toHaveProperty("labelId");
    expect(action).not.toHaveProperty("folderId");
    expect(action).not.toHaveProperty("messagingChannelId");
    expect(action).not.toHaveProperty("id");
    expect(action).not.toHaveProperty("organizationRuleId");
  });

  it("overwrites an existing copy but preserves the member opt-in and recomputes enabled", async () => {
    prisma.member.findMany.mockResolvedValue([
      { emailAccountId: "ea-1" },
    ] as never);
    prisma.rule.findFirst.mockResolvedValue({
      id: "member-rule-1",
      organizationRuleMemberEnabled: false,
    } as never);
    prisma.rule.update.mockResolvedValue({} as never);

    await syncOrganizationRuleToMembers({
      organizationRuleId: "org-rule-1",
      logger,
    });

    expect(prisma.rule.create).not.toHaveBeenCalled();
    const updateArgs = prisma.rule.update.mock.calls[0]?.[0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    expect(updateArgs.where).toEqual({
      id: "member-rule-1",
      emailAccountId: "ea-1",
    });
    expect(updateArgs.data.organizationRuleMemberEnabled).toBe(false);
    expect(updateArgs.data.enabled).toBe(false);
  });

  it("disables the copy when the org rule is disabled", async () => {
    prisma.organizationRule.findUnique.mockResolvedValue(
      orgRule({ enabled: false }) as never,
    );
    prisma.member.findMany.mockResolvedValue([
      { emailAccountId: "ea-1" },
    ] as never);
    prisma.rule.findFirst.mockResolvedValue(null as never);
    prisma.rule.create.mockResolvedValue({} as never);

    await syncOrganizationRuleToMembers({
      organizationRuleId: "org-rule-1",
      logger,
    });

    const createData = prisma.rule.create.mock.calls[0]?.[0]?.data as Record<
      string,
      unknown
    >;
    expect(createData.enabled).toBe(false);
    expect(createData.organizationRuleMemberEnabled).toBe(true);
  });

  it("renames the copy when the name conflicts with a member's personal rule", async () => {
    prisma.member.findMany.mockResolvedValue([
      { emailAccountId: "ea-1" },
    ] as never);
    prisma.rule.findFirst.mockResolvedValue(null as never);

    const nameConflict = new Prisma.PrismaClientKnownRequestError("dup", {
      code: "P2002",
      clientVersion: "test",
      meta: { target: ["name", "emailAccountId"] },
    });
    prisma.rule.create
      .mockRejectedValueOnce(nameConflict)
      .mockResolvedValueOnce({} as never);
    prisma.rule.findMany.mockResolvedValue([{ name: "Invoices" }] as never);

    await syncOrganizationRuleToMembers({
      organizationRuleId: "org-rule-1",
      logger,
    });

    expect(prisma.rule.create).toHaveBeenCalledTimes(2);
    const retryData = prisma.rule.create.mock.calls[1]?.[0]?.data as Record<
      string,
      unknown
    >;
    expect(retryData.name).toBe("Invoices (2)");
    expect(retryData.organizationRuleId).toBe("org-rule-1");
  });
});

describe("syncOrganizationRulesForNewMember", () => {
  it("materializes every org rule for the new member", async () => {
    prisma.organizationRule.findMany.mockResolvedValue([
      orgRule({ id: "org-rule-1", name: "Invoices" }),
      orgRule({ id: "org-rule-2", name: "Newsletters" }),
    ] as never);
    prisma.rule.findFirst.mockResolvedValue(null as never);
    prisma.rule.create.mockResolvedValue({} as never);

    await syncOrganizationRulesForNewMember({
      organizationId: "org-1",
      emailAccountId: "ea-new",
      logger,
    });

    expect(prisma.rule.create).toHaveBeenCalledTimes(2);
    const ruleIds = prisma.rule.create.mock.calls.map(
      (call) => (call[0]?.data as Record<string, unknown>).organizationRuleId,
    );
    expect(ruleIds).toEqual(["org-rule-1", "org-rule-2"]);
  });
});

describe("setOrganizationRuleEnabled", () => {
  beforeEach(() => {
    prisma.organizationRule.updateMany.mockResolvedValue({ count: 1 } as never);
    prisma.rule.updateMany.mockResolvedValue({ count: 1 } as never);
  });

  it("disables all member copies when the org rule is disabled", async () => {
    await setOrganizationRuleEnabled({
      organizationRuleId: "org-rule-1",
      organizationId: "org-1",
      enabled: false,
    });

    expect(prisma.organizationRule.updateMany).toHaveBeenCalledWith({
      where: { id: "org-rule-1", organizationId: "org-1" },
      data: { enabled: false },
    });
    expect(prisma.rule.updateMany).toHaveBeenCalledWith({
      where: { organizationRuleId: "org-rule-1" },
      data: { enabled: false },
    });
  });

  it("re-derives member copies from their opt-in when the org rule is enabled", async () => {
    await setOrganizationRuleEnabled({
      organizationRuleId: "org-rule-1",
      organizationId: "org-1",
      enabled: true,
    });

    expect(prisma.rule.updateMany).toHaveBeenCalledWith({
      where: {
        organizationRuleId: "org-rule-1",
        NOT: { organizationRuleMemberEnabled: false },
      },
      data: { enabled: true },
    });
    expect(prisma.rule.updateMany).toHaveBeenCalledWith({
      where: {
        organizationRuleId: "org-rule-1",
        organizationRuleMemberEnabled: false,
      },
      data: { enabled: false },
    });
  });
});

describe("setMemberOrganizationRuleEnabled", () => {
  it("updates the member opt-in and recomputed enabled flag", async () => {
    prisma.rule.findUnique.mockResolvedValue({
      organizationRuleId: "org-rule-1",
      organizationRule: { enabled: true },
    } as never);
    prisma.rule.update.mockResolvedValue({} as never);

    await setMemberOrganizationRuleEnabled({
      ruleId: "member-rule-1",
      emailAccountId: "ea-1",
      enabled: false,
    });

    expect(prisma.rule.update).toHaveBeenCalledWith({
      where: {
        id_emailAccountId: { id: "member-rule-1", emailAccountId: "ea-1" },
      },
      data: { organizationRuleMemberEnabled: false, enabled: false },
    });
  });

  it("rejects toggling a rule that is not org-managed", async () => {
    prisma.rule.findUnique.mockResolvedValue({
      organizationRuleId: null,
      organizationRule: null,
    } as never);

    await expect(
      setMemberOrganizationRuleEnabled({
        ruleId: "personal-rule",
        emailAccountId: "ea-1",
        enabled: true,
      }),
    ).rejects.toThrow();
    expect(prisma.rule.update).not.toHaveBeenCalled();
  });
});

describe("deleteOrganizationRuleAndMemberCopies", () => {
  it("deletes the org rule scoped to the organization", async () => {
    prisma.organizationRule.findFirst.mockResolvedValue({
      sharedFromEmailAccountId: null,
    } as never);

    await deleteOrganizationRuleAndMemberCopies({
      organizationRuleId: "org-rule-1",
      organizationId: "org-1",
    });

    expect(prisma.organizationRule.deleteMany).toHaveBeenCalledWith({
      where: { id: "org-rule-1", organizationId: "org-1" },
    });
    expect(prisma.rule.updateMany).not.toHaveBeenCalled();
  });

  it("turns the sharer's rule back into a personal rule before deleting", async () => {
    prisma.organizationRule.findFirst.mockResolvedValue({
      sharedFromEmailAccountId: "ea-sharer",
    } as never);

    await deleteOrganizationRuleAndMemberCopies({
      organizationRuleId: "org-rule-1",
      organizationId: "org-1",
    });

    expect(prisma.rule.updateMany).toHaveBeenCalledWith({
      where: { organizationRuleId: "org-rule-1", emailAccountId: "ea-sharer" },
      data: { organizationRuleId: null, organizationRuleMemberEnabled: null },
    });
    expect(prisma.rule.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.organizationRule.deleteMany.mock.invocationCallOrder[0]!,
    );
    expect(prisma.$transaction).toHaveBeenCalledOnce();
  });

  it("does nothing for another organization's rule", async () => {
    prisma.organizationRule.findFirst.mockResolvedValue(null);

    await deleteOrganizationRuleAndMemberCopies({
      organizationRuleId: "org-rule-1",
      organizationId: "org-2",
    });

    expect(prisma.rule.updateMany).not.toHaveBeenCalled();
    expect(prisma.organizationRule.deleteMany).not.toHaveBeenCalled();
  });
});

describe("deleteMemberOrganizationRuleCopies", () => {
  it("detaches rules the leaving member shared before removing their copies", async () => {
    await deleteMemberOrganizationRuleCopies({
      emailAccountId: "ea-sharer",
      organizationId: "org-1",
    });

    expect(prisma.rule.updateMany).toHaveBeenCalledWith({
      where: {
        emailAccountId: "ea-sharer",
        organizationRule: {
          organizationId: "org-1",
          sharedFromEmailAccountId: "ea-sharer",
        },
      },
      data: { organizationRuleId: null, organizationRuleMemberEnabled: null },
    });
    expect(prisma.rule.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.rule.deleteMany.mock.invocationCallOrder[0]!,
    );
    expect(prisma.organizationRule.updateMany).toHaveBeenCalledWith({
      where: { organizationId: "org-1", sharedFromEmailAccountId: "ea-sharer" },
      data: { sharedFromEmailAccountId: null },
    });
    // The detach filters on the provenance, so it has to run before the clear.
    expect(prisma.rule.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.organizationRule.updateMany.mock.invocationCallOrder[0]!,
    );
    expect(prisma.$transaction).toHaveBeenCalledOnce();
  });
});

describe("shareRuleWithOrganization", () => {
  const getLabels = vi.fn();
  const getEmailProvider = vi.fn(async () =>
    createMockEmailProvider({ getLabels }),
  );

  function sourceRule(overrides: Record<string, unknown> = {}) {
    return {
      ...orgRule(),
      id: "rule-1",
      emailAccountId: "ea-sharer",
      organizationRuleId: null,
      organizationRule: null,
      systemType: null,
      attachmentSources: [],
      actions: [
        orgAction({ label: "Old name", labelId: "label-1", folderId: null }),
      ],
      ...overrides,
    };
  }

  function share() {
    return shareRuleWithOrganization({
      ruleId: "rule-1",
      organizationId: "org-1",
      emailAccountId: "ea-sharer",
      getEmailProvider,
      logger,
    });
  }

  beforeEach(() => {
    getEmailProvider.mockClear();
    getLabels
      .mockReset()
      .mockResolvedValue([{ id: "label-1", name: "New name", type: "user" }]);
    prisma.member.findUnique.mockResolvedValue({ role: "owner" } as never);
    prisma.rule.findUnique.mockResolvedValue(sourceRule() as never);
    prisma.rule.update.mockResolvedValue({
      organizationRuleId: "org-rule-1",
    } as never);
    prisma.organizationRule.findUnique.mockResolvedValue(orgRule() as never);
    prisma.member.findMany.mockResolvedValue([
      { emailAccountId: "ea-sharer" },
      { emailAccountId: "ea-2" },
      { emailAccountId: "ea-3" },
    ] as never);
    // Only the sharer already has a rule linked to the org rule: the source.
    prisma.rule.findFirst.mockImplementation((async (args: any) =>
      args.where.emailAccountId === "ea-sharer"
        ? { id: "rule-1", organizationRuleMemberEnabled: true }
        : null) as never);
    prisma.rule.create.mockResolvedValue({} as never);
  });

  it("takes folder names from the provider, including nested folders", async () => {
    prisma.rule.findUnique.mockResolvedValue(
      sourceRule({
        actions: [
          orgAction({
            type: ActionType.MOVE_FOLDER,
            label: null,
            labelId: null,
            folderName: "Old folder",
            folderId: "folder-1",
          }),
        ],
      }) as never,
    );
    getEmailProvider.mockResolvedValueOnce(
      createMockEmailProvider({
        getFolders: vi.fn().mockResolvedValue([
          {
            id: "parent",
            displayName: "Parent",
            childFolders: [
              { id: "folder-1", displayName: "New folder", childFolders: [] },
            ],
          },
        ]),
      }),
    );

    await share();

    const link = prisma.rule.update.mock.calls[0]![0] as any;
    expect(
      link.data.organizationRule.create.actions.createMany.data[0].folderName,
    ).toBe("New folder");
  });

  it("creates one org rule from the source and gives each other member one copy", async () => {
    await expect(share()).resolves.toEqual({ renamedCount: 0 });

    const link = prisma.rule.update.mock.calls[0]![0] as any;
    expect(link.where).toEqual({
      id_emailAccountId: { id: "rule-1", emailAccountId: "ea-sharer" },
      organizationRuleId: null,
    });
    expect(link.data.organizationRule.create).toMatchObject({
      organizationId: "org-1",
      sharedFromEmailAccountId: "ea-sharer",
      name: "Invoices",
    });
    expect(prisma.organizationRule.create).not.toHaveBeenCalled();
    expect(
      prisma.rule.create.mock.calls.map(
        (call) => (call[0].data as any).emailAccountId,
      ),
    ).toEqual(["ea-2", "ea-3"]);
  });

  it("takes label names from the provider, not the stored name", async () => {
    await share();

    const link = prisma.rule.update.mock.calls[0]![0] as any;
    const [action] = link.data.organizationRule.create.actions.createMany.data;
    expect(action.label).toBe("New name");
    expect(action).not.toHaveProperty("labelId");
  });

  it("shares a disabled rule as enabled", async () => {
    prisma.rule.findUnique.mockResolvedValue(
      sourceRule({ enabled: false }) as never,
    );

    await share();

    const link = prisma.rule.update.mock.calls[0]![0] as any;
    expect(link.data.organizationRule.create.enabled).toBe(true);
    expect(link.data.organizationRuleMemberEnabled).toBe(true);
  });

  it("reports members whose copy had to be renamed", async () => {
    prisma.rule.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("dup", {
        code: "P2002",
        clientVersion: "test",
        meta: { target: ["name", "emailAccountId"] },
      }),
    );
    prisma.rule.findMany.mockResolvedValue([{ name: "Invoices" }] as never);

    await expect(share()).resolves.toEqual({ renamedCount: 1 });
  });

  it("re-syncs instead of failing when the link step already happened", async () => {
    prisma.rule.findUnique.mockResolvedValue(
      sourceRule({
        organizationRuleId: "org-rule-1",
        organizationRule: { organizationId: "org-1" },
      }) as never,
    );

    await share();

    expect(prisma.rule.create).toHaveBeenCalledTimes(2);
    // The only update is the sync of the source itself, not a second link.
    expect(prisma.rule.update).toHaveBeenCalledOnce();
    expect(prisma.rule.update.mock.calls[0]![0].data).not.toHaveProperty(
      "organizationRule",
    );
  });

  it.each([
    {
      refused: "a rule managed by another organization",
      overrides: {
        organizationRuleId: "org-rule-9",
        organizationRule: { organizationId: "org-9" },
      },
    },
    { refused: "a system rule", overrides: { systemType: "NEWSLETTER" } },
    {
      refused: "a rule that relies only on learned patterns",
      overrides: { instructions: null, from: "  ", groupId: "group-1" },
    },
    {
      refused: "a messaging channel action",
      overrides: {
        actions: [orgAction({ type: ActionType.NOTIFY_MESSAGING_CHANNEL })],
      },
    },
    {
      refused: "static attachments",
      overrides: {
        actions: [orgAction({ staticAttachments: [{ sourceId: "file-1" }] })],
      },
    },
    {
      refused: "attachment sources",
      overrides: { attachmentSources: [{ id: "source-1" }] },
    },
  ])("refuses $refused", async ({ overrides }) => {
    prisma.rule.findUnique.mockResolvedValue(sourceRule(overrides) as never);

    await expect(share()).rejects.toThrow();
    expect(prisma.rule.update).not.toHaveBeenCalled();
    expect(prisma.rule.create).not.toHaveBeenCalled();
  });

  it("refuses a non-admin account even if the user is admin through another", async () => {
    prisma.member.findUnique.mockImplementation((async (args: any) => ({
      role:
        args.where.organizationId_emailAccountId.emailAccountId === "ea-sharer"
          ? "member"
          : "owner",
    })) as never);
    prisma.member.findFirst.mockResolvedValue({ role: "owner" } as never);

    await expect(share()).rejects.toThrow("owners or admins");
    expect(prisma.rule.update).not.toHaveBeenCalled();
  });
});

describe("assertRuleIsNotOrgManaged", () => {
  it("throws for an org-managed rule", async () => {
    prisma.rule.findUnique.mockResolvedValue({
      organizationRuleId: "org-rule-1",
    } as never);

    await expect(
      assertRuleIsNotOrgManaged({ ruleId: "r1", emailAccountId: "ea-1" }),
    ).rejects.toThrow();
  });

  it("passes for a personal rule", async () => {
    prisma.rule.findUnique.mockResolvedValue({
      organizationRuleId: null,
    } as never);

    await expect(
      assertRuleIsNotOrgManaged({ ruleId: "r1", emailAccountId: "ea-1" }),
    ).resolves.toBeUndefined();
  });
});
