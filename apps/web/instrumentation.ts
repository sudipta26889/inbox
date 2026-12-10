/* eslint-disable no-process-env */
import * as Sentry from "@sentry/nextjs";
import { beforeSend, beforeSendTransaction } from "@/utils/sentry-scrub";

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // this is your Sentry.init call from `sentry.server.config.js|ts`
    Sentry.init({
      dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
      // Adjust this value in production, or use tracesSampler for greater control
      tracesSampleRate: 0.1,
      // Setting this option to true will print useful information to the console while you're setting up Sentry.
      debug: false,
      // Redact PII/secrets before sending to Sentry (third party).
      beforeSend,
      beforeSendTransaction,
      // uncomment the line below to enable Spotlight (https://spotlightjs.com)
      // spotlight: process.env.NODE_ENV === 'development',
    });

    // MQTT connects lazily on first publish otherwise, so the "online"
    // announcement doesn't fire until the next cron pass — up to a cron
    // period of every restart/deploy reporting inbox/availability as
    // "offline" (the last will from the previous process) while the app is
    // actually healthy. Connecting here makes boot itself the trigger.
    // Node-only: MQTT uses TCP sockets, unavailable on the edge runtime.
    // Awaited so the service marks itself BEFORE the first request can call
    // publishMqtt. Only a client created after that mark registers the last
    // will, so an unawaited import leaves a window where the first publisher
    // connects will-less and nothing ever claims the availability topic.
    await import("@/utils/mqtt/client")
      .then(({ connectMqtt }) => connectMqtt())
      .catch(() => {});

    // shortcut: diagnostic for the gpt-oss-20b caller hunt (Dec 2026); remove once found.
    await installUnexpectedModelGuard().catch(() => {});
  }

  // This is your Sentry.init call from `sentry.edge.config.js|ts`
  if (process.env.NEXT_RUNTIME === "edge") {
    Sentry.init({
      dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
      // Adjust this value in production, or use tracesSampler for greater control
      tracesSampleRate: 0.1,
      // Setting this option to true will print useful information to the console while you're setting up Sentry.
      debug: false,
      // Redact PII/secrets before sending to Sentry (third party).
      beforeSend,
      beforeSendTransaction,
    });
  }
}

export const onRequestError = Sentry.captureRequestError;

const GUARD_INSTALLED = Symbol.for("inbox.unexpectedModelGuard");

async function installUnexpectedModelGuard() {
  const globals = globalThis as typeof globalThis & {
    [GUARD_INSTALLED]?: boolean;
  };
  if (globals[GUARD_INSTALLED]) return;
  const [{ wrapFetchWithUnexpectedModelGuard }, { createScopedLogger }] =
    await Promise.all([
      import("@/utils/llms/unexpected-model-guard"),
      import("@/utils/logger"),
    ]);
  globalThis.fetch = wrapFetchWithUnexpectedModelGuard(
    globalThis.fetch,
    createScopedLogger("llm-guard"),
  );
  globals[GUARD_INSTALLED] = true;
}
