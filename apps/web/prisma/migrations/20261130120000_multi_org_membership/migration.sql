-- An email account can now be a member of several organizations.
DROP INDEX "Member_emailAccountId_key";

CREATE INDEX "Member_emailAccountId_idx" ON "Member"("emailAccountId");
