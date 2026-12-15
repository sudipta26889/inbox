import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv, mockFetch } = vi.hoisted(() => ({
  mockEnv: { MCP_ATTACHMENT_URL_HOSTS: "files.example.com" },
  mockFetch: vi.fn(),
}));

vi.mock("@/env", () => ({ env: mockEnv }));
vi.mock("@/utils/mcp/safe-fetch", () => ({
  safeAllowlistedHostFetch: mockFetch,
}));

import {
  parseMcpAttachments,
  resolveMcpAttachments,
} from "./attachment-source";

const MB = 1024 * 1024;
const SECRET = "/signed/path-token-123?sig=abc987";
const URL_OK = `https://files.example.com${SECRET}`;

function body(bytes: Uint8Array | string, chunk = 64 * 1024) {
  const data = typeof bytes === "string" ? Buffer.from(bytes) : bytes;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= data.length) return controller.close();
      controller.enqueue(data.subarray(offset, offset + chunk));
      offset += chunk;
    },
  });
}

function ok(
  content: string | Uint8Array,
  headers: Record<string, string> = {},
) {
  return new Response(body(content), {
    status: 200,
    headers: { "content-type": "application/pdf", ...headers },
  });
}

function redirect(to: string) {
  return new Response(null, { status: 302, headers: { location: to } });
}

const fromUrl = (url = URL_OK, filename = "report.pdf") =>
  parseMcpAttachments([{ filename, url }]);

describe("parseMcpAttachments", () => {
  it("accepts content or url, one of them", () => {
    expect(
      parseMcpAttachments([
        { filename: "a.txt", content: "aGk=" },
        { filename: "b.txt", url: URL_OK },
      ]),
    ).toHaveLength(2);
  });

  it("refuses both sources", () => {
    expect(() =>
      parseMcpAttachments([{ filename: "a", content: "aGk=", url: URL_OK }]),
    ).toThrow("exactly one");
  });

  it("refuses no source", () => {
    expect(() => parseMcpAttachments([{ filename: "a" }])).toThrow(
      "exactly one",
    );
  });

  it("refuses a control character in the filename", () => {
    expect(() =>
      parseMcpAttachments([
        { filename: "a\r\nBcc: x@example.com", url: URL_OK },
      ]),
    ).toThrow("control characters");
  });

  it.each([
    "\u202e",
    "\u202a",
    "\u2066",
    "\u2069",
    "\u200e",
    "\u200f",
  ])("refuses a bidi control character %j in the filename", (mark) => {
    expect(() =>
      parseMcpAttachments([{ filename: `invoice${mark}fdp.exe`, url: URL_OK }]),
    ).toThrow("control characters");
  });

  it("refuses a multipart content type from the caller", () => {
    expect(() =>
      parseMcpAttachments([
        { filename: "a", content: "aGk=", contentType: "multipart/mixed" },
      ]),
    ).toThrow("multipart");
  });

  it("refuses a malformed content type", () => {
    expect(() =>
      parseMcpAttachments([
        { filename: "a", content: "aGk=", contentType: "x\r\ny" },
      ]),
    ).toThrow("type/subtype");
  });
});

describe("resolveMcpAttachments: content", () => {
  it("lets files be removed from a draft that is already over the limits", async () => {
    await expect(
      resolveMcpAttachments([], { count: 12, bytes: 40 * MB }),
    ).resolves.toEqual([]);
  });

  it("decodes base64", async () => {
    const [file] = await resolveMcpAttachments(
      parseMcpAttachments([{ filename: "a.txt", content: "aGk=" }]),
    );
    expect(file.content.toString()).toBe("hi");
    expect(file.contentType).toBe("application/octet-stream");
  });

  it("rejects invalid base64 instead of dropping characters", async () => {
    await expect(
      resolveMcpAttachments(
        parseMcpAttachments([{ filename: "a.txt", content: "aG*k=" }]),
      ),
    ).rejects.toThrow("not valid base64");
  });

  it("refuses 11 files", async () => {
    const items = parseMcpAttachments(
      Array.from({ length: 11 }, (_, i) => ({
        filename: `f${i}.txt`,
        content: "aGk=",
      })),
    );
    await expect(resolveMcpAttachments(items)).rejects.toThrow("at most 10");
  });

  it("counts files already on the draft", async () => {
    const items = parseMcpAttachments([{ filename: "a.txt", content: "aGk=" }]);
    await expect(
      resolveMcpAttachments(items, { count: 10, bytes: 10 }),
    ).rejects.toThrow("at most 10");
  });

  it("refuses a file over 10 MB", async () => {
    const big = Buffer.alloc(10 * MB + 1).toString("base64");
    await expect(
      resolveMcpAttachments(
        parseMcpAttachments([{ filename: "big.bin", content: big }]),
      ),
    ).rejects.toThrow("larger than 10 MB");
  });

  it("refuses a mail over 15 MB in total", async () => {
    const part = Buffer.alloc(8 * MB).toString("base64");
    await expect(
      resolveMcpAttachments(
        parseMcpAttachments([
          { filename: "a.bin", content: part },
          { filename: "b.bin", content: part },
        ]),
      ),
    ).rejects.toThrow("total 15 MB");
  });

  it("counts kept files toward the total", async () => {
    const part = Buffer.alloc(6 * MB).toString("base64");
    await expect(
      resolveMcpAttachments(
        parseMcpAttachments([{ filename: "a.bin", content: part }]),
        { count: 1, bytes: 10 * MB },
      ),
    ).rejects.toThrow("total 15 MB");
  });
});

