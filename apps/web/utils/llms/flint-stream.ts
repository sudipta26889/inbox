import PQueue from "p-queue";
import type { Logger } from "@/utils/logger";

// The "Flint" names in this code mean the local model behind this gateway alias,
// whichever model that currently is.
export const FLINT_MODEL_NAME = "local/main";
// Reasoning counts against the cap; a smaller one makes Flint answer empty.
export const FLINT_MAX_OUTPUT_TOKENS = 8192;
// Per-call caps by label, for calls that need other than the default. A cap also
// bounds how long Flint keeps generating after Inbox has stopped waiting.
export const FLINT_OUTPUT_CAPS: Record<string, number> = {
  // ponytail: a busy Flint writes ~10 tok/s, so 8,192 ends in ~820 s, just under
  // Inbox's 900 s wait. A runaway then comes back as finishReason "length" and
  // the batch splits, instead of a timeout that leaves Flint generating for 13+
  // min. Good answers on 7 Dec were 500-4,000 tokens. Raise it if "Flint call"
  // logs show cutOff: true on most select-items calls.
  "Morning report - select items": 8192,
};
// A call that has not started after this long is deferred ("later"). Long
// enough for a draft, whose five calls run one after another.
export const FLINT_MAX_WAIT_MS = 30 * 60 * 1000;

// All production model calls run in the single web process, so an in-process
// queue is enough to keep one call in flight. Created on the first Flint call:
// PQueue is an EventTarget, which fails to construct in the jsdom test
// environment that imports this module indirectly.
let flintQueue: PQueue | undefined;

function getFlintQueue() {
  flintQueue ??= new PQueue({ concurrency: 1 });
  return flintQueue;
}

/**
 * The call waited too long for its turn. Thrown so the caller treats the
 * request as "later" (see `isLlmUnavailableError`).
 */
export class FlintBusyError extends Error {
  constructor() {
    super("Flint is busy with other calls, try again later");
    this.name = "FlintBusyError";
  }
}

export function isFlintModel(modelName: string) {
  // The old alias may still be set in the Env or a saved setting.
  return [FLINT_MODEL_NAME, "recursivesi/flint"].includes(modelName);
}

/**
 * Flint serves about 40 tokens/s across all apps, so Inbox runs one batch
 * call at a time: parallel calls wait their turn, in order. Wraps the model
 * call itself, under the retry wrappers, so their backoff does not hold the
 * slot. Interactive calls and other models pass straight through.
 */
export async function withFlintStream<T>({
  modelName,
  interactive,
  label,
  logger,
  abortSignal,
  maxWaitMs = FLINT_MAX_WAIT_MS,
  run,
}: {
  modelName: string;
  interactive?: boolean;
  label: string;
  logger: Logger;
  /** The caller's own give-up signal: it also ends the wait for a turn. */
  abortSignal?: AbortSignal;
  /** How long to wait for a turn before `FlintBusyError`. */
  maxWaitMs?: number;
  /** `callOptions` must be spread into the model call. */
  run: (callOptions: { maxRetries?: number }) => Promise<T>;
}): Promise<T> {
  if (!isFlintModel(modelName) || interactive) return run({});

  const queuedAt = Date.now();
  const waitController = new AbortController();
  const waitTimer = setTimeout(
    () => waitController.abort(new FlintBusyError()),
    maxWaitMs,
  );

  try {
    // p-queue skips a task whose signal aborts before it starts and rejects
    // with the signal's reason; once started the timer is gone, so the run
    // itself has no cap.
    return (await getFlintQueue().add(
      async () => {
        clearTimeout(waitTimer);
        const startedAt = Date.now();
        let outcome: CallOutcome | undefined;
        try {
          // The SDK's own retries would run inside the queue slot; the outer
          // retry wrappers retry outside it and queue again.
          const result = await run({ maxRetries: 0 });
          outcome = result as CallOutcome;
          return result;
        } catch (error) {
          outcome = error as CallOutcome;
          throw error;
        } finally {
          logger.info("Flint call", {
            label,
            completionTokens: outcome?.usage?.outputTokens,
            ...(outcome?.finishReason === "length" && { cutOff: true }),
            waitedSeconds: toSeconds(startedAt - queuedAt),
            seconds: toSeconds(Date.now() - startedAt),
          });
        }
      },
      {
        signal: abortSignal
          ? AbortSignal.any([waitController.signal, abortSignal])
          : waitController.signal,
      },
    )) as T;
  } catch (error) {
    if (error instanceof FlintBusyError) {
      logger.info("Flint queue wait exceeded, skipping call", {
        label,
        waitedSeconds: toSeconds(Date.now() - queuedAt),
      });
    }
    throw error;
  } finally {
    clearTimeout(waitTimer);
  }
}

/** What a model result and a `NoObjectGeneratedError` have in common. */
type CallOutcome = {
  finishReason?: string;
  usage?: { outputTokens?: number };
} | null;

function toSeconds(ms: number) {
  return Math.round(ms / 100) / 10;
}
