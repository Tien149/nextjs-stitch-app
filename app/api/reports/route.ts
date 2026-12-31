import { getRevenueSourceExport } from "@/lib/revenue-source-export";
import { controlFields } from "@/lib/department-control";
import { getDepartmentBudgetReport, getDepartmentPnlReport, getDepartmentSetup, saveAllocationRatios } from "@/lib/department-pnl-server";
import { getCashPlan, saveCashSettings } from "@/lib/cash-plan-server";
import { NextResponse } from "next/server";
import { prismaDateRange } from "@/lib/date-range";
import { requireMenuAccess, requireMenuAction } from "@/lib/api-auth";
import { allowedDepartmentsOf } from "@/lib/department-scope";
import { allowedMenuTabs, canPerformMenuAction, canViewFinancialDashboard } from "@/lib/auth-demo";
import { assertBranchAccess, ensureRevenueComponentCategories, postJournalEntry, requestedBranch } from "@/lib/accounting";
import { prisma } from "@/lib/prisma";
import { cashSourceAnchorPeriod, createMoneySourceMatcher, getBalanceSheet, getCashSourceReport, getPnl, getRevenueDayImportRows, getRevenueExplosionCheck, getRevenueImportExport, getRevenueLedger, getRevenueLedgerDetail, getRevenueSettlementReport, getTrend, PNL_UNGROUPED_CODE } from "@/lib/reports";
import { deleteRevenueImportRows } from "@/lib/import-commit";
import { cashSourceCheck } from "@/lib/cash-source-check";
import { getPayrollBudgetReport, getPnlHistoryEditor, getPnlMatrix, getRevenueTrendReport } from "@/lib/report-budget";
import { headcountToStored, isPnlHistoryChannelMetric, isPnlHistoryHeadcountMetric, isPnlHistoryPeriod, PNL_HISTORY_HEADCOUNT_PREFIX, PNL_HISTORY_CHANNEL_PREFIX, PNL_HISTORY_CUTOFF, PNL_HISTORY_ITEM_PREFIX, PNL_HISTORY_REVENUE_KINDS, PNL_HISTORY_REVENUE_PREFIX } from "@/lib/pnl-history";
import { getPnlNotes, savePnlNote, toPnlNoteKind } from "@/lib/pnl-note";
import { getRevenueAreaReport } from "@/lib/revenue-area-server";
import { getSalesAnalysis, saveSalesItemNote, saveSalesShiftConfig } from "@/lib/sales-analysis-server";
import { getDailyPnl } from "@/lib/daily-pnl-server";
import { apiError, assertPeriodOpen, businessError, cleanText, findClosedPeriod, isPeriodLocked, normalizePeriod, toNumber } from "@/lib/phase3";
import { writeAuditLog } from "@/lib/audit-log";
import { createCashierCashMatcher, moneySourceDisplayName, moneySourceMatchesBranch, normalizeMoneySourceGroup } from "@/lib/money-sources";
import { voucherMatchesShift } from "@/lib/shifts";
import { summarizeDailyDepositHistories } from "@/lib/daily-deposit-report";
import { emptyDailyCashBucket, summarizeDailyCashReceiptVouchers } from "@/lib/daily-cash-receipts";
import { isRevenueGroupCategory, SALES_RECEIPT_CATEGORY_CODES } from "@/lib/voucher-rules";
import { revenuePosJournalLines } from "@/lib/revenue-pos-journal";

const menuHref = "/reports";
const restaurantSalesCategoryCodes = SALES_RECEIPT_CATEGORY_CODES;

type DailyCashBucket = { total: number; cash: number; transfer: number; card: number; grab: number; other: number };

/**
 * Khoảng [start, end] của báo cáo: có Từ ngày / Đến ngày (khách yêu cầu 03/10/2026) thì theo
 * khoảng đó (giờ VN), không thì cả tháng của kỳ.
 */
function reportRange(period: string, dayRange?: { from?: string | null; to?: string | null }) {
  const range = dayRange ? prismaDateRange(dayRange) : null;
  if (!range) return monthRange(period);
  const month = monthRange(period);
  return {
    start: range.gte || new Date("1900-01-01T00:00:00Z"),
    end: range.lt ? new Date(range.lt.getTime() - 1) : month.end,
  };
}

function monthRange(period: string) {
  const start = new Date(`${period}-01T00:00:00`);
  const end = new Date(start);
  end.setMonth(end.getMonth() + 1);
  end.setMilliseconds(end.getMilliseconds() - 1);
  return { start, end };
}

function dayRange(dateText: string, shift: string) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(dateText) ? dateText : new Date().toISOString().slice(0, 10);
  const startHour = shift === "EVENING" ? 15 : 0;
  const endHour = shift === "MORNING" ? 15 : 24;
  return {
    date,
    start: new Date(`${date}T${String(startHour).padStart(2, "0")}:00:00`),
    end: new Date(`${date}T${String(endHour).padStart(2, "0")}:00:00`),
  };
}

function addAmount(bucket: DailyCashBucket, key: keyof Omit<DailyCashBucket, "total">, amount: number) {
  bucket.total += amount;
  bucket[key] += amount;
}

function classifyPayment(paymentMethod: string | null | undefined, channel?: string | null) {
  const method = (paymentMethod || "").toUpperCase();
  const saleChannel = (channel || "").toUpperCase();
  if (saleChannel.includes("GRAB") || method.includes("GRAB")) return "grab" as const;
  if (method.includes("CASH") || method.includes("TIEN MAT") || method.includes("TIỀN MẶT")) return "cash" as const;
  if (method.includes("CARD") || method.includes("POS") || method.includes("QUET") || method.includes("QUẸT")) return "card" as const;
  if (method.includes("BANK") || method.includes("TRANSFER") || method.includes("CHUYEN") || method.includes("CHUYỂN")) return "transfer" as const;
  return "other" as const;
}

/**
 * Xếp một dòng doanh thu POS vào nhóm hình thức thanh toán.
 *
 * Nối về danh mục nguồn tiền trước rồi mới đọc nhóm; chỉ khi không nối được mới đoán bằng chữ.
 * Máy bán hàng ghi mã rút gọn như "MOMO_EDC" — chuỗi này không chứa chữ "quẹt" nào, nên nếu chỉ
 * dò chữ thì toàn bộ doanh thu ví bị dồn vào cột "Khác".
 */
function classifyRevenueRow(
  matchSource: ReturnType<typeof createMoneySourceMatcher>,
  paymentMethod: string | null | undefined,
  revenueSource: string | null | undefined,
  channel: string | null | undefined,
) {
  const saleChannel = (channel || "").toUpperCase();
  if (saleChannel.includes("GRAB")) return "grab" as const;
  const source = matchSource(paymentMethod, revenueSource);
  if (!source) return classifyPayment(paymentMethod, channel);
  // Grab là ví nhưng phải đứng riêng một cột, vì phần chênh gross/net của Grab là chi phí
  // bán hàng chứ không phải phí cà thẻ.
  if (normalizeMoneySourceLabel(`${source.code} ${source.name}`).includes("grab")) return "grab" as const;
  return classifyMoneySource(source.group);
}

function classifyMoneySource(group: string | null | undefined) {
  const normalized = normalizeMoneySourceGroup(group);
  if (normalized === "CASH") return "cash" as const;
  if (normalized === "BANK") return "transfer" as const;
  if (normalized === "WALLET") return "card" as const;
  return "other" as const;
}

function addStatus(statusCounts: Record<string, number>, status: string) {
  statusCounts[status] = (statusCounts[status] || 0) + 1;
}

function departmentLabel(code: string, departments: Map<string, string>) {
  if (!code || code === "UNASSIGNED") return "Chưa gán phòng ban";
  return departments.get(code) || code;
}

function addGroup(
  groups: Map<string, { departmentCode: string; departmentName: string; count: number; amount: number; statusCounts: Record<string, number>; overdue?: number }>,
  departmentCode: string,
  departments: Map<string, string>,
  amount: number,
  status: string,
  overdue = false,
) {
  const code = departmentCode || "UNASSIGNED";
  const current = groups.get(code) || {
    departmentCode: code,
    departmentName: departmentLabel(code, departments),
    count: 0,
    amount: 0,
    statusCounts: {},
    overdue: 0,
  };
  current.count += 1;
  current.amount += amount;
  if (overdue) current.overdue = (current.overdue || 0) + 1;
  addStatus(current.statusCounts, status);
  groups.set(code, current);
}

async function getOperationsReport(period: string, branchCode: string, dayRange?: { from?: string | null; to?: string | null }) {
  const { start, end } = reportRange(period, dayRange);
  const branchWhere = branchCode === "ALL" ? {} : { branchCode };
  const departments = await prisma.masterDataItem.findMany({ where: { type: "DEPARTMENT", status: "ACTIVE" } });
  const departmentMap = new Map(departments.map((item) => [item.code, item.name]));

  const [purchaseRequests, purchaseOrders, receipts, workItems, assets] = await Promise.all([
    prisma.purchaseRequest.findMany({
      where: { ...branchWhere, requestDate: { gte: start, lte: end } },
      include: { lines: true },
      orderBy: { requestDate: "desc" },
      take: 200,
    }),
    prisma.purchaseOrder.findMany({
      where: { ...branchWhere, orderDate: { gte: start, lte: end } },
      include: { lines: true, request: true },
      orderBy: { orderDate: "desc" },
      take: 200,
    }),
    prisma.inventoryTransaction.findMany({
      // Nhận hàng = phiếu Nhập mua. Mã cũ "RECEIPT" không tồn tại nên mục này luôn trống (03/10/2026).
      where: { ...branchWhere, transactionType: "NHAP_MUA", transactionDate: { gte: start, lte: end } },
      include: { lines: true },
      orderBy: { transactionDate: "desc" },
      take: 200,
    }),
    prisma.workItem.findMany({
      where: { ...branchWhere, dueDate: { gte: start, lte: end } },
      orderBy: { dueDate: "asc" },
      take: 200,
    }),
    prisma.assetRecord.findMany({
      where: { ...branchWhere, purchaseDate: { lte: end } },
      orderBy: { purchaseDate: "desc" },
      take: 200,
    }),
  ]);

  const orderDepartmentMap = new Map(purchaseOrders.map((order) => [order.id, order.departmentCode || order.request?.departmentCode || "UNASSIGNED"]));
  const prGroups = new Map<string, { departmentCode: string; departmentName: string; count: number; amount: number; statusCounts: Record<string, number>; overdue?: number }>();
  const poGroups = new Map<string, { departmentCode: string; departmentName: string; count: number; amount: number; statusCounts: Record<string, number>; overdue?: number }>();
  const receiptGroups = new Map<string, { departmentCode: string; departmentName: string; count: number; amount: number; statusCounts: Record<string, number>; overdue?: number }>();
  const workGroups = new Map<string, { departmentCode: string; departmentName: string; count: number; amount: number; statusCounts: Record<string, number>; overdue?: number }>();
  const assetGroups = new Map<string, { departmentCode: string; departmentName: string; count: number; amount: number; statusCounts: Record<string, number>; overdue?: number }>();

  const now = new Date();
  const prDetails = purchaseRequests.map((row) => {
    const amount = row.lines.reduce((sum, line) => sum + line.quantity * line.estimatedUnitCost, 0);
    addGroup(prGroups, row.departmentCode || "UNASSIGNED", departmentMap, amount, row.status, !!row.neededDate && row.neededDate < now && !["APPROVED", "ORDERED", "REJECTED"].includes(row.status));
    return { id: row.id, code: row.code, date: row.requestDate, branchCode: row.branchCode, departmentCode: row.departmentCode || "UNASSIGNED", departmentName: departmentLabel(row.departmentCode || "UNASSIGNED", departmentMap), status: row.status, amount, owner: row.requestedBy, note: row.reason };
  });

  const poDetails = purchaseOrders.map((row) => {
    const departmentCode = row.departmentCode || row.request?.departmentCode || "UNASSIGNED";
    addGroup(poGroups, departmentCode, departmentMap, row.totalAmount, row.status, !!row.expectedDate && row.expectedDate < now && !["COMPLETED", "CANCELLED"].includes(row.status));
    return { id: row.id, code: row.code, date: row.orderDate, branchCode: row.branchCode, departmentCode, departmentName: departmentLabel(departmentCode, departmentMap), status: row.status, amount: row.totalAmount, owner: row.supplierName, note: row.warehouseCode };
  });

  const receiptDetails = receipts.map((row) => {
    const amount = row.lines.reduce((sum, line) => sum + line.totalCost, 0);
    const departmentCode = row.referenceType === "PURCHASE_ORDER" && row.referenceId ? orderDepartmentMap.get(row.referenceId) || "UNASSIGNED" : "UNASSIGNED";
    addGroup(receiptGroups, departmentCode, departmentMap, amount, row.status);
    return { id: row.id, code: row.code, date: row.transactionDate, branchCode: row.branchCode, departmentCode, departmentName: departmentLabel(departmentCode, departmentMap), status: row.status, amount, owner: row.warehouseCode, note: row.referenceCode || row.note || "" };
  });

  const workDetails = workItems.map((row) => {
    const overdue = !["COMPLETED", "CANCELLED"].includes(row.status) && row.dueDate < now;
    addGroup(workGroups, row.departmentCode || "UNASSIGNED", departmentMap, 0, row.status, overdue);
    return { id: row.id, code: row.code, date: row.dueDate, branchCode: row.branchCode, departmentCode: row.departmentCode || "UNASSIGNED", departmentName: departmentLabel(row.departmentCode || "UNASSIGNED", departmentMap), status: row.status, amount: 0, owner: row.assigneeName, note: row.title, overdue };
  });

  const assetDetails = assets.map((row) => {
    addGroup(assetGroups, row.departmentCode || "UNASSIGNED", departmentMap, row.currentValue, row.status);
    return { id: row.id, code: row.code, date: row.purchaseDate, branchCode: row.branchCode, departmentCode: row.departmentCode || "UNASSIGNED", departmentName: departmentLabel(row.departmentCode || "UNASSIGNED", departmentMap), status: row.status, amount: row.currentValue, owner: row.supplierName || "", note: row.name };
  });

  const toRows = (groups: typeof prGroups) => Array.from(groups.values()).sort((a, b) => b.count - a.count || b.amount - a.amount);
  const amountOf = (items: Array<{ amount: number }>) => items.reduce((sum, item) => sum + item.amount, 0);

  return {
    period,
    branchCode,
    summary: {
      purchaseRequests: { count: prDetails.length, amount: amountOf(prDetails) },
      purchaseOrders: { count: poDetails.length, amount: amountOf(poDetails) },
      receipts: { count: receiptDetails.length, amount: amountOf(receiptDetails) },
      workItems: { count: workDetails.length, overdue: workDetails.filter((item) => item.overdue).length },
      assets: { count: assetDetails.length, amount: amountOf(assetDetails) },
    },
    groups: {
      purchaseRequests: toRows(prGroups),
      purchaseOrders: toRows(poGroups),
      receipts: toRows(receiptGroups),
      workItems: toRows(workGroups),
      assets: toRows(assetGroups),
    },
    details: {
      purchaseRequests: prDetails,
      purchaseOrders: poDetails,
      receipts: receiptDetails,
      workItems: workDetails,
      assets: assetDetails,
    },
  };
}

