import { Prisma } from "@prisma/custom-client";
import { prisma } from "@/lib/prisma";
import { CAPEX_REPORT_GROUPS, createPayrollItemResolver, createPnlDetailTree, DEPRECIATION_PNL_ACCOUNT, depreciationCatalogItemCode, DIRECT_PAYROLL_SOURCE_TYPES, finalizePnl, interestCatalogItemCodes, isInterestPnlLine, loadDepreciationPnlRows, loadDirectPayrollExpenseRows, loadPayrollPnlRows, NON_CAPEX_SOURCE_TYPES, pnlLineKeyOf, PAYROLL_IMPORT_SOURCE_TYPES, PAYROLL_PNL_ACCOUNT, withDepreciationPnlItem, withPayrollPnlItem, pnlLineAmount, PNL_ITEM_REQUIRED_LINES, PNL_STATEMENT_LINES, PNL_UNGROUPED_CODE, revenueChannelItemsOf, seedRevenueChannels, type PnlBucket, type PnlCatalog, type PnlLineKey, type PnlSeriesGroup, type PnlSeriesItem } from "@/lib/reports";
import { createDepartmentResolver } from "@/lib/department-resolve";
import { departmentNameMap, shortDepartmentName } from "@/lib/revenue-department";
import { isRevenueComponentCategory, REVENUE_ADJUST_CATEGORY_CODE, REVENUE_SVC_CATEGORY_CODE, REVENUE_VAT_CATEGORY_CODE, revenuePosJournalLines } from "@/lib/revenue-pos-journal";
import { loadRevenuePnlGroups, type CategoryLookupClient } from "@/lib/revenue-source";
import { headcountFromStored, isPnlHistoryChannelMetric, isPnlHistoryHeadcountMetric, loadPnlHistory, PNL_HISTORY_HEADCOUNT_PREFIX, PNL_HISTORY_CHANNEL_PREFIX, PNL_HISTORY_CUTOFF, PNL_HISTORY_DEFAULT_CHANNELS, pnlHistoryChannelMetric, PNL_HISTORY_ITEM_PREFIX, PNL_HISTORY_REVENUE_KINDS, PNL_HISTORY_REVENUE_PREFIX, pnlHistoryLines, pnlHistoryRevenueDepartment, revenueChannelLabel } from "@/lib/pnl-history";

/* ------------------------------------------------------------------------- *
 * Báo cáo theo feedback chị Bình 26/08/2026 (report_Feedback.pdf):
 *  - getPnlMatrix: bảng P&L đầy đủ hạng mục thu/chi trải 12 tháng, group theo nhóm.
 *  - getPayrollBudgetReport: lương chuẩn theo tỷ trọng bộ phận vs lương thực chi
 *    + biến động số lượng nhân sự.
 *  - getRevenueTrendReport: doanh thu kế hoạch vs thực hiện, cùng kỳ nhiều năm.
 * Tách khỏi lib/reports.ts vì cả ba đều chạy theo NĂM (nhiều kỳ) — không được gọi
 * getPnl 12 lần (mỗi lần kéo toàn bộ bút toán của kỳ), phải gộp bằng một câu SQL.
 * ------------------------------------------------------------------------- */

export type MatrixSeries = { code: string; name: string; months: number[]; total: number };
/** Nút chi tiết (nhóm/hạng mục) kèm kế hoạch 12 tháng — null khi cấp đó không set kế hoạch được. */
export type MatrixPlannedItem = PnlSeriesItem & { plan: number[] | null; planTotal: number | null };
export type MatrixPlannedGroup = MatrixPlannedItem & { items: MatrixPlannedItem[] };
/** Một dòng KQKD trên bảng cả năm: cùng nhãn/thứ tự với bảng một kỳ, mỗi tháng một cột, kèm kế hoạch. */
export type MatrixStatementLine = { key: string; label: string; subtotal: boolean; months: number[]; total: number; plan: number[]; planTotal: number; groups: MatrixPlannedGroup[] };

export const UNASSIGNED_DEPARTMENT = "UNASSIGNED";

function yearMonths(year: string) {
  return Array.from({ length: 12 }, (_, index) => `${year}-${String(index + 1).padStart(2, "0")}`);
}

function emptyBucket(): PnlBucket {
  return { revenue: 0, cogs: 0, payroll: 0, otherOpex: 0, otherIncome: 0, otherExpense: 0, capex: 0, interest: 0 };
}

function bumpSeries(map: Map<string, MatrixSeries>, code: string, name: string, monthIndex: number, amount: number) {
  const current = map.get(code) || { code, name, months: Array.from({ length: 12 }, () => 0), total: 0 };
  current.months[monthIndex] += amount;
  current.total += amount;
  map.set(code, current);
}

function sortedSeries(map: Map<string, MatrixSeries>) {
  return Array.from(map.values())
    .filter((row) => Math.abs(row.total) > 0.5)
    .sort((a, b) => (a.code === "UNCLASSIFIED" || a.code === UNASSIGNED_DEPARTMENT ? 1 : b.code === "UNCLASSIFIED" || b.code === UNASSIGNED_DEPARTMENT ? -1 : b.total - a.total));
}

type MatrixLineRow = {
  period: string;
  branchCode: string;
  accountType: string;
  reportGroup: string;
  pnlItemCode: string | null;
  categoryCode: string | null;
  departmentCode: string | null;
  /** Bút toán phiếu chi / công nợ phải trả — phần lương của nó P&L đọc thẳng chứng từ (DIRECT_PAYROLL_SOURCE_TYPES). */
  directPayrollSource?: boolean;
  /** Bộ phận quản trị ghi trên chứng từ lương lẻ — chỉ báo cáo theo bộ phận đọc. */
  controlDepartment?: string | null;
  debit: number;
  credit: number;
};

/** Gộp bút toán của cả năm bằng một câu SQL — mỗi dòng là một tổ hợp kỳ × loại TK × hạng mục. */
async function loadYearJournalLines(firstPeriod: string, lastPeriod: string, branchCode: string) {
  return prisma.$queryRaw<MatrixLineRow[]>(Prisma.sql`
    SELECT e."period",
           e."branchCode"     AS "branchCode",
           a."accountType"    AS "accountType",
           a."reportGroup"    AS "reportGroup",
           l."pnlItemCode"    AS "pnlItemCode",
           l."categoryCode"   AS "categoryCode",
           l."departmentCode" AS "departmentCode",
           (e."sourceType" IN (${Prisma.join(DIRECT_PAYROLL_SOURCE_TYPES)})) AS "directPayrollSource",
           SUM(l."debit")::float8  AS debit,
           SUM(l."credit")::float8 AS credit
    FROM "JournalLine" l
    JOIN "JournalEntry" e ON e."id" = l."entryId"
    JOIN "AccountingAccount" a ON a."id" = l."accountId"
    WHERE e."status" = 'POSTED'
      AND e."deletedAt" IS NULL
      AND a."deletedAt" IS NULL
      AND e."period" >= ${firstPeriod} AND e."period" <= ${lastPeriod}
      -- Dòng CAPEX chỉ là chi phí đầu tư ban đầu — cùng luật với getPnl (CAPEX_REPORT_GROUPS,
      -- NON_CAPEX_SOURCE_TYPES).
      AND (
        a."accountType" IN ('REVENUE', 'COGS', 'OPEX', 'OTHER_INCOME', 'OTHER_EXPENSE')
        OR (a."accountType" = 'ASSET' AND a."reportGroup" IN (${Prisma.join(CAPEX_REPORT_GROUPS)}) AND e."sourceType" NOT IN (${Prisma.join(NON_CAPEX_SOURCE_TYPES)}))
      )
      -- Lương import đọc thẳng từ bảng lương (loadPayrollPnlRows), bỏ bút toán 6421 máy sinh.
      AND e."sourceType" NOT IN (${Prisma.join(PAYROLL_IMPORT_SOURCE_TYPES)})
      ${branchCode === "ALL" ? Prisma.empty : Prisma.sql`AND e."branchCode" = ${branchCode}`}
    GROUP BY 1, 2, 3, 4, 5, 6, 7, 8
  `);
}

/** Mọi số thô của bảng 12 tháng — tách riêng để một lần đọc CSDL dựng được hai cách quy đổi ngân sách. */
export async function loadPnlMatrixInput(year: string, branchCode: string) {
  const months = yearMonths(year);
  const yearStart = new Date(`${year}-01-01T00:00:00`);
  const yearEnd = new Date(`${Number(year) + 1}-01-01T00:00:00`);
  const branchFilter = branchCode === "ALL" ? {} : { branchCode };
  return Promise.all([
    loadYearJournalLines(months[0], months[11], branchCode),
    prisma.masterDataItem.findMany({ where: { type: "PNL_ITEM" }, select: { code: true, name: true, group: true, subGroup: true, status: true } }),
    prisma.masterDataItem.findMany({ where: { type: "PNL_GROUP" }, select: { code: true, name: true, group: true, status: true } }),
    prisma.masterDataItem.findMany({ where: { type: "REVENUE_EXPENSE_CATEGORY" }, select: { code: true, name: true } }),
    loadRevenuePnlGroups(prisma as unknown as CategoryLookupClient),
    // subGroup = hạng mục P&L lương gắn cho bộ phận (createPayrollItemResolver).
    prisma.masterDataItem.findMany({ where: { type: "DEPARTMENT" }, select: { code: true, name: true, subGroup: true } }),
    // NGUỒN DUY NHẤT của dòng Doanh thu trên P&L (chốt với khách 06/09/2026): nhóm doanh thu
    // lấy "Doanh thu − Giảm giá", cộng hai dòng đứng riêng "Doanh thu SVC" = cột SVC và
    // "Doanh thu thuế GTGT" = cột Thuế. Cũng là nguồn của pie tỷ trọng (DT bếp + DT bar +
    // SVC + Thuế GTGT = 100%) mà bút toán 511 gộp một cục netAmount không tách ra được.
    prisma.revenueImportRow.findMany({
      where: { saleDate: { gte: yearStart, lt: yearEnd }, ...branchFilter },
      select: {
        saleDate: true, branchCode: true, departmentCode: true, channel: true, paymentMethod: true, revenueSource: true,
        grossAmount: true, discountAmount: true, feeAmount: true, vatAmount: true, cardFeeAmount: true, appFeeAmount: true, netAmount: true,
      },
    }),
    prisma.payrollImportRow.findMany({
      where: { period: { startsWith: `${year}-` }, ...branchFilter },
      select: { period: true, branchCode: true, insuranceAmount: true, bonusAmount: true },
    }),
    // Bảng lương mẫu theo bộ phận: KPI đứng chỗ khoản thưởng, bảo hiểm là phần công ty chịu.
    prisma.payrollDepartmentRow.findMany({
      where: { period: { startsWith: `${year}-` }, ...branchFilter },
      select: { period: true, branchCode: true, companyInsurance: true, kpiAmount: true },
    }),
    // Ngân sách từng tháng để chart COGS/LƯƠNG vẽ đường so sánh ("so sánh dựa vào ngân
    // sách đã được setup" — feedback mục 4). Target % doanh thu quy ra tiền theo target
    // doanh thu của chính kỳ đó.
    prisma.reportTarget.findMany({
      where: { period: { startsWith: `${year}-` }, deletedAt: null, ...branchFilter },
    }),
    /**
     * Công nợ phải trả khai là CHI PHÍ PHÁT SINH nhưng chưa có bút toán: chi phí đó chưa có
     * mặt ở bất kỳ dòng P&L nào. Khác cảnh báo doanh thu bên dưới — kỳ có thể đã ghi sổ từ
     * trước rồi mới nhập thêm công nợ, lúc đó doanh thu vẫn đủ mà chi phí thì thiếu, nhìn
     * bảng không tài nào biết (khách báo 19/09/2026).
     */
    prisma.debtRecord.findMany({
      // Khoản có lịch phân bổ treo 242, chi phí đi theo lịch — không phải "chưa ghi chi phí".
      where: { debtType: "PAYABLE", recognizeExpense: true, OR: [{ allocationMonths: null }, { allocationMonths: { lte: 1 } }], documentDate: { gte: yearStart, lt: yearEnd }, ...branchFilter },
      select: { id: true, code: true, documentDate: true, originalAmount: true },
      // Cờ recognizeExpense là cột mới: môi trường chạy code mới mà CHƯA chạy migration (hoặc
      // server còn giữ Prisma Client cũ trong bộ nhớ) sẽ ném ngay ở đây và giết cả bảng P&L —
      // đúng lỗi "Internal Server Error" khách gặp 19/09/2026. Cảnh báo công nợ chỉ là phần phụ,
      // không được phép kéo theo toàn bộ số liệu, nên hỏng thì bỏ cảnh báo chứ không hỏng bảng.
    }).catch((error: unknown) => {
      console.error("Không đọc được công nợ phải trả cho cảnh báo chưa ghi sổ (bỏ qua cảnh báo):", error);
      return [] as Array<{ id: string; code: string; documentDate: Date; originalAmount: number }>;
    }),
    // Khấu hao đọc thẳng từ màn Khấu hao, không đợi "Đồng bộ ghi sổ" (xem loadDepreciationPnlRows).
    loadDepreciationPnlRows(months[0], months[11], branchCode),
    // Lương đọc thẳng import bảng lương, không đợi bút toán 6421 (xem loadPayrollPnlRows).
    loadPayrollPnlRows(months[0], months[11], branchCode),
    // Khoản lương lẻ trên phiếu chi / chứng từ ngân hàng / công nợ đọc thẳng, không đợi ghi sổ.
    loadDirectPayrollExpenseRows(months[0], months[11], branchCode),
    // Số P&L nhập tay của các tháng trước khi lên phần mềm (lib/pnl-history.ts).
    loadPnlHistory(months[0], months[11], branchCode),
  ]);
}

