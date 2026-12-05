import { describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import { assertKeyAccount } from "@/app/api/v1/emails/resolve-account";

const key = {
  apiKeyId: "key-1",
  emailAccountId: "account-1",
  email: "Owner@example.com",
};

describe("assertKeyAccount", () => {
  it.each([
    undefined,
    "account-1",
    "owner@EXAMPLE.com",
  ])("allows the key's own account given as %s", (requested) => {
    expect(() =>
      assertKeyAccount(requested, key, createTestLogger()),
    ).not.toThrow();
  });

  it.each([
    "account-2",
    "ACCOUNT-1",
    "other@example.com",
  ])("refuses %s and logs only the key id", (requested) => {
    const logger = createTestLogger();
    const warn = vi.spyOn(logger, "warn");

    expect(() => assertKeyAccount(requested, key, logger)).toThrow(
      "This API key cannot read that account",
    );
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "API key asked for another account",
      { apiKeyId: "key-1" },
    );
  });
});
