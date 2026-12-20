import { splitRecipientList } from "@/utils/email";

/**
 * The partly hidden view of a send that approval cards in Slack and Telegram
 * show. The full values stay on the dashboard.
 */

const CARD_TEXT_MAX_CHARS = 60;

/** "Name <adam@example.com>" -> "ad***@example.com"; "***" when unreadable. */
export function maskAddress(value: string) {
  const address = (value.match(/<([^<>]*)>\s*$/)?.[1] ?? value).trim();
  const at = address.lastIndexOf("@");
  if (at < 1 || at === address.length - 1 || /\s/.test(address)) return "***";
  const local = Array.from(address.slice(0, at));
  const shown = local.slice(0, local.length === 1 ? 1 : 2).join("");
  return `${shown}***${address.slice(at)}`;
}

/** A comma-separated recipient list, masked, with its count when over one. */
export function maskRecipients(list: string | undefined) {
  const recipients = splitRecipientList(list ?? "").map(maskAddress);
  if (!recipients.length) return;
  if (recipients.length === 1) return recipients[0];
  return `${recipients.length} recipients: ${recipients.join(", ")}`;
}

/** "invoice-2026.pdf" -> "inv***.pdf". */
export function maskFilename(filename: string) {
  // Only a short alphanumeric tail counts as an extension, so free text after
  // a dot is never shown.
  const extension = filename.match(/.(\.[A-Za-z0-9]{1,8})$/)?.[1] ?? "";
  const stem = filename.slice(0, filename.length - extension.length);
  return `${Array.from(stem).slice(0, 3).join("")}***${extension}`;
}

/** Card view of the send-approval tool args. Undefined fields are left out. */
export function emailCardArgs(toolArgs: Record<string, unknown>) {
  const card: Record<string, string> = {};
  for (const [key, value] of Object.entries(toolArgs)) {
    if (value === undefined || value === null) continue;
    const shown = cardValue(key, value);
    if (shown !== undefined) card[key] = shown;
  }
  return card;
}

// An allowlist: a field added to the tool args later is hidden until it is
// listed here.
function cardValue(key: string, value: unknown) {
  const text = typeof value === "string" ? value : "";
  switch (key) {
    case "from":
    case "mailbox":
    case "to":
    case "cc":
    case "bcc":
    case "replyTo":
      return maskRecipients(text);
    case "subject":
      return cutCardText(text);
    case "body":
    case "signature":
    case "quoted_history":
    case "notices":
      return `${Array.from(text).length} characters`;
    case "attachments":
    case "forwardedAttachments":
      return maskAttachments(value as { filename: string }[]);
    case "isReply":
      return value ? "yes — reply in an existing thread" : "no";
    case "sendAt":
    // An identifier behind sign-in, and useless to the reviewer if hidden.
    case "attachments_link":
      return text;
    default:
      return "***";
  }
}

/** A name or subject, short enough for a card. */
export function cutCardText(text: string) {
  const characters = Array.from(text);
  if (characters.length <= CARD_TEXT_MAX_CHARS) return text;
  return `${characters.slice(0, CARD_TEXT_MAX_CHARS).join("")}…`;
}

function maskAttachments(files: { filename: string }[]) {
  const names = files.map((file) => maskFilename(file.filename)).join(", ");
  return `${files.length} attachment${files.length === 1 ? "" : "s"}: ${names}`;
}