/** Một khoản ĐÃ được cộng vào P&L, kèm cửa hàng / hạng mục / bộ phận (lib/department-pnl). */
export type PnlMatrixEntry = {
  monthIndex: number;
  branchCode: string;
  lineKey: PnlLineKey;
  amount: number;
  itemCode: string | null;
  itemName: string | null;
  departmentCode: string | null;
};

export type PnlMatrixOptions = {
  input?: Awaited<ReturnType<typeof loadPnlMatrixInput>>;
  /**
   * Ngân sách khai theo % doanh thu quy ra tiền theo đâu: "actual" (mặc định, như tab Ngân sách) =
   * doanh thu thực tế khi đã có; "target" = doanh thu kế hoạch, tức ngân sách chốt đầu năm.
   */
  percentBase?: "actual" | "target";
  /** Nhận từng khoản đúng lúc nó được cộng vào tổng, nên cộng lại luôn bằng P&L. */
  onEntry?: (entry: PnlMatrixEntry) => void;
};

export async function getPnlMatrix(year: string, branchCode: string, options: PnlMatrixOptions = {}) {
  const months = yearMonths(year);
  const [allJournalRows, catalogPnlItems, pnlGroups, categories, revenueGroups, departments, allRevenueRows, allPayrollRows, allPayrollDeptRows, targets, payableDebts, allDepreciationRows, allPayrollPnlRows, allDirectPayrollRows, history] = options.input || await loadPnlMatrixInput(year, branchCode);
  // Tháng × nhà hàng đã nhập tay thì bỏ số hệ thống của đúng ô đó — không cộng trùng.
  const systemRow = (row: { period: string; branchCode: string }) => !history.covers(row.period, row.branchCode);
  const journalRows = allJournalRows.filter(systemRow);
  const depreciationRows = allDepreciationRows.filter(systemRow);
  const payrollPnlRows = allPayrollPnlRows.filter(systemRow);
  const directPayrollRows = allDirectPayrollRows.filter(systemRow);
  const payrollRows = allPayrollRows.filter(systemRow);
  const payrollDeptRows = allPayrollDeptRows.filter(systemRow);
  const revenueRows = allRevenueRows.filter((row) => {
    const date = new Date(row.saleDate);
    return systemRow({ period: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`, branchCode: row.branchCode });
  });
  const postedDebtIds = new Set(
    payableDebts.length === 0 ? [] : (await prisma.journalEntry.findMany({
      where: { sourceType: "DEBT_PAYABLE", sourceId: { in: payableDebts.map((row) => row.id) } },
      select: { sourceId: true },
    })).map((row) => row.sourceId),
  );
  const unpostedDebtRows = payableDebts.filter((row) => !postedDebtIds.has(row.id));
  const unpostedDebts = {
    count: unpostedDebtRows.length,
    amount: Math.round(unpostedDebtRows.reduce((sum, row) => sum + row.originalAmount, 0)),
    months: [...new Set(unpostedDebtRows.map((row) => row.documentDate.toISOString().slice(0, 7)))].sort(),
  };
  const departmentName = departmentNameMap(departments);
  const deptLabel = (code: string) => (code === UNASSIGNED_DEPARTMENT ? "Chưa gán bộ phận" : departmentName.get(code) || code);
  // Dòng DOANH THU theo bộ phận: tên gọn ("Bếp"), doanh thu không gắn bộ phận là Phụ thu (khách 20/10/2026).
  const revenueDeptLabel = (code: string) => (code === UNASSIGNED_DEPARTMENT ? "Phụ thu" : shortDepartmentName(departmentName.get(code) || code));
  // Cây dòng KQKD -> nhóm -> hạng mục với 12 cột tháng, đi qua cùng builder với bảng một kỳ
  // nên lương lên dòng nhân sự, nhóm OPEX và hạng mục xếp cùng một thứ tự.
  const treeCategories = [
    ...categories,
    // Ba nhóm doanh thu cố định + rổ chưa phân loại, thêm vào để dòng Doanh thu hiện tên nhóm
    // chứ không phải mã trơ khi khách chưa khai danh mục tương ứng.
    ...revenueGroups.categories.filter((group) => !categories.some((category) => category.code.toUpperCase() === group.code.toUpperCase())),
  ];
  // Luôn có hạng mục "CPCĐ - CP Khấu Hao" trong Chi phí cố định để khấu hao có chỗ đứng, và một
  // hạng mục lương để lương import có chỗ đứng.
  const pnlItems = withPayrollPnlItem(withDepreciationPnlItem(catalogPnlItems, pnlGroups), pnlGroups);
  const catalog: PnlCatalog = { pnlItems, pnlGroups, categories: treeCategories, departments };
  const tree = createPnlDetailTree(catalog, 12);
  // Bút toán khấu hao 6424 được thay bằng số của màn Khấu hao — giữ cả hai là cộng hai lần.
  // Phần lương của bút toán phiếu chi / công nợ cũng vậy: đã đọc thẳng chứng từ (directPayrollRows).
  const historyLines = pnlHistoryLines(history.entries, pnlItems, pnlGroups);
  const rows: MatrixLineRow[] = [
    ...historyLines.filter((line) => !line.revenueSample).map((line) => ({
      period: line.period,
      branchCode: line.branchCode,
      accountType: line.account.accountType,
      reportGroup: line.account.reportGroup,
      pnlItemCode: line.pnlItemCode,
      categoryCode: null,
      departmentCode: null,
      debit: line.debit,
      credit: line.credit,
    })),
    ...journalRows.filter((row) => row.reportGroup !== DEPRECIATION_PNL_ACCOUNT.reportGroup
      && !(row.directPayrollSource && pnlLineKeyOf(row, tree.pnlItemRefOf(row.pnlItemCode)) === "payroll")),
    ...depreciationRows.map((row) => ({
      period: row.period,
      branchCode: row.branchCode,
      ...DEPRECIATION_PNL_ACCOUNT,
      pnlItemCode: null,
      categoryCode: null,
      departmentCode: row.departmentCode,
      debit: row.amount,
      credit: 0,
    })),
    ...payrollPnlRows.map((row) => ({
      period: row.period,
      branchCode: row.branchCode,
      ...PAYROLL_PNL_ACCOUNT,
      pnlItemCode: null,
      categoryCode: null,
      departmentCode: row.departmentCode,
      debit: row.amount,
      credit: 0,
    })),
    ...directPayrollRows.map((row) => ({
      period: row.period,
      branchCode: row.branchCode,
      accountType: row.accountType,
      reportGroup: row.reportGroup,
      pnlItemCode: row.pnlItemCode,
      categoryCode: row.categoryCode,
      departmentCode: row.departmentCode,
      controlDepartment: row.controlDepartment,
      debit: row.debit,
      credit: row.credit,
    })),
  ];
  // Kênh bán (Tại chỗ / Mang về / Grab) hiện đủ dưới từng nhóm doanh thu, kể cả khi chưa có tiền.
  seedRevenueChannels(tree, revenueGroups.seedGroups, revenueChannelItemsOf(catalog));

  const totals = months.map(() => emptyBucket());
  /** Thực tế từng cửa hàng × 12 tháng — cho bảng "hiệu quả theo cửa hàng" và so hòa vốn theo cửa hàng. */
  const branchTotals = new Map<string, PnlBucket[]>();
  /** OPEX thực tế theo "<cửa hàng>|<mã nhóm P&L>" — bảng hiệu quả theo cửa hàng tách Chi phí hoạt động theo nhóm như bảng P&L. */
  const branchOpexByGroup = new Map<string, number[]>();
  const revenueByDepartment = new Map<string, MatrixSeries>();
  const payrollByDepartment = new Map<string, MatrixSeries>();
  const cogsByDepartment = new Map<string, MatrixSeries>();
  /**
   * Lương thực chi theo bộ phận đi theo CHI PHÍ (khách 20/10/2026): khoản lương lẻ trên phiếu chi /
   * công nợ chỉ gắn hạng mục (vd 2.100.000 đ "Lương Bảo Trì & Sửa Chữa") không mang mã bộ phận nên
   * rơi vào "Chưa gắn bộ phận", trong khi Tổng hợp chi phí đã lên đúng hạng mục. Dòng thiếu bộ phận
   * suy bộ phận từ hạng mục: bộ phận hay đi với hạng mục đó nhất trong dữ liệu, không có thì bộ phận
   * mà danh mục gắn / tự khớp ra hạng mục đó.
   */
  const payrollItemOf = createPayrollItemResolver(catalogPnlItems, pnlGroups, departments);
  const payrollItemOfLine = (line: { pnlItemCode: string | null; departmentCode: string | null }) =>
    (line.pnlItemCode || payrollItemOf(line.departmentCode) || "").toUpperCase();
  const payrollDeptVotes = new Map<string, Map<string, number>>();
  const payrollWithoutDept: Array<{ item: string; monthIndex: number; amount: number }> = [];

  /** Doanh thu ĐÃ ghi sổ từng tháng — chỉ để cảnh báo kỳ chưa "Đồng bộ ghi sổ", không lên P&L. */
  const postedRevenueMonths = Array.from({ length: 12 }, () => 0);

  for (const row of rows) {
    const monthIndex = months.indexOf(row.period);
    if (monthIndex < 0) continue;
    const expense = row.debit - row.credit;
    const income = row.credit - row.debit;
    // Dòng Doanh thu KHÔNG lấy từ sổ cái: bút toán 511 vừa phụ thuộc việc đã bấm "Đồng bộ ghi
    // sổ" (chưa bấm là báo cáo trắng), vừa cộng thêm phiếu thu ghi doanh thu tay nên đè lên
    // doanh thu POS của cùng ngày thành số gấp đôi. Dựng lại từ file import ở khối bên dưới.
    if (row.accountType === "REVENUE") {
      postedRevenueMonths[monthIndex] += income;
      continue;
    }
    // departmentCode: lương 6421 lên hạng mục P&L theo bộ phận (createPayrollItemResolver).
    const journalLine = { account: row, pnlItemCode: row.pnlItemCode, categoryCode: row.categoryCode, departmentCode: row.departmentCode, debit: row.debit, credit: row.credit };
    const lineKey = tree.add(journalLine, monthIndex);
    if (!lineKey) continue;
    // Chi phí / thu nhập khác chưa gắn hạng mục P&L chỉ đứng ở dòng thông tin, không cộng vào
    // các con số của P&L (chốt chị Bình 20/09/2026) — nhờ vậy TỔNG = cộng các nhóm bên dưới.
    if (!tree.countsInPnl(journalLine)) continue;
    // CAPEX chỉ lấy bên Nợ (xem pnlLineAmount) — trừ vế Có 242 của phân bổ vào đây là CAPEX âm.
    const signed = pnlLineAmount(lineKey, journalLine);
    totals[monthIndex][lineKey] += signed;
    if (options.onEntry) {
      const isDepreciation = row.reportGroup === DEPRECIATION_PNL_ACCOUNT.reportGroup;
      const itemCode = lineKey === "otherIncome" ? row.pnlItemCode : tree.resolveItemCode(journalLine);
      options.onEntry({
        monthIndex, branchCode: row.branchCode, lineKey, amount: signed,
        itemCode, itemName: (itemCode && tree.pnlItemRefOf(itemCode)?.name) || null,
        // Khấu hao cả nhà hàng là một hạng mục chung, không tách theo nơi đặt tài sản.
        departmentCode: isDepreciation ? null : row.controlDepartment || row.departmentCode,
      });
    }
    const branchBuckets = branchTotals.get(row.branchCode) || months.map(() => emptyBucket());
    branchBuckets[monthIndex][lineKey] += signed;
    // Lãi vay: số ghi nhớ trong OPEX / CP khác để EBITDA cộng lại (finalizePnl).
    if (isInterestPnlLine(lineKey, tree.pnlItemRefOf(row.pnlItemCode))) {
      totals[monthIndex].interest += signed;
      branchBuckets[monthIndex].interest += signed;
    }
    branchTotals.set(row.branchCode, branchBuckets);
    if (lineKey === "otherOpex") {
      const groupKey = `${row.branchCode}|${tree.expenseGroupCodeOf(journalLine)}`;
      const series = branchOpexByGroup.get(groupKey) || months.map(() => 0);
      series[monthIndex] += signed;
      branchOpexByGroup.set(groupKey, series);
    }
    const dept = row.departmentCode || UNASSIGNED_DEPARTMENT;
    if (lineKey === "payroll") {
      const item = payrollItemOfLine(row);
      if (!row.departmentCode && item) payrollWithoutDept.push({ item, monthIndex, amount: expense });
      else {
        if (row.departmentCode && item) {
          const votes = payrollDeptVotes.get(item) || new Map<string, number>();
          votes.set(row.departmentCode, (votes.get(row.departmentCode) || 0) + Math.abs(expense));
          payrollDeptVotes.set(item, votes);
        }
        bumpSeries(payrollByDepartment, dept, deptLabel(dept), monthIndex, expense);
      }
    }
    if (lineKey === "cogs") bumpSeries(cogsByDepartment, dept, deptLabel(dept), monthIndex, expense);
  }

  if (payrollWithoutDept.length > 0) {
    const deptOfItem = new Map<string, string>();
    for (const [item, votes] of payrollDeptVotes) deptOfItem.set(item, [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0]);
    for (const department of departments) {
      const item = (payrollItemOf(department.code) || "").toUpperCase();
      if (item && !deptOfItem.has(item)) deptOfItem.set(item, department.code);
    }
    for (const line of payrollWithoutDept) {
      const dept = deptOfItem.get(line.item) || UNASSIGNED_DEPARTMENT;
      bumpSeries(payrollByDepartment, dept, deptLabel(dept), line.monthIndex, line.amount);
    }
  }

  // Tách doanh thu thu được thành: phần thuần theo bộ phận / theo kênh bán, cộng SVC và thuế
  // GTGT đứng riêng — ba nhóm này cộng lại đúng bằng tổng tiền khách trả (netAmount).
  const netRevenueByDepartment = new Map<string, MatrixSeries>();
  const netRevenueByChannel = new Map<string, MatrixSeries>();
  const svcMonths = Array.from({ length: 12 }, () => 0);
  const vatMonths = Array.from({ length: 12 }, () => 0);
  /** Dòng "Điều chỉnh doanh thu POS" (Tổng tiền ≠ DT − GG + SVC + Thuế, thường vài đồng làm tròn). */
  const adjustMonths = Array.from({ length: 12 }, () => 0);
  /** Tiền doanh thu ĐÃ IMPORT từng tháng — so với doanh thu đã ghi sổ để biết tháng nào còn treo. */
  const importedNetMonths = Array.from({ length: 12 }, () => 0);
  for (const row of revenueRows) {
    const date = new Date(row.saleDate);
    if (date.getFullYear() !== Number(year)) continue;
    const monthIndex = date.getMonth();
    importedNetMonths[monthIndex] += row.netAmount;

    // Dòng Doanh thu của P&L dựng thẳng từ dòng import, đi qua đúng bộ luật đang dùng lúc ghi
    // sổ (revenuePosJournalLines) nên bảng P&L và sổ cái vẫn cùng một cách tách: nhóm doanh
    // thu của món = Doanh thu − Giảm giá, thêm dòng SVC và dòng thuế GTGT, cắt theo kênh bán
    // bằng hạng mục P&L. Chỉ lấy vế Có 511; các dòng phí/tiền nhận là việc của sổ cái.
    const branchBuckets = branchTotals.get(row.branchCode) || months.map(() => emptyBucket());
    for (const line of revenuePosJournalLines(row)) {
      if (line.accountCode !== "511") continue;
      const debit = line.debit || 0;
      const credit = line.credit || 0;
      const amount = credit - debit;
      // Nhóm của dòng món quy về Đồ ăn / Đồ uống / Dịch vụ; dòng SVC / thuế GTGT / điều chỉnh
      // đã mang sẵn danh mục riêng nên giữ nguyên.
      const categoryCode = isRevenueComponentCategory(line.categoryCode) ? line.categoryCode ?? null : revenueGroups.groupOf(row.revenueSource).code;
      tree.add({ account: { accountType: "REVENUE", reportGroup: "" }, pnlItemCode: line.pnlItemCode ?? null, categoryCode, debit, credit }, monthIndex);
      totals[monthIndex].revenue += amount;
      options.onEntry?.({ monthIndex, branchCode: row.branchCode, lineKey: "revenue", amount, itemCode: categoryCode, itemName: null, departmentCode: isRevenueComponentCategory(categoryCode) ? null : line.departmentCode ?? null });
      branchBuckets[monthIndex].revenue += amount;
      const lineDept = line.departmentCode || UNASSIGNED_DEPARTMENT;
      bumpSeries(revenueByDepartment, lineDept, revenueDeptLabel(lineDept), monthIndex, amount);
      // Cấu thành doanh thu tách từ CHÍNH các dòng Có 511 ở trên (đã làm tròn như sổ cái) — cộng lại
      // đúng bằng dòng Doanh thu, không còn "Chênh với sổ cái" vài đồng (khách 21/10/2026).
      if (line.categoryCode === REVENUE_SVC_CATEGORY_CODE) svcMonths[monthIndex] += amount;
      else if (line.categoryCode === REVENUE_VAT_CATEGORY_CODE) vatMonths[monthIndex] += amount;
      else if (line.categoryCode === REVENUE_ADJUST_CATEGORY_CODE) adjustMonths[monthIndex] += amount;
      else {
        // Doanh thu không thuộc Bếp/Bar trên khối "Doanh thu theo bộ phận" là phụ thu — chị Bình
        // đặt tên dòng "DT Phụ Thu" (25/09/2026). Các bảng lương/ngân sách nhân sự giữ nhãn cũ.
        bumpSeries(netRevenueByDepartment, lineDept, lineDept === UNASSIGNED_DEPARTMENT ? "DT Phụ Thu" : `DT ${revenueDeptLabel(lineDept)}`, monthIndex, amount);
        const channel = revenueChannelLabel(row.channel) || "Chưa rõ kênh";
        bumpSeries(netRevenueByChannel, channel.toUpperCase(), `DT ${channel}`, monthIndex, amount);
      }
    }
    branchTotals.set(row.branchCode, branchBuckets);
  }
  // Doanh thu nhập tay (Bếp / Bar / Phụ thu, đã gồm SVC) của tháng trước khi lên phần mềm.
  /** Doanh thu thuần nhập tay (không SVC / thuế) theo "<kỳ>|<nhà hàng>" — để tách theo kênh bán. */
  const historyNetRevenue = new Map<string, number>();
  for (const line of historyLines) {
    if (!line.revenueSample) continue;
    const monthIndex = months.indexOf(line.period);
    if (monthIndex < 0) continue;
    const amount = line.credit - line.debit;
    tree.add({ account: { accountType: "REVENUE", reportGroup: "" }, pnlItemCode: null, categoryCode: line.revenueCategory || revenueGroups.groupOf(line.revenueSample).code, debit: line.debit, credit: line.credit }, monthIndex);
    totals[monthIndex].revenue += amount;
    const branchBuckets = branchTotals.get(line.branchCode) || months.map(() => emptyBucket());
    branchBuckets[monthIndex].revenue += amount;
    branchTotals.set(line.branchCode, branchBuckets);
    const dept = pnlHistoryRevenueDepartment(line.revenueKind) || UNASSIGNED_DEPARTMENT;
    options.onEntry?.({ monthIndex, branchCode: line.branchCode, lineKey: "revenue", amount, itemCode: line.revenueCategory || null, itemName: null, departmentCode: pnlHistoryRevenueDepartment(line.revenueKind) });
    bumpSeries(revenueByDepartment, dept, revenueDeptLabel(dept), monthIndex, amount);
    // SVC / thuế GTGT nhập tay đứng đúng dòng riêng như số từ file POS.
    if (line.revenueCategory === REVENUE_SVC_CATEGORY_CODE) svcMonths[monthIndex] += amount;
    else if (line.revenueCategory === REVENUE_VAT_CATEGORY_CODE) vatMonths[monthIndex] += amount;
    else {
      bumpSeries(netRevenueByDepartment, dept, dept === UNASSIGNED_DEPARTMENT ? "DT Phụ Thu" : `DT ${revenueDeptLabel(dept)}`, monthIndex, amount);
      const key = `${line.period}|${line.branchCode}`;
      historyNetRevenue.set(key, (historyNetRevenue.get(key) || 0) + amount);
    }
  }
  // Doanh thu nhập tay tách theo kênh bán (channel:<KÊNH>); phần chưa tách đứng dòng riêng.
  const historyChannelSplit = new Map<string, number>();
  for (const entry of history.entries) {
    if (!isPnlHistoryChannelMetric(entry.metric)) continue;
    const monthIndex = months.indexOf(entry.period);
    if (monthIndex < 0 || Math.abs(entry.amount) < 0.5) continue;
    const label = revenueChannelLabel(entry.metric.slice(PNL_HISTORY_CHANNEL_PREFIX.length));
    bumpSeries(netRevenueByChannel, label.toUpperCase(), `DT ${label}`, monthIndex, entry.amount);
    const key = `${entry.period}|${entry.branchCode}`;
    historyChannelSplit.set(key, (historyChannelSplit.get(key) || 0) + entry.amount);
  }
  for (const [key, amount] of historyNetRevenue) {
    const rest = amount - (historyChannelSplit.get(key) || 0);
    if (Math.abs(rest) >= 0.5) bumpSeries(netRevenueByChannel, "SO_LIEU_NHAP_TAY", "DT nhập tay chưa tách nguồn", months.indexOf(key.slice(0, 7)), rest);
  }
  const payrollBonusMonths = Array.from({ length: 12 }, () => 0);
  const payrollInsuranceMonths = Array.from({ length: 12 }, () => 0);
  for (const row of payrollRows) {
    const monthIndex = months.indexOf(row.period);
    if (monthIndex < 0) continue;
    payrollBonusMonths[monthIndex] += row.bonusAmount;
    payrollInsuranceMonths[monthIndex] += row.insuranceAmount;
  }
  for (const row of payrollDeptRows) {
    const monthIndex = months.indexOf(row.period);
    if (monthIndex < 0) continue;
    payrollBonusMonths[monthIndex] += row.kpiAmount;
    payrollInsuranceMonths[monthIndex] += row.companyInsurance;
  }

  // Kế hoạch (ngân sách) từng tháng, quy về tiền: target % doanh thu nhân với doanh thu THỰC TẾ
  // của cùng kỳ + cùng cửa hàng; tháng chưa có doanh thu thì nhân với target doanh thu.
  // Hạng mục P&L set riêng (metric "pnlItem:<code>") cộng lên dòng chứa nó; dòng OPEX ưu tiên
  // tổng các hạng mục, chỉ dùng target set thẳng vào dòng khi chưa có hạng mục nào (dữ liệu cũ).
  const revenueTargetByPeriodBranch = new Map<string, number>();
  for (const target of targets) {
    if (target.metric === "revenue") revenueTargetByPeriodBranch.set(`${target.period}|${target.branchCode}`, target.targetValue);
  }
  /**
   * Target % doanh thu quy ra tiền theo DOANH THU THỰC TẾ của kỳ (khách chốt 28/09/2026 — cùng
   * luật với tab Ngân sách): doanh thu chạy tới đâu, ngân sách chi phí co giãn tới đó. Tháng chưa
   * có doanh thu thực tế (tháng tương lai) thì mới lấy target doanh thu để còn lập kế hoạch.
   */
  const actualRevenueOf = (period: string, branch: string) => {
    const monthIndex = months.indexOf(period);
    if (monthIndex < 0) return 0;
    if (branch === "ALL") return totals[monthIndex].revenue;
    return branchTotals.get(branch)?.[monthIndex]?.revenue || 0;
  };
  const resolveTargetAmount = (target: { period: string; branchCode: string; targetMode: string; targetPercent: number | null; targetValue: number }) => {
    if (target.targetMode !== "PERCENT_REVENUE" || !target.targetPercent) return target.targetValue;
    const planned = revenueTargetByPeriodBranch.get(`${target.period}|${target.branchCode}`) || 0;
    if (options.percentBase === "target" && planned > 0) return planned * target.targetPercent;
    const actual = actualRevenueOf(target.period, target.branchCode);
    const base = Math.abs(actual) > 0.5 ? actual : planned;
    return base * target.targetPercent;
  };
  const zeros12 = () => Array.from({ length: 12 }, () => 0);
  /** Target hạng mục theo "<phạm vi>|<mã hạng mục>" — gộp lại sau theo cùng luật ALL-trước. */
  const planItemByScope = new Map<string, number[]>();
  const itemLineByCode = new Map<string, PnlLineKey>();
  /** Nhóm hạng mục -> dòng KQKD + các hạng mục của nó (ngân sách set ở cấp nhóm, khách yêu cầu 28/09/2026). */
  const groupInfoByCode = new Map<string, { lineKey: PnlLineKey; itemCodes: string[] }>();
  for (const line of PNL_STATEMENT_LINES) {
    if (line.subtotal) continue;
    for (const group of tree.groupsOf(line.key as PnlLineKey)) {
      for (const item of group.items) itemLineByCode.set(item.code, line.key as PnlLineKey);
      groupInfoByCode.set(group.code, { lineKey: line.key as PnlLineKey, itemCodes: group.items.map((item) => item.code) });
    }
  }
  /** Target set thẳng ở nhóm theo "<phạm vi>|<mã nhóm>". */
  const planGroupByScope = new Map<string, number[]>();
  type PlanBucket = Record<PnlLineKey, number[]>;
  const emptyPlanBucket = (): PlanBucket => ({ revenue: zeros12(), cogs: zeros12(), payroll: zeros12(), otherOpex: zeros12(), otherIncome: zeros12(), otherExpense: zeros12(), capex: zeros12() });
  /** Target set thẳng vào dòng, theo cửa hàng. */
  const linePlanByBranch = new Map<string, PlanBucket>();
  /** Tổng target hạng mục theo dòng, theo cửa hàng. */
  const itemPlanByBranch = new Map<string, PlanBucket>();
  const touchPlan = (map: Map<string, PlanBucket>, branch: string) => {
    const current = map.get(branch) || emptyPlanBucket();
    map.set(branch, current);
    return current;
  };
  let hasPlan = false;
  for (const target of targets) {
    const monthIndex = months.indexOf(target.period);
    if (monthIndex < 0) continue;
    const amount = resolveTargetAmount(target);
    if (target.metric.startsWith("pnlGroup:")) {
      const code = target.metric.slice("pnlGroup:".length);
      if (!groupInfoByCode.has(code)) continue;
      const scopeKey = `${target.branchCode}|${code}`;
      const series = planGroupByScope.get(scopeKey) || zeros12();
      series[monthIndex] += amount;
      planGroupByScope.set(scopeKey, series);
      hasPlan = true;
      continue;
    }
    if (target.metric.startsWith("pnlItem:")) {
      const code = target.metric.slice("pnlItem:".length);
      const lineKey = itemLineByCode.get(code);
      if (!lineKey) continue;
      const scopeKey = `${target.branchCode}|${code}`;
      const series = planItemByScope.get(scopeKey) || zeros12();
      series[monthIndex] += amount;
      planItemByScope.set(scopeKey, series);
      touchPlan(itemPlanByBranch, target.branchCode)[lineKey][monthIndex] += amount;
      hasPlan = true;
      continue;
    }
    const lineKey = target.metric as PnlLineKey;
    if (!(lineKey in emptyPlanBucket())) continue;
    touchPlan(linePlanByBranch, target.branchCode)[lineKey][monthIndex] += amount;
    hasPlan = true;
  }
  /**
   * Nhóm đã set ngân sách riêng thì THAY phần cộng từ hạng mục của nhóm đó (cùng luật tab Ngân
   * sách): kế hoạch dòng = Σ nhóm, mỗi nhóm = số của nhóm nếu set, không thì Σ hạng mục.
   */
  for (const [scopeKey, series] of planGroupByScope) {
    const [scope, code] = scopeKey.split("|");
    const info = groupInfoByCode.get(code);
    if (!info) continue;
    const bucket = touchPlan(itemPlanByBranch, scope);
    for (let monthIndex = 0; monthIndex < 12; monthIndex += 1) {
      if (!(series[monthIndex] > 0)) continue;
      const itemsSum = info.itemCodes.reduce((sum, itemCode) => sum + (planItemByScope.get(`${scope}|${itemCode}`)?.[monthIndex] || 0), 0);
      bucket[info.lineKey][monthIndex] += series[monthIndex] - itemsSum;
    }
  }
  /**
   * Kế hoạch của một phạm vi (cửa hàng hoặc "ALL"): dòng OPEX ưu tiên tổng hạng mục, dòng khác
   * lấy target set thẳng. Trả về 7 dòng gốc chưa suy ra để còn gộp nhiều phạm vi.
   */
  const rawPlan = (branch: string): PlanBucket => {
    const lines = linePlanByBranch.get(branch) || emptyPlanBucket();
    const items = itemPlanByBranch.get(branch) || emptyPlanBucket();
    const result = emptyPlanBucket();
    for (const key of Object.keys(result) as PnlLineKey[]) {
      // CAPEX cũng có hạng mục (nhóm Chi phí đầu tư ban đầu) nên cùng luật với OPEX.
      const useItems = (key === "otherOpex" || key === "capex") && items[key].some((value) => value > 0);
      result[key] = months.map((_, monthIndex) => (useItems ? items[key][monthIndex] : lines[key][monthIndex]));
    }
    return result;
  };
  // Lãi vay kế hoạch = ngân sách set cho các hạng mục lãi vay nằm trong kế hoạch OPEX — cộng lại
  // ra EBITDA kế hoạch giống bên thực tế (EBITDA = LN vận hành + CP lãi vay + CAPEX).
  const interestPlanCodes = interestCatalogItemCodes(pnlItems).filter((code) => itemLineByCode.get(code) === "otherOpex");
  // Chỉ khi OPEX của phạm vi đó lấy theo hạng mục (rawPlan) — OPEX set thẳng vào dòng (dữ liệu
  // cũ) không tách được phần lãi vay nên coi như 0.
  const interestPlanOf = (scope: string) => {
    const series = zeros12();
    if (!(itemPlanByBranch.get(scope)?.otherOpex || []).some((value) => value > 0)) return series;
    for (const code of interestPlanCodes) {
      const plan = planItemByScope.get(`${scope}|${code}`);
      if (plan) for (let monthIndex = 0; monthIndex < 12; monthIndex += 1) series[monthIndex] += plan[monthIndex] || 0;
    }
    return series;
  };
  const finalizeRaw = (raw: PlanBucket, interest: number[]) => months.map((_, monthIndex) => finalizePnl({
    revenue: raw.revenue[monthIndex], cogs: raw.cogs[monthIndex], payroll: raw.payroll[monthIndex],
    otherOpex: raw.otherOpex[monthIndex], otherIncome: raw.otherIncome[monthIndex], otherExpense: raw.otherExpense[monthIndex],
    capex: raw.capex[monthIndex],
    interest: interest[monthIndex] || 0,
  }));
  // Ngân sách có thể set ở cấp "ALL" (toàn hệ thống) lẫn từng cửa hàng (tab Ngân sách xem theo
  // phạm vi nào thì set ở phạm vi đó). Xem toàn hệ thống: tháng nào có số ở cấp ALL thì lấy số
  // đó, không thì cộng các cửa hàng — tránh cộng trùng hai cấp.
  const realBranches = Array.from(new Set<string>([...linePlanByBranch.keys(), ...itemPlanByBranch.keys()])).filter((code) => code !== "ALL");
  const planByBranch = new Map<string, ReturnType<typeof finalizeRaw>>();
  for (const branch of realBranches) planByBranch.set(branch, finalizeRaw(rawPlan(branch), interestPlanOf(branch)));
  const allLevel = rawPlan("ALL");
  const branchRaws = realBranches.map((branch) => rawPlan(branch));
  const mergedRaw = emptyPlanBucket();
  for (const key of Object.keys(mergedRaw) as PnlLineKey[]) {
    mergedRaw[key] = months.map((_, monthIndex) => (allLevel[key][monthIndex] > 0 ? allLevel[key][monthIndex] : branchRaws.reduce((sum, raw) => sum + raw[key][monthIndex], 0)));
  }
  const allInterest = interestPlanOf("ALL");
  const branchInterest = realBranches.map((branch) => interestPlanOf(branch));
  const plans = finalizeRaw(mergedRaw, months.map((_, monthIndex) => (allLevel.otherOpex[monthIndex] > 0
    ? allInterest[monthIndex]
    : branchInterest.reduce((sum, series) => sum + series[monthIndex], 0))));
  const planBranches = new Set<string>(realBranches);
  const planLine = (key: string) => plans.map((bucket) => (bucket as unknown as Record<string, number>)[key] || 0);
  // Đường ngân sách trên chart COGS/LƯƠNG (giữ nguyên hợp đồng cũ).
  const budgets = { revenue: planLine("revenue"), cogs: planLine("cogs"), payroll: planLine("payroll") };

  const planItemByCode = new Map<string, number[]>();
  for (const [scopeKey, series] of planItemByScope) {
    const [scope, code] = scopeKey.split("|");
    const merged = planItemByCode.get(code) || zeros12();
    const allSeries = planItemByScope.get(`ALL|${code}`);
    for (let monthIndex = 0; monthIndex < 12; monthIndex += 1) {
      if (allSeries && allSeries[monthIndex] > 0) merged[monthIndex] = allSeries[monthIndex];
      else if (scope !== "ALL") merged[monthIndex] += series[monthIndex];
    }
    planItemByCode.set(code, merged);
  }
  // Cùng luật gộp ALL-trước cho kế hoạch set ở cấp nhóm.
  const planGroupByCode = new Map<string, number[]>();
  for (const [scopeKey, series] of planGroupByScope) {
    const [scope, code] = scopeKey.split("|");
    const merged = planGroupByCode.get(code) || zeros12();
    const allSeries = planGroupByScope.get(`ALL|${code}`);
    for (let monthIndex = 0; monthIndex < 12; monthIndex += 1) {
      if (allSeries && allSeries[monthIndex] > 0) merged[monthIndex] = allSeries[monthIndex];
      else if (scope !== "ALL") merged[monthIndex] += series[monthIndex];
    }
    planGroupByCode.set(code, merged);
  }

  /**
   * Bảng hoạch định KHÔNG hiện hạng mục "Chưa phân loại P&L" (yêu cầu 09/09/2026): không ai
   * set được kế hoạch cho một rổ chứng từ chưa gán hạng mục, để đó chỉ làm bảng rối.
   *
   * Chỉ ẩn dòng chi tiết — số tiền vẫn nằm trong dòng TỔNG của chỉ tiêu (OPEX, giá vốn...) và
   * vẫn trừ vào lợi nhuận như cũ, nên dòng tổng có thể lớn hơn tổng các dòng nhìn thấy. Muốn
   * biết còn bao nhiêu chưa phân loại thì xem tab Tổng hợp chi phí bên Sổ quỹ. Nhóm "Chưa gắn
   * nhóm hạng mục P&L" còn hạng mục thật thì vẫn giữ, chỉ trừ đi phần vừa ẩn để nhóm khớp với
   * các hạng mục bên dưới nó.
   */
  /**
   * Phần đang bị ẩn, cộng theo tháng — để bảng hiện lại thành MỘT dòng "Chưa gán hạng mục P&L"
   * ở cuối khối. Không có dòng này thì dòng TỔNG lớn hơn hẳn tổng các dòng nhìn thấy mà không
   * ai hiểu vì sao: khách nhìn OPEX tháng 8 thấy 281,7 tr ở ba nhóm nhưng tổng ghi 1.484,9 tr
   * và tưởng hệ thống cộng khống (khách báo 20/09/2026).
   */
  /**
   * Chỉ tách/ẩn phần "chưa gán hạng mục" cho các dòng THUỘC luật bắt buộc hạng mục
   * (PNL_ITEM_REQUIRED_LINES — cogs/payroll/otherOpex/otherExpense/otherIncome).
   *
   * Doanh thu và CAPEX không thuộc luật đó: tiền của chúng luôn nằm trong TỔNG bất kể có hạng
   * mục hay không (countsInPnl trả true vô điều kiện). Lọc "chưa phân loại" ra rồi gắn nhãn
   * "không tính vào P&L" cho hai dòng này là SAI — dòng CAPEX gần như không bao giờ gắn hạng
   * mục (mua tài sản không đi qua hạng mục chi phí) nên toàn bộ số tiền bị dán nhãn "loại trừ"
   * trong khi TỔNG bên dưới vẫn cộng đủ y nguyên — khách đọc thấy mâu thuẫn, tưởng CAPEX ngừng
   * cập nhật (khách báo 21/09/2026). Với hai dòng này, giữ hạng mục "Chưa phân loại" nằm y
   * nguyên trong nhóm như trước giờ, không tách ra.
   */
  const unclassifiedMonthsOf = (lineKey: PnlLineKey, groups: PnlSeriesGroup[]) => {
    if (!PNL_ITEM_REQUIRED_LINES.includes(lineKey)) return months.map(() => 0);
    return months.map((_, monthIndex) => groups
      .reduce((sum, group) => sum + group.items
        .filter((item) => item.code === "UNCLASSIFIED")
        .reduce((itemSum, item) => itemSum + (item.months[monthIndex] || 0), 0), 0));
  };

  const hideUnclassifiedDetail = (lineKey: PnlLineKey, groups: PnlSeriesGroup[]) => {
    if (!PNL_ITEM_REQUIRED_LINES.includes(lineKey)) return groups;
    return groups
      .map((group) => {
        const hidden = group.items.filter((item) => item.code === "UNCLASSIFIED");
        if (hidden.length === 0) return group;
        const items = group.items.filter((item) => item.code !== "UNCLASSIFIED");
        const months = group.months.map((value, monthIndex) => value - hidden.reduce((sum, item) => sum + item.months[monthIndex], 0));
        return { ...group, items, months, total: months.reduce((sum, value) => sum + value, 0) };
      })
      .filter((group) => group.items.length > 0 || Math.abs(group.total) > 0.5 || group.code !== PNL_UNGROUPED_CODE);
  };

  /** Kế hoạch đính kèm từng nhóm/hạng mục: dòng OPEX set theo hạng mục nên nhóm = tổng hạng mục; dòng khác chỉ có kế hoạch ở cấp dòng. */
  const withPlan = (lineKey: PnlLineKey, groups: PnlSeriesGroup[]) => groups.map((group) => {
    const items = group.items.map((item) => {
      const plan = planItemByCode.get(item.code) || null;
      return { ...item, plan, planTotal: plan ? plan.reduce((sum, value) => sum + value, 0) : null };
    });
    const detailLine = lineKey === "otherOpex";
    const groupPlan = planGroupByCode.get(group.code);
    // Nhóm set riêng thì lấy số của nhóm tháng đó, không thì cộng hạng mục.
    const plan = detailLine || groupPlan
      ? months.map((_, monthIndex) => (groupPlan && groupPlan[monthIndex] > 0
        ? groupPlan[monthIndex]
        : items.reduce((sum, item) => sum + (item.plan?.[monthIndex] || 0), 0)))
      : null;
    return { ...group, items, plan, planTotal: plan ? plan.reduce((sum, value) => sum + value, 0) : null };
  });

  // Thực tế + kế hoạch theo cửa hàng (xếp theo doanh thu thực tế giảm dần, cửa hàng chỉ có kế hoạch đứng sau).
  const branchCodes = new Set<string>([...branchTotals.keys(), ...planBranches]);
  const opexGroupCodes = tree.groupsOf("otherOpex").map((group) => group.code);
  const byBranch = Array.from(branchCodes, (code) => {
    const actual = (branchTotals.get(code) || months.map(() => emptyBucket())).map((bucket) => finalizePnl(bucket));
    const plan = planByBranch.get(code) || months.map(() => finalizePnl(emptyBucket()));
    // Kế hoạch nhóm của cửa hàng: số set ở nhóm nếu có, không thì cộng hạng mục (cùng luật rawPlan).
    // OPEX set thẳng vào dòng (dữ liệu cũ) không tách được nhóm — màn hình tự hiện phần dư.
    const opexGroups = opexGroupCodes.map((groupCode) => {
      const groupPlan = planGroupByScope.get(`${code}|${groupCode}`);
      const itemCodes = groupInfoByCode.get(groupCode)?.itemCodes || [];
      return {
        code: groupCode,
        actual: branchOpexByGroup.get(`${code}|${groupCode}`) || months.map(() => 0),
        plan: months.map((_, monthIndex) => (groupPlan && groupPlan[monthIndex] > 0
          ? groupPlan[monthIndex]
          : itemCodes.reduce((sum, itemCode) => sum + (planItemByScope.get(`${code}|${itemCode}`)?.[monthIndex] || 0), 0))),
      };
    });
    return { code, actual, plan, opexGroups };
  }).sort((a, b) => b.actual.reduce((sum, bucket) => sum + bucket.revenue, 0) - a.actual.reduce((sum, bucket) => sum + bucket.revenue, 0));

  const finalizedTotals = totals.map((bucket) => finalizePnl(bucket));
  /**
   * Tháng đã import doanh thu nhưng sổ cái chưa ghi đồng doanh thu nào. Dòng Doanh thu của P&L
   * không còn phụ thuộc việc ghi sổ, nhưng giá vốn và chi phí thì có — kỳ chưa "Đồng bộ ghi sổ"
   * ở màn Kế toán sẽ ra lãi ảo. Trả về đây để màn hình nói thẳng ra thay vì để người dùng đoán.
   */
  const unpostedMonths = months.filter((_, index) => importedNetMonths[index] > 0.5 && Math.abs(postedRevenueMonths[index]) <= 0.5);
  const statement: MatrixStatementLine[] = PNL_STATEMENT_LINES.map((line) => {
    const monthValues = finalizedTotals.map((total) => (total as unknown as Record<string, number>)[line.key] || 0);
    const plan = planLine(line.key);
    const rawGroups = line.subtotal ? [] : tree.groupsOf(line.key as PnlLineKey);
    const unclassified = line.subtotal ? months.map(() => 0) : unclassifiedMonthsOf(line.key as PnlLineKey, rawGroups);
    return {
      key: line.key,
      label: line.label,
      subtotal: line.subtotal,
      months: monthValues,
      total: monthValues.reduce((sum, value) => sum + value, 0),
      plan,
      planTotal: plan.reduce((sum, value) => sum + value, 0),
      groups: line.subtotal ? [] : withPlan(line.key as PnlLineKey, hideUnclassifiedDetail(line.key as PnlLineKey, rawGroups)),
      /** Chứng từ chưa khai Hạng mục P&L: không set kế hoạch được nhưng vẫn nằm trong dòng TỔNG. */
      unclassified,
      unclassifiedTotal: unclassified.reduce((sum, value) => sum + value, 0),
    };
  });

  return {
    year,
    branchCode,
    months,
    /**
     * Hạng mục "CPCĐ - CP Khấu Hao" (số đọc thẳng màn Khấu hao). Màn Hoạch định giữ dòng này hiện
     * cả khi "Ẩn dòng bằng 0" — khách yêu cầu 24/09/2026, cửa hàng chưa chạy khấu hao thì dòng
     * bằng 0 và bị ẩn nên tưởng thiếu.
     */
    depreciationItemCode: depreciationCatalogItemCode(pnlItems),
    totals: finalizedTotals,
    /** Cấu thành doanh thu cho pie tỷ trọng và các đường DT bếp/DT bar trên chart COGS. */
    revenueSplit: {
      byDepartment: sortedSeries(netRevenueByDepartment),
      byChannel: sortedSeries(netRevenueByChannel),
      svc: svcMonths,
      vat: vatMonths,
      adjust: adjustMonths,
    },
    /** Cấu phần chi phí nhân sự cho chart LƯƠNG (SVC & KPI, bảo hiểm). */
    payrollSplit: { bonus: payrollBonusMonths, insurance: payrollInsuranceMonths },
    /** Ngân sách tháng đã quy đổi % — đường so sánh trên chart COGS/LƯƠNG. */
    budgets,
    /** Có set kế hoạch nào trong năm chưa — chưa có thì các màn Dự báo/Định mức nhắc set ở tab Ngân sách. */
    hasPlan,
    /** Kỳ đã import doanh thu mà chưa "Đồng bộ ghi sổ" — cụm Hoạch định hiện cảnh báo nhắc bấm. */
    unpostedMonths,
    /** Công nợ phải trả khai "phát sinh trong kỳ" mà chưa ghi sổ: chi phí chưa lên P&L. */
    unpostedDebts,
    /** Kế hoạch 12 tháng đã cộng mọi cửa hàng, đủ các dòng suy ra (LN gộp, EBITDA, LN vận hành). */
    plans,
    /** Thực tế + kế hoạch từng cửa hàng — bảng hiệu quả theo cửa hàng và hòa vốn theo cửa hàng. */
    byBranch,
    /** Bảng KQKD cả năm: 10 dòng -> nhóm -> hạng mục, mỗi tháng một cột. */
    statement,
    revenueByDepartment: sortedSeries(revenueByDepartment),
    payrollByDepartment: sortedSeries(payrollByDepartment),
    cogsByDepartment: sortedSeries(cogsByDepartment),
  };
}

/* ------------------------------------------------------------------------- *
 * Ngân sách nhân sự theo tỷ trọng bộ phận
 * ------------------------------------------------------------------------- */

export type DepartmentRatioRow = {
  branchCode: string;
  departmentCode: string;
  /** Tháng bộ tỷ trọng này được set (YYYY-MM) — khác kỳ đang xem nghĩa là đang kế thừa. */
  period: string;
  ratio: number;
  industryMin: number | null;
  industryMax: number | null;
  note: string | null;
};

type RatioRecord = { branchCode: string; departmentCode: string; period: string; ratio: number; industryMin: number | null; industryMax: number | null; note: string | null };

/**
 * Bộ tỷ trọng có hiệu lực ở một tháng = bản set gần nhất có period <= tháng đó (mỗi cửa hàng +
 * bộ phận một dòng). Chốt quý xong đổi tỷ lệ thì set ở tháng đầu quý mới, các tháng sau tự theo.
 */
function effectiveRatiosAt(rows: RatioRecord[], month: string) {
  const picked = new Map<string, RatioRecord>();
  for (const row of rows) {
    if (row.period > month) continue;
    const key = `${row.branchCode}|${row.departmentCode}`;
    const current = picked.get(key);
    if (!current || row.period > current.period) picked.set(key, row);
  }
  return [...picked.values()];
}

/**
 * Lương chuẩn của một bộ phận = tỷ trọng bộ phận × TỔNG doanh thu P&L (gồm SVC, thuế GTGT) của cửa hàng
 * trong tháng — đúng bảng "Tỷ trọng ngành F&B đối với các bộ phận" trong feedback: Bếp
 * 12.8% nghĩa là 12.8% doanh thu toàn nhà hàng, không phải 12.8% doanh thu món bếp.
 * Báo cáo trải 12 tháng của năm chứa `period`; form tỷ trọng hiện bộ có hiệu lực ở `period`.
 */
export async function getPayrollBudgetReport(period: string, branchCode: string) {
  const year = period.slice(0, 4);
  const months = yearMonths(year);
  const start = new Date(`${year}-01-01T00:00:00`);
  const end = new Date(`${Number(year) + 1}-01-01T00:00:00`);
  const branchFilter = branchCode === "ALL" ? {} : { branchCode };
  const [departments, ratioRows, allRevenueRows, allPayrollRows, allPayrollDeptRows, pnl, history] = await Promise.all([
    // `group` là ô Nhóm của danh mục Phòng ban (Vận hành / Văn phòng) — bảng nhân sự theo tháng
    // tách khối theo ô này.
    prisma.masterDataItem.findMany({ where: { type: "DEPARTMENT", status: "ACTIVE" }, select: { code: true, name: true, group: true }, orderBy: { code: "asc" } }),
    // Lấy cả bộ set từ các năm trước: tháng 1 chưa set riêng thì kế thừa bộ cuối của năm trước.
    prisma.departmentCostRatio.findMany({
      where: { period: { lte: months[11] }, metric: "payroll", deletedAt: null, ...branchFilter },
      select: { branchCode: true, departmentCode: true, period: true, ratio: true, industryMin: true, industryMax: true, note: true },
    }),
    prisma.revenueImportRow.findMany({
      where: { saleDate: { gte: start, lt: end }, ...branchFilter },
      select: {
        saleDate: true, branchCode: true, departmentCode: true, channel: true, paymentMethod: true, revenueSource: true,
        grossAmount: true, discountAmount: true, feeAmount: true, vatAmount: true, cardFeeAmount: true, appFeeAmount: true, netAmount: true,
      },
    }),
    prisma.payrollImportRow.findMany({
      where: { period: { startsWith: `${year}-` }, ...branchFilter },
      select: { period: true, branchCode: true, departmentCode: true, employeeCode: true, baseSalary: true, allowanceAmount: true, bonusAmount: true, insuranceAmount: true, netAmount: true },
    }),
    prisma.payrollDepartmentRow.findMany({
      where: { period: { startsWith: `${year}-` }, ...branchFilter },
      select: { period: true, branchCode: true, departmentCode: true, headcount: true, totalCompanyCost: true, companyInsurance: true, netAmount: true },
    }),
    // Tổng doanh thu và chi phí nhân sự lấy đúng số của P&L / Dashboard P&L (khách báo 29/09/2026:
    // bảng nhân sự lệch Dashboard — thiếu thuế GTGT ở doanh thu, thiếu khoản lương lẻ ở CP lương).
    getPnlMatrix(year, branchCode),
    // Số nhập tay của tháng trước khi lên phần mềm: doanh thu + đầu người (lib/pnl-history.ts).
    loadPnlHistory(months[0], months[11], branchCode),
  ]);
  // Tháng × nhà hàng đã nhập tay P&L thì bỏ số hệ thống của ô đó, như getPnlMatrix.
  const systemRow = (row: { period: string; branchCode: string }) => !history.covers(row.period, row.branchCode);
  const revenueRows = allRevenueRows.filter((row) => {
    const date = new Date(row.saleDate);
    return systemRow({ period: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`, branchCode: row.branchCode });
  });
  const payrollRows = allPayrollRows.filter(systemRow);
  const payrollDeptRows = allPayrollDeptRows.filter(systemRow);
  const departmentName = departmentNameMap(departments);
  const deptLabel = (code: string) => (code === UNASSIGNED_DEPARTMENT ? "Chưa gán bộ phận" : departmentName.get(code) || code);
  // Dòng DOANH THU theo bộ phận: tên gọn ("Bếp"), doanh thu không gắn bộ phận là Phụ thu (khách 20/10/2026).
  const revenueDeptLabel = (code: string) => (code === UNASSIGNED_DEPARTMENT ? "Phụ thu" : shortDepartmentName(departmentName.get(code) || code));
  // Import lương từng lưu nguyên chữ ô Phòng ban ("Team Bar", "bar") thay vì mã danh mục, nên
  // lương thực tế không khớp bộ phận set tỷ trọng (đường thực tế = 0). Quy về mã (luật chung ở
  // lib/department-resolve); không khớp gì thì giữ nguyên để vẫn hiện riêng một dòng.
  const resolveDepartment = createDepartmentResolver(departments);
  const payrollDept = (raw: string | null) => {
    const value = (raw || "").trim();
    if (!value) return UNASSIGNED_DEPARTMENT;
    return resolveDepartment(value) || value;
  };

  // Doanh thu theo tháng: tổng từng cửa hàng (nền tính lương chuẩn) + cắt theo bộ phận (dòng tham chiếu).
  // Tách bằng ĐÚNG bộ luật dòng Doanh thu của P&L (revenuePosJournalLines, vế Có 511): nhóm món
  // = Doanh thu − Giảm giá theo bộ phận, cộng SVC, Thuế GTGT và chênh lệch Tổng tiền. Từng chỉ
  // lấy Doanh thu − Giảm giá nên "Tổng doanh thu" thấp hơn P&L đúng bằng SVC + thuế, và dòng
  // file không tách cột (chỉ có Tổng tiền) thì mất hẳn (khách báo 29/09/2026).
  // Nền lương chuẩn = đúng Doanh thu P&L của cửa hàng (gồm SVC, thuế GTGT, chênh lệch Tổng tiền)
  // — khách chốt 29/09/2026, trước đó là doanh thu món + SVC (trước thuế).
  const pnlRevenueByBranch = new Map<string, number[]>();
  const revenueTotalByBranch = new Map<string, number[]>();
  const svcTotalByBranch = new Map<string, number[]>();
  const revenueByDepartment = new Map<string, MatrixSeries>();
  const svcByDepartment = new Map<string, MatrixSeries>();
  const monthArray = () => Array.from({ length: 12 }, () => 0);
  const adjustTotal = monthArray();
  for (const row of revenueRows) {
    const date = new Date(row.saleDate);
    if (date.getFullYear() !== Number(year)) continue;
    const monthIndex = date.getMonth();
    const branchTotal = revenueTotalByBranch.get(row.branchCode) || monthArray();
    const svc = svcTotalByBranch.get(row.branchCode) || monthArray();
    const pnlBranch = pnlRevenueByBranch.get(row.branchCode) || monthArray();
    for (const line of revenuePosJournalLines(row)) {
      if (line.accountCode !== "511") continue;
      const amount = (line.credit || 0) - (line.debit || 0);
      const dept = line.departmentCode || UNASSIGNED_DEPARTMENT;
      pnlBranch[monthIndex] += amount;
      // Thuế GTGT và tổng doanh thu lấy thẳng từ getPnlMatrix (revenue.totalVat / pnlTotal).
      if (line.categoryCode === REVENUE_VAT_CATEGORY_CODE) continue;
      if (line.categoryCode === REVENUE_SVC_CATEGORY_CODE) {
        svc[monthIndex] += amount;
        bumpSeries(svcByDepartment, dept, revenueDeptLabel(dept), monthIndex, amount);
      } else if (line.categoryCode === REVENUE_ADJUST_CATEGORY_CODE) adjustTotal[monthIndex] += amount;
      else {
        branchTotal[monthIndex] += amount;
        bumpSeries(revenueByDepartment, dept, revenueDeptLabel(dept), monthIndex, amount);
      }
    }
    revenueTotalByBranch.set(row.branchCode, branchTotal);
    svcTotalByBranch.set(row.branchCode, svc);
    pnlRevenueByBranch.set(row.branchCode, pnlBranch);
  }
  // Doanh thu nhập tay (Bếp / Bar / Phụ thu, SVC, thuế) — nền lương chuẩn của tháng trước khi lên phần mềm.
  for (const entry of history.entries) {
    if (!entry.metric.startsWith(PNL_HISTORY_REVENUE_PREFIX)) continue;
    const monthIndex = months.indexOf(entry.period);
    const kind = entry.metric.slice(PNL_HISTORY_REVENUE_PREFIX.length);
    if (monthIndex < 0 || !PNL_HISTORY_REVENUE_KINDS.some((option) => option.kind === kind)) continue;
    const pnlBranch = pnlRevenueByBranch.get(entry.branchCode) || monthArray();
    pnlBranch[monthIndex] += entry.amount;
    pnlRevenueByBranch.set(entry.branchCode, pnlBranch);
    if (kind === "VAT") continue;
    if (kind === "SVC") {
      const svc = svcTotalByBranch.get(entry.branchCode) || monthArray();
      svc[monthIndex] += entry.amount;
      svcTotalByBranch.set(entry.branchCode, svc);
      bumpSeries(svcByDepartment, UNASSIGNED_DEPARTMENT, revenueDeptLabel(UNASSIGNED_DEPARTMENT), monthIndex, entry.amount);
      continue;
    }
    const dept = pnlHistoryRevenueDepartment(kind) || UNASSIGNED_DEPARTMENT;
    const branchTotal = revenueTotalByBranch.get(entry.branchCode) || monthArray();
    branchTotal[monthIndex] += entry.amount;
    revenueTotalByBranch.set(entry.branchCode, branchTotal);
    bumpSeries(revenueByDepartment, dept, revenueDeptLabel(dept), monthIndex, entry.amount);
  }
  const revenueTotal = monthArray();
  const svcTotal = monthArray();
  for (const values of revenueTotalByBranch.values()) values.forEach((value, index) => { revenueTotal[index] += value; });
  for (const values of svcTotalByBranch.values()) values.forEach((value, index) => { svcTotal[index] += value; });

  // Lương chuẩn: cộng theo từng cửa hàng vì mỗi cửa hàng có bộ tỷ trọng riêng, và từng tháng
  // vì bộ tỷ trọng đổi theo mốc set (chốt quý xong phân bổ lại cho quý sau).
  const standardByDepartment = new Map<string, MatrixSeries>();
  const ratioTotalByMonth = monthArray();
  months.forEach((month, index) => {
    let baseTotal = 0;
    let standardTotal = 0;
    // Mẫu số cộng doanh thu MỖI cửa hàng một lần — từng cộng lại theo từng bộ phận nên 5 bộ phận
    // thì mẫu số gấp 5, tổng tỷ trọng 28% hiện thành 5,6% và ô % lương bị tô đỏ oan.
    const countedBranches = new Set<string>();
    for (const ratio of effectiveRatiosAt(ratioRows, month)) {
      const base = pnlRevenueByBranch.get(ratio.branchCode)?.[index] || 0;
      if (!base) continue;
      if (!countedBranches.has(ratio.branchCode)) {
        countedBranches.add(ratio.branchCode);
        baseTotal += base;
      }
      if (!ratio.ratio) continue;
      standardTotal += base * ratio.ratio;
      bumpSeries(standardByDepartment, ratio.departmentCode, deptLabel(ratio.departmentCode), index, base * ratio.ratio);
    }
    // Tổng tỷ trọng đang áp ở tháng đó (xem nhiều cửa hàng thì là bình quân gia quyền theo doanh thu).
    ratioTotalByMonth[index] = baseTotal ? standardTotal / baseTotal : 0;
  });
  // Bộ có hiệu lực ở kỳ đang chọn — form "Tỷ trọng lương theo bộ phận" nạp từ đây.
  const ratios = effectiveRatiosAt(ratioRows, period);
  const ratioPeriods = [...new Set(ratioRows.filter((row) => row.period.startsWith(`${year}-`)).map((row) => row.period))].sort();

  // Đầu người + bảo hiểm từ import bảng lương. Lương thực chi KHÔNG cộng ở đây mà lấy dòng Chi phí
  // nhân sự của P&L (pnl.payrollByDepartment): gồm import bảng lương (loadPayrollPnlRows, cùng luật
  // lương + phụ cấp + thưởng / tổng chi phí công ty) và các khoản lương lẻ ghi qua chứng từ.
  const insuranceTotal = monthArray();
  const headcountSets = new Map<string, Set<string>>();
  const totalHeadcountSets = months.map(() => new Set<string>());
  for (const row of payrollRows) {
    const monthIndex = months.indexOf(row.period);
    if (monthIndex < 0) continue;
    const dept = payrollDept(row.departmentCode);
    insuranceTotal[monthIndex] += row.insuranceAmount;
    const key = `${dept}|${monthIndex}`;
    const set = headcountSets.get(key) || new Set<string>();
    set.add(row.employeeCode);
    headcountSets.set(key, set);
    totalHeadcountSets[monthIndex].add(row.employeeCode);
  }
  // Mẫu theo bộ phận không còn mã nhân viên để đếm, mà khai thẳng số lượng nhân sự.
  const headcountNumbers = new Map<string, number>();
  const totalHeadcountNumbers = monthArray();
  for (const row of payrollDeptRows) {
    const monthIndex = months.indexOf(row.period);
    if (monthIndex < 0) continue;
    const dept = payrollDept(row.departmentCode);
    insuranceTotal[monthIndex] += row.companyInsurance;
    const key = `${dept}|${monthIndex}`;
    headcountNumbers.set(key, (headcountNumbers.get(key) || 0) + row.headcount);
    totalHeadcountNumbers[monthIndex] += row.headcount;
  }
  // Đầu người nhập tay ở màn "Số liệu trước khi lên phần mềm".
  for (const entry of history.entries) {
    if (!isPnlHistoryHeadcountMetric(entry.metric)) continue;
    const monthIndex = months.indexOf(entry.period);
    if (monthIndex < 0) continue;
    const people = headcountFromStored(entry.amount);
    const key = `${payrollDept(entry.metric.slice(PNL_HISTORY_HEADCOUNT_PREFIX.length))}|${monthIndex}`;
    headcountNumbers.set(key, (headcountNumbers.get(key) || 0) + people);
    totalHeadcountNumbers[monthIndex] += people;
  }

  const headcountByDepartment: MatrixSeries[] = [];
  const headcountDeptCodes = [...new Set([...headcountSets.keys(), ...headcountNumbers.keys()].map((key) => key.split("|")[0]))];
  for (const dept of headcountDeptCodes) {
    const series = { code: dept, name: deptLabel(dept), months: monthArray(), total: 0 };
    for (let index = 0; index < 12; index += 1) {
      const count = (headcountSets.get(`${dept}|${index}`)?.size || 0) + (headcountNumbers.get(`${dept}|${index}`) || 0);
      // Nhân sự chia đôi ghi số lẻ (0,5): cộng số thực rồi tròn 2 chữ số để khỏi ra 20.499999.
      series.months[index] = Math.round(count * 100) / 100;
      series.total += series.months[index];
    }
    headcountByDepartment.push(series);
  }
  headcountByDepartment.sort((a, b) => b.total - a.total);

  return {
    year,
    period,
    branchCode,
    months,
    departments,
    /** Các tháng trong năm có set bộ tỷ trọng riêng — để người dùng thấy mốc đã chốt. */
    ratioPeriods,
    /** Tổng tỷ trọng có hiệu lực từng tháng — dòng "% lương thực chi / doanh thu" so với số này. */
    ratioTotalByMonth,
    ratios: ratios.map((row): DepartmentRatioRow => ({
      branchCode: row.branchCode,
      departmentCode: row.departmentCode,
      period: row.period,
      ratio: row.ratio,
      industryMin: row.industryMin,
      industryMax: row.industryMax,
      note: row.note,
    })),
    revenue: {
      // Tên trường giữ nguyên cho client; giá trị là Doanh thu − Giảm giá (không còn là gross).
      totalGross: revenueTotal,
      totalSvc: svcTotal,
      /** Chênh lệch Tổng tiền so với Doanh thu − Giảm giá + SVC + Thuế (hoa hồng, phí ship...). */
      totalAdjust: adjustTotal,
      byDepartment: sortedSeries(revenueByDepartment),
      svcByDepartment: sortedSeries(svcByDepartment),
      /** Thuế GTGT (cột Thuế file POS) — một dòng doanh thu của P&L. */
      totalVat: pnl.revenueSplit.vat,
      /** TỔNG DOANH THU đúng như P&L / Dashboard P&L: Doanh thu − Giảm giá + SVC + Thuế GTGT (+ chênh lệch Tổng tiền). */
      pnlTotal: pnl.totals.map((bucket) => bucket.revenue),
    },
    standard: {
      byDepartment: sortedSeries(standardByDepartment),
      total: months.map((_, index) => [...standardByDepartment.values()].reduce((sum, row) => sum + row.months[index], 0)),
    },
    actual: {
      byDepartment: pnl.payrollByDepartment,
      total: pnl.totals.map((bucket) => bucket.payroll),
      insurance: insuranceTotal,
    },
    headcount: {
      byDepartment: headcountByDepartment,
      total: totalHeadcountSets.map((set, index) => Math.round((set.size + totalHeadcountNumbers[index]) * 100) / 100),
    },
  };
}

