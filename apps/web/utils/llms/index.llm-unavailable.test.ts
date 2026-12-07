import {
  APICallError,
  NoObjectGeneratedError,
  RetryError,
  TypeValidationError,
} from "ai";
import { describe, expect, it, vi } from "vitest";
import { isLlmUnavailableError, isTimeoutOrAbort } from "./index";
import { FlintBusyError } from "./flint-stream";

vi.mock("@/env", () => ({
  env: { NODE_ENV: "test", NANO_LLMS: "", EMAIL_ENCRYPT_SALT: "test-salt" },
}));
vi.mock("@/utils/usage", () => ({ saveAiUsage: vi.fn() }));
vi.mock("@/utils/error-messages", () => ({
  addUserErrorMessageWithNotification: vi.fn(),
  ErrorType: {},
}));
vi.mock("@/utils/llms/model-usage-guard", () => ({
  assertTrialAiUsageAllowed: vi.fn(),
  shouldForceNanoModel: vi.fn().mockResolvedValue({ shouldForce: false }),
}));

function apiError(statusCode: number, message?: string) {
  return new APICallError({
    message: message ?? `status ${statusCode}`,
    url: "http://litellm.test/v1/chat/completions",
    requestBodyValues: {},
    statusCode,
    isRetryable: statusCode >= 500,
  });
}

describe("isLlmUnavailableError", () => {
  it("is true for a refused connection", () => {
    expect(
      isLlmUnavailableError(
        Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:4000"), {
          code: "ECONNREFUSED",
        }),
      ),
    ).toBe(true);
  });

  it("is true for a 503 from the gateway", () => {
    expect(isLlmUnavailableError(apiError(503))).toBe(true);
  });

  it("is true for a timeout or abort", () => {
    const timeout = new Error("The operation was aborted due to timeout");
    timeout.name = "TimeoutError";
    const abort = new Error("This operation was aborted");
    abort.name = "AbortError";

    expect(isLlmUnavailableError(timeout)).toBe(true);
    expect(isLlmUnavailableError(abort)).toBe(true);
    expect(isLlmUnavailableError(new Error("wrapped", { cause: abort }))).toBe(
      true,
    );
  });

  it("is true for a 408 or 429 from the gateway", () => {
    expect(isLlmUnavailableError(apiError(408))).toBe(true);
    expect(isLlmUnavailableError(apiError(429))).toBe(true);
  });

  it("is true when LM Studio is overloaded or unloading (400 terminated)", () => {
    expect(
      isLlmUnavailableError(
        apiError(
          400,
          "litellm.BadRequestError: Lm_studioException - 'terminated'",
        ),
      ),
    ).toBe(true);
  });

  it("is true when LM Studio has no model loaded (404)", () => {
    expect(
      isLlmUnavailableError(
        apiError(
          404,
          "litellm.NotFoundError: Lm_studioException - model not loaded",
        ),
      ),
    ).toBe(true);
  });

  it("is true for any retryable API call error", () => {
    expect(
      isLlmUnavailableError(
        new APICallError({
          message: "try again",
          url: "http://litellm.test/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 409,
          isRetryable: true,
        }),
      ),
    ).toBe(true);
  });

  it("is true when a retry error's last error is one of these", () => {
    const retryError = new RetryError({
      message: "Failed after 3 attempts",
      reason: "maxRetriesExceeded",
      errors: [
        apiError(500),
        apiError(
          400,
          "litellm.BadRequestError: Lm_studioException - 'terminated'",
        ),
      ],
    });

    expect(isLlmUnavailableError(retryError)).toBe(true);
  });

  it("is false for a request the model rejected", () => {
    expect(isLlmUnavailableError(apiError(400))).toBe(false);
    expect(isLlmUnavailableError(apiError(404))).toBe(false);
  });

  it("is true when the model produced no output before the token limit", () => {
    expect(
      isLlmUnavailableError(
        new NoObjectGeneratedError({
          message: "No object generated: could not parse the response.",
          text: "",
          response: {} as never,
          usage: {} as never,
          finishReason: "length",
        }),
      ),
    ).toBe(true);
  });

  it("is false for malformed JSON the model finished writing", () => {
    expect(
      isLlmUnavailableError(
        new NoObjectGeneratedError({
          message: "No object generated: could not parse the response.",
          text: "{not json",
          response: {} as never,
          usage: {} as never,
          finishReason: "stop",
        }),
      ),
    ).toBe(false);
  });

  it("is false for an invalid structured response", () => {
    expect(
      isLlmUnavailableError(
        new TypeValidationError({ value: {}, cause: new Error("bad shape") }),
      ),
    ).toBe(false);
  });

  it("is true when the Flint stream is busy, also wrapped by a retry error", () => {
    const busy = new FlintBusyError();

    expect(isLlmUnavailableError(busy)).toBe(true);
    expect(
      isLlmUnavailableError(
        new RetryError({
          message: "Failed after 3 attempts",
          reason: "maxRetriesExceeded",
          errors: [busy],
        }),
      ),
    ).toBe(true);
  });

  it("is false for an ordinary error", () => {
    expect(isLlmUnavailableError(new Error("Message not found"))).toBe(false);
  });
});

