/**
 * Ghi khu vực / bàn cho các file doanh thu ĐÃ nạp trước khi có báo cáo Doanh thu theo khu vực.
 * Đọc dòng gốc của file (RevenueImportSourceLine, có từ 25/11/2026); file nạp trước ngày đó không
 * còn dòng gốc nên phải nạp lại file. Chỉ THÊM vào RevenueAreaSplit, không đụng số tiền nào.
 * Chạy lại nhiều lần không nhân đôi: dòng đã có khu thì bỏ qua.
 *
 *   npm run backfill:revenue-area              (chỉ xem, không ghi)
 *   npm run backfill:revenue-area -- --apply   (ghi)
 */
import { createRequire } from "node:module";
import { areaColumnsOf, areaSplitsOf } from "../lib/revenue-area.ts";

const require = createRequire(import.meta.url);
const { PrismaClient } = require("@prisma/custom-client");
const prisma = new PrismaClient();
const apply = process.argv.includes("--apply");

async function main() {
  const batches = await prisma.importBatch.findMany({
    where: { importType: "REVENUE_POS", sourceHeadersJson: { not: null } },
    select: { id: true, fileName: true, sourceHeadersJson: true, mappingJson: true },
    orderBy: { createdAt: "asc" },
  });
  let written = 0;
  for (const batch of batches) {
    const headers = JSON.parse(batch.sourceHeadersJson);
    const netHeader = JSON.parse(batch.mappingJson || "{}").net_amount;
    const columns = areaColumnsOf(headers, netHeader);
    if (columns.net < 0 || (columns.area < 0 && columns.table < 0)) {
      console.log(`- ${batch.fileName}: file không có cột Khu vực / Bàn, bỏ qua`);
      continue;
    }
    const lines = await prisma.revenueImportSourceLine.findMany({
      where: { importBatchId: batch.id, revenueRow: { areaSplits: { none: {} } } },
      select: { revenueRowId: true, cellsJson: true },
    });
    const byRow = new Map();
    for (const line of lines) {
      const list = byRow.get(line.revenueRowId) || [];
      list.push({ cells: JSON.parse(line.cellsJson) });
      byRow.set(line.revenueRowId, list);
    }
    const data = [...byRow].flatMap(([revenueRowId, rowLines]) =>
      areaSplitsOf(headers, rowLines, netHeader).map((split) => ({ revenueRowId, ...split })));
    console.log(`- ${batch.fileName}: ${byRow.size} dòng doanh thu, ${data.length} phần khu/bàn${apply ? "" : " (chưa ghi)"}`);
    if (!apply || data.length === 0) continue;
    // Cả file trong một giao dịch: đứt giữa chừng thì chạy lại vẫn đủ, không bị thiếu nửa dòng.
    await prisma.$transaction(async (tx) => {
      for (let start = 0; start < data.length; start += 2000) {
        await tx.revenueAreaSplit.createMany({ data: data.slice(start, start + 2000) });
      }
    }, { timeout: 300_000 });
    written += data.length;
  }
  console.log(apply ? `Đã ghi ${written} phần khu/bàn.` : "DRY-RUN: chưa ghi gì. Thêm --apply để ghi.");
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
