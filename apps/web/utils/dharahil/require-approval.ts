import {
  dharahilClient,
  type DharaHILDecision,
  type DharaHILRequest,
} from "@/utils/dharahil/client";
import { isApprovalGateRequired } from "@/utils/dharahil/required";

export class ApprovalNotGrantedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApprovalNotGrantedError";
  }
}

/**
 * DharaHIL gate for admin tools and rule actions. Returns only if the gate is
 * off or a human approved the request unedited; every other outcome throws an
 * ApprovalNotGrantedError, whose message reaches the MCP caller or the rule
 * history.
 *
 * `buildRequest` runs only when the gate is on. It returns null when there is
 * nothing to approve because the action cannot run.
 */
export async function requireApprovalIfGated(
  buildRequest: () => Promise<DharaHILRequest | null>,
): Promise<void> {
  let required: boolean;
  try {
    required = isApprovalGateRequired();
  } catch (error) {
    throw new ApprovalNotGrantedError(
      error instanceof Error ? error.message : "Approval gate unavailable",
    );
  }
  if (!required) return;

  const request = await buildRequest();
  if (!request) return;

  let decision: DharaHILDecision;
  try {
    decision = await dharahilClient.runApprovalLoop(request);
  } catch {
    throw new ApprovalNotGrantedError("Not done: the approval request failed.");
  }

  if (decision.action === "EXPIRED") {
    throw new ApprovalNotGrantedError(
      "Not done: the human approval window expired. Please try again.",
    );
  }
  if (dharahilClient.wasDenied(decision)) {
    throw new ApprovalNotGrantedError(
      `Not done: denied by human reviewer: ${decision.action}${decision.reason ? ` - ${decision.reason}` : ""}`,
    );
  }
  if (dharahilClient.shouldRevise(decision)) {
    throw new ApprovalNotGrantedError(
      `Not done: revision requested: ${decision.revise_input || "No specific instructions provided"}`,
    );
  }
  // The action runs with the proposed args, so an edited approval is refused.
  if (decision.edited) {
    throw new ApprovalNotGrantedError(
      "Not done: edits on the card aren't supported; change the request and retry.",
    );
  }
  if (!dharahilClient.shouldProceedUnedited(decision)) {
    throw new ApprovalNotGrantedError(
      `Not done: not approved: ${decision.action}`,
    );
  }
}