/* ------------------------------------------------------------------------- *
 * Doanh thu kế hoạch vs thực hiện + cùng kỳ nhiều năm
 * ------------------------------------------------------------------------- */

export async function getRevenueTrendReport(period: string, branchCode: string, years = 3) {
  const currentYear = Number(period.slice(0, 4));
  const firstYear = currentYear - Math.max(1, years) + 1;
  const branchFilter = branchCode === "ALL" ? {} : { branchCode };
  /**
   * Doanh thu thực hiện = ĐÚNG dòng Doanh thu của P&L / Dashboard (khách 22/10/2026 đặt báo cáo
   * cùng kỳ ngay trên Dashboard): vế Có 511 dựng từ file POS (revenuePosJournalLines) + số nhập tay
   * trước khi lên phần mềm. Từng đọc bút toán 511 đã ghi sổ — lệch P&L khi chưa Đồng bộ ghi sổ
   * hoặc có phiếu thu ghi doanh thu tay.
   */
  const [rows, targets, history] = await Promise.all([
    prisma.revenueImportRow.findMany({
      where: { saleDate: { gte: new Date(`${firstYear}-01-01T00:00:00`), lt: new Date(`${currentYear + 1}-01-01T00:00:00`) }, ...branchFilter },
      select: {
        saleDate: true, branchCode: true, departmentCode: true, channel: true, paymentMethod: true, revenueSource: true,
        grossAmount: true, discountAmount: true, feeAmount: true, vatAmount: true, cardFeeAmount: true, appFeeAmount: true, netAmount: true,
      },
    }),
    prisma.reportTarget.findMany({ where: { metric: "revenue", period: { startsWith: `${currentYear}-` }, ...branchFilter } }),
    loadPnlHistory(`${firstYear}-01`, `${currentYear}-12`, branchCode),
  ]);
  const series = new Map<number, number[]>();
  for (let yearValue = firstYear; yearValue <= currentYear; yearValue += 1) series.set(yearValue, Array.from({ length: 12 }, () => 0));
  // Doanh thu nhập tay của tháng trước khi lên phần mềm; ô đó bỏ số hệ thống (lib/pnl-history.ts).
  for (const entry of history.entries) {
    if (!entry.metric.startsWith(PNL_HISTORY_REVENUE_PREFIX)) continue;
    const values = series.get(Number(entry.period.slice(0, 4)));
    const monthIndex = Number(entry.period.slice(5, 7)) - 1;
    if (values && monthIndex >= 0) values[monthIndex] += entry.amount;
  }
  for (const row of rows) {
    const date = new Date(row.saleDate);
    const rowPeriod = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
    if (history.covers(rowPeriod, row.branchCode)) continue;
    const values = series.get(date.getFullYear());
    if (!values) continue;
    for (const line of revenuePosJournalLines(row)) {
      if (line.accountCode === "511") values[date.getMonth()] += (line.credit || 0) - (line.debit || 0);
    }
  }
  const plan = Array.from({ length: 12 }, () => 0);
  for (const target of targets) {
    const monthIndex = Number(target.period.slice(5, 7)) - 1;
    if (monthIndex >= 0) plan[monthIndex] += target.targetValue;
  }
  return {
    period,
    branchCode,
    year: String(currentYear),
    plan,
    series: [...series.entries()]
      .map(([yearValue, values]) => ({ year: String(yearValue), months: values, total: values.reduce((sum, value) => sum + value, 0) }))
      .sort((a, b) => Number(a.year) - Number(b.year)),
  };
}

