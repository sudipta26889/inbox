import { createHash } from "node:crypto";
import { ActionType } from "@/generated/prisma/enums";
import type {
  ActionExecutionEmailAccount,
  ActionItem,
  EmailForAction,
  ExecutedRuleForAction,
} from "@/utils/ai/types";
import { approvalSummary } from "@/utils/dharahil/card-summary";
import { cutCardText, maskAddress } from "@/utils/dharahil/mask";
import { paramsHash } from "@/utils/dharahil/params-hash";
import { requireApprovalIfGated } from "@/utils/dharahil/require-approval";
import { findIntegration } from "@/utils/mcp/integrations";
import prisma from "@/utils/prisma";

/** Holds a rule action until a human approves it. Throws otherwise. */
export async function requireRuleActionApproval({
  action,
  email,
  emailAccount,
  executedRule,
}: {
  action: ActionItem;
  email: EmailForAction;
  emailAccount: ActionExecutionEmailAccount;
  executedRule: ExecutedRuleForAction;
}) {
  await requireApprovalIfGated(async () => {
    const rule = executedRule.ruleId
      ? await prisma.rule.findUnique({
          where: { id: executedRule.ruleId },
          select: { name: true },
        })
      : null;
    const targetHost = parseHost(
      await getTargetUrl(action, emailAccount.userId),
    );
    const ruleName = rule?.name ?? "";
    const { from, subject } = email.headers;
    const type = action.type.toLowerCase();
    // The name only: a folder id tells the reviewer nothing.
    const folder =
      action.type === ActionType.MOVE_FOLDER && action.folderName
        ? cutCardText(action.folderName)
        : undefined;
    const toolName = `rule_action_${type}`;
    const toolArgs = {
      rule: ruleName,
      action: action.type,
      sender: from,
      subject,
      ...(folder && { folder }),
      ...(targetHost && { targetHost }),
      // Changed content must never reuse an old approval. The raw fields stay
      // out of the args; only their hash goes in.
      actionHash: actionHash(action),
    };

    return {
      toolName,
      toolArgs,
      cardArgs: {
        rule: cutCardText(ruleName),
        action: action.type,
        sender: maskAddress(from),
        subject: cutCardText(subject),
        ...(folder && { folder }),
        ...(targetHost && { targetHost }),
      },
      context: {
        agentId: "inbox-rules-provider",
        runId: emailAccount.id,
        gateRunId: `rule_${action.id}_${email.id}`,
        stepId: toolName,
        contextSummary: approvalSummary({
          what: `a ${type.replaceAll("_", " ")} rule action`,
        }),
        riskLevel: "HIGH" as const,
        tags: ["rule-action"],
        // No timestamp: a rerun must ask on the same card, not a second one.
        // The hash stops an old approval from covering changed content.
        idempotencyKey: `rule_${action.id}_${email.id}_${shortHash(JSON.stringify(toolArgs))}`,
      },
    };
  });
}

async function getTargetUrl(action: ActionItem, userId: string) {
  switch (action.type) {
    case ActionType.CALL_WEBHOOK:
      return action.url;
    case ActionType.INTEGRATION:
      return findIntegration(action.integrationName ?? "")?.serverUrl;
    case ActionType.HOME_ASSISTANT: {
      // MQTT goes to the broker, not to the Home Assistant URL.
      if (action.haIntegrationType === "mqtt") return;
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { homeAssistantUrl: true },
      });
      return user?.homeAssistantUrl;
    }
  }
}

function actionHash(action: ActionItem) {
  return paramsHash({
    url: action.url,
    subject: action.subject,
    content: action.content,
    integrationName: action.integrationName,
    integrationToolName: action.integrationToolName,
    integrationArgs: action.integrationArgs,
    haIntegrationType: action.haIntegrationType,
    haWebhookId: action.haWebhookId,
    haMqttTopic: action.haMqttTopic,
    haServiceDomain: action.haServiceDomain,
    haServiceName: action.haServiceName,
    haServiceData: action.haServiceData,
    haEntityId: action.haEntityId,
    folderName: action.folderName,
    folderId: action.folderId,
  });
}

function shortHash(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

// Host only: paths, query strings and URL credentials can carry tokens.
function parseHost(value: string | null | undefined) {
  if (!value || !URL.canParse(value)) return;
  return new URL(value).host;
}
