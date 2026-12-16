import type { gmail_v1 } from "@googleapis/gmail";
import { describe, expect, it, vi } from "vitest";
import {
  getGmailAttachmentStream,
  getGmailMessageAttachments,
  listGmailAttachmentParts,
  readGmailAttachmentParts,
} from "./attachment";
import { buildMailMessage } from "./mail";

vi.mock("server-only", () => ({}));

const emptyFile: gmail_v1.Schema$MessagePart = {
  partId: "1",
  mimeType: "text/plain",
  filename: "empty.txt",
  headers: [{ name: "Content-Disposition", value: "attachment" }],
  body: { size: 0 },
};
// Gmail unpacks an attached email into parts and keeps no bytes of its own.
const attachedEmail: gmail_v1.Schema$MessagePart = {
  partId: "2",
  mimeType: "message/rfc822",
  filename: "original.eml",
  body: { size: 0 },
  parts: [
    { partId: "2.0", mimeType: "text/plain", body: { data: "aGk", size: 2 } },
  ],
};

describe("Gmail parts without bytes", () => {
  it("reads an empty file as an empty file", async () => {
    const gmail = fakeGmail([emptyFile]);

    const [attachment] = await getGmailMessageAttachments(
      gmail,
      "m",
      payload([emptyFile]),
    );
    const stream = await getGmailAttachmentStream(gmail, "m", "gmail-part:1");

    expect(attachment.content).toEqual(Buffer.alloc(0));
    expect(await new Response(stream).text()).toBe("");
  });

  it("lists an attached email without bytes as unopenable", () => {
    const [{ attachment }] = listGmailAttachmentParts(
      "m",
      payload([attachedEmail]),
    );

    expect(attachment.unopenable).toBe("item");
  });

  it("leaves it out of a forward, never sending an empty file instead", async () => {
    const parts = [attachedEmail, emptyFile];

    const attachments = await getGmailMessageAttachments(
      fakeGmail(parts),
      "m",
      payload(parts),
    );

    expect(attachments.map((file) => file.filename)).toEqual(["empty.txt"]);
  });

  // A draft rewrite must not silently drop it.
  it("still refuses to rebuild a message around it", async () => {
    await expect(
      readGmailAttachmentParts(
        fakeGmail([attachedEmail]),
        listGmailAttachmentParts("m", payload([attachedEmail])),
      ),
    ).rejects.toThrow("no longer exists");
  });
});

describe("Content-ID on rebuilt files", () => {
  it("keeps an attachment in multipart/mixed and only an inline image related", async () => {
    const parts = [
      filePart("1", "report.pdf", "application/pdf", "attachment", "<doc@x>"),
      filePart("2", "logo.png", "image/png", "inline", "<logo@x>"),
    ];
    const attachments = await getGmailMessageAttachments(
      fakeGmail(parts),
      "m",
      payload(parts),
    );

    const mime = (
      await buildMailMessage({
        to: "a@example.com",
        html: '<img src="cid:logo@x">',
        attachments,
      })
    ).toString();

    const related = mime.indexOf("Content-Type: multipart/related");
    const relatedEnd = mime.indexOf(
      `--${boundaryAfter(mime, related)}--`,
      related,
    );
    const logo = mime.indexOf("Content-ID: <logo@x>");
    const pdf = mime.indexOf("Content-ID: <doc@x>");
    expect(mime).toMatch(/^Content-Type: multipart\/mixed/m);
    expect(logo).toBeGreaterThan(related);
    expect(logo).toBeLessThan(relatedEnd);
    expect(pdf).toBeGreaterThan(relatedEnd);
  });
});

function boundaryAfter(mime: string, index: number) {
  return mime.slice(index).match(/boundary="([^"]+)"/)?.[1];
}

function filePart(
  partId: string,
  filename: string,
  mimeType: string,
  disposition: string,
  contentId: string,
): gmail_v1.Schema$MessagePart {
  return {
    partId,
    filename,
    mimeType,
    headers: [
      { name: "Content-Disposition", value: disposition },
      { name: "Content-ID", value: contentId },
    ],
    body: { data: Buffer.from(filename).toString("base64url") },
  };
}

function payload(
  parts: gmail_v1.Schema$MessagePart[],
): gmail_v1.Schema$MessagePart {
  return { mimeType: "multipart/mixed", parts };
}

function fakeGmail(parts: gmail_v1.Schema$MessagePart[]) {
  return {
    users: {
      messages: { get: async () => ({ data: { payload: payload(parts) } }) },
    },
  } as unknown as gmail_v1.Gmail;
}
