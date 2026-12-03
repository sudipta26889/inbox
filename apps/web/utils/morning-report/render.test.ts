import { describe, expect, it, vi } from "vitest";
import type { Candidate } from "./candidates";
import {
  accountTag,
  MAX_REPORT_CHARS,
  type RenderInput,
  renderMorningReport,
} from "./render";

vi.mock("server-only", () => ({}));

const now = new Date("2026-10-13T03:30:00Z"); // Tue 09:00 IST

describe("accountTag", () => {
  it("uses the provider for personal mailboxes and the domain otherwise", () => {
    expect(accountTag("sudiptai26.889@gmail.com")).toBe("gmail");
    expect(accountTag("sudipta.dhara@decagames.com")).toBe("decagames");
    expect(accountTag("admin@sudiptadhara.in")).toBe("sudiptadhara");
  });
});

describe("renderMorningReport", () => {
  it("renders sections in fixed order with account tags", () => {
    const text = renderMorningReport(
      input({
        candidates: [
          cand(
            "1.1",
            "me@gmail.com",
            "credit_cards@icici.bank.in",
            "EMI on Card",
          ),
          cand(
            "2.1",
            "me@decagames.com",
            "no_reply@email.apple.com",
            "Build 301 issues",
          ),
        ],
        replyItems: [
          {
            id: "2.r1",
            accountEmail: "me@decagames.com",
            kind: "needs_reply",
            threadId: "t",
            counterpart: "Liviu <l@deca.com>",
            subject: "Q",
            sentAt: new Date("2026-10-08T03:30:00Z"),
          },
        ],
        selection: {
          items: [
            {
              id: "2.1",
              section: "action",
              note: "DragonVale build 301 flagged — fix and resubmit",
            },
            {
              id: "1.1",
              section: "money",
              note: "₹2,62,900 converted to EMI, card 7005",
            },
            {
              id: "2.r1",
              section: "reply",
              note: "Liviu asks which project an invoice is for",
            },
          ],
        },
        events: [
          {
            accountEmail: "me@decagames.com",
            event: {
              id: "e",
              title: "Producer AI Copilot Pt.2",
              startTime: new Date("2026-10-13T10:00:00Z"),
              endTime: new Date("2026-10-13T11:00:00Z"),
              attendees: [],
            },
          },
        ],
        bulkCounts: { Marketing: 77, Newsletter: 45 },
        staleReplyCount: 6,
      }),
    );

    expect(text).toBe(
      [
        "☀️ Morning report — Tue 13 Oct",
        "",
        "💰 Money",
        "• ₹2,62,900 converted to EMI, card 7005 [gmail]",
        "",
        "📅 Today",
        "• 15:30–16:30 Producer AI Copilot Pt.2 [decagames]",
        "",
        "✅ To do",
        "• DragonVale build 301 flagged — fix and resubmit [decagames]",
        "",
        "✉️ Reply needed",
        "• Liviu asks which project an invoice is for · 5d [decagames]",
        "",
        "Skipped: 77 Marketing, 45 Newsletter · 6 reply threads older than 30 days",
      ].join("\n"),
    );
  });

  it("merges the same email seen in two mailboxes into one line", () => {
    const text = renderMorningReport(
      input({
        candidates: [
          cand(
            "1.1",
            "me@gmail.com",
            "workspace-noreply@google.com",
            "[Action Required] Mark AI agent OAuth clients",
          ),
          cand(
            "2.1",
            "admin@sudiptadhara.in",
            "workspace-noreply@google.com",
            "[Action Required] Mark AI agent OAuth clients",
          ),
        ],
        selection: {
          items: [
            {
              id: "1.1",
              section: "deadline",
              note: "Mark AI agent OAuth clients as agentic by 11 Nov",
            },
            { id: "2.1", section: "deadline", note: "dupe" },
          ],
        },
      }),
    );
    expect(text).toContain(
      "• Mark AI agent OAuth clients as agentic by 11 Nov [gmail, sudiptadhara]",
    );
    expect(text).not.toContain("dupe");
  });

  it("leads with connection problems, read failures and a missed-run notice", () => {
    const text = renderMorningReport(
      input({
        since: new Date("2026-10-09T03:30:00Z"),
        previousRunMissed: true,
        problems: [
          {
            emailAccountId: "ea-deca",
            email: "me@decagames.com",
            problem: "mailbox",
          },
        ],
        failures: [{ email: "admin@sudiptadhara.in", error: "Rate limited" }],
        truncatedAccounts: ["me@gmail.com"],
      }),
    );
    expect(text).toBe(
      [
        "☀️ Morning report — Tue 13 Oct",
        "Covers mail since Fri 9 Oct, 09:00 — an earlier report was missed.",
        "",
        "⚠️ Problems",
        "• me@decagames.com: mailbox disconnected, not checked. Reconnect: https://inbox.example.com/ea-deca/permissions/consent",
        "• admin@sudiptadhara.in: could not be read (Rate limited)",
        "• me@gmail.com: more mail than one report covers; oldest left out",
        "",
        "Nothing else needs you today.",
      ].join("\n"),
    );
  });

  it("says when a calendar could not be read", () => {
    const text = renderMorningReport(
      input({ calendarFailures: ["me@gmail.com"] }),
    );
    expect(text).toContain(
      "• me@gmail.com: calendar could not be read, so today's meetings may be missing",
    );
  });

  it("neutralises a bare domain in the subject fallback", () => {
    const text = renderMorningReport(
      input({
        candidates: [
          cand("1.1", "me@gmail.com", "a@x.com", "Verify at lookalike-bank.co"),
        ],
        selection: { items: [{ id: "1.1", section: "security", note: "" }] },
      }),
    );
    expect(text).not.toContain("lookalike-bank.co");
    expect(text).toContain("lookalike-bank [.] co");
  });

  it("says so in one line when nothing needs attention", () => {
    expect(renderMorningReport(input({}))).toBe(
      "☀️ Morning report — Tue 13 Oct\n\nNothing needs you today.",
    );
  });

  it("counts reviewed emails the model did not pick, so a quiet report cannot hide them", () => {
    const text = renderMorningReport(
      input({
        candidates: [
          cand("1.1", "me@gmail.com", "a@x.com", "One"),
          cand("1.2", "me@gmail.com", "b@x.com", "Two"),
          cand("1.3", "me@gmail.com", "c@x.com", "Three"),
        ],
        selection: { items: [{ id: "1.2", section: "action", note: "Two" }] },
      }),
    );
    expect(text).toContain("Skipped: 2 other emails reviewed");
  });

  it("says how many emails could not be checked and does not call them reviewed", () => {
    const text = renderMorningReport(
      input({
        candidates: [
          cand("1.1", "me@gmail.com", "a@x.com", "One"),
          cand("1.2", "me@gmail.com", "b@x.com", "Two"),
          cand("1.3", "me@gmail.com", "c@x.com", "Three"),
        ],
        replyItems: [reply("1.r1", "needs_reply", "L", "Q")],
        uncheckedIds: ["1.1", "1.2", "1.r1"],
      }),
    );
    expect(text).toContain(
      "3 emails or threads could not be checked today; open your inbox for them.\nSkipped: 1 other emails reviewed",
    );
  });

  it("lists what the model never saw, last: their threads, mine, then newest mail", () => {
    const older = {
      ...cand("1.1", "me@gmail.com", "Old Bank <a@x.com>", "Older"),
      date: new Date("2026-10-11T03:30:00Z"),
    };
    const newer = {
      ...cand("1.2", "me@gmail.com", "<b@x.com>", "Newer"),
      count: 3,
    };
    const text = renderMorningReport(
      input({
        candidates: [
          older,
          newer,
          cand("1.3", "me@gmail.com", "c@x.com", "Picked"),
        ],
        replyItems: [
          reply("1.r1", "awaiting", "Vendor", "My quote"),
          reply("1.r2", "needs_reply", "Liviu", "Their question"),
        ],
        selection: {
          items: [{ id: "1.3", section: "action", note: "Picked note" }],
        },
        uncheckedIds: ["1.1", "1.2", "1.r1", "1.r2"],
      }),
    );

    expect(text).toContain(
      [
        "✅ To do",
        "• Picked note [gmail]",
        "",
        "📋 Not sorted by AI today",
        "• Reply to: Liviu — Their question [gmail]",
        "• Waiting on: Vendor — My quote [gmail]",
        "• b@x [.] com — Newer (x3) [gmail]",
        "• Old Bank — Older [gmail]",
      ].join("\n"),
    );
    expect(text).not.toContain("AI sorting was unavailable");
  });

  it("neutralises links and markup in sender and subject and limits their length", () => {
    const text = renderMorningReport(
      input({
        candidates: [
          cand(
            "1.1",
            "me@gmail.com",
            "evil-bank.com <a@x.com>",
            `<b>Pay</b> at https://evil.example/x now ${"z".repeat(300)}`,
          ),
        ],
        uncheckedIds: ["1.1"],
      }),
    );

    expect(text).not.toMatch(/https?:|evil-bank\.com|<|>/);
    expect(text).toContain("• evil-bank [.] com — Pay at now zzz");
    expect(text).not.toContain("z".repeat(101));
  });

  it.each([
    ["123456 is your code", "•••• is your code"],
    ["Code 123 456 expires", "Code •••• expires"],
    ["PIN 12-34-56", "PIN ••••"],
    ["G-123456 verification", "G-•••• verification"],
    ["Code 123  456", "Code ••••"],
    ["3 of 120 builds", "3 of 120 builds"],
  ])("masks one-time codes in %s", (raw, masked) => {
    const text = renderMorningReport(
      input({
        candidates: [cand("1.1", "me@gmail.com", `${raw} <a@x.com>`, raw)],
        uncheckedIds: ["1.1"],
      }),
    );

    expect(text).toContain(`• ${masked} — ${masked} [gmail]`);
  });

  it("masks a code before truncating, so no cut part of it survives", () => {
    const text = renderMorningReport(
      input({
        candidates: [
          cand("1.1", "me@gmail.com", "a@x.com", `${"z".repeat(97)}987654`),
        ],
        uncheckedIds: ["1.1"],
      }),
    );

    expect(text).not.toContain("987");
  });

  it("leaves digits in AI-written notes alone", () => {
    const text = renderMorningReport(
      input({
        candidates: [cand("1.1", "me@gmail.com", "a@x.com", "One")],
        selection: {
          items: [{ id: "1.1", section: "money", note: "Card 7005 due" }],
        },
      }),
    );

    expect(text).toContain("• Card 7005 due [gmail]");
  });

  it("says the list is plain, never that nothing needs you, when nothing was checked", () => {
    const problems = [
      {
        problem: "calendar" as const,
        emailAccountId: "a",
        email: "me@gmail.com",
      },
    ];
    for (const overrides of [{}, { problems }]) {
      const text = renderMorningReport(
        input({
          ...overrides,
          candidates: [cand("1.1", "me@gmail.com", "a@x.com", "One")],
          uncheckedIds: ["1.1"],
        }),
      );

      expect(text.split("\n")[1]).toBe(
        "AI sorting was unavailable, so this is a plain list.",
      );
      expect(text).not.toMatch(/Nothing (else )?needs you/);
      expect(text).not.toContain("other emails reviewed");
    }
  });

  it("cuts a long plain list first, keeping earlier sections and the footer", () => {
    const many = Array.from({ length: 200 }, (_, i) =>
      cand(`1.${i + 1}`, "me@gmail.com", `s${i}@x.com`, `Subject ${i}`),
    );
    const text = renderMorningReport(
      input({
        candidates: many,
        selection: {
          items: [{ id: "1.1", section: "action", note: "Keep me" }],
        },
        problems: [
          {
            problem: "calendar",
            emailAccountId: "a",
            email: "me@gmail.com",
          },
        ],
        events: [
          {
            accountEmail: "me@gmail.com",
            event: {
              id: "e",
              title: "Standup",
              startTime: now,
              endTime: now,
              attendees: [],
            },
          },
        ],
        uncheckedIds: many.slice(1).map((c) => c.id),
      }),
    );

    expect(text.length).toBeLessThanOrEqual(MAX_REPORT_CHARS);
    for (const kept of ["⚠️ Problems", "Standup", "Keep me", "📋 Not sorted"])
      expect(text).toContain(kept);
    expect(text).toMatch(
      /…and \d+ more lines — open Inbox for the rest\.\n\n199 emails or threads could not be checked/,
    );
  });

  it("is unchanged when nothing is unchecked", () => {
    expect(
      renderMorningReport(
        input({
          candidates: [cand("1.1", "me@gmail.com", "a@x.com", "One")],
        }),
      ),
    ).toBe(
      "☀️ Morning report — Tue 13 Oct\n\nNothing needs you today.\n\nSkipped: 1 other emails reviewed",
    );
  });

  it("flags unusable model output instead of reporting an all-clear", () => {
    const text = renderMorningReport(
      input({
        candidates: [cand("1.1", "me@gmail.com", "a@x.com", "One")],
        selectionFailed: true,
      }),
    );
    expect(text).toContain(
      "• The report model returned unusable output; check the app for today's mail",
    );
    expect(text).toContain("Skipped: 1 other emails reviewed");
  });

  it("caps length on whole lines and keeps the Skipped footer", () => {
    const text = renderMorningReport(
      input({ ...manyItems(), bulkCounts: { Marketing: 3 } }),
    );
    expect(text.length).toBeLessThanOrEqual(MAX_REPORT_CHARS);
    expect(text).toMatch(
      /…and \d+ more lines — open Inbox for the rest\.\n\nSkipped: 3 Marketing$/,
    );
  });

  it("ends with the marker when there is no footer", () => {
    const text = renderMorningReport(input(manyItems()));
    expect(text.length).toBeLessThanOrEqual(MAX_REPORT_CHARS);
    expect(text).toMatch(/…and \d+ more lines — open Inbox for the rest\.$/);
    expect(text).not.toMatch(/\n\n…and/);
  });

  it("truncates long read-failure errors", () => {
    const text = renderMorningReport(
      input({ failures: [{ email: "a@b.com", error: "e".repeat(400) }] }),
    );
    expect(text).toContain(`(${"e".repeat(150)}…)`);
    expect(text).not.toContain("e".repeat(151));
  });

  it("never renders a negative reply age", () => {
    const text = renderMorningReport(
      input({
        replyItems: [
          {
            id: "1.r1",
            accountEmail: "me@gmail.com",
            kind: "needs_reply",
            threadId: "t",
            counterpart: "L",
            subject: "Q",
            sentAt: new Date("2026-10-14T03:30:00Z"),
          },
        ],
        selection: {
          items: [{ id: "1.r1", section: "reply", note: "Reply to L" }],
        },
      }),
    );
    expect(text).toContain("• Reply to L · 0d [gmail]");
  });
});

