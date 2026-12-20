import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/env", () => ({
  env: {
    DHARAHIL_BASE_URL: "http://gateway.local",
    DHARAHIL_API_KEY: "key",
    DHARAHIL_TENANT_ID: "tenant",
    DHARAHIL_APP_ID: "app",
    DHARAHIL_ENVIRONMENT: "test",
    NEXT_PUBLIC_DHARAHIL_ENABLED: true,
  },
}));

import { DharaHILClient, dharahilClient } from "./client";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function gatewayReturns(body: Record<string, unknown>) {
  mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve(body) });
}

// Switched on, but these mocks answer /healthz without "gate_card_args".
describe("dharahilClient.runApprovalLoop — capability absent: immediate decisions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("DHARAHIL_GATE_TRANSPORT", "on");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function gatewayAnswers(body: Record<string, unknown>) {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      json: () => Promise.resolve(body),
    });
  }

  const request = {
    toolName: "send_email",
    toolArgs: { to: "someone@example.com" },
    context: {
      agentId: "test",
      runId: "r1",
      stepId: "s1",
      contextSummary: "test",
      riskLevel: "MEDIUM" as const,
      tags: [],
      idempotencyKey: "k1",
      metadata: {},
    },
  };

  /**
   * Regression. The gateway answers auto-allow policies inline, with an action
   * and no request_id/expires_at. Only DENY was handled; ALLOW fell through to
   * "invalid response", threw, and the fail-safe converted the gateway's ALLOW
   * into a denial — blocking every auto-allowed send in production.
   */
  it("passes through an immediate ALLOW instead of failing closed", async () => {
    gatewayAnswers({ action: "ALLOW", request_id: null, status: "RESOLVED" });

    const decision = await dharahilClient.runApprovalLoop(request);

    expect(decision.action).toBe("ALLOW");
    expect(dharahilClient.shouldProceed(decision)).toBe(true);
  });

  it("still denies on an immediate DENY", async () => {
    gatewayAnswers({ action: "DENY", request_id: null, status: "RESOLVED" });

    const decision = await dharahilClient.runApprovalLoop(request);

    expect(dharahilClient.wasDenied(decision)).toBe(true);
  });

  // A response carrying neither a pollable request nor a decision is genuinely
  // unusable, and must still fail closed.
  it("fails closed when the gateway returns neither request nor action", async () => {
    gatewayAnswers({ status: "OK" });

    const decision = await dharahilClient.runApprovalLoop(request);

    expect(dharahilClient.shouldProceed(decision)).toBe(false);
    expect(dharahilClient.wasDenied(decision)).toBe(true);
  });
});

describe("dharahilClient.beforeExecute — what leaves for the cloud card", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      json: () =>
        Promise.resolve({
          request_id: "req-1",
          expires_at: "2099-01-01T00:00:00Z",
          status: "PENDING",
        }),
    });
  });

  it("redacts every string leaf of tool_args_redacted, tags it, and sends tool_args in full", async () => {
    const toolArgs = {
      from: "me@example.com",
      to: "Jane Doe <jane@acme.com>",
      subject: "Contract terms",
      body: "Here is the draft text",
      attachments: [{ filename: "deal.pdf", size: 3 }],
      nested: { cc: ["a@b.com", "c@d.com"], note: null, flag: true },
      isReply: true,
    };
    const original = structuredClone(toolArgs);

    await dharahilClient.beforeExecute({
      toolName: "send_email",
      toolArgs,
      context: {
        agentId: "test",
        runId: "r1",
        contextSummary: "Approve a reply to Jane Doe",
        riskLevel: "MEDIUM",
        tags: ["email", "gmail", "send_email", "external"],
        idempotencyKey: "k1",
      },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.tool_args).toEqual(original);
    expect(toolArgs).toEqual(original);
    expect(body.tool_args_redacted).toEqual({
      from: "***REDACTED***",
      to: "***REDACTED***",
      subject: "***REDACTED***",
      body: "***REDACTED***",
      attachments: [{ filename: "***REDACTED***", size: "***REDACTED***" }],
      nested: {
        cc: ["***REDACTED***", "***REDACTED***"],
        note: null,
        flag: "***REDACTED***",
      },
      isReply: "***REDACTED***",
    });
    expect(body.tags).toEqual([
      "email",
      "gmail",
      "send_email",
      "external",
      "redacted",
    ]);
    expect(body.context_summary).toBe("Approve a reply to Jane Doe");
  });

  it("sends cardArgs as the card view, tagged redacted and masked", async () => {
    const toolArgs = { to: "jane@acme.com", body: "Here is the draft text" };
    const cardArgs = { to: "ja***@acme.com", body: "22 characters" };

    await dharahilClient.beforeExecute({
      toolName: "send_email",
      toolArgs,
      cardArgs,
      context: {
        agentId: "t",
        runId: "r",
        contextSummary: "s",
        riskLevel: "LOW",
        tags: ["email"],
      },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.tool_args).toEqual(toolArgs);
    expect(body.tool_args_redacted).toEqual(cardArgs);
    expect(body.tags).toEqual(["email", "redacted", "masked"]);
  });

  it.each([
    ["the card view does not list", { a: "a***" }],
    ["the card view lists as undefined", { a: "a***", b: undefined }],
  ])("hides a tool arg that %s", async (_, cardArgs) => {
    await dharahilClient.beforeExecute({
      toolName: "x",
      toolArgs: { a: "first value", b: "second value" },
      cardArgs,
      context: {
        agentId: "t",
        runId: "r",
        contextSummary: "s",
        riskLevel: "LOW",
      },
    });

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.tool_args_redacted).toEqual({ a: "a***", b: "***" });
  });

  it("adds the redacted tag once", async () => {
    await dharahilClient.beforeExecute({
      toolName: "x",
      toolArgs: {},
      context: {
        agentId: "t",
        runId: "r",
        contextSummary: "s",
        riskLevel: "LOW",
        tags: ["redacted"],
      },
    });
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.tags).toEqual(["redacted"]);
  });
});