describe("resolveMcpAttachments: url", () => {
  beforeEach(() => {
    mockEnv.MCP_ATTACHMENT_URL_HOSTS = "files.example.com";
    mockFetch.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("downloads an allowlisted file and uses the response type", async () => {
    mockFetch.mockResolvedValue(
      ok("%PDF-1.4", { "content-type": "application/pdf; charset=binary" }),
    );

    const [file] = await resolveMcpAttachments(await fromUrl());

    expect(file.content.toString()).toBe("%PDF-1.4");
    expect(file.contentType).toBe("application/pdf");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("maps a multipart response type to octet-stream", async () => {
    mockFetch.mockResolvedValue(
      ok("data", { "content-type": "multipart/mixed" }),
    );
    const [file] = await resolveMcpAttachments(await fromUrl());
    expect(file.contentType).toBe("application/octet-stream");
  });

  it("fetches the parsed url, not the raw string", async () => {
    mockFetch.mockImplementation(async () => ok("data"));
    await resolveMcpAttachments(
      await fromUrl("https://FILES.example.com/a b?x=1"),
    );
    expect(mockFetch.mock.calls[0][0]).toBe(
      "https://files.example.com/a%20b?x=1",
    );
  });

  it("prefers the caller's content type", async () => {
    mockFetch.mockResolvedValue(ok("data"));
    const [file] = await resolveMcpAttachments(
      parseMcpAttachments([
        { filename: "a.bin", url: URL_OK, contentType: "application/x-custom" },
      ]),
    );
    expect(file.contentType).toBe("application/x-custom");
  });

  it("falls back to octet-stream for an unusable header", async () => {
    mockFetch.mockResolvedValue(ok("data", { "content-type": "garbage" }));
    const [file] = await resolveMcpAttachments(await fromUrl());
    expect(file.contentType).toBe("application/octet-stream");
  });

  it("refuses every url when the allowlist is blank", async () => {
    mockEnv.MCP_ATTACHMENT_URL_HOSTS = "";
    await expect(resolveMcpAttachments(await fromUrl())).rejects.toThrow(
      "not enabled",
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["http", "http://files.example.com/a.pdf", "https"],
    [
      "an off-list host",
      "https://evil.example.org/a.pdf",
      "not on this server",
    ],
    [
      "another port",
      "https://files.example.com:8443/a.pdf",
      "not on this server",
    ],
    [
      "userinfo",
      "https://user:pw@files.example.com/a.pdf",
      "username or password",
    ],
    ["localhost", "https://localhost/a.pdf", "not on this server"],
    ["a private IP literal", "https://10.0.0.5/a.pdf", "not on this server"],
    [
      "a metadata address",
      "https://169.254.169.254/latest",
      "not on this server",
    ],
  ])("refuses %s before connecting", async (_name, url, message) => {
    await expect(resolveMcpAttachments(await fromUrl(url))).rejects.toThrow(
      message,
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("matches host:port entries and host alone as port 443", async () => {
    mockEnv.MCP_ATTACHMENT_URL_HOSTS =
      "Files.Example.com, other.example.com:8443";
    mockFetch.mockImplementation(async () => ok("data"));

    await resolveMcpAttachments(await fromUrl("https://files.example.com/a"));
    await resolveMcpAttachments(
      await fromUrl("https://other.example.com:8443/a"),
    );
    await expect(
      resolveMcpAttachments(await fromUrl("https://other.example.com/a")),
    ).rejects.toThrow("not on this server");
  });

  it("follows an allowlisted redirect", async () => {
    mockFetch
      .mockResolvedValueOnce(redirect("/second"))
      .mockResolvedValueOnce(ok("data"));

    const [file] = await resolveMcpAttachments(await fromUrl());

    expect(file.content.toString()).toBe("data");
    expect(mockFetch.mock.calls[1][0]).toBe("https://files.example.com/second");
  });

  it("refuses an off-list redirect and never requests it", async () => {
    mockFetch.mockResolvedValueOnce(redirect("https://evil.example.org/x"));

    await expect(resolveMcpAttachments(await fromUrl())).rejects.toThrow(
      "not on this server",
    );
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("stops after 3 redirects", async () => {
    mockFetch.mockImplementation(async () => redirect("/again"));

    await expect(resolveMcpAttachments(await fromUrl())).rejects.toThrow(
      "too many times",
    );
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it("refuses a declared length over the limit without reading", async () => {
    const response = ok("x", { "content-length": String(10 * MB + 1) });
    mockFetch.mockResolvedValue(response);

    await expect(resolveMcpAttachments(await fromUrl())).rejects.toThrow(
      "larger than 10 MB",
    );
  });

  it("aborts a stream that outgrows a false or absent length", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(MB));
      },
    });
    mockFetch.mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { "content-length": "5", "content-type": "application/pdf" },
      }),
    );

    await expect(resolveMcpAttachments(await fromUrl())).rejects.toThrow(
      "larger than 10 MB",
    );
    // Stopped near the limit instead of buffering on.
    expect(pulled).toBeLessThan(15);
  });

  it("applies the remaining mail total to a download", async () => {
    mockFetch.mockResolvedValue(ok(Buffer.alloc(6 * MB)));
    await expect(
      resolveMcpAttachments(await fromUrl(), { count: 1, bytes: 10 * MB }),
    ).rejects.toThrow("total 15 MB");
  });

  it("times out after 30 s, including the body read", async () => {
    vi.useFakeTimers();
    mockFetch.mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) }),
        {
          status: 200,
          headers: { "content-type": "application/pdf" },
        },
      ),
    );

    const result = resolveMcpAttachments(await fromUrl());
    const assertion = expect(result).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(30_001);
    await assertion;
  });

  it("refuses an HTML sign-in page for a non-HTML filename", async () => {
    mockFetch.mockResolvedValue(
      ok("<html>login</html>", { "content-type": "text/html; charset=utf-8" }),
    );
    await expect(resolveMcpAttachments(await fromUrl())).rejects.toThrow(
      "web page",
    );
  });

  it("accepts HTML for an .html filename", async () => {
    mockFetch.mockResolvedValue(
      ok("<html>ok</html>", { "content-type": "text/html" }),
    );
    const [file] = await resolveMcpAttachments(
      await fromUrl(URL_OK, "page.html"),
    );
    expect(file.contentType).toBe("text/html");
  });

  it("refuses a non-200 status and an empty body", async () => {
    mockFetch.mockResolvedValueOnce(new Response("no", { status: 403 }));
    await expect(resolveMcpAttachments(await fromUrl())).rejects.toThrow("403");

    mockFetch.mockResolvedValueOnce(ok(""));
    await expect(resolveMcpAttachments(await fromUrl())).rejects.toThrow(
      "empty",
    );
  });

  it("keeps the url path and query out of errors", async () => {
    const failure = Object.assign(new Error(`fetch failed ${URL_OK}`), {
      cause: { code: "ECONNRESET", message: URL_OK },
    });
    mockFetch.mockRejectedValue(failure);
    const logged: string[] = [];
    const spies = (["log", "info", "warn", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      }),
    );

    const error = await resolveMcpAttachments(await fromUrl()).catch(
      (e: Error) => e,
    );
    for (const spy of spies) spy.mockRestore();

    expect(logged.join(" ")).toContain("files.example.com");
    expect(logged.join(" ")).not.toContain("path-token-123");
    expect(logged.join(" ")).not.toContain("sig=abc987");

    expect(error).toBeInstanceOf(Error);
    const text = `${(error as Error).message} ${(error as Error).stack ?? ""}`;
    expect(text).toContain("files.example.com");
    expect(text).not.toContain("path-token-123");
    expect(text).not.toContain("sig=abc987");
  });

  it("keeps the url out of every refusal message", async () => {
    mockEnv.MCP_ATTACHMENT_URL_HOSTS = "other.example.com";
    const error = await resolveMcpAttachments(await fromUrl()).catch(
      (e: Error) => e,
    );
    expect((error as Error).message).not.toContain("path-token-123");
    expect((error as Error).message).not.toContain("sig=abc987");
  });
});
