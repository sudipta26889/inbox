import { validateEmailAttachmentMetadata } from "@inboxzero/email-editor/core";
import { z } from "zod";

// These values end up in MIME headers, so anything that could break out of a
// header line is rejected rather than escaped.
const CONTROL_CHARACTER = /\p{Cc}/u;
const MIME_TYPE = /^[\w.+-]+\/[\w.+-]+$/u;

export const attachmentFilenameSchema = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => !CONTROL_CHARACTER.test(value), {
    message: "Filename must not contain control characters.",
  });
export const attachmentMimeTypeSchema = z
  .string()
  .max(255)
  .regex(MIME_TYPE, { message: "Content type must look like type/subtype." });

export const draftAttachmentMetadataSchema = z
  .object({
    id: z.string().regex(/^[\w-]{1,64}$/u, "Attachment ID is invalid."),
    filename: attachmentFilenameSchema,
    mimeType: attachmentMimeTypeSchema,
    size: z.number().int().nonnegative(),
    disposition: z.enum(["attachment", "inline"]),
    contentId: z.string().max(255).optional(),
  })
  .superRefine((attachment, context) => {
    const validation = validateEmailAttachmentMetadata([attachment]);
    if (!validation.valid)
      context.addIssue({ code: "custom", message: validation.error });
  });
export type DraftAttachmentMetadata = z.infer<
  typeof draftAttachmentMetadataSchema
>;
