import { describe, it, expect, vi } from "vitest";
import { getPasswordProtectedPdf } from "@/__tests__/mocks/password-protected-pdf";
import { parseAttachment } from "./attachment-parser";
import { createScopedLogger } from "@/utils/logger";

const logger = createScopedLogger("attachment-parser-test");

// %PDF-1.4 header is enough to exercise the routing decision; text extraction
// may or may not succeed, but the content type must be "pdf" either way.
const pdfBytes = Buffer.from("%PDF-1.4\n%\xff\xff\xff\xff\n", "latin1");

describe("parseAttachment PDF detection", () => {
  it("routes octet-stream PDFs (mislabeled by sender) to the PDF parser", async () => {
    const result = await parseAttachment(
      pdfBytes,
      {
        filename: "110626I049906258.pdf",
        mimeType: "application/octet-stream",
        size: pdfBytes.length,
      },
      {},
      logger,
    );

    expect(result.content?.type).toBe("pdf");
    expect(result.content?.type).not.toBe("unsupported");
  });

  it("detects PDF by magic bytes even without a .pdf extension", async () => {
    const result = await parseAttachment(
      pdfBytes,
      {
        filename: "statement",
        mimeType: "application/octet-stream",
        size: pdfBytes.length,
      },
      {},
      logger,
    );

    expect(result.content?.type).toBe("pdf");
  });

  it("leaves genuinely unsupported octet-stream files as unsupported", async () => {
    const zipBytes = Buffer.from("PK\x03\x04somezipdata", "latin1");
    const result = await parseAttachment(
      zipBytes,
      {
        filename: "archive.zip",
        mimeType: "application/octet-stream",
        size: zipBytes.length,
      },
      {},
      logger,
    );

    expect(result.content?.type).toBe("unsupported");
  });
});

describe("parseAttachment password-protected PDF", () => {
  it.each([
    { path: "small file", paddingBytes: 0 },
    { path: "streaming", paddingBytes: 11 * 1024 * 1024 },
  ])("explains it without logging an error ($path)", async ({
    paddingBytes,
  }) => {
    const testLogger = createScopedLogger("attachment-parser-test");
    const error = vi.spyOn(testLogger, "error");
    const buffer = getPasswordProtectedPdf({ paddingBytes });

    const result = await parseAttachment(
      buffer,
      {
        filename: "statement.pdf",
        mimeType: "application/pdf",
        size: buffer.length,
      },
      {},
      testLogger,
    );

    expect(result.content).toEqual({
      type: "pdf",
      error: "This PDF is password-protected, so its text can't be read.",
    });
    expect(error).not.toHaveBeenCalled();
  });

  it("still logs an error for a broken PDF", async () => {
    const testLogger = createScopedLogger("attachment-parser-test");
    const error = vi.spyOn(testLogger, "error");

    const result = await parseAttachment(
      pdfBytes,
      {
        filename: "broken.pdf",
        mimeType: "application/pdf",
        size: pdfBytes.length,
      },
      {},
      testLogger,
    );

    expect(result.content?.error).toMatch(/^Failed to parse PDF/);
    expect(error).toHaveBeenCalledOnce();
  });
});
