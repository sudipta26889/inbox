import "server-only";
import { createScopedLogger } from "@/utils/logger";
import { SafeError } from "@/utils/error";
import { canonicalJson } from "@/utils/dharahil/params-hash";

const logger = createScopedLogger("dharahil-client");

const CAPABILITY_CACHE_MS = 5 * 60_000;
const CAPABILITY_TIMEOUT_MS = 5000;
const GATE_WAIT_SECONDS = 50;
/** Used when the first answer names no expiry: the longest card. */
const GATE_DEFAULT_DEADLINE_MS = 75 * 60_000;
const GATE_RETRY_DELAY_MS = 3000;
const GATE_MAX_RETRIES = 5;
const GATE_TRANSIENT_STATUSES = [429, 502, 503, 504];

// DharaHIL decision types
export type DharaHILAction =
  | "ALLOW"
  | "APPROVED"
  | "DENY"
  | "REJECTED"
  | "REVISE_REQUESTED"
  | "EXPIRED"
  | "AUTO_ALLOWED"
  | "PENDING"
  | "ERROR";

export interface DharaHILContext {
  agentId: string;
  /** Shown on cloud cards: build it with `approvalSummary`, never from mail. */
  contextSummary: string;
  /** Gate transport only: its `run_id`, which is part of the gate key. */
  gateRunId?: string;
  idempotencyKey?: string;
  metadata?: Record<string, string>;
  riskLevel: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  runId: string;
  stepId?: string;
  tags?: string[];
}

export interface DharaHILRequest {
  /**
   * Partly masked view for the cloud card. Without it every value is hidden.
   */
  cardArgs?: Record<string, unknown>;
  context: DharaHILContext;
  /** How the dashboard lays out the args. It shows only the listed ones. */
  displayHints?: {
    sections: {
      label: string;
      fields: { key: string; label: string; type: string }[];
    }[];
  };
  /** Gate transport only: when the wait for the open card ends (epoch ms). */
  onDeadline?: (deadline: number) => Promise<void>;
  toolArgs: Record<string, unknown>;
  toolName: string;
}

export interface DharaHILResponse {
  action?: DharaHILAction;
  expires_at: string; // ISO 8601 timestamp
  request_id: string;
  status: string;
}

export interface DharaHILDecision {
  action: DharaHILAction;
  /** The args the human approved; differ from the proposal after an edit. */
  approvedArgs?: Record<string, unknown>;
  /** The human edited the args on the card before approving. */
  edited?: boolean;
  reason?: string;
  revise_input?: string;
}

/** A `POST /v1/gate` answer. Never log it: it can hold args and a receipt. */
interface GateAnswer {
  decision: string;
  expires_at?: string;
  reason?: string;
  request_id?: string;
  revise_input?: string;
  status: string;
  tool_args?: unknown;
  version?: number;
}

