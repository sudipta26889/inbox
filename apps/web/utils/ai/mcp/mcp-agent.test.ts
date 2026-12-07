import { beforeEach, describe, expect, it, vi } from "vitest";
import { getEmailAccount } from "@/__tests__/helpers";
import { mcpAgent } from "./mcp-agent";

vi.mock("server-only", () => ({}));
const { mockGenerateText } = vi.hoisted(() => ({
  mockGenerateText: vi.fn(),
}));
vi.mock("@/utils/llms", () => ({
  createGenerateText: () => mockGenerateText,
}));
vi.mock("@/utils/llms/use-cases", () => ({
  LlmUseCase: { McpAgent: "mcp-agent" },
  getModelForUseCase: () => ({}),
}));
vi.mock("@/utils/prisma", () => ({
  default: { emailAccount: { findUnique: async () => null } },
}));
vi.mock("@/utils/ai/mcp/docs-tools", () => ({ createDocsTools: () => ({}) }));
vi.mock("@/utils/ai/mcp/mcp-tools", () => ({
  createMcpToolsForAgent: async () => ({
    tools: { lookup: {} },
    cleanup: async () => {},
  }),
}));

describe("mcpAgent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { finishReason: "length", expected: null },
    { finishReason: "stop", expected: "Plan renews on" },
  ])("returns $expected when the answer ends by $finishReason", async ({
    finishReason,
    expected,
  }) => {
    mockGenerateText.mockResolvedValue({
      text: "Plan renews on",
      finishReason,
      steps: [],
    });

    const result = await mcpAgent({
      emailAccount: getEmailAccount(),
      messages: [
        {
          id: "1",
          from: "a@example.com",
          to: "b@example.com",
          subject: "Renewal",
          content: "When?",
        },
      ],
    });

    expect(result?.response).toBe(expected);
  });
});
