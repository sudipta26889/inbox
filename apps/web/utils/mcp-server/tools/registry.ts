import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { McpResult } from "../envelope";
import { MCP_SCOPES } from "../constants";
import { TOOL_METADATA } from "./tool-metadata";

/**
 * MCP Tool Registry
 *
 * Defines all available tools that can be called via the MCP protocol.
 * Each tool has a name, description, input schema, and handler function.
 */

export interface McpToolContext {
  /** The authenticated user; differs from `userId` when the bound account is shared with them. */
  callerUserId?: string;
  clientId: string;
  emailAccountId: string;
  scopes: string[];
  /** Owner of the bound email account. */
  userId: string;
}

// Union return type: new admin tools must return an `McpResult<unknown>`
// envelope (ok/error discriminant); pre-envelope tools (search_emails,
// get_email, send_email, calendar, stats) still return plain objects.
// New tools should target `McpResult<unknown>`.
export type McpToolHandler = (
  context: McpToolContext,
  params: unknown,
) => Promise<McpResult<unknown> | unknown>;

export interface McpToolDefinition extends Tool {
  handler: McpToolHandler;
  requiredScope: string;
}

// One shape on send_email, create_draft and update_draft. Flat on purpose: the
// "exactly one of content or url" rule is checked at runtime, not by oneOf.
const ATTACHMENT_ITEM_SCHEMA = {
  type: "object",
  properties: {
    filename: { type: "string", description: "File name, e.g. report.pdf" },
    content: {
      type: "string",
      description: "File contents, base64 encoded. Use this or url, not both.",
    },
    url: {
      type: "string",
      description:
        "https URL the server downloads the file from. Use this or content, not both. Only hosts on the server's allowed list work.",
    },
    contentType: {
      type: "string",
      description:
        "MIME type (optional; defaults to the download's type, else application/octet-stream)",
    },
  },
  required: ["filename"],
} as const;

const ATTACHMENT_LIMITS_NOTE = "Limits: 10 files, 10 MB each, 15 MB per mail.";

/**
 * All available MCP tools
 */
