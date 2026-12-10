import type { Logger } from "@/utils/logger";

// shortcut: diagnostic for the gpt-oss-20b caller hunt (Dec 2026). Some caller
// asks LiteLLM for a non-local model outside getModel/getInteractiveModel; this
// makes it name itself. Remove once the caller is found.
export function wrapFetchWithUnexpectedModelGuard(
  originalFetch: typeof fetch,
  logger: Logger,
): typeof fetch {
  return function guardedFetch(input, init) {
    try {
      inspectRequest(input, init, logger);
    } catch {
      // Diagnostics must never break a request.
    }
    return originalFetch(input, init);
  } as typeof fetch;
}

// Bundled (and possibly minified) SDK frames in .next/server chunks pass the
// node_modules filter, so leave room for the app frames below them.
const MAX_CALLER_FRAMES = 20;

function inspectRequest(
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
  logger: Logger,
) {
  const method = (
    init?.method ?? (input instanceof Request ? input.method : "GET")
  ).toUpperCase();
  if (method !== "POST") return;

  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const path = new URL(rawUrl, "http://localhost").pathname;
  if (!path.endsWith("/completions")) return;

  const text = bodyText(init?.body);
  if (!text?.trimStart().startsWith("{")) return;

  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object") return;
  const body = parsed as Record<string, unknown>;
  const { model } = body;
  if (typeof model !== "string" || model.startsWith("local/")) return;

  logger.warn("LLM request for a non-local model", {
    model,
    path,
    stream: body.stream === true,
    ...requestShape(body),
    caller: appStackFrames(),
  });
}

// Names and counts only: identifies the feature without any message text or
// schema descriptions.
function requestShape(body: Record<string, unknown>) {
  const responseFormat = asRecord(body.response_format);
  const jsonSchema = asRecord(responseFormat?.json_schema);
  const schema =
    asRecord(jsonSchema?.schema) ?? asRecord(responseFormat?.schema);
  const properties = asRecord(schema?.properties);
  const messages = Array.isArray(body.messages) ? body.messages : undefined;
  const tools = Array.isArray(body.tools) ? body.tools : undefined;
  const maxTokens = body.max_tokens ?? body.max_completion_tokens;

  return {
    schemaName:
      typeof jsonSchema?.name === "string" ? jsonSchema.name : undefined,
    schemaKeys: properties ? Object.keys(properties) : undefined,
    tools: tools
      ?.map((tool) => asRecord(asRecord(tool)?.function)?.name)
      .filter((name): name is string => typeof name === "string"),
    messageCount: messages?.length,
    roles: messages
      ?.map((message) => asRecord(message)?.role)
      .filter((role): role is string => typeof role === "string"),
    maxTokens: typeof maxTokens === "number" ? maxTokens : undefined,
    temperature:
      typeof body.temperature === "number" ? body.temperature : undefined,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function bodyText(body: BodyInit | null | undefined): string | undefined {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  return;
}

function appStackFrames(): string[] {
  const stack = new Error("caller trace").stack ?? "";
  return stack
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.startsWith("at ") &&
        !line.includes("node_modules") &&
        !line.includes("node:internal") &&
        !line.includes("unexpected-model-guard"),
    )
    .slice(0, MAX_CALLER_FRAMES);
}
