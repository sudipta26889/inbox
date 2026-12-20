import { approvalSummary } from "@/utils/dharahil/card-summary";
import { requireApprovalIfGated } from "@/utils/dharahil/require-approval";
import { maskAddress } from "@/utils/dharahil/mask";
import { paramsHash } from "@/utils/dharahil/params-hash";
import { createScopedLogger } from "@/utils/logger";
import type { McpResult } from "@/utils/mcp-server/envelope";
import { mapDomainError } from "@/utils/mcp-server/error-mapper";
import { ValidationError } from "@/utils/mcp-server/errors";
import { getHttpUnsubscribeLink } from "@/utils/parse/unsubscribe";
import {
  listUnsubscribeCandidates,
  listUnsubscribeCandidatesInput,
  requestUnsubscribe,
  requestUnsubscribeInput,
  type RequestUnsubscribeCtx,
  type RequestUnsubscribeInput,
} from "@/utils/unsubscriber/domain";
import type { McpToolContext } from "./registry";

const logger = createScopedLogger("mcp-admin-unsubscribe");

export async function adminUnsubscribeList(
  ctx: McpToolContext,
  params: unknown,
): Promise<McpResult<Awaited<ReturnType<typeof listUnsubscribeCandidates>>>> {
  const start = Date.now();
  try {
    const parsed = listUnsubscribeCandidatesInput.safeParse(params ?? {});
    if (!parsed.success) {
      return mapDomainError(
        new ValidationError("Invalid input", { issues: parsed.error.issues }),
      );
    }
    const data = await listUnsubscribeCandidates(
      { userId: ctx.userId, emailAccountId: ctx.emailAccountId },
      parsed.data,
    );
    logger.info("admin_unsubscribe_list", {
      durationMs: Date.now() - start,
      outcome: "ok",
      count: data.total,
    });
    return { ok: true, data };
  } catch (e) {
    return mapDomainError(e);
  }
}

export async function adminUnsubscribeRequest(
  ctx: McpToolContext,
  params: unknown,
): Promise<McpResult<unknown> & { dryRun?: boolean; preview?: unknown }> {
  const start = Date.now();
  try {
    const parsed = requestUnsubscribeInput.safeParse(params ?? {});
    if (!parsed.success) {
      return mapDomainError(
        new ValidationError("Invalid input", { issues: parsed.error.issues }),
      );
    }
    const domainCtx = {
      userId: ctx.userId,
      emailAccountId: ctx.emailAccountId,
      logger,
    };
    if (parsed.data.confirm) {
      await requireApprovalIfGated(() =>
        buildUnsubscribeApproval(domainCtx, parsed.data),
      );
    }
    const result = await requestUnsubscribe(domainCtx, parsed.data);
    logger.info("admin_unsubscribe_request", {
      dryRun: result.dryRun,
      durationMs: Date.now() - start,
      outcome: "ok",
    });
    if (result.dryRun) {
      return { ok: true, dryRun: true, preview: result.preview };
    }
    return { ok: true, dryRun: false, data: result.data };
  } catch (e) {
    return mapDomainError(e);
  }
}

// The card names the target host only: unsubscribe URLs carry tokens.
async function buildUnsubscribeApproval(
  ctx: RequestUnsubscribeCtx,
  input: RequestUnsubscribeInput,
) {
  const dryRun = await requestUnsubscribe(ctx, { ...input, confirm: false });
  if (!dryRun.dryRun) throw new Error("Expected an unsubscribe preview");
  const { targetEmail, targetUrl, method } = dryRun.preview;
  // The domain call refuses this before acting.
  if (method === "none") return null;

  const fromHeader =
    method === "http" &&
    getHttpUnsubscribeLink({
      listUnsubscribeHeader: input.listUnsubscribeHeader,
    }) === targetUrl;

  const toolArgs = {
    senderEmail: targetEmail,
    method: method === "http" ? (fromHeader ? "header" : "link") : method,
    targetHost: getTargetHost(method, targetUrl),
    // The card names the host only; the full URL is what gets called
    paramsHash: paramsHash({ ...input, targetUrl }),
  };

  return {
    toolName: "admin_unsubscribe_request",
    toolArgs,
    cardArgs: {
      senderEmail: maskAddress(targetEmail),
      method: toolArgs.method,
      targetHost: toolArgs.targetHost,
    },
    context: {
      agentId: "inbox-unsubscribe-provider",
      runId: ctx.userId,
      gateRunId: `admin_unsubscribe_request_${ctx.emailAccountId}`,
      stepId: "unsubscribe",
      contextSummary: approvalSummary({ what: "an unsubscribe request" }),
      riskLevel: "HIGH" as const,
      tags: ["unsubscribe"],
      idempotencyKey: `unsubscribe_${ctx.emailAccountId}_${Date.now()}`,
    },
  };
}

function getTargetHost(method: "http" | "mailto", targetUrl: string | null) {
  if (!targetUrl) return null;
  if (method === "mailto") return targetUrl.split("?")[0]?.split("@")[1];
  return URL.canParse(targetUrl) ? new URL(targetUrl).host : null;
}
