// utils/ai/morning-report/select-items.test.ts
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger, getEmailAccount } from "@/__tests__/helpers";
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
  beforeEach(() => {
    vi.clearAllMocks();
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
    expect(options.maxOutputTokens).toBe(16_384);
  });

  it("asks in sequential batches of 40, with the threads in the first only", async () => {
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
    expect(prompts.map(countEmailLines)).toEqual([40, 40, 15]);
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
    ).toEqual(["1.1", "1.2", "1.3", "1.4"]);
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
      .mockResolvedValueOnce(picked("1.81"));
    const logger = createTestLogger();
    const warn = vi.spyOn(logger, "warn");

    const result = await selectFrom({
      candidates: makeCandidates(95),
      logger,
    });

    expect(result.items.map((item) => item.id)).toEqual(["1.1", "1.81"]);
    expect(result.uncheckedIds).toEqual(ids(41, 80));
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "Morning report batch failed",
      { batch: 2, size: 40, error: "TypeError" },
    );
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/OTP|123456|Asha/);
  });

  it("lists the threads of a failed first batch as unchecked", async () => {
    mockGenerateObject
      .mockRejectedValueOnce(new Error("first"))
      .mockResolvedValueOnce(picked("1.41"));

    const result = await selectFrom({
      candidates: makeCandidates(41),
      replyItems: [thread],
    });

    expect(result.uncheckedIds).toEqual([...ids(1, 40), "1.r1"]);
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

    const result = await selectFrom({ candidates: makeCandidates(135) });

    expect(mockGenerateObject).toHaveBeenCalledTimes(3);
    expect(result.items.map((item) => item.id)).toEqual(["1.1"]);
    expect(result.uncheckedIds).toEqual(ids(41, 135));
  });

  it("carries on when failures are not in a row", async () => {
    mockGenerateObject
      .mockRejectedValueOnce(new Error("first"))
      .mockResolvedValueOnce(picked("1.41"))
      .mockRejectedValueOnce(new Error("third"));

    const result = await selectFrom({ candidates: makeCandidates(95) });

    expect(result.uncheckedIds).toEqual([...ids(1, 40), ...ids(81, 95)]);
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
