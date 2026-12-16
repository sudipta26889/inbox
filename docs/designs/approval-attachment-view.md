# View attachments from the approval card

Status: reviewed against the code and corrected, 2026-12-16. Paths are under `apps/web`.

## Problem
A send with files waits for a DharaHIL approval, but the reviewer only sees file names (masked in Slack and Telegram)
and sizes (dashboard only). A wrong file under a sensible name looks fine. The reviewer must be able to open the exact
files before approving, without the files being uploaded to a chat service.

Second gap: an approval is bound to file **names** (`sendFingerprint`). A same-name file swapped between the approval
and a later send (compose draft, scheduled mail) still passes.

Third gap: inline files are sent but not listed. `parseMessage` moves them to `inline`, so `send_draft` and forwards
omit them from the card, while `attachmentsForCard` lists them for a compose draft. The two ends then disagree, and a
scheduled Gmail mail with a pasted image raises a second card at its send time.

## Decision
The card gets one link, `attachments_link`, to a signed-in Inbox page listing the files. Nothing is copied to a
database, Redis or disk: the code that waits for the decision runs in the web process that will send, so it registers
the files in memory for the length of the wait and removes them in `finally`.

### 1. One byte helper, one lister per provider
- `attachmentBytes(attachment)`: a Buffer as is; a string decoded by its `encoding`, UTF-8 when there is none (what
  nodemailer does). Streams, paths and anything else: refused while the gate is on. Used by `payloadAttachments`, both
  `mailerAttachmentInfo` copies (merged into one) and the Outlook upload, so hashed bytes are the sent bytes. The
  Outlook upload must stop guessing base64 and stop silently dropping content it can't read.
- Mailbox files: the card, the hash, the page and the send-time read all use one lister per provider, the one behind
  `getDraftAttachments`. It includes inline parts and names unnamed files "attachment". Forwards list the source
  message the same way.
- A compose forward with a `providerDraftId` lists the draft only: it already holds the forwarded files.

### 2. Files carry a hash and a loader
`AttachmentInfo` gains `sha256?`, `inline?` and `load?: () => Promise<Buffer>`. `load` is removed explicitly before
tool args, `hashOf`, the approval memo or a log sees the object.

| Path | Bytes |
|---|---|
| `sendEmailWithHtml`, `replyToEmail` (also calendar RSVP, rule notifications, MCP) | the in-memory `content` |
| Gmail `forwardEmail` | downloaded before the gate (today: after it); the same Buffers are sent |
| Gmail forward in `sendEmailWithHtml` | already loaded before the gate |
| Outlook forwards | fetched from the source message. Graph makes the copy after approval |
| `sendDraft` (both providers) | fetched from the draft version being approved |
| `attachmentsForCard` (compose, undo-send, scheduled) | payload content, or the draft / source message |
| `approvalFromScheduledEmail` without a memo | payload content |

- Files are read only when a card is raised or a fingerprint is compared, never twice for one decision. Outlook's
  forwarded list becomes lazy; a pre-approved send must not fail because a listing failed.
- Mailbox files are hashed from the existing streams, one at a time, up to 25 MB in total; above that the send is
  refused with a clear message. Draft and forward loaders read again on view instead of holding the bytes, and the
  view refuses bytes whose hash differs.
- Unreadable file: no card, no send, as today when the list can't be read.
- Outlook item/reference attachments have no bytes: listed as "can't be opened here" and bound by id and type.

### 3. Approval is bound to content
- `sendFingerprint` uses `[filename, sha256 or id+type]`. Forwarded files go into the fingerprint too.
- The idempotency `contentHash` includes the hashes, so different files never share a card.
- `approveDraftSend` hashes once, in the `before` read. `after` compares `version` and the text fields: a Gmail draft
  has a new message id after every rewrite, and the Outlook version is its attachment ids.