/**
 * Tab Ngân sách bám theo cây hạng mục P&L khai ở Cài đặt > Danh mục (feedback 03/09/2026):
 * dòng KQKD -> nhóm PNL_GROUP -> hạng mục PNL_ITEM. Hai kiểu set:
 *  - TOTAL: chỉ set một con số tổng cho cả dòng (Doanh thu, Giá vốn, Nhân sự, Khấu hao).
 *  - DETAIL: set từng hạng mục (marketing, điện nước, mặt bằng...) rồi cộng ngược lên
 *    nhóm và lên dòng; dòng OPEX không set trực tiếp nữa.
 * Lợi nhuận gộp và EBITDA suy từ các target đã set, không nhập tay để khỏi lệch nhau.
 */
type BudgetKind = "REVENUE" | "EXPENSE" | "PROFIT" | "CASH";
type BudgetScope = "TOTAL" | "DETAIL" | "DERIVED" | "ROLLUP" | "INFO";
type BudgetLineConfig = { key: string; label: string; kind: BudgetKind; scope: "TOTAL" | "DETAIL" | "DERIVED"; hint: string | null };
type BudgetRow = {
  key: string;
  parentKey: string | null;
  level: number;
  label: string;
  code: string | null;
  kind: BudgetKind;
  scope: BudgetScope;
  /** Khoá ReportTarget.metric nếu dòng này set được ngân sách trực tiếp. */
  metric: string | null;
  drilldown: { metric: string; line: string } | null;
  actual: number | null;
  target: number;
  targetMode: string | null;
  targetPercent: number | null;
  standard: number | null;
  variance: number | null;
  usageRate: number | null;
  isGood: boolean;
  hasTarget: boolean;
  hint: string | null;
  warning: string | null;
};

const budgetLines: BudgetLineConfig[] = [
  { key: "revenue", label: "Doanh thu", kind: "REVENUE", scope: "TOTAL", hint: "Set một target tổng. Doanh thu theo nguồn thu chỉ để theo dõi." },
  { key: "cogs", label: "Giá vốn hàng bán", kind: "EXPENSE", scope: "TOTAL", hint: "Set tổng cho cả dòng; hạng mục giá vốn bên dưới chỉ theo dõi." },
  { key: "grossProfit", label: "Lợi nhuận gộp", kind: "PROFIT", scope: "DERIVED", hint: "= Target doanh thu − ngân sách giá vốn." },
  { key: "payroll", label: "Chi phí nhân sự", kind: "EXPENSE", scope: "TOTAL", hint: "Set tổng ở đây; tỷ trọng lương từng bộ phận set ở tab Ngân sách nhân sự." },
  // Khấu hao là hạng mục "CP Khấu Hao" trong Chi phí cố định (set ngân sách như hạng mục OPEX khác),
  // không còn dòng Khấu hao riêng — theo nét vẽ chị Bình 06/09/2026.
  { key: "otherOpex", label: "Chi phí hoạt động (OPEX)", kind: "EXPENSE", scope: "DETAIL", hint: "Set ngân sách theo NHÓM (Chi phí cố định, Marketing, Biến đổi...) hoặc từng hạng mục P&L (kể cả CP Khấu Hao). Nhóm đã set thì lấy số của nhóm, chưa set thì cộng từ hạng mục; dòng tổng tự cộng các nhóm." },
  // Khách chốt 28/09/2026: ngân sách chỉ tiêu cuối là LỢI NHUẬN VẬN HÀNH (dòng 11 KQKD, trường
  // netProfit), bỏ dòng EBITDA. Cùng công thức với số thực tế (finalizePnl).
  { key: "netProfit", label: "Lợi nhuận vận hành", kind: "PROFIT", scope: "DERIVED", hint: "= Lợi nhuận gộp − ngân sách nhân sự − ngân sách CAPEX − ngân sách OPEX + ngân sách thu nhập khác − ngân sách chi phí khác." },
  { key: "cashRemaining", label: "Nguồn tiền còn lại", kind: "CASH", scope: "TOTAL", hint: "Target tiền còn lại cuối kỳ, đối chiếu ở tab Nguồn tiền." },
];
const PNL_ITEM_METRIC_PREFIX = "pnlItem:";
/** Ngân sách set thẳng ở cấp NHÓM hạng mục P&L (Chi phí cố định, Marketing...) — khách yêu cầu 28/09/2026. */
const PNL_GROUP_METRIC_PREFIX = "pnlGroup:";
const BUDGET_TOTAL_METRICS = budgetLines.filter((line) => line.scope === "TOTAL").map((line) => line.key);
const BUDGET_EXPENSE_LINES = budgetLines.filter((line) => line.kind === "EXPENSE").map((line) => line.key);

async function getBudgetReport(period: string, branchCode: string) {
  const pnl = await getPnl(period, branchCode);
  const targets = await prisma.reportTarget.findMany({ where: { period, branchCode, deletedAt: null } });
  const targetByMetric = new Map(targets.map((target) => [target.metric, target]));
  // Ngân sách % doanh thu quy ra tiền theo DOANH THU THỰC TẾ của kỳ (khách chốt 28/09/2026;
  // trước đây theo target doanh thu nên chưa set target thì "Chưa quy đổi được"): doanh thu chạy
  // tới đâu thì ngân sách chi phí co giãn tới đó — đúng khái niệm "Lương theo tiêu chuẩn" (chị
  // Bình 26/08/2026). Kỳ chưa có doanh thu thực tế thì mới dùng target doanh thu.
  const revenueTargetValue = targetByMetric.get("revenue")?.targetValue || 0;
  const percentBase = Math.abs(pnl.total.revenue) > 0.5 ? pnl.total.revenue : revenueTargetValue;
  type Resolved = { target: number; targetMode: string | null; targetPercent: number | null; standard: number | null; hasTarget: boolean };
  const noTarget: Resolved = { target: 0, targetMode: null, targetPercent: null, standard: null, hasTarget: false };
  const resolveTarget = (metric: string): Resolved => {
    const target = targetByMetric.get(metric);
    if (!target) return noTarget;
    if (target.targetMode === "PERCENT_REVENUE" && target.targetPercent) {
      return { target: percentBase * target.targetPercent, targetMode: "PERCENT_REVENUE", targetPercent: target.targetPercent, standard: null, hasTarget: true };
    }
    return { target: target.targetValue, targetMode: "AMOUNT", targetPercent: null, standard: null, hasTarget: target.targetValue > 0 };
  };
  const measure = (kind: BudgetKind, actual: number | null, target: number, hasTarget: boolean) => {
    if (actual === null || !hasTarget) return { variance: null, usageRate: null, isGood: true };
    const variance = actual - target;
    return { variance, usageRate: target ? actual / target : null, isGood: kind === "EXPENSE" ? variance <= 0 : variance >= 0 };
  };
  const makeRow = (
    base: Pick<BudgetRow, "key" | "parentKey" | "level" | "label" | "code" | "kind" | "scope" | "metric" | "drilldown" | "hint" | "warning">,
    actual: number | null,
    resolved: Resolved,
  ): BudgetRow => ({ ...base, actual, ...resolved, ...measure(base.kind, actual, resolved.target, resolved.hasTarget) });

  const statementByKey = new Map(pnl.statement.map((line) => [line.key, line]));
  /**
   * Ngân sách CAPEX = tổng target các hạng mục thuộc dòng CAPEX. Dòng này không có trên bảng
   * Ngân sách (set ở tab Dự báo P&L theo hạng mục nhóm Chi phí đầu tư), nhưng EBITDA thực tế có
   * trừ CAPEX nên target EBITDA cũng phải trừ.
   */
  const isRealGroup = (code: string) => code !== PNL_UNGROUPED_CODE && code !== "UNCLASSIFIED";
  /** Ngân sách một nhóm: set thẳng ở nhóm thì lấy số đó, chưa set thì cộng các hạng mục bên dưới. */
  const groupTargetOf = (group: { code: string; items: Array<{ code: string }> }) => {
    const own = isRealGroup(group.code) ? resolveTarget(`${PNL_GROUP_METRIC_PREFIX}${group.code}`) : noTarget;
    if (own.hasTarget) return own.target;
    return group.items
      .filter((item) => item.code !== "UNCLASSIFIED")
      .reduce((sum, item) => sum + resolveTarget(`${PNL_ITEM_METRIC_PREFIX}${item.code}`).target, 0);
  };
  /** Tổng ngân sách theo nhóm/hạng mục của một dòng KQKD không hiện trên bảng (CAPEX, thu nhập / chi phí khác). */
  const lineDetailTarget = (key: string) => (statementByKey.get(key)?.groups || []).reduce((sum, group) => sum + groupTargetOf(group), 0);
  const capexTarget = () => lineDetailTarget("capex");
  const totals = pnl.total as unknown as Record<string, number>;
  const rows: BudgetRow[] = [];
  const lineTarget: Record<string, number> = {};
  const lineHasTarget: Record<string, boolean> = {};

  for (const line of budgetLines) {
    const actual = line.key === "cashRemaining" ? null : totals[line.key] ?? 0;
    if (line.scope === "DERIVED") {
      // Dòng suy ra chỉ có target khi đã set target doanh thu — gốc của mọi phép trừ.
      const hasTarget = !!lineHasTarget.revenue;
      const target = line.key === "grossProfit"
        ? (lineTarget.revenue || 0) - (lineTarget.cogs || 0)
        // Lợi nhuận vận hành — cùng công thức với số thực tế (finalizePnl.netProfit): trừ cả CAPEX
        // (từ 24/09/2026), cộng thu nhập khác, trừ chi phí khác (ngân sách set theo hạng mục ở
        // tab Hoạch định P&L). Khấu hao nằm sẵn trong OPEX nên không cộng lại như EBITDA.
        : (lineTarget.grossProfit || 0) - (lineTarget.payroll || 0) - capexTarget() - (lineTarget.otherOpex || 0)
          + lineDetailTarget("otherIncome") - lineDetailTarget("otherExpense");
      lineTarget[line.key] = target;
      lineHasTarget[line.key] = hasTarget;
      rows.push(makeRow(
        { key: line.key, parentKey: null, level: 0, label: line.label, code: null, kind: line.kind, scope: "DERIVED", metric: null, drilldown: null, hint: line.hint, warning: null },
        actual,
        { target, targetMode: null, targetPercent: null, standard: null, hasTarget },
      ));
      continue;
    }

    const statement = statementByKey.get(line.key);
    const children: BudgetRow[] = [];
    let detailTarget = 0;
    let detailStandard = 0;
    let detailHasTarget = false;
    let detailHasStandard = false;
    for (const group of statement?.groups || []) {
      const groupKey = `${line.key}:${group.code}`;
      const itemRows: BudgetRow[] = [];
      let groupTarget = 0;
      let groupHasTarget = false;
      for (const item of group.items) {
        const configured = item.code !== "UNCLASSIFIED";
        const editable = line.scope === "DETAIL" && configured;
        const metric = editable ? `${PNL_ITEM_METRIC_PREFIX}${item.code}` : null;
        const resolved = metric ? resolveTarget(metric) : noTarget;
        groupTarget += resolved.target;
        groupHasTarget = groupHasTarget || resolved.hasTarget;
        if (resolved.standard !== null) {
          detailStandard += resolved.standard;
          detailHasStandard = true;
        } else {
          detailStandard += resolved.target;
        }
        itemRows.push(makeRow(
          {
            key: `${groupKey}:${item.code}`,
            parentKey: groupKey,
            level: 2,
            label: item.name,
            code: configured ? item.code : null,
            kind: line.kind,
            scope: editable ? "DETAIL" : "INFO",
            metric,
            drilldown: { metric: `${PNL_ITEM_METRIC_PREFIX}${item.code}`, line: line.key },
            hint: null,
            warning: configured ? null : "Chứng từ chưa gán hạng mục P&L — không set ngân sách được, cần phân loại lại.",
          },
          item.amount,
          resolved,
        ));
      }
      // Set ngân sách thẳng ở nhóm (khách yêu cầu 28/09/2026): nhóm đã set thì lấy số của nhóm,
      // hạng mục bên dưới vẫn set được để theo dõi chi tiết nhưng không cộng chồng lên nhóm.
      const groupMetric = line.scope === "DETAIL" && isRealGroup(group.code) ? `${PNL_GROUP_METRIC_PREFIX}${group.code}` : null;
      const groupOwn = groupMetric ? resolveTarget(groupMetric) : noTarget;
      if (groupOwn.hasTarget) {
        groupTarget = groupOwn.target;
        groupHasTarget = true;
      }
      detailTarget += groupTarget;
      detailHasTarget = detailHasTarget || groupHasTarget;
      children.push(makeRow(
        {
          key: groupKey,
          parentKey: line.key,
          level: 1,
          label: group.name,
          code: group.code === PNL_UNGROUPED_CODE || group.code === "UNCLASSIFIED" ? null : group.code,
          kind: line.kind,
          scope: line.scope === "DETAIL" ? "ROLLUP" : "INFO",
          metric: groupMetric,
          drilldown: null,
          hint: null,
          warning: group.code === PNL_UNGROUPED_CODE ? "Hạng mục chưa gắn nhóm P&L — khai nhóm ở Cài đặt > Danh mục." : null,
        },
        group.amount,
        line.scope === "DETAIL"
          ? (groupOwn.hasTarget ? groupOwn : { target: groupTarget, targetMode: null, targetPercent: null, standard: null, hasTarget: groupHasTarget })
          : noTarget,
      ), ...itemRows);
    }

    let resolved: Resolved;
    let warning: string | null = null;
    if (line.scope === "DETAIL") {
      if (detailHasTarget) {
        resolved = { target: detailTarget, targetMode: null, targetPercent: null, standard: detailHasStandard ? detailStandard : null, hasTarget: true };
      } else {
        // Dữ liệu cũ set tổng thẳng vào dòng OPEX: vẫn dùng để so sánh, nhưng nhắc chuyển
        // sang set theo hạng mục để khớp cách cấu hình danh mục.
        resolved = resolveTarget(line.key);
        if (resolved.hasTarget) warning = "Ngân sách đang set tổng theo cách cũ. Set từng hạng mục bên dưới thì dòng này sẽ tự cộng lại.";
      }
    } else {
      resolved = resolveTarget(line.key);
    }
    lineTarget[line.key] = resolved.target;
    lineHasTarget[line.key] = resolved.hasTarget;
    rows.push(
      makeRow(
        {
          key: line.key,
          parentKey: null,
          level: 0,
          label: line.label,
          code: null,
          kind: line.kind,
          scope: line.scope,
          metric: line.scope === "TOTAL" ? line.key : null,
          drilldown: actual === null ? null : { metric: line.key, line: line.key },
          hint: line.hint,
          warning,
        },
        actual,
        resolved,
      ),
      ...children,
    );
  }

  return {
    period,
    branchCode,
    // Kỳ đã khoá sổ: ngân sách chỉ xem, không sửa được (khoá sổ là cửa duy nhất — lib/phase3.ts).
    locked: Boolean(await findClosedPeriod({ period, branchCode })),
    rows,
    summary: {
      expenseActual: pnl.total.cogs + pnl.total.payroll + pnl.total.capex + pnl.total.otherOpex,
      expenseTarget: BUDGET_EXPENSE_LINES.reduce((sum, key) => sum + (lineTarget[key] || 0), 0),
      revenueActual: pnl.total.revenue,
      revenueTarget: revenueTargetValue,
      /** Gốc quy đổi các ngân sách % doanh thu: DT thực tế, kỳ chưa có doanh thu thì target DT. */
      percentBase,
      percentBaseIsActual: Math.abs(pnl.total.revenue) > 0.5,
    },
  };
}

