# Organization invitations through the inviter's mailbox

Status: owner approved sending system mail through the connected admin mailbox (2026-12-01). Narrowed after Goldfish review (below). Fork-only.

## Problem

Organization invitations are delivered only through Resend (`sendOrganizationInvitation` → `@inboxzero/transactional-email`). This deployment has no Resend key, so the package logs "Resend is not configured" and returns, and `inviteMembersAction` reports success. Invitations were never delivered.

Most other system mail does not have this problem: digests, meeting briefings and recaps already fall back to the user's own mailbox through `utils/email/send-notification-email.ts` when Resend is not configured.

## Why not one global system mailbox (rejected after review)

A provider registered in `instrumentation.ts` for all transactional mail would: put email sign-in codes on Slack approval cards and in a Sent folder (account takeover risk); double or drop approval on cold-email notices; risk a separate module instance under Turbopack; block request paths (invoices, bookings, AI usage guard) on human approval; and fill one mailbox's Sent folder with every user's mail while its rules act on replies. Out of proportion to the actual gap.

## Change

1. `sendOrganizationInvitation` sends through `sendNotificationEmail` (`utils/email/send-notification-email.ts`), from the **inviting admin's own connected mailbox** (`inviterMember.emailAccountId`).
   - `sendViaResend`: the existing Resend send (unchanged upstream behaviour when a key is set).
   - `renderHtml`: render the existing invitation template (`packages/transactional-email/emails/invitation`); export a render helper from the package if none exists, as was done for the cold-email notice.
   - `operationId`: `organization-invitation:<invitationId>`, so a retry joins the open DharaHIL card instead of raising another.
   - Approval: one DharaHIL card on the inviter's mailbox (owner's rule: every outbound email is approved).
2. `inviteMembersAction` and `createOrganizationAndInviteAction` must not wait for the human decision. Create the invitation, return `success: true` for it, and run the send in `after()`. If the send fails or is rejected, delete that pending invitation and log at error level (the admin can re-invite). The inviter sees the invitation in the pending list immediately.
3. `sendNotificationEmail`: rethrow `SendNotApprovedError` from the Resend branch's catch, so a rejected card never falls back to a second send (review finding 4; affects every caller).
4. The transactional package's silent skip stays as is for other callers (out of scope here).

## Not done
- Reconnection, action-required, invoice, booking and cold-email notices still need Resend. Revisit per path if the owner wants them.
- No global system mailbox; no sign-in codes by mailbox.

## Done when (pass/fail)
1. Unit tests: with no Resend key, inviting sends through the inviter's mailbox with operationId `organization-invitation:<id>`; with a Resend key, Resend is used; a rejected/failed send deletes the pending invitation; the invite action returns before the send completes (send runs in `after()`); `sendNotificationEmail` does not fall back after `SendNotApprovedError`.
2. Production: an admin invites an address; one DharaHIL card appears; after approval the invitation email is in the inviter's Sent folder and arrives at the invitee.
