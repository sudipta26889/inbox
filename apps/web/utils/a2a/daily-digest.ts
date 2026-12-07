import {
  getRemoteAgentUrls,
  resolveA2aEndpoint,
  sendA2aMessage,
} from "@/utils/a2a-client";
import type { Logger } from "@/utils/logger";
import { buildMorningReport } from "@/utils/morning-report/build";
import { redis } from "@/utils/redis";

// Kept two days so a subscriber that misses a morning can still fetch
// yesterday's. ponytail: Redis with a TTL, not a table — nothing reads this
// back beyond the next day. Move to Prisma if digest history is ever wanted.
const DIGEST_TTL_SECONDS = 60 * 60 * 48;
// The remote agent runs its whole turn before answering and can be slow. This
// runs after the report is delivered, so waiting delays nobody's report.
const DIGEST_PUSH_TIMEOUT_MS = 30 * 60 * 1000;

export type DailyDigest = {
  userId: string;
  date: string;
  generatedAt: string;
  since: string;
  text: string;
  accounts: { emailAccountId: string; email: string }[];
  readEmailAccountIds: string[];
  failures: { emailAccountId: string; email: string; error: string }[];
  uncheckedCount: number;
};

export async function buildDailyDigest({
  userId,
  date,
  now,
  logger,
}: {
  userId: string;
  date: string;
  now: Date;
  logger: Logger;
}): Promise<DailyDigest> {
  const report = await buildMorningReport({ userId, now, logger });
  return {
    userId,
    date,
    generatedAt: now.toISOString(),
    since: report.since.toISOString(),
    text: report.text,
    accounts: report.accounts,
    readEmailAccountIds: report.readEmailAccountIds,
    failures: report.failures,
    uncheckedCount: report.uncheckedCount,
  };
}

/**
 * Push the digest to the outbound agent allowlist (`A2A_REMOTE_AGENTS`).
 *
 * Deliberately NOT the inbound clients' `A2aWebhookConfig` URLs: those are
 * client-supplied, and `queueWebhook` never checks token validity, so revoking
 * a client's tokens would not stop content going to it. This list lives in env,
 * so turning an agent off is deleting a line.
 */
export async function pushDailyDigestToRemoteAgents({
  digest,
  logger,
}: {
  digest: DailyDigest;
  logger: Logger;
}) {
  const agentUrls = getRemoteAgentUrls();
  if (!agentUrls.length) {
    logger.info("No remote A2A agents configured, skipping digest push");
    return { pushed: 0, failed: 0 };
  }

  const results = await Promise.allSettled(
    agentUrls.map(async (agentUrl) => {
      const endpoint = await resolveA2aEndpoint(agentUrl);
      const result = await sendA2aMessage(
        endpoint,
        {
          text: `Daily inbox digest for ${digest.date}\n\n${digest.text}`,
          data: {
            kind: "inbox.daily_digest",
            date: digest.date,
            generated_at: digest.generatedAt,
            since: digest.since,
            text: digest.text,
            accounts: digest.accounts.map((account) => account.email),
            failed_accounts: digest.failures.map((failure) => failure.email),
          },
          contextId: `inbox-digest-${digest.date}`,
        },
        { timeoutMs: DIGEST_PUSH_TIMEOUT_MS },
      );

      if (result.error) throw new Error(result.error.message);
      return result;
    }),
  );

  const failed = results.filter((r) => r.status === "rejected").length;

  // Name and a short message only: nothing here may carry the digest text.
  results.forEach((result, index) => {
    if (result.status !== "rejected") return;
    const reason = result.reason;
    logger.warn("Remote agent digest push failed", {
      agentUrl: agentUrls[index],
      error: reason instanceof Error ? reason.name : "unknown",
      message: (reason instanceof Error
        ? reason.message
        : String(reason)
      ).slice(0, 200),
    });
  });

  logger.info("Pushed daily digest to remote agents", {
    agents: agentUrls.length,
    pushed: agentUrls.length - failed,
    failed,
  });

  return { pushed: agentUrls.length - failed, failed };
}

export async function saveDailyDigest(digest: DailyDigest) {
  await redis.set(getDigestKey(digest.userId, digest.date), digest, {
    ex: DIGEST_TTL_SECONDS,
  });
}

export async function getDailyDigest({
  userId,
  date,
}: {
  userId: string;
  date: string;
}) {
  return redis.get<DailyDigest>(getDigestKey(userId, date));
}

/**
 * Calendar date in a given IANA timezone, as YYYY-MM-DD.
 * Digests are keyed by the user's local day, not UTC's.
 */
export function getLocalDate(timeZone: string, now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function getLocalHour(timeZone: string, now = new Date()) {
  return Number.parseInt(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour: "2-digit",
      hour12: false,
    }).format(now),
    10,
  );
}

function getDigestKey(userId: string, date: string) {
  return `a2a-digest:${userId}:${date}`;
}