// Xem "Cả ngày" phải gộp cả bản ghi ca sáng lẫn ca tối; xem một ca thì chỉ lấy đúng ca đó.
function manualShiftFilter(shift: string) {
  return shift === "FULL" ? {} : { shift };
}

async function getDailyCashReport(period: string, branchCode: string, reportDate: string, shift: string) {
  const { date, start, end } = dayRange(reportDate || `${period}-01`, shift);
  const branchWhere = branchCode === "ALL" ? {} : { branchCode };
  const dayStart = new Date(`${date}T00:00:00`);
  const dayEnd = new Date(`${date}T24:00:00`);

  const [revenues, depositHistories, allPaymentVouchers, allReceiptVouchers, moneySources, manualEntries] = await Promise.all([
    // Lấy theo CẢ NGÀY: doanh thu POS không có ca nên khi xem ca tối vẫn phải nhìn thấy nó ở
    // dòng "chưa tách ca", thay vì biến mất chỉ vì ngày được lưu lúc 00:00 (rơi vào khung sáng).
    // Phần cộng vào `revenue` phía dưới vẫn giới hạn trong khung giờ của ca như trước.
    prisma.revenueImportRow.findMany({
      where: { ...branchWhere, saleDate: { gte: dayStart, lt: dayEnd } },
      orderBy: [{ saleDate: "asc" }, { externalRef: "asc" }],
      take: 1000,
    }),
    prisma.depositHistory.findMany({
      // Dùng đúng ngày phát sinh của từng thao tác. Không đọc Deposit.amount vì số này tăng dần
      // sau mỗi lần bổ sung và sẽ làm toàn bộ tiền bổ sung bị dồn ngược về ngày nhận cọc đầu tiên.
      where: {
        action: { in: ["CREATE", "COLLECT", "SUPPLEMENT", "OFFSET", "REFUND", "TRANSFER_REVENUE", "UPDATE"] },
        OR: [
          { actionDate: { gte: start, lt: end } },
          { actionDate: null, createdAt: { gte: start, lt: end } },
        ],
        // Phiếu cọc đầu kỳ có lịch sử OPENING nên tự bị loại bởi danh sách action ở trên;
        // các lần bổ sung/hoàn phát sinh thật sau đó vẫn phải được đưa vào báo cáo.
        deposit: { is: { ...branchWhere, deletedAt: null } },
      },
      select: {
        id: true,
        action: true,
        amount: true,
        actionDate: true,
        createdAt: true,
        treatmentNote: true,
        voucherId: true,
        deposit: {
          select: {
            code: true,
            partnerName: true,
            moneySourceCode: true,
          },
        },
      },
      orderBy: [{ actionDate: "asc" }, { createdAt: "asc" }],
      take: 1000,
    }),
    prisma.financialVoucher.findMany({
      where: {
        ...branchWhere,
        voucherType: "PAYMENT",
        documentChannel: "CASH",
        voucherDate: { gte: dayStart, lt: dayEnd },
        status: { in: ["APPROVED", "POSTED"] },
        deletedAt: null,
      },
      orderBy: [{ voucherDate: "asc" }, { code: "asc" }],
      take: 500,
    }),
    prisma.financialVoucher.findMany({
      where: {
        ...branchWhere,
        voucherType: "RECEIPT",
        documentChannel: "CASH",
        voucherDate: { gte: dayStart, lt: dayEnd },
        status: { in: ["APPROVED", "POSTED"] },
        deletedAt: null,
      },
      orderBy: [{ voucherDate: "asc" }, { code: "asc" }],
      take: 500,
    }),
    // Báo cáo lịch sử vẫn cần tên/phân loại của nguồn đã ngừng hoạt động.
    prisma.masterDataItem.findMany({ where: { type: "MONEY_SOURCE" } }),
    prisma.manualRevenueEntry.findMany({
      where: { ...branchWhere, reportDate: { gte: dayStart, lt: dayEnd }, ...manualShiftFilter(shift) },
      orderBy: [{ reportDate: "asc" }, { shift: "asc" }],
    }),
  ]);

  const sourceByCode = new Map(moneySources.map((source) => [source.code, source]));

  /**
   * Thu chi ngày là báo cáo CỦA THU NGÂN theo ngày/ca: phần tiền mặt chỉ được tính những quỹ
   * thu ngân đang giữ. Các quỹ tiền mặt khác của cửa hàng (két quản lý, quỹ văn phòng) không
   * thuộc trách nhiệm nộp của ca đó nên bị loại khỏi mọi con số — nhưng vẫn được liệt kê ở
   * `excludedCashSources` để số tiền bị ẩn không biến mất lặng lẽ.
   *
   * Nguồn không nối được về danh mục thì giữ nguyên: không biết nó là quỹ nào để loại, và số
   * đó đã hiện sẵn ở dòng "chưa xác định nguồn tiền mặt".
   */
  const isCashierCash = createCashierCashMatcher(moneySources);
  const excludedCashByCode = new Map<string, { code: string; name: string; inflow: number; outflow: number }>();
  const isOtherCashFund = (moneySourceCode: string | null | undefined) => {
    const source = sourceByCode.get((moneySourceCode || "").trim());
    if (!source || normalizeMoneySourceGroup(source.group) !== "CASH") return false;
    return !isCashierCash(source);
  };
  const noteExcludedCash = (moneySourceCode: string | null | undefined, direction: "in" | "out", amount: number) => {
    const code = (moneySourceCode || "").trim();
    const source = sourceByCode.get(code);
    const current = excludedCashByCode.get(code)
      || { code, name: source ? moneySourceDisplayName(source) : code, inflow: 0, outflow: 0 };
    if (direction === "in") current.inflow += Math.abs(amount);
    else current.outflow += Math.abs(amount);
    excludedCashByCode.set(code, current);
  };
  const keepCashierRow = (moneySourceCode: string | null | undefined, direction: "in" | "out", amount: number) => {
    if (!isOtherCashFund(moneySourceCode)) return true;
    noteExcludedCash(moneySourceCode, direction, amount);
    return false;
  };

  // Phiếu khai ca nào thì thuộc ca đó; phiếu cũ chưa khai vẫn xét theo giờ lập như trước.
  const vouchers = allPaymentVouchers
    .filter((row) => voucherMatchesShift(row.shift, row.voucherDate, shift))
    .filter((row) => keepCashierRow(row.moneySourceCode, "out", row.amount));
  const receiptVouchers = allReceiptVouchers
    .filter((row) => voucherMatchesShift(row.shift, row.voucherDate, shift))
    .filter((row) => keepCashierRow(row.moneySourceCode, "in", row.amount));

  // Cọc nhận vào / hoàn ra bằng quỹ tiền mặt khác cũng không phải việc của thu ngân trong ca.
  const cashierDepositHistories = depositHistories.filter((row) => keepCashierRow(
    row.deposit.moneySourceCode,
    row.action === "REFUND" || (row.amount || 0) < 0 ? "out" : "in",
    row.amount || 0,
  ));

  const dailyDepositMovement = summarizeDailyDepositHistories(cashierDepositHistories.map((row) => {
    const source = sourceByCode.get(row.deposit.moneySourceCode || "");
    return {
      action: row.action,
      amount: row.amount,
      voucherId: row.voucherId,
      moneySourceGroup: source?.group,
      moneySourceCode: source?.code || row.deposit.moneySourceCode,
      moneySourceName: source?.name,
    };
  }));
  // Ba nguồn doanh thu đổ chung vào một dòng "Doanh thu bán hàng"; vẫn giữ tổng riêng
  // từng nguồn để cảnh báo trùng và để các bảng chi tiết đối chiếu.
  /**
   * Doanh thu POS chỉ có NGÀY, không có ca: RevenueImportRow không có cột shift và file POS
   * chỉ khai "Ngày bán". Báo cáo lại cắt ca theo giờ (dayRange), nên ngày lưu lúc 00:00 làm
   * TOÀN BỘ doanh thu của ngày rơi vào ca sáng còn ca tối luôn bằng 0 — bảng tổng hợp vênh
   * hẳn với danh sách phiếu thu vốn có ca thật. Khi xem một ca cụ thể, doanh thu POS vì vậy
   * không thuộc ca nào: tách riêng dòng "chưa tách ca", không cộng vào số nộp của ca.
   */
  const posOutsideShift = shift !== "FULL";
  const revenue = { total: 0, cash: 0, transfer: 0, card: 0, grab: 0, other: 0 };
  const posRevenue = { total: 0, cash: 0, transfer: 0, card: 0, grab: 0, other: 0 };
  const manual = { total: 0, cash: 0, transfer: 0, card: 0, grab: 0, other: 0 };
  const deposit = { total: 0, cash: 0, transfer: 0, card: 0, grab: 0, other: 0 };

  // Nối nguồn tiền theo cửa hàng CỦA CHÍNH DÒNG đó, không theo bộ lọc của báo cáo. Xem "Tất cả
  // cửa hàng" thì mã rút gọn "MOMO_EDC" có 3 ứng viên (FDS, ASA, KCF) nên không phân định được,
  // và toàn bộ doanh thu ví rơi vào cột "Khác" — đúng lỗi vừa thấy trên màn tổng.
  const matcherByBranch = new Map<string, ReturnType<typeof createMoneySourceMatcher>>();
  const matcherFor = (rowBranch: string) => {
    const key = rowBranch || branchCode;
    const current = matcherByBranch.get(key);
    if (current) return current;
    const created = createMoneySourceMatcher(moneySources, key);
    matcherByBranch.set(key, created);
    return created;
  };
  const posCashByBranch = new Map<string, number>();
  /**
   * Tiền mặt cần nộp tách theo từng nguồn tiền mặt.
   *
   * Một cửa hàng có thể bán qua nhiều quỹ tiền mặt trong cùng một ngày (thu ngân giữ, quản lý
   * giữ). Mỗi quỹ là một số dư độc lập nên phải nộp một phiếu riêng — gộp chung một cục rồi
   * trừ hết vào một quỹ sẽ làm quỹ đó âm còn quỹ kia không bao giờ được clear.
   * Khóa rỗng là phần chưa xác định được nguồn (doanh thu nhập tay, phương thức thanh toán
   * không nối được về danh mục).
   */
  const cashToDepositBySource = new Map<string, number>();
  const addCashToDeposit = (moneySourceCode: string | null | undefined, amount: number) => {
    const key = (moneySourceCode || "").trim();
    cashToDepositBySource.set(key, (cashToDepositBySource.get(key) || 0) + amount);
  };
  const unshiftedRevenue = emptyDailyCashBucket();
  for (const row of revenues) {
    const matchSource = matcherFor(row.branchCode);
    const bucketKey = classifyRevenueRow(matchSource, row.paymentMethod, row.revenueSource, row.channel);
    const matchedSourceCode = matchSource(row.paymentMethod, row.revenueSource)?.code;
    // Doanh thu tiền mặt nhận vào quỹ khác quỹ thu ngân không thuộc báo cáo này.
    if (bucketKey === "cash" && !keepCashierRow(matchedSourceCode, "in", row.netAmount)) continue;
    if (posOutsideShift) addAmount(unshiftedRevenue, bucketKey, row.netAmount);
    // `revenue` và `posRevenue` nuôi bảng đối chiếu tiền vào nên giữ nguyên phạm vi cũ: chỉ
    // các dòng nằm trong khung giờ của ca đang xem.
    if (row.saleDate < start || row.saleDate >= end) continue;
    addAmount(posRevenue, bucketKey, row.netAmount);
    addAmount(revenue, bucketKey, row.netAmount);
    if (bucketKey === "cash") {
      posCashByBranch.set(row.branchCode, (posCashByBranch.get(row.branchCode) || 0) + row.netAmount);
      if (!posOutsideShift) addCashToDeposit(matchedSourceCode, row.netAmount);
    }
  }

  // POS là nguồn doanh thu chuẩn. Nhập tay chỉ là phương án dự phòng khi ca/ngày đó
  // chưa có dữ liệu POS; vẫn trả các dòng nhập tay về UI để người dùng thấy cảnh báo và xoá.
  //
  // Xét theo TỪNG cửa hàng. Trước đây chỉ cần một cửa hàng có POS là bỏ hết số nhập tay của mọi
  // cửa hàng: xem "Tất cả cửa hàng" thì NAM MÊ có POS đã nuốt luôn phần khai của ASA, làm cột
  // "Thu ngân khai" thiếu hẳn một cửa hàng trong khi "Đã về" vẫn đủ cả hai -> báo THỪA giả.
  //
  // Xem THEO CA thì khác (khách 30/11/2026): POS chỉ khai ngày nên đã đứng ngoài tổng của ca
  // (dòng "chưa tách ca"), số thu ngân nhập tay theo ca là doanh thu DUY NHẤT của ca — không
  // trùng với gì. Trước đây có POS trong ngày (vd import file ca sáng lúc 14h) là bỏ luôn số ca
  // tối nhập tay, báo cáo kết ca chỉ còn phiếu thu tiền mặt. Bảng đối chiếu tiền vào (`revenue`)
  // vẫn giữ luật cũ vì nó còn cộng các dòng POS nằm trong khung giờ ca.
  const branchesWithPos = new Set(revenues.map((row) => row.branchCode));
  const effectiveManualEntries = manualEntries.filter((row) => posOutsideShift || !branchesWithPos.has(row.branchCode));
  for (const row of effectiveManualEntries) {
    const overlapsPos = branchesWithPos.has(row.branchCode);
    for (const [key, value] of [
      ["cash", row.cashAmount],
      ["transfer", row.transferAmount],
      ["card", row.cardAmount],
      ["grab", row.grabAmount],
      ["other", row.otherAmount],
    ] as const) {
      addAmount(manual, key, value);
      if (!overlapsPos) addAmount(revenue, key, value);
    }
    // Doanh thu nhập tay chỉ khai theo hình thức thanh toán, không gắn nguồn tiền cụ thể.
    addCashToDeposit("", row.cashAmount);
  }

  // Phiếu thu là chứng từ thu tiền thật trên hệ thống -> xếp theo nhóm nguồn tiền của phiếu.
  const receipts = receiptVouchers.map((row) => {
    const source = sourceByCode.get(row.moneySourceCode || "");
    return {
      id: row.id,
      code: row.code,
      date: row.voucherDate,
      shift: row.shift,
      description: row.description,
      partnerName: row.partnerName,
      status: row.status,
      moneySourceCode: row.moneySourceCode,
      moneySourceName: source ? moneySourceDisplayName(source) : row.moneySourceCode,
      moneySourceGroup: source?.group || null,
      amount: row.amount,
      isCash: normalizeMoneySourceGroup(source?.group) === "CASH",
    };
  });

  // Phiếu thu là dòng tiền độc lập, không mặc định là doanh thu bán hàng. Tách phiếu thu loại
  // Thu bán hàng khỏi các khoản thu khác (hoàn tiền NCC chi trùng, thu hoàn tạm ứng...) và khử
  // trùng với doanh thu POS theo từng cửa hàng — toàn bộ quy tắc nằm ở helper để kiểm thử được.
  // Vẫn giữ nguyên `receipt` (đủ mọi loại thu) cho bảng đối chiếu tiền vào, vì bảng đó cố ý lấy
  // phiếu thu làm số đã xác nhận của tiền mặt.
  const branchesWithPosCash = posOutsideShift
    ? new Set<string>()
    : new Set([...posCashByBranch].filter(([, amount]) => amount > 0).map(([branch]) => branch));
  const receiptSummary = summarizeDailyCashReceiptVouchers(
    receiptVouchers.map((row) => {
      const source = sourceByCode.get(row.moneySourceCode);
      return {
        branchCode: row.branchCode,
        moneySourceCode: row.moneySourceCode,
        amount: row.amount,
        categoryCode: row.categoryCode,
        depositAction: row.depositAction,
        bucketKey: classifyMoneySource(source?.group),
        isCashSource: normalizeMoneySourceGroup(source?.group) === "CASH",
      };
    }),
    branchesWithPosCash,
  );
  const { receipt, receiptOther, receiptSalesRevenue, receiptRevenue } = receiptSummary;
  for (const entry of receiptSummary.cashToDepositBySource) addCashToDeposit(entry.moneySourceCode, entry.amount);

  for (const key of ["cash", "transfer", "card", "grab", "other"] as const) {
    addAmount(deposit, key, dailyDepositMovement.depositIn[key]);
  }
  for (const [code, amount] of Object.entries(dailyDepositMovement.depositInCashBySource)) {
    addCashToDeposit(code, amount);
  }

  const voucherExpenses = vouchers.map((row) => {
    const source = sourceByCode.get(row.moneySourceCode);
    return {
      id: row.id,
      code: row.code,
      date: row.voucherDate,
      shift: row.shift,
      description: row.description,
      partnerName: row.partnerName,
      moneySourceCode: row.moneySourceCode,
      moneySourceName: source ? moneySourceDisplayName(source) : row.moneySourceCode,
      moneySourceGroup: source?.group || null,
      amount: row.amount,
      isCash: normalizeMoneySourceGroup(source?.group) === "CASH",
    };
  });

  // Hoàn cọc thao tác trực tiếp không sinh FinancialVoucher, nhưng vẫn là tiền ra trong ngày.
  // Lịch sử đã gắn voucher bị loại ở helper vì phiếu chi tương ứng đã có trong voucherExpenses.
  const directDepositRefunds = cashierDepositHistories
    .filter((row) => !row.voucherId && (row.action === "REFUND" || (row.action === "UPDATE" && (row.amount || 0) < 0)))
    .map((row) => {
      const source = sourceByCode.get(row.deposit.moneySourceCode || "");
      return {
        id: row.id,
        code: row.deposit.code,
        date: row.actionDate || row.createdAt,
        shift: null,
        description: row.treatmentNote || "Hoàn tiền cọc cho khách",
        partnerName: row.deposit.partnerName,
        moneySourceCode: row.deposit.moneySourceCode || "",
        moneySourceName: source ? moneySourceDisplayName(source) : row.deposit.moneySourceCode,
        moneySourceGroup: source?.group || null,
        amount: Math.abs(row.amount || 0),
        isCash: normalizeMoneySourceGroup(source?.group) === "CASH",
      };
    });
  const expenses = [...voucherExpenses, ...directDepositRefunds];

  const expenseTotal = expenses.reduce((sum, row) => sum + row.amount, 0);
  const cashExpenseTotal = expenses.filter((row) => row.isCash).reduce((sum, row) => sum + row.amount, 0);
  for (const row of expenses) {
    if (row.isCash) addCashToDeposit(row.moneySourceCode, -row.amount);
  }
  // Tổng thu hiển thị đủ dòng tiền nhưng giữ ba bản chất tách biệt: doanh thu,
  // thu khác và tiền cọc. Nhờ đó phiếu thu không làm tăng doanh thu bán hàng.
  // Xem theo ca: chỉ phần có ca thật (doanh thu nhập tay khai ca, phiếu thu, cọc) mới thuộc ca.
  // Doanh thu POS đứng riêng ở `unshiftedRevenue` để màn hình hiện thành một dòng ngoài tổng.
  const revenueInShift = posOutsideShift ? manual : revenue;
  const total = {
    total: revenueInShift.total + receiptRevenue.total + deposit.total,
    cash: revenueInShift.cash + receiptRevenue.cash + deposit.cash,
    transfer: revenueInShift.transfer + receiptRevenue.transfer + deposit.transfer,
    card: revenueInShift.card + receiptRevenue.card + deposit.card,
    grab: revenueInShift.grab + receiptRevenue.grab + deposit.grab,
    other: revenueInShift.other + receiptRevenue.other + deposit.other,
  };
  // "Thu ngân khai" ở dòng tiền mặt lấy đúng tổng phiếu thu tiền mặt chi tiết phía dưới
  // cộng phần cọc đã cấn trừ vào bill đúng ngày. Tiền cọc mới nhận thuộc dòng Đặt cọc,
  // còn chi tiền mặt chỉ tham gia công thức Nộp tiền = Thu - Chi; cả hai không được
  // cộng/trừ vào số doanh thu tiền mặt dùng để đối chiếu tiền vào.
  const reconciliationDeclared = {
    total: 0,
    cash: receipt.cash + dailyDepositMovement.offsetDeclared.cash,
    transfer: revenue.transfer - deposit.transfer + dailyDepositMovement.offsetDeclared.transfer,
    card: revenue.card - deposit.card + dailyDepositMovement.offsetDeclared.card,
    grab: revenue.grab - deposit.grab + dailyDepositMovement.offsetDeclared.grab,
    other: revenue.other - deposit.other + dailyDepositMovement.offsetDeclared.other,
  };
  reconciliationDeclared.total = reconciliationDeclared.cash
    + reconciliationDeclared.transfer
    + reconciliationDeclared.card
    + reconciliationDeclared.grab
    + reconciliationDeclared.other;
  const reconciledDepositOffset: DailyCashBucket = {
    total: Object.values(dailyDepositMovement.offsetDeclared).reduce((sum, amount) => sum + amount, 0),
    cash: dailyDepositMovement.offsetDeclared.cash,
    transfer: dailyDepositMovement.offsetDeclared.transfer,
    card: dailyDepositMovement.offsetDeclared.card,
    grab: dailyDepositMovement.offsetDeclared.grab,
    other: dailyDepositMovement.offsetDeclared.other,
  };

  const cashToDeposit = total.cash - cashExpenseTotal;
  // Phần tách theo nguồn phải cộng lại đúng bằng số tổng. Chênh lệch (làm tròn, hoặc luồng
  // tiền chưa gắn được nguồn) dồn vào dòng "chưa xác định" để nhìn thấy, thay vì mất lặng lẽ.
  const attributedCash = [...cashToDepositBySource.values()].reduce((sum, amount) => sum + amount, 0);
  if (Math.abs(cashToDeposit - attributedCash) >= 1) addCashToDeposit("", cashToDeposit - attributedCash);
  const cashToDepositSources = [...cashToDepositBySource]
    .map(([code, amount]) => {
      const source = code ? sourceByCode.get(code) : undefined;
      return {
        code,
        name: source ? moneySourceDisplayName(source) : (code || "Chưa xác định nguồn tiền mặt"),
        amount: Math.round(amount),
      };
    })
    .filter((row) => row.amount !== 0)
    .sort((left, right) => right.amount - left.amount);

  // Phiếu nộp tiền đã lập trong ngày, để màn hình biết quỹ nào đã nộp và quỹ nào còn treo.
  const cashDepositTransfers = await prisma.moneyTransfer.findMany({
    where: {
      ...branchWhere,
      transferPurpose: "CASH_DEPOSIT",
      sourceReportDate: { gte: dayStart, lt: dayEnd },
      status: { in: ["PENDING_REVIEW", "APPROVED"] },
    },
    orderBy: [{ createdAt: "asc" }],
  });

  return {
    period,
    branchCode,
    reportDate: date,
    shift,
    // `revenue` gửi cho màn hình là phần thuộc ca đang xem; `unshiftedRevenue` là doanh thu POS
    // của cả ngày khi POS chưa tách được ca. Đối chiếu tiền vào phía dưới vẫn dùng số cả ngày.
    summary: { revenue: revenueInShift, unshiftedRevenue, posRevenue, manual, receipt, receiptRevenue, receiptSalesRevenue, receiptOther, deposit, total, expenseTotal, cashExpenseTotal, cashToDeposit },
    cashToDepositSources,
    // Quỹ tiền mặt không phải của thu ngân đã bị loại khỏi mọi con số phía trên. Trả kèm danh
    // sách để màn hình nói rõ tiền đó nằm ở đâu, thay vì để người xem thấy số vơi đi không rõ lý do.
    excludedCashSources: [...excludedCashByCode.values()]
      .filter((row) => Math.round(row.inflow) !== 0 || Math.round(row.outflow) !== 0)
      .map((row) => ({ ...row, inflow: Math.round(row.inflow), outflow: Math.round(row.outflow) }))
      .sort((left, right) => (right.inflow + right.outflow) - (left.inflow + left.outflow)),
    cashDeposits: cashDepositTransfers
      // Phiếu nộp của quỹ khác không thuộc ca của thu ngân này.
      .filter((row) => !isOtherCashFund(row.fromMoneySourceCode))
      .map((row) => ({
        id: row.id,
        code: row.code,
        status: row.status,
        sourceShift: row.sourceShift,
        depositTargetType: row.depositTargetType,
        fromMoneySourceCode: row.fromMoneySourceCode,
        toMoneySourceCode: row.toMoneySourceCode,
        amount: row.amount,
        feeAmount: row.feeAmount,
      })),
    expenses,
    receipts,
    manualEntries: manualEntries.map((row) => ({
      id: row.id,
      shift: row.shift,
      branchCode: row.branchCode,
      cashAmount: row.cashAmount,
      transferAmount: row.transferAmount,
      cardAmount: row.cardAmount,
      grabAmount: row.grabAmount,
      otherAmount: row.otherAmount,
      totalAmount: row.totalAmount,
      note: row.note,
      updatedBy: row.updatedBy || row.createdBy,
      updatedAt: row.updatedAt,
    })),
    // Cùng một ngày/ca mà có cả doanh thu import lẫn doanh thu nhập tay thì rất dễ tính trùng.
    // Chỉ cảnh báo khi CÙNG một cửa hàng có cả hai nguồn, vì đó mới là chỗ tính trùng được.
    // Xem theo ca thì POS đứng ngoài tổng nên không còn trùng — chỉ cảnh báo khi xem Cả ngày.
    duplicateRevenueWarning: !posOutsideShift && manualEntries.some((row) => branchesWithPos.has(row.branchCode)),
    moneyInReconciliation: await buildMoneyInReconciliation(
      reconciliationDeclared,
      branchCode,
      dayStart,
      dayEnd,
      new Map(moneySources.map((source) => [source.code, source.group])),
      new Map(moneySources.map((source) => [source.code, `${source.code} ${source.name}`])),
      reconciledDepositOffset,
      receipt.cash + dailyDepositMovement.offsetDeclared.cash,
    ),
  };
}