describe("dharahilClient.fetchDecision", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns null while the request is still pending", async () => {
    gatewayReturns({ status: "PENDING" });

    expect(await dharahilClient.fetchDecision("req-1")).toBeNull();
  });

  it("returns null when the gateway call fails", async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 503 });

    expect(await dharahilClient.fetchDecision("req-1")).toBeNull();
  });

  it("maps an approval to an action that lets work proceed", async () => {
    gatewayReturns({ status: "APPROVED" });

    const decision = await dharahilClient.fetchDecision("req-1");

    expect(decision).not.toBeNull();
    expect(dharahilClient.shouldProceed(decision!)).toBe(true);
    expect(dharahilClient.wasDenied(decision!)).toBe(false);
  });

  /**
   * Regression. This returned action "DENIED", which is not in DharaHILAction
   * at all, so wasDenied() was false AND shouldProceed() was false. Both mail
   * send paths check exactly those two, fall through, and send the email the
   * human had just rejected — logging "approved" as they did it.
   */
  it("maps a rejection to an action wasDenied recognises", async () => {
    gatewayReturns({ status: "REJECTED", last_decision_note: "not now" });

    const decision = await dharahilClient.fetchDecision("req-1");

    expect(decision?.action).toBe("REJECTED");
    expect(dharahilClient.wasDenied(decision!)).toBe(true);
    expect(dharahilClient.shouldProceed(decision!)).toBe(false);
    expect(decision?.reason).toBe("not now");
  });

  it("blocks a reject decision on a status it does not know", async () => {
    gatewayReturns({ status: "RESOLVED", last_decision: "reject" });

    const decision = await dharahilClient.fetchDecision("req-1");

    expect(dharahilClient.wasDenied(decision!)).toBe(true);
  });

  it("maps a revision request so callers can branch on it", async () => {
    gatewayReturns({
      status: "REVISE_REQUESTED",
      last_decision: "revise",
      last_decision_revise_input: "soften the tone",
    });

    const decision = await dharahilClient.fetchDecision("req-1");

    expect(dharahilClient.shouldRevise(decision!)).toBe(true);
    expect(dharahilClient.shouldProceed(decision!)).toBe(false);
    expect(decision?.revise_input).toBe("soften the tone");
  });

  // Every terminal decision must be actionable: a value that satisfies none of
  // the three predicates silently means "proceed" at every call site.
  it("never returns a decision that satisfies no predicate", async () => {
    for (const body of [
      { status: "APPROVED" },
      { status: "REJECTED" },
      { status: "RESOLVED", last_decision: "approve" },
      { status: "RESOLVED", last_decision: "reject" },
      { status: "RESOLVED", last_decision: "revise" },
      { status: "EXPIRED" },
      { status: "AUTO_DENIED" },
      { status: "EXECUTED" },
      { status: "SOMETHING_NEW" },
      {},
      { status: "APPROVED", last_decision: "edit" },
    ]) {
      gatewayReturns(body);
      const decision = await dharahilClient.fetchDecision("req-1");

      expect(
        dharahilClient.shouldProceed(decision!) ||
          dharahilClient.wasDenied(decision!) ||
          dharahilClient.shouldRevise(decision!),
        `no predicate matched ${JSON.stringify(body)} -> ${decision?.action}`,
      ).toBe(true);
    }
  });
});

