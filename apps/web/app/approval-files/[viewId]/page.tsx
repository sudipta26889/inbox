import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { auth } from "@/utils/auth";
import { findApprovalFiles } from "@/utils/mail/approval-attachments";
import {
  type AttachmentInfo,
  printableName,
} from "@/utils/mail/attachment-info";
import { formatFileSize } from "@/utils/string";

export const metadata: Metadata = { title: "Files under approval" };

export default async function ApprovalFilesPage(props: {
  params: Promise<{ viewId: string }>;
}) {
  const { viewId } = await props.params;
  const session = await auth();
  if (!session?.user)
    redirect(`/login?next=${encodeURIComponent(`/approval-files/${viewId}`)}`);

  // Chat cards mask the link until the gateway knows this origin.
  if (!/^[0-9a-f]{64}$/.test(viewId))
    return (
      <Message>
        This link is masked. Open this from the approval dashboard.
      </Message>
    );

  const view = await findApprovalFiles(viewId, session.user.id);
  if (!view)
    return (
      <Message>
        This send is not waiting for approval any more, or it belongs to another
        login.
      </Message>
    );

  return (
    <main className="mx-auto max-w-2xl space-y-6 p-6">
      <h1 className="font-semibold text-xl">Files under approval</h1>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        {(
          [
            ["To", view.to],
            ["Cc", view.cc],
            ["Bcc", view.bcc],
            ["Subject", view.subject],
          ] as const
        ).map(
          ([label, value]) =>
            value && (
              <div key={label} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="break-words">{printableName(value)}</dd>
              </div>
            ),
        )}
      </dl>
      <ul className="divide-y rounded-md border">
        {view.files.map((file, index) => (
          <FileRow
            key={index}
            file={file}
            href={`/api/approval-files/${viewId}/${index}`}
          />
        ))}
      </ul>
    </main>
  );
}

function FileRow({ file, href }: { file: AttachmentInfo; href: string }) {
  const name = printableName(file.filename);
  return (
    <li className="flex items-center justify-between gap-4 p-3 text-sm">
      <div className="min-w-0 space-y-1">
        <p className="break-all font-medium">{name}</p>
        <p className="text-muted-foreground">
          {[
            file.size !== undefined && formatFileSize(file.size),
            file.detectedType ?? "unknown type",
            file.inline && "inline",
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
        {file.load && isMislabelled(name, file.detectedType) && (
          <p className="text-red-600">
            Warning: the name does not match what this file is.
          </p>
        )}
      </div>
      {file.load ? (
        <a
          className="shrink-0 underline"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
        >
          {file.detectedType ? "Open" : "Download"}
        </a>
      ) : (
        <span className="shrink-0 text-muted-foreground">
          can't be opened here
        </span>
      )}
    </li>
  );
}

function Message({ children }: { children: React.ReactNode }) {
  return <main className="mx-auto max-w-2xl p-6 text-sm">{children}</main>;
}

function isMislabelled(name: string, detectedType: string | undefined) {
  const extension = name.match(/\.([^.]+)$/)?.[1]?.toLowerCase();
  // Nothing claims a type, so nothing is contradicted.
  if (!extension) return false;
  const expected = {
    pdf: "application/pdf",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
  }[extension];
  return expected !== detectedType;
}