- A memo entry without a hash (approved before this release) is hashed from the stored payload, which is the approved
  record. A mailbox-draft row without hashes falls back to comparing names, as today, so nothing scheduled before the
  release raises a card at night. ponytail: remove the fallback once those rows are sent.

### 4. In-memory registry
`utils/mail/approval-attachments.ts`: a `Map` on `globalThis` (route bundles do not share module state).
- `viewId` = hex SHA-256 of mailbox id, operation id and `contentHash`. Deterministic, because a retry joins the open
  card, which already shows the link, and the gateway refuses a retry whose args differ. Without an operation id a
  random value goes in, as in the idempotency key. It is an identifier, not a credential.
- Reference counted: two waits can share a card, and one must not remove the other's entry.
- Removed in `finally` around the approval loop: approve, reject, expiry and errors all clean up.
- A restart loses the entry together with the wait that would have sent the mail.

ponytail: one web process only, like the draft rewrite queue. Several replicas would need shared storage.

### 5. The card
With at least one file, `askReviewer` adds `attachments_link` right after the files and passes `display_hints`. The
dashboard shows only hinted fields, so the hints list **every** tool arg: `url` for the link, `markdown` for body,
notices, signature and quoted history (the only type that keeps line breaks), `json` for the file lists, `text`
otherwise. `emailCardArgs` allowlists the link. The link stays out of `contentHash`. Cards without files are unchanged.

No gateway change. Release step, before the merge: the owner registers the Inbox origin on the app's link origins.
Until then chat shows a masked but clickable link, so the page answers a masked id with "open this from the dashboard".

### 6. Page and file route
- `/approval-files/[viewId]`: server page outside the mailbox path. Signed out: `/login?next=…`. Shows recipients,
  subject, and per file: name, size, detected type, "inline" if it is, and "Open" (PDF, PNG, JPEG, GIF, WebP) or
  "Download".
- `GET /api/approval-files/[viewId]/[index]`: the bytes.

Both require the signed-in user to have the mailbox (`accessibleEmailAccountWhere`). Unknown, finished and not-yours
give one identical answer: "not waiting for approval any more, or it belongs to another login".

File responses (a forwarded file is attacker-controlled):
- The type comes from magic bytes, never from the declared type. Only the five types above are `inline`; everything
  else, HTML and SVG included, is `application/octet-stream` with `Content-Disposition: attachment`.
- `nosniff`, `Cache-Control: private, no-store`.
- CSP `default-src 'none'; frame-ancestors 'none'` as a `headers()` entry in `next.config.ts` **after** the general
  one, as for `/sw.js`: config headers win over route headers, so one set in the route would never be sent.
- Opens in a new tab with `rel="noopener noreferrer"`; no frames.
- A warning when the extension and the detected type disagree. Control and bidirectional characters in names are
  neutralised.
- Hash mismatch or failed read: 409 / 502, never other bytes. Logs carry ids and sizes, no file names.

## Not in scope
Approving from the page; previews of Office files; virus scanning; calendar and A2A approvals.

## Checks
1. Each path in the table: the card has a link; the route returns bytes with the SHA-256 of the bytes sent.
2. Same-name, same-size swap after approval (compose draft, scheduled, draft send): asks again or refuses.
3. No false mismatch, so exactly one card: base64 payload file, plain-string ICS, unnamed file, scheduled Gmail draft
   with an inline image, draft with card edits, attached email (`message/rfc822`).
4. Approve, reject, expire, throw: the entry is gone. Two waits on one key: the first to finish keeps the entry.
5. Same operation and content: same link. Different bytes, same names: different key and link.
6. No session, other user, unknown id: no file details. Owner and shared user: allowed.
7. HTML or SVG named `.pdf`: download only, with a warning. Real PDF and PNG: inline.
8. A forward with a PDF marked inline lists it. A compose forward lists only what its draft holds.
9. No bytes, loader or file name in logs; no link or hints without files; the hints list every arg.
10. Over HTTP on a running server: the file route's CSP is the strict one, and a PDF opens under it.
