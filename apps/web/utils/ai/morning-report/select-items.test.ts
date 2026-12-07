// utils/ai/morning-report/select-items.test.ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APICallError, NoObjectGeneratedError } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { createTestLogger, getEmailAccount } from "@/__tests__/helpers";
import { FlintBusyError, withFlintStream } from "@/utils/llms/flint-stream";
import { getModel } from "@/utils/llms/model";
import type { Candidate } from "@/utils/morning-report/candidates";
import type { ReplyItem } from "@/utils/morning-report/reply-state";

vi.mock("server-only", () => ({}));
const { mockGenerateObject } = vi.hoisted(() => ({
  mockGenerateObject: vi.fn(),
}));

vi.mock("ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("ai")>()),
  generateObject: mockGenerateObject,
}));
vi.mock("@/utils/usage", () => ({ saveAiUsage: vi.fn() }));
// The shared wrapper retries an unreadable answer; do not wait between tries.
vi.mock("@/utils/sleep", () => ({ sleep: vi.fn() }));
vi.mock("@/utils/llms/model-usage-guard", () => ({
  assertTrialAiUsageAllowed: vi.fn(),
  shouldForceNanoModel: vi.fn().mockResolvedValue({ shouldForce: false }),
}));
vi.mock("@/utils/llms/model", () => ({
  getModel: vi.fn(() => ({
    provider: "openai",
    modelName: "test-model",
    model: {},
    providerOptions: undefined,
    fallbackModels: [],
  })),
  getInteractiveModel: vi.fn(() => ({
    provider: "litellm",
    modelName: "gpt-oss-20b",
    model: { modelId: "interactive" },
    fallbackModels: [],
    interactive: true,
  })),
}));

import {
  aiSelectReportItems,
  sanitizeSelection,
  selectionSchema,
  stripLinksAndMarkup,
} from "./select-items";

const candidate = { id: "1.1", subject: "EMI on Card" } as Candidate;
const reply = { id: "1.r1", kind: "awaiting" } as ReplyItem;

describe("sanitizeSelection", () => {
  it("drops IDs the model invented and duplicates", () => {
    const result = sanitizeSelection(
      {
        items: [
          { id: "1.1", section: "money", note: "₹2,62,900 EMI" },
          { id: "9.9", section: "money", note: "made up" },
          { id: "1.1", section: "deadline", note: "dupe" },
        ],
      },
      { candidates: [candidate], replyItems: [reply] },
    );
    expect(result.items).toEqual([
      { id: "1.1", section: "money", note: "₹2,62,900 EMI" },
    ]);
    expect(result.droppedCount).toBe(1);
  });

  it("forces reply items into their verified section and keeps candidates out of reply sections", () => {
    const result = sanitizeSelection(
      {
        items: [
          { id: "1.r1", section: "reply", note: "HDFC remittance" },
          { id: "1.1", section: "waiting", note: "EMI" },
        ],
      },
      { candidates: [candidate], replyItems: [reply] },
    );
    expect(result.items).toEqual([
      { id: "1.r1", section: "waiting", note: "HDFC remittance" },
      { id: "1.1", section: "action", note: "EMI" },
    ]);
  });

  it("collapses whitespace and caps note length", () => {
    const result = sanitizeSelection(
      {
        items: [
          { id: "1.1", section: "money", note: `  a\n\n b ${"x".repeat(300)}` },
        ],
      },
      { candidates: [candidate], replyItems: [] },
    );
    expect(result.items[0].note.startsWith("a b x")).toBe(true);
    expect(result.items[0].note.length).toBe(160);
  });

  it("strips URLs and markup from notes", () => {
    const result = sanitizeSelection(
      {
        items: [
          {
            id: "1.1",
            section: "money",
            note: "Pay now at https://evil.example/x and www.bad.com or evil.io/a?b=1 <b>hi</b>",
          },
        ],
      },
      { candidates: [candidate], replyItems: [] },
    );
    const note = result.items[0].note;
    expect(note).not.toMatch(/https?:|www\.|evil|bad\.com|[<>]/);
    expect(note).toContain("Pay now at");
    expect(note).toContain("hi");
  });
});

