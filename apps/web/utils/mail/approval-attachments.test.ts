import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import {
  approvalViewId,
  findApprovalFiles,
  holdApprovalFiles,
} from "./approval-attachments";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");

const view = { emailAccountId: "account", to: "a@example.com", files: [] };

describe("approval files registry", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    prisma.emailAccount.findFirst.mockResolvedValue({ id: "account" } as never);
  });

  it("derives one id per mailbox, operation and content", () => {
    const id = approvalViewId("account", "op", "hash");

    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(approvalViewId("account", "op", "hash")).toBe(id);
    expect(approvalViewId("account", "op", "other")).not.toBe(id);
    // Without an operation id every send is its own.
    expect(approvalViewId("account", undefined, "hash")).not.toBe(
      approvalViewId("account", undefined, "hash"),
    );
  });

  it("keeps an entry until every holder has released it", async () => {
    const first = holdApprovalFiles("id", view);
    const second = holdApprovalFiles("id", view);

    first();
    expect(await findApprovalFiles("id", "user-1")).toBe(view);
    second();
    expect(await findApprovalFiles("id", "user-1")).toBeUndefined();
  });

  it("asks for the mailbox to be the user's own or shared with them", async () => {
    const release = holdApprovalFiles("id", view);

    await findApprovalFiles("id", "user-1");

    expect(prisma.emailAccount.findFirst).toHaveBeenCalledWith({
      where: {
        id: "account",
        OR: [{ userId: "user-1" }, { shares: { some: { userId: "user-1" } } }],
      },
      select: { id: true },
    });
    prisma.emailAccount.findFirst.mockResolvedValue(null);
    expect(await findApprovalFiles("id", "user-2")).toBeUndefined();
    release();
  });
});
