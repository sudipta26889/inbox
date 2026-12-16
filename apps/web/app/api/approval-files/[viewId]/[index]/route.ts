import { NextResponse } from "next/server";
import { contentDisposition } from "@/utils/http/content-disposition";
import { findApprovalFiles } from "@/utils/mail/approval-attachments";
import {
  detectFileType,
  printableName,
  sha256,
} from "@/utils/mail/attachment-info";
import { withAuth } from "@/utils/middleware";

export const runtime = "nodejs";

// The bytes of one file of a send that is waiting for approval.
export const GET = withAuth("approval-files", async (request, { params }) => {
  const { viewId, index } = await params;
  const view = await findApprovalFiles(viewId, request.auth.userId);
  const file = /^\d+$/.test(index) ? view?.files[Number(index)] : undefined;
  // Unknown, finished and not-yours all look the same.
  if (!file?.load) return errorResponse(404);

  const logger = request.logger.with({ index: Number(index) });
  let bytes: Buffer;
  try {
    bytes = await file.load();
  } catch {
    // Not the error itself: it could name the file.
    logger.warn("Could not read a file under approval");
    return errorResponse(502);
  }
  // Never serve bytes other than the ones the approval is bound to.
  if (sha256(bytes) !== file.sha256) {
    logger.warn("A file under approval has changed", { size: bytes.length });
    return errorResponse(409);
  }
  logger.info("Served a file under approval", { size: bytes.length });

  // From the bytes: the declared type is whatever the sender wrote.
  const type = detectFileType(bytes);
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": type ?? "application/octet-stream",
      "Content-Disposition": contentDisposition(
        type ? "inline" : "attachment",
        printableName(file.filename),
      ),
      "Content-Length": String(bytes.length),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
});

function errorResponse(status: number) {
  const message = {
    404: "This send is not waiting for approval any more, or it belongs to another login.",
    409: "This file has changed since the approval was requested.",
    502: "This file could not be read. Try again.",
  }[status];
  return new NextResponse(message, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}
