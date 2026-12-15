import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockUndiciFetch } = vi.hoisted(() => ({ mockUndiciFetch: vi.fn() }));

vi.mock("@/env", () => ({ env: { MCP_ALLOW_PRIVATE_IPS: false } }));
vi.mock("undici", () => ({
  Agent: class {
    options: unknown;
    constructor(options: unknown) {
      this.options = options;
    }
  },
  fetch: mockUndiciFetch,
}));

import { safeAllowlistedHostFetch } from "./safe-fetch";

describe("safeAllowlistedHostFetch", () => {
  beforeEach(() => {
    mockUndiciFetch.mockReset();
  });

  it.each([
    "http://files.example.com/a",
    "https://localhost/a",
    "https://printer.local/a",
    "https://intranet/a",
    "https://metadata.google.internal/a",
    "https://169.254.169.254/a",
  ])("refuses %s without connecting", async (url) => {
    await expect(safeAllowlistedHostFetch(url)).rejects.toThrow("Refusing");
    expect(mockUndiciFetch).not.toHaveBeenCalled();
  });

  it("returns a redirect unfollowed, on a pinned dispatcher", async () => {
    mockUndiciFetch.mockResolvedValue(
      Response.redirect("https://evil.example.org/x", 302),
    );

    const response = await safeAllowlistedHostFetch(
      "https://files.example.com/a",
    );

    expect(response.status).toBe(302);
    expect(mockUndiciFetch).toHaveBeenCalledTimes(1);
    expect(mockUndiciFetch.mock.calls[0]![1]).toMatchObject({
      redirect: "manual",
      dispatcher: expect.anything(),
    });
  });
});
