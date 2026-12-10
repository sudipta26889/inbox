import { describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { wrapFetchWithUnexpectedModelGuard } from "./unexpected-model-guard";

const URL_ = "http://litellm.test:4000/v1/chat/completions?x=1";

function setup() {
  const logger = createTestLogger();
  const warn = vi.spyOn(logger, "warn");
  const original = vi.fn(
    async () => new Response("{}"),
  ) as unknown as typeof fetch;
  const guarded = wrapFetchWithUnexpectedModelGuard(original, logger);
  return { warn, original, guarded };
}

describe("wrapFetchWithUnexpectedModelGuard", () => {
  it("warns with model and caller for a non-local model, then fetches unchanged", async () => {
    const { warn, original, guarded } = setup();
    const init = {
      method: "POST",
      headers: { Authorization: "Bearer secret-key" },
      body: JSON.stringify({
        model: "gpt-oss-20b",
        messages: [{ role: "user", content: "private mail text" }],
      }),
    };

    await guarded(URL_, init);

    expect(original).toHaveBeenCalledExactlyOnceWith(URL_, init);
    expect(warn).toHaveBeenCalledOnce();
    const [message, args] = warn.mock.calls[0];
    expect(message).toBe("LLM request for a non-local model");
    expect(args).toMatchObject({
      model: "gpt-oss-20b",
      path: "/v1/chat/completions",
      stream: false,
    });
    expect((args as { caller: string[] }).caller.length).toBeGreaterThan(0);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain("private mail text");
    expect(logged).not.toContain("secret-key");
    expect(logged).not.toContain("litellm.test");
  });

  it("logs structural names for response_format and tools, never content", async () => {
    const { warn, guarded } = setup();
    await guarded(URL_, {
      method: "POST",
      body: JSON.stringify({
        model: "gpt-oss-20b",
        max_completion_tokens: 512,
        temperature: 0,
        messages: [
          { role: "system", content: "system prompt secret" },
          { role: "user", content: "private mail text" },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "thread_status",
            schema: {
              type: "object",
              properties: {
                status: {
                  type: "string",
                  description: "schema description text",
                },
                rationale: { type: "string" },
              },
            },
          },
        },
        tools: [
          {
            type: "function",
            function: {
              name: "lookup_sender",
              description: "tool description text",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
      }),
    });

    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][1]).toMatchObject({
      schemaName: "thread_status",
      schemaKeys: ["status", "rationale"],
      tools: ["lookup_sender"],
      messageCount: 2,
      roles: ["system", "user"],
      maxTokens: 512,
      temperature: 0,
    });
    const logged = JSON.stringify(warn.mock.calls);
    for (const text of [
      "private mail text",
      "system prompt secret",
      "schema description text",
      "tool description text",
    ]) {
      expect(logged).not.toContain(text);
    }
  });

  it("reads byte bodies too", async () => {
    const { warn, guarded } = setup();
    await guarded(URL_, {
      method: "POST",
      body: new TextEncoder().encode(JSON.stringify({ model: "gpt-oss-20b" })),
    });
    expect(warn).toHaveBeenCalledOnce();
  });

  it("stays quiet for a local/ model", async () => {
    const { warn, original, guarded } = setup();
    await guarded(URL_, {
      method: "POST",
      body: JSON.stringify({ model: "local/main" }),
    });
    expect(warn).not.toHaveBeenCalled();
    expect(original).toHaveBeenCalledOnce();
  });

  it("passes a non-JSON body through without warning or throwing", async () => {
    const { warn, original, guarded } = setup();
    await expect(
      guarded(URL_, { method: "POST", body: "{not json" }),
    ).resolves.toBeInstanceOf(Response);
    expect(warn).not.toHaveBeenCalled();
    expect(original).toHaveBeenCalledOnce();
  });
});
