-- Doanh thu theo khu vực / bàn: tiền của từng khu, bàn trong một dòng doanh thu (họp khách 25/12/2026).
CREATE TABLE IF NOT EXISTS "RevenueAreaSplit" (
    "id" TEXT NOT NULL,
    "revenueRowId" TEXT NOT NULL,
    "areaName" TEXT NOT NULL,
    "tableName" TEXT NOT NULL,
    "netAmount" DOUBLE PRECISION NOT NULL,
    CONSTRAINT "RevenueAreaSplit_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "RevenueAreaSplit_revenueRowId_idx" ON "RevenueAreaSplit"("revenueRowId");
DO $$ BEGIN
  ALTER TABLE "RevenueAreaSplit" ADD CONSTRAINT "RevenueAreaSplit_revenueRowId_fkey" FOREIGN KEY ("revenueRowId") REFERENCES "RevenueImportRow"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