/**
 * Đối chiếu "tiền vô đã đủ chưa" cho kế toán.
 *
 * Thu ngân khai doanh thu theo hình thức thanh toán; kế toán chỉ biết tiền thật khi
 * sao kê ngân hàng về. Bảng này đặt hai con số cạnh nhau cho từng hình thức:
 * - Chuyển khoản: khai bao nhiêu vs sao kê ngân hàng ghi có bấy nhiêu trong ngày.
 * - Quẹt thẻ/ví: khai bao nhiêu vs số đã quyết toán từ ví về ngân hàng (gồm cả phí),
 *   vì cổng thanh toán thường trả tiền sau vài ngày nên phần chưa về vẫn nằm ở ví.
 * - Tiền mặt: cả số thu ngân khai và số đã xác nhận đều lấy từ các phiếu thu tiền mặt
 *   đã duyệt trong ngày, cộng phần cọc đã cấn trừ vào bill. Đây là quy tắc dùng chung
 *   cho mọi cửa hàng; phiếu chi và cọc mới nhận không tham gia đối soát doanh thu.
 */
async function buildMoneyInReconciliation(
  declared: DailyCashBucket,
  branchCode: string,
  dayStart: Date,
  dayEnd: Date,
  moneySourceGroupByCode: Map<string, string | null>,
  moneySourceLabelByCode: Map<string, string>,
  reconciledDepositOffset: DailyCashBucket,
  confirmedCashReceipts: number,
) {
  const branchWhere = branchCode === "ALL" ? {} : { branchCode };
  const [legacyBankCandidates, bankAllocations, postedBankRows, needsFixRows] = await Promise.all([
    prisma.bankStatementTransaction.findMany({
      where: {
        ...branchWhere,
        creditAmount: { gt: 0 },
        revenueDate: { gte: dayStart, lt: dayEnd },
        categoryCode: { in: restaurantSalesCategoryCodes },
        deletedAt: null,
        // Dữ liệu import mới luôn có allocation, nên chỉ đọc transaction trực tiếp
        // cho dữ liệu lịch sử để không cộng trùng với các dòng phân bổ bên dưới.
        allocations: { none: {} },
      },
      select: {
        creditAmount: true,
        reconcileStatus: true,
        decreaseMoneySourceCode: true,
      },
    }),
    prisma.bankStatementAllocation.findMany({
      where: {
        creditAmount: { gt: 0 },
        revenueDate: { gte: dayStart, lt: dayEnd },
        categoryCode: { in: restaurantSalesCategoryCodes },
        bankTransaction: { is: { ...branchWhere, deletedAt: null } },
      },
      select: {
        creditAmount: true,
        grossAmount: true,
        autoProcessType: true,
        decreaseMoneySourceCode: true,
        bankTransaction: { select: { reconcileStatus: true } },
      },
    }),
    prisma.bankStatementTransaction.findMany({
      where: { ...branchWhere, transactionDate: { gte: dayStart, lt: dayEnd }, creditAmount: { gt: 0 }, deletedAt: null },
      select: { categoryCode: true },
    }),
    // Dòng đã ghi được tiền nhưng chưa lập được chứng từ. Phải hiện ra ở màn dùng hằng ngày, vì
    // một màn riêng thì phải nhớ mới mở — và đó chính là cách 22 phiếu cũ tồn suốt nhiều tuần.
    prisma.bankStatementTransaction.findMany({
      where: {
        ...branchWhere,
        autoProcessType: "MANUAL_REQUIRED",
        deletedAt: null,
        // Chỉ theo ngày giao dịch, không OR thêm ngày doanh thu: ví trả tiền của ngày hôm trước
        // nên một dòng sẽ hiện ở hai ngày, ai cộng qua các ngày là đếm đôi. Ngày doanh thu vẫn
        // được trả về để hiển thị, đủ để biết dòng đó thuộc doanh thu ngày nào.
        transactionDate: { gte: dayStart, lt: dayEnd },
      },
      select: {
        id: true, transactionCode: true, transactionDate: true, revenueDate: true, description: true,
        creditAmount: true, debitAmount: true, autoProcessNote: true,
      },
      orderBy: { transactionDate: "asc" },
      take: 50,
    }),
  ]);

  // SUMIFS trên file sao kê phải chạy theo từng dòng import/phân bổ, đúng Ngày doanh thu
  // và đúng Loại thu bán hàng. Không dùng Ngày giao dịch thay thế khi thiếu Ngày doanh thu.
  const bankCandidates = [
    ...legacyBankCandidates.map((row) => ({ ...row, grossAmount: null as number | null })),
    ...bankAllocations.map((row) => ({
      creditAmount: row.creditAmount,
      grossAmount: row.grossAmount,
      reconcileStatus: row.autoProcessType === "WALLET_SETTLEMENT_PARTIAL"
        ? "MATCHED"
        : row.bankTransaction.reconcileStatus,
      decreaseMoneySourceCode: row.decreaseMoneySourceCode,
    })),
  ];

  // The customer's SUMIFS classifies each imported row by its "Tru nguon tien" column.
  // Do not infer a source from the receiving bank account because wallet settlements also land there.
  const directBankRows = bankCandidates.filter((row) => {
    const decreaseGroup = normalizeMoneySourceGroup(moneySourceGroupByCode.get(row.decreaseMoneySourceCode || ""));
    return decreaseGroup === "BANK";
  });
  const walletRows = bankCandidates.filter((row) => {
    const decreaseGroup = normalizeMoneySourceGroup(moneySourceGroupByCode.get(row.decreaseMoneySourceCode || ""));
    return decreaseGroup === "WALLET";
  });
  // Tiền đã ghi có trên sao kê là tiền đã về, bất kể dòng đó đã được đối soát hay chưa.
  //
  // Trước đây báo cáo chỉ đếm dòng MATCHED, vì luồng cũ bắt kế toán vào màn Đối soát bấm duyệt
  // từng giao dịch. Luồng đó đã bỏ: import sao kê tự đặt MATCHED cho những dòng đủ căn cứ hạch
  // toán, phần còn lại không còn ai bấm duyệt nữa. Giữ bộ lọc MATCHED đồng nghĩa với việc số
  // tiền đó treo vĩnh viễn và biến mất khỏi màn hình dùng hằng ngày — hiện đang là 175,9 triệu
  // của NAM MÊ. Phần chưa đối soát vẫn được trả về riêng để kế toán biết chỗ nào còn dở.
  const bankReceived = directBankRows.reduce((sum, row) => sum + row.creditAmount, 0)
    + reconciledDepositOffset.transfer;

  // Card/wallet is compared at gross value (before fees); legacy rows without grossAmount
  // fall back to the credited amount because no better historical value exists.
  const walletSettled = walletRows
    .reduce((sum, row) => sum + (row.grossAmount ?? row.creditAmount), 0)
    + reconciledDepositOffset.card
    + reconciledDepositOffset.grab;
  // Tiền ví đã về nhưng chưa biết doanh thu gốc là bao nhiêu, nên chưa tách được phí. Đây mới
  // là số đáng hiện: nó nói thẳng phải đi xin file POS ngày nào.
  const walletMissingGross = walletRows
    .filter((row) => row.grossAmount == null)
    .reduce((sum, row) => sum + row.creditAmount, 0);
  const walletFee = walletRows
    .reduce((sum, row) => sum + Math.max(0, (row.grossAmount ?? row.creditAmount) - row.creditAmount), 0);
  // Grab vẫn thuộc nhóm Quẹt thẻ/Ví. Theo nghiệp vụ đã chốt, phần Grab trong chênh lệch
  // gross/net là Chi phí bán hàng Grab; phần phí còn lại là Phí cà thẻ.
  const walletGrabExpense = walletRows
    .filter((row) => normalizeMoneySourceLabel(moneySourceLabelByCode.get(row.decreaseMoneySourceCode || "")).includes("grab"))
    .reduce((sum, row) => sum + Math.max(0, (row.grossAmount ?? row.creditAmount) - row.creditAmount), 0);
  const walletCardFee = Math.max(0, walletFee - walletGrabExpense);
  const rows = [
    { key: "cash", label: "Tiền mặt", declared: declared.cash, received: confirmedCashReceipts, note: "Thu ngân khai và Đã về cùng lấy tổng phiếu thu tiền mặt đã duyệt ở bảng chi tiết phía dưới + cọc cấn trừ vào bill. Không trừ phiếu chi; cọc mới nhận không đi vào đối soát doanh thu." },
    { key: "transfer", label: "Chuyển khoản", declared: declared.transfer, received: bankReceived, note: "Đã về theo SUMIFS sao kê: đúng Ngày doanh thu, loại Thu bán hàng và Trừ nguồn tiền thuộc ngân hàng." },
    { key: "card", label: "Quẹt thẻ / Ví", declared: declared.card + declared.grab, received: walletSettled, note: "Đã về theo SUMIFS sao kê, lấy doanh thu gộp trước phí từ nguồn ví; phí được hiển thị riêng bên dưới." },
  ].map((row) => {
    const difference = row.received - row.declared;
    // Ví trả tiền sau vài ngày, nên thiếu nhiều là "chưa clear" chứ không phải mất tiền; thiếu ít
    // là phần phí thu hộ chưa suy được Gross. Mốc 10% tách hai trường hợp đó.
    const status = Math.abs(difference) < 1000
      ? "MATCHED"
      : difference > 0
        ? "OVER"
        : row.key === "card" && row.declared > 0 && Math.abs(difference) > row.declared * 0.1
          ? "PENDING_CLEAR"
          : "SHORT";
    // Lệch dưới 1.000 đ coi như khớp: chênh lẻ do làm tròn phí, không phải thiếu tiền.
    return { ...row, difference, status };
  });

  return {
    rows,
    walletFee,
    walletGrabExpense,
    walletCardFee,
    walletMissingGross,
    bankRowCount: postedBankRows.length,
    unclassifiedBankRows: postedBankRows.filter((row) => !row.categoryCode).length,
    // Tiền đã vào ngân hàng nhưng chưa có chứng từ. Đã nằm trong cột "Đã về" ở trên; liệt kê riêng để
    // nói rõ phải đi sửa cái gì, không để số tiền nằm im không ai biết.
    needsFix: needsFixRows.map((row) => ({
      id: row.id,
      transactionCode: row.transactionCode,
      date: row.transactionDate,
      revenueDate: row.revenueDate,
      description: row.description,
      amount: Math.round(row.creditAmount || row.debitAmount),
      reason: row.autoProcessNote || "Chưa rõ lý do",
    })),
    needsFixTotal: needsFixRows.reduce((sum, row) => sum + Math.round(row.creditAmount || row.debitAmount), 0),
  };
}

