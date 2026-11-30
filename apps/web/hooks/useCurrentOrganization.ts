import { useAccount } from "@/providers/EmailAccountProvider";
import { useUser } from "@/hooks/useUser";

/** The current email account's organizations, oldest membership first. */
export function useCurrentOrganizations() {
  const { emailAccountId, emailAccount } = useAccount();
  const { data: user } = useUser();
  const currentEmailAccountId = emailAccount?.id || emailAccountId;

  return (user?.members ?? [])
    .filter((member) => member.emailAccountId === currentEmailAccountId)
    .map((member) => ({
      id: member.organizationId,
      name: member.organization?.name,
    }));
}
