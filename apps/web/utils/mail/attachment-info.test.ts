import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { DraftAttachment } from "@/utils/email/types";
import {
  attachmentBytes,
  detectFileType,
  hashAttachments,
  MAX_MAILBOX_BYTES,
  mailboxAttachmentInfo,
  mailerAttachmentInfo,
  payloadAttachments,
} from "./attachment-info";

const sha = (bytes: string | Buffer) =>
  createHash("sha256").update(bytes).digest("hex");

describe("attachmentBytes", () => {
  it("decodes strings by their encoding, UTF-8 when there is none", () => {
    const bytes = Buffer.from("résumé");

    expect(attachmentBytes({ content: bytes })).toBe(bytes);
    expect(
      attachmentBytes({
        content: bytes.toString("base64"),
        encoding: "base64",
      }),
    ).toEqual(bytes);
    // Looks like base64, but nothing says it is.
    expect(attachmentBytes({ content: "aGVsbG8=" }).toString()).toBe(
      "aGVsbG8=",
    );
  });

  it("refuses content it can't read as bytes", () => {
    expect(() => attachmentBytes({ content: Readable.from(["x"]) })).toThrow(
      "could not be read",
    );
    expect(() => attachmentBytes({ path: "/etc/hosts" })).toThrow(
      "could not be read",
    );
    expect(() => attachmentBytes({ content: "x", raw: "y" })).toThrow(
      "could not be read",
    );
  });
});

describe("hashAttachments", () => {
  it("hashes the bytes that are sent, and reads each file once", async () => {
    const [info] = await hashAttachments(
      payloadAttachments({
        to: "a@example.com",
        subject: "s",
        messageHtml: "",
        attachments: [
          {
            filename: "a.pdf",
            contentType: "application/pdf",
            content: Buffer.from("%PDF-1").toString("base64"),
          },
        ],
      }),
    );

    expect(info).toMatchObject({
      filename: "a.pdf",
      size: 6,
      sha256: sha("%PDF-1"),
      detectedType: "application/pdf",
    });
    const load = vi.spyOn(info, "load");
    await hashAttachments([info]);
    expect(load).not.toHaveBeenCalled();
  });

  it("names unnamed files and marks inline ones", () => {
    expect(
      mailerAttachmentInfo([
        { content: "x" },
        { content: "x", filename: "i.png", cid: "c1" },
      ]).map(({ filename, inline }) => ({ filename, inline })),
    ).toEqual([
      { filename: "attachment", inline: undefined },
      { filename: "i.png", inline: true },
    ]);
  });

  it("reads mailbox files one at a time, up to 25 MB in total", async () => {
    let open = 0;
    let most = 0;
    const openStream = vi.fn(async () => {
      most = Math.max(most, ++open);
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(Buffer.from("abc"));
          controller.close();
          open--;
        },
      });
    });

    const hashed = await hashAttachments(
      mailboxAttachmentInfo([file("a"), file("b")], openStream),
    );

    expect(hashed.map((info) => info.sha256)).toEqual([sha("abc"), sha("abc")]);
    expect(most).toBe(1);

    const half = Buffer.alloc(MAX_MAILBOX_BYTES / 2 + 1);
    await expect(
      hashAttachments(
        mailboxAttachmentInfo([file("a"), file("b")], async () =>
          new Blob([half]).stream(),
        ),
      ),
    ).rejects.toThrow("25 MB");
  });

  it("does not read Outlook files that have no bytes", async () => {
    const openStream = vi.fn();

    const [info] = await hashAttachments(
      mailboxAttachmentInfo(
        [{ ...file("item-1"), unopenable: "item" }],
        openStream,
      ),
    );

    expect(info.unopenable).toEqual({ id: "item-1", type: "item" });
    expect(info.load).toBeUndefined();
    expect(openStream).not.toHaveBeenCalled();
  });
});

describe("detectFileType", () => {
  it.each([
    ["%PDF-1.7", "application/pdf"],
    ["\x89PNG\r\n\x1a\n", "image/png"],
    ["\xff\xd8\xff\xe0", "image/jpeg"],
    ["GIF89a", "image/gif"],
    ["RIFF\x00\x00\x00\x00WEBPVP8 ", "image/webp"],
    ["<html><script></script>", undefined],
    ["<svg xmlns='x'/>", undefined],
  ])("reads the type of %j from its bytes", (bytes, type) => {
    expect(detectFileType(Buffer.from(bytes, "latin1"))).toBe(type);
  });
});

function file(id: string): DraftAttachment {
  return {
    id,
    filename: `${id}.bin`,
    mimeType: "application/octet-stream",
    size: 3,
    disposition: "attachment",
    messageId: "m-1",
    providerAttachmentId: id,
  };
}