/** Một ô nhập được trên màn "Số liệu trước khi lên phần mềm": metric + tên hiển thị. */
export type PnlHistoryEditorItem = { metric: string; name: string };
/** informational: dòng chỉ tách số của dòng khác (doanh thu theo nguồn) — không cộng vào lợi nhuận. */
export type PnlHistoryEditorLine = { key: string; label: string; informational?: boolean; unit?: "people"; groups: Array<{ code: string; name: string; items: PnlHistoryEditorItem[] }> };

/**
 * Khung nhập số P&L thực tế của các tháng trước khi lên phần mềm (khách 19/10/2026) — cùng cây
 * dòng → nhóm → hạng mục như Dự báo P&L. Doanh thu nhập theo Bếp / Bar / Phụ thu (đã gồm SVC).
 */
export async function getPnlHistoryEditor(year: string, branchCode: string) {
  const months = yearMonths(year);
  const [catalogPnlItems, pnlGroups, categories, departments, revenueGroups, entries, importedChannels] = await Promise.all([
    prisma.masterDataItem.findMany({ where: { type: "PNL_ITEM" }, select: { code: true, name: true, group: true, subGroup: true, status: true } }),
    prisma.masterDataItem.findMany({ where: { type: "PNL_GROUP" }, select: { code: true, name: true, group: true, status: true } }),
    prisma.masterDataItem.findMany({ where: { type: "REVENUE_EXPENSE_CATEGORY" }, select: { code: true, name: true } }),
    prisma.masterDataItem.findMany({ where: { type: "DEPARTMENT" }, select: { code: true, name: true, subGroup: true, status: true } }),
    loadRevenuePnlGroups(prisma as unknown as CategoryLookupClient),
    prisma.pnlHistoryEntry.findMany({
      where: { period: { gte: months[0], lte: months[11] }, ...(branchCode === "ALL" ? {} : { branchCode }) },
      select: { period: true, branchCode: true, metric: true, amount: true, updatedBy: true, updatedAt: true },
    }),
    // Kênh bán đã có trên file POS — để ô nhập tay cùng tên kênh với số hệ thống.
    prisma.revenueImportRow.groupBy({ by: ["channel"], where: branchCode === "ALL" ? {} : { branchCode } }),
  ]);
  const activeDepartments = departments.filter((department) => department.status !== "INACTIVE");
  const pnlItems = withPayrollPnlItem(withDepreciationPnlItem(catalogPnlItems, pnlGroups), pnlGroups);
  const tree = createPnlDetailTree({ pnlItems, pnlGroups, categories, departments }, 1);
  const channelItems = new Map<string, PnlHistoryEditorItem>();
  const addChannel = (name: string) => {
    const label = revenueChannelLabel(name);
    const metric = pnlHistoryChannelMetric(label);
    if (label && !channelItems.has(metric)) channelItems.set(metric, { metric, name: `DT ${label}` });
  };
  PNL_HISTORY_DEFAULT_CHANNELS.forEach(addChannel);
  importedChannels.forEach((row) => addChannel(row.channel || ""));
  entries.filter((entry) => isPnlHistoryChannelMetric(entry.metric)).forEach((entry) => addChannel(entry.metric.slice(PNL_HISTORY_CHANNEL_PREFIX.length)));
  const lines: PnlHistoryEditorLine[] = [{
    key: "revenue",
    label: `${PNL_STATEMENT_LINES[0].label} (gồm SVC)`,
    groups: [{
      code: "REVENUE",
      name: "Doanh thu theo bộ phận",
      items: PNL_HISTORY_REVENUE_KINDS.map((kind) => ({ metric: `${PNL_HISTORY_REVENUE_PREFIX}${kind.kind}`, name: kind.category ? kind.label : revenueGroups.groupOf(kind.sample).name || kind.label })),
    }],
  }, {
    key: "revenueChannel",
    label: "Doanh thu theo nguồn (kênh bán)",
    informational: true,
    groups: [{ code: "REVENUE_CHANNEL", name: "Doanh thu theo nguồn", items: [...channelItems.values()] }],
  }];
  for (const statement of PNL_STATEMENT_LINES) {
    if (statement.subtotal || statement.key === "revenue") continue;
    const groups = tree.groupsOf(statement.key as PnlLineKey)
      .map((group) => {
        const items = group.items.filter((item) => item.code !== "UNCLASSIFIED").map((item) => ({ metric: `${PNL_HISTORY_ITEM_PREFIX}${item.code}`, name: item.name }));
        // Nhóm Thu nhập khác chưa có hạng mục con: nhập thẳng vào nhóm (cây P&L cộng vào nhóm đó).
        if (items.length === 0 && statement.key === "otherIncome" && group.code !== PNL_UNGROUPED_CODE) {
          return { code: group.code, name: group.name, items: [{ metric: `${PNL_HISTORY_ITEM_PREFIX}${group.code}`, name: group.name }] };
        }
        return { code: group.code, name: group.name, items };
      })
      .filter((group) => group.items.length > 0);
    lines.push({ key: statement.key, label: statement.label, groups });
    // Số lượng nhân sự đứng ngay dưới Chi phí nhân sự — số cho tab Ngân sách nhân sự (khách 22/10/2026).
    if (statement.key === "payroll") {
      lines.push({
        key: "headcount",
        label: "Số lượng nhân sự (người)",
        informational: true,
        unit: "people",
        groups: [{ code: "HEADCOUNT", name: "Số lượng nhân sự", items: activeDepartments.map((department) => ({ metric: `${PNL_HISTORY_HEADCOUNT_PREFIX}${department.code}`, name: department.name })) }],
      });
    }
  }
  // Ô ALL là tổng các nhà hàng (chỉ xem), nhập phải chọn từng nhà hàng.
  const values: Record<string, number> = {};
  for (const entry of entries) {
    const key = `${entry.metric}|${entry.period}`;
    values[key] = (values[key] || 0) + (isPnlHistoryHeadcountMetric(entry.metric) ? headcountFromStored(entry.amount) : entry.amount);
  }
  const lastUpdate = entries.reduce<{ by: string | null; at: Date } | null>((latest, entry) =>
    (!latest || entry.updatedAt > latest.at ? { by: entry.updatedBy, at: entry.updatedAt } : latest), null);
  return {
    year,
    branchCode,
    cutoff: PNL_HISTORY_CUTOFF,
    months: months.filter((month) => month < PNL_HISTORY_CUTOFF),
    lines,
    values,
    lastUpdate: lastUpdate ? { by: lastUpdate.by, at: lastUpdate.at.toISOString() } : null,
  };
}