/**
 * The gate proceeds only on an allowlist. Anything the client does not
 * recognise must land on a value that blocks the send, never on itself.
 */
describe("dharahilClient decision mapping fails closed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // The reviewer edited the email on the card: the gateway marks it APPROVED
  // and returns the edited args, which are what must be sent.
  it("carries the edited args on an edit", async () => {
    gatewayReturns({
      status: "APPROVED",
      last_decision: "edit",
      approved_args: { to: "fixed@grihatek.com" },
    });

    const decision = await dharahilClient.fetchDecision("req-1");

    expect(decision?.action).toBe("APPROVED");
    expect(decision?.approvedArgs).toEqual({ to: "fixed@grihatek.com" });
  });

  it("fails an edit that came back without its edited args", async () => {
    gatewayReturns({ status: "APPROVED", last_decision: "edit" });

    const decision = await dharahilClient.fetchDecision("req-1");

    expect(decision?.action).toBe("ERROR");
    expect(dharahilClient.shouldProceed(decision!)).toBe(false);
  });

  it("maps AUTO_DENIED to a rejection", async () => {
    gatewayReturns({ status: "AUTO_DENIED" });

    const decision = await dharahilClient.fetchDecision("req-1");

    expect(decision?.action).toBe("REJECTED");
  });

  it.each([
    [{ status: "EXECUTED" }],
    [{ status: "SOMETHING_NEW" }],
    [{ status: "RESOLVED" }],
    // Decided on status alone: an approve decision does not rescue it.
    [{ status: "EXECUTED", last_decision: "approve" }],
    [{ status: "RESOLVED", last_decision: "approve" }],
    [{ status: "AUTO_ALLOWED" }],
  ])("maps %j to ERROR, which does not proceed", async (body) => {
    gatewayReturns(body);

    const decision = await dharahilClient.fetchDecision("req-1");

    expect(decision?.action).toBe("ERROR");
    expect(dharahilClient.shouldProceed(decision!)).toBe(false);
  });

  it.each([
    ["AUTO_DENIED", "REJECTED"],
    ["DENY", "REJECTED"],
    ["EXECUTED", "ERROR"],
    ["SOMETHING_NEW", "ERROR"],
    ["ALLOW", "ALLOW"],
    ["AUTO_ALLOWED", "AUTO_ALLOWED"],
  ])("maps an immediate %s to %s", async (action, expected) => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ action, request_id: null }),
    });

    const decision = await dharahilClient.runApprovalLoop({
      toolName: "send_email",
      toolArgs: {},
      context: {
        agentId: "a",
        runId: "r",
        contextSummary: "c",
        riskLevel: "MEDIUM",
      },
    });

    expect(decision.action).toBe(expected);
  });

  it("flags an edit so gates that cannot apply edits refuse it", async () => {
    gatewayReturns({
      status: "APPROVED",
      last_decision: "edit",
      approved_args: { title: "Moved" },
    });

    const decision = await dharahilClient.fetchDecision("req-1");

    expect(dharahilClient.shouldProceed(decision!)).toBe(true);
    expect(dharahilClient.shouldProceedUnedited(decision!)).toBe(false);
  });
});

const gateRequest = {
  toolName: "send_email",
  toolArgs: { to: "jane@acme.com", body: "Secret body", tags: ["a", "b"] },
  cardArgs: { to: "ja***@acme.com", body: "11 characters" },
  context: {
    agentId: "test",
    runId: "run-1",
    contextSummary: "Send reply",
    riskLevel: "MEDIUM" as const,
    tags: ["email"],
    idempotencyKey: "k1",
  },
};

