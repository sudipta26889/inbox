import crypto from "node:crypto";
import { Agent, fetch as undiciFetch } from "undici";
import { createScopedLogger } from "@/utils/logger";
import { env } from "@/env";

const logger = createScopedLogger("a2a-client");

// Card discovery is a plain GET and should be quick.
const A2A_CARD_TIMEOUT_MS = 10_000;
// message/send with blocking:true waits for the remote agent's whole run.
// Mitra measured 11.1s for a trivial prompt, so the old shared 10s budget
// aborted the request just before it completed.
const A2A_TIMEOUT_MS = 120_000;
// For sends nobody waits on: the remote agent may take as long as it needs.
export const A2A_LONG_WAIT_MS = 30 * 60 * 1000;
// One connection pool per timeout value, shared by every send.
const dispatchers = new Map<number, Agent>();
const ENDPOINT_CACHE_TTL_MS = 10 * 60 * 1000;
const endpointCache = new Map<
  string,
  { endpoint: string; expiresAt: number }
>();

type AgentInterface = {
  url: string;
  /** A2A v0.3 and OpenClaw's older cards. */
  transport?: string;
  /** Newer A2A cards name the same thing `protocolBinding`. */
  protocolBinding?: string;
};

type AgentCard = {
  name: string;
  version?: string;
  url?: string;
  skills?: Array<{ id?: string; skill?: string; name?: string }>;
  bindings?: AgentInterface[];
  additionalInterfaces?: AgentInterface[];
  supportedInterfaces?: AgentInterface[];
};

type A2aMessageParams = {
  text: string;
  data?: Record<string, unknown>;
  contextId?: string;
};

type A2aResult = {
  taskId?: string;
  state?: string;
  error?: { code: number; message: string };
};

export async function fetchAgentCard(agentBaseUrl: string): Promise<AgentCard> {
  const url = `${agentBaseUrl.replace(/\/$/, "")}/.well-known/agent-card.json`;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(A2A_CARD_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(
      `Failed to fetch agent card from ${url}: ${response.status}`,
    );
  }

  return response.json();
}

export async function resolveA2aEndpoint(
  agentBaseUrl: string,
): Promise<string> {
  const base = agentBaseUrl.replace(/\/$/, "");

  // The fan-out resolves the endpoint for every email; the card rarely
  // changes, so one fetch per base per TTL.
  const cached = endpointCache.get(base);
  if (cached && cached.expiresAt > Date.now()) return cached.endpoint;

  const endpoint = await resolveFromCard(base);
  if (endpoint) {
    endpointCache.set(base, {
      endpoint,
      expiresAt: Date.now() + ENDPOINT_CACHE_TTL_MS,
    });
    return endpoint;
  }
  return `${base}/a2a`;
}

export function clearAgentEndpointCache() {
  endpointCache.clear();
}

async function resolveFromCard(base: string): Promise<string | null> {
  try {
    const card = await fetchAgentCard(base);

    // bindings (A2A v0.3), additionalInterfaces (older OpenClaw) and
    // supportedInterfaces (newer OpenClaw / A2A) all describe the same thing;
    // the newer cards also call the field `protocolBinding` rather than
    // `transport`. Missing one of these silently falls through to the `/a2a`
    // guess below, which is not where the agent listens.
    const interfaces = [
      ...(card.bindings || []),
      ...(card.additionalInterfaces || []),
      ...(card.supportedInterfaces || []),
    ];
    const jsonRpc = interfaces.find((candidate) => {
      const binding = (
        candidate.transport ??
        candidate.protocolBinding ??
        ""
      ).toLowerCase();

      return binding.includes("jsonrpc") || binding === "json-rpc";
    });

    if (jsonRpc?.url) {
      return rewriteLocalhost(jsonRpc.url, base);
    }

    // Fall back to top-level url field
    if (card.url) {
      return rewriteLocalhost(card.url, base);
    }
  } catch (error) {
    logger.warn("Failed to fetch agent card, falling back to /a2a", {
      agentBaseUrl: base,
      error,
    });
  }

  return null;
}

/**
 * Send a Google A2A v0.3.0 message/send to a remote agent.
 * Non-blocking: returns result or error, never throws.
 */