// What the AI SDK throws when undici gives up on the gateway (measured against
// a real undici Agent with short timeouts and the real provider).
describe("isTimeoutOrAbort", () => {
  const named = (name: string, code: string, message: string) =>
    Object.assign(new Error(message), { name, code });

  it("matches undici's headers timeout wrapped by the SDK", () => {
    const error = new APICallError({
      message: "Cannot connect to API: Headers Timeout Error",
      url: "http://litellm.test/v1/chat/completions",
      requestBodyValues: {},
      isRetryable: true,
      cause: named(
        "HeadersTimeoutError",
        "UND_ERR_HEADERS_TIMEOUT",
        "Headers Timeout Error",
      ),
    });

    expect(isTimeoutOrAbort(error)).toBe(true);
    expect(isLlmUnavailableError(error)).toBe(true);
  });

  it("matches undici's body timeout wrapped by the SDK", () => {
    const terminated = new TypeError("terminated", {
      cause: named(
        "BodyTimeoutError",
        "UND_ERR_BODY_TIMEOUT",
        "Body Timeout Error",
      ),
    });
    const error = new APICallError({
      message: "Failed to process successful response",
      url: "http://litellm.test/v1/chat/completions",
      requestBodyValues: {},
      cause: terminated,
    });

    expect(isTimeoutOrAbort(error)).toBe(true);
  });

  it.each([408, 504, 524])("matches a gateway %i", (statusCode) => {
    const apiError = new APICallError({
      message: "Gateway Timeout",
      url: "http://litellm.test/v1/chat/completions",
      requestBodyValues: {},
      statusCode,
    });
    expect(isTimeoutOrAbort(apiError)).toBe(true);
    expect(
      isTimeoutOrAbort(
        new RetryError({
          message: "failed",
          reason: "maxRetriesExceeded",
          errors: [apiError],
        }),
      ),
    ).toBe(true);
  });

  it("matches the production shape: timeout message, no cause, no status", () => {
    const error = new APICallError({
      message: "Cannot connect to API: Headers Timeout Error",
      url: "http://x",
      requestBodyValues: {},
      isRetryable: true,
    });
    expect(isTimeoutOrAbort(error)).toBe(true);
    expect(
      isTimeoutOrAbort(
        new RetryError({
          message: "failed",
          reason: "maxRetriesExceeded",
          errors: [error],
        }),
      ),
    ).toBe(true);
  });

  it("matches a dropped socket with no status", () => {
    const error = new APICallError({
      message: "Cannot connect to API: other side closed",
      url: "http://litellm.test/v1/chat/completions",
      requestBodyValues: {},
      cause: named("SocketError", "UND_ERR_SOCKET", "other side closed"),
    });
    expect(isTimeoutOrAbort(error)).toBe(true);
  });

  it("does not match a 500 with no timeout cause", () => {
    expect(
      isTimeoutOrAbort(
        new APICallError({
          message: "boom",
          url: "http://litellm.test/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 500,
        }),
      ),
    ).toBe(false);
  });

  it("does not match an ordinary API error", () => {
    expect(
      isTimeoutOrAbort(
        new APICallError({
          message: "bad request",
          url: "http://litellm.test/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 400,
        }),
      ),
    ).toBe(false);
  });
});