const answer = (body: Record<string, unknown>) => ({
  ok: true,
  status: 200,
  text: () => Promise.resolve(JSON.stringify(body)),
});
const allow = (status: string, toolArgs: unknown = gateRequest.toolArgs) =>
  answer({
    decision: "allow",
    status,
    request_id: "req-1",
    tool_args: toolArgs,
  });
const deny = (status: string, extra: Record<string, unknown> = {}) =>
  answer({ decision: "deny", status, request_id: "req-1", ...extra });
const pending = (requestId = "req-1", expiresAt?: string) =>
  answer({
    decision: "pending",
    status: "PENDING",
    request_id: requestId,
    expires_at: expiresAt,
  });
const httpError = (status: number) => ({
  ok: false,
  status,
  text: () => Promise.resolve("secret error body"),
});

function health(body: unknown) {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    json: () => Promise.resolve(body),
  });
}

function newClient() {
  const client = new DharaHILClient({
    baseUrl: "http://gateway.local",
    apiKey: "key",
  });
  const sleep = vi
    .spyOn(client as unknown as { sleep: () => Promise<void> }, "sleep")
    .mockResolvedValue();
  return { client, sleep };
}

const gateCalls = () =>
  mockFetch.mock.calls.filter(([url]) => url.endsWith("/v1/gate"));
const gateBodies = () => gateCalls().map(([, init]) => JSON.parse(init.body));

async function ask(...answers: unknown[]) {
  health({ gate_card_args: true });
  for (const next of answers) mockFetch.mockResolvedValueOnce(next);
  return newClient().client.runApprovalLoop(gateRequest);
}

