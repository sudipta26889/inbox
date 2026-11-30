import { t } from "@lingui/core/macro";
import Link from "next/link";
import { auth } from "@/utils/auth";
import { redirect } from "next/navigation";
import prisma from "@/utils/prisma";
import { prefixPath } from "@/utils/path";
import { PageWrapper } from "@/components/PageWrapper";
import { PageHeader } from "@/components/PageHeader";
import { initLingui } from "@/utils/i18n/server";

export default async function OrganizationPage({
  params,
}: {
  params: Promise<{ emailAccountId: string }>;
}) {
  const i18n = await initLingui();
  const { emailAccountId } = await params;

  const session = await auth();
  const userId = session?.user.id;
  if (!userId) redirect("/login");

  const members = await prisma.member.findMany({
    where: { emailAccountId, emailAccount: { userId } },
    orderBy: { createdAt: "asc" },
    select: { organizationId: true, organization: { select: { name: true } } },
  });

  if (!members.length) {
    redirect(prefixPath(emailAccountId, "/organization/create"));
  }

  if (members.length === 1) {
    redirect(`/organization/${members[0].organizationId}`);
  }

  return (
    <PageWrapper className="max-w-2xl mx-auto">
      <PageHeader title={t(i18n)`Organizations`} />
      <ul className="mt-4 space-y-2">
        {members.map(({ organizationId, organization }) => (
          <li key={organizationId}>
            <Link
              className="underline"
              href={`/organization/${organizationId}`}
            >
              {organization.name}
            </Link>
          </li>
        ))}
      </ul>
    </PageWrapper>
  );
}
