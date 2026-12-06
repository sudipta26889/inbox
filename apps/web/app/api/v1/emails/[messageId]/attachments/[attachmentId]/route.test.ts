import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { getGmailClientForEmail } from "@/utils/email-account-client";
import { GET } from "./route";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/env", async (importOriginal) => {
  const { env } = await importOriginal<typeof import("@/env")>();
  return {
    env: {
      ...env,
      NEXT_PUBLIC_EXTERNAL_API_ENABLED: true,
      API_KEY_SALT: "test-salt",
    },
  };
});
vi.mock("@/utils/email-account-client", () => ({
  getGmailClientForEmail: vi.fn(),
}));

const messagesGet = vi.fn();
const attachmentsGet = vi.fn();
const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]);

describe("GET /api/v1/emails/{messageId}/attachments/{attachmentId}", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useKeyFor("google");
    vi.mocked(getGmailClientForEmail).mockResolvedValue({
      users: {
        messages: { get: messagesGet, attachments: { get: attachmentsGet } },
      },
    } as never);
    messagesGet.mockResolvedValue({ data: message({}) });
    attachmentsGet.mockResolvedValue({
      data: { data: bytes.toString("base64url") },
    });
  });

  it("returns the raw bytes with download headers", async () => {
    const response = await call();

    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename=\"statement.pdf\"; filename*=UTF-8''statement.pdf",
    );
    expect(response.headers.get("content-length")).toBe(String(bytes.length));
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(getGmailClientForEmail).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "account-1" }),
    );
  });

  it("keeps a hostile name and type out of the headers", async () => {
    messagesGet.mockResolvedValue({
      data: message({
        filename: 'ré"su\r\nmé (1).pdf',
        mimeType: "text/html\r\nX-Evil: 1",
      }),
    });

    const response = await call();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/octet-stream",
    );
    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename=\"r_sum_ (1).pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%281%29.pdf",
    );
    expect(response.headers.get("x-evil")).toBeNull();
  });

  it("reads the key's own mailbox when no account is given", async () => {
    expect((await call()).status).toBe(200);

    expect(prisma.emailAccount.findFirst).not.toHaveBeenCalled();
    expect(getGmailClientForEmail).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "account-1" }),
    );
  });

  it("reads another mailbox the key's user can reach, owned or shared", async () => {
    prisma.emailAccount.findFirst.mockResolvedValue({
      id: "account-2",
      account: { provider: "google" },
    } as never);

    const response = await call({ account: "account-2" });

    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expect(prisma.emailAccount.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "account-2",
          OR: [
            { userId: "user-1" },
            { shares: { some: { userId: "user-1" } } },
          ],
        },
      }),
    );
    expect(getGmailClientForEmail).toHaveBeenCalledWith(
      expect.objectContaining({ emailAccountId: "account-2" }),
    );
  });

  it.each([
    "account-3",
    "",
  ])("refuses a mailbox the user cannot reach (%s) without opening any", async (account) => {
    prisma.emailAccount.findFirst.mockResolvedValue(null);

    const response = await call({ account });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        message: "Requested account is not linked to this API key's user",
      },
    });
    expect(getGmailClientForEmail).not.toHaveBeenCalled();
  });

  it("checks that the requested mailbox is Gmail, not the key's own", async () => {
    prisma.emailAccount.findFirst.mockResolvedValue({
      id: "account-2",
      account: { provider: "microsoft" },
    } as never);

    const response = await call({ account: "account-2" });

    expect(response.status).toBe(400);
    expect(getGmailClientForEmail).not.toHaveBeenCalled();
  });

  it("refuses a request with no API key", async () => {
    const response = await call({ apiKey: null });

    expect(response.status).toBe(401);
    expect(getGmailClientForEmail).not.toHaveBeenCalled();
  });

  it("refuses a key without the email read scope", async () => {
    useKeyFor("google", ["RULES_READ", "STATS_READ"]);

    const response = await call();

    expect(response.status).toBe(403);
    expect(getGmailClientForEmail).not.toHaveBeenCalled();
  });

  it("refuses a non-Gmail account", async () => {
    useKeyFor("microsoft");

    const response = await call();

    expect(response.status).toBe(400);
    expect(getGmailClientForEmail).not.toHaveBeenCalled();
  });

  it("answers 404 when the message does not exist", async () => {
    messagesGet.mockRejectedValue(
      gmailError(404, "Requested entity was not found."),
    );

    const response = await call();

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      error: "Attachment not found",
    });
    expect(attachmentsGet).not.toHaveBeenCalled();
  });

  it.each([
    [404, "Requested entity was not found."],
    [400, "Invalid attachment token"],
  ])("answers 404 when Gmail cannot find the attachment (%i)", async (status, text) => {
    attachmentsGet.mockRejectedValue(gmailError(status, text));

    expect((await call({ attachmentId: "unknown" })).status).toBe(404);
  });

  it("does not turn other Gmail failures into 404", async () => {
    attachmentsGet.mockRejectedValue(gmailError(400, "Bad Request"));

    expect((await call()).status).not.toBe(404);
  });

  it("refuses an oversized attachment before downloading it", async () => {
    messagesGet.mockResolvedValue({
      data: message({ size: 15 * 1024 * 1024 + 1 }),
    });

    const response = await call();

    expect(response.status).toBe(413);
    expect(attachmentsGet).not.toHaveBeenCalled();
  });

  it("checks the downloaded size when the advertised one was missing", async () => {
    attachmentsGet.mockResolvedValue({
      data: { data: Buffer.alloc(15 * 1024 * 1024 + 1).toString("base64url") },
    });

    expect((await call({ attachmentId: "rotated" })).status).toBe(413);
  });
});

function call({
  account,
  apiKey = "test-key",
  attachmentId = "att-1",
}: {
  account?: string;
  apiKey?: string | null;
  attachmentId?: string;
} = {}) {
  const url = new URL(
    `http://localhost/api/v1/emails/msg-1/attachments/${attachmentId}`,
  );
  if (account !== undefined) url.searchParams.set("account", account);
  return GET(
    new NextRequest(url, { headers: apiKey ? { "API-Key": apiKey } : {} }),
    { params: Promise.resolve({ messageId: "msg-1", attachmentId }) },
  );
}

function useKeyFor(provider: string, scopes = ["EMAILS_READ"]) {
  prisma.apiKey.findUnique.mockResolvedValue({
    id: "key-1",
    userId: "user-1",
    emailAccountId: "account-1",
    expiresAt: null,
    scopes,
    emailAccount: {
      id: "account-1",
      userId: "user-1",
      email: "owner@example.com",
      account: { id: "login-1", userId: "user-1", provider },
    },
  } as never);
  prisma.apiKey.update.mockResolvedValue({} as never);
}

function message({
  filename = "statement.pdf",
  mimeType = "application/pdf",
  size = bytes.length,
}) {
  return {
    id: "msg-1",
    threadId: "thread-1",
    payload: {
      mimeType: "multipart/mixed",
      headers: [{ name: "Subject", value: "Statement" }],
      parts: [
        {
          partId: "1",
          mimeType,
          filename,
          headers: [{ name: "Content-Disposition", value: "attachment" }],
          body: { attachmentId: "att-1", size },
        },
      ],
    },
  };
}

function gmailError(status: number, text: string) {
  return Object.assign(new Error(text), { code: status, status });
}
