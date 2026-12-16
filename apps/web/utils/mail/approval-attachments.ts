import "server-only";
import { randomUUID } from "node:crypto";
import { accessibleEmailAccountWhere } from "@/utils/email-account-access";
import { type AttachmentInfo, sha256 } from "@/utils/mail/attachment-info";
import prisma from "@/utils/prisma";

/**
 * The files of sends that are waiting for approval, for the reviewer to open.
 * In memory only: the wait that would send them lives in this process too.
 * ponytail: one web process, like the draft rewrite queue. Several replicas
 * would need shared storage.
 */
export type ApprovalFiles = {
  emailAccountId: string;
  to: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  files: AttachmentInfo[];
};

// On globalThis because route bundles do not share module state.
const globalStore = globalThis as typeof globalThis & {
  approvalFiles?: Map<string, { view: ApprovalFiles; holds: number }>;
};
globalStore.approvalFiles ??= new Map();
const registry = globalStore.approvalFiles;

/**
 * The same for a retry of the same content, which joins the open card and its
 * link. An identifier, not a credential.
 */
export function approvalViewId(
  emailAccountId: string,
  operationId: string | undefined,
  contentHash: string,
) {
  return sha256(
    JSON.stringify([emailAccountId, operationId ?? randomUUID(), contentHash]),
  );
}

/** Keeps the files available until the returned release is called. */
export function holdApprovalFiles(viewId: string, view: ApprovalFiles) {
  const entry = registry.get(viewId) ?? { view, holds: 0 };
  entry.holds++;
  registry.set(viewId, entry);
  return () => {
    if (--entry.holds === 0) registry.delete(viewId);
  };
}

/** Undefined when unknown, finished, or not a mailbox of this user. */
export async function findApprovalFiles(viewId: string, userId: string) {
  const view = registry.get(viewId)?.view;
  if (!view) return;
  const account = await prisma.emailAccount.findFirst({
    where: { id: view.emailAccountId, ...accessibleEmailAccountWhere(userId) },
    select: { id: true },
  });
  if (account) return view;
}
