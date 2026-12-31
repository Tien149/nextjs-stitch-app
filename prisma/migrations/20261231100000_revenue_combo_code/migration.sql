-- Combo rã theo món con thực tế, cost về combo (khách chốt 31/12/2026).
-- Chỉ thêm cột, dòng cũ để trống = giữ luật cũ. Chạy lại nhiều lần không sao.
ALTER TABLE "RevenueImportRow" ADD COLUMN IF NOT EXISTS "comboCode" TEXT;