describe("dharahilClient.runApprovalLoop — gate transport", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("DHARAHIL_GATE_TRANSPORT", "on");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("approves with the answer's args", async () => {
    const decision = await ask(allow("APPROVED"));

    expect(decision).toMatchObject({
      action: "APPROVED",
      approvedArgs: gateRequest.toolArgs,
      edited: false,
    });
    expect(gateCalls()).toHaveLength(1);
  });

  it("flags an edited approval", async () => {
    const edited = { ...gateRequest.toolArgs, body: "Changed" };

    const decision = await ask(allow("APPROVED", edited));

    expect(decision).toMatchObject({ approvedArgs: edited, edited: true });
  });

  it("does not call reordered keys an edit", async () => {
    const { to, body, tags } = gateRequest.toolArgs;

    const decision = await ask(allow("APPROVED", { tags, body, to }));

    expect(decision.edited).toBe(false);
  });

  it("calls a reordered list an edit", async () => {
    const decision = await ask(
      allow("APPROVED", { ...gateRequest.toolArgs, tags: ["b", "a"] }),
    );

    expect(decision.edited).toBe(true);
  });

  it.each([
    ["GRANTED", "APPROVED"],
    ["ALLOW", "AUTO_ALLOWED"],
  ])("maps allow %s to %s", async (status, action) => {
    expect((await ask(allow(status))).action).toBe(action);
  });

  it.each([
    ["REJECTED", "REJECTED"],
    ["DENY", "REJECTED"],
    ["EXPIRED", "EXPIRED"],
    ["APPROVED", "ERROR"],
    ["SOMETHING_NEW", "ERROR"],
  ])("maps deny %s to %s", async (status, action) => {
    const decision = await ask(deny(status, { reason: "why" }));

    expect(decision).toMatchObject({ action, reason: "why" });
  });

  it("carries the revision input", async () => {
    const decision = await ask(
      deny("REVISE_REQUESTED", { revise_input: "softer" }),
    );

    expect(decision).toMatchObject({
      action: "REVISE_REQUESTED",
      revise_input: "softer",
    });
  });

  it.each([
    allow("APPROVED", null),
    allow("APPROVED", "text"),
    allow("SOMETHING_NEW"),
    answer({ decision: "maybe", status: "APPROVED" }),
    answer({ decision: "pending", status: "APPROVED" }),
    answer({}),
  ])("fails closed on an unlisted answer %#", async (response) => {
    expect((await ask(response)).action).toBe("ERROR");
  });

  it("asks again with the same body while pending", async () => {
    const decision = await ask(pending(), allow("APPROVED"));

    expect(decision.action).toBe("APPROVED");
    const [first, second] = gateBodies();
    expect(gateCalls()).toHaveLength(2);
    expect(second).toEqual(first);
    expect(first.wait).toBe(50);
  });

  it("expires at the card's deadline, shortening the last wait", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-20T10:00:00Z") });
    health({ gate_card_args: true });
    mockFetch.mockImplementation(async () => {
      vi.advanceTimersByTime(15_000);
      return pending("req-1", "2026-12-20T10:00:35Z");
    });
    const onDeadline = vi.fn(async () => {});

    const decision = await newClient().client.runApprovalLoop({
      ...gateRequest,
      onDeadline,
    });

    expect(decision.action).toBe("EXPIRED");
    expect(gateBodies().map((body) => body.wait)).toEqual([50, 20, 5]);
    expect(onDeadline).toHaveBeenCalledOnce();
    expect(onDeadline).toHaveBeenCalledWith(Date.parse("2026-12-20T10:00:35Z"));
  });

  it("waits 75 minutes when the answer names no expiry", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-20T10:00:00Z") });
    health({ gate_card_args: true });
    mockFetch.mockImplementation(async () => {
      vi.advanceTimersByTime(25 * 60_000);
      return pending();
    });

    const decision = await newClient().client.runApprovalLoop(gateRequest);

    expect(decision.action).toBe("EXPIRED");
    expect(gateCalls()).toHaveLength(3);
  });

  it("stops when the request id changes", async () => {
    const decision = await ask(pending("req-1"), pending("req-2"));

    expect(decision.action).toBe("ERROR");
    expect(gateCalls()).toHaveLength(2);
  });

  it.each([429, 502, 503, 504])("retries after HTTP %s", async (status) => {
    const decision = await ask(httpError(status), allow("APPROVED"));

    expect(decision.action).toBe("APPROVED");
    expect(gateCalls()).toHaveLength(2);
  });

  it("retries an aborted call with a timeout on each try", async () => {
    health({ gate_card_args: true });
    mockFetch
      .mockRejectedValueOnce(new DOMException("aborted", "TimeoutError"))
      .mockResolvedValueOnce(allow("APPROVED"));
    const { client, sleep } = newClient();

    const decision = await client.runApprovalLoop(gateRequest);

    expect(decision.action).toBe("APPROVED");
    expect(sleep).toHaveBeenCalledWith(3000);
    expect(gateCalls()[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it("gives up after 6 transient errors in a row", async () => {
    const decision = await ask(...new Array(6).fill(httpError(502)));

    expect(decision.action).toBe("ERROR");
    expect(gateCalls()).toHaveLength(6);
  });

  it("counts transient errors in a row only", async () => {
    const five = new Array(5).fill(httpError(502));

    const decision = await ask(...five, pending(), ...five, allow("APPROVED"));

    expect(decision.action).toBe("APPROVED");
  });

  it.each([
    201, 400, 401, 403, 404, 409, 413, 422, 500,
  ])("fails on HTTP %s without retrying", async (status) => {
    const decision = await ask(httpError(status));

    expect(decision.action).toBe("ERROR");
    expect(decision.reason).not.toContain("secret");
    expect(gateCalls()).toHaveLength(1);
  });

  it("fails on bad JSON without quoting it", async () => {
    const decision = await ask({
      ok: true,
      status: 200,
      text: () => Promise.resolve("secret-not-json"),
    });

    expect(decision.action).toBe("ERROR");
    expect(decision.reason).not.toContain("secret");
  });

  it("sends the masked card args and tags, and nothing of the old API", async () => {
    await ask(allow("APPROVED"));

    const [body] = gateBodies();
    expect(body).toEqual({
      run_id: "run-1",
      tool_name: "send_email",
      tool_args: gateRequest.toolArgs,
      tool_args_redacted: { ...gateRequest.cardArgs, tags: "***" },
      context_summary: "Send reply",
      agent_id: "test",
      risk_level: "MEDIUM",
      tags: ["email", "redacted", "masked"],
      metadata: {},
      wait: 50,
    });
  });

  it("hides the args a partial card view does not list", async () => {
    health({ gate_card_args: true });
    mockFetch.mockResolvedValueOnce(allow("APPROVED"));

    await newClient().client.runApprovalLoop({
      ...gateRequest,
      cardArgs: { to: "so***@example.com" },
    });

    expect(gateBodies()[0].tool_args_redacted).toEqual({
      to: "so***@example.com",
      body: "***",
      tags: "***",
    });
  });

  it("sends the gate run_id, and the old transport keeps run_id", async () => {
    const request = {
      ...gateRequest,
      context: { ...gateRequest.context, gateRunId: "gate-run-1" },
    };
    health({ gate_card_args: true });
    mockFetch.mockResolvedValueOnce(allow("APPROVED"));
    await newClient().client.runApprovalLoop(request);
    expect(gateBodies()[0].run_id).toBe("gate-run-1");

    mockFetch.mockReset();
    vi.stubEnv("DHARAHIL_GATE_TRANSPORT", "off");
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ action: "ALLOW" }),
    });
    await newClient().client.runApprovalLoop(request);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).run_id).toBe("run-1");
  });

  it("hides every value when the caller has no card args", async () => {
    health({ gate_card_args: true });
    mockFetch.mockResolvedValueOnce(allow("APPROVED"));
    const { cardArgs: _cardArgs, ...request } = gateRequest;

    await newClient().client.runApprovalLoop(request);

    const [body] = gateBodies();
    expect(body.tool_args_redacted).toEqual({
      to: "***REDACTED***",
      body: "***REDACTED***",
      tags: ["***REDACTED***", "***REDACTED***"],
    });
    expect(body.tags).toEqual(["email", "redacted"]);
  });

  it("never logs the answer's args or receipt", async () => {
    const output: unknown[] = [];
    for (const method of ["log", "info", "warn", "error", "debug", "trace"])
      vi.spyOn(console, method as "log").mockImplementation((...args) => {
        output.push(args);
      });

    await ask(
      answer({
        decision: "allow",
        status: "APPROVED",
        request_id: "req-1",
        tool_args: { body: "sentinel-args" },
        receipt: "sentinel-receipt",
      }),
    );

    const logged = JSON.stringify(output);
    expect(logged).toContain("gate answered");
    expect(logged).not.toContain("sentinel");
  });
});

