import { Prisma } from "@prisma/custom-client";
import { prisma } from "@/lib/prisma";
import { buildRevenueAreaReport, type AreaRowTotal, type AreaSplitTotal, type RevenueAreaData } from "@/lib/revenue-area";

export type RevenueAreaReport = RevenueAreaData & { branchCode: string };

/**
 * Doanh thu theo khu vực: 12 tháng của năm đang xem đặt cạnh năm trước. Cộng ngay trong câu SQL
 * vì hai năm có thể tới vài trăm nghìn dòng. Tháng tính theo ngày bán giờ Việt Nam như Sổ doanh thu.
 */
export async function getRevenueAreaReport(period: string, branchCode: string): Promise<RevenueAreaReport> {
  const year = Number(period.slice(0, 4));
  const start = new Date(`${year - 1}-01-01T00:00:00+07:00`);
  const end = new Date(`${year + 1}-01-01T00:00:00+07:00`);
  const where = Prisma.sql`r."deletedAt" IS NULL AND r."saleDate" >= ${start} AND r."saleDate" < ${end}
    ${branchCode === "ALL" ? Prisma.empty : Prisma.sql`AND r."branchCode" = ${branchCode}`}`;
  const month = Prisma.sql`to_char(r."saleDate" + interval '7 hours', 'YYYY-MM')`;
  const [splits, totals, masters] = await Promise.all([
    prisma.$queryRaw<AreaSplitTotal[]>(Prisma.sql`
      SELECT ${month} AS month, r."branchCode", s."areaName", s."tableName", SUM(s."netAmount")::float8 AS amount
      FROM "RevenueAreaSplit" s JOIN "RevenueImportRow" r ON r."id" = s."revenueRowId"
      WHERE ${where} GROUP BY 1, 2, 3, 4`),
    prisma.$queryRaw<AreaRowTotal[]>(Prisma.sql`
      SELECT ${month} AS month, r."branchCode", SUM(r."netAmount")::float8 AS amount
      FROM "RevenueImportRow" r WHERE ${where} GROUP BY 1, 2`),
    prisma.masterDataItem.findMany({
      where: { type: { in: ["SALES_AREA", "SALES_TABLE"] } },
      select: { type: true, code: true, name: true, branch: true, subGroup: true, status: true },
    }),
  ]);
  return {
    branchCode,
    ...buildRevenueAreaReport({
      year,
      splits,
      totals,
      areas: masters.filter((item) => item.type === "SALES_AREA"),
      tables: masters.filter((item) => item.type === "SALES_TABLE"),
    }),
  };
}
