-- Lãi lỗ theo bộ phận, kiểm soát ngân sách, dữ liệu trước 08/2026 (họp khách 25/12/2026).
-- Chỉ thêm cột / bảng, không đổi dữ liệu cũ. Chạy lại nhiều lần không sao.
ALTER TABLE "MasterDataItem" ADD COLUMN IF NOT EXISTS "controlDepartment" TEXT;
ALTER TABLE "MasterDataItem" ADD COLUMN IF NOT EXISTS "controlGroup" TEXT;
ALTER TABLE "FinancialVoucher" ADD COLUMN IF NOT EXISTS "departmentCode" TEXT;
ALTER TABLE "DebtRecord" ADD COLUMN IF NOT EXISTS "departmentCode" TEXT;
ALTER TABLE "Accrual" ADD COLUMN IF NOT EXISTS "departmentCode" TEXT;

CREATE TABLE IF NOT EXISTS "LegacyEntryBatch" (
    "id" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "rowCount" INTEGER NOT NULL,
    "totalIn" DOUBLE PRECISION NOT NULL,
    "totalOut" DOUBLE PRECISION NOT NULL,
    "uploadedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LegacyEntryBatch_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "LegacyEntryBatch_createdAt_idx" ON "LegacyEntryBatch"("createdAt");

CREATE TABLE IF NOT EXISTS "LegacyEntry" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "rowNo" INTEGER NOT NULL,
    "entryDate" DATE NOT NULL,
    "docNo" TEXT NOT NULL DEFAULT '',
    "entryType" TEXT NOT NULL,
    "branchCode" TEXT NOT NULL,
    "partnerName" TEXT NOT NULL DEFAULT '',
    "description" TEXT NOT NULL DEFAULT '',
    "categoryName" TEXT NOT NULL DEFAULT '',
    "departmentName" TEXT NOT NULL DEFAULT '',
    "moneySource" TEXT NOT NULL DEFAULT '',
    "amountIn" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "amountOut" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "note" TEXT NOT NULL DEFAULT '',
    "searchText" TEXT NOT NULL,
    CONSTRAINT "LegacyEntry_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "LegacyEntry_batchId_idx" ON "LegacyEntry"("batchId");
CREATE INDEX IF NOT EXISTS "LegacyEntry_branchCode_entryDate_idx" ON "LegacyEntry"("branchCode", "entryDate");
DO $$ BEGIN
  ALTER TABLE "LegacyEntry" ADD CONSTRAINT "LegacyEntry_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "LegacyEntryBatch"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