export class DharaHILClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly tenantId: string;
  private readonly appId: string;
  private readonly environment: string;
  private gateCapability?: { supported: boolean; checkedAt: number };

  constructor(config?: {
    baseUrl?: string;
    apiKey?: string;
    tenantId?: string;
    appId?: string;
    environment?: string;
  }) {
    // Use config or fall back to env vars
    this.baseUrl =
      config?.baseUrl ||
      process.env.DHARAHIL_BASE_URL ||
      "https://dharahil-gateway.sudiptadhara.in";
    this.apiKey = config?.apiKey || process.env.DHARAHIL_API_KEY || "";
    this.tenantId =
      config?.tenantId ||
      process.env.DHARAHIL_TENANT_ID ||
      "0ff30ba6-44c0-4c1b-89e6-5936cca0cc29";
    this.appId =
      config?.appId ||
      process.env.DHARAHIL_APP_ID ||
      "69938d75-c4e7-4715-b575-0fb29da4b9ce";
    this.environment =
      config?.environment || process.env.DHARAHIL_ENVIRONMENT || "production";
  }

  /**
   * Submit an approval request to DharaHIL gateway
   */
  async beforeExecute(request: DharaHILRequest): Promise<DharaHILResponse> {
    logger.info("DharaHIL: Submitting approval request", {
      toolName: request.toolName,
      agentId: request.context.agentId,
      riskLevel: request.context.riskLevel,
    });

    logger.info("DharaHIL: Submitting request", {
      toolName: request.toolName,
      agentId: request.context.agentId,
    });

    try {
      // Create fresh payload object to ensure no mutations from logger
      const requestBody = {
        tenant_id: this.tenantId,
        app_id: this.appId,
        environment: this.environment,
        tool_name: request.toolName,
        tool_args: request.toolArgs,
        // The full args (tool_args) stay in DharaHIL's own database and come
        // back as approved_args.
        tool_args_redacted: redactedArgs(request),
        agent_id: request.context.agentId,
        run_id: request.context.runId,
        step_id: request.context.stepId || "step",
        context_summary: request.context.contextSummary,
        risk_level: request.context.riskLevel,
        // "redacted" stays on masked cards too: the dashboard shows the full
        // args only for requests tagged with it.
        tags: withTags(
          request.context.tags,
          request.cardArgs ? ["redacted", "masked"] : ["redacted"],
        ),
        idempotency_key:
          request.context.idempotencyKey || `${request.toolName}_${Date.now()}`,
        metadata: request.context.metadata || {},
        display_hints: request.displayHints,
        webhook: {
          url: "",
          headers: {},
          decision_url: `${this.baseUrl}/v1/requests/${request.context.idempotencyKey || `${request.toolName}_${Date.now()}`}`,
        },
      };

      const bodyString = JSON.stringify(requestBody);

      const response = await fetch(`${this.baseUrl}/v1/requests`, {
        method: "POST",
        headers: {
          "X-DHARA-API-KEY": this.apiKey,
          "Content-Type": "application/json",
        },
        body: bodyString,
      });

      if (!response.ok) {
        const errorText = await response.text();
        logger.error("DharaHIL: Request submission failed", {
          status: response.status,
          error: errorText,
        });
        throw new SafeError(
          `DharaHIL request failed: ${response.status} ${errorText}`,
        );
      }

      const data = (await response.json()) as DharaHILResponse;

      logger.info("DharaHIL: Response received", {
        status: response.status,
        statusText: response.statusText,
        hasRequestId: !!data.request_id,
        hasExpiresAt: !!data.expires_at,
        action: data.action,
        fullResponse: JSON.stringify(data),
      });

      // A response without request_id/expires_at is not malformed — it is the
      // gateway answering immediately instead of opening a reviewable request,
      // which is what its auto-allow and auto-deny policies do. Only DENY was
      // handled here, so an immediate ALLOW fell through to "invalid response",
      // threw, and runApprovalLoop's fail-safe turned the gateway's ALLOW into
      // a denial. Every auto-allowed send was blocked.
      if (!(data.request_id && data.expires_at)) {
        const immediate = data.action;

        if (immediate) {
          logger.info("DharaHIL: gateway decided immediately", {
            action: immediate,
          });

          return { ...data, action: toImmediateAction(immediate) };
        }

        logger.error("DharaHIL: Invalid response from gateway", {
          dharahilRequestId: data.request_id,
          expiresAt: data.expires_at,
          fullResponse: data,
        });
        throw new SafeError(
          "DharaHIL gateway returned invalid response - no request_id, expires_at, or immediate action",
        );
      }

      logger.info("DharaHIL: Request submitted successfully", {
        dharahilRequestId: data.request_id,
        expiresAt: data.expires_at,
      });

      return data;
    } catch (error) {
      logger.error("DharaHIL: Failed to submit request", { error });
      // Fail-safe: Return DENY on any error
      throw new SafeError(
        "DharaHIL gateway unreachable - action denied for safety",
      );
    }
  }

  /**
   * Poll for a decision with dynamic TTL from gateway response
   */
  /**
   * Fetch the current decision for a request, or null while still pending.
   *
   * Public because background pollers need one shot without the wait loop;
   * they previously reached through `client["baseUrl"]` and duplicated the
   * status mapping below, which is how "REJECTED" came to mean two different
   * actions depending on which copy ran.
   */
  async fetchDecision(requestId: string): Promise<DharaHILDecision | null> {
    const response = await fetch(`${this.baseUrl}/v1/requests/${requestId}`, {
      headers: {
        "X-DHARA-API-KEY": this.apiKey,
      },
    });

    if (!response.ok) {
      logger.error("DharaHIL: Failed to poll decision", {
        dharahilRequestId: requestId,
        status: response.status,
      });
      return null;
    }

    // Gateway returns: status (PENDING/APPROVED/REJECTED/...) and
    // last_decision (approve/reject/revise).
    const data = (await response.json()) as {
      status?: string;
      last_decision?: string;
      last_decision_note?: string;
      last_decision_revise_input?: string;
      approved_args?: Record<string, unknown> | null;
    };

    if (data.status === "PENDING") return null;

    logger.info("DharaHIL: Decision received", {
      dharahilRequestId: requestId,
      status: data.status,
      last_decision: data.last_decision,
    });

    return {
      action: toDharaHILAction(data),
      approvedArgs: data.approved_args ?? undefined,
      edited: data.last_decision === "edit",
      revise_input: data.last_decision_revise_input,
      reason: data.last_decision_note,
    };
  }

  async pollForDecision(
    requestId: string,
    expiresAt: string,
    pollIntervalMs = 3000,
  ): Promise<DharaHILDecision> {
    const expiresAtTime = new Date(expiresAt).getTime();
    const now = Date.now();
    const dynamicTimeoutMs = expiresAtTime - now;

    logger.info("DharaHIL: Starting polling", {
      dharahilRequestId: requestId,
      expiresAt,
      timeoutMs: dynamicTimeoutMs,
      pollIntervalMs,
    });

    if (dynamicTimeoutMs <= 0) {
      logger.warn("DharaHIL: Request already expired", {
        dharahilRequestId: requestId,
        expiresAt,
      });
      return { action: "EXPIRED" };
    }

    const startTime = Date.now();

    while (Date.now() - startTime < dynamicTimeoutMs) {
      try {
        const decision = await this.fetchDecision(requestId);

        if (decision) return decision;

        // Still pending, wait before next poll
        logger.trace("DharaHIL: Still pending, continuing to poll", {
          dharahilRequestId: requestId,
        });
        await this.sleep(pollIntervalMs);
      } catch (error) {
        logger.error("DharaHIL: Polling error", {
          dharahilRequestId: requestId,
          error,
        });
        // Continue polling on transient errors
        await this.sleep(pollIntervalMs);
      }
    }

    // Timeout reached
    logger.warn("DharaHIL: Polling timeout reached", {
      dharahilRequestId: requestId,
      timeoutMs: dynamicTimeoutMs,
    });
    return { action: "EXPIRED" };
  }

  /**
   * Combined submit + poll workflow
   */
  async runApprovalLoop(request: DharaHILRequest): Promise<DharaHILDecision> {
    try {
      if (await this.isGateTransportOn()) return await this.runGate(request);

      // Submit request and get dynamic TTL
      const response = await this.beforeExecute(request);

      // The gateway may answer on submission (auto-allow / auto-deny policies).
      // There is nothing to poll for in that case.
      if (!(response.request_id && response.expires_at) && response.action) {
        return {
          action: response.action,
          reason: (response as { reason?: string }).reason,
        };
      }

      // Poll for decision using the TTL from gateway
      const decision = await this.pollForDecision(
        response.request_id,
        response.expires_at,
      );

      return decision;
    } catch (error) {
      logger.error("DharaHIL: Approval loop failed", { error });
      // Fail-safe: DENY on any error
      return { action: "ERROR", reason: String(error) };
    }
  }

  /**
   * `POST /v1/gate` only when switched on and the gateway says it shows our
   * masked card args. An older gateway ignores them without an error.
   */
  private async isGateTransportOn(): Promise<boolean> {
    if (process.env.DHARAHIL_GATE_TRANSPORT !== "on") return false;

    const cached = this.gateCapability;
    if (cached && Date.now() - cached.checkedAt < CAPABILITY_CACHE_MS)
      return cached.supported;

    let supported = false;
    try {
      const response = await fetch(`${this.baseUrl}/healthz`, {
        signal: AbortSignal.timeout(CAPABILITY_TIMEOUT_MS),
      });
      if (response.ok) {
        const health = (await response.json()) as { gate_card_args?: unknown };
        supported = health?.gate_card_args === true;
      }
    } catch (error) {
      logger.warn("DharaHIL: capability check failed", {
        errorName: errorName(error),
      });
    }
    this.gateCapability = { supported, checkedAt: Date.now() };
    return supported;
  }

  /** Asks and waits on one endpoint; `pending` means send the same call again. */
  private async runGate(request: DharaHILRequest): Promise<DharaHILDecision> {
    const { context, cardArgs } = request;
    const body = {
      run_id: context.gateRunId ?? context.runId,
      tool_name: request.toolName,
      tool_args: request.toolArgs,
      tool_args_redacted: redactedArgs(request),
      context_summary: context.contextSummary,
      agent_id: context.agentId,
      risk_level: context.riskLevel,
      tags: withTags(
        context.tags,
        cardArgs ? ["redacted", "masked"] : ["redacted"],
      ),
      metadata: context.metadata || {},
      display_hints: request.displayHints,
    };
    // Compare with what went over the wire, not with our in-memory object.
    const sentArgs = canonicalJson(
      JSON.parse(JSON.stringify(request.toolArgs)),
    );

    logger.info("DharaHIL: Asking the gate", {
      toolName: request.toolName,
      agentId: context.agentId,
      riskLevel: context.riskLevel,
    });

    const startedAt = Date.now();
    let deadline = startedAt + GATE_DEFAULT_DEADLINE_MS;
    let answered = false;
    let requestId: string | undefined;
    let retries = 0;

    while (Date.now() < deadline) {
      const wait = Math.min(
        GATE_WAIT_SECONDS,
        Math.ceil((deadline - Date.now()) / 1000),
      );
      const answer = await this.callGate(
        JSON.stringify({ ...body, wait }),
        wait,
        startedAt,
      );

      if (!answer) {
        if (++retries > GATE_MAX_RETRIES)
          throw new SafeError("DharaHIL gate unreachable");
        await this.sleep(GATE_RETRY_DELAY_MS);
        continue;
      }
      retries = 0;

      const decision = toGateDecision(answer, sentArgs);
      if (decision) return decision;

      // A new id means a new card, for example after the first one expired.
      if (requestId && answer.request_id !== requestId) {
        logger.error("DharaHIL: gate request changed while waiting", {
          dharahilRequestId: requestId,
        });
        return { action: "ERROR", reason: "The approval request changed" };
      }
      requestId = answer.request_id;

      if (!answered) {
        answered = true;
        const expiresAt = Date.parse(answer.expires_at ?? "");
        if (!Number.isNaN(expiresAt)) deadline = expiresAt;
        await request.onDeadline?.(deadline);
      }
    }

    return { action: "EXPIRED" };
  }

  /**
   * One gate call. Null means try again. Errors carry no part of the answer,
   * and a parse error is not passed on because it quotes the body.
   */
  private async callGate(
    body: string,
    wait: number,
    startedAt: number,
  ): Promise<GateAnswer | null> {
    let status: number;
    let text: string;
    try {
      const response = await fetch(`${this.baseUrl}/v1/gate`, {
        method: "POST",
        headers: {
          "X-DHARA-API-KEY": this.apiKey,
          "Content-Type": "application/json",
        },
        body,
        // Aborting is safe: the gateway claims nothing without a caller.
        signal: AbortSignal.timeout((wait + 5) * 1000),
      });
      status = response.status;
      text = status === 200 ? await response.text() : "";
    } catch (error) {
      logger.warn("DharaHIL: gate call failed", {
        errorName: errorName(error),
        elapsedMs: Date.now() - startedAt,
      });
      return null;
    }

    if (status !== 200) {
      logger.warn("DharaHIL: gate call refused", {
        status,
        elapsedMs: Date.now() - startedAt,
      });
      if (GATE_TRANSIENT_STATUSES.includes(status)) return null;
      throw new SafeError(`DharaHIL gate failed: HTTP ${status}`);
    }

    let answer: GateAnswer;
    try {
      answer = JSON.parse(text);
    } catch {
      throw new SafeError("DharaHIL gate returned invalid JSON");
    }

    logger.info("DharaHIL: gate answered", {
      decision: answer?.decision,
      status: answer?.status,
      dharahilRequestId: answer?.request_id,
      version: answer?.version,
      httpStatus: status,
      elapsedMs: Date.now() - startedAt,
    });
    if (!answer) throw new SafeError("DharaHIL gate returned no answer");
    return answer;
  }

  /**
   * Check if action should proceed based on decision
   */
  /**
   * For gates that cannot apply edited args (calendar writes, A2A tasks): an
   * edited approval is refused, never executed with the original args.
   */
  shouldProceedUnedited(decision: DharaHILDecision): boolean {
    return this.shouldProceed(decision) && !decision.edited;
  }

  shouldProceed(decision: DharaHILDecision): boolean {
    return (
      decision.action === "ALLOW" ||
      decision.action === "APPROVED" ||
      decision.action === "AUTO_ALLOWED"
    );
  }

  /**
   * Check if action should be revised
   */
  shouldRevise(decision: DharaHILDecision): boolean {
    return decision.action === "REVISE_REQUESTED";
  }

  /**
   * Check if action was denied
   */
  wasDenied(decision: DharaHILDecision): boolean {
    return (
      decision.action === "DENY" ||
      decision.action === "REJECTED" ||
      decision.action === "EXPIRED" ||
      decision.action === "ERROR"
    );
  }

  /**
   * Helper to sleep for polling
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

// Singleton instance for global use
export const dharahilClient = new DharaHILClient();

/**
 * Null while pending. Fails closed: any pair of decision and status that is
 * not listed here is ERROR.
 */
