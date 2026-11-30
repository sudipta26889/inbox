# Multi-organization membership

Status: approved by owner 2026-11-30 ("go ahead, ship it"). Upstream (elie222/inbox-zero) still enforces one org per email account as of 2026-11-30, so this is fork-only.

## Goal

One `EmailAccount` can be a member of several `Organization`s. Concretely: an account that already owns one org can accept an invitation to a second org.

## Today

- `Member` has `@@unique([emailAccountId])` (`apps/web/prisma/schema.prisma`) besides `@@unique([organizationId, emailAccountId])`. `EmailAccount.members` is already `Member[]`.
- Guards throw "You can only be part of one organization at a time" / "already a member of an organization": `createOrganizationAction`, `acceptInvitation`, `createOrganizationAndInviteAction` (`apps/web/utils/actions/organization.ts`).
- `autoJoinOrganization` (`apps/web/utils/auth.ts`) upserts on `where: { emailAccountId }`.
- Several reads take "the" membership by `emailAccountId` and so would pick an arbitrary org.

## Change

### Data
- Drop `@@unique([emailAccountId])`, add `@@index([emailAccountId])`. Keep `@@unique([organizationId, emailAccountId])`.
- One Prisma migration. Data is unchanged; rollback = database restore (per AGENTS.md).

### Writes
- Remove the three one-org guards. `acceptInvitation`: look up membership by `organizationId_emailAccountId`; if present, mark invitation accepted and return (idempotent); else create.
- `autoJoinOrganization`: upsert on `organizationId_emailAccountId`.
- `updateAnalyticsConsentAction`: input gains `organizationId`; update only that org's member row.

### Reads that must name an org
- `GET /api/user/organization-membership`: optional `organizationId` query param; when given, return that org's membership; else the account's first membership by `createdAt` (stable, not arbitrary). Response shape unchanged.
- `useOrganizationMembership` passes `organizationId` when the page has `useParams().organizationId`.
- Org-admin analytics gate (`utils/middleware.ts` + `utils/organizations/access.ts`): consent is per org. Allow when there exists an org in which the caller is admin AND the target's member row in that same org has `allowOrgAdminAnalytics`.
- `/[emailAccountId]/organization` page: 0 orgs → create page; 1 → redirect as today; more → simple list of org links.
- `useCurrentOrganization` / NavUser: show a link per org (list), not only the first.
- `setup-progress`: aggregate across memberships (owner of any, has any org, team members in any).
- Settings `canInviteMembers`: no membership or admin in any org.
- `OrgAnalyticsConsentSection`: one toggle per membership.

### From Goldfish review (2026-11-30)
- Premium (`User.premiumId` is single): on accept, claim the org's premium only when `user.premiumId` is null or already equals it. On member removal, disconnect only when `user.premiumId` equals that org's premium and no remaining membership is in an org sharing that premium. (Prod bypasses premium checks, but keep the data right.)
- `app/(app)/[emailAccountId]/usage/page.tsx`: org-admin view must also require `hasOrgAdminAnalyticsConsent`.
- Team comments: `app/api/team-comments/conversations/route.ts` memberships `orderBy: { createdAt: "asc" }`; scope `countUnreadConversations` to the chosen `memberId` so the badge matches `/shared`.
- `/api/user/organization-membership`: `hasPendingInvitationToOrg` must not be forced `false` when a membership exists; count only pending, unexpired invitations to orgs the account is not already in.
- Concurrent accept: on duplicate-key (P2002) from `member.create`, re-read the member and mark the invitation accepted.
- Already a member of the invited org: mark accepted, keep the existing role (no silent promotion).
- Trust note: joining an org copies its shared rules (including forward/send/webhook/delete actions) into the member's mailbox. Unchanged behaviour, now per org.

### Deliberately not done (ponytail)
- No global "active org" switcher or persisted selection. Pages outside `/organization/[organizationId]` that need one org (team-comments nav `use-team-nav`, `/shared`) use the first membership by `createdAt`. Add a switcher when a multi-org user actually uses team comments across orgs.
- Billing semantics unchanged: billing-access already flattens all memberships ("any admin").

## Done when (pass/fail)
1. `pnpm test` for touched files passes, including new tests: an account accepts invitations to two different orgs and ends with two `Member` rows; accepting the same invite twice is idempotent; consent toggle changes only the named org; analytics gate denies when consent is given in a different org than the caller's admin org.
2. Migration applies cleanly on the dev database.
3. Production: `/api/health` reports the merge SHA; an account already in one org accepts a pending invitation to another and is a member of both; existing org pages still load.
