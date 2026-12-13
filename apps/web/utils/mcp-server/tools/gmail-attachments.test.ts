import { describe, it, expect, vi } from "vitest";
import { matchGmailAttachment } from "./gmail-attachments";

vi.mock("server-only", () => ({}));

const first = {
  attachmentId: "att-1",
  filename: "a.pdf",
  mimeType: "application/pdf",
  size: 10,
};
const second = { ...first, attachmentId: "att-2", filename: "b.pdf", size: 20 };

describe("matchGmailAttachment", () => {
  it("prefers the exact id over the size", () => {
    expect(matchGmailAttachment([first, second], "att-2", 10)).toBe(second);
  });

  it("takes the only attachment when the id differs", () => {
    expect(matchGmailAttachment([first], "att-old")).toBe(first);
  });

  it("takes the only attachment of the given size", () => {
    expect(matchGmailAttachment([first, second], "att-old", 20)).toBe(second);
  });

  it("does not guess between attachments of the same size", () => {
    const twin = { ...second, size: 10 };
    expect(matchGmailAttachment([first, twin], "att-old", 10)).toBeUndefined();
  });

  it("does not guess without a size", () => {
    expect(matchGmailAttachment([first, second], "att-old")).toBeUndefined();
  });
});
