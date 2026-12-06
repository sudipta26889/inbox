import { NextResponse } from "next/server";
import { withAccountApiKey } from "@/utils/api-middleware";

// A key is made for one mailbox, so it learns of no other.
export const GET = withAccountApiKey("v1/accounts", [], async (request) => {
  const { emailAccountId, email, provider } = request.apiAuth;

  return NextResponse.json({
    accounts: [{ id: emailAccountId, email, provider, is_default: true }],
  });
});