describe("stripLinksAndMarkup", () => {
  it.each([
    "₹2,62,900 EMI",
    "A/c XX1234 debited",
    "due Oct 31",
    "2.5G/USB hub",
    "card 7005",
    "EMI 3/12",
    "e.g. a refund, Rs.500 charged",
  ])("keeps %s intact", (text) => {
    expect(stripLinksAndMarkup(text)).toBe(text);
  });

  it.each([
    ["lookalike-bank.co", /lookalike-bank\.co/],
    ["pay at bank.com today", /bank\.com/],
    ["see Login.HDFC-Secure.Verify.IN now", /\.IN|Verify\.IN/],
  ])("neutralises bare domain in %s", (text, linkLike) => {
    const out = stripLinksAndMarkup(text);
    expect(out).not.toMatch(linkLike);
    expect(out).toContain("[.]");
  });
});

describe("selectionSchema", () => {
  it("accepts the near-misses a gateway model produces without the JSON schema", () => {
    const parsed = selectionSchema.parse([
      { id: 1.3, section: "Money", note: "ICICI EMI" },
      { id: "2.1", section: "Deadlines" },
      { id: "1.r1", section: "Needs Reply", note: null },
      { id: "1.4", section: "something odd", note: "x" },
    ]);
    expect(parsed.items).toEqual([
      { id: "1.3", section: "money", note: "ICICI EMI" },
      { id: "2.1", section: "deadline", note: "" },
      { id: "1.r1", section: "reply", note: "" },
      { id: "1.4", section: "action", note: "x" },
    ]);
  });
});

