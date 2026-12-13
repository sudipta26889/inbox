import { createHash, randomBytes } from "node:crypto";
import { redis } from "@/utils/redis";

export const ATTACHMENT_LINK_TTL_SECONDS = 60 * 60;

type AttachmentLink = {
  /** Caller user id, whose access is re-checked at download. */
  userId: string;
  emailAccountId: string;
  messageId: string;
  attachmentId: string;
  filename?: string;
  mimeType?: string;
};

/** The token is the credential for the download URL; only its hash is stored. */
export async function createAttachmentLink(
  link: AttachmentLink,
): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await redis.set(getLinkKey(token), link, { ex: ATTACHMENT_LINK_TTL_SECONDS });
  return token;
}

export function readAttachmentLink(token: string) {
  return redis.get<AttachmentLink>(getLinkKey(token));
}

export function revokeAttachmentLink(token: string) {
  return redis.del(getLinkKey(token));
}

function getLinkKey(token: string) {
  return `mcp-attachment-link:${createHash("sha256").update(token).digest("hex")}`;
}
