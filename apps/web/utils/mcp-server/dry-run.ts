import { approvalSummary } from "@/utils/dharahil/card-summary";
import type { DharaHILRequest } from "@/utils/dharahil/client";
import { requireApprovalIfGated } from "@/utils/dharahil/require-approval";
import type { McpResult } from "./envelope";
import type { McpToolContext } from "./tools/registry";

/**
 * Run a destructive operation behind a dry-run gate.
 *
 * - When `confirm !== true`, runs `preview()` to compute a preview object
 *   (read-only side effects only) and returns `{ ok: true, dryRun: true,
 *   preview }`. The caller's preview function MUST NOT mutate.
 * - When `confirm === true`, runs `commit()` and wraps the result in
 *   `{ ok: true, dryRun: false, data }`. If the approval gate is on, a human
 *   first approves `approval(await preview())`; any other outcome throws and
 *   nothing is committed. With the gate off, `preview()` is skipped.
 *
 * The caller is responsible for catching domain errors thrown inside
 * `preview()` / `commit()` and translating them via `mapDomainError`.
 */
export async function withDryRunGate<
  T,
  P extends Record<string, unknown>,
>(params: {
  confirm: boolean | undefined;
  preview: () => Promise<P>;
  approval: (preview: P) => DharaHILRequest;
  commit: () => Promise<T>;
}): Promise<McpResult<T>> {
  if (params.confirm === true) {
    await requireApprovalIfGated(async () =>
      params.approval(await params.preview()),
    );
    const data = await params.commit();
    return { ok: true, dryRun: false, data };
  }

  const preview = await params.preview();
  return { ok: true, dryRun: true, preview };
}

/** The approval request for an admin delete tool. */
export function deleteApprovalRequest({
  ctx,
  toolName,
  what,
  toolArgs,
  cardArgs,
}: {
  ctx: McpToolContext;
  toolName: string;
  /** e.g. "a rule deletion". */
  what: string;
  toolArgs: Record<string, unknown>;
  /** Shown on cloud cards: names and counts only. */
  cardArgs: Record<string, unknown>;
}): DharaHILRequest {
  return {
    toolName,
    toolArgs,
    cardArgs,
    context: {
      agentId: "inbox-admin-provider",
      runId: ctx.userId,
      gateRunId: `${toolName}_${ctx.emailAccountId}`,
      stepId: toolName,
      contextSummary: approvalSummary({ what }),
      riskLevel: "HIGH",
      tags: ["delete"],
      idempotencyKey: `${toolName}_${ctx.emailAccountId}_${Date.now()}`,
    },
  };
}
