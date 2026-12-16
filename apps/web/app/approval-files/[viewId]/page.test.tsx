import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { auth } from "@/utils/auth";
import { holdApprovalFiles } from "@/utils/mail/approval-attachments";
import { hashAttachments } from "@/utils/mail/attachment-info";
import ApprovalFilesPage from "./page";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/auth", () => ({ auth: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`redirect:${url}`);
  }),
}));

const viewId = "a".repeat(64);
let release: (() => void) | undefined;

describe("approval files page", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue({ user: { id: "user-1" } } as never);
    prisma.emailAccount.findFirst.mockResolvedValue({ id: "account" } as never);
    release = holdApprovalFiles(viewId, {
      emailAccountId: "account",
      to: "to@example.com",
      subject: "Quarterly",
      files: await hashAttachments([
        { filename: "real.pdf", load: async () => Buffer.from("%PDF-1.7") },
        {
          filename: "fake‮.pdf",
          inline: true,
          load: async () => Buffer.from("<html>"),
        },
        { filename: "Meeting", unopenable: { id: "att", type: "item" } },
      ]),
    });
  });

  afterEach(() => release?.());

  it("shows the send and each file", async () => {
    const html = await render(viewId);

    expect(html).toContain("to@example.com");
    expect(html).toContain("Quarterly");
    expect(html).toContain("8 B · application/pdf");
    expect(html).toContain("6 B · unknown type · inline");
    expect(html).toContain("fake�.pdf");
    expect(html).toContain(`href="/api/approval-files/${viewId}/0"`);
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain(">Open</a>");
    expect(html).toContain(">Download</a>");
    expect(html).toContain("can&#x27;t be opened here");
    expect(html.match(/Warning:/g)).toHaveLength(1);
  });

  it("does not warn about a name without an extension", async () => {
    release?.();
    release = holdApprovalFiles(viewId, {
      emailAccountId: "account",
      to: "to@example.com",
      files: await hashAttachments([
        { filename: "attachment", load: async () => Buffer.from("%PDF-1.7") },
      ]),
    });

    expect(await render(viewId)).not.toContain("Warning:");
  });

  it("sends a signed-out visitor to log in and back", async () => {
    vi.mocked(auth).mockResolvedValue(null);

    await expect(render(viewId)).rejects.toThrow(
      `redirect:/login?next=%2Fapproval-files%2F${viewId}`,
    );
  });

  it("points a masked link to the dashboard", async () => {
    const html = await render("***REDACTED***");

    expect(html).toContain("approval dashboard");
    expect(html).not.toContain("real.pdf");
  });

  it("gives another user and an unknown id the same answer", async () => {
    const unknown = await render("b".repeat(64));
    prisma.emailAccount.findFirst.mockResolvedValue(null);
    const otherUser = await render(viewId);

    expect(otherUser).toBe(unknown);
    expect(otherUser).toContain("not waiting for approval any more");
  });
});

async function render(id: string) {
  return renderToStaticMarkup(
    await ApprovalFilesPage({ params: Promise.resolve({ viewId: id }) }),
  );
}
