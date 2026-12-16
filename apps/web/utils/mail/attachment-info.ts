import { createHash } from "node:crypto";
import type { Attachment } from "nodemailer/lib/mailer";
import type { DraftAttachment } from "@/utils/email/types";
import { SafeError } from "@/utils/error";
import { type SendEmailBody, toMailerAttachments } from "@/utils/types/mail";

/** A file an approval card names, is bound to, and lets the reviewer open. */
export type AttachmentInfo = {
  filename: string;
  size?: number;
  sha256?: string;
  inline?: boolean;
  /** Reads the bytes, to hash them and to show them. Never leaves the process. */
  load?: () => Promise<Buffer>;
  /** Read from the mailbox, so counted against the read limit. */
  mailbox?: boolean;
  /** From the magic bytes, set when the file is hashed. */
  detectedType?: string;
  /** Outlook item and reference attachments have no bytes to hash or show. */
  unopenable?: { id: string; type: "item" | "reference" };
};

export const MAX_MAILBOX_BYTES = 25 * 1024 * 1024;

export class AttachmentsTooLargeError extends SafeError {
  constructor() {
    super(
      "Email not sent: its attachments are over 25 MB in total, too large to check for approval.",
    );
  }
}

/** The bytes nodemailer would send for an in-memory attachment. */
export function attachmentBytes({
  content,
  encoding,
  raw,
}: Attachment): Buffer {
  if (raw === undefined && Buffer.isBuffer(content)) return content;
  if (raw === undefined && typeof content === "string")
    return Buffer.from(content, (encoding ?? "utf8") as BufferEncoding);
  throw new SafeError(
    "Email not sent: one of its attachments could not be read.",
  );
}

export function mailerAttachmentInfo(
  attachments: Attachment[] | undefined,
): AttachmentInfo[] {
  return (attachments ?? []).map((attachment) => ({
    filename:
      (typeof attachment.filename === "string" && attachment.filename) ||
      "attachment",
    ...((attachment.contentDisposition === "inline" ||
      (attachment.cid && attachment.contentDisposition !== "attachment")) && {
      inline: true,
    }),
    load: async () => attachmentBytes(attachment),
  }));
}

export function payloadAttachments(email: SendEmailBody): AttachmentInfo[] {
  return mailerAttachmentInfo(toMailerAttachments(email.attachments));
}

/** Files of a mailbox draft or message, as the provider's lister reports them. */
export function mailboxAttachmentInfo(
  files: DraftAttachment[],
  openStream: (
    messageId: string,
    attachmentId: string,
  ) => Promise<ReadableStream<Uint8Array>>,
): AttachmentInfo[] {
  return files.map((file) => ({
    filename: file.filename,
    size: file.size,
    ...(file.disposition === "inline" && { inline: true }),
    ...(file.unopenable
      ? { unopenable: { id: file.id, type: file.unopenable } }
      : {
          mailbox: true,
          load: async () =>
            readCapped(
              await openStream(file.messageId, file.providerAttachmentId),
            ),
        }),
  }));
}

/** Fills in the hash, size and type of files that don't have them yet. */
export async function hashAttachments(files: AttachmentInfo[]) {
  const hashed: AttachmentInfo[] = [];
  let mailboxBytes = 0;
  // One at a time, so only one file is held in memory.
  for (const file of files) {
    let next = file;
    if (file.load && !file.sha256) {
      const bytes = await file.load();
      next = {
        ...file,
        size: bytes.length,
        sha256: sha256(bytes),
        detectedType: detectFileType(bytes),
      };
    }
    if (next.mailbox) mailboxBytes += next.size ?? 0;
    if (mailboxBytes > MAX_MAILBOX_BYTES) throw new AttachmentsTooLargeError();
    hashed.push(next);
  }
  return hashed;
}

export function sha256(bytes: Buffer | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** A name from a sender, without characters that reorder or hide text. */
export function printableName(name: string) {
  return name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "\uFFFD");
}

/** The only types a browser may render. Read from the bytes, never declared. */
export function detectFileType(bytes: Buffer) {
  const start = bytes.subarray(0, 12).toString("latin1");
  if (start.startsWith("%PDF-")) return "application/pdf";
  if (start.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (start.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (start.startsWith("GIF87a") || start.startsWith("GIF89a"))
    return "image/gif";
  if (start.startsWith("RIFF") && start.slice(8) === "WEBP")
    return "image/webp";
}

async function readCapped(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.length;
    if (size > MAX_MAILBOX_BYTES) {
      await reader.cancel();
      throw new AttachmentsTooLargeError();
    }
    chunks.push(value);
  }
}
