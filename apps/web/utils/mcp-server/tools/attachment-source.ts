import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import { z } from "zod";
import { env } from "@/env";
import {
  attachmentFilenameSchema,
  attachmentMimeTypeSchema,
} from "@/utils/actions/draft-attachments.validation";
import { createScopedLogger } from "@/utils/logger";
import { safeAllowlistedHostFetch } from "@/utils/mcp/safe-fetch";

const logger = createScopedLogger("mcp-attachment-source");

const DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const MB = 1024 * 1024;

// Right-to-left and isolate marks can make "fdp.exe" read as "exe.pdf" on the
// approval card. Only MCP input is held to this; the composer's rule is unchanged.
const BIDI_CONTROL = /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/u;

const attachmentInputSchema = z
  .object({
    filename: attachmentFilenameSchema.refine(
      (value) => !BIDI_CONTROL.test(value),
      { message: "Filename must not contain control characters." },
    ),
    // A multipart type would hide the file from the send_draft card.
    contentType: attachmentMimeTypeSchema
      .refine((value) => !isMultipart(value), {
        message: "Content type must not be multipart/*.",
      })
      .optional(),
    content: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
  })
  .refine((item) => (item.content === undefined) !== (item.url === undefined), {
    message: "Give exactly one of 'content' (base64) or 'url'.",
  });

export type McpAttachmentInput = z.infer<typeof attachmentInputSchema>;

export type ResolvedMcpAttachment = {
  filename: string;
  contentType: string;
  content: Buffer;
};

/** Files already on a draft, which count against the same limits. */
type KeptFiles = { count: number; bytes: number };

export function parseMcpAttachments(input: unknown): McpAttachmentInput[] {
  if (input === undefined || input === null) return [];
  const parsed = z.array(attachmentInputSchema).safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const index = typeof issue.path[0] === "number" ? issue.path[0] + 1 : null;
    throw new Error(
      `Invalid attachment${index ? ` #${index}` : "s"}: ${issue.message}`,
    );
  }
  return parsed.data;
}

/**
 * Turn attachment inputs into bytes. Nothing touches a mailbox or approval card
 * until every file has been read and checked, so one bad file fails the call.
 */
export async function resolveMcpAttachments(
  inputs: McpAttachmentInput[],
  kept: KeptFiles = { count: 0, bytes: 0 },
): Promise<ResolvedMcpAttachment[]> {
  // Removing files from a draft that is already over the limits is allowed.
  if (inputs.length === 0) return [];

  if (kept.count + inputs.length > EMAIL_ATTACHMENT_LIMITS.maxFiles) {
    throw new Error(
      `Attach at most ${EMAIL_ATTACHMENT_LIMITS.maxFiles} files per email.`,
    );
  }

  // Inline content is cheap to check, so do it before any download starts.
  let total = kept.bytes;
  for (const input of inputs) {
    if (input.content === undefined) continue;
    total += assertBase64Size(input.filename, input.content);
  }
  assertTotal(total);

  const resolved: ResolvedMcpAttachment[] = [];
  // Every inline file is already counted, so a download only gets what is left.
  let used = total;
  for (const input of inputs) {
    if (input.content !== undefined) {
      const content = Buffer.from(stripWhitespace(input.content), "base64");
      resolved.push(toResolved(input, content, input.contentType));
      continue;
    }

    const downloaded = await downloadAttachment(input.url as string, {
      filename: input.filename,
      maxBytes: Math.min(
        EMAIL_ATTACHMENT_LIMITS.maxFileBytes,
        EMAIL_ATTACHMENT_LIMITS.maxTotalBytes - used,
      ),
    });
    used += downloaded.content.length;
    resolved.push(
      toResolved(
        input,
        downloaded.content,
        input.contentType ?? downloaded.contentType,
      ),
    );
  }

  return resolved;
}

function toResolved(
  input: McpAttachmentInput,
  content: Buffer,
  contentType?: string,
): ResolvedMcpAttachment {
  if (content.length === 0) {
    throw new Error(`Attachment "${input.filename}" is empty.`);
  }
  return {
    filename: input.filename,
    contentType: contentType ?? "application/octet-stream",
    content,
  };
}

function stripWhitespace(value: string) {
  return value.replace(/\s+/g, "");
}

function assertBase64Size(filename: string, content: string) {
  const clean = stripWhitespace(content);
  if (!clean || clean.length % 4 !== 0 || !BASE64.test(clean)) {
    throw new Error(`Attachment "${filename}" is not valid base64.`);
  }
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const size = (clean.length / 4) * 3 - padding;
  assertFileSize(filename, size);
  return size;
}

function assertFileSize(filename: string, size: number) {
  if (size > EMAIL_ATTACHMENT_LIMITS.maxFileBytes) {
    throw new Error(
      `Attachment "${filename}" is larger than ${EMAIL_ATTACHMENT_LIMITS.maxFileBytes / MB} MB.`,
    );
  }
}

function assertTotal(total: number) {
  if (total > EMAIL_ATTACHMENT_LIMITS.maxTotalBytes) {
    throw new Error(
      `Attachments must total ${EMAIL_ATTACHMENT_LIMITS.maxTotalBytes / MB} MB or less.`,
    );
  }
}

class TooLargeError extends Error {}

