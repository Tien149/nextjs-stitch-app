import { controlDepartmentOrNull } from "@/lib/department-control";
import { recalcWalletFees } from "@/lib/wallet-fee-recalc";
import { claimedGrossOf } from "@/lib/wallet-claimed-gross";
import { NextResponse } from "next/server";
import { isAdmin, requireCashDepositCreate, requireMenuAccess, requireMenuAction } from "@/lib/api-auth";
import { getExpenseSummary } from "@/lib/expense-summary";
import { CASH_MOVING_ADJUSTMENT_FILTER, REVENUE_SETTLEMENT_WRITEOFF_SOURCE } from "@/lib/revenue-settlement-writeoff";
import { prisma, prismaRaw } from "@/lib/prisma";
import { addPeriod, apiError, buildAllocationSchedules, businessError, cleanText, isPeriodLocked, normalizePeriod, roundPeriodCount, toDate, toNumber } from "@/lib/phase3";
import { requestedBranch, assertBranchAccess, branchFilterForSession, postAccrualScheduleJournals } from "@/lib/accounting";
import { writeAuditLog } from "@/lib/audit-log";
import { nextSeqFromCodes, voucherCodePrefix } from "@/lib/voucher-code-generator";
import { filterCashierCashSources, isCashierRoleName, isGrabMoneySource, moneySourceDisplayName, moneySourceMatchesBranch, normalizeMoneySourceGroup, parseMoneySourceCodes } from "@/lib/money-sources";
import { scopePayloadByTab } from "@/lib/tab-scope";
import { normalizeCashflowCategoryType } from "@/lib/voucher-rules";
import { cashDepositRoundingExpense, cashDepositUnit, roundCashDepositAmount } from "@/lib/cash-deposit";
import { roundVnd } from "@/lib/money-rounding";
import { completePendingReconciliation, releasePendingReconciliation } from "@/lib/reconciliation-links";
import { cashOpeningBalance } from "@/lib/cash-opening-balance";
import { buildCashbookEntries } from "@/lib/cashbook-entries";
import { cashCloseWarnings, cashSourceCheck } from "@/lib/cash-source-check";
import { getCashSourceReport } from "@/lib/reports";
import { parseImportDate } from "@/lib/import-parser";
import { effectiveMoneyTransferDate, effectiveMoneyTransferDateFilter } from "@/lib/money-transfer-date";
import {
  WALLET_CARD_FEE_CATEGORY_CODE,
  checkWalletFeeRate,
  walletFeeRateMessage,
} from "@/lib/wallet-settlement-allocation";
import { planWalletSettlementRerun } from "@/lib/wallet-settlement-rerun";
import { computeWalletGrossByDay } from "@/lib/wallet-settlement-by-day";
import { branchGoLiveDay, isBeforeGoLive } from "@/lib/wallet-go-live";
import { assertWalletCardFeeCategory, repostWalletSettlementJournal, walletFeeFields } from "@/lib/wallet-settlement-fee";
import { pickRevenueRowsOfDay, revenueDayKey } from "@/lib/revenue-day-summary";
import { walletRevenueBucket } from "@/lib/wallet-revenue-reconciliation";
import {
  internalTransferDebtCodes,
  internalTransferDebtDescriptions,
  transferBranches,
} from "@/lib/internal-transfer";
import { ensureInternalPartner } from "@/lib/internal-partner";
import type { DemoSession } from "@/lib/auth-demo";

type WalletSettlementTransfer = NonNullable<Awaited<ReturnType<typeof prisma.moneyTransfer.findFirst>>>;

const menuHref = "/finance-operations";
const cashDepositDenominations = [500000, 200000, 100000, 50000, 20000, 10000, 5000, 2000, 1000];
const cashDepositTargetLabels: Record<string, string> = { PKT: "Nộp Tiền PKT", CO: "Nộp Tiền Cô" };
type CashDepositDenominationInput = { denomination?: unknown; quantity?: unknown; note?: unknown };
type CashDepositDenominationRow = { denomination: number; quantity: number; amount: number; note: string | null };

function periodBounds(period: string) {
  const start = new Date(`${period}-01T00:00:00`);
  const end = new Date(`${addPeriod(period, 1)}-01T00:00:00`);
  return { start, end };
}