describe("aiSelectReportItems", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockGenerateObject.mockReset();
    mockGenerateObject.mockResolvedValue({
      object: { items: [] },
      usage: null,
    });
  });

  // Upstream's createGenerateObject hardens and forwards `instructions` only;
  // a prompt passed as `system` never reaches the model.
  it("sends the selection rules to the model as its instructions", async () => {
    await aiSelectReportItems({
      emailAccount: getEmailAccount(),
      candidates: [
        {
          id: "1.1",
          subject: "Card statement",
          from: "bank@example.com",
          date: new Date("2026-10-13T03:00:00Z"),
          snippet: "Amount due",
          accountEmail: "me@example.com",
          count: 1,
          rules: [],
        } as unknown as Candidate,
      ],
      replyItems: [],
      memories: [],
      now: new Date("2026-10-13T03:30:00Z"),
      timeZone: "Asia/Kolkata",
      logger: createTestLogger(),
    });

    const options = mockGenerateObject.mock.calls[0][0];
    const instructions = String(options.instructions ?? options.system);
    expect(instructions).toContain("You may ONLY reference IDs");
    expect(instructions).toContain("section is one of: money");
    expect(instructions).toContain("<security>");
    // Room for the model's thinking as well as the answer.
    expect(options.maxOutputTokens).toBe(8192);
  });

  it("asks in sequential batches of 20, with the threads in the first only", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    mockGenerateObject.mockImplementation(async () => {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      // Every batch repeats one id, so the merge has a duplicate to drop.
      const call = mockGenerateObject.mock.calls.length;
      return {
        object: {
          items: [
            { id: "1.1", section: "money", note: "repeated" },
            { id: `1.${call + 1}`, section: "action", note: "own" },
          ],
        },
        usage: null,
      };
    });
    const candidates = makeCandidates(95);

    const result = await selectFrom({ candidates, replyItems: [thread] });

    const prompts = mockGenerateObject.mock.calls.map(([o]) =>
      String(o.prompt),
    );
    expect(prompts.map(countEmailLines)).toEqual([20, 20, 20, 20, 15]);
    expect(maxInFlight).toBe(1);
    expect(prompts[0]).toContain("[1.r1]");
    for (const prompt of prompts.slice(1)) {
      expect(prompt).not.toContain("[1.r1]");
      expect(prompt).toMatch(/<threads>\n\(none\)\n<\/threads>/);
    }
    expect(
      sanitizeSelection(result, {
        candidates,
        replyItems: [thread],
      }).items.map((item) => item.id),
    ).toEqual(["1.1", "1.2", "1.3", "1.4", "1.5", "1.6"]);
  });

  it("makes one call when there are only reply threads", async () => {
    await selectFrom({ candidates: [], replyItems: [thread] });

    expect(mockGenerateObject).toHaveBeenCalledOnce();
    expect(String(mockGenerateObject.mock.calls[0][0].prompt)).toContain(
      "[1.r1]",
    );
  });

  it("keeps the other batches when one fails", async () => {
    mockGenerateObject
      .mockResolvedValueOnce(picked("1.1"))
      .mockRejectedValueOnce(new TypeError("Your OTP is 123456, Asha"))
      .mockResolvedValueOnce(picked("1.41"));
    const logger = createTestLogger();
    const warn = vi.spyOn(logger, "warn");

    const result = await selectFrom({
      candidates: makeCandidates(55),
      logger,
    });

    expect(result.items.map((item) => item.id)).toEqual(["1.1", "1.41"]);
    expect(result.uncheckedIds).toEqual(ids(21, 40));
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "Morning report batch failed",
      { batch: 2, size: 20, error: "TypeError" },
    );
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/OTP|123456|Asha/);
  });

  it("lists the threads of a failed first batch as unchecked", async () => {
    mockGenerateObject
      .mockRejectedValueOnce(new Error("first"))
      .mockResolvedValueOnce(picked("1.21"));

    const result = await selectFrom({
      candidates: makeCandidates(21),
      replyItems: [thread],
    });

    expect(result.uncheckedIds).toEqual([...ids(1, 20), "1.r1"]);
  });

  it("stops asking after two failures in a row and leaves the rest unchecked", async () => {
    mockGenerateObject.mockRejectedValue(new Error("down"));

    const result = await selectFrom({
      candidates: makeCandidates(95),
      replyItems: [thread],
    });

    expect(mockGenerateObject).toHaveBeenCalledTimes(2);
    expect(result.items).toEqual([]);
    expect([...result.uncheckedIds].sort()).toEqual(
      [...ids(1, 95), "1.r1"].sort(),
    );
  });

  it("keeps what was picked before the model went down", async () => {
    mockGenerateObject
      .mockResolvedValueOnce(picked("1.1"))
      .mockRejectedValue(new Error("down"));

    const result = await selectFrom({ candidates: makeCandidates(75) });

    expect(mockGenerateObject).toHaveBeenCalledTimes(3);
    expect(result.items.map((item) => item.id)).toEqual(["1.1"]);
    expect(result.uncheckedIds).toEqual(ids(21, 75));
  });

  it("carries on when failures are not in a row", async () => {
    mockGenerateObject
      .mockRejectedValueOnce(new Error("first"))
      .mockResolvedValueOnce(picked("1.21"))
      .mockRejectedValueOnce(new Error("third"));

    const result = await selectFrom({ candidates: makeCandidates(55) });

    expect(result.uncheckedIds).toEqual([...ids(1, 20), ...ids(41, 55)]);
  });

  it("asks an unreadable batch again as two halves, threads with the first", async () => {
    failUnreadable((asked) => asked === "1-20");

    const result = await selectFrom({
      candidates: makeCandidates(20),
      replyItems: [thread],
    });

    expect(askedRanges()).toEqual(["1-20", "1-10", "11-20"]);
    expect(result.items.map((item) => item.id)).toEqual(["1.1", "1.11"]);
    expect(result.uncheckedIds).toEqual([]);
    const prompts = distinctPrompts();
    expect(prompts[1]).toContain("[1.r1]");
    expect(prompts[2]).not.toContain("[1.r1]");
  });

  it("leaves only a failed half unchecked and does not split it again", async () => {
    failUnreadable((asked) => asked === "1-20" || asked === "11-20");

    const result = await selectFrom({ candidates: makeCandidates(20) });

    expect(askedRanges()).toEqual(["1-20", "1-10", "11-20"]);
    expect(result.items.map((item) => item.id)).toEqual(["1.1"]);
    expect(result.uncheckedIds).toEqual(ids(11, 20));
  });

  it("still asks the second half when the first fails, and carries on", async () => {
    failUnreadable((asked) => asked === "1-20" || asked === "1-10");

    const result = await selectFrom({
      candidates: makeCandidates(40),
      replyItems: [thread],
    });

    expect(askedRanges()).toEqual(["1-20", "1-10", "11-20", "21-40"]);
    expect(result.items.map((item) => item.id)).toEqual(["1.11", "1.21"]);
    expect(result.uncheckedIds).toEqual([...ids(1, 10), "1.r1"]);
  });

  it("stops when both halves fail", async () => {
    failUnreadable(() => true);

    const result = await selectFrom({
      candidates: makeCandidates(40),
      replyItems: [thread],
    });

    expect(askedRanges()).toEqual(["1-20", "1-10", "11-20"]);
    expect([...result.uncheckedIds].sort()).toEqual(
      [...ids(1, 40), "1.r1"].sort(),
    );
  });

  it("splits a batch that comes right after a failed half", async () => {
    failUnreadable((asked) => ["1-20", "11-20", "21-40"].includes(asked));

    const result = await selectFrom({ candidates: makeCandidates(40) });

    expect(askedRanges()).toEqual([
      "1-20",
      "1-10",
      "11-20",
      "21-40",
      "21-30",
      "31-40",
    ]);
    expect(result.uncheckedIds).toEqual(ids(11, 20));
  });

  it("asks a batch that ran into the HTTP timeout again as two halves", async () => {
    failTimedOut((asked) => asked === "1-20");

    const result = await selectFrom({ candidates: makeCandidates(20) });

    expect(askedRanges()).toEqual(["1-20", "1-10", "11-20"]);
    expect(result.items.map((item) => item.id)).toEqual(["1.1", "1.11"]);
    expect(result.uncheckedIds).toEqual([]);
  });

  it("splits on the production timeout shape: message only, no cause, no status", async () => {
    mockGenerateObject.mockImplementation(async ({ prompt }) => {
      const range = emailRange(String(prompt));
      if (range === "1-20") {
        throw new APICallError({
          message: "Cannot connect to API: Headers Timeout Error",
          url: "http://x",
          requestBodyValues: {},
          isRetryable: true,
        });
      }
      return picked(`1.${range.split("-")[0]}`);
    });

    const result = await selectFrom({ candidates: makeCandidates(20) });

    expect(askedRanges()).toEqual(["1-20", "1-10", "11-20"]);
    expect(result.uncheckedIds).toEqual([]);
  });

  it("splits on a gateway 504, logs the split once and the status code", async () => {
    mockGenerateObject.mockImplementation(async ({ prompt }) => {
      const range = emailRange(String(prompt));
      if (range === "1-20") {
        throw new APICallError({
          message: "Gateway Timeout",
          url: "http://litellm.test/v1/chat/completions",
          requestBodyValues: {},
          statusCode: 504,
          isRetryable: true,
        });
      }
      return picked(`1.${range.split("-")[0]}`);
    });
    const logger = createTestLogger();
    const info = vi.spyOn(logger, "info");
    const warn = vi.spyOn(logger, "warn");

    const result = await selectFrom({
      candidates: makeCandidates(20),
      logger,
    });

    expect(askedRanges()).toEqual(["1-20", "1-10", "11-20"]);
    expect(result.uncheckedIds).toEqual([]);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith("Morning report batch split", {
      batch: 1,
      size: 20,
      halves: [10, 10],
    });
    expect(warn).toHaveBeenCalledWith(
      "Morning report batch failed",
      expect.objectContaining({ statusCode: 504 }),
    );
  });

  // The real SDK and wrapper: a truncated answer is repairable JSON, which must
  // not pass for a complete selection.
  it("splits a 20-line batch whose answer was cut off mid-list", async () => {
    const { generateObject } = await vi.importActual<typeof import("ai")>("ai");
    mockGenerateObject.mockImplementation(generateObject);
    const asked: string[] = [];
    const model = new MockLanguageModelV4({
      doGenerate: async ({ prompt }) => {
        const range = emailRange(
          JSON.stringify(prompt).replaceAll("\\n", "\n"),
        );
        asked.push(range);
        const first = `{"id":"1.${range.split("-")[0]}","section":"money"}`;
        const cut = range === "1-20";
        return {
          content: [
            {
              type: "text",
              text: cut
                ? `{"items":[${first},{"id":"1.2","section":"money","note":"EMI`
                : `{"items":[${first}]}`,
            },
          ],
          finishReason: {
            unified: cut ? "length" : "stop",
            raw: cut ? "length" : "stop",
          },
          usage: {
            inputTokens: {
              total: 10,
              noCache: 10,
              cacheRead: 0,
              cacheWrite: 0,
            },
            outputTokens: { total: 100, text: 100, reasoning: 0 },
          },
          warnings: [],
        };
      },
    });
    vi.mocked(getModel).mockReturnValueOnce({
      provider: "litellm",
      modelName: "recursivesi/flint",
      model,
      fallbackModels: [],
    } as never);

    const result = await selectFrom({ candidates: makeCandidates(20) });

    expect(asked).toEqual(["1-20", "1-10", "11-20"]);
    expect(result.items.map((item) => item.id)).toEqual(["1.1", "1.11"]);
    expect(result.uncheckedIds).toEqual([]);
  });

  it("does not split a half that times out, and counts it as a failure", async () => {
    failTimedOut((asked) => asked === "1-20" || asked === "1-10");

    const result = await selectFrom({ candidates: makeCandidates(40) });

    expect(askedRanges()).toEqual(["1-20", "1-10", "11-20", "21-40"]);
    expect(result.items.map((item) => item.id)).toEqual(["1.11", "1.21"]);
    expect(result.uncheckedIds).toEqual(ids(1, 10));
  });

  it("does not split a batch of 5 or fewer lines", async () => {
    failUnreadable(() => true);

    const result = await selectFrom({ candidates: makeCandidates(5) });

    expect(askedRanges()).toEqual(["1-5"]);
    expect(result.uncheckedIds).toEqual(ids(1, 5));
  });

  it("does not split on other errors", async () => {
    mockGenerateObject.mockRejectedValueOnce(new Error("timeout"));

    const result = await selectFrom({ candidates: makeCandidates(20) });

    expect(mockGenerateObject).toHaveBeenCalledOnce();
    expect(result.uncheckedIds).toEqual(ids(1, 20));
  });

  it("logs why an answer was unreadable, never what it said", async () => {
    failUnreadable(() => true);
    const logger = createTestLogger();
    const warn = vi.spyOn(logger, "warn");

    await selectFrom({ candidates: makeCandidates(5), logger });

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "Morning report batch failed",
      {
        batch: 1,
        size: 5,
        error: "AI_NoObjectGeneratedError",
        finishReason: "length",
        outputTokens: 8192,
      },
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("123456");
  });

  // The digest cannot be put off until later, unlike other callers. A saved
  // account model has no chain of its own.
  it.each([
    { chain: "no fallback chain (saved model)", fallbackModels: [] },
    {
      chain: "its own fallback chain",
      fallbackModels: [
        {
          provider: "litellm",
          modelName: "other",
          model: { modelId: "other" },
        },
      ],
    },
  ])("asks the interactive model when Flint is busy, with $chain", async ({
    fallbackModels,
  }) => {
    vi.mocked(getModel).mockReturnValueOnce(flintModel(fallbackModels));
    mockGenerateObject
      .mockRejectedValueOnce(new FlintBusyError())
      .mockResolvedValueOnce(picked("1.1"));

    const result = await selectFrom({ candidates: makeCandidates(20) });

    expect(mockGenerateObject.mock.calls.map(([o]) => o.model.modelId)).toEqual(
      ["primary", "interactive"],
    );
    expect(result.items.map((item) => item.id)).toEqual(["1.1"]);
    expect(result.uncheckedIds).toEqual([]);
  });

  it("waits only 5 minutes for a Flint turn", async () => {
    vi.useFakeTimers();
    vi.mocked(getModel).mockReturnValueOnce(flintModel([]));
    let release!: () => void;
    const otherCall = withFlintStream({
      modelName: "recursivesi/flint",
      label: "other",
      logger: createTestLogger(),
      run: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });

    const pending = selectFrom({ candidates: makeCandidates(3) });
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 - 1000);
    expect(mockGenerateObject).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);

    expect(mockGenerateObject.mock.calls.map(([o]) => o.model.modelId)).toEqual(
      ["interactive"],
    );
    await expect(pending).resolves.toMatchObject({ uncheckedIds: [] });
    release();
    await otherCall;
  });

  it("stops asking once the run deadline has passed", async () => {
    vi.useFakeTimers();
    mockGenerateObject.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(45 * 60 * 1000);
      return picked("1.1");
    });
    const logger = createTestLogger();
    const warn = vi.spyOn(logger, "warn");

    const result = await selectFrom({
      candidates: makeCandidates(55),
      logger,
    });

    expect(mockGenerateObject).toHaveBeenCalledOnce();
    expect(result.items.map((item) => item.id)).toEqual(["1.1"]);
    expect(result.uncheckedIds).toEqual(ids(21, 55));
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "Morning report deadline reached",
      { checked: 20, unchecked: 35 },
    );
  });

  it("aborts the call in flight at the deadline and does not split it", async () => {
    vi.useFakeTimers();
    mockGenerateObject.mockImplementation(
      ({ abortSignal }) =>
        new Promise((_, reject) => {
          abortSignal.addEventListener("abort", () =>
            reject(abortSignal.reason),
          );
        }),
    );

    const pending = selectFrom({ candidates: makeCandidates(40) });
    await vi.advanceTimersByTimeAsync(45 * 60 * 1000);

    await expect(pending).resolves.toEqual({
      items: [],
      uncheckedIds: ids(1, 40),
    });
    expect(mockGenerateObject).toHaveBeenCalledOnce();
  });

  it("resolves when the only batch fails", async () => {
    mockGenerateObject.mockRejectedValueOnce(new Error("only"));

    await expect(
      selectFrom({ candidates: makeCandidates(3) }),
    ).resolves.toEqual({ items: [], uncheckedIds: ids(1, 3) });
  });
});