async function downloadAttachment(
  url: string,
  { filename, maxBytes }: { filename: string; maxBytes: number },
): Promise<{ content: Buffer; contentType?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () =>
      reject(new Error("timed out")),
    );
  });
  aborted.catch(() => {});

  let host = safeHost(url);
  try {
    const response = await followRedirects(url, controller.signal, aborted);
    host = response.host;
    return await readBody(response.response, {
      filename,
      maxBytes,
      aborted,
    });
  } catch (error) {
    if (error instanceof TooLargeError) {
      throw new Error(
        maxBytes < EMAIL_ATTACHMENT_LIMITS.maxFileBytes
          ? `Attachments must total ${EMAIL_ATTACHMENT_LIMITS.maxTotalBytes / MB} MB or less.`
          : `Attachment "${filename}" is larger than ${EMAIL_ATTACHMENT_LIMITS.maxFileBytes / MB} MB.`,
      );
    }
    if (error instanceof AttachmentUrlError) {
      throw new Error(error.message);
    }
    // Never forward the raw error: its message or cause can carry the URL.
    const reason = describeFailure(error);
    logger.warn("Attachment download failed", { host, reason });
    throw new Error(
      `Could not download attachment "${filename}" from ${host}: ${reason}.`,
    );
  } finally {
    clearTimeout(timer);
  }
}

class AttachmentUrlError extends Error {}

async function followRedirects(
  startUrl: string,
  signal: AbortSignal,
  aborted: Promise<never>,
) {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = assertAllowedUrl(current);
    const host = parsed.host;
    // The parsed form is what was checked, so it is what gets requested.
    const response = await Promise.race([
      safeAllowlistedHostFetch(parsed.toString(), { signal }),
      aborted,
    ]);

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) {
        throw new AttachmentUrlError(
          `${host} redirected without saying where.`,
        );
      }
      if (hop === MAX_REDIRECTS) {
        throw new AttachmentUrlError(`${host} redirected too many times.`);
      }
      try {
        current = new URL(location, current).toString();
      } catch {
        throw new AttachmentUrlError(`${host} sent an invalid redirect.`);
      }
      continue;
    }

    return { response, host };
  }
  throw new AttachmentUrlError("Too many redirects.");
}

async function readBody(
  response: Response,
  {
    filename,
    maxBytes,
    aborted,
  }: { filename: string; maxBytes: number; aborted: Promise<never> },
) {
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new AttachmentUrlError(
      `Could not download attachment "${filename}": the server answered ${response.status}.`,
    );
  }

  const mediaType = response.headers
    .get("content-type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  if (mediaType === "text/html" && !/\.html?$/i.test(filename)) {
    await response.body?.cancel().catch(() => {});
    throw new AttachmentUrlError(
      `The URL for "${filename}" returned a web page (probably a sign-in page), not a file.`,
    );
  }

  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new TooLargeError();
  }

  const reader = response.body?.getReader();
  if (!reader) throw new AttachmentUrlError(`"${filename}" had no content.`);

  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new TooLargeError();
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }

  if (size === 0) {
    throw new AttachmentUrlError(`Attachment "${filename}" is empty.`);
  }

  return {
    content: Buffer.concat(chunks),
    contentType: validMediaType(mediaType),
  };
}

function validMediaType(mediaType?: string) {
  return mediaType &&
    !isMultipart(mediaType) &&
    attachmentMimeTypeSchema.safeParse(mediaType).success
    ? mediaType
    : undefined;
}

function isMultipart(mediaType: string) {
  return mediaType.trim().toLowerCase().startsWith("multipart/");
}

/** The allowlist is checked here, before any DNS lookup or connection. */
function assertAllowedUrl(raw: string) {
  const allowed = parseAllowedHosts(env.MCP_ATTACHMENT_URL_HOSTS);
  if (allowed.size === 0) {
    throw new AttachmentUrlError(
      "URL attachments are not enabled on this server. Pass the file as base64 'content' instead.",
    );
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AttachmentUrlError("Attachment URL is not a valid URL.");
  }

  if (url.protocol !== "https:") {
    throw new AttachmentUrlError(
      `Attachment URLs must use https (host ${url.host}).`,
    );
  }
  if (url.username || url.password) {
    throw new AttachmentUrlError(
      `Attachment URLs must not contain a username or password (host ${url.host}).`,
    );
  }
  if (!allowed.has(url.host.toLowerCase())) {
    throw new AttachmentUrlError(
      `Attachment host "${url.host}" is not on this server's allowed list.`,
    );
  }
  return url;
}

/** `host` means port 443 only (URL.host drops :443), `host:port` that port. */
function parseAllowedHosts(raw: string | undefined) {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((entry) => entry.trim().toLowerCase().replace(/:443$/, ""))
      .filter(Boolean),
  );
}

function describeFailure(error: unknown) {
  if (
    error instanceof Error &&
    (error.message === "timed out" || error.name === "AbortError")
  ) {
    return "timed out";
  }
  const code = (error as { cause?: { code?: unknown } })?.cause?.code;
  return typeof code === "string" && /^[A-Z_0-9]+$/.test(code)
    ? `connection failed (${code})`
    : "connection failed";
}

function safeHost(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return "the server";
  }
}