export const MCP_TOOLS: Record<string, McpToolDefinition> = {
  search_emails: {
    name: "search_emails",
    description:
      "Search through emails across all your connected email accounts, or filter to a specific account. Returns a list of matching emails with subject, sender, date, snippet, and which account each email belongs to.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Search query (e.g., 'from:john@example.com subject:invoice')",
        },
        maxResults: {
          type: "number",
          description:
            "Maximum number of results to return per account (default: 10, max: 50)",
          default: 10,
        },
        emailAccountId: {
          type: "string",
          description:
            "Optional: Filter results to a specific email account ID. Use list_email_accounts to get available account IDs and emails. If not provided, searches across all your linked email accounts. If the account ID is invalid or not linked to your user, an error message will be returned.",
        },
      },
      required: ["query"],
    },
    handler: async (context, params) => {
      // Import dynamically to avoid circular dependencies
      const { searchEmailsMultiAccount } = await import("./email-tools");
      return searchEmailsMultiAccount(context, toolParams(params));
    },
    requiredScope: "email:read",
  },

  get_email: {
    name: "get_email",
    description:
      "Get full details of a specific email by ID or Gmail URL, including body content, attachments, and metadata. Supports direct Gmail URLs (e.g., https://mail.google.com/mail/u/0/?ik=...&view=pt&search=all&permthid=thread-f:...) and raw email IDs. IMPORTANT: Email IDs are account-specific. If you get an error fetching an email, the email might belong to a different email account. Use list_email_accounts to see all accounts, then specify the correct emailAccountId parameter.",
    inputSchema: {
      type: "object",
      properties: {
        emailId: {
          type: "string",
          description:
            "The email ID, thread ID, or full Gmail URL (e.g., https://mail.google.com/mail/u/0/?ik=54c0f4487e&view=pt&search=all&permthid=thread-f:1857728267523417974)",
        },
        emailAccountId: {
          type: "string",
          description:
            "Optional: Email account ID to fetch from. Use list_email_accounts to get available account IDs. If not provided, uses the default authorized account. If you searched emails and got results from multiple accounts, use the accountId from the search result.",
        },
      },
      required: ["emailId"],
    },
    handler: async (context, params) => {
      const { getEmail } = await import("./email-tools");
      return getEmail(context, toolParams(params));
    },
    requiredScope: "email:read",
  },

  get_attachment: {
    name: "get_attachment",
    description:
      "Download the raw bytes of one email attachment (Gmail accounts only), e.g. a password-protected PDF that get_email could not parse. Read-only: the message is never modified. Returns JSON {filename?, mimeType?, size, data} where data is base64. Attachments over 15 MB are refused. For files over ~50 KB use get_attachment_link (URL) or pass offset/length to read in chunks of up to 48 KB; a chunked result is {filename?, mimeType?, size (total), offset, length (returned), data, done}. Get messageId and attachmentId from get_email (the Attachment ID line under each attachment).",
    inputSchema: {
      type: "object",
      properties: {
        messageId: {
          type: "string",
          description: "The email (message) ID that holds the attachment.",
        },
        attachmentId: {
          type: "string",
          description: "The attachment ID shown by get_email.",
        },
        emailAccountId: {
          type: "string",
          description:
            "Optional: Email account ID the message belongs to (the accountId from get_email or search_emails). If not provided, the default account is tried first, then your other linked accounts.",
        },
        offset: {
          type: "integer",
          description:
            "Optional: byte position to start reading from (default 0). Passing offset or length returns one chunk.",
        },
        length: {
          type: "integer",
          description:
            "Optional: number of bytes to return, at most 49152 (48 KB).",
        },
      },
      required: ["messageId", "attachmentId"],
    },
    handler: async (context, params) => {
      const { getAttachment } = await import("./email-tools");
      return getAttachment(context, toolParams(params));
    },
    requiredScope: "email:read",
  },

  get_attachment_link: {
    name: "get_attachment_link",
    description:
      "Get a download URL for one email attachment (Gmail accounts only), for files too large to return from get_attachment. Returns JSON {filename?, mimeType?, size?, url, expiresAt}. The link is valid for 1 hour and needs no authentication: anyone holding the URL can download the file, once or more, until it expires. Read-only. Attachments over 15 MB are refused. Get messageId and attachmentId from get_email.",
    inputSchema: {
      type: "object",
      properties: {
        messageId: {
          type: "string",
          description: "The email (message) ID that holds the attachment.",
        },
        attachmentId: {
          type: "string",
          description: "The attachment ID shown by get_email.",
        },
        emailAccountId: {
          type: "string",
          description:
            "Optional: Email account ID the message belongs to (the accountId from get_email or search_emails). If not provided, the default account is tried first, then your other linked accounts.",
        },
      },
      required: ["messageId", "attachmentId"],
    },
    handler: async (context, params) => {
      const { getAttachmentLink } = await import("./email-tools");
      return getAttachmentLink(context, toolParams(params));
    },
    requiredScope: "email:read",
  },

  send_email: {
    name: "send_email",
    description:
      "Send an email from one of your configured email accounts: a new email, or a reply in an existing thread via replyToMessageId. Supports plain text and HTML content. IMPORTANT: 'from' must be a linked account or a verified Gmail send-as alias of one (check with list_email_accounts).",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "array",
          items: { type: "string" },
          description: "Recipient email addresses",
        },
        subject: {
          type: "string",
          description: "Email subject",
        },
        body: {
          type: "string",
          description: "Email body (plain text or HTML)",
        },
        from: {
          type: "string",
          description:
            "Sender email address (REQUIRED when you have multiple accounts). MUST be one of your configured account emails or a verified Gmail send-as alias of one. Use list_email_accounts tool to see available addresses. Example: 'admin@sudiptadhara.in' or 'sudiptai26.889@gmail.com'. If the address matches neither, the send will fail.",
        },
        cc: {
          type: "array",
          items: { type: "string" },
          description: "CC recipients (optional)",
        },
        bcc: {
          type: "array",
          items: { type: "string" },
          description: "BCC recipients (optional)",
        },
        replyToMessageId: {
          type: "string",
          description:
            "Optional: ID of the message being replied to (from get_email/search_emails). The email is sent in that message's thread with In-Reply-To/References set. The message must be in the account the email is sent from.",
        },
        attachments: {
          type: "array",
          description: `Files to attach (optional). Each item has exactly one of content or url. ${ATTACHMENT_LIMITS_NOTE}`,
          items: ATTACHMENT_ITEM_SCHEMA,
        },
      },
      required: ["to", "subject", "body"],
    },
    handler: async (context, params) => {
      const { sendEmail } = await import("./email-tools");
      return sendEmail(context, toolParams(params));
    },
    requiredScope: "email:write",
  },

  create_draft: {
    name: "create_draft",
    description:
      "Create an unsent draft email in one of your configured email accounts. Nothing is sent — a human opens the returned webUrl to review, edit and send it. Prefer this over send_email whenever a person should see the message before it goes out. Mirrors send_email's parameters. IMPORTANT: 'from' must be a linked account or a verified Gmail send-as alias of one (check with list_email_accounts).",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "array",
          items: { type: "string" },
          description: "Recipient email addresses",
        },
        subject: {
          type: "string",
          description: "Email subject",
        },
        body: {
          type: "string",
          description: "Email body (plain text or HTML)",
        },
        from: {
          type: "string",
          description:
            "Sender email address (REQUIRED when you have multiple accounts). MUST be one of your configured account emails or a verified Gmail send-as alias of one. Use list_email_accounts tool to see available addresses.",
        },
        cc: {
          type: "array",
          items: { type: "string" },
          description: "CC recipients (optional)",
        },
        bcc: {
          type: "array",
          items: { type: "string" },
          description: "BCC recipients (optional)",
        },
        isHtml: {
          type: "boolean",
          description:
            "Set true when body is already HTML. When false (default), plain-text line breaks are converted to <br>.",
          default: false,
        },
        threadId: {
          type: "string",
          description:
            "Optional: existing thread to attach the draft to, making it a reply draft. Gmail only — on Outlook use inReplyTo.",
        },
        inReplyTo: {
          type: "string",
          description:
            "Optional: ID of the message being replied to. Sets the reply threading headers (Gmail) or creates the draft via createReply (Outlook).",
        },
        attachments: {
          type: "array",
          description: `Files to attach (optional). Each item has exactly one of content or url. ${ATTACHMENT_LIMITS_NOTE}`,
          items: ATTACHMENT_ITEM_SCHEMA,
        },
      },
      required: ["to", "subject", "body"],
    },
    handler: async (context, params) => {
      const { createDraft } = await import("./email-tools");
      return createDraft(context, toolParams(params));
    },
    requiredScope: "email:draft",
  },

  update_draft: {
    name: "update_draft",
    description:
      "Revise an existing unsent draft in place, so acting on human feedback doesn't leave duplicate drafts behind. Only the fields you pass change; everything else, including the draft's existing files, is kept unless you add or remove files below. Use list_drafts or the draftId returned by create_draft to identify it.",
    inputSchema: {
      type: "object",
      properties: {
        draftId: {
          type: "string",
          description:
            "ID of the draft to revise, from create_draft/list_drafts",
        },
        subject: {
          type: "string",
          description: "New subject (optional, unchanged if omitted)",
        },
        body: {
          type: "string",
          description: "New body (optional, unchanged if omitted)",
        },
        to: {
          type: "array",
          items: { type: "string" },
          description: "Replacement recipients (optional)",
        },
        cc: {
          type: "array",
          items: { type: "string" },
          description: "Replacement CC recipients (optional)",
        },
        bcc: {
          type: "array",
          items: { type: "string" },
          description: "Replacement BCC recipients (optional)",
        },
        isHtml: {
          type: "boolean",
          description: "Set true when body is already HTML",
          default: false,
        },
        from: {
          type: "string",
          description:
            "Email account holding the draft (REQUIRED when you have multiple accounts). A verified Gmail send-as alias is also accepted and becomes the sender.",
        },
        attachments: {
          type: "array",
          description: `Files to ADD (optional). Each item has exactly one of content or url. ${ATTACHMENT_LIMITS_NOTE} The count and size include files already on the draft.`,
          items: ATTACHMENT_ITEM_SCHEMA,
        },
        removeAttachments: {
          type: "array",
          items: { type: "string" },
          description:
            "Filenames of files to remove from the draft (optional; every file with that exact name, never inline images). An unknown name fails and changes nothing. The same filename here and in attachments replaces the file.",
        },
      },
      required: ["draftId"],
    },
    handler: async (context, params) => {
      const { updateDraft } = await import("./email-tools");
      return updateDraft(context, toolParams(params));
    },
    requiredScope: "email:draft",
  },

  list_drafts: {
    name: "list_drafts",
    description:
      "List unsent drafts in an email account, with the draftId needed by get_draft, update_draft and delete_draft. A draft you created that no longer appears here has been sent or deleted.",
    inputSchema: {
      type: "object",
      properties: {
        maxResults: {
          type: "number",
          description: "Maximum drafts to return (default: 20, max: 50)",
          default: 20,
        },
        from: {
          type: "string",
          description:
            "Email account to list drafts for (REQUIRED when you have multiple accounts).",
        },
      },
    },
    handler: async (context, params) => {
      const { listDrafts } = await import("./email-tools");
      return listDrafts(context, toolParams(params));
    },
    requiredScope: "email:read",
  },

  get_draft: {
    name: "get_draft",
    description:
      "Get the full current contents of one draft, including any edits a human made to it. If the draft is gone, returns found: false with a 'status' of 'sent' (a human sent it — 'messageId' identifies the sent message), 'deleted' (a human binned it without sending), or 'unknown'. Use this to close the loop on a draft you created.",
    inputSchema: {
      type: "object",
      properties: {
        draftId: {
          type: "string",
          description: "ID of the draft, from create_draft/list_drafts",
        },
        threadId: {
          type: "string",
          description:
            "Optional but recommended: the threadId returned by create_draft. On Gmail, a sent draft's record is sometimes removed entirely; supplying the thread lets us still tell 'sent' from 'deleted' instead of returning 'unknown'. Not needed on Outlook.",
        },
        from: {
          type: "string",
          description:
            "Email account holding the draft (REQUIRED when you have multiple accounts).",
        },
      },
      required: ["draftId"],
    },
    handler: async (context, params) => {
      const { getDraftDetail } = await import("./email-tools");
      return getDraftDetail(context, toolParams(params));
    },
    requiredScope: "email:read",
  },

  delete_draft: {
    name: "delete_draft",
    description:
      "Delete an unsent draft, for cleaning up drafts that have been superseded. Only ever removes unsent mail — a draft that has already been sent is no longer a draft and cannot be deleted with this tool.",
    inputSchema: {
      type: "object",
      properties: {
        draftId: {
          type: "string",
          description: "ID of the draft to delete, from list_drafts",
        },
        from: {
          type: "string",
          description:
            "Email account holding the draft (REQUIRED when you have multiple accounts).",
        },
      },
      required: ["draftId"],
    },
    handler: async (context, params) => {
      const { deleteDraft } = await import("./email-tools");
      return deleteDraft(context, toolParams(params));
    },
    requiredScope: "email:draft",
  },

  send_draft: {
    name: "send_draft",
    description:
      "Send an existing unsent draft exactly as saved (recipients, subject, body, attachments, thread and From, including a send-as alias) using the provider's draft send. Use it after a human has reviewed a draft from create_draft or update_draft, and only when the user has asked for it to go out. Returns messageId and threadId.",
    inputSchema: {
      type: "object",
      properties: {
        draftId: {
          type: "string",
          description: "ID of the draft to send, from list_drafts",
        },
        from: {
          type: "string",
          description:
            "Email account holding the draft (REQUIRED when you have multiple accounts). A send-as alias selects its parent account; it does not change the draft's From.",
        },
      },
      required: ["draftId"],
    },
    handler: async (context, params) => {
      const { sendDraft } = await import("./email-tools");
      return sendDraft(context, toolParams(params));
    },
    requiredScope: "email:write",
  },

  search_calendar: {
    name: "search_calendar",
    description:
      "Search calendar events by date range or query text. Results are paginated — pass the returned nextPageToken back in to fetch more.",
    inputSchema: {
      type: "object",
      properties: {
        startDate: {
          type: "string",
          description: "Start date (ISO 8601 format)",
        },
        endDate: {
          type: "string",
          description: "End date (ISO 8601 format)",
        },
        query: {
          type: "string",
          description: "Optional search query for event title/description",
        },
        maxResults: {
          type: "number",
          description: "Maximum events to return (default: 50, max: 2500).",
          default: 50,
        },
        pageToken: {
          type: "string",
          description:
            "Optional: token from a previous response's nextPageToken to fetch the next page. An empty page does not mean the end — keep paging while nextPageToken is present.",
        },
        from: {
          type: "string",
          description:
            "Optional: email address of the account whose calendar to use. Defaults to the authorized account. Use list_email_accounts to see available addresses.",
        },
      },
      required: ["startDate", "endDate"],
    },
    handler: async (context, params) => {
      const { searchCalendar } = await import("./calendar-tools");
      return searchCalendar(context, toolParams(params));
    },
    requiredScope: "calendar:read",
  },

  get_calendar_event: {
    name: "get_calendar_event",
    description:
      "Get full details of a specific calendar event by ID or Google Calendar URL. Supports direct Google Calendar URLs (e.g., https://calendar.google.com/calendar/event?eid=...) and raw event IDs.",
    inputSchema: {
      type: "object",
      properties: {
        eventId: {
          type: "string",
          description:
            "The event ID or full Google Calendar URL (e.g., https://calendar.google.com/calendar/event?eid=ABC123xyz)",
        },
        from: {
          type: "string",
          description:
            "Optional: email address of the account whose calendar to use. Defaults to the authorized account. Use list_email_accounts to see available addresses.",
        },
      },
      required: ["eventId"],
    },
    handler: async (context, params) => {
      const { getCalendarEvent } = await import("./calendar-tools");
      return getCalendarEvent(context, toolParams(params));
    },
    requiredScope: "calendar:read",
  },

  get_calendar_availability: {
    name: "get_calendar_availability",
    description:
      "Check calendar availability for a specific date range. Returns busy/free status.",
    inputSchema: {
      type: "object",
      properties: {
        startDate: {
          type: "string",
          description: "Start date/time (ISO 8601 format)",
        },
        endDate: {
          type: "string",
          description: "End date/time (ISO 8601 format)",
        },
        from: {
          type: "string",
          description:
            "Optional: email address of the account whose calendar to use. Defaults to the authorized account. Use list_email_accounts to see available addresses.",
        },
      },
      required: ["startDate", "endDate"],
    },
    handler: async (context, params) => {
      const { getCalendarAvailability } = await import("./calendar-tools");
      return getCalendarAvailability(context, toolParams(params));
    },
    requiredScope: "calendar:read",
  },

  create_calendar_event: {
    name: "create_calendar_event",
    description:
      "Create a new calendar event with attendees on the caller's connected Google Calendar. REQUIRES HUMAN APPROVAL via WhatsApp/Telegram before the event is created.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Event title/summary",
        },
        startTime: {
          type: "string",
          description:
            "Start time as a naive wall-clock string, e.g. '2026-03-20T14:00:00' — interpreted in the timeZone parameter or the account's timezone. Pass a bare date ('2026-03-20') for an all-day event. If you include an explicit UTC offset it is honoured as given.",
        },
        endTime: {
          type: "string",
          description:
            "End time as a naive wall-clock string, e.g. '2026-03-20T15:00:00' — interpreted in the timeZone parameter or the account's timezone. Pass a bare date ('2026-03-20') for an all-day event — this is the inclusive last day, e.g. startTime and endTime both '2026-09-02' creates a one-day all-day event (the server converts it to Google's exclusive end-date form). If you include an explicit UTC offset it is honoured as given.",
        },
        attendees: {
          type: "array",
          items: { type: "string" },
          description: "List of attendee email addresses",
        },
        description: {
          type: "string",
          description: "Event description/notes (optional)",
        },
        location: {
          type: "string",
          description:
            "Event location (optional, e.g., 'Zoom', 'Conference Room A')",
        },
        sendInvite: {
          type: "boolean",
          description:
            "Whether to send calendar invites to attendees (default: true)",
        },
        timeZone: {
          type: "string",
          description:
            "Optional: IANA timezone name (e.g. 'Asia/Kolkata') for startTime/endTime. Defaults to the account's configured timezone. Required if the account has none.",
        },
        notify: {
          type: "string",
          enum: ["all", "external", "none"],
          description:
            "Who receives an invitation email. Defaults to all. Use 'none' only when you are sure no one should be notified — Google warns it can also prevent the event syncing to external calendars.",
          default: "all",
        },
        recurrence: {
          type: "array",
          items: { type: "string" },
          description:
            'Optional: RFC 5545 recurrence lines, e.g. ["RRULE:FREQ=WEEKLY;BYDAY=MO"]. Do not include DTSTART/DTEND — the event\'s own start/end define those.',
        },
        idempotencyKey: {
          type: "string",
          description:
            "Optional: a caller-chosen event id used to avoid creating duplicates if a request is retried. Must be 5-1024 characters using only a-v and 0-9. Reduces duplicate risk but Google does not guarantee collision detection.",
        },
        from: {
          type: "string",
          description:
            "Optional: email address of the account whose calendar to use. Defaults to the authorized account. Use list_email_accounts to see available addresses.",
        },
      },
      required: ["title", "startTime", "endTime"],
    },
    handler: async (context, params) => {
      const { createCalendarEvent } = await import("./calendar-tools");
      return createCalendarEvent(context, toolParams(params));
    },
    requiredScope: "calendar:write",
  },

  list_calendars: {
    name: "list_calendars",
    description:
      "List the calendars on the caller's connected account, including each calendar's timezone and accessRole (e.g. 'owner', 'writer', 'reader'). Note: create/update/delete tools currently always act on the primary calendar; only respond_to_calendar_event accepts a calendarId.",
    inputSchema: {
      type: "object",
      properties: {
        from: {
          type: "string",
          description:
            "Optional: email address of the account whose calendars to list. Defaults to the authorized account. Use list_email_accounts to see available addresses.",
        },
      },
      required: [],
    },
    handler: async (context, params) => {
      const { listCalendars } = await import("./calendar-tools");
      return listCalendars(context, toolParams(params));
    },
    requiredScope: "calendar:read",
  },

  list_calendar_event_instances: {
    name: "list_calendar_event_instances",
    description:
      "List the individual occurrences of a recurring calendar event. Returns a per-occurrence eventId that update_calendar_event and delete_calendar_event accept with scope: 'this', which is how you change one occurrence without touching the rest of the series.",
    inputSchema: {
      type: "object",
      properties: {
        eventId: {
          type: "string",
          description:
            "ID of the recurring event series (the master event's id, e.g. from search_calendar or get_calendar_event).",
        },
        timeMin: {
          type: "string",
          description:
            "Optional: only return occurrences starting on or after this date/time (ISO 8601).",
        },
        timeMax: {
          type: "string",
          description:
            "Optional: only return occurrences starting before this date/time (ISO 8601).",
        },
        maxResults: {
          type: "number",
          description: "Maximum occurrences to return (default: 25, max: 250).",
          default: 25,
        },
        from: {
          type: "string",
          description:
            "Optional: email address of the account whose calendar to use. Defaults to the authorized account. Use list_email_accounts to see available addresses.",
        },
      },
      required: ["eventId"],
    },
    handler: async (context, params) => {
      const { listCalendarEventInstances } = await import("./calendar-tools");
      return listCalendarEventInstances(context, toolParams(params));
    },
    requiredScope: "calendar:read",
  },

  update_calendar_event: {
    name: "update_calendar_event",
    description:
      "Update fields on an existing calendar event on the caller's connected Google Calendar. Only the fields you pass change; everything else is kept. To add or remove attendees use addAttendees/removeAttendees — they are applied as a delta, not a replacement list, so existing guests are never dropped. For a recurring event, scope 'thisAndFollowing' is not supported by the provider and will fail; only 'this' (one occurrence) or 'all' (default, the whole series) work. REQUIRES HUMAN APPROVAL via WhatsApp/Telegram before the event is changed.",
    inputSchema: {
      type: "object",
      properties: {
        eventId: {
          type: "string",
          description: "ID of the event to update",
        },
        title: {
          type: "string",
          description: "New event title/summary (optional)",
        },
        description: {
          type: "string",
          description: "New event description/notes (optional)",
        },
        location: {
          type: "string",
          description: "New event location (optional)",
        },
        startTime: {
          type: "string",
          description:
            "New start time as a naive wall-clock string, e.g. '2026-03-20T14:00:00' — interpreted in the timeZone parameter or the account's timezone. Pass a bare date ('2026-03-20') for an all-day event. If you include an explicit UTC offset it is honoured as given. Provide endTime too if you change this.",
        },
        endTime: {
          type: "string",
          description:
            "New end time as a naive wall-clock string, e.g. '2026-03-20T15:00:00' — interpreted in the timeZone parameter or the account's timezone. Pass a bare date ('2026-03-20') for an all-day event — the inclusive last day (the server converts it to Google's exclusive end-date form). If you include an explicit UTC offset it is honoured as given. Provide startTime too if you change this.",
        },
        timeZone: {
          type: "string",
          description:
            "Optional: IANA timezone name (e.g. 'Asia/Kolkata') for startTime/endTime. Defaults to the account's configured timezone.",
        },
        addAttendees: {
          type: "array",
          items: { type: "string" },
          description:
            "Attendee email addresses to add, without affecting existing attendees.",
        },
        removeAttendees: {
          type: "array",
          items: { type: "string" },
          description:
            "Attendee email addresses to remove, without affecting the rest.",
        },
        scope: {
          type: "string",
          enum: ["this", "all"],
          description:
            "For recurring events, pass the per-occurrence eventId from list_calendar_event_instances to change a single occurrence, or the series id to change the whole series — the id you pass is what determines the scope. 'thisAndFollowing' is not supported and will be rejected.",
          default: "all",
        },
        notify: {
          type: "string",
          enum: ["all", "external", "none"],
          description:
            "Who receives an update email. Defaults to all. Use 'none' only when you are sure no one should be notified — Google warns it can also prevent the event syncing to external calendars, or lose it entirely.",
          default: "all",
        },
        from: {
          type: "string",
          description:
            "Optional: email address of the account whose calendar to use. Defaults to the authorized account. Use list_email_accounts to see available addresses.",
        },
      },
      required: ["eventId"],
    },
    handler: async (context, params) => {
      const { updateCalendarEvent } = await import("./calendar-tools");
      return updateCalendarEvent(context, toolParams(params));
    },
    requiredScope: "calendar:write",
  },

  delete_calendar_event: {
    name: "delete_calendar_event",
    description:
      "Delete a calendar event, or cancel a single occurrence of a recurring event. Cancellation emails are sent to attendees by default. For a recurring event, pass scope: 'this' to cancel only one occurrence — the default removes the entire series. scope: 'thisAndFollowing' is not supported by the provider and will fail. REQUIRES HUMAN APPROVAL via WhatsApp/Telegram before the event is deleted.",
    inputSchema: {
      type: "object",
      properties: {
        eventId: { type: "string", description: "ID of the event to delete" },
        scope: {
          type: "string",
          enum: ["this", "thisAndFollowing", "all"],
          description:
            "'this' cancels a single occurrence and REQUIRES the per-occurrence eventId from list_calendar_event_instances. 'all' (default) removes the entire series. 'thisAndFollowing' is not supported and will be rejected.",
          default: "all",
        },
        notify: {
          type: "string",
          enum: ["all", "external", "none"],
          description:
            "Who receives a cancellation email. Defaults to all. Use 'none' only when you are sure no one should be notified — Google warns it can also prevent the event syncing to external calendars.",
          default: "all",
        },
        from: {
          type: "string",
          description:
            "Email account owning the calendar. Defaults to the authorized account; use list_email_accounts to see options.",
        },
      },
      required: ["eventId"],
    },
    handler: async (context, params) => {
      const { deleteCalendarEvent } = await import("./calendar-tools");
      return deleteCalendarEvent(context, toolParams(params));
    },
    requiredScope: "calendar:write",
  },

  respond_to_calendar_event: {
    name: "respond_to_calendar_event",
    description:
      "RSVP to a calendar invitation by setting your own response status (accepted, declined, tentative). Only your attendee row changes — everything else on the event is organizer-owned and untouched. Use update_calendar_event to change event details instead; this tool will not do that.",
    inputSchema: {
      type: "object",
      properties: {
        eventId: {
          type: "string",
          description: "ID of the event to respond to",
        },
        responseStatus: {
          type: "string",
          enum: ["accepted", "declined", "tentative"],
          description: "Your RSVP response.",
        },
        comment: {
          type: "string",
          description: "Optional comment to include with your response.",
        },
        calendarId: {
          type: "string",
          description:
            "Optional: calendar ID the event lives on, if not the primary calendar.",
        },
        from: {
          type: "string",
          description:
            "Optional: email address of the account whose calendar to use. Defaults to the authorized account. Use list_email_accounts to see available addresses.",
        },
      },
      required: ["eventId", "responseStatus"],
    },
    handler: async (context, params) => {
      const { respondToCalendarEvent } = await import("./calendar-tools");
      return respondToCalendarEvent(context, toolParams(params));
    },
    requiredScope: "calendar:write",
  },

  get_email_stats: {
    name: "get_email_stats",
    description: "Get email statistics and analytics for a time period.",
    inputSchema: {
      type: "object",
      properties: {
        period: {
          type: "string",
          enum: ["day", "week", "month", "year"],
          description: "Time period for statistics",
        },
      },
      required: ["period"],
    },
    handler: async (context, params) => {
      const { getEmailStats } = await import("./stats-tools");
      return getEmailStats(context, toolParams(params));
    },
    requiredScope: "stats:read",
  },

  list_rules: {
    name: "list_rules",
    description: "List all automation rules configured for the email account.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    handler: async (context, params) => {
      const { listRules } = await import("./rules-tools");
      return listRules(context);
    },
    requiredScope: "rules:read",
  },

  admin_rules_list: {
    name: "admin_rules_list",
    description:
      "List all automation rules for the email account, including each rule's actions, enabled state, and display order. Read-only.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    handler: async (context, params) => {
      const { adminRulesList } = await import("./admin-rules-tools");
      return adminRulesList(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_rules_get: {
    name: "admin_rules_get",
    description:
      "Get full details of a single automation rule by ID, including its actions and group condition.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "The rule ID returned by admin_rules_list.",
        },
      },
      required: ["id"],
    },
    handler: async (context, params) => {
      const { adminRulesGet } = await import("./admin-rules-tools");
      return adminRulesGet(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_rules_create: {
    name: "admin_rules_create",
    description:
      "Create a new automation rule for the email account. Validated with the same Zod schema as the web UI. Returns the created rule and its actions.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Display name of the rule" },
        runOnThreads: {
          type: "boolean",
          description: "Whether the rule runs on threads (default true)",
        },
        actions: {
          type: "array",
          description:
            "Actions to execute when the rule matches (see Zod schema for shape)",
        },
        conditions: {
          type: "array",
          description:
            "Conditions that trigger the rule (AI or STATIC entries; see Zod schema)",
        },
        conditionalOperator: {
          type: "string",
          enum: ["AND", "OR"],
          description: "How to combine multiple conditions",
        },
      },
      required: ["name", "actions", "conditions"],
    },
    handler: async (context, params) => {
      const { adminRulesCreate } = await import("./admin-rules-tools");
      return adminRulesCreate(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_rules_update: {
    name: "admin_rules_update",
    description:
      "Update an existing automation rule. Replaces actions and conditions atomically.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Rule ID" },
        name: { type: "string" },
        runOnThreads: { type: "boolean" },
        actions: { type: "array" },
        conditions: { type: "array" },
        conditionalOperator: { type: "string", enum: ["AND", "OR"] },
      },
      required: ["id", "name", "actions", "conditions"],
    },
    handler: async (context, params) => {
      const { adminRulesUpdate } = await import("./admin-rules-tools");
      return adminRulesUpdate(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_rules_delete: {
    name: "admin_rules_delete",
    description:
      "Delete an automation rule. This tool is destructive. Call once without `confirm` to preview what will be deleted, then call again with `confirm: true` to actually delete.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Rule ID to delete" },
        confirm: {
          type: "boolean",
          description:
            "Set to true to actually delete. Omit or set false to get a dry-run preview.",
        },
      },
      required: ["id"],
    },
    handler: async (context, params) => {
      const { adminRulesDelete } = await import("./admin-rules-tools");
      return adminRulesDelete(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_rules_set_enabled: {
    name: "admin_rules_set_enabled",
    description:
      "Enable or disable a specific automation rule by ruleId. Non-destructive.",
    inputSchema: {
      type: "object",
      properties: {
        ruleId: { type: "string", description: "Rule ID to toggle" },
        enabled: { type: "boolean", description: "Target enabled state" },
      },
      required: ["ruleId", "enabled"],
    },
    handler: async (context, params) => {
      const { adminRulesSetEnabled } = await import("./admin-rules-tools");
      return adminRulesSetEnabled(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_rules_reorder: {
    name: "admin_rules_reorder",
    description:
      "Set the display order of automation rules. The ruleIds array must contain exactly the set of rules owned by the account; the new displayOrder is assigned in the order supplied (0 = first).",
    inputSchema: {
      type: "object",
      properties: {
        ruleIds: {
          type: "array",
          items: { type: "string" },
          description: "Rule IDs in their new order",
        },
      },
      required: ["ruleIds"],
    },
    handler: async (context, params) => {
      const { adminRulesReorder } = await import("./admin-rules-tools");
      return adminRulesReorder(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_categories_list: {
    name: "admin_categories_list",
    description:
      "List all sender categories for this email account. Returns id, name, description, createdAt, updatedAt for each. Read-only.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    handler: async (context, params) => {
      const { adminCategoriesList } = await import("./admin-categories-tools");
      return adminCategoriesList(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_categories_update: {
    name: "admin_categories_update",
    description:
      "Update a sender category's name or description. Pass only the fields you want to change. Returns NOT_FOUND if the category does not exist for this account.",
    inputSchema: {
      type: "object",
      properties: {
        categoryId: { type: "string", description: "Category ID to update" },
        name: { type: "string", description: "New name (max 30 chars)" },
        description: {
          type: "string",
          description: "New description (max 300 chars)",
        },
      },
      required: ["categoryId"],
    },
    handler: async (context, params) => {
      const { adminCategoriesUpdate } = await import(
        "./admin-categories-tools"
      );
      return adminCategoriesUpdate(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_categories_delete: {
    name: "admin_categories_delete",
    description:
      "Delete a sender category. This tool is destructive. Call once without `confirm` to preview, then call again with `confirm: true` to apply. Senders previously in this category are detached (categoryId set to null), not deleted.",
    inputSchema: {
      type: "object",
      properties: {
        categoryId: { type: "string", description: "Category ID to delete" },
        confirm: {
          type: "boolean",
          description:
            "Set true to actually delete. Omit or false for dry-run preview.",
          default: false,
        },
      },
      required: ["categoryId"],
    },
    handler: async (context, params) => {
      const { adminCategoriesDelete } = await import(
        "./admin-categories-tools"
      );
      return adminCategoriesDelete(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_categories_create: {
    name: "admin_categories_create",
    description:
      "Create a new sender category for this email account. Categories group senders for rule targeting and bulk archive. Name is unique per account; duplicate names return CONFLICT.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Category name (max 30 chars)" },
        description: {
          type: "string",
          description: "Optional description (max 300 chars)",
        },
      },
      required: ["name"],
    },
    handler: async (context, params) => {
      const { adminCategoriesCreate } = await import(
        "./admin-categories-tools"
      );
      return adminCategoriesCreate(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_senders_list: {
    name: "admin_senders_list",
    description:
      "List sender addresses recorded for this email account, with their current category assignment. Supports optional categoryId filter and cursor pagination.",
    inputSchema: {
      type: "object",
      properties: {
        categoryId: {
          type: "string",
          description: "Optional: only return senders in this category",
        },
        limit: {
          type: "number",
          description: "Max results per page (1-200, default 50)",
        },
        cursor: {
          type: "string",
          description:
            "Pagination cursor (sender id from previous page's nextCursor)",
        },
      },
    },
    handler: async (context, params) => {
      const { adminSendersList } = await import("./admin-categories-tools");
      return adminSendersList(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_senders_categorize: {
    name: "admin_senders_categorize",
    description:
      "Bulk-assign senders to categories. Commits per item, not transactionally: succeeded and failed items are reported individually. Up to 200 assignments per call.",
    inputSchema: {
      type: "object",
      properties: {
        assignments: {
          type: "array",
          items: {
            type: "object",
            properties: {
              sender: { type: "string", description: "Sender email address" },
              categoryId: { type: "string", description: "Target category ID" },
            },
            required: ["sender", "categoryId"],
          },
          description: "List of {sender, categoryId} assignments (1-200)",
        },
      },
      required: ["assignments"],
    },
    handler: async (context, params) => {
      const { adminSendersCategorize } = await import(
        "./admin-categories-tools"
      );
      return adminSendersCategorize(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  list_email_accounts: {
    name: "list_email_accounts",
    description:
      "List all email accounts you have configured. Use this to see which email addresses you can send from.",
    inputSchema: {
      type: "object",
      properties: {},
    },
    handler: async (context, params) => {
      const { listEmailAccounts } = await import("./email-tools");
      return listEmailAccounts(context, toolParams(params));
    },
    requiredScope: "email:read",
  },

  admin_groups_list: {
    name: "admin_groups_list",
    description:
      "List all learned-pattern groups for the email account. Returns id, name, item count, and any rule each group is attached to.",
    inputSchema: { type: "object", properties: {} },
    handler: async (context, params) => {
      const { adminGroupsList } = await import("./admin-groups-tools");
      return adminGroupsList(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_groups_get: {
    name: "admin_groups_get",
    description:
      "Fetch a single group with all of its items and the rule it belongs to.",
    inputSchema: {
      type: "object",
      properties: {
        groupId: { type: "string", description: "The group ID" },
      },
      required: ["groupId"],
    },
    handler: async (context, params) => {
      const { adminGroupsGet } = await import("./admin-groups-tools");
      return adminGroupsGet(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_groups_create: {
    name: "admin_groups_create",
    description:
      "Create a learned-pattern group attached to an existing rule. Returns existing groupId if the rule already has a group.",
    inputSchema: {
      type: "object",
      properties: {
        ruleId: {
          type: "string",
          description: "The rule ID this group will be attached to.",
        },
      },
      required: ["ruleId"],
    },
    handler: async (context, params) => {
      const { adminGroupsCreate } = await import("./admin-groups-tools");
      return adminGroupsCreate(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_groups_update: {
    name: "admin_groups_update",
    description: "Update a group's name or prompt.",
    inputSchema: {
      type: "object",
      properties: {
        groupId: { type: "string" },
        name: { type: "string" },
        prompt: { type: "string" },
      },
      required: ["groupId"],
    },
    handler: async (context, params) => {
      const { adminGroupsUpdate } = await import("./admin-groups-tools");
      return adminGroupsUpdate(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_groups_delete: {
    name: "admin_groups_delete",
    description:
      "Delete a group and cascade-delete all of its items. This tool is destructive. Call once without `confirm` to preview (returns item count that will cascade), then call again with `confirm: true` to apply.",
    inputSchema: {
      type: "object",
      properties: {
        groupId: { type: "string" },
        confirm: {
          type: "boolean",
          description:
            "Set true to actually delete. Omit/false to preview only.",
          default: false,
        },
      },
      required: ["groupId"],
    },
    handler: async (context, params) => {
      const { adminGroupsDelete } = await import("./admin-groups-tools");
      return adminGroupsDelete(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_groups_add_item: {
    name: "admin_groups_add_item",
    description:
      "Add a pattern (FROM or SUBJECT) to a group. Idempotent: returns the existing item ID if the pattern is already present.",
    inputSchema: {
      type: "object",
      properties: {
        groupId: { type: "string" },
        type: { type: "string", enum: ["FROM", "SUBJECT"] },
        value: { type: "string" },
        exclude: { type: "boolean", default: false },
      },
      required: ["groupId", "type", "value"],
    },
    handler: async (context, params) => {
      const { adminGroupsAddItem } = await import("./admin-groups-tools");
      return adminGroupsAddItem(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_groups_remove_item: {
    name: "admin_groups_remove_item",
    description: "Remove a single pattern from a group by item ID.",
    inputSchema: {
      type: "object",
      properties: {
        itemId: { type: "string" },
      },
      required: ["itemId"],
    },
    handler: async (context, params) => {
      const { adminGroupsRemoveItem } = await import("./admin-groups-tools");
      return adminGroupsRemoveItem(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_knowledge_list: {
    name: "admin_knowledge_list",
    description:
      "List all knowledge base items for the authorized email account, newest-updated first.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Optional max number of items to return (1-200).",
        },
        cursor: {
          type: "string",
          description: "Reserved for pagination.",
        },
      },
    },
    handler: async (context, params) => {
      const { adminKnowledgeList } = await import("./admin-knowledge-tools");
      return adminKnowledgeList(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_knowledge_get: {
    name: "admin_knowledge_get",
    description: "Get a single knowledge base item by id.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The knowledge item id." },
      },
      required: ["id"],
    },
    handler: async (context, params) => {
      const { adminKnowledgeGet } = await import("./admin-knowledge-tools");
      return adminKnowledgeGet(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_knowledge_create: {
    name: "admin_knowledge_create",
    description: "Create a new knowledge base item (title + content).",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Required, must be unique per account.",
        },
        content: { type: "string" },
      },
      required: ["title", "content"],
    },
    handler: async (context, params) => {
      const { adminKnowledgeCreate } = await import("./admin-knowledge-tools");
      return adminKnowledgeCreate(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_knowledge_update: {
    name: "admin_knowledge_update",
    description: "Update an existing knowledge base item by id.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        content: { type: "string" },
      },
      required: ["id", "title", "content"],
    },
    handler: async (context, params) => {
      const { adminKnowledgeUpdate } = await import("./admin-knowledge-tools");
      return adminKnowledgeUpdate(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_knowledge_delete: {
    name: "admin_knowledge_delete",
    description:
      "Delete a knowledge base item. This tool is destructive. Call once without `confirm` to preview, then call again with `confirm: true` to apply.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        confirm: {
          type: "boolean",
          description:
            "Must be true on the second call to actually delete. Omit or set false to preview.",
          default: false,
        },
      },
      required: ["id"],
    },
    handler: async (context, params) => {
      const { adminKnowledgeDelete } = await import("./admin-knowledge-tools");
      return adminKnowledgeDelete(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_cold_email_get_settings: {
    name: "admin_cold_email_get_settings",
    description:
      "Read cold-email blocker settings for the current account. Returns enabled flag, mode (DISABLED|LIST|LABEL|ARCHIVE_AND_LABEL|ARCHIVE_AND_READ_AND_LABEL), AI prompt, and label name.",
    inputSchema: { type: "object", properties: {} },
    handler: async (context, params) => {
      const { adminColdEmailGetSettings } = await import(
        "./admin-cold-email-tools"
      );
      return adminColdEmailGetSettings(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_cold_email_update_settings: {
    name: "admin_cold_email_update_settings",
    description:
      "Update cold-email blocker settings. Fields: enabled (bool), mode (DISABLED|LIST|LABEL|ARCHIVE_AND_LABEL|ARCHIVE_AND_READ_AND_LABEL), prompt (string), labelName (string). Any subset may be provided; omitted fields keep existing values.",
    inputSchema: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        mode: {
          type: "string",
          enum: [
            "DISABLED",
            "LIST",
            "LABEL",
            "ARCHIVE_AND_LABEL",
            "ARCHIVE_AND_READ_AND_LABEL",
          ],
        },
        prompt: { type: ["string", "null"] },
        labelName: { type: "string" },
      },
    },
    handler: async (context, params) => {
      const { adminColdEmailUpdateSettings } = await import(
        "./admin-cold-email-tools"
      );
      return adminColdEmailUpdateSettings(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_cold_email_list_blocked: {
    name: "admin_cold_email_list_blocked",
    description:
      "List senders currently treated as cold emails. Paginated; pass `cursor` from the previous response to fetch the next page.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          minimum: 1,
          maximum: 200,
          default: 50,
        },
        cursor: { type: "string" },
      },
    },
    handler: async (context, params) => {
      const { adminColdEmailListBlocked } = await import(
        "./admin-cold-email-tools"
      );
      return adminColdEmailListBlocked(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_cold_email_mark: {
    name: "admin_cold_email_mark",
    description:
      "Mark a sender as cold (`action: 'mark'`) or remove a sender from the cold-email block list (`action: 'unmark'`). Not destructive — both operations are reversible by calling the tool again with the inverse action.",
    inputSchema: {
      type: "object",
      properties: {
        sender: { type: "string", description: "Email address of the sender" },
        action: { type: "string", enum: ["mark", "unmark"] },
        reason: {
          type: ["string", "null"],
          description: "Optional human-readable reason for the change",
        },
      },
      required: ["sender", "action"],
    },
    handler: async (context, params) => {
      const { adminColdEmailMark } = await import("./admin-cold-email-tools");
      return adminColdEmailMark(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_reply_tracker_get_settings: {
    name: "admin_reply_tracker_get_settings",
    description:
      "Read Reply Zero (reply tracker) settings: whether draft replies are enabled, the draft confidence level (ALL_EMAILS | STANDARD | HIGH_CONFIDENCE), and whether hidden AI-draft tracking links are allowed.",
    inputSchema: { type: "object", properties: {} },
    handler: async (context, params) => {
      const { adminReplyTrackerGetSettings } = await import(
        "./admin-reply-tracker-tools"
      );
      return adminReplyTrackerGetSettings(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_reply_tracker_update_settings: {
    name: "admin_reply_tracker_update_settings",
    description:
      "Update Reply Zero settings. Toggling draftRepliesEnabled creates/updates the TO_REPLY system rule and its DRAFT_EMAIL action.",
    inputSchema: {
      type: "object",
      properties: {
        draftRepliesEnabled: { type: "boolean" },
        draftReplyConfidence: {
          type: "string",
          enum: ["ALL_EMAILS", "STANDARD", "HIGH_CONFIDENCE"],
        },
        allowHiddenAiDraftLinks: { type: "boolean" },
      },
    },
    handler: async (context, params) => {
      const { adminReplyTrackerUpdateSettings } = await import(
        "./admin-reply-tracker-tools"
      );
      return adminReplyTrackerUpdateSettings(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_follow_ups_list: {
    name: "admin_follow_ups_list",
    description:
      "List follow-up reminders (ThreadTracker rows with followUpAppliedAt set). Supports filters: resolved, type (AWAITING | NEEDS_REPLY | NEEDS_ACTION), and cursor pagination.",
    inputSchema: {
      type: "object",
      properties: {
        resolved: { type: "boolean" },
        type: {
          type: "string",
          enum: ["AWAITING", "NEEDS_REPLY", "NEEDS_ACTION"],
        },
        appliedOnly: { type: "boolean", default: true },
        limit: { type: "number", minimum: 1, maximum: 200, default: 50 },
        cursor: { type: "string" },
      },
    },
    handler: async (context, params) => {
      const { adminFollowUpsList } = await import(
        "./admin-reply-tracker-tools"
      );
      return adminFollowUpsList(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_follow_ups_update: {
    name: "admin_follow_ups_update",
    description:
      "Update a follow-up reminder: mark resolved, reschedule via followUpAppliedAt, or clear/set followUpDraftId.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        resolved: { type: "boolean" },
        followUpAppliedAt: { type: ["string", "null"], format: "date-time" },
        followUpDraftId: { type: ["string", "null"] },
      },
      required: ["id"],
    },
    handler: async (context, params) => {
      const { adminFollowUpsUpdate } = await import(
        "./admin-reply-tracker-tools"
      );
      return adminFollowUpsUpdate(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_digest_get: {
    name: "admin_digest_get",
    description:
      "Read the current digest configuration for the authorized email account. Returns the enabled state, schedule (intervalDays, daysOfWeek bitmask, timeOfDay, occurrences, lastOccurrenceAt, nextOccurrenceAt) and per-rule digest item membership.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    handler: async (context, params) => {
      const { adminDigestGet } = await import("./admin-digest-tools");
      return adminDigestGet(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_digest_update_schedule: {
    name: "admin_digest_update_schedule",
    description:
      "Create or update the digest delivery schedule. At least one of intervalDays, daysOfWeek, timeOfDay, occurrences must be provided. daysOfWeek is a 7-bit bitmask (Sunday=bit 6 … Saturday=bit 0); timeOfDay is an ISO-8601 datetime where only the time portion is used.",
    inputSchema: {
      type: "object",
      properties: {
        intervalDays: {
          type: ["integer", "null"],
          minimum: 1,
          description:
            "Total interval in days between digests (e.g. 1 = daily, 7 = weekly).",
        },
        daysOfWeek: {
          type: ["integer", "null"],
          minimum: 0,
          maximum: 127,
          description:
            "Bitmask of allowed days of week (0-127). e.g. 127 = every day.",
        },
        timeOfDay: {
          type: ["string", "null"],
          format: "date-time",
          description:
            "ISO-8601 datetime; only the time portion is used (canonical date 1970-01-01).",
        },
        occurrences: {
          type: ["integer", "null"],
          minimum: 1,
          description: "Number of digests within the interval (default 1).",
        },
      },
      required: ["intervalDays", "daysOfWeek", "timeOfDay", "occurrences"],
      additionalProperties: false,
    },
    handler: async (context, params) => {
      const { adminDigestUpdateSchedule } = await import(
        "./admin-digest-tools"
      );
      return adminDigestUpdateSchedule(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_digest_set_enabled: {
    name: "admin_digest_set_enabled",
    description:
      "Enable or disable digest delivery for the authorized email account. When enabled=false the underlying Schedule row is deleted. When enabled=true a default schedule is created (1 day interval, every day of week, 09:00) only if no schedule already exists; an existing schedule is preserved. On enable, the newsletter system rule is auto-tagged with the DIGEST action when present. Returns the post-mutation enabled boolean.",
    inputSchema: {
      type: "object",
      properties: {
        enabled: {
          type: "boolean",
          description:
            "Target digest-enabled state. true = ensure schedule exists; false = delete schedule.",
        },
      },
      required: ["enabled"],
      additionalProperties: false,
    },
    handler: async (context, params) => {
      const { adminDigestSetEnabled } = await import("./admin-digest-tools");
      return adminDigestSetEnabled(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_digest_update_items: {
    name: "admin_digest_update_items",
    description:
      "Set which rules contribute to the digest. Pass a map of rule ID to boolean (true = include in digest, false = exclude). Rules not present in the map are left unchanged. Returns a per-item result: { succeeded, failed, total, successCount, failureCount }.",
    inputSchema: {
      type: "object",
      properties: {
        ruleDigestPreferences: {
          type: "object",
          additionalProperties: { type: "boolean" },
          description: "Map of rule ID to digest-enabled boolean.",
        },
      },
      required: ["ruleDigestPreferences"],
      additionalProperties: false,
    },
    handler: async (context, params) => {
      const { adminDigestUpdateItems } = await import("./admin-digest-tools");
      return adminDigestUpdateItems(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_follow_ups_delete: {
    name: "admin_follow_ups_delete",
    description:
      "This tool is destructive. Call once without confirm to preview, then call again with confirm: true to apply. Deletes a single follow-up reminder row from ThreadTracker. Provide expectedUpdatedAt (the updatedAt returned by the preview) to detect mid-flight changes.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        expectedUpdatedAt: { type: "string", format: "date-time" },
        confirm: { type: "boolean", default: false },
      },
      required: ["id"],
    },
    handler: async (context, params) => {
      const { adminFollowUpsDelete } = await import(
        "./admin-reply-tracker-tools"
      );
      return adminFollowUpsDelete(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_ai_get_settings: {
    name: "admin_ai_get_settings",
    description:
      "Read the current AI provider and model for the inbox account, plus the list of allowed providers. API keys are NEVER returned by this tool.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    handler: async (context, params) => {
      const { adminAiGetSettings } = await import("./admin-ai-tools");
      return adminAiGetSettings(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_ai_update_model: {
    name: "admin_ai_update_model",
    description:
      "Update the AI provider and/or model name for the inbox account. This tool does NOT accept API keys, secrets, or tokens — those must be configured through the web UI. Pass aiProvider='DEFAULT' to revert to the system default model (the stored API key, if any, is preserved).",
    inputSchema: {
      type: "object",
      properties: {
        aiProvider: {
          type: "string",
          description:
            "One of the allowed provider IDs returned by admin_ai_get_settings: 'litellm' (local models) or 'DEFAULT'.",
        },
        aiModel: {
          type: "string",
          description:
            "Model name as the LiteLLM gateway knows it, e.g. 'local/main'. Use '' when aiProvider is 'DEFAULT'.",
        },
      },
      required: ["aiProvider", "aiModel"],
      additionalProperties: false,
    },
    handler: async (context, params) => {
      const { adminAiUpdateModel } = await import("./admin-ai-tools");
      return adminAiUpdateModel(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_account_get: {
    name: "admin_account_get",
    description:
      "Read the bound email account's non-credential profile (name, about, signature, timezone, calendarBookingLink, role) plus read-only fields (id, email, image, createdAt, updatedAt). Also returns taskpilot: { configured, workspaceSlug, projectId } indicating whether TaskPilot integration is set up, the workspace slug and the pinned project id, if any (the raw API key is never returned). Never returns API keys, webhooks, MCP client registration, AI model, premium, or any subsystem-owned setting (cold-email, digest, reply-tracker, follow-ups, categorization, drafting, persona, writingStyle, behavior, meeting briefings).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    handler: async (context, params) => {
      const { adminAccountGet } = await import("./admin-account-tools");
      return adminAccountGet(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_cleanup_list_jobs: {
    name: "admin_cleanup_list_jobs",
    description:
      "List cleanup jobs (active + history) for this email account. Returns each job's action (ARCHIVE/MARK_READ), daysOld, instructions, and the count of threads processed.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Max jobs to return (1-200, default 50)",
        },
      },
    },
    handler: async (context, params) => {
      const { adminCleanupListJobs } = await import("./admin-cleanup-tools");
      return adminCleanupListJobs(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_cleanup_create_job: {
    name: "admin_cleanup_create_job",
    description:
      "Create a cleanup job that mass-archives or mass-marks-as-read inbox threads older than daysOld. This tool is destructive. Call once without `confirm` to preview the matched thread count; the response includes a `previewToken` you can pass back on the confirm call to detect drift. Call again with `confirm: true` to start the job.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["ARCHIVE", "MARK_READ"] },
        daysOld: { type: "number" },
        instructions: { type: "string" },
        maxEmails: { type: "number" },
        skips: {
          type: "object",
          properties: {
            reply: { type: "boolean" },
            starred: { type: "boolean" },
            calendar: { type: "boolean" },
            receipt: { type: "boolean" },
            attachment: { type: "boolean" },
            conversation: { type: "boolean" },
          },
        },
        confirm: { type: "boolean", default: false },
        previewToken: { type: "string" },
      },
      required: ["action", "skips"],
    },
    handler: async (context, params) => {
      const { adminCleanupCreateJob } = await import("./admin-cleanup-tools");
      return adminCleanupCreateJob(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_unsubscribe_list: {
    name: "admin_unsubscribe_list",
    description:
      "List unsubscribe candidates / history for this account. Senders are returned with their current status (APPROVED, UNSUBSCRIBED, AUTO_ARCHIVED, or null).",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["APPROVED", "UNSUBSCRIBED", "AUTO_ARCHIVED"],
        },
        limit: { type: "number" },
      },
    },
    handler: async (context, params) => {
      const { adminUnsubscribeList } = await import(
        "./admin-unsubscribe-tools"
      );
      return adminUnsubscribeList(context, toolParams(params));
    },
    requiredScope: "admin:read",
  },

  admin_unsubscribe_request: {
    name: "admin_unsubscribe_request",
    description:
      "Send/forward an unsubscribe request to a sender's List-Unsubscribe URL or mailto endpoint. This tool is destructive. Call once without `confirm` to preview the target sender and the chosen method (http/mailto/none). Call again with `confirm: true` to actually fire the request.",
    inputSchema: {
      type: "object",
      properties: {
        newsletterEmail: { type: "string" },
        unsubscribeLink: { type: "string" },
        listUnsubscribeHeader: { type: "string" },
        confirm: { type: "boolean", default: false },
      },
      required: ["newsletterEmail"],
    },
    handler: async (context, params) => {
      const { adminUnsubscribeRequest } = await import(
        "./admin-unsubscribe-tools"
      );
      return adminUnsubscribeRequest(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },

  admin_account_update: {
    name: "admin_account_update",
    description:
      "Update non-credential profile fields on the bound email account. Accepts ONLY: name, about, signature, timezone (IANA), calendarBookingLink (http(s) URL), role. Also accepts taskpilotApiKey (string, nullable) and taskpilotWorkspaceSlug (alphanumeric/dash, max 100 chars, nullable) — these two must always be set or cleared together; the API key is encrypted at rest and is never echoed back. taskpilotProjectId (UUID, nullable) limits TaskPilot work to one project and is set independently of those two. Unknown fields — including apiKey, webhookUrl, mcpClient*, aiModel/aiProvider/aiApiKey, premium*, coldEmail*, writingStyle, behaviorProfile, personaAnalysis, digestSchedule, follow-up flags, and provider sync state — are rejected with VALIDATION_ERROR and the row is unchanged.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: ["string", "null"],
          description: "Display name, max 200 chars",
        },
        about: {
          type: ["string", "null"],
          description: "Free-form bio, max 2000 chars",
        },
        signature: {
          type: ["string", "null"],
          description: "HTML signature, max 20000 chars",
        },
        timezone: {
          type: ["string", "null"],
          description:
            "IANA timezone string (e.g. 'America/Los_Angeles', 'Asia/Jerusalem')",
        },
        calendarBookingLink: {
          type: ["string", "null"],
          description:
            "Public booking URL (must start with http:// or https://)",
        },
        role: {
          type: ["string", "null"],
          description: "User-confirmed role, max 100 chars",
        },
        taskpilotApiKey: {
          type: ["string", "null"],
          description:
            "TaskPilot API key. Must be set or cleared together with taskpilotWorkspaceSlug. Encrypted at rest; never returned in responses.",
        },
        taskpilotWorkspaceSlug: {
          type: ["string", "null"],
          description:
            "TaskPilot workspace slug (alphanumeric and hyphens, max 100 chars). Must be set or cleared together with taskpilotApiKey.",
        },
        taskpilotProjectId: {
          type: ["string", "null"],
          description:
            "UUID; limits TaskPilot work to this project; independent of key/slug",
        },
      },
      additionalProperties: false,
    },
    handler: async (context, params) => {
      const { adminAccountUpdate } = await import("./admin-account-tools");
      return adminAccountUpdate(context, toolParams(params));
    },
    requiredScope: "admin:write",
  },
  convert_to_taskpilot_task: {
    name: "convert_to_taskpilot_task",
    description:
      "Convert an email into a TaskPilot work item. With preview=true, returns the AI-enriched draft (project, title, description, priority, labels, optional target date) without creating the task. With preview=false (default), creates the task and returns the new identifier (e.g. WEB-42). Idempotent: a second call for the same emailId returns the existing identifier.",
    inputSchema: {
      type: "object",
      properties: {
        emailId: {
          type: "string",
          description: "Email ID to convert.",
        },
        emailAccountId: {
          type: "string",
          description:
            "Optional email account id; defaults to the authorized account.",
        },
        preview: {
          type: "boolean",
          description:
            "If true, returns the AI draft without creating the task. Default false.",
          default: false,
        },
      },
      required: ["emailId"],
    },
    handler: async (context, params) => {
      const { convertToTaskpilotTask } = await import("./taskpilot-tools");
      return convertToTaskpilotTask(context, toolParams(params));
    },
    requiredScope: "email:write",
  },
};

/**
 * Get tool by name
 */
/**
 * MCP params arrive as unvalidated JSON; each tool's `inputSchema` is the
 * contract the client is held to. Narrow at this one boundary rather than
 * casting at every handler.
 *
 * ponytail: a cast, not a runtime check. Swap for zod parsing per tool if a
 * client ever sends params that do not match the advertised schema.
 */
function toolParams<T>(params: unknown): T {
  return params as T;
}

export function getTool(name: string): McpToolDefinition | undefined {
  return MCP_TOOLS[name];
}

// A broader scope implies the narrower ones it contains, per the MCP
// authorization spec. `email:write` predates `email:draft` and already granted
// draft writes, so tokens issued before the split keep working.
const IMPLIED_SCOPES: Record<string, string[]> = {
  "email:write": ["email:draft"],
  // Legacy omnibus grant. No token has ever held it, but honour it if one does.
  admin: ["admin:read", "admin:write"],
};

/**
 * Get tool definitions (without handlers) the caller is allowed to call.
 *
 * Advertising a tool the token can't invoke just burns agent turns on calls
 * that come back as errors, so an agent granted drafting but not sending
 * should not see `send_email` at all.
 */
export function getAllTools(userScopes?: string[]): Tool[] {
  return Object.values(MCP_TOOLS)
    .filter((tool) => !userScopes || hasRequiredScope(tool, userScopes))
    .map(({ handler, requiredScope, ...tool }) => {
      const { title, ...annotations } =
        TOOL_METADATA[tool.name] ?? unclassifiedMetadata(tool.name);
      return { ...tool, title, annotations };
    });
}

/**
 * Check if user has required scope for tool
 */
export function hasRequiredScope(
  tool: McpToolDefinition,
  userScopes: string[],
): boolean {
  return userScopes.some(
    (scope) =>
      scope === tool.requiredScope ||
      IMPLIED_SCOPES[scope]?.includes(tool.requiredScope),
  );
}

/**
 * The scope list for an insufficient_scope challenge: what the token already
 * has plus what the call needs. A client re-consents to exactly this string,
 * so naming only the missing scope would make it drop the ones it had.
 * Ordered like MCP_SCOPES so the string is stable.
 */
export function challengeScopes(granted: string[], required: string): string {
  const wanted = new Set([...granted, required].filter(Boolean));
  const known = Object.keys(MCP_SCOPES).filter((scope) => wanted.has(scope));
  const unknown = [...wanted].filter((scope) => !(scope in MCP_SCOPES));
  return [...known, ...unknown].join(" ");
}

// A tool missing from TOOL_METADATA (the registry test forbids it) is described
// as the most cautious thing it could be, so a person is asked before it runs.
function unclassifiedMetadata(name: string) {
  return {
    title: name,
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  };
}
