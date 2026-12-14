import { describe, expect, it } from "vitest";
import {
  emailCardArgs,
  maskAddress,
  maskFilename,
  maskRecipients,
} from "./mask";

describe("maskAddress", () => {
  it.each([
    ["adam@example.com", "ad***@example.com"],
    ["Adam Smith <adam@example.com>", "ad***@example.com"],
    ['"Smith, Adam" <adam@example.com>', "ad***@example.com"],
    ["a@example.com", "a***@example.com"],
    ["Zoë <😀é中文@exämple.com>", "😀é***@exämple.com"],
  ])("masks %s", (input, expected) => {
    expect(maskAddress(input)).toBe(expected);
  });

  it.each([
    "",
    "no at sign",
    "@x.com",
    "a@",
    "Jane <>",
    "my secret text@x.com",
  ])("hides all of %j", (input) => {
    expect(maskAddress(input)).toBe("***");
  });
});

describe("maskRecipients", () => {
  it("leaves out an empty list", () => {
    expect(maskRecipients(undefined)).toBeUndefined();
    expect(maskRecipients("")).toBeUndefined();
  });

  it("shows one address without a count", () => {
    expect(maskRecipients("adam@x.com")).toBe("ad***@x.com");
  });

  it("counts several, keeping a quoted comma inside one name", () => {
    expect(maskRecipients('"Doe, Jane" <adam@x.com>, bob@y.org, c@z.in')).toBe(
      "3 recipients: ad***@x.com, bo***@y.org, c***@z.in",
    );
  });
});

describe("maskFilename", () => {
  it.each([
    ["invoice-2026.pdf", "inv***.pdf"],
    ["invoice", "inv***"],
    [".env", ".en***"],
    ["notes.for adam about pay", "not***"],
    ["संलग्न.pdf", "संल***.pdf"],
  ])("masks %s", (input, expected) => {
    expect(maskFilename(input)).toBe(expected);
  });
});

describe("emailCardArgs", () => {
  it("builds the card view and leaves undefined fields out", () => {
    expect(
      emailCardArgs({
        from: "me@example.com",
        mailbox: undefined,
        to: "Adam <adam@example.com>",
        cc: undefined,
        subject: "Invoice",
        body: "héllo 😀",
        attachments: [{ filename: "invoice.pdf" }],
        forwardedAttachments: [{ filename: "a.png" }, { filename: "scan" }],
        signature: "abc",
        quoted_history: "abcd",
        notices: "ab",
        isReply: true,
        sendAt: "2026-12-15T09:00:00Z",
        somethingNew: "private",
      }),
    ).toEqual({
      from: "me***@example.com",
      to: "ad***@example.com",
      subject: "Invoice",
      body: "7 characters",
      attachments: "1 attachment: inv***.pdf",
      forwardedAttachments: "2 attachments: a***.png, sca***",
      signature: "3 characters",
      quoted_history: "4 characters",
      notices: "2 characters",
      isReply: "yes — reply in an existing thread",
      sendAt: "2026-12-15T09:00:00Z",
      somethingNew: "***",
    });
  });

  it("cuts a long non-ASCII subject on code points", () => {
    const { subject } = emailCardArgs({ subject: "😀".repeat(61) });

    expect(subject).toBe(`${"😀".repeat(60)}…`);
  });

  it("says when it is not a reply", () => {
    expect(emailCardArgs({ isReply: false }).isReply).toBe("no");
  });
});
