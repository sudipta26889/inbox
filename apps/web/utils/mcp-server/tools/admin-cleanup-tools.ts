import { z } from "zod";
import {
  createCleanupJob,
  createCleanupJobInput,
  listCleanupJobs,
  type CreateCleanupJobCtx,
  type CreateCleanupJobInput,
} from "@/utils/clean/domain";
import { approvalSummary } from "@/utils/dharahil/card-summary";
import { requireApprovalIfGated } from "@/utils/dharahil/require-approval";
import { maskAddress } from "@/utils/dharahil/mask";
import { createScopedLogger } from "@/utils/logger";
import type { McpResult } from "@/utils/mcp-server/envelope";
import { mapDomainError } from "@/utils/mcp-server/error-mapper";
import { ValidationError } from "@/utils/mcp-server/errors";
import prisma from "@/utils/prisma";
import type { McpToolContext } from "./registry";

const logger = createScopedLogger("mcp-admin-cleanup");

const listInput = z.object({
  limit: z.number().int().positive().max(200).optional(),
});

export async function adminCleanupListJobs(
  ctx: McpToolContext,
  params: unknown,
): Promise<McpResult<Awaited<ReturnType<typeof listCleanupJobs>>>> {
  const start = Date.now();
  try {
    const parsed = listInput.safeParse(params ?? {});
    if (!parsed.success) {
      return mapDomainError(
        new ValidationError("Invalid input", { issues: parsed.error.issues }),
      );
    }
    const data = await listCleanupJobs(
      { userId: ctx.userId, emailAccountId: ctx.emailAccountId },
      parsed.data,
    );
    logger.info("admin_cleanup_list_jobs", {
      durationMs: Date.now() - start,
      outcome: "ok",
      count: data.total,
    });
    return { ok: true, data };
  } catch (e) {
    return mapDomainError(e);
  }
}

export async function adminCleanupCreateJob(
  ctx: McpToolContext,
  params: unknown,
): Promise<
  McpResult<{ jobId: string }> & { dryRun?: boolean; preview?: unknown }
> {
  const start = Date.now();
  try {
    const parsed = createCleanupJobInput.safeParse(params ?? {});
    if (!parsed.success) {
      return mapDomainError(
        new ValidationError("Invalid input", { issues: parsed.error.issues }),
      );
    }
    const account = await prisma.emailAccount.findUnique({
      where: { id: ctx.emailAccountId },
      select: { email: true, account: { select: { provider: true } } },
    });
    const provider = account?.account?.provider ?? "google";

    const domainCtx = {
      userId: ctx.userId,
      emailAccountId: ctx.emailAccountId,
      provider,
      logger,
    };
    if (parsed.data.confirm) {
      await requireApprovalIfGated(() =>
        buildCleanupApproval(domainCtx, parsed.data, account?.email),
      );
    }
    const result = await createCleanupJob(domainCtx, parsed.data);
    logger.info("admin_cleanup_create_job", {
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

async function buildCleanupApproval(
  ctx: CreateCleanupJobCtx,
  input: CreateCleanupJobInput,
  mailbox: string | undefined,
) {
  const dryRun = await createCleanupJob(ctx, { ...input, confirm: false });
  if (!dryRun.dryRun) throw new Error("Expected a cleanup preview");

  const settings = {
    action: input.action,
    daysOld: input.daysOld,
    skips: input.skips,
    // The job is not limited to the previewed count: it pages through every
    // match unless maxEmails is set.
    scope: input.maxEmails ?? "all matching threads",
    // The preview counts at most 100 threads.
    previewMatchedCount: dryRun.preview.matchedCount,
  };

  return {
    toolName: "admin_cleanup_create_job",
    toolArgs: { mailbox, ...settings, instructions: input.instructions },
    // Instructions are free text, so they stay off the card.
    cardArgs: {
      ...(mailbox && { mailbox: maskAddress(mailbox) }),
      ...settings,
    },
    context: {
      agentId: "inbox-cleanup-provider",
      runId: ctx.userId,
      gateRunId: `admin_cleanup_create_job_${ctx.emailAccountId}`,
      stepId: "create_cleanup_job",
      contextSummary: approvalSummary({ what: "an inbox cleanup job" }),
      riskLevel: "HIGH" as const,
      tags: ["cleanup"],
      idempotencyKey: `cleanup_${ctx.emailAccountId}_${Date.now()}`,
    },
  };
}
