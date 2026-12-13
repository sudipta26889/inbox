import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { readAttachmentLink } from "@/utils/redis/attachment-link";
import { GET } from "./route";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/redis/attachment-link", () => ({
  readAttachmentLink: vi.fn(),
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn(),
}));

const gmailAttachmentsGet = vi.fn();
vi.mock("@/utils/email-account-client", () => ({
  getGmailClientForEmail: vi.fn(async () => ({
    users: { messages: { attachments: { get: gmailAttachmentsGet } } },
  })),
}));

const link = {
  userId: "user-1",
  emailAccountId: "account-1",
  messageId: "msg-1",
  attachmentId: "att-1",
  filename: "résumé (1).pdf",
  mimeType: "application/pdf",
};

describe("GET /api/mcp-attachment/[token]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.emailAccount.findFirst.mockResolvedValue({
      account: { provider: "google" },
    } as never);
    gmailAttachmentsGet.mockResolvedValue({
      data: { data: Buffer.from("pdf bytes").toString("base64url") },
    });
  });

  it("serves the bytes for a known token", async () => {
    vi.mocked(readAttachmentLink).mockResolvedValue(link);

    const response = await get("known-token");

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("pdf bytes");
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toBe(
      "attachment; filename*=UTF-8''r%C3%A9sum%C3%A9%20%281%29.pdf",
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("answers 404 to an unknown or expired token without reading anything", async () => {
    vi.mocked(readAttachmentLink).mockResolvedValue(null);

    const response = await get("gone-token");

    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(prisma.emailAccount.findFirst).not.toHaveBeenCalled();
    expect(gmailAttachmentsGet).not.toHaveBeenCalled();
  });

  it("refuses once the user has lost access to the account", async () => {
    vi.mocked(readAttachmentLink).mockResolvedValue(link);
    prisma.emailAccount.findFirst.mockResolvedValue(null);

    const response = await get("known-token");

    expect(response.status).toBe(404);
    expect(gmailAttachmentsGet).not.toHaveBeenCalled();
  });
});

function get(token: string) {
  return GET(new NextRequest(`http://localhost/api/mcp-attachment/${token}`), {
    params: Promise.resolve({ token }),
  });
}
