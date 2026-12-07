import { NoObjectGeneratedError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createGenerateObject } from "@/utils/llms";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/usage", () => ({ saveAiUsage: vi.fn() }));
vi.mock("@/utils/sleep", () => ({ sleep: vi.fn() }));
vi.mock("@/utils/llms/model-usage-guard", () => ({
  assertTrialAiUsageAllowed: vi.fn(),
  shouldForceNanoModel: vi.fn().mockResolvedValue({ shouldForce: false }),
}));

const CUT_JSON = '{"reply":"Thanks, I can';

describe("createGenerateObject with an answer cut off by length", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("fails instead of returning the repaired part, and does not ask again", async () => {
    const model = answering(CUT_JSON, "length");

    const error = await generate(model).catch((caught) => caught);

    expect(NoObjectGeneratedError.isInstance(error)).toBe(true);
    expect(error.finishReason).toBe("length");
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  it("also fails when the caller brings its own repair", async () => {
    const error = await generate(answering(CUT_JSON, "length"), {
      repairText: async () => '{"reply":"Thanks, I can"}',
    }).catch((caught) => caught);

    expect(NoObjectGeneratedError.isInstance(error)).toBe(true);
  });

  it("keeps a complete answer that happens to end at the cap", async () => {
    const result = await generate(answering('{"reply":"Done"}', "length"));

    expect(result.object).toEqual({ reply: "Done" });
  });

  it("still repairs an answer the model finished itself", async () => {
    const result = await generate(answering(CUT_JSON, "stop"));

    expect(result.object).toEqual({ reply: "Thanks, I can" });
  });
});

function generate(
  model: MockLanguageModelV4,
  options: { repairText?: () => Promise<string> } = {},
) {
  const modelOptions = {
    provider: "litellm",
    modelName: "recursivesi/flint",
    model,
    fallbackModels: [],
    hasUserApiKey: false,
  };

  return createGenerateObject({
    emailAccount: { id: "account-1", email: "a@example.com", userId: "user-1" },
    label: "test",
    modelOptions,
    promptHardening: { trust: "trusted" },
  })({
    ...modelOptions,
    ...options,
    prompt: "Reply in JSON",
    schema: z.object({ reply: z.string() }),
  });
}

function answering(text: string, finishReason: "length" | "stop") {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text }],
      finishReason: { unified: finishReason, raw: finishReason },
      usage: {
        inputTokens: {
          total: 10,
          noCache: 10,
          cacheRead: 0,
          cacheWrite: 0,
        },
        outputTokens: { total: 8192, text: 100, reasoning: 8092 },
      },
      warnings: [],
    }),
  });
}
