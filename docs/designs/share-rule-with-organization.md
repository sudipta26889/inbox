# Share a personal rule with an organization

Status: reviewed (2026-12-01), ready to build. Fork-only.

## Problem
Organization rules (`OrganizationRule`) are copied into every member's mailbox as managed `Rule` rows (`utils/organizations/rules.ts`). But the only way to make one is to write it from scratch on `/organization/<id>/rules`. An organization whose owner built their rules as personal rules has nothing to share: in production, `OrganizationRule` is empty for every organization, and a member who joins gets no rules.

Writing the same rules again as organization rules does not help either: the sync also copies them back to the owner's mailbox, so the owner ends up with each rule twice and both copies act on the same email (two labels, two drafts).

## Change
A "Share with organization" item in a personal rule's menu (`app/(app)/[emailAccountId]/assistant/Rules.tsx`).
- Shown only for personal rules (`organizationRuleId` null, `systemType` null) on an account that is an owner/admin member of at least one organization. With several such organizations, the item lets the user pick one.
- Confirm dialog: names the organization; lists any action that sends to a fixed address or URL (forward, send, reply with to/cc/bcc, webhook), because every member's matching mail will go there; notes that learned sender patterns are not shared.
- New server action `shareRuleWithOrganizationAction` (`utils/actions/organization-rule.ts`, `actionClient`) with `{ ruleId, organizationId }`:
  1. Authorize by the **email account**, not the user: `member.findUnique({ organizationId_emailAccountId: { organizationId, emailAccountId: ctx.emailAccountId } })` and `hasOrganizationAdminRole`. A user's other account must not lend its role.
  2. Load the rule by `id_emailAccountId`. Refuse a system rule, a rule with `staticAttachments` or `AttachmentSource` rows (they point at the sharer's Drive), and anything `assertOrganizationRuleActionsSupported` rejects. If the rule is already linked to an org rule of this same organization, skip to step 5 (retry after a half-done share). If it is linked to any other org rule, refuse.
  3. Resolve each action's current label/folder **name** from `labelId`/`folderId` through `EmailProvider`, because stored names can be stale and the copy keeps names only.
  4. One nested write (atomic, not a dynamic transaction): `prisma.rule.update({ where: { id_emailAccountId, organizationRuleId: null }, data: { organizationRuleMemberEnabled: true, organizationRule: { create: { organizationId, sharedFromEmailAccountId, …fields, enabled: true, actions: { createMany } } } } })`. Do **not** call `createOrganizationRule`: it syncs before the link exists and makes the duplicate.
  5. `syncOrganizationRuleToMembers` (idempotent). Return how many members got a renamed copy (`Name (2)`) because they already had a rule with that name; the UI shows it.
- Schema: `OrganizationRule.sharedFromEmailAccountId String?` (relation to `EmailAccount`, `onDelete: SetNull`). Additive migration.
- Never lose the sharer's rule: before an org rule is deleted (`deleteOrganizationRule`), and when the sharer leaves or is removed (`deleteMemberOrganizationRuleCopies`), first detach it: `rule.updateMany({ where: { organizationRuleId, emailAccountId: sharedFromEmailAccountId }, data: { organizationRuleId: null, organizationRuleMemberEnabled: null } })`. Its history, feedback and learned-pattern group stay.
- The shared rule is read-only in the sharer's mailbox (existing managed-rule behaviour) and is edited on the organization's Rules page.

## Review outcome (Goldfish, 2026-12-01)
Adopted: nested write and idempotent retry (blocker 1); detach instead of cascade (blocker 2); resolve label/folder names (3); refuse attachments and warn on fixed recipients (4); report renamed copies (5); authorize by email account (6); share as enabled (7). Accepted as is: `promptText`/`displayOrder` stay on the source only; shared rules drop out of rule export; members start without the sharer's learned patterns.

## Decided during build
- `GET /api/user/organization-membership` also returns `adminOrganizations` (every org where this account is owner/admin) for the menu.
- A rule whose only matching comes from learned sender patterns (no instructions and no from/to/subject/body) is refused: members' copies would match nothing.
- The dialog says when sharing turns a disabled rule on.
- When the sharer leaves, their shared rules are detached and `sharedFromEmailAccountId` is cleared for that organization's rules.
- A missing label/folder with no stored name refuses the share; a stored name is used if the provider no longer has the id.

## Not done
- Sharer leaves and rejoins: they get a `Name (2)` copy next to their own rule (known limit).
- Sharing several rules at once.
- An "Edit in organization" shortcut on the sharer's read-only rule.

## Done when (pass/fail)
1. Unit tests: sharing creates one `OrganizationRule`, links the source (no second rule on the source account), and gives each other member one copy; a managed rule, a system rule, a messaging-channel action and `staticAttachments` are refused; a non-admin account is refused even when the same user is admin through another account; a retry after the link step re-syncs instead of failing; deleting the org rule, or the sharer leaving, turns the sharer's rule back into a personal rule (not deleted); a disabled source is shared enabled; label names come from the provider, not the stored name.
2. Production: from the SSS owner's account, share one rule; the owner's Gmail gets exactly one copy, and the SSS owner's account still has exactly one rule with that name.