function toGateDecision(
  answer: GateAnswer,
  sentArgs: string,
): DharaHILDecision | null {
  const { decision, status, reason } = answer;

  if (decision === "pending" && status === "PENDING") return null;

  if (decision === "allow") {
    const args = answer.tool_args;
    if (!args || typeof args !== "object" || Array.isArray(args))
      return { action: "ERROR", reason };
    const approved = {
      approvedArgs: args as Record<string, unknown>,
      edited: canonicalJson(args) !== sentArgs,
      reason,
    };
    if (status === "APPROVED" || status === "GRANTED")
      return { action: "APPROVED", ...approved };
    if (status === "ALLOW") return { action: "AUTO_ALLOWED", ...approved };
  }

  if (decision === "deny") {
    switch (status) {
      case "REJECTED":
      case "DENY":
        return { action: "REJECTED", reason };
      case "EXPIRED":
        return { action: "EXPIRED", reason };
      case "REVISE_REQUESTED":
        return {
          action: "REVISE_REQUESTED",
          reason,
          revise_input: answer.revise_input,
        };
    }
  }

  return { action: "ERROR", reason };
}

function errorName(error: unknown) {
  return error instanceof Error ? error.name : typeof error;
}

const REDACTED = "***REDACTED***";

// Same shape as the args with every value hidden. Numbers and booleans go too:
// a size or flag can still say something about the mail. Only null stays.
function redactArgs(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(redactArgs);
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, redactArgs(inner)]),
    );
  }
  return REDACTED;
}

