-- Nhà hàng tích "hàng đã về" trước khi có phiếu nhập kho (khách 09/12/2026)
ALTER TABLE "PurchaseOrderLine" ADD COLUMN "arrivedAt" TIMESTAMP(3);
ALTER TABLE "PurchaseOrderLine" ADD COLUMN "arrivedBy" TEXT;