const thread = {
  id: "1.r1",
  kind: "awaiting",
  sentAt: new Date("2026-10-10T03:00:00Z"),
  accountEmail: "me@example.com",
  counterpart: "vendor@example.com",
  subject: "Quote",
} as ReplyItem;

function selectFrom({
  candidates,
  replyItems = [],
  logger = createTestLogger(),
}: {
  candidates: Candidate[];
  replyItems?: ReplyItem[];
  logger?: ReturnType<typeof createTestLogger>;
}) {
  return aiSelectReportItems({
    emailAccount: getEmailAccount(),
    candidates,
    replyItems,
    memories: [],
    now: new Date("2026-10-13T03:30:00Z"),
    timeZone: "Asia/Kolkata",
    logger,
  });
}

function flintModel(fallbackModels: unknown[]) {
  return {
    provider: "litellm",
    modelName: "recursivesi/flint",
    model: { modelId: "primary" },
    fallbackModels,
  } as never;
}

function makeCandidates(count: number) {
  return Array.from(
    { length: count },
    (_, index) =>
      ({
        id: `1.${index + 1}`,
        subject: "Card statement",
        from: "bank@example.com",
        date: new Date("2026-10-13T03:00:00Z"),
        snippet: "Amount due",
        accountEmail: "me@example.com",
        count: 1,
        rules: [],
      }) as unknown as Candidate,
  );
}

