import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { redis } from "@/utils/redis";
import {
  createAttachmentLink,
  readAttachmentLink,
  revokeAttachmentLink,
} from "@/utils/redis/attachment-link";

vi.mock("@/utils/redis", () => ({
  redis: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
}));

const link = {
  userId: "user-1",
  emailAccountId: "account-1",
  messageId: "msg-1",
  attachmentId: "att-1",
  filename: "statement.pdf",
  mimeType: "application/pdf",
};

describe("attachment link store", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("stores the link for an hour under the token's hash, not the token", async () => {
    const token = await createAttachmentLink(link);

    expect(token).toMatch(/^[\w-]{43}$/);
    expect(redis.set).toHaveBeenCalledWith(keyFor(token), link, { ex: 3600 });
    expect(keyFor(token)).not.toContain(token);
  });

  it("gives every link its own token", async () => {
    expect(await createAttachmentLink(link)).not.toBe(
      await createAttachmentLink(link),
    );
  });

  it("reads and revokes by the same hashed key", async () => {
    await readAttachmentLink("some-token");
    await revokeAttachmentLink("some-token");

    expect(redis.get).toHaveBeenCalledWith(keyFor("some-token"));
    expect(redis.del).toHaveBeenCalledWith(keyFor("some-token"));
  });
});

function keyFor(token: string) {
  return `mcp-attachment-link:${createHash("sha256").update(token).digest("hex")}`;
}
