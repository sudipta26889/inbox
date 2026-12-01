-- AlterTable
ALTER TABLE "OrganizationRule" ADD COLUMN     "sharedFromEmailAccountId" TEXT;

-- CreateIndex
CREATE INDEX "OrganizationRule_sharedFromEmailAccountId_idx" ON "OrganizationRule"("sharedFromEmailAccountId");

-- AddForeignKey
ALTER TABLE "OrganizationRule" ADD CONSTRAINT "OrganizationRule_sharedFromEmailAccountId_fkey" FOREIGN KEY ("sharedFromEmailAccountId") REFERENCES "EmailAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;