/** "yyyy-mm-dd" -> Date đầu ngày; trả null nếu tham số rỗng hoặc sai định dạng. */
function parseDayParam(value: string | null) {
  const text = cleanText(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const parsed = new Date(`${text}T00:00:00`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function dayBounds(date: Date) {
  const start = new Date(date);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start, end };
}

function normalizeCashDepositShift(value: unknown) {
  const shift = cleanText(value).toUpperCase();
  return ["FULL", "MORNING", "EVENING"].includes(shift) ? shift : "FULL";
}

function normalizeCashDepositTarget(value: unknown) {
  const target = cleanText(value).toUpperCase();
  return target === "CO" ? "CO" : "PKT";
}

/** Đối chiếu Sổ quỹ – Nguồn tiền của kỳ + danh sách cảnh báo (nguồn âm cuối kỳ, nguồn lệch). */
async function closeCashCheck(period: string, branchCode: string) {
  const report = await getCashSourceReport([period], branchCode);
  const check = await cashSourceCheck(period, branchCode, report.sources);
  return { ...check, warnings: cashCloseWarnings(check.rows) };
}

async function closingChecklist(period: string, branchCode: string) {
  const { start, end } = periodBounds(period);
  const branchFilter = branchCode === "ALL" ? {} : { branchCode };
  const [draftVouchers, pendingOrders, unmatchedBankRows, negativeStock, assets, depreciationRuns, pendingAccruals, importErrors] = await Promise.all([
    prisma.financialVoucher.count({ where: { ...branchFilter, voucherDate: { gte: start, lt: end }, status: { in: ["DRAFT", "PENDING_REVIEW"] } } }),
    prisma.purchaseOrder.count({ where: { ...branchFilter, status: { in: ["APPROVED", "PARTIALLY_RECEIVED"] } } }),
    prisma.bankStatementTransaction.count({ where: { ...(branchCode === "ALL" ? {} : { branchCode }), transactionDate: { gte: start, lt: end }, reconcileStatus: { in: ["UNMATCHED", "PENDING_REVIEW"] } } }),
    prisma.inventoryBalance.count({ where: { quantity: { lt: 0 } } }),
    prisma.assetRecord.count({ where: { ...branchFilter, status: "IN_USE", usefulLifeMonths: { gt: 0 }, depreciationStartDate: { lte: end } } }),
    prisma.assetDepreciation.count({ where: { period, ...(branchCode === "ALL" ? {} : { asset: { branchCode } }) } }),
    prisma.accrualSchedule.count({ where: { period, status: "PLANNED", ...(branchCode === "ALL" ? {} : { accrual: { branchCode } }) } }),
    prisma.importBatch.count({ where: { status: "ERROR", createdAt: { gte: start, lt: end } } }),
  ]);
  return [
    { key: "draftVouchers", label: "Không còn phiếu thu/chi nháp", passed: draftVouchers === 0, count: draftVouchers },
    { key: "pendingOrders", label: "PO trong kỳ đã nhận hàng xong", passed: pendingOrders === 0, count: pendingOrders },
    { key: "unmatchedBankRows", label: "Sao kê đã đối soát", passed: unmatchedBankRows === 0, count: unmatchedBankRows },
    { key: "depreciation", label: "Đã chạy khấu hao", passed: assets === 0 || depreciationRuns >= assets, count: Math.max(assets - depreciationRuns, 0) },
    { key: "accruals", label: "Đã ghi nhận phân bổ kỳ", passed: pendingAccruals === 0, count: pendingAccruals },
    { key: "negativeStock", label: "Không có tồn kho âm", passed: negativeStock === 0, count: negativeStock },
    { key: "importErrors", label: "Không còn batch import lỗi", passed: importErrors === 0, count: importErrors },
  ];
}

/**
 * Mã các quỹ tiền mặt do thu ngân giữ, đọc thẳng từ danh mục nguồn tiền.
 *
 * Dùng lại đúng bộ nhận diện của màn "Thu chi ngày" (`filterCashierCashSources`) để hai màn
 * không ra hai danh sách quỹ khác nhau. Cửa hàng chưa khai quỹ nào là của thu ngân thì luật
 * đó trả về toàn bộ quỹ tiền mặt của cửa hàng — cố ý, để nơi chưa đặt tên theo quy ước không
 * bị sổ trắng.
 */
async function cashierCashSourceCodes(branchCode: string) {
  const sources = await prisma.masterDataItem.findMany({ where: { type: "MONEY_SOURCE", status: "ACTIVE" } });
  return filterCashierCashSources(sources, branchCode).map((source) => source.code);
}

export async function GET(request: Request) {
  try {
    const auth = requireMenuAccess(request, menuHref);
    if (!auth.ok) return auth.response;
    const { searchParams } = new URL(request.url);
    const period = normalizePeriod(searchParams.get("period")) || new Date().toISOString().slice(0, 7);
    const branchCode = requestedBranch(auth.session, cleanText(searchParams.get("branchCode")) || "ALL");
    // Tab Khóa sổ: kiểm tra nguồn tiền âm / lệch Sổ quỹ – Nguồn tiền trước khi khóa (khách
    // 13/11/2026). Gọi riêng vì báo cáo nguồn tiền mất vài giây — không gắn vào lượt tải sổ quỹ.
    if (searchParams.get("view") === "cash-check") {
      // Thu ngân chỉ được thấy quỹ của mình — bảng này liệt kê mọi nguồn tiền.
      if (isCashierRoleName(auth.session.role)) return NextResponse.json({ error: "Không có quyền xem đối chiếu nguồn tiền" }, { status: 403 });
      return NextResponse.json(await closeCashCheck(period, branchCode));
    }
    const { start, end } = periodBounds(period);
    const branchFilter = branchCode === "ALL" ? {} : { branchCode };
    // Bộ lọc chi tiết cho sổ quỹ. Kỳ kế toán vẫn là gốc (số dư đầu kỳ, khóa sổ, checklist)
    // nên khoảng ngày bị kẹp trong kỳ; chọn ngoài kỳ sẽ tự co về biên của kỳ.
    const requestedRangeStart = parseDayParam(searchParams.get("startDate"));
    const requestedRangeEnd = parseDayParam(searchParams.get("endDate"));
    const rangeStart = requestedRangeStart && requestedRangeStart > start
      ? (requestedRangeStart < end ? requestedRangeStart : new Date(end.getTime() - 86400000))
      : start;
    const rangeEndExclusive = (() => {
      if (!requestedRangeEnd) return end;
      const next = new Date(requestedRangeEnd.getTime() + 86400000);
      if (next > end) return end;
      return next < start ? start : next;
    })();
    // Một mã nguồn chi tiết, hoặc nhiều mã của một "Nguồn tiền tổng" nối bằng dấu phẩy.
    const cashbookSources = parseMoneySourceCodes(searchParams.get("moneySourceCode"));
    /**
     * Thu ngân chỉ được xem quỹ tiền mặt của thu ngân. Phải lọc ở API chứ không chỉ bó ô lọc
     * ngoài giao diện: gõ thẳng ?moneySourceCode=... vẫn đọc được số dư quỹ khác.
     */
    const cashierSourceCodes = isCashierRoleName(auth.session.role)
      ? await cashierCashSourceCodes(branchCode)
      : null;
    const scopedSources = cashierSourceCodes
      ? (cashbookSources.length ? cashbookSources.filter((code) => cashierSourceCodes.includes(code)) : cashierSourceCodes)
      : cashbookSources;
    // Thu ngân mà cửa hàng không có quỹ nào hợp lệ thì phải ra sổ TRỐNG, không được rơi về
    // nhánh "không lọc" như khi người dùng bình thường chưa chọn nguồn nào.
    const limitSources = Boolean(cashierSourceCodes) || scopedSources.length > 0;

    const [opening, vouchers, adjustments, accruals, accountingPeriod, checklist, moneyTransfers, expenseSummary] = await Promise.all([
      // Số dư đầu kỳ kế thừa từ số dư cuối kỳ trước; kế toán chỉ khai tay một lần ở kỳ gốc.
      cashOpeningBalance({ period, branchCode, moneySourceCodes: scopedSources, limitSources }),
      prisma.financialVoucher.findMany({ where: { ...branchFilter, voucherDate: { gte: start, lt: end }, status: "APPROVED" }, orderBy: { voucherDate: "asc" } }),
      // SỔ QUỸ chỉ nhận phiếu điều chỉnh THẬT SỰ chạm quỹ. Khoản chênh "khách trả thiếu" đẩy
      // vào chi phí từ bảng "Tiền về đủ chưa" không phải tiền ra khỏi quỹ — tiền về đã ghi
      // theo số thực nhận trên sao kê, trừ thêm một lần nữa là số dư tụt khống (khách chốt
      // 21/09/2026). Nó vẫn lên Tổng hợp chi phí và P&L qua bút toán Nợ 6428.
      // Xem lib/revenue-settlement-writeoff.ts.
      prisma.cashbookAdjustment.findMany({ where: { ...branchFilter, entryDate: { gte: start, lt: end }, ...CASH_MOVING_ADJUSTMENT_FILTER }, orderBy: { entryDate: "asc" } }),
      prisma.accrual.findMany({ where: { ...(branchCode === "ALL" ? {} : { branchCode }) }, include: { schedules: { orderBy: { period: "asc" } } }, orderBy: { createdAt: "desc" } }),
      prisma.accountingPeriod.findUnique({ where: { period_branchCode: { period, branchCode } } }),
      closingChecklist(period, branchCode),
      prisma.moneyTransfer.findMany({
        where: {
          // Phiếu điều tiền liên nhà hàng do cửa hàng bên kia lập vẫn phải hiện ở đây, vì
          // một vế của nó nằm trong sổ quỹ của cửa hàng đang xem.
          ...(branchCode === "ALL"
            ? {}
            : { AND: [{ OR: [{ branchCode }, { fromBranchCode: branchCode }, { toBranchCode: branchCode }] }] }),
          OR: [
            { status: "PENDING_REVIEW", transferDate: { gte: start, lt: end } },
            { status: "APPROVED", ...effectiveMoneyTransferDateFilter(start, end) },
            { status: "CANCELLED", transferDate: { gte: start, lt: end } },
          ],
        },
        include: { denominations: { orderBy: { denomination: "desc" } } },
        orderBy: [{ createdAt: "desc" }, { transferDate: "desc" }],
      }),
      // Tab "Tổng hợp chi phí": gom bút toán chi phí của cả kỳ theo nguồn phát sinh + hạng mục P&L.
      getExpenseSummary(period, branchCode),
    ]);

    const openingAmount = opening.total;
    // Luật dựng dòng sổ quỹ dùng chung với báo cáo đối chiếu Sổ quỹ – Nguồn tiền (lib/cashbook-entries.ts).
    const entries = buildCashbookEntries({ vouchers, adjustments, transfers: moneyTransfers, branchCode })
      .filter((entry) => !limitSources || scopedSources.includes(entry.moneySourceCode))
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()
        || new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    let runningBalance = openingAmount;
    // Chạy số dư từ đầu kỳ rồi mới cắt theo khoảng ngày, để dòng đầu tiên trong khoảng
    // vẫn nối đúng số dư luỹ kế chứ không bắt đầu lại từ số dư đầu kỳ.
    const periodCashbook = entries.map((entry) => {
      runningBalance += entry.receipt - entry.payment;
      return { ...entry, balance: runningBalance };
    });
    const beforeRange = periodCashbook.filter((entry) => entry.date < rangeStart);
    const cashbook = periodCashbook.filter((entry) => entry.date >= rangeStart && entry.date < rangeEndExclusive);
    const rangeOpeningAmount = beforeRange.length ? beforeRange[beforeRange.length - 1].balance : openingAmount;
    const rangeClosingBalance = cashbook.length ? cashbook[cashbook.length - 1].balance : rangeOpeningAmount;

    // Sổ quỹ đọc từ mới về cũ: xếp theo NGÀY chứng từ giảm dần. Trước đây xếp theo giờ tạo bản
    // ghi nên phiếu nhập/import sau lại nằm trên phiếu có ngày mới hơn, nhìn như sổ bị xáo trộn.
    // Đảo ngược đúng thứ tự tăng dần đã dùng để chạy số dư (ngày, rồi giờ tạo), nhờ vậy cột
    // "Số dư quỹ" đọc ngược từ trên xuống vẫn khớp với từng dòng phát sinh.
    const latestFirstCashbook = [...cashbook].reverse();

    // Phiếu điều tiền chỉ giữ lại khi có ít nhất một vế nằm ở quỹ của thu ngân: phiếu nộp tiền
    // của chính họ (quỹ thu ngân -> quỹ PKT/Cô) vì thế vẫn hiện, còn phiếu của quỹ khác thì không.
    const visibleMoneyTransfers = cashierSourceCodes
      ? moneyTransfers.filter((row) => cashierSourceCodes.includes(row.fromMoneySourceCode)
        || cashierSourceCodes.includes(row.toMoneySourceCode))
      : moneyTransfers;

    return NextResponse.json(scopePayloadByTab(auth.session, menuHref, { period, branchCode, openingAmount: rangeOpeningAmount, openingBasis: { anchorPeriod: opening.anchorPeriod, declaredThisPeriod: opening.declaredThisPeriod }, closingBalance: rangeClosingBalance, cashbook: latestFirstCashbook, accruals, moneyTransfers: visibleMoneyTransfers, accountingPeriod: accountingPeriod || { status: "OPEN" }, checklist, expenseSummary }));
  } catch (error) {
    const result = apiError(error);
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}

/**
 * Khoản mục + hạng mục P&L của phiếu điều chỉnh quỹ.
 *
 * Để trống cả hai = chỉ chỉnh số dư quỹ, không lên P&L (đúng cách hiểu cũ, phiếu đã ghi không
 * đổi). Khai thì phải khai mã có thật, và hạng mục phải đúng chiều: Chi (Giảm) chỉ nhận hạng
 * mục chi phí, Thu (Tăng) chỉ nhận thu nhập khác — khai ngược là khoản chênh đứng nhầm hẳn một
 * khối trên KQKD.
 */
const ADJUSTMENT_PNL_GROUPS: Record<string, { groups: string[]; label: string }> = {
  PAYMENT: { groups: ["OPEX", "COGS", "OTHER_EXPENSE"], label: "OPEX, Giá vốn hoặc Chi phí khác" },
  RECEIPT: { groups: ["OTHER_INCOME"], label: "Thu nhập khác" },
};

async function resolveAdjustmentCategory(entryType: string, categoryCode: string, pnlItemCode: string) {
  if (!categoryCode && !pnlItemCode) return { categoryCode: null, pnlItemCode: null };
  if (categoryCode) {
    const category = await prisma.masterDataItem.findFirst({
      where: { type: "REVENUE_EXPENSE_CATEGORY", code: categoryCode, status: "ACTIVE" },
    });
    if (!category) businessError(`Khoản mục thu/chi [${categoryCode}] không tồn tại hoặc đã ngưng`);
  }
  if (pnlItemCode) {
    const allowed = ADJUSTMENT_PNL_GROUPS[entryType];
    const pnlItem = await prisma.masterDataItem.findFirst({
      where: { type: "PNL_ITEM", code: pnlItemCode, status: "ACTIVE" },
    });
    if (!pnlItem) businessError(`Hạng mục P&L [${pnlItemCode}] không tồn tại hoặc đã ngưng`);
    const parentGroup = pnlItem!.subGroup
      ? (await prisma.masterDataItem.findFirst({ where: { type: "PNL_GROUP", code: pnlItem!.subGroup }, select: { group: true } }))?.group || ""
      : "";
    const group = (pnlItem!.group || parentGroup || "").toUpperCase();
    if (allowed && !allowed.groups.includes(group)) {
      businessError(`Điều chỉnh ${entryType === "PAYMENT" ? "Chi (Giảm)" : "Thu (Tăng)"} chỉ nhận hạng mục P&L thuộc nhóm ${allowed.label}`);
    }
  }
  return { categoryCode: categoryCode || null, pnlItemCode: pnlItemCode || null };
}

/**
 * Chạy lại quyết toán ví của MỘT phiếu theo doanh thu hiện tại — dùng chung cho nút trên từng
 * phiếu và nút chạy lại cả kỳ. `preview` chỉ trả bảng số, không ghi gì. Lỗi nghiệp vụ ném
 * businessError như mọi action khác.
 */
/** Các ngày doanh thu của dòng sao kê đã nối với phiếu quyết toán ví (cùng ví, có tiền về). */
async function walletSettlementDays(transfer: WalletSettlementTransfer) {
  const matches = await prisma.reconciliationMatch.findMany({
    where: { targetType: "WALLET_SETTLEMENT", targetId: transfer.id, deletedAt: null, bankTransaction: { deletedAt: null } },
    select: { bankTransaction: { select: { allocations: { select: { revenueDate: true, creditAmount: true, operationType: true, decreaseMoneySourceCode: true } } } } },
  });
  const days = matches.flatMap((match) => match.bankTransaction.allocations)
    .filter((line) => line.revenueDate && line.creditAmount > 0 && line.operationType !== "OTHER_RECEIPT"
      && (!line.decreaseMoneySourceCode || line.decreaseMoneySourceCode === transfer.fromMoneySourceCode))
    .map((line) => revenueDayKey(line.revenueDate as Date));
  return [...new Set(days)].sort();
}

async function rerunWalletSettlementTransfer(
  transfer: WalletSettlementTransfer,
  options: { preview: boolean; acknowledgeHighFee: boolean; session: DemoSession },
) {
  if (transfer.status !== "APPROVED") businessError(`Phiếu đang ở trạng thái ${transfer.status}, chỉ phiếu đã duyệt mới chạy lại được.`);
  /**
   * Phiếu của một lần tiền về gộp nhiều ngày doanh thu (import không ghi được một Ngày doanh
   * thu chung nên sourceReportDate trống). Không gom nhóm theo ngày như bên dưới được — tính
   * phí riêng từng ngày theo các dòng phân bổ của đúng dòng sao kê đã nối với phiếu.
   */
  const linkedMatch = await prisma.reconciliationMatch.findFirst({
    where: { targetType: "WALLET_SETTLEMENT", targetId: transfer.id, deletedAt: null, bankTransaction: { deletedAt: null } },
    include: { bankTransaction: { include: { allocations: { orderBy: { sourceRowNumber: "asc" } } } } },
  });
  const linkedLines = (linkedMatch?.bankTransaction.allocations || [])
    .filter((row) => row.creditAmount > 0 && row.revenueDate && row.operationType !== "OTHER_RECEIPT");
  const linkedDays = new Set(linkedLines.map((row) => revenueDayKey(row.revenueDate as Date)));

  /**
   * Luật chung của ví (lib/wallet-go-live.ts): tiền về cho doanh thu TRƯỚC ngày cửa hàng lên hệ
   * thống không ghi phí — hệ thống không có doanh thu kỳ đó để phí đi kèm. Mọi ngày doanh thu
   * của phiếu đều trước ngày lên hệ thống thì đưa phí (cả phần Grab) về 0, gross dòng sao kê =
   * tiền về. Phiếu trộn ngày trước/sau thì nhánh theo từng ngày bên dưới tự xử lý.
   */
  const voucherDays = linkedDays.size > 0
    ? [...linkedDays]
    : transfer.sourceReportDate ? [revenueDayKey(transfer.sourceReportDate)] : [];
  const goLiveDay = await branchGoLiveDay(transfer.branchCode);
  if (voucherDays.length > 0 && voucherDays.every((day) => isBeforeGoLive(day, goLiveDay))) {
    const feeBefore = Math.round(transfer.feeAmount);
    const dayLabels = voucherDays.sort().map((day) => new Date(`${day}T00:00:00Z`).toLocaleDateString("vi-VN", { timeZone: "UTC" }));
    const goLiveLabel = new Date(`${goLiveDay}T00:00:00Z`).toLocaleDateString("vi-VN", { timeZone: "UTC" });
    const allocationStale = linkedLines.some((row) => Math.round(row.grossAmount || 0) !== Math.round(row.creditAmount)
      || (row.grabExpenseAmount || 0) !== 0 || (row.cardFeeAmount || 0) !== 0);
    const plan = {
      totalAmount: Math.round(transfer.amount),
      currentGross: Math.round(transfer.amount) + feeBefore,
      nextGross: Math.round(transfer.amount),
      currentFee: feeBefore,
      nextFee: 0,
      grabTotal: 0,
      changes: [{ id: transfer.id, code: transfer.code, feeBefore, feeAfter: 0 }],
      changed: feeBefore !== 0 || allocationStale,
      reportDate: voucherDays[0],
      reportDateLabel: dayLabels.join(", "),
      walletCode: transfer.fromMoneySourceCode,
      note: `Doanh thu ${dayLabels.join(", ")} trước ngày lên hệ thống ${goLiveLabel} — không ghi phí ví.`,
    };
    if (options.preview) return plan;
    if (!plan.changed) businessError(`${plan.note} Phiếu đã đúng, không có gì để chạy lại.`);
    if (await isPeriodLocked(effectiveMoneyTransferDate(transfer), transfer.branchCode)) {
      businessError(`Phiếu ${transfer.code} thuộc kỳ đã khoá sổ, mở lại kỳ rồi mới chạy lại quyết toán được.`);
    }
    const updated = await prisma.$transaction(async (tx) => {
      for (const row of linkedLines) {
        await tx.bankStatementAllocation.update({
          where: { id: row.id },
          data: { grossAmount: Math.round(row.creditAmount), grabExpenseAmount: 0, cardFeeAmount: 0 },
        });
      }
      return tx.moneyTransfer.update({ where: { id: transfer.id }, data: walletFeeFields(transfer, 0, 0) });
    });
    const journalStatuses: Record<string, string> = {};
    const status = await repostWalletSettlementJournal(updated, options.session.name);
    if (status) journalStatuses[updated.code] = status;
    await writeAuditLog({
      session: options.session,
      module: menuHref,
      action: "RERUN_WALLET_SETTLEMENT",
      entityType: "MoneyTransfer",
      entityId: transfer.id,
      entityCode: transfer.code,
      branchCode: transfer.branchCode,
      message: plan.note,
      metadata: {
        reason: "BEFORE_GO_LIVE",
        goLiveDay,
        days: voucherDays,
        feeBefore,
        grabExpenseBefore: transfer.grabExpenseAmount,
        allocationsBefore: linkedLines.map((row) => ({ id: row.id, grossAmount: row.grossAmount, grabExpenseAmount: row.grabExpenseAmount, cardFeeAmount: row.cardFeeAmount })),
        journalStatuses,
      },
    });
    return { ...plan, updated: 1, journalStatuses };
  }
  if (linkedMatch && linkedLines.length > 0 && (linkedDays.size > 1 || !transfer.sourceReportDate)) {
    const bank = linkedMatch.bankTransaction;
    const computed = await computeWalletGrossByDay({
      branchCode: transfer.branchCode,
      walletCode: transfer.fromMoneySourceCode,
      lines: linkedLines.map((row) => ({ revenueDate: row.revenueDate as Date, netAmount: row.creditAmount, grossAmount: row.grossAmount })),
      excludeBankTransactionId: bank.id,
    });
    if (!computed.ok) businessError(computed.reason);
    const byDay = computed.ok ? computed.plan : null;
    if (!byDay) businessError("Không dựng được phương án chạy lại.");

    const feeBefore = Math.round(transfer.feeAmount);
    const nextFee = byDay.totalFee;
    const grabAfter = computed.isGrab ? nextFee : 0;
    const allocationStale = linkedLines.some((row, index) => Math.round(row.grossAmount || 0) !== byDay.lineGross[index]);
    const changed = nextFee !== feeBefore || allocationStale;
    const dayLabels = byDay.days.map((row) => new Date(`${row.day}T00:00:00Z`).toLocaleDateString("vi-VN", { timeZone: "UTC" }));
    const plan = {
      totalAmount: Math.round(transfer.amount),
      currentGross: Math.round(transfer.amount) + feeBefore,
      nextGross: Math.round(transfer.amount) + nextFee,
      currentFee: feeBefore,
      nextFee,
      grabTotal: grabAfter,
      changes: [{ id: transfer.id, code: transfer.code, feeBefore, feeAfter: nextFee }],
      changed,
      days: byDay.days,
    };
    const feeCheck = nextFee > 0
      ? checkWalletFeeRate(computed.isGrab ? "GRAB" : "CARD_WALLET", byDay.totalGross, byDay.totalNet)
      : null;
    const highFeeMessage = feeCheck && !feeCheck.ok ? walletFeeRateMessage(feeCheck, byDay.totalGross, byDay.totalNet) : null;

    if (options.preview) {
      return ({
        ...plan,
        reportDate: byDay.days[0].day,
        reportDateLabel: dayLabels.join(", "),
        walletCode: transfer.fromMoneySourceCode,
        walletLabel: computed.walletLabel,
        highFeeMessage,
      });
    }
    if (!changed) businessError("Phiếu đang khớp đúng doanh thu hiện tại, không có gì để chạy lại.");
    if (highFeeMessage && !options.acknowledgeHighFee) {
      businessError(`${highFeeMessage} Nếu số này đúng, xác nhận lại để ghi nhận.`);
    }
    if (await isPeriodLocked(effectiveMoneyTransferDate(transfer), transfer.branchCode)) {
      businessError(`Phiếu ${transfer.code} thuộc kỳ đã khoá sổ, mở lại kỳ rồi mới chạy lại quyết toán được.`);
    }
    if (nextFee - grabAfter > 0 && !transfer.feeCategoryCode && !(await assertWalletCardFeeCategory())) {
      businessError(`Thiếu khoản mục ${WALLET_CARD_FEE_CATEGORY_CODE} trong danh mục Thu/Chi, khai trước rồi chạy lại quyết toán.`);
    }

    const updated = await prisma.$transaction(async (tx) => {
      for (const [index, row] of linkedLines.entries()) {
        const fee = byDay.lineGross[index] - Math.round(row.creditAmount);
        await tx.bankStatementAllocation.update({
          where: { id: row.id },
          data: {
            grossAmount: byDay.lineGross[index],
            grabExpenseAmount: computed.isGrab ? fee : 0,
            cardFeeAmount: computed.isGrab ? 0 : fee,
          },
        });
      }
      return tx.moneyTransfer.update({
        where: { id: transfer.id },
        data: walletFeeFields(transfer, nextFee, grabAfter),
      });
    });
    const journalStatuses: Record<string, string> = {};
    const status = await repostWalletSettlementJournal(updated, options.session.name);
    if (status) journalStatuses[updated.code] = status;

    await writeAuditLog({
      session: options.session,
      module: menuHref,
      action: "RERUN_WALLET_SETTLEMENT",
      entityType: "MoneyTransfer",
      entityId: transfer.id,
      entityCode: transfer.code,
      branchCode: transfer.branchCode,
      message: `Chạy lại quyết toán ${computed.walletLabel} theo từng ngày doanh thu ${dayLabels.join(", ")}`,
      metadata: {
        bankTransactionCode: bank.transactionCode,
        days: byDay.days,
        grossBefore: plan.currentGross,
        grossAfter: plan.nextGross,
        feeBefore,
        feeAfter: nextFee,
        journalStatuses,
      },
    });
    return ({
      ...plan,
      reportDate: byDay.days[0].day,
      reportDateLabel: dayLabels.join(", "),
      walletLabel: computed.walletLabel,
      updated: 1,
      journalStatuses,
    });
  }

  // Ngày doanh thu thật là ngày của dòng phân bổ sao kê đã nối; Ngày doanh thu ghi trên phiếu có
  // khi lệch (QTVI-2609-NME-00018 ghi 10/09, sao kê là doanh thu 09/09 — khách báo 15/11/2026).
  if (linkedDays.size !== 1 && !transfer.sourceReportDate) businessError("Phiếu này không ghi Ngày doanh thu và chưa nối dòng sao kê nào, nên không biết lấy doanh thu ngày nào để tính lại. Cần sửa tay theo sao kê.");
  const reportDay = linkedDays.size === 1 ? [...linkedDays][0] : revenueDayKey(transfer.sourceReportDate as Date);
  const dayRange = {
    gte: new Date(`${reportDay}T00:00:00.000Z`),
    lt: new Date(new Date(`${reportDay}T00:00:00.000Z`).getTime() + 2 * 86_400_000),
  };
  // Quét rộng hơn một ngày rồi lọc bằng revenueDayKey: dòng doanh thu cũ lưu nửa đêm giờ
  // máy chủ (17:00Z hôm trước) nên so thẳng mốc UTC sẽ bỏ sót đúng những ngày cũ nhất.
  const [groupRows, revenueRows] = await Promise.all([
    prisma.moneyTransfer.findMany({
      where: {
        transferPurpose: "WALLET_SETTLEMENT",
        status: "APPROVED",
        deletedAt: null,
        branchCode: transfer.branchCode,
        fromMoneySourceCode: transfer.fromMoneySourceCode,
        // Quét rộng ±3 ngày: nhóm chốt lại theo ngày của dòng sao kê bên dưới, không theo ô ngày trên phiếu.
        sourceReportDate: { gte: new Date(dayRange.gte.getTime() - 3 * 86_400_000), lt: new Date(dayRange.lt.getTime() + 2 * 86_400_000) },
      },
      orderBy: { code: "asc" },
    }),
    prisma.revenueImportRow.findMany({
      where: {
        deletedAt: null,
        branchCode: transfer.branchCode,
        paymentMethod: transfer.fromMoneySourceCode,
        saleDate: { gte: new Date(dayRange.gte.getTime() - 86_400_000), lt: dayRange.lt },
      },
      select: { saleDate: true, branchCode: true, netAmount: true },
    }),
  ]);
  /**
   * Nhóm = các phiếu cùng ví có doanh thu đúng ngày này. Ngày của mỗi phiếu lấy theo dòng phân bổ
   * sao kê đã nối (một ngày), không có mới dùng Ngày doanh thu trên phiếu; phiếu nối dòng gộp
   * nhiều ngày bị loại — nó đi nhánh theo từng ngày, phần của nó đã trừ qua "claimedElsewhere".
   * Trước đây gom theo ô ngày trên phiếu nên QTVI-2610-NME-00014 (Momo 09–11/10, ghi ngày 12/10)
   * lọt vào nhóm 12/10 → tiền về 71,4tr > doanh thu 19tr, phiếu 00013 không chạy lại được.
   */
  const candidateMatches = await prisma.reconciliationMatch.findMany({
    where: { targetType: "WALLET_SETTLEMENT", targetId: { in: groupRows.map((row) => row.id) }, deletedAt: null, bankTransaction: { deletedAt: null } },
    select: { targetId: true, bankTransaction: { select: { allocations: { select: { revenueDate: true, creditAmount: true, operationType: true } } } } },
  });
  const linkedDaysOf = new Map<string, Set<string>>();
  for (const match of candidateMatches) {
    const days = linkedDaysOf.get(match.targetId) || new Set<string>();
    for (const line of match.bankTransaction.allocations) {
      if (line.creditAmount > 0 && line.revenueDate && line.operationType !== "OTHER_RECEIPT") days.add(revenueDayKey(line.revenueDate));
    }
    linkedDaysOf.set(match.targetId, days);
  }
  const group = groupRows.filter((row) => {
    const days = linkedDaysOf.get(row.id);
    if (days && days.size > 0) return days.size === 1 && days.has(reportDay);
    return Boolean(row.sourceReportDate) && revenueDayKey(row.sourceReportDate as Date) === reportDay;
  });
  if (!group.some((row) => row.id === transfer.id)) group.push(transfer as (typeof groupRows)[number]);
  const dayRevenue = pickRevenueRowsOfDay(revenueRows, reportDay, transfer.branchCode)
    .reduce((sum, row) => sum + row.netAmount, 0);
  /**
   * Doanh thu ngày này đã được dòng sao kê KHÁC nhận (phiếu tiền về gộp nhiều ngày, sourceReportDate
   * mang ngày khác): trừ ra trước khi chia cho nhóm phiếu. Thiếu bước này thì QTVI-2609-NME-00052
   * (tiền về lẻ 364.791 đ ngày 19/09) ôm lại cả 63,26 triệu doanh thu đã nằm trong phiếu gộp
   * QTVI-2609-NME-00048 -> phí 62,9 triệu, P&L quẹt thẻ tháng 9 Nam Mê vọt (khách báo 20/10/2026).
   */
  const groupMatches = await prisma.reconciliationMatch.findMany({
    where: { targetType: "WALLET_SETTLEMENT", targetId: { in: group.map((row) => row.id) }, deletedAt: null },
    select: { bankTransactionId: true },
  });
  const claimedRows = await prisma.bankStatementAllocation.findMany({
    where: {
      revenueDate: { gte: new Date(dayRange.gte.getTime() - 86_400_000), lt: dayRange.lt },
      decreaseMoneySourceCode: transfer.fromMoneySourceCode,
      OR: [{ operationType: null }, { operationType: { not: "OTHER_RECEIPT" } }],
      bankTransactionId: { notIn: groupMatches.map((match) => match.bankTransactionId) },
      bankTransaction: { deletedAt: null, branchCode: transfer.branchCode },
    },
    select: { revenueDate: true, grossAmount: true, creditAmount: true },
  });
  // Dòng tách ngày chưa tính gross (phiếu "chưa có doanh thu ví") vẫn đã nhận ít nhất số tiền về
  // của nó: bỏ qua thì QTVI-2610-NME-00045 (về lẻ 1,5tr ngày 19/10) ôm luôn 36,57tr đã nằm trong
  // dòng gộp 25FH4 → phí 37,4tr (khách báo 14/11/2026).
  const claimedElsewhere = Math.round(claimedRows
    .filter((row) => row.revenueDate && revenueDayKey(row.revenueDate) === reportDay)
    .reduce((sum, row) => sum + claimedGrossOf(row), 0));
  const groupAmount = group.reduce((sum, row) => sum + Math.round(row.amount), 0);
  // Phần còn lại không đủ cho số tiền về của nhóm = tiền về thêm ngoài doanh thu đã nhận: phí 0.
  const currentRevenue = claimedElsewhere > 0 ? Math.max(dayRevenue - claimedElsewhere, groupAmount) : dayRevenue;

  const walletSource = await prisma.masterDataItem.findFirst({
    where: { type: "MONEY_SOURCE", code: transfer.fromMoneySourceCode },
  });
  const walletLabel = walletSource ? moneySourceDisplayName(walletSource) : transfer.fromMoneySourceCode;
  const isGrabWallet = isGrabMoneySource(transfer.fromMoneySourceCode, walletSource?.name);
  const planned = planWalletSettlementRerun({ vouchers: group, currentRevenue, walletLabel, wholeFeeIsGrab: isGrabWallet });
  if (!planned.ok) businessError(planned.reason);
  // Ví Grab còn phần phí đang nằm ở quẹt thẻ thì vẫn là "có thay đổi" dù tổng phí giữ nguyên.
  const plan = planned.ok
    ? { ...planned.plan, changed: planned.plan.changed || (isGrabWallet && group.some((row) => Math.round(row.grabExpenseAmount || 0) !== Math.round(row.feeAmount))) }
    : null;
  if (!plan) businessError("Không dựng được phương án chạy lại.");

  // Phí vượt trần: cùng luật với form lập phiếu — vẫn cho ghi nhưng người dùng phải nhìn
  // số rồi chủ động xác nhận, vì có ví thu phí cao thật.
  const feeCheck = plan.nextFee > 0
    ? checkWalletFeeRate(
      walletRevenueBucket({ code: transfer.fromMoneySourceCode, name: walletSource?.name || "" }),
      plan.nextGross,
      plan.totalAmount,
    )
    : null;
  const highFeeMessage = feeCheck && !feeCheck.ok
    ? walletFeeRateMessage(feeCheck, plan.nextGross, plan.totalAmount)
    : null;

  if (options.preview) {
    return ({
      ...plan,
      reportDate: reportDay,
      walletCode: transfer.fromMoneySourceCode,
      walletLabel,
      highFeeMessage,
    });
  }
  if (!plan.changed) businessError("Phiếu đang khớp đúng doanh thu hiện tại, không có gì để chạy lại.");
  if (highFeeMessage && !options.acknowledgeHighFee) {
    businessError(`${highFeeMessage} Nếu số này đúng, xác nhận lại để ghi nhận.`);
  }

  // Phiếu nằm trong kỳ đã khoá thì không được sửa số — luật chung của mọi chứng từ.
  for (const row of group) {
    if (await isPeriodLocked(effectiveMoneyTransferDate(row), row.branchCode)) {
      businessError(`Phiếu ${row.code} thuộc kỳ đã khoá sổ, mở lại kỳ rồi mới chạy lại quyết toán được.`);
    }
  }
  // Phí quẹt thẻ phải có khoản mục chi để lên đúng dòng P&L; phiếu cũ chưa gắn thì gắn
  // khoản mục chuẩn, thiếu khoản mục này trong danh mục thì báo để khai trước.
  const needsFeeCategory = plan.changes.some((change) => {
    const row = group.find((item) => item.id === change.id);
    return !isGrabWallet && change.feeAfter > (row?.grabExpenseAmount || 0) && !row?.feeCategoryCode;
  });
  if (needsFeeCategory && !(await assertWalletCardFeeCategory())) {
    businessError(`Thiếu khoản mục ${WALLET_CARD_FEE_CATEGORY_CODE} trong danh mục Thu/Chi, khai trước rồi chạy lại quyết toán.`);
  }

  const updatedRows = [];
  const journalStatuses: Record<string, string> = {};
  for (const change of plan.changes) {
    const row = group.find((item) => item.id === change.id);
    // Ví Grab: phiếu cũ để phần chênh ngoài hoa hồng thành phí quẹt thẻ (QTVI-2609-NME-00033) —
    // chạy lại thì chuyển hết sang Grab dù tổng phí không đổi.
    const grabAfter = isGrabWallet ? change.feeAfter : row?.grabExpenseAmount || 0;
    if (!row || (change.feeAfter === change.feeBefore && Math.round(row.grabExpenseAmount || 0) === Math.round(Math.min(grabAfter, change.feeAfter)))) continue;
    const updated = await prisma.moneyTransfer.update({
      where: { id: row.id },
      data: walletFeeFields(row, change.feeAfter, grabAfter),
    });
    updatedRows.push(updated);
    // Dòng phân bổ của sao kê nối với phiếu (một dòng ngày doanh thu) mang gross/phí mới: phiếu gộp
    // nhiều ngày khác chạy lại sau mới trừ đúng phần ngày này đã nhận (ca 00052 / 00048, 20/10/2026).
    const match = await prisma.reconciliationMatch.findFirst({
      where: { targetType: "WALLET_SETTLEMENT", targetId: row.id, deletedAt: null, bankTransaction: { deletedAt: null } },
      include: { bankTransaction: { include: { allocations: true } } },
    });
    const ownLines = (match?.bankTransaction.allocations || [])
      .filter((line) => line.creditAmount > 0 && line.revenueDate && line.operationType !== "OTHER_RECEIPT");
    if (ownLines.length === 1) {
      const grab = Math.round(updated.grabExpenseAmount || 0);
      await prisma.bankStatementAllocation.update({
        where: { id: ownLines[0].id },
        data: { grossAmount: Math.round(ownLines[0].creditAmount) + change.feeAfter, grabExpenseAmount: grab, cardFeeAmount: change.feeAfter - grab },
      });
    }
    const status = await repostWalletSettlementJournal(updated, options.session.name);
    if (status) journalStatuses[updated.code] = status;
  }

  await writeAuditLog({
    session: options.session,
    module: menuHref,
    action: "RERUN_WALLET_SETTLEMENT",
    entityType: "MoneyTransfer",
    entityId: transfer.id,
    entityCode: transfer.code,
    branchCode: transfer.branchCode,
    message: `Chạy lại quyết toán ${walletLabel} ngày doanh thu ${reportDay}`,
    metadata: {
      reportDate: reportDay,
      walletCode: transfer.fromMoneySourceCode,
      grossBefore: plan.currentGross,
      grossAfter: plan.nextGross,
      feeBefore: plan.currentFee,
      feeAfter: plan.nextFee,
      vouchers: plan.changes,
      journalStatuses,
    },
  });
  return ({
    ...plan,
    reportDate: reportDay,
    walletLabel,
    updated: updatedRows.length,
    journalStatuses,
  });
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const action = cleanText(body.action);

    if (action === "UPDATE_PENDING_CASH_DEPOSIT") {
      const auth = requireMenuAction(request, menuHref, "edit");
      if (!auth.ok) return auth.response;

      const id = cleanText(body.id);
      const current = await prisma.moneyTransfer.findUnique({
        where: { id },
        include: { denominations: { orderBy: { denomination: "desc" } } },
      });
      if (!current) businessError("Không tìm thấy phiếu nộp tiền.");
      assertBranchAccess(auth.session, current.branchCode);
      if (current.transferPurpose !== "CASH_DEPOSIT") businessError("Chỉ phiếu nộp tiền trong ngày mới được sửa tại đây.");
      if (current.status !== "PENDING_REVIEW") businessError("Chỉ được sửa phiếu đang chờ duyệt.");
      if (await isPeriodLocked(current.transferDate, current.branchCode)) businessError("Kỳ kế toán đã khóa, không thể sửa phiếu.");

      const depositTargetType = normalizeCashDepositTarget(body.depositTargetType);
      const fromMoneySourceCode = cleanText(body.fromMoneySourceCode);
      const toMoneySourceCode = cleanText(body.toMoneySourceCode);
      if (!fromMoneySourceCode || !toMoneySourceCode) businessError("Nguồn tiền đi và nguồn tiền nhận là bắt buộc.");
      if (fromMoneySourceCode === toMoneySourceCode) businessError("Nguồn tiền đi và nguồn tiền nhận không được trùng nhau.");

      const [fromMoneySource, toMoneySource] = await Promise.all([
        prisma.masterDataItem.findFirst({ where: { type: "MONEY_SOURCE", code: fromMoneySourceCode, status: "ACTIVE" } }),
        prisma.masterDataItem.findFirst({ where: { type: "MONEY_SOURCE", code: toMoneySourceCode, status: "ACTIVE" } }),
      ]);
      if (!fromMoneySource || !moneySourceMatchesBranch(fromMoneySource, current.branchCode)) businessError(`Nguồn tiền đi [${fromMoneySourceCode}] không tồn tại hoặc không thuộc cửa hàng của phiếu.`);
      if (!toMoneySource || !moneySourceMatchesBranch(toMoneySource, current.branchCode)) businessError(`Nguồn tiền nhận [${toMoneySourceCode}] không tồn tại hoặc không thuộc cửa hàng của phiếu.`);
      if (normalizeMoneySourceGroup(fromMoneySource.group) !== "CASH") businessError("Nguồn tiền đi của phiếu nộp tiền bắt buộc là tiền mặt.");
      if (normalizeMoneySourceGroup(toMoneySource.group) !== "CASH") {
        businessError("Nguồn tiền nhận của phiếu nộp tiền phải là một nguồn tiền mặt. Nộp tiền mặt vào ngân hàng thì dùng phiếu Điều tiền nội bộ.");
      }

      const denominationRows: CashDepositDenominationInput[] = Array.isArray(body.denominations) ? body.denominations : [];
      const denominations: CashDepositDenominationRow[] = denominationRows
        .map((row) => {
          const denomination = Math.floor(toNumber(row?.denomination));
          const quantity = Math.floor(toNumber(row?.quantity));
          return { denomination, quantity, amount: denomination * quantity, note: cleanText(row?.note) || null };
        })
        .filter((row) => row.denomination > 0 && row.quantity > 0);
      if (current.amount > 0 && denominations.length === 0) businessError("Bảng kê mệnh giá là bắt buộc khi có tiền thực nộp.");
      if (denominations.some((row) => !cashDepositDenominations.includes(row.denomination))) businessError("Bảng kê có mệnh giá không hợp lệ.");
      const denominationTotal = denominations.reduce((sum, row) => sum + row.amount, 0);
      if (denominationTotal !== current.amount) businessError(`Tổng bảng kê phải giữ nguyên ${current.amount.toLocaleString("vi-VN")} đ.`);

      const reportDateCode = (current.sourceReportDate || current.transferDate).toISOString().slice(0, 10);
      const sourceShift = normalizeCashDepositShift(current.sourceShift);
      const { start, end } = dayBounds(current.sourceReportDate || current.transferDate);
      // Trùng xét theo từng quỹ tiền mặt, giống lúc tạo mới: nhiều quỹ trong một ngày là
      // chuyện bình thường, chỉ cấm hai phiếu cùng nộp một quỹ về cùng một nơi nhận.
      const duplicate = await prisma.moneyTransfer.findFirst({
        where: {
          id: { not: current.id },
          branchCode: current.branchCode,
          transferPurpose: "CASH_DEPOSIT",
          depositTargetType,
          sourceShift,
          fromMoneySourceCode,
          sourceReportDate: { gte: start, lt: end },
          status: { in: ["PENDING_REVIEW", "APPROVED"] },
        },
      });
      if (duplicate) {
        businessError(`Ngày/ca này đã có phiếu ${cashDepositTargetLabels[depositTargetType]} khác từ nguồn ${fromMoneySource.name || fromMoneySourceCode} (${duplicate.code}).`);
      }

      const description = `${cashDepositTargetLabels[depositTargetType]} ngày ${reportDateCode} (${sourceShift}) từ ${fromMoneySource.name || fromMoneySourceCode}${current.feeAmount !== 0 ? ` - chi phí làm tròn ${current.feeAmount.toLocaleString("vi-VN")} đ` : ""}`;
      const result = await prisma.$transaction(async (tx) => {
        // Điều kiện status trong updateMany ngăn ghi đè nếu Admin vừa duyệt trong lúc form đang mở.
        const updated = await tx.moneyTransfer.updateMany({
          where: { id: current.id, status: "PENDING_REVIEW" },
          data: {
            fromMoneySourceCode,
            toMoneySourceCode,
            depositTargetType,
            externalRef: `NOPT-${reportDateCode}-${current.branchCode}-${sourceShift}-${depositTargetType}-${fromMoneySourceCode}`,
            description,
          },
        });
        if (updated.count !== 1) businessError("Phiếu đã được duyệt hoặc không còn ở trạng thái chờ duyệt.");
        await tx.moneyTransferDenomination.deleteMany({ where: { moneyTransferId: current.id } });
        if (denominations.length > 0) {
          await tx.moneyTransferDenomination.createMany({
            data: denominations.map((row) => ({ ...row, moneyTransferId: current.id })),
          });
        }
        return tx.moneyTransfer.findUniqueOrThrow({
          where: { id: current.id },
          include: { denominations: { orderBy: { denomination: "desc" } } },
        });
      });

      await writeAuditLog({
        session: auth.session,
        module: "FINANCE_OPERATIONS",
        action: "UPDATE_PENDING_CASH_DEPOSIT",
        entityType: "MoneyTransfer",
        entityId: result.id,
        entityCode: result.code,
        branchCode: result.branchCode,
        metadata: {
          before: { fromMoneySourceCode: current.fromMoneySourceCode, toMoneySourceCode: current.toMoneySourceCode, depositTargetType: current.depositTargetType, denominations: current.denominations },
          after: { fromMoneySourceCode, toMoneySourceCode, depositTargetType, denominations },
          lockedAmounts: { amount: current.amount, feeAmount: current.feeAmount, clearedAmount: current.amount + current.feeAmount },
        },
      });
      return NextResponse.json(result);
    }

    if (action === "UPDATE_PENDING_INTERNAL_TRANSFER") {
      const auth = requireMenuAction(request, menuHref, "edit");
      if (!auth.ok) return auth.response;

      const id = cleanText(body.id);
      const current = await prisma.moneyTransfer.findUnique({ where: { id } });
      if (!current || current.deletedAt) businessError("Không tìm thấy phiếu điều tiền nội bộ.");
      assertBranchAccess(auth.session, current.branchCode);
      if (!current.code.startsWith("CTNB")) businessError("Chỉ phiếu điều tiền nội bộ CTNB mới được sửa tại đây.");
      if (current.status !== "PENDING_REVIEW") businessError("Chỉ được sửa phiếu đang chờ duyệt.");

      const transferDate = parseImportDate(cleanText(body.transferDate));
      const fromMoneySourceCode = cleanText(body.fromMoneySourceCode);
      const toMoneySourceCode = cleanText(body.toMoneySourceCode);
      const amount = toNumber(body.amount);
      const description = cleanText(body.description);
      const externalRef = cleanText(body.externalRef) || null;
      if (!transferDate) businessError("Ngày điều tiền không hợp lệ.");
      if (!fromMoneySourceCode || !toMoneySourceCode) businessError("Nguồn tiền đi và nguồn tiền nhận là bắt buộc.");
      if (fromMoneySourceCode === toMoneySourceCode) businessError("Nguồn tiền đi và nguồn tiền nhận không được trùng nhau.");
      if (!(amount > 0)) businessError("Số tiền điều chuyển phải lớn hơn 0.");
      if (!description) businessError("Diễn giải là bắt buộc.");

      const [fromMoneySource, toMoneySource] = await Promise.all([
        prisma.masterDataItem.findFirst({ where: { type: "MONEY_SOURCE", code: fromMoneySourceCode, deletedAt: null } }),
        prisma.masterDataItem.findFirst({ where: { type: "MONEY_SOURCE", code: toMoneySourceCode, deletedAt: null } }),
      ]);
      if (!fromMoneySource) businessError(`Nguồn tiền đi [${fromMoneySourceCode}] không hợp lệ.`);
      if (!toMoneySource) businessError(`Nguồn tiền nhận [${toMoneySourceCode}] không hợp lệ.`);
      // Nguồn dùng chung (không khai cửa hàng) coi như thuộc cửa hàng của phiếu; nguồn của
      // cửa hàng khác biến phiếu thành điều tiền liên nhà hàng chứ không còn là lỗi.
      const fromBranchCode = (fromMoneySource.branch || "").trim().toUpperCase() || current.branchCode;
      const toBranchCode = (toMoneySource.branch || "").trim().toUpperCase() || current.branchCode;
      const editedBranches = [...new Set([
        current.branchCode,
        fromBranchCode === "ALL" ? current.branchCode : fromBranchCode,
        toBranchCode === "ALL" ? current.branchCode : toBranchCode,
      ])];
      if (!editedBranches.includes(current.branchCode)) {
        businessError(`Phiếu thuộc cửa hàng ${current.branchCode} nên ít nhất một nguồn tiền phải là nguồn của cửa hàng này.`);
      }
      for (const branch of editedBranches) {
        assertBranchAccess(auth.session, branch);
        if (await isPeriodLocked(current.transferDate, branch) || await isPeriodLocked(transferDate, branch)) {
          businessError(`Kỳ kế toán của ${branch} ở ngày cũ hoặc ngày mới đã khóa, không thể sửa phiếu.`);
        }
      }

      const updated = await prisma.moneyTransfer.updateMany({
        where: { id, status: "PENDING_REVIEW", deletedAt: null },
        data: {
          transferDate,
          fromMoneySourceCode,
          toMoneySourceCode,
          fromBranchCode: fromBranchCode === "ALL" ? current.branchCode : fromBranchCode,
          toBranchCode: toBranchCode === "ALL" ? current.branchCode : toBranchCode,
          amount,
          description,
          externalRef,
        },
      });
      if (updated.count !== 1) businessError("Phiếu đã được xử lý bởi yêu cầu khác.");
      const result = await prisma.moneyTransfer.findUniqueOrThrow({ where: { id } });
      await writeAuditLog({
        session: auth.session,
        module: "FINANCE_OPERATIONS",
        action: "UPDATE_PENDING_INTERNAL_TRANSFER",
        entityType: "MoneyTransfer",
        entityId: result.id,
        entityCode: result.code,
        branchCode: result.branchCode,
        metadata: {
          before: { transferDate: current.transferDate, fromMoneySourceCode: current.fromMoneySourceCode, toMoneySourceCode: current.toMoneySourceCode, fromBranchCode: current.fromBranchCode, toBranchCode: current.toBranchCode, amount: current.amount, description: current.description, externalRef: current.externalRef },
          after: { transferDate, fromMoneySourceCode, toMoneySourceCode, fromBranchCode: result.fromBranchCode, toBranchCode: result.toBranchCode, amount, description, externalRef },
        },
      });
      return NextResponse.json(result);
    }

    if (action === "APPROVE_CASH_DEPOSIT_TRANSFERS") {
      const auth = requireMenuAction(request, menuHref, "approve");
      if (!auth.ok) return auth.response;
      const ids: string[] = [...new Set<string>(
        (Array.isArray(body.ids) ? body.ids : [])
          .map((value: unknown) => cleanText(value))
          .filter((value: string) => Boolean(value)),
      )];
      if (ids.length === 0) businessError("Vui lòng chọn ít nhất một phiếu nộp tiền.");
      if (ids.length > 100) businessError("Mỗi lần chỉ được duyệt tối đa 100 phiếu.");
      /**
       * Ngày kế toán điền lúc duyệt = NGÀY GHI SỔ của cả lô phiếu (khách chốt lại 21/10/2026 — xem
       * lib/money-transfer-date.ts): sổ quỹ nguồn nộp trừ và nguồn nhận cộng đúng ngày này.
       */
      const requestedActualDate = parseImportDate(cleanText(body.actualTransferDate));
      if (!requestedActualDate) businessError("Ngày nộp tiền là bắt buộc — sổ quỹ trừ / cộng theo ngày này.");

      const transfers = await prisma.moneyTransfer.findMany({ where: { id: { in: ids }, deletedAt: null } });
      if (transfers.length !== ids.length) businessError("Có phiếu không tồn tại hoặc đã bị xóa.");
      const sourceCodes = [...new Set(transfers.flatMap((transfer) => [transfer.fromMoneySourceCode, transfer.toMoneySourceCode]))];
      const sources = await prisma.masterDataItem.findMany({ where: { type: "MONEY_SOURCE", code: { in: sourceCodes }, deletedAt: null } });
      const sourceByCode = new Map(sources.map((source) => [source.code, source]));
      for (const transfer of transfers) {
        assertBranchAccess(auth.session, transfer.branchCode);
        if (transfer.transferPurpose !== "CASH_DEPOSIT") businessError(`Phiếu ${transfer.code} không phải phiếu nộp tiền mặt.`);
        if (transfer.status !== "PENDING_REVIEW") businessError(`Phiếu ${transfer.code} không còn chờ duyệt.`);
        if (transfer.fromMoneySourceCode === transfer.toMoneySourceCode) businessError(`Phiếu ${transfer.code} có nguồn đi và nguồn nhận trùng nhau.`);
        // Khoá sổ xét theo ngày GHI SỔ, tức ngày kế toán điền.
        if (await isPeriodLocked(requestedActualDate, transfer.branchCode)) businessError(`Kỳ kế toán của ngày nộp tiền (phiếu ${transfer.code}) đã khóa.`);
        const fromMoneySource = sourceByCode.get(transfer.fromMoneySourceCode);
        const toMoneySource = sourceByCode.get(transfer.toMoneySourceCode);
        if (!fromMoneySource || !moneySourceMatchesBranch(fromMoneySource, transfer.branchCode) || normalizeMoneySourceGroup(fromMoneySource.group) !== "CASH") {
          businessError(`Nguồn tiền đi của phiếu ${transfer.code} không còn là nguồn tiền mặt hợp lệ.`);
        }
        if (!toMoneySource || !moneySourceMatchesBranch(toMoneySource, transfer.branchCode)) businessError(`Nguồn tiền nhận của phiếu ${transfer.code} không còn hợp lệ.`);
      }

      const approvedAt = new Date();
      const results = await prismaRaw.$transaction(async (tx) => {
        let updatedCount = 0;
        for (const transfer of transfers) {
          const updated = await tx.moneyTransfer.updateMany({
            where: { id: transfer.id, status: "PENDING_REVIEW", transferPurpose: "CASH_DEPOSIT", deletedAt: null },
            data: {
              status: "APPROVED",
              actualTransferDate: requestedActualDate,
              approvedAt,
              approvedBy: auth.session.name,
            },
          });
          updatedCount += updated.count;
        }
        if (updatedCount !== ids.length) businessError("Một hoặc nhiều phiếu vừa được người khác xử lý; chưa phiếu nào được duyệt.");
        return tx.moneyTransfer.findMany({ where: { id: { in: ids } } });
      });
      for (const result of results) {
        await writeAuditLog({
          session: auth.session,
          module: "FINANCE_OPERATIONS",
          action: "APPROVE_CASH_DEPOSIT_TRANSFER",
          entityType: "MoneyTransfer",
          entityId: result.id,
          entityCode: result.code,
          branchCode: result.branchCode,
          metadata: { statusBefore: "PENDING_REVIEW", statusAfter: "APPROVED", actualTransferDate: result.actualTransferDate, approvedAt, amount: result.amount },
        });
      }
      return NextResponse.json({ count: results.length, actualTransferDate: requestedActualDate, transfers: results });
    }

    if (action === "APPROVE_TRANSFER") {
      const auth = requireMenuAction(request, menuHref, "approve");
      if (!auth.ok) return auth.response;
      const id = cleanText(body.id);
      const transfer = await prisma.moneyTransfer.findUnique({ where: { id } });
      if (!transfer || transfer.deletedAt) businessError("Không tìm thấy giao dịch điều tiền");
      // Phiếu liên nhà hàng ghi sổ ở cả hai bên nên phải có quyền và kỳ mở ở CẢ hai.
      const transferScope = transferBranches(transfer);
      const transferBranchCodes = [...new Set([transfer.branchCode, transferScope.fromBranchCode, transferScope.toBranchCode])];
      for (const branch of transferBranchCodes) assertBranchAccess(auth.session, branch);
      if (transfer.status !== "PENDING_REVIEW") businessError("Giao dịch điều tiền không ở trạng thái chờ duyệt");
      if (transfer.transferPurpose === "CASH_DEPOSIT") businessError("Phiếu nộp tiền mặt phải nhập ngày thực tế trước khi duyệt.");
      for (const branch of transferBranchCodes) {
        if (await isPeriodLocked(transfer.transferDate, branch)) {
          businessError(`Kỳ kế toán của ${branch} đã khóa, không thể duyệt giao dịch.`);
        }
      }
      if (transfer.fromMoneySourceCode === transfer.toMoneySourceCode) {
        businessError("Nguồn tiền đi và nguồn tiền nhận không được trùng nhau.");
      }

      // Duyệt đúng hai nguồn đã lưu trên phiếu; không tự suy ra hoặc thay bằng nguồn khác.
      // Nguồn đã ngừng vẫn được phép duyệt vì đã được chọn khi lập phiếu, nhưng nguồn bị
      // xóa hoặc không còn thuộc cửa hàng thì phải sửa lại phiếu trước khi duyệt.
      const [fromMoneySource, toMoneySource] = await Promise.all([
        prisma.masterDataItem.findFirst({
          where: { type: "MONEY_SOURCE", code: transfer.fromMoneySourceCode, deletedAt: null },
        }),
        prisma.masterDataItem.findFirst({
          where: { type: "MONEY_SOURCE", code: transfer.toMoneySourceCode, deletedAt: null },
        }),
      ]);
      if (!fromMoneySource || !moneySourceMatchesBranch(fromMoneySource, transferScope.fromBranchCode)) {
        businessError(`Nguồn tiền đi [${transfer.fromMoneySourceCode}] không còn hợp lệ.`);
      }
      if (!toMoneySource || !moneySourceMatchesBranch(toMoneySource, transferScope.toBranchCode)) {
        businessError(`Nguồn tiền nhận [${transfer.toMoneySourceCode}] không còn hợp lệ.`);
      }
      if (transfer.transferPurpose === "CASH_DEPOSIT" && normalizeMoneySourceGroup(fromMoneySource.group) !== "CASH") {
        businessError("Nguồn tiền đi của phiếu nộp tiền phải là tiền mặt.");
      }
      if (transfer.transferPurpose === "WALLET_SETTLEMENT") {
        if (normalizeMoneySourceGroup(fromMoneySource.group) !== "WALLET") businessError("Nguồn tiền đi của phiếu quyết toán ví phải là ví/POS.");
        if (normalizeMoneySourceGroup(toMoneySource.group) !== "BANK") businessError("Nguồn tiền nhận của phiếu quyết toán ví phải là ngân hàng.");
      }

      const result = await prismaRaw.$transaction(async (tx) => {
        // Điều kiện trạng thái bảo đảm hai kế toán bấm cùng lúc cũng chỉ duyệt thành công một lần.
        const updated = await tx.moneyTransfer.updateMany({
          where: { id, status: "PENDING_REVIEW", deletedAt: null },
          data: { status: "APPROVED", approvedBy: auth.session.name, approvedAt: new Date() },
        });
        if (updated.count !== 1) {
          businessError("Phiếu đã được người khác duyệt hoặc không còn ở trạng thái chờ duyệt.");
        }
        if (transfer.transferPurpose === "WALLET_SETTLEMENT") {
          await completePendingReconciliation(tx, "WALLET_SETTLEMENT", id);
        }
        // Điều tiền liên nhà hàng không phải chi phí của ai cả: bên chuyển giữ khoản PHẢI
        // THU bên nhận, bên nhận giữ khoản PHẢI TRẢ bên chuyển. Hoàn tiền thì phiếu thu/chi
        // gạch thẳng vào hai mã này nên số không treo mãi ở tài khoản nội bộ.
        if (transferScope.isCrossBranch && transfer.amount > 0) {
          const { fromBranchCode, toBranchCode } = transferScope;
          const { receivableCode, payableCode } = internalTransferDebtCodes(transfer.code);
          const debtDescriptions = internalTransferDebtDescriptions({ code: transfer.code, fromBranchCode, toBranchCode });
          const fromPartner = await ensureInternalPartner(tx as unknown as typeof prisma, fromBranchCode);
          const toPartner = await ensureInternalPartner(tx as unknown as typeof prisma, toBranchCode);
          await tx.debtRecord.create({
            data: {
              code: receivableCode,
              debtType: "RECEIVABLE",
              partnerGroup: "INTERNAL",
              partnerCode: toPartner.code,
              partnerName: toPartner.name,
              branchCode: fromBranchCode,
              documentDate: transfer.transferDate,
              originalAmount: transfer.amount,
              outstandingAmount: transfer.amount,
              description: debtDescriptions.receivable,
              sourceType: "MONEY_TRANSFER",
              sourceId: transfer.id,
              status: "OPEN",
            },
          });
          await tx.debtRecord.create({
            data: {
              code: payableCode,
              debtType: "PAYABLE",
              partnerGroup: "INTERNAL",
              partnerCode: fromPartner.code,
              partnerName: fromPartner.name,
              branchCode: toBranchCode,
              documentDate: transfer.transferDate,
              originalAmount: transfer.amount,
              outstandingAmount: transfer.amount,
              description: debtDescriptions.payable,
              sourceType: "MONEY_TRANSFER",
              sourceId: transfer.id,
              status: "OPEN",
            },
          });
          await tx.moneyTransfer.update({
            where: { id },
            data: { internalReceivableDebtCode: receivableCode, internalPayableDebtCode: payableCode },
          });
        }
        return tx.moneyTransfer.findUniqueOrThrow({ where: { id } });
      });
      await writeAuditLog({
        session: auth.session,
        module: "FINANCE_OPERATIONS",
        action: "APPROVE_TRANSFER",
        entityType: "MoneyTransfer",
        entityId: result.id,
        entityCode: result.code,
        branchCode: result.branchCode,
        metadata: {
          statusBefore: "PENDING_REVIEW",
          statusAfter: "APPROVED",
          amount: result.amount,
          feeAmount: result.feeAmount,
          sourceDecrease: result.amount + result.feeAmount,
          targetIncrease: result.amount,
          from: result.fromMoneySourceCode,
          to: result.toMoneySourceCode,
          fromBranchCode: transferScope.fromBranchCode,
          toBranchCode: transferScope.toBranchCode,
          internalReceivableDebtCode: result.internalReceivableDebtCode,
          internalPayableDebtCode: result.internalPayableDebtCode,
        },
      });
      return NextResponse.json(result);
    }

    if (action === "CANCEL_PENDING_TRANSFER") {
      const auth = requireMenuAction(request, menuHref, "edit");
      if (!auth.ok) return auth.response;
      const id = cleanText(body.id);
      const transfer = await prisma.moneyTransfer.findUnique({ where: { id } });
      if (!transfer || transfer.deletedAt) businessError("Không tìm thấy giao dịch điều tiền");
      assertBranchAccess(auth.session, transfer.branchCode);
      if (transfer.status !== "PENDING_REVIEW") businessError("Chỉ được hủy giao dịch đang chờ duyệt");
      const result = await prismaRaw.$transaction(async (tx) => {
        const updated = await tx.moneyTransfer.updateMany({
          where: { id, status: "PENDING_REVIEW", deletedAt: null },
          data: { status: "CANCELLED" },
        });
        if (updated.count !== 1) businessError("Phiếu đã được xử lý bởi yêu cầu khác.");
        if (transfer.transferPurpose === "WALLET_SETTLEMENT") {
          await releasePendingReconciliation(tx, "WALLET_SETTLEMENT", id, `Phiếu ${transfer.code} đã bị hủy; chờ đối soát thủ công`);
        }
        return tx.moneyTransfer.findUniqueOrThrow({ where: { id } });
      });
      await writeAuditLog({
        session: auth.session,
        module: "FINANCE_OPERATIONS",
        action: "CANCEL_PENDING_TRANSFER",
        entityType: "MoneyTransfer",
        entityId: result.id,
        entityCode: result.code,
        branchCode: result.branchCode,
        metadata: { statusBefore: "PENDING_REVIEW", statusAfter: "CANCELLED" },
      });
      return NextResponse.json(result);
    }

    /**
     * Mở lại một phiếu nộp tiền đã duyệt để sửa.
     *
     * Duyệt xong mới phát hiện sai (nhầm quỹ nguồn, nhầm nơi nhận, bảng kê mệnh giá sai) thì
     * trước đây không còn đường lui: nút Sửa chỉ ăn phiếu chờ duyệt, mà Hủy cũng chỉ hủy được
     * phiếu chờ duyệt. Mở lại đưa phiếu về đúng trạng thái chờ duyệt để dùng lại nút Sửa sẵn có.
     *
     * Duyệt phiếu nộp tiền không sinh công nợ hay đối soát (những thứ đó là của phiếu liên nhà
     * hàng và quyết toán ví), nên hệ quả duy nhất phải trả lại là bút toán đã ghi sổ. Không xoá
     * thì bút toán treo lại trong sổ cái trong khi phiếu đã quay về chờ duyệt, sổ quỹ và sổ cái
     * lệch nhau.
     */
    if (action === "REOPEN_CASH_DEPOSIT_TRANSFER") {
      const auth = requireMenuAction(request, menuHref, "approve");
      if (!auth.ok) return auth.response;
      const id = cleanText(body.id);
      const reason = cleanText(body.reason);
      if (!reason) businessError("Mở lại phiếu nộp tiền bắt buộc nhập lý do.");

      const transfer = await prisma.moneyTransfer.findUnique({ where: { id } });
      if (!transfer || transfer.deletedAt) businessError("Không tìm thấy phiếu nộp tiền.");
      assertBranchAccess(auth.session, transfer.branchCode);
      if (transfer.transferPurpose !== "CASH_DEPOSIT") {
        businessError("Chỉ mở lại được phiếu nộp tiền mặt. Phiếu điều tiền liên nhà hàng và quyết toán ví còn kéo theo công nợ/đối soát nên phải xử lý ở đúng luồng của nó.");
      }
      if (transfer.status !== "APPROVED") businessError("Chỉ mở lại được phiếu đã duyệt.");
      // Khoá theo cả hai ngày: bút toán ghi ở ngày thực tế nộp, còn phiếu thuộc kỳ của ngày lập.
      // Mở lại mà một trong hai kỳ đã khoá thì bút toán xoá đi không dựng lại được.
      if (await isPeriodLocked(transfer.transferDate, transfer.branchCode)) businessError("Kỳ kế toán của ngày lập phiếu đã khóa, không thể mở lại.");
      if (await isPeriodLocked(effectiveMoneyTransferDate(transfer), transfer.branchCode)) businessError("Kỳ kế toán của ngày thực tế nộp tiền đã khóa, không thể mở lại.");

      const result = await prismaRaw.$transaction(async (tx) => {
        const updated = await tx.moneyTransfer.updateMany({
          where: { id, status: "APPROVED", transferPurpose: "CASH_DEPOSIT", deletedAt: null },
          data: { status: "PENDING_REVIEW", actualTransferDate: null, approvedBy: null, approvedAt: null },
        });
        if (updated.count !== 1) businessError("Phiếu vừa được người khác xử lý, vui lòng tải lại danh sách.");
        await tx.journalEntry.deleteMany({
          where: { sourceType: { in: ["MONEY_TRANSFER", "MONEY_TRANSFER_COUNTERPART"] }, sourceId: id },
        });
        return tx.moneyTransfer.findUniqueOrThrow({ where: { id } });
      });

      await writeAuditLog({
        session: auth.session,
        module: "FINANCE_OPERATIONS",
        action: "REOPEN_CASH_DEPOSIT_TRANSFER",
        entityType: "MoneyTransfer",
        entityId: result.id,
        entityCode: result.code,
        branchCode: result.branchCode,
        message: reason,
        metadata: {
          statusBefore: "APPROVED",
          statusAfter: "PENDING_REVIEW",
          previousApprovedBy: transfer.approvedBy,
          previousApprovedAt: transfer.approvedAt,
          previousActualTransferDate: transfer.actualTransferDate,
          amount: transfer.amount,
          feeAmount: transfer.feeAmount,
          from: transfer.fromMoneySourceCode,
          to: transfer.toMoneySourceCode,
          reason,
        },
      });
      return NextResponse.json(result);
    }

    if (action === "CREATE_CASH_DEPOSIT_TRANSFER") {
      // Phiếu nộp tiền lập từ màn "Thu chi ngày" nên thu ngân (chỉ được xem Sổ quỹ) vẫn phải tạo được.
      const auth = requireCashDepositCreate(request);
      if (!auth.ok) return auth.response;

      const transferDate = toDate(body.transferDate || body.sourceReportDate);
      const sourceReportDate = toDate(body.sourceReportDate || body.transferDate, transferDate);
      const branchCode = requestedBranch(auth.session, cleanText(body.branchCode));
      const sourceShift = normalizeCashDepositShift(body.sourceShift);
      const depositTargetType = normalizeCashDepositTarget(body.depositTargetType);
      const fromMoneySourceCode = cleanText(body.fromMoneySourceCode);
      const toMoneySourceCode = cleanText(body.toMoneySourceCode);
      const amount = Math.round(toNumber(body.amount));
      const grossAmount = Math.round(toNumber(body.grossAmount ?? body.amount));
      const feeAmount = grossAmount - amount;
      const expectedAmount = roundCashDepositAmount(grossAmount);
      const expectedFeeAmount = cashDepositRoundingExpense(grossAmount);
      const denominationRows: CashDepositDenominationInput[] = Array.isArray(body.denominations) ? body.denominations : [];

      if (!branchCode || branchCode === "ALL") businessError("Nộp tiền bắt buộc chọn một cửa hàng cụ thể.");
      if (grossAmount <= 0) businessError("Số tiền cần clear phải lớn hơn 0.");
      if (amount < 0) businessError("Số tiền thực nộp không được âm.");
      if (amount % cashDepositUnit !== 0) businessError(`Số tiền thực nộp phải là bội số của ${cashDepositUnit.toLocaleString("vi-VN")} đ.`);
      if (amount !== expectedAmount || feeAmount !== expectedFeeAmount) {
        businessError(`Số thực nộp phải được làm tròn đến ${cashDepositUnit.toLocaleString("vi-VN")} đ gần nhất (dưới 500 đ làm tròn xuống, từ 500 đ làm tròn lên).`);
      }
      if (!fromMoneySourceCode || !toMoneySourceCode) businessError("Nguồn tiền đi và nguồn tiền nhận là bắt buộc.");
      if (fromMoneySourceCode === toMoneySourceCode) businessError("Nguồn tiền đi và nguồn tiền nhận không được trùng nhau.");

      try {
        assertBranchAccess(auth.session, branchCode);
      } catch (e) {
        return NextResponse.json({ error: e instanceof Error ? e.message : "Lỗi" }, { status: 403 });
      }

      if (await isPeriodLocked(transferDate, branchCode)) businessError("Kỳ kế toán đã khóa");

      const [fromMoneySource, toMoneySource] = await Promise.all([
        prisma.masterDataItem.findFirst({ where: { type: "MONEY_SOURCE", code: fromMoneySourceCode, status: "ACTIVE", deletedAt: null } }),
        prisma.masterDataItem.findFirst({ where: { type: "MONEY_SOURCE", code: toMoneySourceCode, status: "ACTIVE", deletedAt: null } }),
      ]);
      if (!fromMoneySource || !moneySourceMatchesBranch(fromMoneySource, branchCode)) businessError(`Nguồn tiền đi [${fromMoneySourceCode}] không tồn tại hoặc không thuộc cửa hàng đã chọn.`);
      if (!toMoneySource || !moneySourceMatchesBranch(toMoneySource, branchCode)) businessError(`Nguồn tiền nhận [${toMoneySourceCode}] không tồn tại hoặc không thuộc cửa hàng đã chọn.`);
      if (normalizeMoneySourceGroup(fromMoneySource.group) !== "CASH") businessError("Nộp tiền trong ngày bắt buộc đi từ nguồn tiền mặt.");
      // Nộp tiền trong ngày là chuyển tiền mặt sang một quỹ tiền mặt khác (nộp Cô / nộp PKT):
      // tiền vẫn ở dạng mặt, chỉ đổi người giữ. Nộp tiền mặt vào tài khoản ngân hàng là nghiệp
      // vụ khác, đi bằng phiếu Điều tiền nội bộ.
      if (normalizeMoneySourceGroup(toMoneySource.group) !== "CASH") {
        businessError("Nguồn tiền nhận của phiếu nộp tiền phải là một nguồn tiền mặt. Nộp tiền mặt vào ngân hàng thì dùng phiếu Điều tiền nội bộ.");
      }

      const denominations: CashDepositDenominationRow[] = denominationRows
        .map((row) => {
          const denomination = Math.floor(toNumber(row?.denomination));
          const quantity = Math.floor(toNumber(row?.quantity));
          return { denomination, quantity, amount: denomination * quantity, note: cleanText(row?.note) || null };
        })
        .filter((row) => row.denomination > 0 && row.quantity > 0);

      if (amount > 0 && denominations.length === 0) businessError("Bảng kê mệnh giá là bắt buộc khi có tiền thực nộp.");
      if (denominations.some((row) => !cashDepositDenominations.includes(row.denomination))) businessError("Bảng kê có mệnh giá không hợp lệ.");
      const denominationTotal = denominations.reduce((sum: number, row: CashDepositDenominationRow) => sum + row.amount, 0);
      if (denominationTotal !== amount) businessError(`Tổng bảng kê mệnh giá (${denominationTotal.toLocaleString("vi-VN")} đ) phải bằng số tiền nộp (${amount.toLocaleString("vi-VN")} đ).`);

      const { start, end } = dayBounds(sourceReportDate);
      // Chống lập trùng theo TỪNG QUỸ tiền mặt, không theo cả cửa hàng: một ngày bán qua nhiều
      // quỹ (thu ngân giữ, quản lý giữ) thì mỗi quỹ phải nộp một phiếu riêng. Khoá theo cửa hàng
      // như trước làm quỹ thứ hai không lập phiếu được, tiền của quỹ đó treo lại vĩnh viễn.
      const existing = await prisma.moneyTransfer.findFirst({
        where: {
          branchCode,
          transferPurpose: "CASH_DEPOSIT",
          depositTargetType,
          sourceShift,
          fromMoneySourceCode,
          sourceReportDate: { gte: start, lt: end },
          status: { in: ["PENDING_REVIEW", "APPROVED"] },
          deletedAt: null,
        },
      });
      if (existing) {
        businessError(`Ngày/ca này đã có phiếu nộp tiền ${cashDepositTargetLabels[depositTargetType]} từ nguồn ${fromMoneySource.name || fromMoneySourceCode} (${existing.code}) đang xử lý.`);
      }

      // Max + 1 trong đúng chuỗi mã, không COUNT: phiếu bị xoá làm COUNT tụt và mã cấp lại
      // đâm trúng phiếu còn sống (cùng lỗi "Dữ liệu bị trùng" của import sao kê).
      const noptPrefix = voucherCodePrefix({ voucherType: "NOPT", voucherDate: transferDate, branchCode });
      const issuedNopt = await prisma.moneyTransfer.findMany({ where: { code: { startsWith: noptPrefix }, deletedAt: undefined }, select: { code: true } });
      const reportDateCode = sourceReportDate.toISOString().slice(0, 10);
      const result = await prisma.moneyTransfer.create({
        data: {
          code: noptPrefix + String(nextSeqFromCodes(issuedNopt.map((row) => row.code), noptPrefix)).padStart(5, "0"),
          transferDate,
          branchCode,
          fromMoneySourceCode,
          toMoneySourceCode,
          amount,
          feeAmount,
          // Khoá nghiệp vụ gồm cả quỹ nguồn: một ngày nộp từ nhiều quỹ thì mỗi phiếu một khoá.
          externalRef: `NOPT-${reportDateCode}-${branchCode}-${sourceShift}-${depositTargetType}-${fromMoneySourceCode}`,
          description: `${cashDepositTargetLabels[depositTargetType]} ngày ${reportDateCode} (${sourceShift}) từ ${fromMoneySource.name || fromMoneySourceCode}${feeAmount !== 0 ? ` - chi phí làm tròn ${feeAmount.toLocaleString("vi-VN")} đ` : ""}`,
          transferPurpose: "CASH_DEPOSIT",
          depositTargetType,
          sourceReportDate: new Date(`${reportDateCode}T00:00:00`),
          sourceShift,
          status: "PENDING_REVIEW",
          createdBy: auth.session.name,
          denominations: { create: denominations },
        },
        include: { denominations: { orderBy: { denomination: "desc" } } },
      });

      await writeAuditLog({
        session: auth.session,
        module: "FINANCE_OPERATIONS",
        action: "CREATE_CASH_DEPOSIT_TRANSFER",
        entityType: "MoneyTransfer",
        entityId: result.id,
        entityCode: result.code,
        branchCode,
        metadata: { grossAmount, amount, feeAmount, from: fromMoneySourceCode, to: toMoneySourceCode, depositTargetType, sourceReportDate: reportDateCode, sourceShift, denominations },
      });
      return NextResponse.json(result, { status: 201 });
    }

    /**
     * Quyết toán ví/POS về ngân hàng.
     *
     * Doanh thu quẹt thẻ đã ghi nhận đủ ở nguồn ví (VD 50tr) ngay khi import doanh thu.
     * Vài ngày sau cổng thanh toán trả tiền về ngân hàng sau khi trừ phí (49tr). Một
     * phiếu quyết toán ghi cả ba việc cùng lúc: cộng tiền vào ngân hàng, giảm hết số
     * đang treo ở ví, và đẩy phần chênh lệch sang chi phí trên P&L.
     */
    if (action === "CREATE_WALLET_SETTLEMENT") {
      const auth = requireMenuAction(request, menuHref, "create");
      if (!auth.ok) return auth.response;

      const transferDate = toDate(body.transferDate);
      const branchCode = requestedBranch(auth.session, cleanText(body.branchCode));
      const fromMoneySourceCode = cleanText(body.fromMoneySourceCode);
      const toMoneySourceCode = cleanText(body.toMoneySourceCode);
      // grossAmount: số doanh thu đang treo ở ví. amount: số thực nhận trên sao kê.
      const grossAmount = Math.round(toNumber(body.grossAmount));
      const amount = Math.round(toNumber(body.amount));
      const feeAmount = grossAmount - amount;
      const feeCategoryCode = cleanText(body.feeCategoryCode);
      const externalRef = cleanText(body.externalRef) || null;
      const sourceReportDateText = cleanText(body.sourceReportDate);
      const sourceReportDate = sourceReportDateText ? parseImportDate(sourceReportDateText) : null;

      if (!branchCode || branchCode === "ALL") businessError("Quyết toán ví bắt buộc chọn một cửa hàng cụ thể.");
      if (amount <= 0) businessError("Số tiền thực nhận về ngân hàng phải lớn hơn 0.");
      if (grossAmount < amount) businessError("Số tiền gốc ở ví không được nhỏ hơn số thực nhận về ngân hàng.");
      if (!fromMoneySourceCode || !toMoneySourceCode) businessError("Nguồn ví và tài khoản ngân hàng là bắt buộc.");
      if (fromMoneySourceCode === toMoneySourceCode) businessError("Nguồn ví và tài khoản nhận không được trùng nhau.");
      if (feeAmount > 0 && !feeCategoryCode) businessError("Có chênh lệch phí thì bắt buộc chọn khoản mục chi phí để đưa lên P&L.");
      if (sourceReportDateText && !sourceReportDate) businessError("Ngày doanh thu không hợp lệ.");

      try {
        assertBranchAccess(auth.session, branchCode);
      } catch (e) {
        return NextResponse.json({ error: e instanceof Error ? e.message : "Lỗi" }, { status: 403 });
      }
      if (await isPeriodLocked(transferDate, branchCode)) businessError("Kỳ kế toán đã khóa");

      const [fromMoneySource, toMoneySource, feeCategory] = await Promise.all([
        prisma.masterDataItem.findFirst({ where: { type: "MONEY_SOURCE", code: fromMoneySourceCode, status: "ACTIVE" } }),
        prisma.masterDataItem.findFirst({ where: { type: "MONEY_SOURCE", code: toMoneySourceCode, status: "ACTIVE" } }),
        feeCategoryCode
          ? prisma.masterDataItem.findFirst({ where: { type: "REVENUE_EXPENSE_CATEGORY", code: feeCategoryCode, status: "ACTIVE" } })
          : Promise.resolve(null),
      ]);
      if (!fromMoneySource || !moneySourceMatchesBranch(fromMoneySource, branchCode)) businessError(`Nguồn ví [${fromMoneySourceCode}] không tồn tại hoặc không thuộc cửa hàng đã chọn.`);
      if (!toMoneySource || !moneySourceMatchesBranch(toMoneySource, branchCode)) businessError(`Tài khoản nhận [${toMoneySourceCode}] không tồn tại hoặc không thuộc cửa hàng đã chọn.`);
      if (normalizeMoneySourceGroup(fromMoneySource.group) !== "WALLET") businessError("Quyết toán phải đi từ nguồn ví/cổng POS.");
      if (normalizeMoneySourceGroup(toMoneySource.group) !== "BANK") businessError("Quyết toán phải về tài khoản ngân hàng.");
      if (feeCategoryCode && !feeCategory) businessError(`Khoản mục phí [${feeCategoryCode}] không tồn tại hoặc đã ngưng hoạt động.`);
      if (feeCategory && normalizeCashflowCategoryType(feeCategory.group) !== "PAYMENT") {
        businessError(`Khoản mục phí [${feeCategoryCode}] phải là danh mục loại Chi.`);
      }
      /**
       * Phí vượt trần thì bắt xác nhận lại chứ không nhận ngay.
       *
       * Khai Số gốc ở ví bằng doanh thu cả ngày trong khi ngân hàng mới trả một đợt là lỗi
       * thường gặp nhất ở form này — phần chưa về biến thành phí và đi thẳng lên P&L. Khác với
       * import (chặn hẳn vì chạy hàng loạt), ở đây người dùng đang nhìn từng số nên vẫn cho ghi
       * nếu họ chủ động xác nhận: có ví thu phí cao thật, chặn cứng sẽ kẹt nghiệp vụ.
       */
      if (feeAmount > 0 && !body.acknowledgeHighFee) {
        const feeCheck = checkWalletFeeRate(
          walletRevenueBucket({ code: fromMoneySourceCode, name: fromMoneySource.name || "" }),
          grossAmount,
          amount,
        );
        if (!feeCheck.ok) businessError(`${walletFeeRateMessage(feeCheck, grossAmount, amount)} Nếu số này đúng, tích ô xác nhận phí cao rồi ghi nhận lại.`);
      }

      const qtviPrefix = voucherCodePrefix({ voucherType: "QTVI", voucherDate: transferDate, branchCode });
      const issuedQtvi = await prisma.moneyTransfer.findMany({ where: { code: { startsWith: qtviPrefix }, deletedAt: undefined }, select: { code: true } });
      const result = await prisma.moneyTransfer.create({
        data: {
          code: qtviPrefix + String(nextSeqFromCodes(issuedQtvi.map((row) => row.code), qtviPrefix)).padStart(5, "0"),
          transferDate,
          branchCode,
          fromMoneySourceCode,
          toMoneySourceCode,
          amount,
          feeAmount,
          feeCategoryCode: feeAmount > 0 ? feeCategoryCode : null,
          externalRef,
          description: cleanText(body.description)
            || `Quyết toán ${moneySourceDisplayName(fromMoneySource)} về ${moneySourceDisplayName(toMoneySource)}${feeAmount > 0 ? ` (phí ${feeAmount.toLocaleString("vi-VN")} đ)` : ""}`,
          transferPurpose: "WALLET_SETTLEMENT",
          sourceReportDate,
          // Sao kê đã là bằng chứng tiền về nên ghi nhận luôn, không bắt duyệt thêm một vòng.
          status: "APPROVED",
          createdBy: auth.session.name,
          approvedBy: auth.session.name,
        },
      });

      await writeAuditLog({
        session: auth.session,
        module: "FINANCE_OPERATIONS",
        action: "CREATE_WALLET_SETTLEMENT",
        entityType: "MoneyTransfer",
        entityId: result.id,
        entityCode: result.code,
        branchCode,
        metadata: { grossAmount, amount, feeAmount, feeCategoryCode, from: fromMoneySourceCode, to: toMoneySourceCode, externalRef, sourceReportDate },
      });
      return NextResponse.json(result, { status: 201 });
    }

    /**
     * Chạy lại quyết toán ví theo doanh thu hiện tại.
     *
     * Phiếu quyết toán chốt gross tại thời điểm lập, nên nạp lại doanh thu của ngày đó (sửa
     * file POS, xoá ngày rồi import lại) là phiếu thành lạc hậu: phần chênh nằm trên P&L dưới
     * dạng phí mà không ai truy được. Trước đây phải sửa tay dưới database (yêu cầu chị Bình
     * 17/09/2026: cho một nút bấm là phiếu tự tính lại).
     *
     * Tính theo NHÓM cửa hàng × ngày doanh thu × ví: một ngày ví có thể trả nhiều đợt, mỗi đợt
     * một phiếu, cộng lại mới bằng doanh thu ngày đó. Số THỰC NHẬN của từng phiếu giữ nguyên
     * (tiền thật đã về theo sao kê, sửa là vỡ đối chiếu), chỉ phí được tính lại.
     *
     * `preview: true` chỉ trả về bảng số sẽ đổi, không ghi gì — màn hình cho người dùng nhìn
     * số cũ/số mới rồi mới xác nhận.
     */
    if (action === "RERUN_WALLET_SETTLEMENT") {
      const auth = requireMenuAction(request, menuHref, "edit");
      if (!auth.ok) return auth.response;
      const id = cleanText(body.id);
      const preview = body.preview === true;
      if (!id) businessError("Thiếu phiếu quyết toán cần chạy lại.");

      const transfer = await prisma.moneyTransfer.findFirst({
        where: { id, transferPurpose: "WALLET_SETTLEMENT", deletedAt: null },
      });
      if (!transfer) businessError("Không tìm thấy phiếu quyết toán ví này.");
      try {
        assertBranchAccess(auth.session, transfer.branchCode);
      } catch (e) {
        return NextResponse.json({ error: e instanceof Error ? e.message : "Lỗi" }, { status: 403 });
      }
      // Phiếu đã nối sao kê: tính lại đúng các ngày doanh thu của phiếu bằng công thức chung
      // (lib/wallet-fee-recalc.ts) — mọi phiếu cùng ngày × ví được chia lại cùng lúc. Phiếu chưa
      // nối sao kê không biết ngày nào là của nó: giữ cách tính cũ theo Ngày doanh thu trên phiếu.
      const linkedDays = await walletSettlementDays(transfer);
      if (linkedDays.length === 0) {
        return NextResponse.json(await rerunWalletSettlementTransfer(transfer, {
          preview,
          acknowledgeHighFee: body.acknowledgeHighFee === true,
          session: auth.session,
        }));
      }
      const periods = [...new Set(linkedDays.map((day) => day.slice(0, 7)))].sort();
      const runs = [];
      for (const period of periods) {
        runs.push(await recalcWalletFees({ period, branchCode: transfer.branchCode, actor: auth.session.name, preview, days: linkedDays }));
      }
      const changes = new Map<string, { id: string; code: string; feeBefore: number; feeAfter: number }>();
      for (const run of runs) for (const change of run.changes) changes.set(change.id, change);
      const own = changes.get(transfer.id);
      const skippedDays = runs.flatMap((run) => run.skippedDays);
      const skipped = runs.flatMap((run) => run.skipped);
      const ownSkip = skipped.find((row) => row.code === transfer.code);
      if (ownSkip) businessError(ownSkip.reason);
      const listed = [...changes.values()].filter((row) => row.feeBefore !== row.feeAfter || row.id === transfer.id);
      if (preview && listed.length === 0 && skippedDays.length > 0) {
        businessError(`Ngày ${skippedDays.map((row) => row.day.split("-").reverse().join("/")).join(", ")} chưa có doanh thu POS của ví — nạp file doanh thu ngày đó rồi chạy lại. Phí đang giữ nguyên.`);
      }
      const walletSource = await prisma.masterDataItem.findFirst({ where: { type: "MONEY_SOURCE", code: transfer.fromMoneySourceCode } });
      const currentFee = Math.round(transfer.feeAmount);
      const nextFee = own ? own.feeAfter : currentFee;
      const updated = runs.reduce((sum, run) => sum + run.updated, 0);
      if (!preview && updated > 0) {
        await writeAuditLog({
          session: auth.session,
          module: menuHref,
          action: "RERUN_WALLET_SETTLEMENT",
          entityType: "MoneyTransfer",
          entityId: transfer.id,
          entityCode: transfer.code,
          branchCode: transfer.branchCode,
          message: `Tính lại phí ví ngày ${linkedDays.join(", ")} theo doanh thu − tiền về: ${updated} phiếu cập nhật`,
          metadata: { days: linkedDays, changes: [...changes.values()], skipped, skippedDays, journalStatuses: Object.assign({}, ...runs.map((run) => run.journalStatuses)) },
        });
      }
      return NextResponse.json({
        // Kể cả khi tổng phí giữ nguyên: gross dòng sao kê / phần Grab đổi cũng là có việc để ghi.
        changed: changes.size > 0,
        totalAmount: Math.round(transfer.amount),
        currentFee,
        nextFee,
        currentGross: Math.round(transfer.amount) + currentFee,
        nextGross: Math.round(transfer.amount) + nextFee,
        walletLabel: walletSource ? moneySourceDisplayName(walletSource) : transfer.fromMoneySourceCode,
        reportDate: linkedDays[0],
        reportDateLabel: linkedDays.map((day) => day.split("-").reverse().join("/")).join(", "),
        highFeeMessage: null,
        changes: listed.map(({ code, feeBefore, feeAfter }) => ({ code, feeBefore, feeAfter })),
        updated,
      });
    }

    /**
     * Chạy lại quyết toán ví cho CẢ KỲ của một cửa hàng (hoặc tất cả cửa hàng được xem).
     *
     * Khách (23/09/2026): không thể ngồi tìm từng mã QTVI để bấm chạy lại. Nút này quét mọi phiếu
     * quyết toán đã duyệt có ngày chứng từ trong kỳ, tính lại từng phiếu bằng đúng luật của nút
     * trên phiếu. Phiếu nào không tính được (kỳ khoá, thiếu ngày doanh thu...) thì bỏ qua và báo
     * lý do, không làm hỏng cả lô.
     *
     * `preview: true` trả danh sách phiếu sẽ đổi số; bấm xác nhận mới ghi. Các phiếu cùng nhóm
     * (cửa hàng × ngày × ví) được tính một lần: phiếu đầu nhóm ghi xong thì phiếu sau đã khớp.
     */
    if (action === "RERUN_WALLET_SETTLEMENTS_BULK") {
      const auth = requireMenuAction(request, menuHref, "edit");
      if (!auth.ok) return auth.response;
      const period = normalizePeriod(body.period);
      if (!period) businessError("Kỳ kế toán phải có dạng YYYY-MM");
      const branchCode = requestedBranch(auth.session, cleanText(body.branchCode) || "ALL");
      assertBranchAccess(auth.session, branchCode);
      const preview = body.preview === true;
      // Một công thức cho cả kỳ: phí từng ngày × ví = doanh thu − tiền về, chia cho các phiếu QTVI
      // của ngày đó (lib/wallet-fee-recalc.ts) — cùng hàm Đồng bộ ghi sổ tự chạy.
      const recalc = await recalcWalletFees({ period, branchCode, actor: auth.session.name, preview });
      const rows = recalc.changes.filter((change) => change.feeBefore !== change.feeAfter || change.grabBefore !== change.grabAfter);
      const byBranch = new Map<string, { branchCode: string; count: number; feeBefore: number; feeAfter: number }>();
      for (const row of rows) {
        const item = byBranch.get(row.branchCode) || { branchCode: row.branchCode, count: 0, feeBefore: 0, feeAfter: 0 };
        item.count += 1;
        item.feeBefore += row.feeBefore;
        item.feeAfter += row.feeAfter;
        byBranch.set(row.branchCode, item);
      }
      if (!preview && recalc.updated > 0) {
        await writeAuditLog({
          session: auth.session,
          module: menuHref,
          action: "RERUN_WALLET_SETTLEMENTS_BULK",
          entityType: "MoneyTransfer",
          entityId: period,
          entityCode: period,
          branchCode,
          message: `Tính lại phí ví cả kỳ ${period} (${branchCode}) theo doanh thu − tiền về từng ngày: ${recalc.updated} phiếu cập nhật`,
          metadata: { period, branchCode, changes: recalc.changes, skipped: recalc.skipped, skippedDays: recalc.skippedDays, journalStatuses: recalc.journalStatuses },
        });
      }
      return NextResponse.json({
        period,
        branchCode,
        scanned: new Set(recalc.changes.map((row) => row.id)).size + recalc.skipped.length,
        changes: rows,
        byBranch: [...byBranch.values()],
        skipped: recalc.skipped,
        highFee: [],
        updated: recalc.updated,
      });
    }

    if (["CLOSE_PERIOD", "REOPEN_PERIOD"].includes(action)) {
      const auth = requireMenuAction(request, menuHref, "config");
      if (!auth.ok) return auth.response;
      if (!isAdmin(auth.session.role)) return NextResponse.json({ error: "Chỉ Admin được khóa hoặc mở lại kỳ" }, { status: 403 });
      const period = normalizePeriod(body.period);
      const branchCode = requestedBranch(auth.session, cleanText(body.branchCode) || "ALL");
      assertBranchAccess(auth.session, branchCode);
      if (!period) businessError("Kỳ kế toán phải có dạng YYYY-MM");
      if (action === "CLOSE_PERIOD") {
        const checklist = await closingChecklist(period, branchCode);
        if (checklist.some((item) => !item.passed)) businessError("Chưa thể khóa kỳ vì checklist còn mục chưa hoàn tất");
        // Nguồn tiền âm / lệch Sổ quỹ – Nguồn tiền chỉ CẢNH BÁO (khách 13/11/2026): trả 409 kèm
        // danh sách, người khóa xác nhận đã xem thì gửi lại với acknowledgeCashWarnings.
        const cashCheck = await closeCashCheck(period, branchCode);
        if (cashCheck.warnings.length > 0 && body.acknowledgeCashWarnings !== true) {
          return NextResponse.json({ error: "Nguồn tiền còn âm hoặc lệch giữa Sổ quỹ và Nguồn tiền", cashWarnings: cashCheck.warnings }, { status: 409 });
        }
        const result = await prisma.accountingPeriod.upsert({
          where: { period_branchCode: { period, branchCode } },
          create: { period, branchCode, status: "CLOSED", closedBy: auth.session.name, closedAt: new Date() },
          update: { status: "CLOSED", closedBy: auth.session.name, closedAt: new Date(), reopenedBy: null, reopenedAt: null, reason: null },
        });
        await writeAuditLog({ session: auth.session, module: "FINANCE_OPERATIONS", action: "CLOSE_PERIOD", entityType: "AccountingPeriod", entityId: result.id, entityCode: `${period}-${branchCode}`, branchCode, metadata: { checklist, cashWarnings: cashCheck.warnings } });
        return NextResponse.json(result);
      }
      const reason = cleanText(body.reason);
      if (!reason) businessError("Mở lại kỳ bắt buộc nhập lý do");
      const result = await prisma.accountingPeriod.upsert({
        where: { period_branchCode: { period, branchCode } },
        create: { period, branchCode, status: "OPEN", reopenedBy: auth.session.name, reopenedAt: new Date(), reason },
        update: { status: "OPEN", reopenedBy: auth.session.name, reopenedAt: new Date(), reason },
      });
      await writeAuditLog({ session: auth.session, module: "FINANCE_OPERATIONS", action: "REOPEN_PERIOD", entityType: "AccountingPeriod", entityId: result.id, entityCode: `${period}-${branchCode}`, branchCode, message: reason });
      return NextResponse.json(result);
    }

    // Gỡ khoản chênh là XOÁ một bản ghi đã vào sổ, nên soi quyền "delete" chứ không phải
    // quyền tạo — người chỉ được nhập liệu không được phép rút một khoản ra khỏi chi phí.
    const auth = requireMenuAction(
      request,
      menuHref,
      action === "REMOVE_SETTLEMENT_ADJUSTMENTS"
        ? "delete"
        : ["POST_ACCRUAL", "POST_ACCRUAL_MONTH", "UNPOST_ACCRUAL", "UNPOST_ACCRUAL_MONTH", "UPDATE_ACCRUAL_PNL_ITEM", "UPDATE_ADJUSTMENT"].includes(action) ? "edit" : "create",
    );
    if (!auth.ok) return auth.response;

    if (action === "CREATE_ADJUSTMENT") {
      const entryDate = toDate(body.entryDate);
      const branchCode = cleanText(body.branchCode);
      const moneySourceCode = cleanText(body.moneySourceCode);
      if (!branchCode || !moneySourceCode || toNumber(body.amount) <= 0 || !cleanText(body.description)) businessError("Bút toán điều chỉnh thiếu thông tin bắt buộc");

      try {
        assertBranchAccess(auth.session, branchCode);
      } catch (e) {
        return NextResponse.json({ error: e instanceof Error ? e.message : "Lỗi" }, { status: 403 });
      }

      const moneySource = await prisma.masterDataItem.findFirst({
        where: { type: "MONEY_SOURCE", code: moneySourceCode, status: "ACTIVE" },
      });
      if (!moneySource || !moneySourceMatchesBranch(moneySource, branchCode)) {
        businessError(`Nguồn tiền [${moneySourceCode}] không tồn tại hoặc không thuộc cửa hàng đã chọn`);
      }
      // Trước đây chỉ cho chỉnh nguồn TIỀN MẶT. Nhưng khoản chênh vặt hay gặp nhất lại nằm ở
      // ngân hàng và ví (khách chuyển thiếu vài đồng), mà sổ quỹ vốn đã hiển thị đủ mọi nguồn
      // tiền — chặn ở đây chỉ làm kế toán không có đường ghi khoản chênh đó (khách hỏi 21/09/2026).
      const entryType = cleanText(body.entryType).toUpperCase() || "RECEIPT";
      if (!["RECEIPT", "PAYMENT"].includes(entryType)) businessError("Loại điều chỉnh chỉ nhận Thu (Tăng) hoặc Chi (Giảm)");
      const classification = await resolveAdjustmentCategory(
        entryType,
        cleanText(body.categoryCode).toUpperCase(),
        cleanText(body.pnlItemCode).toUpperCase(),
      );

      if (await isPeriodLocked(entryDate, branchCode)) businessError("Kỳ kế toán đã khóa");
      const dcqPrefix = voucherCodePrefix({ voucherType: "DCQ1", voucherDate: entryDate, branchCode });
      // `deletedAt: undefined` để client KHÔNG tự lọc mất phiếu đã xoá mềm: mã của chúng vẫn
      // nằm trong chỉ mục duy nhất, bỏ qua là cấp lại đúng mã đó rồi vỡ khi ghi.
      const issuedDcq = await prisma.cashbookAdjustment.findMany({ where: { code: { startsWith: dcqPrefix }, deletedAt: undefined }, select: { code: true } });
      const result = await prisma.cashbookAdjustment.create({
        data: {
          code: dcqPrefix + String(nextSeqFromCodes(issuedDcq.map((row) => row.code), dcqPrefix)).padStart(5, "0"),
          entryDate,
          entryType,
          branchCode,
          moneySourceCode,
          amount: toNumber(body.amount),
          categoryCode: classification.categoryCode,
          pnlItemCode: classification.pnlItemCode,
          description: cleanText(body.description),
          createdBy: auth.session.name,
        },
      });
      await writeAuditLog({ session: auth.session, module: "FINANCE_OPERATIONS", action: "CREATE_ADJUSTMENT", entityType: "CashbookAdjustment", entityId: result.id, entityCode: result.code, branchCode, metadata: { amount: result.amount, entryType: result.entryType, moneySourceCode: result.moneySourceCode } });
      return NextResponse.json(result, { status: 201 });
    }

    /**
     * Đẩy các khoản chênh vặt trên bảng "Tiền về đủ chưa" vào chi phí, nhiều dòng một lần.
     *
     * Khách chuyển thiếu vài đồng thì không có chứng từ nào đứng tên khoản đó: bảng báo cáo vẫn
     * hiện VỀ ĐỦ (chênh dưới 1.000 đ được bỏ qua) nhưng số dư ngân hàng trên sổ lệch dần so với
     * sao kê, và chi phí thì không bao giờ được ghi (khách hỏi 21/09/2026). Mỗi dòng sinh một
     * phiếu Điều chỉnh quỹ riêng theo đúng ngày + nguồn tiền để còn truy ngược được.
     */
    if (action === "CREATE_SETTLEMENT_ADJUSTMENTS") {
      const entries = (Array.isArray(body.entries) ? body.entries : []) as Array<Record<string, unknown>>;
      if (entries.length === 0) businessError("Chưa chọn dòng chênh lệch nào.");
      if (entries.length > 200) businessError("Mỗi lần chỉ xử tối đa 200 dòng.");
      const categoryCode = cleanText(body.categoryCode).toUpperCase();
      const pnlItemCode = cleanText(body.pnlItemCode).toUpperCase();
      // Bắt buộc HẠNG MỤC P&L: P&L chỉ tính những dòng có hạng mục, khai mỗi khoản mục thu/chi
      // thì khoản chênh vẫn không lên KQKD (luật chốt 20/09/2026).
      if (!pnlItemCode) businessError("Chọn hạng mục P&L cho khoản chênh — thiếu nó thì khoản này không lên P&L.");
      const classification = await resolveAdjustmentCategory("PAYMENT", categoryCode, pnlItemCode);

      const prepared = [];
      for (const entry of entries) {
        const entryDate = toDate(entry.entryDate);
        const branchCode = cleanText(entry.branchCode);
        const moneySourceCode = cleanText(entry.moneySourceCode);
        const amount = roundVnd(toNumber(entry.amount));
        if (!branchCode || !moneySourceCode) businessError("Dòng chênh lệch thiếu cửa hàng hoặc nguồn tiền.");
        if (amount <= 0) businessError(`Dòng ${moneySourceCode} có số chênh ${amount} — chỉ đẩy được khoản khách chuyển THIẾU vào chi phí.`);
        assertBranchAccess(auth.session, branchCode);
        const moneySource = await prisma.masterDataItem.findFirst({
          where: { type: "MONEY_SOURCE", code: moneySourceCode, status: "ACTIVE" },
        });
        if (!moneySource || !moneySourceMatchesBranch(moneySource, branchCode)) {
          businessError(`Nguồn tiền [${moneySourceCode}] không tồn tại hoặc không thuộc cửa hàng đã chọn`);
        }
        if (await isPeriodLocked(entryDate, branchCode)) businessError(`Kỳ kế toán của ${branchCode} ngày ${entryDate.toISOString().slice(0, 10)} đã khóa.`);
        prepared.push({ entryDate, branchCode, moneySourceCode, amount, sourceName: moneySource!.name || moneySourceCode });
      }

      const created = [];
      for (const entry of prepared) {
        const dcqPrefix = voucherCodePrefix({ voucherType: "DCQ1", voucherDate: entry.entryDate, branchCode: entry.branchCode });
        const issuedDcq = await prisma.cashbookAdjustment.findMany({ where: { code: { startsWith: dcqPrefix }, deletedAt: undefined }, select: { code: true } });
        const result = await prisma.cashbookAdjustment.create({
          data: {
            code: dcqPrefix + String(nextSeqFromCodes(issuedDcq.map((row) => row.code), dcqPrefix)).padStart(5, "0"),
            entryDate: entry.entryDate,
            entryType: "PAYMENT",
            branchCode: entry.branchCode,
            moneySourceCode: entry.moneySourceCode,
            amount: entry.amount,
            ...classification,
            // Đánh dấu nguồn để bảng "Tiền về đủ chưa" trừ lại đúng những khoản đã xử,
            // không cho tick lần hai rồi ghi chi phí hai lần cho cùng một khoản chênh.
            sourceType: "REVENUE_SETTLEMENT",
            description: cleanText(body.description)
              || `Chênh lệch tiền về ${entry.sourceName} ngày ${entry.entryDate.toLocaleDateString("vi-VN", { timeZone: "UTC" })}`,
            createdBy: auth.session.name,
          },
        });
        created.push(result);
        await writeAuditLog({
          session: auth.session, module: "FINANCE_OPERATIONS", action: "CREATE_ADJUSTMENT",
          entityType: "CashbookAdjustment", entityId: result.id, entityCode: result.code, branchCode: result.branchCode,
          metadata: { amount: result.amount, entryType: result.entryType, moneySourceCode: result.moneySourceCode, from: "REVENUE_SETTLEMENT" },
        });
      }
      return NextResponse.json({ count: created.length, total: created.reduce((sum, row) => sum + row.amount, 0), adjustments: created }, { status: 201 });
    }

    /**
     * Gỡ khoản chênh đã đưa vào chi phí, trả dòng "Tiền về đủ chưa" về đúng trạng thái VỀ THIẾU.
     *
     * Cần có vì khung phía trên giờ gom MỌI dòng còn thiếu tiền chứ không riêng chênh vài đồng
     * (khách chốt 21/09/2026), nên tick nhầm một dòng thật ra là "tiền chưa về" là chuyện sẽ xảy
     * ra. Không có đường gỡ thì khoản đó nằm vĩnh viễn trong chi phí.
     *
     * Xoá CẢ BÚT TOÁN: chỉ xoá bản ghi gốc thì số vẫn treo nguyên trên Tổng hợp chi phí và P&L
     * cho tới lần Đồng bộ ghi sổ kế tiếp — mà người gỡ thì tưởng đã xong.
     */
    if (action === "REMOVE_SETTLEMENT_ADJUSTMENTS") {
      const entries = (Array.isArray(body.entries) ? body.entries : []) as Array<Record<string, unknown>>;
      if (entries.length === 0) businessError("Chưa chọn khoản nào để gỡ.");
      if (entries.length > 200) businessError("Mỗi lần chỉ gỡ tối đa 200 dòng.");

      const targets = [];
      for (const entry of entries) {
        const entryDate = toDate(entry.entryDate);
        const branchCode = cleanText(entry.branchCode);
        const moneySourceCode = cleanText(entry.moneySourceCode);
        if (!branchCode || !moneySourceCode) businessError("Dòng cần gỡ thiếu cửa hàng hoặc nguồn tiền.");
        assertBranchAccess(auth.session, branchCode);
        if (await isPeriodLocked(entryDate, branchCode)) {
          businessError(`Kỳ kế toán của ${branchCode} ngày ${entryDate.toISOString().slice(0, 10)} đã khóa nên không gỡ được.`);
        }
        // Một ngày + một nguồn tiền có thể đã đẩy nhiều lần (đẩy thiếu rồi đẩy bù), gỡ hết.
        const rows = await prisma.cashbookAdjustment.findMany({
          where: { entryDate, branchCode, moneySourceCode, sourceType: REVENUE_SETTLEMENT_WRITEOFF_SOURCE },
        });
        targets.push(...rows);
      }
      if (targets.length === 0) businessError("Không tìm thấy khoản chênh nào đã đưa vào chi phí ở những dòng này.");

      const ids = targets.map((row) => row.id);
      await prisma.$transaction(async (tx) => {
        await tx.journalEntry.deleteMany({ where: { sourceType: "CASHBOOK_ADJUSTMENT", sourceId: { in: ids } } });
        await tx.cashbookAdjustment.deleteMany({ where: { id: { in: ids } } });
      });
      for (const row of targets) {
        await writeAuditLog({
          session: auth.session, module: "FINANCE_OPERATIONS", action: "DELETE_ADJUSTMENT",
          entityType: "CashbookAdjustment", entityId: row.id, entityCode: row.code, branchCode: row.branchCode,
          metadata: { amount: row.amount, moneySourceCode: row.moneySourceCode, from: "REVENUE_SETTLEMENT" },
        });
      }
      return NextResponse.json({ count: targets.length, total: targets.reduce((sum, row) => sum + row.amount, 0) });
    }

    /**
     * Sửa lại một phiếu điều chỉnh quỹ đã ghi, miễn kỳ còn mở.
     *
     * Phiếu DCQ không sinh bút toán, không sinh công nợ: số dư quỹ, sổ quỹ và Báo cáo nguồn
     * tiền đều tính lại từ chính bản ghi này mỗi lần đọc. Vì thế sửa tại chỗ là đủ, không cần
     * bắt kế toán ghi một phiếu đảo chiều rồi ghi lại phiếu đúng (làm sổ quỹ phình ba dòng
     * cho một lần nhập sai). Chặn duy nhất vẫn là khóa sổ.
     */
    if (action === "UPDATE_ADJUSTMENT") {
      const id = cleanText(body.id);
      const current = id ? await prisma.cashbookAdjustment.findUnique({ where: { id } }) : null;
      if (!current) businessError("Không tìm thấy phiếu điều chỉnh quỹ");

      const entryDate = toDate(body.entryDate);
      const entryType = cleanText(body.entryType).toUpperCase() || "RECEIPT";
      // Bỏ trống cửa hàng thì giữ nguyên cửa hàng cũ, để màn hình chỉ sửa số tiền vẫn gửi được.
      const branchCode = cleanText(body.branchCode) || current!.branchCode;
      const moneySourceCode = cleanText(body.moneySourceCode);
      const amount = toNumber(body.amount);
      const description = cleanText(body.description);
      if (!["RECEIPT", "PAYMENT"].includes(entryType)) businessError("Loại điều chỉnh chỉ nhận Thu (Tăng) hoặc Chi (Giảm)");
      if (!moneySourceCode || amount <= 0 || !description) businessError("Bút toán điều chỉnh thiếu thông tin bắt buộc");

      try {
        // Đổi cửa hàng thì phải có quyền ở CẢ hai đầu, nếu không sẽ đẩy được phiếu ra khỏi
        // phạm vi mình quản rồi không ai sửa lại được.
        assertBranchAccess(auth.session, current!.branchCode);
        assertBranchAccess(auth.session, branchCode);
      } catch (e) {
        // Bóc tiền tố BUSINESS: kẻo câu báo lỗi lộ ra ở dạng thô trên giao diện.
        return NextResponse.json({ error: e instanceof Error ? e.message.replace(/^BUSINESS:/, "") : "Lỗi" }, { status: 403 });
      }

      const moneySource = await prisma.masterDataItem.findFirst({
        where: { type: "MONEY_SOURCE", code: moneySourceCode, status: "ACTIVE" },
      });
      if (!moneySource || !moneySourceMatchesBranch(moneySource, branchCode)) {
        businessError(`Nguồn tiền [${moneySourceCode}] không tồn tại hoặc không thuộc cửa hàng đã chọn`);
      }

      // Khóa cả kỳ CŨ lẫn kỳ MỚI, ở cả cửa hàng cũ lẫn cửa hàng mới: rút phiếu ra khỏi một kỳ
      // đã chốt hay đẩy phiếu vào một kỳ đã chốt đều làm lệch số dư kỳ đó.
      for (const branch of [...new Set([current!.branchCode, branchCode])]) {
        if (await isPeriodLocked(current!.entryDate, branch) || await isPeriodLocked(entryDate, branch)) {
          businessError(`Kỳ kế toán của ${branch} ở ngày cũ hoặc ngày mới đã khóa, không thể sửa phiếu.`);
        }
      }

      const classification = await resolveAdjustmentCategory(
        entryType,
        body.categoryCode !== undefined ? cleanText(body.categoryCode).toUpperCase() : (current!.categoryCode || ""),
        body.pnlItemCode !== undefined ? cleanText(body.pnlItemCode).toUpperCase() : (current!.pnlItemCode || ""),
      );
      const updated = await prisma.cashbookAdjustment.updateMany({
        where: { id: current!.id, deletedAt: null },
        data: { entryDate, entryType, branchCode, moneySourceCode, amount, description, ...classification },
      });
      if (updated.count !== 1) businessError("Phiếu đã bị xóa bởi yêu cầu khác.");
      // Bỏ hạng mục P&L / khoản mục thì phiếu thôi sinh bút toán, nhưng Ghi sổ kỳ chỉ dựng bút
      // toán cho phiếu CÓ phân loại, không tự gỡ bút toán cũ -> gỡ ngay tại đây, kẻo khoản chênh
      // vẫn nằm trên P&L. (Kỳ khóa đã chặn ở trên, cả ngày cũ lẫn ngày mới.)
      if (!classification.categoryCode && !classification.pnlItemCode) {
        await prisma.journalEntry.deleteMany({ where: { sourceType: "CASHBOOK_ADJUSTMENT", sourceId: current!.id } });
      }
      const result = await prisma.cashbookAdjustment.findUniqueOrThrow({ where: { id: current!.id } });
      await writeAuditLog({
        session: auth.session,
        module: "FINANCE_OPERATIONS",
        action: "UPDATE_ADJUSTMENT",
        entityType: "CashbookAdjustment",
        entityId: result.id,
        entityCode: result.code,
        branchCode: result.branchCode,
        metadata: {
          before: { entryDate: current!.entryDate, entryType: current!.entryType, branchCode: current!.branchCode, moneySourceCode: current!.moneySourceCode, amount: current!.amount, description: current!.description, pnlItemCode: current!.pnlItemCode },
          after: { entryDate, entryType, branchCode, moneySourceCode, amount, description, pnlItemCode: classification.pnlItemCode },
        },
      });
      return NextResponse.json(result);
    }

    if (action === "CREATE_ACCRUAL") {
      const startPeriod = normalizePeriod(body.startPeriod);
      const numberOfPeriods = roundPeriodCount(body.numberOfPeriods);
      const totalAmount = toNumber(body.totalAmount);
      const branchCode = cleanText(body.branchCode);
      if (!startPeriod || numberOfPeriods <= 0 || totalAmount <= 0 || !cleanText(body.name) || !branchCode) businessError("Khoản trích trước thiếu thông tin bắt buộc");

      try {
        assertBranchAccess(auth.session, branchCode);
      } catch (e) {
        return NextResponse.json({ error: e instanceof Error ? e.message : "Lỗi" }, { status: 403 });
      }

      // Hạng mục P&L quyết định số phân bổ hàng kỳ đứng ở dòng chi phí nào; để trống thì bút
      // toán chỉ là 6428 trơ và rơi ra khỏi bảng Tổng hợp chi phí.
      const pnlItemCode = cleanText(body.pnlItemCode).toUpperCase() || null;
      if (pnlItemCode) {
        const pnlItem = await prisma.masterDataItem.findFirst({
          where: { type: "PNL_ITEM", code: pnlItemCode, status: "ACTIVE", deletedAt: null },
          select: { code: true },
        });
        if (!pnlItem) businessError(`Hạng mục P&L [${pnlItemCode}] không tồn tại hoặc đã ngừng hoạt động`);
      }

      const pbouPrefix = voucherCodePrefix({ voucherType: "PBOU", voucherDate: `${startPeriod}-01`, branchCode });
      const issuedPbou = await prisma.accrual.findMany({ where: { code: { startsWith: pbouPrefix }, deletedAt: undefined }, select: { code: true } });
      const result = await prisma.accrual.create({
        data: {
          code: pbouPrefix + String(nextSeqFromCodes(issuedPbou.map((row) => row.code), pbouPrefix)).padStart(5, "0"),
          name: cleanText(body.name),
          branchCode,
          categoryCode: cleanText(body.categoryCode) || "OPEX",
          pnlItemCode,
          departmentCode: pnlItemCode ? controlDepartmentOrNull(body.departmentCode) : null,
          totalAmount,
          startPeriod,
          numberOfPeriods,
          note: cleanText(body.note) || null,
          createdBy: auth.session.name,
          schedules: { create: buildAllocationSchedules(startPeriod, totalAmount, numberOfPeriods) },
        },
        include: { schedules: true },
      });
      await writeAuditLog({ session: auth.session, module: "FINANCE_OPERATIONS", action: "CREATE_ACCRUAL", entityType: "Accrual", entityId: result.id, entityCode: result.code, branchCode, metadata: { totalAmount, startPeriod, numberOfPeriods, pnlItemCode } });
      return NextResponse.json(result, { status: 201 });
    }

    // Khoản trích trước cũ chưa khai hạng mục P&L vẫn phải sửa được, nếu không các kỳ còn lại
    // của nó sẽ mãi nằm ngoài bảng Tổng hợp chi phí. Chỉ cho sửa đúng ô hạng mục.
    if (action === "UPDATE_ACCRUAL_PNL_ITEM") {
      const accrualId = cleanText(body.accrualId);
      const pnlItemCode = cleanText(body.pnlItemCode).toUpperCase() || null;
      const accrual = accrualId ? await prisma.accrual.findUnique({ where: { id: accrualId } }) : null;
      if (!accrual || accrual.deletedAt) businessError("Không tìm thấy khoản trích trước");

      try {
        assertBranchAccess(auth.session, accrual!.branchCode);
      } catch (e) {
        return NextResponse.json({ error: e instanceof Error ? e.message : "Lỗi" }, { status: 403 });
      }
      if (pnlItemCode) {
        const pnlItem = await prisma.masterDataItem.findFirst({
          where: { type: "PNL_ITEM", code: pnlItemCode, status: "ACTIVE", deletedAt: null },
          select: { code: true },
        });
        if (!pnlItem) businessError(`Hạng mục P&L [${pnlItemCode}] không tồn tại hoặc đã ngừng hoạt động`);
      }

      // Đổi hạng mục mà không gửi bộ phận thì bộ phận về theo hạng mục mới.
      const departmentCode = !pnlItemCode ? null
        : body.departmentCode !== undefined ? controlDepartmentOrNull(body.departmentCode)
          : pnlItemCode === accrual!.pnlItemCode ? accrual!.departmentCode : null;
      const updated = await prisma.accrual.update({ where: { id: accrual!.id }, data: { pnlItemCode, departmentCode } });
      await writeAuditLog({ session: auth.session, module: "FINANCE_OPERATIONS", action: "UPDATE_ACCRUAL_PNL_ITEM", entityType: "Accrual", entityId: updated.id, entityCode: updated.code, branchCode: updated.branchCode, metadata: { before: accrual!.pnlItemCode, after: pnlItemCode, departmentBefore: accrual!.departmentCode, departmentAfter: departmentCode } });
      return NextResponse.json(updated);
    }

    if (action === "POST_ACCRUAL") {
      const scheduleId = cleanText(body.scheduleId);
      const schedule = await prisma.accrualSchedule.findUnique({ where: { id: scheduleId }, include: { accrual: true } });
      if (!schedule) businessError("Không tìm thấy kỳ phân bổ");

      try {
        assertBranchAccess(auth.session, schedule.accrual.branchCode);
      } catch (e) {
        return NextResponse.json({ error: e instanceof Error ? e.message : "Lỗi" }, { status: 403 });
      }

      if (await isPeriodLocked(new Date(`${schedule.period}-01T00:00:00`), schedule.accrual.branchCode)) businessError("Kỳ kế toán đã khóa");
      const result = await prisma.accrualSchedule.update({ where: { id: scheduleId }, data: { status: "POSTED", postedAt: new Date() } });
      // Ghi sổ luôn, không chờ Đồng bộ ghi sổ — Tổng hợp chi phí/P&L chỉ đọc bút toán.
      await postAccrualScheduleJournals([{ ...result, accrual: schedule.accrual }], auth.session.name);
      const remaining = await prisma.accrualSchedule.count({ where: { accrualId: schedule.accrualId, status: "PLANNED" } });
      if (remaining === 0) await prisma.accrual.update({ where: { id: schedule.accrualId }, data: { status: "COMPLETED" } });
      await writeAuditLog({ session: auth.session, module: "FINANCE_OPERATIONS", action: "POST_ACCRUAL", entityType: "AccrualSchedule", entityId: result.id, entityCode: `${schedule.accrual.code}-${schedule.period}`, branchCode: schedule.accrual.branchCode, metadata: { period: schedule.period, amount: schedule.amount } });
      return NextResponse.json(result);
    }

    /**
     * Bỏ ghi nhận một kỳ phân bổ: đưa về "Chờ phân bổ" và XOÁ luôn bút toán phân bổ của kỳ đó.
     * Không xoá bút toán thì chi phí vẫn nằm trên P&L trong khi bảng lại ghi là chưa phân bổ.
     * Cần nút này vì ghi nhận hàng loạt theo tháng rất dễ lỡ tay, và khoản ghi nhầm kỳ/nhầm
     * khoản chỉ có cách gỡ ra ghi lại.
     */
    if (action === "UNPOST_ACCRUAL") {
      const scheduleId = cleanText(body.scheduleId);
      const schedule = scheduleId ? await prisma.accrualSchedule.findUnique({ where: { id: scheduleId }, include: { accrual: true } }) : null;
      if (!schedule) businessError("Không tìm thấy kỳ phân bổ");
      if (schedule!.status !== "POSTED") businessError("Kỳ phân bổ này chưa ghi nhận");

      try {
        assertBranchAccess(auth.session, schedule!.accrual.branchCode);
      } catch (e) {
        return NextResponse.json({ error: e instanceof Error ? e.message : "Lỗi" }, { status: 403 });
      }
      if (await isPeriodLocked(new Date(`${schedule!.period}-01T00:00:00`), schedule!.accrual.branchCode)) businessError("Kỳ kế toán đã khóa");

      // prismaRaw: bút toán phải XOÁ HẲN, không xoá mềm. JournalEntry unique theo
      // (sourceType, sourceId) — để lại bản ghi đã xoá mềm thì lần Đồng bộ ghi sổ sau không
      // tạo lại được bút toán cho chính kỳ này (đâm P2002). Cùng cách làm với mở lại phiếu
      // nộp tiền và xoá phiếu phân bổ chi phí.
      const result = await prismaRaw.$transaction(async (tx) => {
        await tx.journalEntry.deleteMany({ where: { sourceType: "ACCRUAL", sourceId: schedule!.id } });
        const updated = await tx.accrualSchedule.update({ where: { id: schedule!.id }, data: { status: "PLANNED", postedAt: null } });
        await tx.accrual.update({ where: { id: schedule!.accrualId }, data: { status: "ACTIVE" } });
        return updated;
      });
      await writeAuditLog({ session: auth.session, module: "FINANCE_OPERATIONS", action: "UNPOST_ACCRUAL", entityType: "AccrualSchedule", entityId: result.id, entityCode: `${schedule!.accrual.code}-${schedule!.period}`, branchCode: schedule!.accrual.branchCode, metadata: { period: schedule!.period, amount: schedule!.amount } });
      return NextResponse.json(result);
    }

    /**
     * Ghi nhận (hoặc bỏ ghi nhận) HÀNG LOẠT mọi kỳ phân bổ của một tháng, trong phạm vi cửa
     * hàng đang xem: khoản trả trước nhiều tới mức bấm từng dòng không xuể (yêu cầu 09/09/2026).
     *
     * Chỉ đụng vào dòng đang ở đúng trạng thái cần đổi, nên bấm lại nhiều lần không ghi trùng —
     * khoản mới thêm sau đó chỉ việc bấm lại đúng tháng ấy là xong. Cửa hàng nào đã khóa sổ thì
     * bỏ qua và trả về danh sách để màn hình nói rõ, chứ không chặn cả mẻ.
     */
    if (action === "POST_ACCRUAL_MONTH" || action === "UNPOST_ACCRUAL_MONTH") {
      const posting = action === "POST_ACCRUAL_MONTH";
      const period = normalizePeriod(cleanText(body.period));
      if (!period) businessError("Thiếu kỳ phân bổ cần ghi nhận");
      const accrualFilter = branchFilterForSession(auth.session, cleanText(body.branchCode));
      const schedules = await prisma.accrualSchedule.findMany({
        where: { period, status: posting ? "PLANNED" : "POSTED", accrual: { ...accrualFilter, deletedAt: null } },
        include: { accrual: true },
      });
      if (schedules.length === 0) {
        return NextResponse.json({ period, changed: 0, amount: 0, lockedBranches: [] });
      }

      const branches = [...new Set(schedules.map((row) => row.accrual.branchCode))];
      const lockedBranches: string[] = [];
      for (const branch of branches) {
        if (await isPeriodLocked(new Date(`${period}-01T00:00:00`), branch)) lockedBranches.push(branch);
      }
      const targets = schedules.filter((row) => !lockedBranches.includes(row.accrual.branchCode));
      if (targets.length === 0) businessError(`Kỳ ${period} đã khóa sổ ở các cửa hàng liên quan, không ghi nhận được`);

      const ids = targets.map((row) => row.id);
      // prismaRaw vì nhánh bỏ ghi nhận phải xoá HẲN bút toán — xem chú thích ở UNPOST_ACCRUAL.
      await prismaRaw.$transaction(async (tx) => {
        if (posting) {
          await tx.accrualSchedule.updateMany({ where: { id: { in: ids } }, data: { status: "POSTED", postedAt: new Date() } });
        } else {
          await tx.journalEntry.deleteMany({ where: { sourceType: "ACCRUAL", sourceId: { in: ids } } });
          await tx.accrualSchedule.updateMany({ where: { id: { in: ids } }, data: { status: "PLANNED", postedAt: null } });
        }
        const accrualIds = [...new Set(targets.map((row) => row.accrualId))];
        if (posting) {
          // Khoản nào vừa ghi nhận nốt kỳ cuối thì đóng lại, khoản còn kỳ chờ vẫn để ACTIVE.
          const stillPlanned = await tx.accrualSchedule.groupBy({ by: ["accrualId"], where: { accrualId: { in: accrualIds }, status: "PLANNED" }, _count: { _all: true } });
          const pending = new Set(stillPlanned.map((row) => row.accrualId));
          const completed = accrualIds.filter((id) => !pending.has(id));
          if (completed.length > 0) await tx.accrual.updateMany({ where: { id: { in: completed } }, data: { status: "COMPLETED" } });
        } else {
          await tx.accrual.updateMany({ where: { id: { in: accrualIds } }, data: { status: "ACTIVE" } });
        }
      });
      // Ghi sổ luôn các kỳ vừa ghi nhận (Bỏ ghi nhận thì bút toán đã xoá trong transaction trên).
      if (posting) await postAccrualScheduleJournals(targets, auth.session.name);

      const amount = targets.reduce((sum, row) => sum + row.amount, 0);
      await writeAuditLog({
        session: auth.session,
        module: "FINANCE_OPERATIONS",
        action,
        entityType: "AccrualSchedule",
        entityId: period,
        entityCode: `PHANBO-${period}`,
        branchCode: cleanText(body.branchCode) || "ALL",
        metadata: { period, changed: targets.length, amount, lockedBranches },
      });
      return NextResponse.json({ period, changed: targets.length, amount, lockedBranches });
    }

    businessError("Thao tác tài chính không hợp lệ");
  } catch (error) {
    const result = apiError(error);
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}