describe("dharahilClient.runApprovalLoop — which transport", () => {
  const oldAnswer = {
    ok: true,
    status: 200,
    json: () => Promise.resolve({ action: "ALLOW" }),
  };
  const urls = () => mockFetch.mock.calls.map(([url]) => url);

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("DHARAHIL_GATE_TRANSPORT", "on");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it.each([
    "",
    "off",
  ])("uses the old transport, with no health check, when the switch is %j", async (value) => {
    vi.stubEnv("DHARAHIL_GATE_TRANSPORT", value);
    mockFetch.mockResolvedValue(oldAnswer);

    await newClient().client.runApprovalLoop(gateRequest);

    expect(urls()).toEqual(["http://gateway.local/v1/requests"]);
  });

  it.each([
    ["no flag", () => Promise.resolve({ ok: true, json: async () => ({}) })],
    [
      "a string flag",
      () =>
        Promise.resolve({
          ok: true,
          json: async () => ({ gate_card_args: "true" }),
        }),
    ],
    [
      "a null body",
      () => Promise.resolve({ ok: true, json: async () => null }),
    ],
    [
      "an error status",
      () =>
        Promise.resolve({
          ok: false,
          json: async () => ({ gate_card_args: true }),
        }),
    ],
    [
      "bad JSON",
      () =>
        Promise.resolve({
          ok: true,
          json: () => Promise.reject(new SyntaxError("bad")),
        }),
    ],
    [
      "a timeout",
      () => Promise.reject(new DOMException("slow", "TimeoutError")),
    ],
  ])("uses the old transport on %s", async (_name, healthz) => {
    mockFetch.mockImplementationOnce(healthz).mockResolvedValue(oldAnswer);

    const decision = await newClient().client.runApprovalLoop(gateRequest);

    expect(decision.action).toBe("ALLOW");
    expect(urls()).toEqual([
      "http://gateway.local/healthz",
      "http://gateway.local/v1/requests",
    ]);
  });

  it("checks the capability again only after 5 minutes", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-20T10:00:00Z") });
    mockFetch.mockImplementation(async (url: string) =>
      url.endsWith("/healthz")
        ? { ok: true, json: async () => ({ gate_card_args: true }) }
        : allow("APPROVED"),
    );
    const { client } = newClient();
    const healthChecks = () =>
      urls().filter((url) => url.endsWith("/healthz")).length;

    await client.runApprovalLoop(gateRequest);
    await client.runApprovalLoop(gateRequest);
    expect(healthChecks()).toBe(1);

    vi.advanceTimersByTime(5 * 60_000);
    await client.runApprovalLoop(gateRequest);
    expect(healthChecks()).toBe(2);
  });
});
