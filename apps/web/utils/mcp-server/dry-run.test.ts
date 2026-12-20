import { beforeEach, describe, expect, it, vi } from "vitest";
import { dharahilClient } from "@/utils/dharahil/client";
import { isApprovalGateRequired } from "@/utils/dharahil/required";
import { withDryRunGate } from "./dry-run";

vi.mock("@/utils/dharahil/required", () => ({
  isApprovalGateRequired: vi.fn(() => false),
}));
vi.mock("@/utils/dharahil/client", () => ({
  dharahilClient: {
    runApprovalLoop: vi.fn(),
    wasDenied: vi.fn((d: { action: string }) => d.action === "REJECTED"),
    shouldRevise: vi.fn(() => false),
    shouldProceedUnedited: vi.fn(() => true),
  },
}));

const approval = vi.fn(() => ({
  toolName: "t",
  toolArgs: {},
  context: {
    agentId: "a",
    contextSummary: "s",
    riskLevel: "HIGH" as const,
    runId: "r",
  },
}));

describe("withDryRunGate", () => {
  it("returns dryRun envelope and does NOT call commit when confirm is undefined", async () => {
    const commit = vi.fn();
    const preview = vi.fn().mockResolvedValue({ action: "delete", id: "r_1" });

    const out = await withDryRunGate({
      confirm: undefined,
      preview,
      commit,
      approval,
    });

    expect(commit).not.toHaveBeenCalled();
    expect(preview).toHaveBeenCalledTimes(1);
    expect(out).toEqual({
      ok: true,
      dryRun: true,
      preview: { action: "delete", id: "r_1" },
    });
  });

  it("returns dryRun envelope and does NOT call commit when confirm is false", async () => {
    const commit = vi.fn();
    const preview = vi.fn().mockResolvedValue({ action: "delete" });

    const out = await withDryRunGate({
      confirm: false,
      preview,
      commit,
      approval,
    });

    expect(commit).not.toHaveBeenCalled();
    expect(out).toEqual({
      ok: true,
      dryRun: true,
      preview: { action: "delete" },
    });
  });

  it("calls commit and wraps result when confirm is true", async () => {
    const commit = vi.fn().mockResolvedValue({ deleted: true, id: "r_1" });
    const preview = vi.fn();

    const out = await withDryRunGate({
      confirm: true,
      preview,
      commit,
      approval,
    });

    expect(preview).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledTimes(1);
    expect(out).toEqual({
      ok: true,
      dryRun: false,
      data: { deleted: true, id: "r_1" },
    });
  });

  describe("with the approval gate on", () => {
    beforeEach(() => {
      vi.clearAllMocks();
      vi.mocked(isApprovalGateRequired).mockReturnValue(true);
    });

    const preview = async () => ({ action: "delete" });

    it("makes no approval call on the preview path", async () => {
      await withDryRunGate({
        confirm: false,
        preview,
        approval,
        commit: vi.fn(),
      });

      expect(approval).not.toHaveBeenCalled();
      expect(dharahilClient.runApprovalLoop).not.toHaveBeenCalled();
    });

    it("asks once before committing", async () => {
      vi.mocked(dharahilClient.runApprovalLoop).mockResolvedValue({
        action: "APPROVED",
      });
      const commit = vi.fn();

      await withDryRunGate({ confirm: true, preview, approval, commit });

      expect(approval).toHaveBeenCalledTimes(1);
      expect(approval).toHaveBeenCalledWith({ action: "delete" });
      expect(dharahilClient.runApprovalLoop).toHaveBeenCalledTimes(1);
      expect(commit).toHaveBeenCalledTimes(1);
    });

    it("does not commit when denied", async () => {
      vi.mocked(dharahilClient.runApprovalLoop).mockResolvedValue({
        action: "REJECTED",
      });
      const commit = vi.fn();

      await expect(
        withDryRunGate({ confirm: true, preview, approval, commit }),
      ).rejects.toThrow("denied by human reviewer");
      expect(commit).not.toHaveBeenCalled();
    });
  });
});