function normalizeMoneySourceLabel(value: string | null | undefined) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

async function getActivityReport(period: string, branchCode: string, dayRange?: { from?: string | null; to?: string | null }) {
  const { start, end } = reportRange(period, dayRange);
  const branchWhere = branchCode === "ALL" ? {} : { branchCode };

  const [accountingPeriod, periods, auditLogs, importBatches, journalEntries, workHistories] = await Promise.all([
    prisma.accountingPeriod.findUnique({ where: { period_branchCode: { period, branchCode } } }),
    prisma.accountingPeriod.findMany({
      where: { period, ...(branchCode === "ALL" ? {} : { branchCode }) },
      orderBy: [{ branchCode: "asc" }, { updatedAt: "desc" }],
    }),
    prisma.auditLog.findMany({
      where: {
        occurredAt: { gte: start, lte: end },
        ...(branchCode === "ALL" ? {} : { OR: [{ branchCode }, { branchCode: null }] }),
      },
      orderBy: { occurredAt: "desc" },
      take: 200,
    }),
    prisma.importBatch.findMany({
      where: { createdAt: { gte: start, lte: end } },
      orderBy: { createdAt: "desc" },
      take: 80,
    }),
    prisma.journalEntry.findMany({
      where: { ...branchWhere, createdAt: { gte: start, lte: end } },
      orderBy: { createdAt: "desc" },
      take: 80,
    }),
    prisma.workItemHistory.findMany({
      where: { createdAt: { gte: start, lte: end }, ...(branchCode === "ALL" ? {} : { workItem: { branchCode } }) },
      include: { workItem: true },
      orderBy: { createdAt: "desc" },
      take: 80,
    }),
  ]);

  const logs = [
    ...auditLogs.map((row) => ({
      id: row.id,
      time: row.occurredAt,
      module: row.module,
      action: row.action,
      actor: row.actorName || "-",
      branchCode: row.branchCode || "ALL",
      code: row.entityCode || row.entityId || row.entityType,
      note: row.message || row.entityType,
    })),
    ...importBatches.map((row) => ({
      id: row.id,
      time: row.createdAt,
      module: "IMPORT",
      action: row.status,
      actor: row.uploadedBy,
      branchCode: "ALL",
      code: row.fileName,
      note: `${row.importType} - ${row.totalRows} dòng`,
    })),
    ...journalEntries.map((row) => ({
      id: row.id,
      time: row.createdAt,
      module: "ACCOUNTING",
      action: row.status,
      actor: row.createdBy || "-",
      branchCode: row.branchCode,
      code: row.code,
      note: `${row.sourceType} - ${row.description}`,
    })),
    ...workHistories.map((row) => ({
      id: row.id,
      time: row.createdAt,
      module: "WORKFLOW",
      action: row.action,
      actor: row.actor || "-",
      branchCode: row.workItem.branchCode,
      code: row.workItem.code,
      note: `${row.fromStatus || "-"} -> ${row.toStatus || "-"} ${row.note || ""}`.trim(),
    })),
    ...periods.flatMap((row) => [
      row.closedAt ? {
        id: `${row.id}-closed`,
        time: row.closedAt,
        module: "PERIOD",
        action: "CLOSED",
        actor: row.closedBy || "-",
        branchCode: row.branchCode,
        code: row.period,
        note: "Khóa kỳ kế toán",
      } : null,
      row.reopenedAt ? {
        id: `${row.id}-reopened`,
        time: row.reopenedAt,
        module: "PERIOD",
        action: "REOPENED",
        actor: row.reopenedBy || "-",
        branchCode: row.branchCode,
        code: row.period,
        note: row.reason || "Mở lại kỳ kế toán",
      } : null,
    ]).filter((row): row is { id: string; time: Date; module: string; action: string; actor: string; branchCode: string; code: string; note: string } => row !== null),
  ].sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime()).slice(0, 160);

  return {
    period,
    branchCode,
    accountingPeriod: accountingPeriod || { period, branchCode, status: "OPEN", reason: null, closedBy: null, closedAt: null, reopenedBy: null, reopenedAt: null },
    periods,
    logs,
  };
}