function countEmailLines(prompt: string) {
  return prompt.match(/^\[1\.\d+\]/gm)?.length ?? 0;
}

function picked(id: string) {
  return {
    object: { items: [{ id, section: "money", note: "n" }] },
    usage: null,
  };
}

function ids(from: number, to: number) {
  return Array.from({ length: to - from + 1 }, (_, i) => `1.${from + i}`);
}

// Fails the prompts whose email range matches; picks the first email otherwise.
function failUnreadable(shouldFail: (range: string) => boolean) {
  mockGenerateObject.mockImplementation(async ({ prompt }) => {
    const range = emailRange(String(prompt));
    if (shouldFail(range)) {
      throw new NoObjectGeneratedError({
        message: "could not parse: OTP 123456",
        text: "OTP 123456",
        response: {} as never,
        usage: { outputTokens: 8192 } as never,
        finishReason: "length",
      });
    }
    return picked(`1.${range.split("-")[0]}`);
  });
}

// The error the SDK throws when undici's headers timeout fires.
function failTimedOut(shouldFail: (range: string) => boolean) {
  mockGenerateObject.mockImplementation(async ({ prompt }) => {
    const range = emailRange(String(prompt));
    if (shouldFail(range)) {
      throw new APICallError({
        message: "Cannot connect to API: Headers Timeout Error",
        url: "http://litellm.test/v1/chat/completions",
        requestBodyValues: {},
        isRetryable: true,
        cause: Object.assign(new Error("Headers Timeout Error"), {
          name: "HeadersTimeoutError",
          code: "UND_ERR_HEADERS_TIMEOUT",
        }),
      });
    }
    return picked(`1.${range.split("-")[0]}`);
  });
}

function distinctPrompts() {
  return [
    ...new Set(mockGenerateObject.mock.calls.map(([o]) => String(o.prompt))),
  ];
}

function askedRanges() {
  return distinctPrompts().map(emailRange);
}

function emailRange(prompt: string) {
  const numbers = [...prompt.matchAll(/^\[1\.(\d+)\]/gm)].map((m) => m[1]);
  return `${numbers[0]}-${numbers.at(-1)}`;
}