function manyItems(): Partial<RenderInput> {
  const many = Array.from({ length: 200 }, (_, i) =>
    cand(`1.${i + 1}`, "me@gmail.com", `s${i}@x.com`, `Subject ${i}`),
  );
  return {
    candidates: many,
    selection: {
      items: many.map((c) => ({
        id: c.id,
        section: "action" as const,
        note: `Item ${c.id} ${"y".repeat(60)}`,
      })),
    },
  };
}

function input(overrides: Partial<RenderInput>): RenderInput {
  return {
    now,
    timeZone: "Asia/Calcutta",
    since: new Date("2026-10-12T03:30:00Z"),
    previousRunMissed: false,
    selection: { items: [] },
    candidates: [],
    replyItems: [],
    events: [],
    bulkCounts: {},
    staleReplyCount: 0,
    unverifiedReplyCount: 0,
    problems: [],
    failures: [],
    truncatedAccounts: [],
    selectionFailed: false,
    uncheckedIds: [],
    calendarFailures: [],
    baseUrl: "https://inbox.example.com",
    ...overrides,
  };
}

function reply(
  id: string,
  kind: "needs_reply" | "awaiting",
  counterpart: string,
  subject: string,
) {
  return {
    id,
    accountEmail: "me@gmail.com",
    kind,
    threadId: id,
    counterpart,
    subject,
    sentAt: now,
  };
}

function cand(
  id: string,
  accountEmail: string,
  from: string,
  subject: string,
): Candidate {
  return {
    id,
    accountEmail,
    messageId: id,
    threadId: id,
    from,
    subject,
    snippet: "",
    date: now,
    rules: [],
    count: 1,
  };
}