export async function sendA2aMessage(
  endpoint: string,
  params: A2aMessageParams,
  { timeoutMs }: { timeoutMs?: number } = {},
): Promise<A2aResult> {
  const parts: Array<Record<string, unknown>> = [
    { kind: "text", text: params.text },
  ];

  if (params.data) {
    parts.push({ kind: "data", data: params.data });
  }

  const body = {
    jsonrpc: "2.0",
    id: crypto.randomUUID(),
    method: "message/send",
    params: {
      message: {
        kind: "message",
        messageId: crypto.randomUUID(),
        role: "user",
        parts,
        contextId: params.contextId || `inbox-${Date.now()}`,
      },
      configuration: {
        blocking: true,
      },
    },
  };

  // An endpoint may carry credentials in its query or userinfo.
  const agentHost = URL.parse(endpoint)?.host;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  // The endpoint comes from the remote card. Our bearer goes only to an
  // origin we configured, so a spoofed card cannot redirect the token.
  const token = env.A2A_REMOTE_AGENT_TOKEN;
  if (token && isConfiguredAgentOrigin(endpoint)) {
    headers.Authorization = `Bearer ${token}`;
  } else if (token) {
    logger.warn("Not sending A2A token to an unconfigured origin", {
      agentHost,
    });
  }

  try {
    logger.info("Sending A2A message", { agentHost, method: "message/send" });

    const response = await postMessage(endpoint, {
      headers,
      body: JSON.stringify(body),
      timeoutMs,
    });

    // biome-ignore lint/suspicious/noExplicitAny: untyped remote JSON-RPC reply
    const json = (await response.json()) as any;

    if (json.error) {
      logger.error("A2A agent returned error", {
        agentHost,
        error: json.error,
      });
      return { error: json.error };
    }

    // Older cards answer { result: { id, status } }; newer ones nest it as
    // { result: { task: { id, status } } }. Reading only the flat shape logged
    // every send as taskId/state undefined.
    const task = json.result?.task ?? json.result;
    const taskId = task?.id;
    const state = task?.status?.state;

    logger.info("A2A message sent successfully", {
      agentHost,
      taskId,
      state,
    });

    return { taskId, state };
  } catch (error) {
    logger.error("A2A message send failed", { agentHost, error });
    return {
      error: {
        code: -1,
        message: error instanceof Error ? error.message : "Unknown error",
      },
    };
  }
}

export function getRemoteAgentUrls(): string[] {
  const raw = env.A2A_REMOTE_AGENTS;
  if (!raw) return [];
  return raw
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
}

export function buildA2aEmailPayload(
  email: {
    from: string;
    subject: string;
    snippet?: string;
    threadId: string;
    messageId: string;
    labels?: string[];
    receivedAt?: Date;
  },
  rule: { ruleName?: string; ruleId: string },
): A2aMessageParams {
  return {
    text: `Urgent email from ${email.from}: ${email.subject}${email.snippet ? `\n\n${email.snippet}` : ""}`,
    data: {
      from: email.from,
      subject: email.subject,
      snippet: email.snippet,
      thread_id: email.threadId,
      message_id: email.messageId,
      labels: email.labels,
      received_at: email.receivedAt?.toISOString(),
      rule_name: rule.ruleName,
      rule_id: rule.ruleId,
      timestamp: new Date().toISOString(),
    },
    contextId: `inbox-${email.threadId}`,
  };
}

function postMessage(
  endpoint: string,
  {
    headers,
    body,
    timeoutMs,
  }: { headers: Record<string, string>; body: string; timeoutMs?: number },
) {
  const init = {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs ?? A2A_TIMEOUT_MS),
  };
  if (!timeoutMs) return fetch(endpoint, init);

  // fetch gives up on response headers after 300 s whatever the signal says,
  // and a blocking send gets none until the agent's run ends.
  return undiciFetch(endpoint, {
    ...init,
    dispatcher: getDispatcher(timeoutMs),
  });
}

function getDispatcher(timeoutMs: number) {
  let dispatcher = dispatchers.get(timeoutMs);
  if (!dispatcher) {
    dispatcher = new Agent({
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    });
    dispatchers.set(timeoutMs, dispatcher);
  }
  return dispatcher;
}

// Agent cards often advertise localhost URLs. Rewrite them to use the actual base URL's host.
function rewriteLocalhost(endpointUrl: string, baseUrl: string): string {
  if (!endpointUrl.startsWith("http")) {
    return `${baseUrl}${endpointUrl.startsWith("/") ? "" : "/"}${endpointUrl}`;
  }

  try {
    const endpoint = new URL(endpointUrl);
    const base = new URL(baseUrl);

    if (
      endpoint.hostname === "localhost" ||
      endpoint.hostname === "127.0.0.1"
    ) {
      endpoint.hostname = base.hostname;
      endpoint.port = base.port;
      endpoint.protocol = base.protocol;
    }

    return endpoint.toString().replace(/\/$/, "");
  } catch {
    return endpointUrl;
  }
}

function isConfiguredAgentOrigin(endpoint: string) {
  try {
    const origin = new URL(endpoint).origin;
    return getRemoteAgentUrls().some((url) => new URL(url).origin === origin);
  } catch {
    return false;
  }
}
