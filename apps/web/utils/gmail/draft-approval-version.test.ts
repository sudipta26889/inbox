import type { gmail_v1 } from "@googleapis/gmail";
import { expect, it, vi } from "vitest";

const { approveDraftSend } = vi.hoisted(() => ({
  approveDraftSend: vi.fn(),
}));
vi.mock("@/utils/mail/send-approval", () => ({ approveDraftSend }));

import { sendDraft } from "./draft";

it("reads the draft's message id as its version, which changes on every rewrite", async () => {
  approveDraftSend.mockRejectedValue(new Error("stop after the snapshot"));
  const draftWithMessage = (id: string) => ({
    data: {
      id: "r-1",
      message: {
        id,
        threadId: "thread-1",
        labelIds: ["DRAFT"],
        payload: {
          headers: [
            { name: "To", value: "jane@example.com" },
            { name: "Subject", value: "Report" },
          ],
          mimeType: "text/plain",
          body: { data: Buffer.from("hi").toString("base64url") },
        },
      },
    },
  });
  const get = vi
    .fn()
    .mockResolvedValueOnce(draftWithMessage("message-1"))
    .mockResolvedValueOnce(draftWithMessage("message-2"));
  const gmail = { users: { drafts: { get } } } as unknown as gmail_v1.Gmail;

  await sendDraft(gmail, "r-1").catch(() => {});
  const { read } = approveDraftSend.mock.calls[0]![0];
  const first = await read();
  const second = await read();

  expect(first.version).toBe("message-1");
  expect(second.version).toBe("message-2");
});