export async function GET(request: Request) {
  try {
    const auth = requireMenuAccess(request, menuHref);
    if (!auth.ok) return auth.response;
    const params = new URL(request.url).searchParams;
    const type = cleanText(params.get("type")) || "dashboard";
    const period = normalizePeriod(params.get("period")) || new Date().toISOString().slice(0, 7);
    const branchCode = requestedBranch(auth.session, cleanText(params.get("branchCode")) || "ALL");

    // Ẩn tab ở giao diện là chưa đủ: gõ thẳng URL vẫn lấy được số liệu nếu API không chặn.
    const permittedTabs = allowedMenuTabs(auth.session, menuHref);
    // pnl-matrix và revenue-trend là góc nhìn phụ nằm trong tab P&L đa chiều / Biến động
    // YoY — quyền đi theo tab chứa nó, không phải tab riêng. daily-cash vừa là tab riêng
    // (Thu chi ngày) vừa là nguồn số của bảng "Đối chiếu tiền vào đã đủ chưa" nằm ở đầu tab
    // Tiền về đủ chưa (chuyển sang 05/09/2026), nên ai có MỘT TRONG HAI tab đều gọi được.
    // "revenue-ledger-detail" là phần xoè chi tiết của chính tab Sổ doanh thu, không phải tab riêng.
    const subViewTab: Record<string, string> = { "pnl-matrix": "pnl", "pnl-note": "pnl", "pnl-history": "pnl", "revenue-trend": "yoy", "daily-cash": "revenue-settlement", "revenue-ledger-detail": "revenue-ledger", "revenue-day-rows": "revenue-ledger", "revenue-explosion-check": "revenue-ledger", "revenue-import-export": "revenue-ledger", "revenue-source-export": "revenue-ledger" };
    const containerTab = subViewTab[type] || type;
    // Vai trò Kế toán công nợ / Viewer mặc định không xem báo cáo tài chính, NHƯNG tab nào được tick
    // riêng ở Phân quyền (vd Báo cáo doanh thu: Sổ doanh thu, DT theo ca & món — khách 30/11/2026)
    // thì xem được tab đó. Trước đây chặn cứng theo tên vai trò nên tick rồi vẫn trống.
    const tickedTab = Boolean(permittedTabs && (permittedTabs.includes(type) || permittedTabs.includes(containerTab)));
    if (!canViewFinancialDashboard(auth.session.role) && !tickedTab) {
      return NextResponse.json({ error: "Bạn không có quyền xem Dashboard/Báo cáo tài chính" }, { status: 403 });
    }
    // Biến động doanh thu cùng kỳ còn nằm trên Dashboard của Hoạch định P&L (khách 22/10/2026).
    const alsoAllowed = type === "revenue-trend" && permittedTabs?.includes("pnl");
    if (permittedTabs && !alsoAllowed && !permittedTabs.includes(type) && !permittedTabs.includes(containerTab)) {
      return NextResponse.json({ error: "Bạn không có quyền xem báo cáo này" }, { status: 403 });
    }
    // Dòng tiền năm dựng từ ngân sách nên có lương và doanh thu cả cửa hàng: phải xem được P&L hoặc Ngân sách.
    if (type === "cashflow" && (allowedDepartmentsOf(auth.session) || (permittedTabs && !permittedTabs.includes("pnl") && !permittedTabs.includes("budget")))) {
      return NextResponse.json({ error: "Dòng tiền năm có lương và doanh thu của cả cửa hàng nên cần quyền xem Hoạch định P&L hoặc Ngân sách" }, { status: 403 });
    }
    const dayRange = { from: params.get("from"), to: params.get("to") };
    if (type === "operations") return NextResponse.json(await getOperationsReport(period, branchCode, dayRange));
    if (type === "budget") return NextResponse.json(await getBudgetReport(period, branchCode));
    if (type === "daily-cash") return NextResponse.json(await getDailyCashReport(period, branchCode, cleanText(params.get("reportDate")) || `${period}-01`, cleanText(params.get("shift")) || "FULL"));
    if (type === "activity") return NextResponse.json(await getActivityReport(period, branchCode, dayRange));
    if (type === "pnl") return NextResponse.json({ period, branchCode, ...(await getPnl(period, branchCode)) });
    if (type === "yoy") {
      const previousPeriod = `${Number(period.slice(0, 4)) - 1}${period.slice(4)}`;
      const [current, previous] = await Promise.all([getPnl(period, branchCode), getPnl(previousPeriod, branchCode)]);
      const metrics = ["revenue", "cogs", "grossProfit", "opexBeforeDepreciation", "ebitda", "netProfit"] as const;
      return NextResponse.json({ period, previousPeriod, branchCode, rows: metrics.map((metric) => { const currentValue = current.total[metric]; const previousValue = previous.total[metric]; return { metric, currentValue, previousValue, variance: currentValue - previousValue, varianceRate: previousValue ? (currentValue - previousValue) / Math.abs(previousValue) : null }; }) });
    }
    if (type === "cash-source") {
      // Xem theo năm thì trải 12 tháng của năm đang chọn, xem theo tháng thì chỉ một kỳ.
      const view = cleanText(params.get("view")) === "year" ? "year" : "month";
      const year = period.slice(0, 4);
      const yearMonths = Array.from({ length: 12 }, (_, index) => `${year}-${String(index + 1).padStart(2, "0")}`);
      // Năm chứa kỳ lên hệ thống: bắt đầu từ kỳ khai số dư đầu kỳ (lib/reports.ts cashSourceAnchorPeriod).
      const anchor = view === "year" ? await cashSourceAnchorPeriod(branchCode) : null;
      const months = view === "year"
        ? (anchor && anchor.startsWith(`${year}-`) ? yearMonths.filter((month) => month >= anchor) : yearMonths)
        : [period];
      const report = await getCashSourceReport(months, branchCode);
      // Đối chiếu với Sổ quỹ theo từng nguồn (khách 13/11/2026) — chỉ khi xem một tháng, dùng lại
      // bảng nguồn tiền vừa tính để khỏi chạy báo cáo lần hai.
      const cashbookCheck = view === "month" ? await cashSourceCheck(period, branchCode, report.sources) : null;
      return NextResponse.json({ period, view, year, ...report, cashbookCheck });
    }
    if (type === "revenue-settlement") return NextResponse.json(await getRevenueSettlementReport(period, branchCode));
    if (type === "revenue-area") return NextResponse.json(await getRevenueAreaReport(period, branchCode));
    if (type === "sales-analysis") return NextResponse.json(await getSalesAnalysis(period, branchCode));
    if (type === "daily-pnl") return NextResponse.json(await getDailyPnl(period, branchCode));
    if (type === "revenue-ledger") {
      return NextResponse.json(await getRevenueLedger(
        period,
        branchCode,
        cleanText(params.get("dateFrom")),
        cleanText(params.get("dateTo")),
        cleanText(params.get("channel")),
      ));
    }
    if (type === "revenue-day-rows") {
      const date = cleanText(params.get("date"));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NextResponse.json({ error: "Thiếu ngày cần xem" }, { status: 400 });
      return NextResponse.json(await getRevenueDayImportRows(date, branchCode));
    }
    if (type === "revenue-import-export") {
      const from = cleanText(params.get("from"));
      const to = cleanText(params.get("to"));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return NextResponse.json({ error: "Thiếu khoảng ngày cần xuất" }, { status: 400 });
      return NextResponse.json(await getRevenueImportExport(from, to, branchCode));
    }
    if (type === "revenue-source-export") {
      const from = cleanText(params.get("from"));
      const to = cleanText(params.get("to"));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return NextResponse.json({ error: "Thiếu khoảng ngày cần xuất" }, { status: 400 });
      const result = await getRevenueSourceExport(from, to, branchCode);
      return new Response(new Uint8Array(result.buffer), {
        headers: {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="doanh_thu_file_goc_${branchCode}_${from}_${to}.xlsx"`,
          "X-Line-Count": String(result.lineCount),
          "X-Missing-Rows": String(result.missingRows),
          "X-Truncated": result.truncated ? "1" : "0",
        },
      });
    }
    if (type === "revenue-explosion-check") {
      const from = cleanText(params.get("from"));
      const to = cleanText(params.get("to"));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return NextResponse.json({ error: "Thiếu khoảng ngày cần đối chiếu" }, { status: 400 });
      return NextResponse.json(await getRevenueExplosionCheck(from, to, branchCode));
    }
    if (type === "revenue-ledger-detail") {
      const date = cleanText(params.get("date"));
      if (!date) return NextResponse.json({ error: "Thiếu ngày cần xem chi tiết" }, { status: 400 });
      return NextResponse.json(await getRevenueLedgerDetail(date, branchCode, cleanText(params.get("channel"))));
    }
    // Ba báo cáo theo feedback chị Bình 26/08/2026 — đều chạy theo NĂM của kỳ đang chọn.
    // Ngân sách nhân sự nhận nguyên kỳ: bảng vẫn trải 12 tháng, nhưng form tỷ trọng là bộ có hiệu lực ở tháng đó.
    if (type === "payroll-budget") return NextResponse.json(await getPayrollBudgetReport(period, branchCode));
    if (type === "pnl-matrix") return NextResponse.json(await getPnlMatrix(period.slice(0, 4), branchCode));
    if (type === "pnl-history") return NextResponse.json(await getPnlHistoryEditor(cleanText(params.get("year")) || period.slice(0, 4), branchCode));
    if (type === "pnl-note") return NextResponse.json({ notes: await getPnlNotes(period.slice(0, 4), branchCode, toPnlNoteKind(params.get("kind"))) });
    if (type === "revenue-trend") return NextResponse.json(await getRevenueTrendReport(period, branchCode, 3));
    if (type === "cashflow") return NextResponse.json(await getCashPlan(period, branchCode, cleanText(params.get("scenario")) || "BASE"));
    // Ba tab bộ phận (khách 25/12/2026). Người bị giới hạn phòng ban chỉ nhận số bộ phận của mình.
    if (type === "department-pnl") return NextResponse.json(await getDepartmentPnlReport(period, branchCode, auth.session));
    if (type === "department-budget") return NextResponse.json(await getDepartmentBudgetReport(period, branchCode, auth.session));
    if (type === "department-setup") return NextResponse.json(await getDepartmentSetup(period, branchCode));
    if (type === "balance") return NextResponse.json({ period, branchCode, ...(await getBalanceSheet(period, branchCode)) });
    const currentPnl = getPnl(period, branchCode);
    const [pnl, trend, balance, targets] = await Promise.all([currentPnl, getTrend(period, branchCode, 6, currentPnl), getBalanceSheet(period, branchCode), prisma.reportTarget.findMany({ where: { period, ...(branchCode === "ALL" ? {} : { branchCode }) } })]);
    return NextResponse.json({ period, branchCode, pnl, trend, balance, targets });
  } catch (error) {
    const result = apiError(error);
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const action = cleanText(body.action);
    // Sửa phân loại một dòng doanh thu đã import là sửa số cũ, không phải lập số mới -> "edit".
    const auth = requireMenuAction(request, menuHref, action === "UPDATE_REVENUE_ROW" ? "edit" : action === "DELETE_REVENUE_ROWS" ? "delete" : "create");
    if (!auth.ok) return auth.response;

    // Ghi chú từng món của BOD trên báo cáo DT theo ca & món (khách 20/11/2026).
    if (action === "SAVE_SALES_ITEM_NOTE") {
      const period = normalizePeriod(body.period);
      if (!period) businessError("Thiếu kỳ báo cáo");
      const branchCode = requestedBranch(auth.session, cleanText(body.branchCode) || "ALL");
      assertBranchAccess(auth.session, branchCode);
      const productCode = cleanText(body.productCode).toUpperCase();
      if (!productCode) businessError("Thiếu mã món");
      const note = cleanText(body.note).slice(0, 1000);
      const saved = await saveSalesItemNote(period!, branchCode, productCode, note, auth.session.name);
      await writeAuditLog({
        session: auth.session,
        module: menuHref,
        action: note ? "SAVE_SALES_ITEM_NOTE" : "DELETE_SALES_ITEM_NOTE",
        entityType: "SalesItemNote",
        entityCode: `${period}/${branchCode}/${productCode}`,
        branchCode: branchCode === "ALL" ? null : branchCode,
        metadata: { note },
      });
      return NextResponse.json({ productCode, note: saved });
    }

    // Ca bán hàng theo từng nhà hàng cho báo cáo DT theo ca & món (khách 20/11/2026).
    if (action === "SAVE_SALES_SHIFTS") {
      const branchCode = cleanText(body.branchCode).toUpperCase();
      if (!branchCode || branchCode === "ALL") businessError("Chọn cửa hàng cần khai ca");
      assertBranchAccess(auth.session, branchCode);
      const shifts = await saveSalesShiftConfig(branchCode, body.shifts, auth.session.name);
      await writeAuditLog({
        session: auth.session,
        module: menuHref,
        action: "SAVE_SALES_SHIFTS",
        entityType: "SalesShiftConfig",
        entityId: branchCode,
        entityCode: branchCode,
        branchCode,
        metadata: { shifts },
      });
      return NextResponse.json({ branchCode, shifts });
    }

    // Xoá dòng doanh thu ngay trên Sổ doanh thu (khách 21/10/2026) — luật ở deleteRevenueImportRows.
    if (action === "DELETE_REVENUE_ROWS") {
      const ids = Array.isArray(body.ids) ? (body.ids as unknown[]).map((id) => cleanText(id)).filter(Boolean) : [];
      const note = cleanText(body.note);
      if (!note) businessError("Ghi lý do xoá doanh thu");
      const rows = await prisma.revenueImportRow.findMany({ where: { id: { in: ids } }, select: { branchCode: true } });
      for (const branch of new Set(rows.map((row) => row.branchCode))) assertBranchAccess(auth.session, branch);
      try {
        return NextResponse.json(await deleteRevenueImportRows({ ids, actor: auth.session.name, note }));
      } catch (error) {
        return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
      }
    }

    /**
     * Sửa Nguồn doanh thu / Nguồn tiền chi tiết của một dòng doanh thu đã import.
     *
     * Hai cột này khai sai lúc import thì kéo theo cả chuỗi: Nguồn doanh thu là mã danh mục Thu
     * gắn vào vế Có 511 nên P&L xếp doanh thu sai dòng; Nguồn tiền quyết định tài khoản tiền của
     * vế Nợ và là căn cứ để báo cáo "Tiền về đủ chưa" ghép với sao kê. Trước đây sửa được chỉ
     * bằng cách rollback cả lô import rồi nạp lại file — quá nặng cho một ô gõ nhầm.
     *
     * Sửa xong ghi lại luôn bút toán của chính dòng đó nếu kỳ đã đồng bộ sổ cái, để sổ cái
     * không còn giữ cách phân loại cũ cho tới lần đồng bộ sau.
     */
    if (action === "UPDATE_REVENUE_ROW") {
      const id = cleanText(body.id);
      if (!id) businessError("Thiếu dòng doanh thu cần sửa");
      const row = await prisma.revenueImportRow.findUnique({ where: { id } });
      if (!row) businessError("Không tìm thấy dòng doanh thu");
      assertBranchAccess(auth.session, row.branchCode);
      await assertPeriodOpen({ date: row.saleDate, branchCode: row.branchCode }, "sửa dòng doanh thu");

      const nextRevenueSource = body.revenueSource === undefined ? row.revenueSource : cleanText(body.revenueSource);
      const nextPaymentMethod = body.paymentMethod === undefined ? row.paymentMethod : cleanText(body.paymentMethod);
      // Ghi chú là chữ tự do, chỉ cắt bớt cho khỏi phình cột và quy chuỗi rỗng về null.
      const nextNote = body.note === undefined ? row.note : (cleanText(body.note).slice(0, 500) || null);
      if (!nextRevenueSource) businessError("Nguồn doanh thu không được để trống");
      if (!nextPaymentMethod) businessError("Nguồn tiền không được để trống");

      // Giá trị MỚI phải là mã có thật trong danh mục. Giá trị cũ do file import để lại có thể
      // là chữ tự do ("CASH", "CARD") nên không đụng tới — chỉ chặn khi người dùng đổi sang mã
      // khác, tránh bắt họ dọn dữ liệu lịch sử mới sửa được một ô.
      if (nextRevenueSource !== row.revenueSource) {
        const category = await prisma.masterDataItem.findFirst({
          where: { type: "REVENUE_EXPENSE_CATEGORY", code: nextRevenueSource, status: "ACTIVE" },
          select: { code: true, name: true, group: true },
        });
        if (!category) businessError(`Nguồn doanh thu [${nextRevenueSource}] không có trong danh mục hoặc đã ngưng hoạt động`);
        if (!isRevenueGroupCategory(category.group)) {
          businessError(`Danh mục ${category.name} không phải nhóm doanh thu. Khai lại ở Cấu hình Danh mục > Thu/Chi với nhóm "Thu: Nhóm doanh thu (bán hàng)" rồi chọn.`);
        }
      }
      if (nextPaymentMethod !== row.paymentMethod) {
        const source = await prisma.masterDataItem.findFirst({
          where: { type: "MONEY_SOURCE", code: nextPaymentMethod, status: "ACTIVE" },
          select: { code: true, name: true, branch: true, group: true },
        });
        if (!source) businessError(`Nguồn tiền [${nextPaymentMethod}] không có trong danh mục hoặc đã ngưng hoạt động`);
        if (!moneySourceMatchesBranch(source, row.branchCode)) {
          businessError(`Nguồn tiền ${source.name} không thuộc cửa hàng ${row.branchCode}`);
        }
      }

      const updated = await prisma.revenueImportRow.update({
        where: { id },
        data: { revenueSource: nextRevenueSource, paymentMethod: nextPaymentMethod, note: nextNote },
      });

      // Chỉ ghi lại bút toán nếu dòng này ĐÃ lên sổ cái. Chưa đồng bộ thì không tự tạo bút toán
      // mới ở đây — để nút Đồng bộ ghi sổ làm đúng lượt của nó.
      // Ghi chú không tham gia bút toán, nên sửa mỗi ghi chú thì khỏi đụng tới sổ cái.
      const classificationChanged = nextRevenueSource !== row.revenueSource || nextPaymentMethod !== row.paymentMethod;
      const posted = classificationChanged
        ? await prisma.journalEntry.findUnique({
          where: { sourceType_sourceId: { sourceType: "REVENUE_POS", sourceId: id } },
          select: { id: true },
        })
        : null;
      let journalStatus: string | null = null;
      if (posted) {
        await ensureRevenueComponentCategories();
        const lines = revenuePosJournalLines(updated);
        journalStatus = lines.some((line) => (line.debit || 0) > 0)
          ? await postJournalEntry({
            entryDate: updated.saleDate,
            branchCode: updated.branchCode,
            sourceType: "REVENUE_POS",
            sourceId: updated.id,
            sourceCode: updated.externalRef,
            description: `Doanh thu ${updated.externalRef}`,
            createdBy: auth.session.name,
            lines,
          })
          : "SKIPPED_ZERO";
      }

      await writeAuditLog({
        session: auth.session,
        module: menuHref,
        action: "UPDATE_REVENUE_ROW",
        entityType: "RevenueImportRow",
        entityId: id,
        entityCode: updated.externalRef,
        branchCode: updated.branchCode,
        metadata: {
          before: { revenueSource: row.revenueSource, paymentMethod: row.paymentMethod, note: row.note },
          after: { revenueSource: updated.revenueSource, paymentMethod: updated.paymentMethod, note: updated.note },
          journalStatus,
        },
      });
      return NextResponse.json({ ...updated, journalStatus });
    }

    /**
     * Số P&L thực tế các tháng trước khi lên phần mềm (lib/pnl-history.ts): lưu nhiều ô một lần,
     * ô bỏ trống / 0 là xoá. Chỉ tháng trước PNL_HISTORY_CUTOFF, từng nhà hàng một.
     */
    if (action === "SAVE_PNL_HISTORY") {
      const branchCode = cleanText(body.branchCode).toUpperCase();
      if (!branchCode || branchCode === "ALL") businessError("Chọn một nhà hàng để nhập số liệu.");
      assertBranchAccess(auth.session, branchCode);
      const branch = await prisma.masterDataItem.findFirst({ where: { type: "BRANCH", code: branchCode, deletedAt: null }, select: { code: true } });
      if (!branch) businessError(`Nhà hàng "${branchCode}" không có trong danh mục.`);
      const rawEntries = Array.isArray(body.entries) ? body.entries as Array<Record<string, unknown>> : [];
      if (rawEntries.length === 0) businessError("Không có ô nào thay đổi.");
      if (rawEntries.length > 5000) businessError("Lưu tối đa 5.000 ô mỗi lần.");
      const [pnlItemCodes, pnlGroupCodes, departmentCodes] = await Promise.all([
        prisma.masterDataItem.findMany({ where: { type: "PNL_ITEM", deletedAt: null }, select: { code: true } }),
        prisma.masterDataItem.findMany({ where: { type: "PNL_GROUP", group: "OTHER_INCOME", deletedAt: null }, select: { code: true } }),
        prisma.masterDataItem.findMany({ where: { type: "DEPARTMENT", deletedAt: null }, select: { code: true } }),
      ]);
      const departmentSet = new Set(departmentCodes.map((row) => row.code));
      const allowedCodes = new Set([...pnlItemCodes, ...pnlGroupCodes].map((row) => row.code));
      const revenueMetrics = new Set(PNL_HISTORY_REVENUE_KINDS.map((kind) => `${PNL_HISTORY_REVENUE_PREFIX}${kind.kind}`));
      const entries = rawEntries.map((entry) => {
        const period = normalizePeriod(cleanText(entry.period));
        const metric = cleanText(entry.metric);
        if (!period || !isPnlHistoryPeriod(period)) businessError(`Chỉ nhập được tháng trước ${PNL_HISTORY_CUTOFF.slice(5)}/${PNL_HISTORY_CUTOFF.slice(0, 4)} (tháng "${cleanText(entry.period)}").`);
        const validMetric = revenueMetrics.has(metric)
          || (isPnlHistoryHeadcountMetric(metric) && departmentSet.has(metric.slice(PNL_HISTORY_HEADCOUNT_PREFIX.length)))
          || (isPnlHistoryChannelMetric(metric) && metric.length > PNL_HISTORY_CHANNEL_PREFIX.length && metric.length <= 80)
          || (metric.startsWith(PNL_HISTORY_ITEM_PREFIX) && allowedCodes.has(metric.slice(PNL_HISTORY_ITEM_PREFIX.length)));
        if (!validMetric) businessError(`Hạng mục "${metric}" không có trong danh mục P&L.`);
        const amount = entry.amount === "" || entry.amount === null || entry.amount === undefined ? 0 : toNumber(entry.amount);
        if (!Number.isFinite(amount)) businessError(`Số tiền không hợp lệ ở ${metric} tháng ${period}.`);
        // Đầu người lưu theo phần trăm người (0,5 người = 50) vì amount bị làm tròn tới đồng.
        return { period: period as string, metric, amount: isPnlHistoryHeadcountMetric(metric) ? headcountToStored(amount) : amount };
      });
      let saved = 0;
      let removed = 0;
      await prisma.$transaction(async (tx) => {
        for (const entry of entries) {
          const where = { period_branchCode_metric: { period: entry.period, branchCode, metric: entry.metric } };
          if (Math.abs(entry.amount) < 0.5) {
            removed += (await tx.pnlHistoryEntry.deleteMany({ where: { period: entry.period, branchCode, metric: entry.metric } })).count;
          } else {
            await tx.pnlHistoryEntry.upsert({ where, create: { period: entry.period, branchCode, metric: entry.metric, amount: entry.amount, updatedBy: auth.session.name }, update: { amount: entry.amount, updatedBy: auth.session.name } });
            saved += 1;
          }
        }
      }, { timeout: 60000 });
      await writeAuditLog({
        session: auth.session,
        module: "REPORTS",
        action: "SAVE_PNL_HISTORY",
        entityType: "PnlHistoryEntry",
        entityId: `${branchCode}-${entries[0].period}`,
        entityCode: `PNL_HISTORY-${branchCode}`,
        branchCode,
        metadata: { saved, removed, periods: [...new Set(entries.map((entry) => entry.period))].sort() },
      });
      return NextResponse.json({ saved, removed });
    }
    const period = normalizePeriod(body.period);
    const branchCode = requestedBranch(auth.session, cleanText(body.branchCode));
    assertBranchAccess(auth.session, branchCode);
    if (!period || !branchCode) businessError("Thiếu kỳ hoặc chi nhánh");

    // Thu ngân kết ca tự nhập doanh thu khi chưa kịp import file POS.
    if (action === "UPSERT_MANUAL_REVENUE") {
      const reportDateText = cleanText(body.reportDate);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDateText)) businessError("Ngày báo cáo không hợp lệ.");
      const shift = (cleanText(body.shift) || "FULL").toUpperCase();
      if (!["FULL", "MORNING", "EVENING"].includes(shift)) businessError("Ca làm việc không hợp lệ.");
      if (branchCode === "ALL") businessError("Chọn một cửa hàng cụ thể trước khi nhập doanh thu.");

      const reportDate = new Date(`${reportDateText}T00:00:00`);
      if (await isPeriodLocked(reportDate, branchCode)) {
        businessError(`Kỳ kế toán của ngày ${reportDateText} đã chốt sổ, không nhập thêm doanh thu được.`);
      }

      const amounts = {
        cashAmount: toNumber(body.cashAmount),
        transferAmount: toNumber(body.transferAmount),
        cardAmount: toNumber(body.cardAmount),
        grabAmount: toNumber(body.grabAmount),
        otherAmount: toNumber(body.otherAmount),
      };
      if (Object.values(amounts).some((value) => value < 0)) businessError("Số tiền không được âm.");
      const totalAmount = Object.values(amounts).reduce((sum, value) => sum + value, 0);
      if (totalAmount <= 0) businessError("Phải nhập ít nhất một khoản tiền lớn hơn 0.");

      // Nhập "Cả ngày" rồi lại nhập từng ca (hoặc ngược lại) sẽ cộng trùng khi xem báo cáo.
      const conflictShifts = shift === "FULL" ? ["MORNING", "EVENING"] : ["FULL"];
      const conflict = await prisma.manualRevenueEntry.findFirst({
        where: { branchCode, reportDate, shift: { in: conflictShifts } },
      });
      if (conflict) {
        const conflictLabel = conflict.shift === "FULL" ? "Cả ngày" : conflict.shift === "MORNING" ? "Ca sáng" : "Ca tối";
        businessError(
          shift === "FULL"
            ? `Ngày này đã có doanh thu nhập tay cho ${conflictLabel}. Hãy sửa bản ghi theo ca thay vì nhập thêm cho cả ngày.`
            : `Ngày này đã có doanh thu nhập tay cho ${conflictLabel}. Hãy sửa bản ghi đó thay vì nhập thêm theo ca.`
        );
      }

      const result = await prisma.manualRevenueEntry.upsert({
        where: { branchCode_reportDate_shift: { branchCode, reportDate, shift } },
        create: { branchCode, reportDate, shift, ...amounts, totalAmount, note: cleanText(body.note) || null, createdBy: auth.session.name, updatedBy: auth.session.name },
        update: { ...amounts, totalAmount, note: cleanText(body.note) || null, updatedBy: auth.session.name },
      });

      await writeAuditLog({
        session: auth.session,
        module: "REPORTS",
        action: "UPSERT_MANUAL_REVENUE",
        entityType: "ManualRevenueEntry",
        entityId: result.id,
        entityCode: `${reportDateText}-${branchCode}-${shift}`,
        branchCode,
        metadata: { reportDate: reportDateText, shift, ...amounts, totalAmount },
      });
      return NextResponse.json(result);
    }

    if (action === "DELETE_MANUAL_REVENUE") {
      const entryId = cleanText(body.entryId);
      if (!entryId) businessError("Thiếu bản ghi cần xoá.");
      const existing = await prisma.manualRevenueEntry.findUnique({ where: { id: entryId } });
      if (!existing) businessError("Không tìm thấy bản ghi doanh thu nhập tay.");
      if (branchCode !== "ALL" && existing.branchCode !== branchCode) businessError("Bản ghi không thuộc cửa hàng đã chọn.");
      if (await isPeriodLocked(existing.reportDate, existing.branchCode)) {
        businessError("Kỳ kế toán của bản ghi này đã chốt sổ, không xoá được.");
      }

      await prisma.manualRevenueEntry.delete({ where: { id: entryId } });
      await writeAuditLog({
        session: auth.session,
        module: "REPORTS",
        action: "DELETE_MANUAL_REVENUE",
        entityType: "ManualRevenueEntry",
        entityId: existing.id,
        entityCode: `${existing.reportDate.toISOString().slice(0, 10)}-${existing.branchCode}-${existing.shift}`,
        branchCode: existing.branchCode,
        metadata: { totalAmount: existing.totalAmount },
      });
      return NextResponse.json({ ok: true });
    }

    if (!canViewFinancialDashboard(auth.session.role)) {
      return NextResponse.json({ error: "Bạn không có quyền cấu hình báo cáo tài chính" }, { status: 403 });
    }
    if (action === "UPSERT_FORECAST") {
      const result = await prisma.forecastAssumption.upsert({
        where: { period_branchCode_scenario_assumptionType: { period, branchCode, scenario: cleanText(body.scenario) || "BASE", assumptionType: cleanText(body.assumptionType) || "INFLOW" } },
        create: { period, branchCode, scenario: cleanText(body.scenario) || "BASE", assumptionType: cleanText(body.assumptionType) || "INFLOW", amount: toNumber(body.amount), note: cleanText(body.note) || null, createdBy: auth.session.name },
        update: { amount: toNumber(body.amount), note: cleanText(body.note) || null, createdBy: auth.session.name },
      });
      await writeAuditLog({
        session: auth.session,
        module: "REPORTS",
        action: "UPSERT_FORECAST",
        entityType: "ForecastAssumption",
        entityId: result.id,
        entityCode: `${result.period}-${result.scenario}-${result.assumptionType}`,
        branchCode,
        metadata: { period, scenario: result.scenario, assumptionType: result.assumptionType, amount: result.amount },
      });
      return NextResponse.json(result);
    }
    if (action === "UPSERT_PNL_NOTE") {
      const note = String(body.note ?? "").trim().slice(0, 5000);
      const kind = toPnlNoteKind(body.kind);
      const noteCode = kind === "DASHBOARD" ? "PNL_NOTE" : `PNL_NOTE-${kind}`;
      const result = await savePnlNote(period, branchCode, note, auth.session.name, kind);
      await writeAuditLog({
        session: auth.session,
        module: "REPORTS",
        action: note ? "UPSERT_PNL_NOTE" : "DELETE_PNL_NOTE",
        entityType: "ForecastAssumption",
        entityId: result?.id || `${period}-${branchCode}-${noteCode}`,
        entityCode: `${period}-${noteCode}`,
        branchCode,
        metadata: { period, kind, length: note.length },
      });
      return NextResponse.json({ ok: true });
    }
    if (action === "UPSERT_TARGET") {
      const metric = cleanText(body.metric);
      if (!metric) businessError("Thiếu chỉ tiêu KPI");
      // Sửa lại ngân sách bao nhiêu lần cũng được (dòng % doanh thu, Lợi nhuận gộp, EBITDA tự tính
      // lại theo số mới lúc xem) — trừ khi kỳ đã khoá sổ.
      await assertPeriodOpen({ period, branchCode }, "sửa ngân sách");
      // Chỉ nhận đúng hai kiểu khoá: dòng set tổng (revenue/cogs/payroll/cashRemaining)
      // hoặc hạng mục P&L đang khai trong danh mục. Dòng OPEX, Lợi nhuận gộp, LN hoạt động tự cộng/suy ra.
      if (metric.startsWith(PNL_GROUP_METRIC_PREFIX)) {
        const groupCode = metric.slice(PNL_GROUP_METRIC_PREFIX.length);
        const group = await prisma.masterDataItem.findFirst({ where: { type: "PNL_GROUP", code: groupCode, deletedAt: null } });
        if (!group) businessError(`Nhóm hạng mục P&L "${groupCode}" không có trong danh mục.`);
      } else if (metric.startsWith(PNL_ITEM_METRIC_PREFIX)) {
        const itemCode = metric.slice(PNL_ITEM_METRIC_PREFIX.length);
        const item = await prisma.masterDataItem.findFirst({ where: { type: "PNL_ITEM", code: itemCode, deletedAt: null } });
        if (!item) businessError(`Hạng mục P&L "${itemCode}" không có trong danh mục. Khai ở Cài đặt > Danh mục > Hạng mục P&L trước.`);
      } else if (!BUDGET_TOTAL_METRICS.includes(metric)) {
        businessError("Chỉ tiêu này không set trực tiếp được: dòng OPEX cộng từ nhóm / hạng mục, Lợi nhuận gộp và Lợi nhuận vận hành suy từ các target đã set.");
      }
      // Trị giá 0 nghĩa là bỏ ngân sách — xoá hẳn dòng thay vì để một target bằng 0 gây hiểu nhầm.
      if (cleanText(body.targetMode) !== "PERCENT_REVENUE" && toNumber(body.targetValue) <= 0) {
        const removed = await prisma.reportTarget.deleteMany({ where: { period, branchCode, metric } });
        if (removed.count > 0) {
          await writeAuditLog({ session: auth.session, module: "REPORTS", action: "DELETE_TARGET", entityType: "ReportTarget", entityId: `${period}-${branchCode}-${metric}`, entityCode: `${period}-${metric}`, branchCode, metadata: { period, metric } });
        }
        return NextResponse.json({ deleted: removed.count });
      }
      // Ngân sách set theo % doanh thu (feedback chị Bình 26/08/2026): nhập 12.8 nghĩa là
      // 12.8% doanh thu — lưu dạng 0.128, số tiền quy đổi tính lúc xem báo cáo.
      const targetMode = cleanText(body.targetMode) === "PERCENT_REVENUE" ? "PERCENT_REVENUE" : "AMOUNT";
      let targetPercent: number | null = null;
      if (targetMode === "PERCENT_REVENUE") {
        if (metric === "revenue") businessError("Doanh thu là gốc quy đổi, chỉ set được trị giá tuyệt đối.");
        const percentInput = toNumber(body.targetPercent);
        if (percentInput <= 0 || percentInput > 100) businessError("Tỷ lệ % doanh thu phải lớn hơn 0 và không quá 100.");
        targetPercent = percentInput / 100;
      }
      const data = { targetValue: toNumber(body.targetValue), targetMode, targetPercent };
      const result = await prisma.reportTarget.upsert({ where: { period_branchCode_metric: { period, branchCode, metric } }, create: { period, branchCode, metric, ...data }, update: data });
      await writeAuditLog({
        session: auth.session,
        module: "REPORTS",
        action: "UPSERT_TARGET",
        entityType: "ReportTarget",
        entityId: result.id,
        entityCode: `${result.period}-${result.metric}`,
        branchCode,
        metadata: { period, metric, targetValue: result.targetValue, targetMode: result.targetMode, targetPercent: result.targetPercent },
      });
      return NextResponse.json(result);
    }
    if (action === "SAVE_ALLOCATION_RATIOS") {
      if (branchCode === "ALL") businessError("Chọn một cửa hàng cụ thể trước khi khai tỷ lệ phân bổ.");
      const saved = await saveAllocationRatios({ period, branchCode, rows: body.rows, actor: auth.session.name });
      await writeAuditLog({ session: auth.session, module: "REPORTS", action, entityType: "DepartmentCostRatio", entityId: `${period}-${branchCode}`, entityCode: `${period}-${branchCode}`, branchCode, metadata: { period, rows: saved } });
      return NextResponse.json({ ok: true });
    }
    if (action === "SET_ITEM_CONTROL") {
      // Ô này nằm trên Danh mục hạng mục P&L nên cần đúng quyền sửa danh mục.
      if (!canPerformMenuAction(auth.session, "/settings", "config")) return NextResponse.json({ error: "Bạn không có quyền sửa danh mục hạng mục P&L" }, { status: 403 });
      const item = await prisma.masterDataItem.findFirst({ where: { type: "PNL_ITEM", code: cleanText(body.itemCode), deletedAt: null } });
      if (!item) businessError("Không tìm thấy hạng mục P&L.");
      const control = cleanText(body.control).toUpperCase();
      const data = controlFields(["KIT", "BAR", "FOH"].includes(control) ? "A" : control, control);
      await prisma.masterDataItem.update({ where: { id: item.id }, data });
      await writeAuditLog({ session: auth.session, module: "REPORTS", action, entityType: "MasterDataItem", entityId: item.id, entityCode: item.code, branchCode, metadata: { before: { controlGroup: item.controlGroup, controlDepartment: item.controlDepartment }, after: data } });
      return NextResponse.json({ ok: true });
    }
    if (action === "SAVE_CASH_SETTINGS") {
      const supplierDays = Math.round(toNumber(body.supplierDays));
      if (supplierDays < 0 || supplierDays > 180) businessError("Số ngày nợ nhà cung cấp phải từ 0 đến 180.");
      const settings = { supplierDays, payrollNextMonth: body.payrollNextMonth === true };
      await saveCashSettings(period.slice(0, 4), branchCode, settings, auth.session.name);
      await writeAuditLog({ session: auth.session, module: "REPORTS", action, entityType: "ForecastAssumption", entityId: `${period.slice(0, 4)}-${branchCode}`, entityCode: period.slice(0, 4), branchCode, metadata: settings });
      return NextResponse.json({ ok: true });
    }
    // Tỷ trọng lương chuẩn của từng bộ phận so với doanh thu, khóa theo THÁNG BẮT ĐẦU ÁP DỤNG:
    // có hiệu lực từ kỳ này cho tới khi có bộ mới ở tháng sau (chốt quý xong phân bổ lại quý kế).
    if (action === "UPSERT_DEPARTMENT_RATIO") {
      if (branchCode === "ALL") businessError("Chọn một cửa hàng cụ thể trước khi set tỷ trọng bộ phận.");
      const departmentCode = cleanText(body.departmentCode).toUpperCase();
      if (!departmentCode) businessError("Thiếu bộ phận");
      const department = await prisma.masterDataItem.findUnique({ where: { type_code: { type: "DEPARTMENT", code: departmentCode } } });
      if (!department || department.deletedAt) businessError(`Bộ phận ${departmentCode} chưa có trong Danh mục phòng ban.`);
      const ratioInput = toNumber(body.ratioPercent);
      if (ratioInput < 0 || ratioInput > 100) businessError("Tỷ trọng phải nằm trong khoảng 0 - 100%.");
      const industryMinInput = toNumber(body.industryMinPercent);
      const industryMaxInput = toNumber(body.industryMaxPercent);
      const result = await prisma.departmentCostRatio.upsert({
        where: { period_branchCode_departmentCode_metric: { period, branchCode, departmentCode, metric: "payroll" } },
        create: {
          period,
          branchCode,
          departmentCode,
          metric: "payroll",
          ratio: ratioInput / 100,
          industryMin: industryMinInput > 0 ? industryMinInput / 100 : null,
          industryMax: industryMaxInput > 0 ? industryMaxInput / 100 : null,
          note: cleanText(body.note) || null,
          createdBy: auth.session.name,
        },
        update: {
          ratio: ratioInput / 100,
          industryMin: industryMinInput > 0 ? industryMinInput / 100 : null,
          industryMax: industryMaxInput > 0 ? industryMaxInput / 100 : null,
          note: cleanText(body.note) || null,
        },
      });
      await writeAuditLog({
        session: auth.session,
        module: "REPORTS",
        action: "UPSERT_DEPARTMENT_RATIO",
        entityType: "DepartmentCostRatio",
        entityId: result.id,
        entityCode: `${period}-${branchCode}-${departmentCode}`,
        branchCode,
        metadata: { period, departmentCode, ratio: result.ratio, industryMin: result.industryMin, industryMax: result.industryMax },
      });
      return NextResponse.json(result);
    }
    businessError("Thao tác báo cáo không hợp lệ");
  } catch (error) {
    const result = apiError(error);
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}
