import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { auth } from "@/utils/auth";
import { holdApprovalFiles } from "@/utils/mail/approval-attachments";
import { hashAttachments } from "@/utils/mail/attachment-info";
import { GET } from "./route";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/auth", () => ({ auth: vi.fn() }));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn(),
}));

let release: (() => void) | undefined;

describe("GET /api/approval-files/[viewId]/[index]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue({ user: { id: "user-1" } } as never);
    prisma.emailAccount.findFirst.mockResolvedValue({ id: "account" } as never);
  });

  afterEach(() => release?.());

  it.each([
    ["report.pdf", "%PDF-1.7", "application/pdf"],
    ["photo.png", "\x89PNG\r\n\x1a\n", "image/png"],
  ])("shows a real %s in the browser", async (name, bytes, type) => {
    await hold(name, Buffer.from(bytes, "latin1"));

    const response = await get("0");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(type);
    expect(response.headers.get("content-disposition")).toBe(
      `inline; filename*=UTF-8''${name}`,
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it.each([
    "<html><script>alert(1)</script>",
    "<svg xmlns='http://www.w3.org/2000/svg'/>",
  ])("only downloads %j named .pdf", async (bytes) => {
    await hold("report.pdf", Buffer.from(bytes));

    const response = await get("0");

    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("content-disposition")).toMatch(/^attachment;/);
  });

  it("neutralises control and bidirectional characters in the name", async () => {
    await hold("invoice‮fdp.exe\r\n", Buffer.from("MZ"));

    const response = await get("0");

    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename*=UTF-8''invoice%EF%BF%BDfdp.exe%EF%BF%BD%EF%BF%BD",
    );
  });

  it("gives no file details without a session", async () => {
    await hold("report.pdf", Buffer.from("%PDF-"));
    vi.mocked(auth).mockResolvedValue(null);

    const response = await get("0");

    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain("report");
  });

  it("answers another user, an unknown id and a finished send alike", async () => {
    await hold("report.pdf", Buffer.from("%PDF-"));
    const unknown = await get("0", "unknown");
    const outOfRange = await get("1");
    prisma.emailAccount.findFirst.mockResolvedValue(null);
    const otherUser = await get("0");
    release?.();
    const finished = await get("0");

    const answers = await Promise.all(
      [unknown, outOfRange, otherUser, finished].map(async (response) => [
        response.status,
        await response.text(),
      ]),
    );
    expect(answers[0][0]).toBe(404);
    expect(new Set(answers.map((answer) => answer.join())).size).toBe(1);
  });

  it("refuses other bytes than the approval is bound to", async () => {
    let content = "%PDF-1";
    await hold("report.pdf", async () => Buffer.from(content));
    content = "%PDF-2";

    const response = await get("0");

    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain("%PDF");
  });

  it("answers 502 when the file can't be read", async () => {
    let fail = false;
    await hold("report.pdf", async () => {
      if (fail) throw new Error("report.pdf is gone");
      return Buffer.from("%PDF-");
    });
    fail = true;

    expect((await get("0")).status).toBe(502);
  });
});

async function hold(
  filename: string,
  content: Buffer | (() => Promise<Buffer>),
) {
  const load = Buffer.isBuffer(content) ? async () => content : content;
  release = holdApprovalFiles("view", {
    emailAccountId: "account",
    to: "a@example.com",
    files: await hashAttachments([{ filename, load }]),
  });
}

function get(index: string, viewId = "view") {
  return GET(
    new NextRequest(`https://inbox.test/api/approval-files/${viewId}/${index}`),
    { params: Promise.resolve({ viewId, index }) },
  );
}
