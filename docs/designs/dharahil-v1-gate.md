# Design: move Inbox to DharaHIL `POST /v1/gate`

Status: APPROVED to build v3 (owner via GuardianAI, 2026-12-20), behind a switch that stays OFF in production until the gateway fix is live. Owner request 2026-12-20.
Lead: inbox-lead. Gateway contract: `/Volumes/Storage/Workspace/DharaHIL/gateway/EGM.md` (gateway 7658499).

## Why
- Today `runApprovalLoop` in `utils/dharahil/client.ts` sends `POST /v1/requests`, then polls `GET /v1/requests/{id}`
  every 3 s until a decision or the request's `expires_at`. Inbox owns the loop and the idempotency key.
- `/v1/gate` asks and waits in one call (up to 50 s; on `pending` send the same body again). The gateway derives the
  key from `run_id`, `tool_name`, `tool_args`. An approval opens the gate one time (claim), and a disconnected caller
  does not claim. This closes the gap "an approval that comes after the caller gave up still executes".

## Blocker (gateway, requested 2026-12-20, routed by GuardianAI as a privacy fix)
1. `GateBody` must accept optional `tool_args_redacted` (our `cardArgs`), and for requests tagged `masked` the card
   must show those values exactly as `POST /v1/requests` does (PR #11). Today `gate.py` stores `{}`, so a card shows
   `redact(tool_args)`: full addresses, subjects and body text in Slack and Telegram.
2. Inbox needs a runtime proof that the running gateway has (1): `GateBody` ignores unknown fields, so an old gateway
   would drop `tool_args_redacted` without an error. Ask for `/healthz` to report `"gate_card_args": true` (or
   `extra="forbid"` on `GateBody`). Without the proof Inbox keeps the old transport (see "Transport switch").

## Callers (who uses what)
- `runApprovalLoop` callers (move to `/v1/gate`): `utils/mail/send-approval.ts`,
  `utils/mcp-server/tools/calendar-tools.ts`, `utils/dharahil/require-approval.ts` (used by `dry-run.ts`,
  `admin-cleanup-tools.ts`, `admin-unsubscribe-tools.ts`, `email-tools.ts` delete_draft, and
  `utils/ai/rule-action-approval.ts`).
- A2A (`utils/a2a/dharahil-integration.ts`) does NOT call `runApprovalLoop`: it calls `beforeExecute`,
  `fetchDecision`, `pollForDecision` directly and a cron polls later. It stays on `/v1/requests`. These three methods
  stay unchanged, with their tests. Never mix the two APIs for one request.

## Transport switch
- `runApprovalLoop(request)` keeps its signature and returns the same `DharaHILDecision` type. Inside, it uses the
  gate transport only when BOTH: (a) the server env switch `DHARAHIL_GATE_TRANSPORT` is `on` (default off; not set
  in the production stack Env, so production stays on `/v1/requests`), and (b) `GET /healthz` on the gateway reports
  `"gate_card_args": true` (cached 5 min). Else the current transport. A failed or slow capability check (5 s
  timeout) = old transport, never "gate without card args".
- New env key, per AGENTS.md: `.env.example`, `env.ts` (server, `z.enum(["on","off"]).optional()`), `turbo.json`,
  `deploy/stack.yml` as `${DHARAHIL_GATE_TRANSPORT:-}`. Nobody sets it in the stack Env in this change.
- `DharaHILContext.idempotencyKey` stays (A2A uses it). The gate transport does not send it. Existing tests that
  assert it stay valid.

## Request body
`run_id`, `tool_name`, `tool_args`, `tool_args_redacted` (= `cardArgs`, required on this transport: every caller
already sets it; if a caller has no `cardArgs`, send the client-side `redactArgs(tool_args)` as today), and
`context_summary`, `agent_id`, `risk_level`, `tags` (add `masked` when `cardArgs` is set, as today), `metadata`,
`display_hints`, `wait`. Not sent: `tenant_id`, `step_id`, `idempotency_key`, `webhook`. `app_id` is not sent: the
Inbox key is app-bound (verify once: a tenant-wide key answers 400, which fails closed).

## run_id rules (the gate key is `[run_id, tool_name, tool_args]`)
A retry of the same logical action must reuse its card; two different actions must never share one; changed content
must never reuse an old approval. Never use `Date.now()` in a gate `run_id`.

The values below are `context.gateRunId`; the gate sends `gateRunId ?? runId`. `context.runId` keeps its earlier value
on every caller, because "run" standing approvals on the old transport depend on it.
- Sends: `operationId`; else `threadId`; else `send_<sha256 of canonicalJson(toolArgs), 16 hex>`.
- Calendar: `calendar_<op>_<emailAccountId>` (`op` = create / update / delete / respond); the event and its fields
  are in `tool_args`.
- MCP admin tools and delete_draft: `<toolName>_<emailAccountId>`; the target id is in `tool_args`.
- Rule actions: `rule_<action.id>_<email.id>`, and `tool_args` gets `actionHash` = sha256 (16 hex) of the canonical
  raw action fields (url, integration args, Home Assistant payload, task text, folder), so a changed action never
  reuses an old approval. The hash is not secret; the raw fields stay out of `tool_args`.
- Every executed value must be in the key. Where `tool_args` does not list one, it gets `paramsHash` = sha256
  (16 hex) of the canonical params (`utils/dharahil/params-hash.ts`): calendar create/update/delete/respond,
  unsubscribe (full target URL), and sends (raw HTML, thread, threading headers, draft id, mailbox). `actionHash`
  includes `haEntityId`. Not hashed: `executedRule` metadata in webhook and Home Assistant payloads (it changes on
  each rerun, which must reuse its card). Cleanup, the admin deletes and delete_draft already list every executed
  value.
- Deliberate effect: after a reject, the same arguments under the same `run_id` answer `deny` again for the claim
  window (900 s) without a new card. The human said no to exactly that.

## Wait loop
- First call `wait: 50`. Each later call `wait: min(50, seconds until deadline)`. Each `fetch` has
  `AbortSignal.timeout((wait + 5) * 1000)` (below the proxy's 60 s). Aborting is safe: no claim without a connection.
- Deadline = the first answer's `expires_at`; if absent, 75 minutes after the first call (today's longest card).
  At the deadline -> EXPIRED.
- `request_id` must stay the same across `pending` answers; a changed `request_id` -> ERROR (stops a loop that would
  open a new card after expiry).
- Transient (network error, abort, 429, 502, 503, 504): retry the same body after 3 s, at most 5 times in a row, within
  the deadline. Any other non-200 (400, 401, 403, 404, 409, 413, 422, 500) -> ERROR. Bad JSON -> ERROR.
- A lost answer after a claim makes the retry answer "already used" (`deny` + `APPROVED`): it fails closed; the
  action does not run. The caller sees "approval unavailable".

## Answer -> DharaHILDecision (decision first, then status; anything not listed -> ERROR)
| decision | status | result |
|---|---|---|
| allow | APPROVED (with `tool_args`) | APPROVED, `approved_args` = answer `tool_args` |
| allow | GRANTED (with `tool_args`) | APPROVED (standing approval) |
| allow | ALLOW (with `tool_args`) | AUTO_ALLOWED (as today for a policy allow) |
| allow | any, without `tool_args` | ERROR |
| deny | REJECTED or DENY | REJECTED |
| deny | EXPIRED | EXPIRED |
| deny | REVISE_REQUESTED | REVISE, `revise_input` from the answer |
| deny | anything else (for example APPROVED = already used, wrong tool) | ERROR |
| pending | PENDING | keep waiting |
`reason` from the answer goes to `decision.reason` unchanged; `decided_by` and `choice` map to today's fields.
- `edited` = `canonicalJson(answer tool_args) !== canonicalJson(sent tool_args)`. Move `canonicalJson` and
  `canonicalize` from `send-approval.ts` to `utils/dharahil/params-hash.ts` (one copy). JSONB reorders keys and drops
  `undefined`; a plain `JSON.stringify` compare would mark every approval as edited.
- Execute the answer's `tool_args`, never our own copy. The send path applies edits through `editsFrom` (unchanged);
  the other callers refuse an edited approval (unchanged).

## Sends: one card for each operation
Today the gateway refuses (409) a second request for the same `operationId` while the first is open, and Inbox
reports "approval unavailable" (`approveSendOperation`). The gate opens a second card for changed content. Keep the
rule in Inbox: while waiting, hold Redis key `inbox:approval-open:<emailAccountId>:<operationId>` = payload hash,
TTL = deadline. A call for the same operation with a different hash while it exists -> "approval unavailable". Delete
the key when the loop ends.

## Logging
- Never log a gate answer body, its `tool_args` or its `receipt` (EGM: never log a receipt). Log only `decision`,
  `status`, `request_id`, `version`, HTTP status, elapsed time. The old transport's `fullResponse` log line is not
  copied. A test asserts the logger never gets the answer's `tool_args` or `receipt`.

## Receipts
Not used in this change. Ignore the field; never log it.

## Tests (each with its expected DharaHILDecision)
In `utils/dharahil/client.test.ts`, rewrite the `runApprovalLoop` tests for the gate transport (the old-transport
tests move under "capability absent"): allow+APPROVED -> APPROVED with answer args; edited allow -> `edited` true;
reordered keys only -> `edited` false; allow+GRANTED; allow+ALLOW -> AUTO_ALLOWED; allow without args -> ERROR;
deny+REJECTED -> REJECTED; deny+EXPIRED -> EXPIRED; deny+REVISE_REQUESTED -> REVISE; deny+APPROVED -> ERROR;
pending then allow -> APPROVED with 2 calls and the same body; pending to deadline -> EXPIRED; changed request_id ->
ERROR; 502 then allow -> APPROVED; 6 transient errors -> ERROR; 400 -> ERROR; fetch abort -> retried; body has
`tool_args_redacted` = `cardArgs` and `masked` tag; capability absent -> old transport; nothing logs `tool_args` or
`receipt`. Callers: rule actions get `run_id` `rule_<action.id>_<email.id>` and `actionHash`; send same operation with
a different hash while open -> "approval unavailable". All other existing caller tests pass unchanged.

## Rollout
1. Gateway change and capability flag land (blocker).
2. Inbox PR on a branch; review by a session that did not write it.
3. Before the first live call: tell GuardianAI. Live test: one own-address send_draft only; no emergency or payment
   text. Check the Slack card shows masked to/from, subject, isReply, body size, and the mail arrives once.
4. `/api/health` shows the new SHA; GuardianAI reports no new error lines.
