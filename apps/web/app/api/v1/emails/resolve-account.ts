import type { AccountApiKeyPrincipal } from "@/utils/api-auth";
import { SafeError } from "@/utils/error";
import type { Logger } from "@/utils/logger";

/**
 * A key is made for one mailbox, even if its user can see others, so
 * `requested` (an id or an address) may only name that one.
 */
export function assertKeyAccount(
  requested: string | undefined,
  {
    apiKeyId,
    emailAccountId,
    email,
  }: Pick<AccountApiKeyPrincipal, "apiKeyId" | "emailAccountId" | "email">,
  logger: Logger,
) {
  if (
    requested === undefined ||
    requested === emailAccountId ||
    requested.toLowerCase() === email.toLowerCase()
  )
    return;

  logger.warn("API key asked for another account", { apiKeyId });
  throw new SafeError("This API key cannot read that account", 403);
}