/** The `tool_args_redacted` of both transports. */
function redactedArgs({ toolArgs, cardArgs }: DharaHILRequest) {
  // Without a card view every leaf is replaced
  return cardArgs ? hideUnlisted(toolArgs, cardArgs) : redactArgs(toolArgs);
}

// The gateway shows its own copy, with only credentials masked, of every
// top-level arg the card view does not list. So list them all.
function hideUnlisted(
  toolArgs: Record<string, unknown>,
  cardArgs: Record<string, unknown>,
) {
  const hidden = Object.fromEntries(
    Object.keys(toolArgs).map((key) => [key, "***"]),
  );
  // JSON drops an undefined value, which would leave its key unlisted
  const listed = Object.fromEntries(
    Object.entries(cardArgs).filter(([, value]) => value !== undefined),
  );
  return { ...hidden, ...listed };
}

function withTags(tags: string[] | undefined, added: string[]) {
  return [...new Set([...(tags ?? []), ...added])];
}

/**
 * Map a polled gateway response onto DharaHILAction, on `status` alone.
 *
 * Fails closed: only APPROVED proceeds, and anything this does not recognise
 * becomes ERROR, so a status the gateway adds later (or one like EXECUTED,
 * even with last_decision "approve") can never send mail. `last_decision`
 * only qualifies an APPROVED status: "edit" means the human changed the args,
 * which arrive as approved_args and must be what is executed; an edit without
 * them cannot be honoured.
 */
function toDharaHILAction(data: {
  status?: string;
  last_decision?: string;
  approved_args?: Record<string, unknown> | null;
}): DharaHILAction {
  switch (data.status) {
    case "APPROVED":
      return data.last_decision === "edit" && !data.approved_args
        ? "ERROR"
        : "APPROVED";
    case "REJECTED":
    case "AUTO_DENIED":
      return "REJECTED";
    case "REVISE_REQUESTED":
      return "REVISE_REQUESTED";
    case "EXPIRED":
      return "EXPIRED";
    default:
      return "ERROR";
  }
}

/** Same allowlist for a decision the gateway made on submission. */
function toImmediateAction(action: string): DharaHILAction {
  switch (action) {
    case "ALLOW":
    case "APPROVED":
    case "AUTO_ALLOWED":
      return action;
    case "DENY":
    case "REJECTED":
    case "AUTO_DENIED":
      return "REJECTED";
    case "REVISE_REQUESTED":
      return "REVISE_REQUESTED";
    default:
      return "ERROR";
  }
}
