"use client";

import DepartmentSelect from "@/components/DepartmentSelect";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatPeriodCount } from "@/lib/period-count";
import { inDateRange, periodInRange } from "@/lib/date-range";
import ExportExcelButton from "@/components/ExportExcelButton";
import { DateInput, MonthInput } from "@/components/DateInput";
import { storeLabel, updateDynamicBranches, visibleBranchScopeOptions, visibleStoreOptions } from "@/lib/branch-labels";
import { canPerformMenuAction, filterModuleTabs, isCashierSubject } from "@/lib/auth-demo";
import { useMenuTab } from "@/lib/menu-tab-event";
import { useModuleAuth } from "@/lib/use-module-auth";
import { filterCashierCashSources, filterMoneySources, isGrabMoneySource, moneySourceDebugLabel, moneySourceDisplayName, summaryMoneySourceGroups } from "@/lib/money-sources";
import CopyableText from "@/components/CopyableText";
import StickyFilterBar from "@/components/StickyFilterBar";
import { shiftLabels } from "@/lib/shifts";
import { normalizeCashflowCategoryType } from "@/lib/voucher-rules";
import { transferBranches } from "@/lib/internal-transfer";
import { checkWalletFeeRate } from "@/lib/wallet-settlement-allocation";
import { walletRevenueBucket } from "@/lib/wallet-revenue-reconciliation";
import type { ExpenseSummary } from "@/lib/expense-summary";
import type { CashSourceCheck } from "@/lib/cash-source-check";
import { CashSourceCheckPanel } from "@/components/reports/CashSourceCheckPanel";

import Link from "next/link";
import { ActionIcon } from "@/components/ActionIcon";
import { DocLink, docHref } from "@/components/DocLink";
import { FilterApplyButton } from "@/components/FilterApplyButton";
import { useAppliedFilters } from "@/lib/use-applied-filters";
import { ShowMoreRows, useRowLimit } from "@/components/ShowMoreRows";

/** Nguồn chi phí có mã chứng từ mở được bằng /open/<mã>. */
const LINKABLE_EXPENSE_SOURCES = new Set(["VOUCHER_CASH", "VOUCHER_BANK", "MONEY_TRANSFER", "ACCRUAL", "DEPRECIATION", "DEBT_PAYABLE", "INVENTORY", "ASSET"]);
type CashEntry = { id: string; date: string; createdAt: string; code: string; type: string; branchCode: string; moneySourceCode: string; description: string; pnlItemCode?: string | null; receipt: number; payment: number; balance: number };
type Schedule = { id: string; period: string; amount: number; status: string };
type Accrual = { id: string; code: string; name: string; branchCode: string; categoryCode: string; pnlItemCode: string | null; departmentCode?: string | null; totalAmount: number; startPeriod: string; numberOfPeriods: number; status: string; sourceType: string | null; schedules: Schedule[] };
type Check = { key: string; label: string; passed: boolean; count: number };
type MoneyTransferDenomination = { id: string; denomination: number; quantity: number; amount: number };
type MoneyTransfer = {
  id: string;
  code: string;
  transferDate: string;
  actualTransferDate?: string | null;
  branchCode: string;
  fromBranchCode?: string | null;
  toBranchCode?: string | null;
  fromMoneySourceCode: string;
  toMoneySourceCode: string;
  amount: number;
  feeAmount: number;
  /** Phần chi phí bán hàng Grab nằm trong feeAmount; phần còn lại là phí quẹt thẻ bán hàng. */
  grabExpenseAmount?: number;
  description: string;
  externalRef?: string | null;
  status: string;
  internalReceivableDebtCode?: string | null;
  internalPayableDebtCode?: string | null;
  transferPurpose?: string | null;
  depositTargetType?: string | null;
  sourceReportDate?: string | null;
  sourceShift?: string | null;
  /** Người bấm duyệt — hiện ở bảng phiếu đã duyệt để biết hỏi ai trước khi mở lại. */
  approvedBy?: string | null;
  denominations?: MoneyTransferDenomination[];
};
type OpeningBasis = { anchorPeriod: string | null; declaredThisPeriod: boolean };
type Data = { openingAmount: number; openingBasis: OpeningBasis; closingBalance: number; cashbook: CashEntry[]; accruals: Accrual[]; moneyTransfers: MoneyTransfer[]; accountingPeriod: { status: string; closedBy?: string; closedAt?: string }; checklist: Check[]; expenseSummary: ExpenseSummary };
const emptyExpenseSummary: ExpenseSummary = { period: "", branchCode: "ALL", postedTotal: 0, pendingTotal: 0, unclassifiedTotal: 0, unclassifiedLines: 0, bySource: [], byLine: [], pending: [], details: [] };
/** Bộ lọc bảng chi tiết chi phí: rỗng = không lọc. */
type ExpenseDetailFilter = { source: string; line: string; item: string; query: string };
const emptyExpenseDetailFilter: ExpenseDetailFilter = { source: "", line: "", item: "", query: "" };
type MasterDataOption = { id: string; type: string; code: string; name: string; group: string | null; branch: string | null; status?: string; summarySourceName?: string | null; controlDepartment?: string | null; controlGroup?: string | null };
type CashDepositEditForm = {
  transfer: MoneyTransfer;
  depositTargetType: "PKT" | "CO";
  fromMoneySourceCode: string;
  toMoneySourceCode: string;
  denominations: Array<{ denomination: number; quantity: string }>;
};
type InternalTransferEditForm = {
  transfer: MoneyTransfer;
  transferDate: string;
  fromMoneySourceCode: string;
  toMoneySourceCode: string;
  amount: string;
  externalRef: string;
  description: string;
};
/**
 * Form sửa một phiếu điều chỉnh quỹ (DCQ) đang có trên sổ. Giữ lại mã phiếu để hiển thị,
 * còn lại là đúng các ô của form tạo mới: nhập sai ô nào thì sửa lại ô đó.
 */
type AdjustmentEditForm = {
  id: string;
  code: string;
  entryDate: string;
  entryType: string;
  branchCode: string;
  moneySourceCode: string;
  amount: string;
  description: string;
  pnlItemCode: string;
};

const money = (value: number) => new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 }).format(value);
/** Kỳ liền trước, dạng YYYY-MM. Tự tính tại đây để màn client không phải kéo theo lib server. */
const previousPeriod = (period: string) => {
  const [year, month] = period.split("-").map(Number);
  const date = new Date(year, (month || 1) - 2, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
};
const WALLET_GRAB_EXPENSE_LABEL = "Chi phí bán hàng Grab";
const WALLET_CARD_FEE_LABEL = "Chi phí quẹt thẻ bán hàng";
/**
 * Phí của phiếu quyết toán ví gọi đúng tên khoản mục nó sẽ vào trên Báo cáo nguồn tiền:
 * phần chi phí bán hàng Grab tách riêng, phần còn lại là phí quẹt thẻ bán hàng. Phiếu nộp
 * tiền mặt vẫn là chênh lệch làm tròn như cũ.
 */
function transferFeeLabels(transfer: MoneyTransfer, fromSourceName?: string | null) {
  if (transfer.transferPurpose !== "WALLET_SETTLEMENT") {
    return [{ label: "Chi phí làm tròn", amount: transfer.feeAmount }];
  }
  const grabExpense = transfer.grabExpenseAmount || 0;
  const cardFee = transfer.feeAmount - grabExpense;
  if (grabExpense && cardFee) {
    return [{ label: WALLET_GRAB_EXPENSE_LABEL, amount: grabExpense }, { label: WALLET_CARD_FEE_LABEL, amount: cardFee }];
  }
  if (grabExpense) return [{ label: WALLET_GRAB_EXPENSE_LABEL, amount: grabExpense }];
  // Chưa tách phần Grab thì cả cục phí về khoản mục của ví: ví Grab -> Grab, còn lại -> quẹt thẻ.
  return [{
    label: isGrabMoneySource(transfer.fromMoneySourceCode, fromSourceName) ? WALLET_GRAB_EXPENSE_LABEL : WALLET_CARD_FEE_LABEL,
    amount: transfer.feeAmount,
  }];
}
/**
 * Nguồn tiền được chọn cho phiếu điều tiền: gồm nguồn của cửa hàng phiếu và của cửa hàng
 * bên kia khi đây là phiếu liên nhà hàng, để sửa phiếu không làm mất nguồn của bên nhận.
 */
const transferSourceOptions = (sources: MasterDataOption[], transfer: MoneyTransfer) => {
  const { fromBranchCode, toBranchCode } = transferBranches(transfer);
  const branches = [...new Set([transfer.branchCode, fromBranchCode, toBranchCode])];
  const seen = new Set<string>();
  return branches.flatMap((branch) => filterMoneySources(sources, branch)
    .filter((source) => {
      if (seen.has(source.code)) return false;
      seen.add(source.code);
      return true;
    })
    .map((source) => ({ source, branch })));
};
/** Tiêu đề theo màn — mỗi tab giờ là một mục menu riêng nên đầu trang phải nói đúng màn đang mở. */
const screenTitles: Record<string, { title: string; subtitle: string }> = {
  cashbook: { title: "Sổ quỹ", subtitle: "Sổ quỹ theo nguồn tiền: thu, chi, điều tiền và số dư từng ngày" },
  accruals: { title: "Trích trước & Phân bổ", subtitle: "Chi phí trả trước, lịch phân bổ theo kỳ và ghi nhận phân bổ" },
  expenses: { title: "Tổng hợp chi phí", subtitle: "Chi phí trong kỳ theo nguồn ghi nhận và hạng mục P&L" },
  closing: { title: "Khóa sổ kỳ kế toán", subtitle: "Kiểm tra cuối kỳ và khóa / mở khóa kỳ kế toán" },
};
const cashDepositTargetLabels: Record<string, string> = { PKT: "Nộp Tiền PKT", CO: "Nộp Tiền Cô" };
const cashDepositDenominations = [500000, 200000, 100000, 50000, 20000, 10000, 5000, 2000, 1000];

export default function FinanceOperationsPage() {
  const href = "/finance-operations";
  const { user, loading } = useModuleAuth(href);

  const [active, setActive] = useState("cashbook");
  /**
   * Thanh lọc chung: kỳ, cửa hàng, khoảng ngày nằm trong kỳ kế toán và một nguồn tiền cụ thể.
   * Bộ lọc chỉ chạy khi bấm Lọc (khách 28/10/2026).
   */
  const filters = useAppliedFilters({
    period: new Date().toISOString().slice(0, 7),
    branchCode: "ALL",
    startDate: "",
    endDate: "",
    cashbookSource: "",
  });
  const { period, branchCode, cashbookSource, startDate: cashbookStartDate, endDate: cashbookEndDate } = filters.applied;
  const [data, setData] = useState<Data>({ openingAmount: 0, openingBasis: { anchorPeriod: null, declaredThisPeriod: false }, closingBalance: 0, cashbook: [], accruals: [], moneyTransfers: [], accountingPeriod: { status: "OPEN" }, checklist: [], expenseSummary: emptyExpenseSummary });
  const [message, setMessage] = useState("");
  // Thanh lọc riêng của bảng chi tiết chi phí, cũng chỉ chạy khi bấm Lọc.
  const expenseFilters = useAppliedFilters<ExpenseDetailFilter>(emptyExpenseDetailFilter);
  const expenseFilter = expenseFilters.applied;
  /**
   * Ô "Khoảng thời gian" trên thanh lọc áp cho MỌI bảng chi tiết của màn (khách yêu cầu
   * 03/10/2026): sổ quỹ, điều tiền chờ duyệt, nộp tiền đã duyệt, chi tiết chi phí.
   */
  const selectedRange = { from: cashbookStartDate, to: cashbookEndDate };
  const inSelectedRange = (date: string | null | undefined) => inDateRange(date, selectedRange);
  /** Khoản trích trước có ít nhất một kỳ phân bổ nằm trong khoảng; bảng lịch chỉ hiện các kỳ đó. */
  /** Khoản phân bổ được trỏ tới từ link chứng từ (?accrual=PB-…). */
  const [accrualFocus, setAccrualFocus] = useState("");
  // Link chứng từ PB-… (/open/<mã>, khách 27/10/2026): chỉ hiện đúng khoản đó, bỏ qua khoảng kỳ.
  const visibleAccruals = accrualFocus
    ? data.accruals.filter((row) => row.code === accrualFocus)
    : data.accruals.filter((row) => row.schedules.some((schedule) => periodInRange(schedule.period, selectedRange)) || (!selectedRange.from && !selectedRange.to));
  const expenseDetailRows = useMemo(() => {
    const query = expenseFilter.query.trim().toLowerCase();
    const range = { from: cashbookStartDate, to: cashbookEndDate };
    return (data.expenseSummary.details || []).filter((row) =>
      inDateRange(row.date, range)
      && (!expenseFilter.source || row.sourceKey === expenseFilter.source)
      && (!expenseFilter.line || row.lineKey === expenseFilter.line)
      && (!expenseFilter.item || row.itemCode === expenseFilter.item)
      && (!query || [row.entryCode, row.sourceCode, row.description, row.partnerCode, row.accountCode, row.itemName]
        .some((value) => (value || "").toLowerCase().includes(query))));
  }, [data.expenseSummary.details, expenseFilter, cashbookStartDate, cashbookEndDate]);
  const expenseDetailTotal = useMemo(() => expenseDetailRows.reduce((sum, row) => sum + row.amount, 0), [expenseDetailRows]);
  const expenseFilterActive = Boolean(expenseFilter.source || expenseFilter.line || expenseFilter.item || expenseFilter.query.trim());
  /** Từ hai bảng gom bấm xuống bảng chi tiết với bộ lọc tương ứng. */
  const focusExpenseDetail = (patch: Partial<ExpenseDetailFilter>) => {
    expenseFilters.applyNow({ ...emptyExpenseDetailFilter, ...patch });
    window.setTimeout(() => document.getElementById("expense-detail-section")?.scrollIntoView({ behavior: "smooth", block: "start" }), 0);
  };
  // Ô tìm mã phiếu ở tab Dòng tiền: Enter hoặc Lọc mới tìm.
  const transferFilters = useAppliedFilters({ transferQuery: "" });
  const { transferQuery } = transferFilters.applied;
  const { applyNow: applyMainFiltersNow } = filters;
  const { applyNow: applyTransferFiltersNow } = transferFilters;
  const [submitting, setSubmitting] = useState(false);
  const [editingCashDeposit, setEditingCashDeposit] = useState<CashDepositEditForm | null>(null);
  const [editingInternalTransfer, setEditingInternalTransfer] = useState<InternalTransferEditForm | null>(null);
  const [editingAdjustment, setEditingAdjustment] = useState<AdjustmentEditForm | null>(null);
  const [selectedCashDepositIds, setSelectedCashDepositIds] = useState<string[]>([]);
  const [cashApproval, setCashApproval] = useState<{ ids: string[]; actualTransferDate: string } | null>(null);
  const [moneySources, setMoneySources] = useState<MasterDataOption[]>([]);
  /** Tra tên nguồn tiền theo mã: nhãn phí quyết toán ví đọc theo cả mã lẫn tên, giống báo cáo. */
  const moneySourceNameByCode = useMemo(() => new Map(moneySources.map((row) => [row.code, row.name])), [moneySources]);
  const [feeCategories, setFeeCategories] = useState<MasterDataOption[]>([]);
  /** Khoản mục THU, để phiếu điều chỉnh quỹ chiều Thu (Tăng) cũng khai được khoản mục. */
  const [receiptCategories, setReceiptCategories] = useState<MasterDataOption[]>([]);
  /** Hạng mục P&L để gắn cho khoản trích trước; thiếu nó thì số phân bổ không lên bảng chi phí. */
  const [pnlItems, setPnlItems] = useState<MasterDataOption[]>([]);
  /**
   * Toàn bộ hạng mục P&L kèm NHÓM ĐÃ SUY RA từ nhóm cha.
   *
   * Hạng mục khai ở màn Danh mục thường chỉ chọn nhóm cha (`subGroup`), ô `group` của chính nó
   * để trống — lọc thẳng theo `group` là mất gần hết danh sách. Phiếu điều chỉnh quỹ dùng bản
   * đã suy ra này, đồng thời cần cả nhóm Thu nhập khác cho chiều Thu (Tăng).
   */
  const [pnlItemsWithGroup, setPnlItemsWithGroup] = useState<Array<MasterDataOption & { effectiveGroup: string }>>([]);
  const [settlement, setSettlement] = useState({
    transferDate: new Date().toISOString().slice(0, 10),
    branchCode: "",
    fromMoneySourceCode: "",
    toMoneySourceCode: "",
    grossAmount: "",
    amount: "",
    feeCategoryCode: "",
    externalRef: "",
    acknowledgeHighFee: false,
  });

  const [adjustment, setAdjustment] = useState({
    entryDate: new Date().toISOString().slice(0, 10),
    entryType: "RECEIPT",
    // Cửa hàng/quỹ để trống: hai ô này bám theo bộ lọc "Phạm vi cửa hàng" của trang
    // (xem adjustmentBranchCode), không đặt cứng một cửa hàng nào.
    branchCode: "",
    moneySourceCode: "",
    amount: "1000000",
    // Khoản mục: để trống thì phiếu chỉ chỉnh số dư quỹ, không lên P&L (cách cũ).
    categoryCode: "",
    pnlItemCode: "",
    description: "Điều chỉnh kiểm kê quỹ",
  });

  /** "2026-09" -> "09/2026" cho câu thông báo, đọc giống ô chọn tháng. */
  const monthLabel = (value: string) => `${value.slice(5, 7)}/${value.slice(0, 4)}`;
  /** Tháng đang ngắm của thanh "Ghi nhận theo tháng" ở tab Trích trước & Phân bổ. */
  const [accrualBulkPeriod, setAccrualBulkPeriod] = useState(new Date().toISOString().slice(0, 7));
  /**
   * Số kỳ phân bổ của tháng đang ngắm, tách theo trạng thái — nút bấm nói thẳng sẽ đụng vào
   * bao nhiêu dòng, bao nhiêu tiền, thay vì bấm xong mới biết.
   */
  const accrualBulkStats = useMemo(() => {
    const stats = { planned: 0, plannedAmount: 0, posted: 0, postedAmount: 0 };
    for (const row of data.accruals) {
      for (const schedule of row.schedules) {
        if (schedule.period !== accrualBulkPeriod) continue;
        if (schedule.status === "POSTED") { stats.posted += 1; stats.postedAmount += schedule.amount; }
        else { stats.planned += 1; stats.plannedAmount += schedule.amount; }
      }
    }
    return stats;
  }, [data.accruals, accrualBulkPeriod]);

  const [accrual, setAccrual] = useState({
    name: "Chi phí trả trước",
    branchCode: "HCM",
    categoryCode: "",
    pnlItemCode: "",
    departmentCode: "",
    totalAmount: "12000000",
    startPeriod: new Date().toISOString().slice(0, 7),
    numberOfPeriods: "12",
    note: "",
  });

  // Khoản trích trước cũ lưu nhóm P&L (OPEX/CAPEX/COGS) chứ chưa gắn khoản mục chi cụ thể,
  // nên khi không tra được tên trong danh mục thì vẫn hiển thị nguyên mã đã lưu.
  const feeCategoryLabel = useCallback(
    (code: string) => feeCategories.find((category) => category.code === code)?.name || code,
    [feeCategories],
  );

  // Khoảng ngày chỉ có nghĩa trong kỳ đang xem, còn nguồn tiền gắn với cửa hàng -> đổi thì bỏ lọc cũ.
  const changePeriod = (value: string) => {
    filters.update({ period: value, startDate: "", endDate: "" });
  };
  const changeBranchScope = (value: string) => {
    filters.update({ branchCode: value, cashbookSource: "" });
  };

  /**
   * Thu ngân chỉ nhìn thấy quỹ tiền mặt của thu ngân — cùng danh sách với màn "Thu chi ngày".
   * API cũng lọc y hệt, chỗ này chỉ để ô lọc không chào những quỹ chọn vào cũng ra sổ trống.
   */
  const cashierScoped = isCashierSubject(user);
  // Ô Nguồn tiền đi theo cửa hàng đang chọn trên thanh lọc (bản nháp, chưa bấm Lọc).
  const draftBranchCode = filters.draft.branchCode;
  const cashbookSourceOptions = useMemo(
    () => (cashierScoped
      ? filterCashierCashSources(moneySources, draftBranchCode)
      : filterMoneySources(moneySources, draftBranchCode)),
    [moneySources, draftBranchCode, cashierScoped],
  );
  /** Nhóm "Nguồn tiền tổng": chọn một dòng là lọc được cả cụm nguồn chi tiết cùng tài khoản. */
  const cashbookSummaryGroups = useMemo(
    () => summaryMoneySourceGroups(cashbookSourceOptions),
    [cashbookSourceOptions],
  );
  // Sổ quỹ chỉ hiển thị "Nguồn tiền tổng" trên từng dòng (chốt meeting 22/08/2026): chuyển
  // khoản hay quẹt thẻ chỉ là phương thức thanh toán, số cuối cùng vẫn về một tài khoản.
  // Nguồn chi tiết vẫn tra được ở ô lọc và tooltip của dòng.
  const moneySourceSummaryLabel = useMemo(() => {
    const labels = new Map<string, string>();
    for (const source of moneySources) {
      labels.set(source.code, (source.summarySourceName || "").trim() || moneySourceDisplayName(source));
    }
    return labels;
  }, [moneySources]);
  /**
   * Form Điều chỉnh quỹ luôn bám theo bộ lọc "Phạm vi cửa hàng" của trang.
   *
   * Trước đây form giữ cửa hàng riêng: chọn Asa trên thanh lọc mà form vẫn còn Nam Mê của lần
   * trước, ô Nguồn tiền cũng vẫn liệt kê quỹ của Nam Mê — người dùng ghi kiểm kê vào quỹ của
   * cửa hàng khác lúc nào không hay. Chỉ khi lọc "Tất cả cửa hàng" thì form mới để tự chọn.
   */
  const adjustmentBranchCode = branchCode === "ALL" ? adjustment.branchCode : branchCode;
  /**
   * Nguồn tiền chỉnh được: MỌI nguồn của cửa hàng, không riêng tiền mặt.
   * Khoản chênh vặt hay gặp nhất nằm ở ngân hàng và ví (khách chuyển thiếu vài đồng), mà sổ quỹ
   * vốn đã hiển thị đủ mọi nguồn — chặn ở tiền mặt chỉ làm kế toán không có đường ghi khoản đó.
   */
  /**
   * Hạng mục P&L khai được cho phiếu điều chỉnh: Chi (Giảm) nhận nhóm chi phí, Thu (Tăng) nhận
   * Thu nhập khác — cùng luật với phiếu thu/chi, khai ngược là khoản chênh đứng nhầm hẳn một
   * khối trên KQKD.
   */
  const adjustmentPnlItems = useMemo(() => {
    const allowed = adjustment.entryType === "PAYMENT" ? ["OPEX", "COGS", "OTHER_EXPENSE"] : ["OTHER_INCOME"];
    return pnlItemsWithGroup.filter((item) => allowed.includes(item.effectiveGroup));
  }, [pnlItemsWithGroup, adjustment.entryType]);

  // Hạng mục P&L của hộp thoại Sửa: cùng luật nhóm với form tạo, theo loại điều chỉnh đang chọn.
  const editingAdjustmentPnlItems = useMemo(() => {
    if (!editingAdjustment) return [];
    const allowed = editingAdjustment.entryType === "PAYMENT" ? ["OPEX", "COGS", "OTHER_EXPENSE"] : ["OTHER_INCOME"];
    return pnlItemsWithGroup.filter((item) => allowed.includes(item.effectiveGroup));
  }, [pnlItemsWithGroup, editingAdjustment]);

  const adjustmentCashSources = useMemo(
    () => filterMoneySources(moneySources, adjustmentBranchCode, ["CASH", "BANK", "WALLET"]),
    [moneySources, adjustmentBranchCode],
  );
  // Quỹ đã chọn của cửa hàng cũ không còn hợp lệ sau khi đổi cửa hàng -> rơi về quỹ đầu tiên.
  const adjustmentMoneySourceCode = adjustmentCashSources.some((source) => source.code === adjustment.moneySourceCode)
    ? adjustment.moneySourceCode
    : (adjustmentCashSources[0]?.code || "");

  const cashbookRangeInvalid = Boolean(
    filters.draft.startDate && filters.draft.endDate && filters.draft.startDate > filters.draft.endDate,
  );
  const hasCashbookRange = Boolean(cashbookStartDate || cashbookEndDate);
  /**
   * Số dư đầu kỳ chỉ khai tay một lần ở kỳ gốc, các kỳ sau kế thừa số dư cuối kỳ trước.
   * Ghi rõ số đang đứng đây đến từ đâu để không ai đi nhập lại số dư mỗi tháng nữa.
   */
  const openingBasisHint = useMemo(() => {
    const { anchorPeriod, declaredThisPeriod } = data.openingBasis;
    const label = (value: string) => `${value.slice(5, 7)}/${value.slice(0, 4)}`;
    const previous = label(previousPeriod(period));
    if (declaredThisPeriod) return { label: `Khai số dư gốc kỳ ${label(period)}`, title: "Kỳ này có bản khai số dư đầu kỳ nhập tay — thường chỉ dùng cho kỳ đầu tiên dùng hệ thống hoặc khi cần chốt lại sổ." };
    if (anchorPeriod) return { label: `Kế thừa số dư cuối kỳ ${previous}`, title: `Số dư gốc khai ở kỳ ${label(anchorPeriod)}, cộng toàn bộ phát sinh thu/chi/điều tiền tới hết kỳ ${previous}.` };
    return { label: "Chưa khai số dư gốc — đang cộng từ phát sinh", title: "Chưa có bản khai số dư đầu kỳ nào cho phạm vi này. Số đang hiện là tổng phát sinh thu/chi/điều tiền trước kỳ này. Vào màn Số dư đầu kỳ khai một lần cho kỳ đầu tiên dùng hệ thống." };
  }, [data.openingBasis, period]);

  const visibleTabs = useMemo(() => filterModuleTabs(user, href), [user]);
  const normalizedTransferQuery = transferQuery.trim().toLowerCase();
  const transferCodeQuery = transferQuery.replace(/[\s\u200B-\u200D\uFEFF]/g, "").toLowerCase();
  const filteredCashbook = useMemo(() => {
    if (!normalizedTransferQuery) return data.cashbook;
    return data.cashbook.filter((row) => [row.code, row.moneySourceCode, moneySourceSummaryLabel.get(row.moneySourceCode) || "", row.description]
      .some((value) => value.toLowerCase().includes(normalizedTransferQuery))
      || (transferCodeQuery.length > 0 && row.code.toLowerCase().includes(transferCodeQuery)));
  }, [data.cashbook, normalizedTransferQuery, transferCodeQuery, moneySourceSummaryLabel]);
  // Sổ quỹ cả tháng (chọn Tất cả cửa hàng) có thể hàng nghìn dòng: vẽ 200 dòng một lượt (29/10/2026).
  const cashbookRows = useRowLimit(200, `${period}|${normalizedTransferQuery}|${data.cashbook.length}`);
  /**
   * Mã dán từ Excel/Zalo hay dính khoảng trắng hoặc ký tự vô hình ở giữa, và người dùng hay chỉ
   * gõ đuôi số (00057). Trước đây phải gõ khớp tuyệt đối cả mã mới hiện khung chi tiết, nên khách
   * báo "ô tìm không hoạt động". Giờ: khớp đúng mã trước, không có thì nhận khi chỉ đúng MỘT phiếu
   * quyết toán ví chứa đoạn đã gõ.
   */
  const selectedTransfer = useMemo(() => {
    if (!transferCodeQuery) return null;
    const exact = data.moneyTransfers.find((row) => row.code.toLowerCase() === transferCodeQuery);
    if (exact) return exact;
    const partial = data.moneyTransfers.filter((row) => row.transferPurpose === "WALLET_SETTLEMENT"
      && row.code.toLowerCase().includes(transferCodeQuery));
    return partial.length === 1 ? partial[0] : null;
  }, [data.moneyTransfers, transferCodeQuery]);
  const transferSearchHint = useMemo(() => {
    if (transferCodeQuery.length < 3 || selectedTransfer) return "";
    const matches = data.moneyTransfers.filter((row) => row.transferPurpose === "WALLET_SETTLEMENT"
      && row.code.toLowerCase().includes(transferCodeQuery));
    if (matches.length > 1) return `Có ${matches.length} phiếu quyết toán ví chứa "${transferQuery.trim()}", gõ đủ mã để mở chi tiết.`;
    if (!/^qtvi/.test(transferCodeQuery)) return "";
    return `Không thấy phiếu ${transferQuery.trim()} trong kỳ ${period.slice(5, 7)}/${period.slice(0, 4)} của phạm vi cửa hàng đang chọn. Kiểm tra lại Kỳ kế toán và Cửa hàng trên thanh lọc.`;
  }, [data.moneyTransfers, period, selectedTransfer, transferCodeQuery, transferQuery]);
  const pendingCashDeposits = useMemo(
    () => data.moneyTransfers.filter((row) => row.status === "PENDING_REVIEW" && row.transferPurpose === "CASH_DEPOSIT"
      && inDateRange(row.transferDate, { from: cashbookStartDate, to: cashbookEndDate })),
    [data.moneyTransfers, cashbookStartDate, cashbookEndDate],
  );
  /** Phiếu nộp tiền đã duyệt trong kỳ — nơi duy nhất mở lại được khi duyệt xong mới thấy sai. */
  // Xếp TĂNG DẦN theo ngày nộp (ngày kế toán điền = ngày ghi sổ, khách 21/10/2026), cùng ngày theo
  // ngày chứng từ rồi mã; lọc khoảng ngày cũng theo ngày nộp cho khớp sổ quỹ.
  const approvedCashDeposits = useMemo(
    () => data.moneyTransfers
      .filter((row) => row.status === "APPROVED" && row.transferPurpose === "CASH_DEPOSIT"
        && inDateRange(row.actualTransferDate || row.transferDate, { from: cashbookStartDate, to: cashbookEndDate }))
      .sort((a, b) => String(a.actualTransferDate || a.transferDate).localeCompare(String(b.actualTransferDate || b.transferDate))
        || String(a.transferDate).localeCompare(String(b.transferDate))
        || a.code.localeCompare(b.code)),
    [data.moneyTransfers, cashbookStartDate, cashbookEndDate],
  );
  /** Tên nguồn tiền thay cho mã (khách 21/10/2026); mã hiện nhỏ bên dưới để còn đối chiếu. */
  const sourceCell = (code: string) => (
    <>
      <p>{moneySourceNameByCode.get(code) || code}</p>
      {moneySourceNameByCode.has(code) && <p className="text-[10px] text-slate-400">{code}</p>}
    </>
  );
  const activeSelectedCashDepositIds = useMemo(() => {
    const eligibleIds = new Set(pendingCashDeposits.map((row) => row.id));
    return selectedCashDepositIds.filter((id) => eligibleIds.has(id));
  }, [pendingCashDeposits, selectedCashDepositIds]);
  /**
   * Tổng của riêng các phiếu đang tick, để kế toán đối chiếu với số tiền bó lại đem nộp
   * trước khi bấm duyệt. Cộng cả clear vì đó mới là số thực nộp sau chi phí làm tròn.
   */
  const selectedCashDepositTotals = useMemo(() => {
    const selected = new Set(activeSelectedCashDepositIds);
    return pendingCashDeposits.filter((row) => selected.has(row.id)).reduce(
      (sum, row) => ({ count: sum.count + 1, amount: sum.amount + row.amount, feeAmount: sum.feeAmount + row.feeAmount }),
      { count: 0, amount: 0, feeAmount: 0 },
    );
  }, [pendingCashDeposits, activeSelectedCashDepositIds]);

  // Deep-link từ màn Đối soát: mở đúng kỳ/cửa hàng và định vị phiếu QTVI thay vì chỉ mở trang chung.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const linkedPeriod = params.get("period") || "";
    const linkedBranch = params.get("branchCode") || "";
    const linkedTransfer = params.get("transfer") || "";
    const linkedTab = params.get("tab") || "";
    const linkedAccrual = params.get("accrual") || "";
    window.setTimeout(() => {
      if (linkedAccrual) setAccrualFocus(linkedAccrual);
      if (linkedTab) setActive(linkedTab);
      if (/^\d{4}-\d{2}$/.test(linkedPeriod)) applyMainFiltersNow({ period: linkedPeriod });
      if (linkedBranch) applyMainFiltersNow({ branchCode: linkedBranch });
      if (linkedTransfer) applyTransferFiltersNow({ transferQuery: linkedTransfer });
    }, 0);
  }, [applyMainFiltersNow, applyTransferFiltersNow]);

  // Bấm mục menu khác của cùng trang (Sổ quỹ -> Trích trước & Phân bổ...): đổi màn tại chỗ.
  useMenuTab(href, (tab) => {
    if (!tab) return;
    setActive(tab);
    setMessage("");
  });

  // Tab mặc định có thể nằm ngoài quyền -> chuyển về tab đầu tiên được phép.
  useEffect(() => {
    if (visibleTabs.length === 0) return;
    if (visibleTabs.some((tab) => tab.id === active)) return;
    const fallback = visibleTabs[0].id;
    window.setTimeout(() => setActive(fallback), 0);
  }, [active, visibleTabs]);
  const canCreate = user ? canPerformMenuAction(user, href, "create") : false;
  const canEdit = user ? canPerformMenuAction(user, href, "edit") : false;
  const canClose = user?.role === "Admin";
  const canApproveTransfer = user ? canPerformMenuAction(user, href, "approve") : false;
  /**
   * Nút "Sửa" của dòng điều chỉnh quỹ: cần quyền sửa và kỳ đang xem còn mở. Kỳ đã khóa thì
   * ẩn nút thay vì để người dùng bấm vào rồi nhận lỗi từ API.
   */
  const canEditAdjustment = canEdit && data.accountingPeriod.status !== "CLOSED";
  /** Quỹ tiền mặt được chọn cho phiếu điều chỉnh đang sửa, theo cửa hàng đang chọn trong form. */
  const editingAdjustmentSources = useMemo(
    () => (editingAdjustment ? filterMoneySources(moneySources, editingAdjustment.branchCode, ["CASH"]) : []),
    [moneySources, editingAdjustment],
  );

  /**
   * Chỉ nhận kết quả của lần tải MỚI NHẤT (khách 20/10/2026): đổi "Tất cả cửa hàng" sang NAM MÊ
   * thì yêu cầu "Tất cả" (nặng, về sau) ghi đè số NAM MÊ — ô lọc ghi NAM MÊ mà bảng COGS lẫn phiếu ASA.
   */
  const loadSeq = useRef(0);
  const loadData = useCallback(async () => {
    // Từ ngày lớn hơn đến ngày thì không gọi API, tránh hiển thị sổ quỹ rỗng gây hiểu nhầm mất dữ liệu.
    if (cashbookStartDate && cashbookEndDate && cashbookStartDate > cashbookEndDate) return;
    const seq = ++loadSeq.current;
    const query = new URLSearchParams({ period, branchCode });
    if (cashbookStartDate) query.set("startDate", cashbookStartDate);
    if (cashbookEndDate) query.set("endDate", cashbookEndDate);
    if (cashbookSource) query.set("moneySourceCode", cashbookSource);
    const response = await fetch(`/api/finance-operations?${query.toString()}`);
    if (seq !== loadSeq.current) return;
    if (response.ok) {
      const payload = (await response.json()) as Data;
      if (seq !== loadSeq.current) return;
      setData({ ...payload, expenseSummary: payload.expenseSummary?.bySource ? payload.expenseSummary : emptyExpenseSummary });
    }
  }, [branchCode, period, cashbookStartDate, cashbookEndDate, cashbookSource]);

  /**
   * Tab Khóa sổ: đối chiếu Sổ quỹ – Nguồn tiền + nguồn âm cuối kỳ (khách 13/11/2026). Tải riêng
   * khi mở tab vì báo cáo nguồn tiền mất vài giây — không làm chậm sổ quỹ.
   */
  const [cashCheckState, setCashCheckState] = useState<{ key: string; check: (CashSourceCheck & { warnings: string[] }) | null } | null>(null);
  const [cashCheckRefreshing, setCashCheckRefreshing] = useState(false);
  const cashCheckKey = `${period}|${branchCode}`;
  const cashCheck = cashCheckState?.key === cashCheckKey ? cashCheckState.check : null;
  const cashCheckLoading = cashCheckRefreshing || cashCheckState?.key !== cashCheckKey;
  const cashCheckSeq = useRef(0);
  const loadCashCheck = useCallback(async () => {
    const seq = ++cashCheckSeq.current;
    const key = `${period}|${branchCode}`;
    const response = await fetch(`/api/finance-operations?${new URLSearchParams({ view: "cash-check", period, branchCode }).toString()}`);
    if (seq !== cashCheckSeq.current) return;
    const check = response.ok ? await response.json() : null;
    if (seq === cashCheckSeq.current) setCashCheckState({ key, check });
  }, [period, branchCode]);
  useEffect(() => {
    if (active === "closing") void loadCashCheck();
  }, [active, loadCashCheck]);

  /** Khóa kỳ: máy chủ trả 409 kèm cảnh báo nguồn tiền âm / lệch — hỏi lại rồi mới khóa. */
  const closePeriod = async () => {
    if (submitting) return;
    setSubmitting(true);
    setMessage("");
    let warnings: string[] = [];
    try {
      const response = await fetch("/api/finance-operations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "CLOSE_PERIOD", period, branchCode }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string; cashWarnings?: string[] };
      if (response.ok) {
        setMessage("Đã khóa kỳ kế toán.");
        await loadData();
        return;
      }
      if (response.status !== 409 || !payload.cashWarnings?.length) {
        setMessage(payload.error || "Không thực hiện được thao tác");
        return;
      }
      warnings = payload.cashWarnings;
    } catch {
      setMessage("Lỗi kết nối máy chủ.");
      return;
    } finally {
      setSubmitting(false);
    }
    const shown = warnings.slice(0, 15).map((line) => `• ${line}`).join("\n");
    const more = warnings.length > 15 ? `\n… và ${warnings.length - 15} cảnh báo khác` : "";
    if (!window.confirm(`Cảnh báo nguồn tiền kỳ ${period}:\n\n${shown}${more}\n\nXem bảng Đối chiếu Sổ quỹ – Nguồn tiền bên dưới để soát lại. Vẫn khóa kỳ?`)) return;
    await send({ action: "CLOSE_PERIOD", period, branchCode, acknowledgeCashWarnings: true }, "Đã khóa kỳ kế toán (đã xác nhận cảnh báo nguồn tiền).");
  };

  const loadMoneySources = useCallback(async () => {
    void fetch("/api/master-data?type=REVENUE_EXPENSE_CATEGORY&status=ACTIVE")
      .then((res) => (res.ok ? res.json() : []))
      .then((items: MasterDataOption[]) => {
        setFeeCategories(items.filter((item) => normalizeCashflowCategoryType(item.group) === "PAYMENT"));
        setReceiptCategories(items.filter((item) => normalizeCashflowCategoryType(item.group) === "RECEIPT"));
      })
      .catch(() => { setFeeCategories([]); setReceiptCategories([]); });
    void fetch("/api/master-data?type=PNL_ITEM&status=ACTIVE")
      .then((res) => (res.ok ? res.json() : []))
      // CAPEX phải nằm trong danh sách: chi phí đầu tư ban đầu khai ở Số dư đầu kỳ chính là một
      // khoản phân bổ nhiều kỳ mang hạng mục nhóm CAPEX. Lọc mất nhóm đó thì select ở đây không
      // tìm thấy mã đang lưu nên hiện trắng như chưa phân loại, và chỉ cần chạm vào là ghi đè
      // rỗng lên hạng mục kế toán đã khai bên Số dư đầu kỳ.
      .then((items: MasterDataOption[]) => setPnlItems(items.filter((item) => ["OPEX", "COGS", "CAPEX"].includes((item.group || "").toUpperCase()))))
      .catch(() => setPnlItems([]));
    void Promise.all([
      fetch("/api/master-data?type=PNL_ITEM&status=ACTIVE").then((res) => (res.ok ? res.json() : [])),
      fetch("/api/master-data?type=PNL_GROUP").then((res) => (res.ok ? res.json() : [])),
    ])
      .then(([items, groups]: [Array<MasterDataOption & { subGroup?: string | null }>, MasterDataOption[]]) => {
        const groupOf = new Map(groups.map((group) => [group.code, (group.group || "").toUpperCase()]));
        setPnlItemsWithGroup(items.map((item) => ({
          ...item,
          effectiveGroup: (item.group || (item.subGroup ? groupOf.get(item.subGroup) : "") || "").toUpperCase(),
        })));
      })
      .catch(() => setPnlItemsWithGroup([]));
    // Danh sách cửa hàng thật phải nạp ngay tại trang này. Mã mặc định trong các form dưới là
    // dữ liệu demo (HCM/HN): nếu không nắn về cửa hàng có thật thì ô Cửa hàng hiển thị cửa hàng
    // đầu danh sách trong khi state vẫn giữ mã demo, khiến ô Nguồn tiền lọc ra rỗng.
    const branchResponse = await fetch("/api/master-data?type=BRANCH&status=ACTIVE");
    let storeCodes: string[] = [];
    if (branchResponse.ok) {
      const branchItems = (await branchResponse.json()) as MasterDataOption[];
      const allowed = user?.allowedBranches?.length ? user.allowedBranches : ["ALL"];
      const visible = allowed.includes("ALL") ? branchItems : branchItems.filter((item) => allowed.includes(item.code));
      updateDynamicBranches(visible.map((item) => ({ code: item.code, name: item.name })));
      storeCodes = visible.map((item) => item.code);
    }

    const response = await fetch("/api/master-data?type=MONEY_SOURCE&status=ACTIVE");
    if (!response.ok) return;
    const sources = (await response.json()) as MasterDataOption[];
    setMoneySources(sources);
    const toRealStore = (code: string) => (storeCodes.length && !storeCodes.includes(code) ? storeCodes[0] : code);
    // Cửa hàng của form chỉ có nghĩa khi lọc "Tất cả cửa hàng"; danh mục về thì đưa về một cửa
    // hàng có thật. Quỹ tiền mặt không cần chỉnh ở đây vì đã dẫn xuất theo cửa hàng đang chọn.
    setAdjustment((current) => {
      const nextBranch = toRealStore(current.branchCode);
      return nextBranch === current.branchCode ? current : { ...current, branchCode: nextBranch, moneySourceCode: "" };
    });
    setAccrual((current) => {
      const nextBranch = toRealStore(current.branchCode);
      return nextBranch === current.branchCode ? current : { ...current, branchCode: nextBranch };
    });
  }, [user]);

  useEffect(() => {
    if (!loading) {
      window.setTimeout(() => {
        void loadData();
        void loadMoneySources();
      }, 0);
    }
  }, [loading, loadData, loadMoneySources]);

  const settlementFee = Math.max(0, Number(settlement.grossAmount || 0)) - Math.max(0, Number(settlement.amount || 0));
  /**
   * Cảnh báo phí cao ngay lúc gõ, không đợi bấm Ghi nhận rồi mới báo lỗi.
   *
   * Khai Số gốc ở ví bằng doanh thu cả ngày trong khi ngân hàng mới trả một đợt là lỗi hay gặp
   * nhất ở form này: phần chưa về biến thành phí và đi thẳng lên P&L (tháng 08/2026 có phiếu ra
   * phí 98%). Dùng chung ngưỡng với import sao kê và script backfill.
   */
  const settlementWallet = moneySources.find((source) => source.code === settlement.fromMoneySourceCode);
  const settlementFeeCheck = settlementFee > 0
    ? checkWalletFeeRate(
        walletRevenueBucket({ code: settlement.fromMoneySourceCode, name: settlementWallet?.name || "" }),
        Number(settlement.grossAmount || 0),
        Number(settlement.amount || 0),
      )
    : null;
  const settlementFeeTooHigh = Boolean(settlementFeeCheck && !settlementFeeCheck.ok);
  const editingDenominationTotal = editingCashDeposit?.denominations.reduce((sum, row) => {
    return sum + row.denomination * Math.max(0, Math.floor(Number(row.quantity) || 0));
  }, 0) || 0;

  const openCashDepositEdit = (transfer: MoneyTransfer) => {
    const quantityByDenomination = new Map((transfer.denominations || []).map((row) => [row.denomination, row.quantity]));
    setEditingCashDeposit({
      transfer,
      depositTargetType: transfer.depositTargetType === "CO" ? "CO" : "PKT",
      fromMoneySourceCode: transfer.fromMoneySourceCode,
      toMoneySourceCode: transfer.toMoneySourceCode,
      denominations: cashDepositDenominations.map((denomination) => ({
        denomination,
        quantity: quantityByDenomination.get(denomination) ? String(quantityByDenomination.get(denomination)) : "",
      })),
    });
    setMessage("");
  };

  const openInternalTransferEdit = (transfer: MoneyTransfer) => {
    setEditingInternalTransfer({
      transfer,
      transferDate: transfer.transferDate.slice(0, 10),
      fromMoneySourceCode: transfer.fromMoneySourceCode,
      toMoneySourceCode: transfer.toMoneySourceCode,
      amount: String(transfer.amount),
      externalRef: transfer.externalRef || "",
      description: transfer.description,
    });
    setMessage("");
  };

  const saveInternalTransferEdit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editingInternalTransfer || submitting) return;
    setSubmitting(true);
    setMessage("");
    try {
      const response = await fetch("/api/finance-operations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "UPDATE_PENDING_INTERNAL_TRANSFER", id: editingInternalTransfer.transfer.id, ...editingInternalTransfer, transfer: undefined }),
      });
      const payload = await response.json();
      if (!response.ok) {
        setMessage(payload.error || "Không sửa được phiếu điều tiền nội bộ.");
        return;
      }
      setEditingInternalTransfer(null);
      setMessage(`Đã cập nhật phiếu ${payload.code}.`);
      await loadData();
    } catch {
      setMessage("Lỗi kết nối máy chủ khi sửa phiếu điều tiền nội bộ.");
    } finally {
      setSubmitting(false);
    }
  };

  /**
   * Mở form sửa một dòng điều chỉnh quỹ ngay trên sổ quỹ.
   *
   * Dòng sổ quỹ chỉ mang cột Thu/Chi nên loại điều chỉnh suy ra từ đó: có số ở cột Thu là
   * phiếu Thu (Tăng), còn lại là Chi (Giảm).
   */
  const openAdjustmentEdit = (row: CashEntry) => {
    setEditingAdjustment({
      id: row.id,
      code: row.code,
      entryDate: row.date.slice(0, 10),
      entryType: row.receipt > 0 ? "RECEIPT" : "PAYMENT",
      branchCode: row.branchCode,
      moneySourceCode: row.moneySourceCode,
      amount: String(Math.round(row.receipt > 0 ? row.receipt : row.payment)),
      description: row.description,
      pnlItemCode: row.pnlItemCode || "",
    });
    setMessage("");
  };

  const saveAdjustmentEdit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editingAdjustment || submitting) return;
    setSubmitting(true);
    setMessage("");
    try {
      const response = await fetch("/api/finance-operations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "UPDATE_ADJUSTMENT",
          id: editingAdjustment.id,
          entryDate: editingAdjustment.entryDate,
          entryType: editingAdjustment.entryType,
          branchCode: editingAdjustment.branchCode,
          moneySourceCode: editingAdjustment.moneySourceCode,
          amount: editingAdjustment.amount,
          description: editingAdjustment.description,
          pnlItemCode: editingAdjustment.pnlItemCode,
        }),
      });
      const payload = await response.json();
      if (!response.ok) {
        setMessage(payload.error || "Không sửa được phiếu điều chỉnh quỹ.");
        return;
      }
      setEditingAdjustment(null);
      setMessage(`Đã sửa phiếu ${payload.code}; số dư quỹ đã tính lại theo số mới.`);
      await loadData();
    } catch {
      setMessage("Lỗi kết nối máy chủ khi sửa phiếu điều chỉnh quỹ.");
    } finally {
      setSubmitting(false);
    }
  };

  /**
   * Mở popup duyệt. Ô ngày để TRỐNG: mỗi phiếu tự lấy ngày chứng từ của nó.
   * Trước đây mặc định là ngày bấm duyệt rồi áp cho cả lô — duyệt trễ một tuần là cả lô phiếu
   * của nhiều ngày cùng nhảy về ngày duyệt.
   */
  const openCashApproval = (ids: string[]) => {
    if (ids.length === 0) return;
    // Mặc định ngày bấm duyệt (giờ VN); kế toán sửa thành đúng ngày nộp tiền — cả lô ghi sổ ngày này.
    setCashApproval({ ids, actualTransferDate: new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10) });
    setMessage("");
  };

  const approveCashDeposits = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!cashApproval || !cashApproval.actualTransferDate || submitting) return;
    setSubmitting(true);
    setMessage("");
    try {
      const response = await fetch("/api/finance-operations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "APPROVE_CASH_DEPOSIT_TRANSFERS", ...cashApproval }),
      });
      const payload = await response.json();
      if (!response.ok) {
        setMessage(payload.error || "Không duyệt được phiếu nộp tiền.");
        return;
      }
      setCashApproval(null);
      setSelectedCashDepositIds([]);
      setMessage(`Đã duyệt ${payload.count} phiếu — sổ quỹ ghi ngày nộp ${new Date(`${String(payload.actualTransferDate).slice(0, 10)}T00:00:00`).toLocaleDateString("vi-VN")}.`);
      await loadData();
    } catch {
      setMessage("Lỗi kết nối máy chủ khi duyệt phiếu nộp tiền.");
    } finally {
      setSubmitting(false);
    }
  };

  const saveCashDepositEdit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editingCashDeposit || submitting) return;
    if (editingDenominationTotal !== editingCashDeposit.transfer.amount) {
      setMessage(`Tổng bảng kê phải bằng ${money(editingCashDeposit.transfer.amount)} đ.`);
      return;
    }
    setSubmitting(true);
    setMessage("");
    try {
      const response = await fetch("/api/finance-operations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "UPDATE_PENDING_CASH_DEPOSIT",
          id: editingCashDeposit.transfer.id,
          depositTargetType: editingCashDeposit.depositTargetType,
          fromMoneySourceCode: editingCashDeposit.fromMoneySourceCode,
          toMoneySourceCode: editingCashDeposit.toMoneySourceCode,
          denominations: editingCashDeposit.denominations.map((row) => ({
            denomination: row.denomination,
            quantity: Math.max(0, Math.floor(Number(row.quantity) || 0)),
          })),
        }),
      });
      const payload = await response.json();
      if (!response.ok) {
        setMessage(payload.error || "Không sửa được phiếu nộp tiền.");
        return;
      }
      setEditingCashDeposit(null);
      setMessage(`Đã cập nhật phiếu ${payload.code}; số thực nộp và tổng clear được giữ nguyên.`);
      await loadData();
    } catch {
      setMessage("Lỗi kết nối máy chủ khi sửa phiếu nộp tiền.");
    } finally {
      setSubmitting(false);
    }
  };

  /**
   * Chạy lại quyết toán ví theo doanh thu hiện tại.
   *
   * Phiếu chốt gross lúc lập, nên doanh thu ngày đó nạp lại với số khác là phiếu thành lạc
   * hậu — phần chênh nằm trên P&L dưới dạng phí. Bấm nút này server tính lại phí cho cả nhóm
   * phiếu của (cửa hàng × ngày doanh thu × ví), giữ nguyên số tiền thật đã về ngân hàng.
   *
   * Hai bước: xin bảng số trước (preview, không ghi gì) để người dùng nhìn số cũ/số mới rồi
   * mới xác nhận — sửa phí là sửa thẳng chi phí trên P&L, không cho bấm nhầm một phát là xong.
   */
  const rerunWalletSettlement = async (transfer: MoneyTransfer) => {
    if (submitting) return;
    setSubmitting(true);
    setMessage("");
    try {
      const ask = async (payload: object) => {
        const response = await fetch("/api/finance-operations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "RERUN_WALLET_SETTLEMENT", id: transfer.id, ...payload }),
        });
        return { ok: response.ok, payload: await response.json() as Record<string, never> };
      };

      const preview = await ask({ preview: true });
      if (!preview.ok) {
        setMessage(String(preview.payload.error || "Không xem trước được số chạy lại."));
        return;
      }
      const plan = preview.payload as unknown as {
        changed: boolean;
        currentGross: number; nextGross: number;
        currentFee: number; nextFee: number;
        totalAmount: number;
        walletLabel: string; reportDate: string;
        /** Phiếu gộp nhiều ngày doanh thu: danh sách ngày đã tính riêng. */
        reportDateLabel?: string;
        days?: Array<{ day: string; netAmount: number; grossAmount: number; feeAmount: number }>;
        highFeeMessage: string | null;
        changes: Array<{ code: string; feeBefore: number; feeAfter: number }>;
      };
      const dayText = plan.reportDateLabel
        || new Date(`${plan.reportDate}T00:00:00Z`).toLocaleDateString("vi-VN", { timeZone: "UTC" });
      if (!plan.changed) {
        setMessage(`Phiếu ${transfer.code} đang khớp doanh thu hiện tại của ${plan.walletLabel} ngày ${dayText} (${money(plan.nextGross)} đ) — không cần chạy lại.`);
        return;
      }
      const confirmed = window.confirm([
        `Chạy lại quyết toán ${plan.walletLabel} — ngày doanh thu ${dayText}`,
        "",
        `Tiền thật về ngân hàng: ${money(plan.totalAmount)} đ (giữ nguyên)`,
        `Gross: ${money(plan.currentGross)} đ  ->  ${money(plan.nextGross)} đ (doanh thu hiện tại)`,
        `Phí: ${money(plan.currentFee)} đ  ->  ${money(plan.nextFee)} đ`,
        ...(plan.days && plan.days.length > 1
          ? ["", "Theo từng ngày doanh thu:", ...plan.days.map((row) => `• ${new Date(`${row.day}T00:00:00Z`).toLocaleDateString("vi-VN", { timeZone: "UTC" })}: gross ${money(row.grossAmount)} − về ${money(row.netAmount)} = phí ${money(row.feeAmount)} đ`)]
          : []),
        "",
        `${plan.changes.length} phiếu đổi số:`,
        ...plan.changes.map((row) => `• ${row.code}: phí ${money(row.feeBefore)} -> ${money(row.feeAfter)} đ`),
        ...(plan.highFeeMessage ? ["", `⚠ ${plan.highFeeMessage}`] : []),
        "",
        "Xác nhận ghi số mới?",
      ].join("\n"));
      if (!confirmed) return;

      const applied = await ask({ acknowledgeHighFee: true });
      if (!applied.ok) {
        setMessage(String(applied.payload.error || "Chạy lại quyết toán thất bại."));
        return;
      }
      const result = applied.payload as unknown as { updated: number; nextFee: number; nextGross: number };
      setMessage(`Đã chạy lại quyết toán ${plan.walletLabel} ngày ${dayText}: ${result.updated} phiếu, gross ${money(result.nextGross)} đ, phí ${money(result.nextFee)} đ.`);
      await loadData();
    } catch {
      setMessage("Lỗi kết nối máy chủ.");
    } finally {
      setSubmitting(false);
    }
  };

  /**
   * Chạy lại quyết toán ví cho cả kỳ theo phạm vi cửa hàng đang chọn — khách không phải tìm từng
   * mã QTVI. Cũng hai bước như nút trên phiếu: xem danh sách phiếu đổi số rồi mới xác nhận.
   */
  const rerunAllWalletSettlements = async () => {
    if (submitting) return;
    setSubmitting(true);
    setMessage("");
    try {
      type BulkResult = {
        scanned: number;
        changes: Array<{ code: string; branchCode: string; feeBefore: number; feeAfter: number }>;
        byBranch: Array<{ branchCode: string; count: number; feeBefore: number; feeAfter: number }>;
        skipped: Array<{ code: string; reason: string }>;
        highFee: Array<{ code: string; message: string }>;
        updated: number;
        error?: string;
      };
      const ask = async (previewOnly: boolean) => {
        const response = await fetch("/api/finance-operations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "RERUN_WALLET_SETTLEMENTS_BULK", period, branchCode, preview: previewOnly }),
        });
        return { ok: response.ok, payload: await response.json() as BulkResult };
      };
      const periodText = `${period.slice(5, 7)}/${period.slice(0, 4)}`;
      const scopeText = branchCode === "ALL" ? "tất cả cửa hàng" : `cửa hàng ${branchCode}`;

      const preview = await ask(true);
      if (!preview.ok) {
        setMessage(String(preview.payload.error || "Không xem trước được số chạy lại."));
        return;
      }
      const plan = preview.payload;
      const skippedText = plan.skipped.length
        ? ` ${plan.skipped.length} phiếu không tính lại được: ${plan.skipped.slice(0, 3).map((row) => `${row.code} (${row.reason})`).join("; ")}${plan.skipped.length > 3 ? "; ..." : ""}`
        : "";
      if (plan.changes.length === 0) {
        setMessage(`Kỳ ${periodText}, ${scopeText}: đã kiểm tra ${plan.scanned} phiếu quyết toán ví, tất cả đang khớp doanh thu hiện tại.${skippedText}`);
        return;
      }
      const totalBefore = plan.changes.reduce((sum, row) => sum + row.feeBefore, 0);
      const totalAfter = plan.changes.reduce((sum, row) => sum + row.feeAfter, 0);
      const listed = plan.changes.slice(0, 15);
      const confirmed = window.confirm([
        `Chạy lại quyết toán Ví/POS kỳ ${periodText} — ${scopeText}`,
        "",
        `Đã kiểm tra ${plan.scanned} phiếu, ${plan.changes.length} phiếu đổi số phí.`,
        "Tiền thật về ngân hàng của từng phiếu giữ nguyên, chỉ tính lại phí.",
        `Tổng phí: ${money(totalBefore)} đ  ->  ${money(totalAfter)} đ`,
        ...(plan.byBranch.length > 1
          ? ["", "Theo cửa hàng:", ...plan.byBranch.map((row) => `• ${row.branchCode}: ${row.count} phiếu, phí ${money(row.feeBefore)} -> ${money(row.feeAfter)} đ`)]
          : []),
        "",
        ...listed.map((row) => `• ${row.code}: phí ${money(row.feeBefore)} -> ${money(row.feeAfter)} đ`),
        ...(plan.changes.length > listed.length ? [`... và ${plan.changes.length - listed.length} phiếu khác`] : []),
        ...(plan.highFee.length ? ["", `⚠ ${plan.highFee.length} phiếu có tỷ lệ phí vượt ngưỡng, ví dụ ${plan.highFee[0].code}: ${plan.highFee[0].message}`] : []),
        ...(plan.skipped.length ? ["", `${plan.skipped.length} phiếu bỏ qua vì không tính lại được (xem thông báo sau khi chạy).`] : []),
        "",
        "Xác nhận ghi số mới cho tất cả các phiếu trên?",
      ].join("\n"));
      if (!confirmed) return;

      const applied = await ask(false);
      if (!applied.ok) {
        setMessage(String(applied.payload.error || "Chạy lại quyết toán thất bại."));
        return;
      }
      const appliedSkipped = applied.payload.skipped;
      setMessage(`Đã chạy lại quyết toán Ví/POS kỳ ${periodText}, ${scopeText}: ${applied.payload.updated} phiếu cập nhật phí.${appliedSkipped.length
        ? ` ${appliedSkipped.length} phiếu không tính lại được: ${appliedSkipped.slice(0, 3).map((row) => `${row.code} (${row.reason})`).join("; ")}${appliedSkipped.length > 3 ? "; ..." : ""}`
        : ""}`);
      await loadData();
    } catch {
      setMessage("Lỗi kết nối máy chủ.");
    } finally {
      setSubmitting(false);
    }
  };

  const send = async (body: object, success: string | ((payload: Record<string, unknown>) => string)) => {
    if (submitting) return;
    setSubmitting(true);
    setMessage("");
    try {
      const response = await fetch("/api/finance-operations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await response.json();
      if (response.ok) {
        setMessage(typeof success === "function" ? success(payload || {}) : success);
        setAdjustment({
          entryDate: new Date().toISOString().slice(0, 10),
          entryType: "RECEIPT",
          branchCode: adjustment.branchCode,
          moneySourceCode: "",
          amount: "1000000",
          categoryCode: "",
          pnlItemCode: "",
          description: "Điều chỉnh kiểm kê quỹ",
        });
        await loadData();
      } else {
        setMessage(payload.error || "Không thực hiện được thao tác");
      }
    } catch {
      setMessage("Lỗi kết nối máy chủ.");
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen grid place-items-center bg-slate-50">
        <div className="flex flex-col items-center gap-3">
          <div className="w-10 h-10 border-4 border-indigo-600 border-t-transparent rounded-full animate-spin"></div>
          <p className="text-xs font-bold text-slate-500 uppercase tracking-widest">Đang tải...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-[#f8fafc] via-[#f1f5f9] to-[#e2e8f0] text-slate-800 antialiased pb-12">
      {/* Premium Header */}
      <header className="sticky top-0 z-30 backdrop-blur-md bg-white/80 border-b border-slate-200/60 px-6 py-4 flex items-center justify-between shadow-sm">
        <div className="flex items-center gap-4">
          <div>
            <h1 className="text-xl font-bold bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 bg-clip-text text-transparent">
              {(screenTitles[active] || screenTitles.cashbook).title}
            </h1>
            <p className="text-xs text-slate-500 font-medium">
              {(screenTitles[active] || screenTitles.cashbook).subtitle}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-xs bg-indigo-50 text-indigo-700 border border-indigo-100 font-semibold px-2.5 py-1 rounded-full shadow-sm">
            {user?.role}
          </span>
        </div>
      </header>

      <main className="max-w-[1600px] mx-auto px-6 mt-8 space-y-6">
        {/* Modern Filter Card */}
        <StickyFilterBar className="!bg-slate-100/90">
          <section className="bg-white/80 backdrop-blur-md border border-slate-200/60 shadow-lg shadow-slate-100/50 rounded-2xl p-5 flex flex-wrap items-end justify-between gap-4">
            <div className="flex flex-wrap items-center gap-4">
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-bold text-slate-600">Kỳ kế toán</span>
                <MonthInput className="w-44" value={filters.draft.period} onChange={changePeriod} ariaLabel="Kỳ sổ quỹ" />
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-bold text-slate-600">Phạm vi cửa hàng</span>
                <div className="relative">
                  <select
                    value={filters.draft.branchCode}
                    onChange={(e) => changeBranchScope(e.target.value)}
                    className="w-48 pl-3 pr-8 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none shadow-sm transition-all appearance-none cursor-pointer font-medium"
                  >
                    {visibleBranchScopeOptions(user).map((option) => (
                      <option key={option.code} value={option.code}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                  <span className="material-symbols-outlined absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none text-lg">
                    unfold_more
                  </span>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-bold text-slate-600">Khoảng thời gian</span>
                <div className="flex items-center gap-2">
                  <DateInput
                    className="w-36"
                    value={filters.draft.startDate}
                    onChange={(startDate) => filters.update({ startDate })}
                    ariaLabel="Sổ quỹ từ ngày"
                  />
                  <span className="text-xs font-bold text-slate-400">→</span>
                  <DateInput
                    className="w-36"
                    value={filters.draft.endDate}
                    onChange={(endDate) => filters.update({ endDate })}
                    ariaLabel="Sổ quỹ đến ngày"
                  />
                </div>
                {cashbookRangeInvalid && (
                  <span className="text-[11px] font-bold text-rose-600">Từ ngày đang lớn hơn đến ngày.</span>
                )}
              </div>

              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-bold text-slate-600">Nguồn tiền</span>
                <div className="relative">
                  <select
                    value={filters.draft.cashbookSource}
                    onChange={(event) => filters.update({ cashbookSource: event.target.value })}
                    className="w-56 pl-3 pr-8 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none shadow-sm transition-all appearance-none cursor-pointer font-medium"
                  >
                    <option value="">{cashierScoped ? "Tất cả quỹ thu ngân" : "Tất cả nguồn tiền"}</option>
                    {cashbookSummaryGroups.length > 0 ? (
                      <>
                        <optgroup label="Nguồn tiền tổng">
                          {cashbookSummaryGroups.map((group) => (
                            <option key={group.value} value={group.value} title={group.codes.join(", ")}>
                              {group.name} · Tổng {group.codes.length} nguồn
                              {draftBranchCode === "ALL" && group.branch && group.branch !== "ALL" ? ` · ${storeLabel(group.branch)}` : ""}
                            </option>
                          ))}
                        </optgroup>
                        <optgroup label="Nguồn chi tiết">
                          {cashbookSourceOptions.map((source) => (
                            <option key={source.code} value={source.code} title={moneySourceDebugLabel(source)}>
                              {moneySourceDisplayName(source)}
                              {draftBranchCode === "ALL" && source.branch && source.branch !== "ALL" ? ` · ${storeLabel(source.branch)}` : ""}
                            </option>
                          ))}
                        </optgroup>
                      </>
                    ) : cashbookSourceOptions.map((source) => (
                      <option key={source.code} value={source.code} title={moneySourceDebugLabel(source)}>
                        {moneySourceDisplayName(source)}
                        {draftBranchCode === "ALL" && source.branch && source.branch !== "ALL" ? ` · ${storeLabel(source.branch)}` : ""}
                      </option>
                    ))}
                  </select>
                  <span className="material-symbols-outlined absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none text-lg">
                    unfold_more
                  </span>
                </div>
              </div>
              <FilterApplyButton className="self-end" dirty={filters.dirty} onApply={filters.apply} />
            </div>

            <div className="flex items-center gap-3">
              <button
                onClick={() => { void loadData(); void loadMoneySources(); }}
                className="h-10 px-3 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50 text-xs font-bold flex items-center gap-1.5 transition-colors bg-white shadow-sm"
                title="Tải lại số liệu và danh mục nguồn tiền — sửa Nguồn tiền tổng bên Cấu hình xong bấm nút này là thấy ngay, không cần đăng nhập lại"
              >
                <span className="material-symbols-outlined text-sm">refresh</span>
                Tải lại
              </button>

              <span className={`px-4 py-2 rounded-xl text-xs font-bold border flex items-center gap-1.5 shadow-sm ${data.accountingPeriod.status === "CLOSED"
                  ? "bg-rose-50 text-rose-700 border-rose-100"
                  : "bg-emerald-50 text-emerald-700 border-emerald-100"
                }`}>
                <span className="material-symbols-outlined text-base">
                  {data.accountingPeriod.status === "CLOSED" ? "lock" : "lock_open"}
                </span>
                {data.accountingPeriod.status === "CLOSED" ? "KỲ ĐÃ KHÓA" : "KỲ ĐANG MỞ"}
              </span>
            </div>
          </section>
        </StickyFilterBar>

        {/* Không còn thanh tab: từ 23/11/2026 mỗi tab là một mục menu riêng (Sổ quỹ ở nhóm Tiền; Trích
            trước & Phân bổ, Tổng hợp chi phí, Khóa sổ ở nhóm Chi phí & Công nợ — lib/menu-layout.ts). */}

        {/* Notification Banner */}
        {message && (
          <div className="px-5 py-4 rounded-xl border border-indigo-100 bg-indigo-50/50 backdrop-blur-sm text-sm text-indigo-800 font-medium flex items-center gap-2 animate-fadeIn shadow-sm">
            <span className="material-symbols-outlined text-indigo-600">info</span>
            {message}
          </div>
        )}

        {/* TAB 1: Cashbook */}
        {active === "cashbook" && (
          <div className="space-y-6">
            {/* KPI Metrics */}
            <div className="grid sm:grid-cols-2 xl:grid-cols-4 gap-6">
              <div className="bg-white/80 backdrop-blur-md border border-slate-200/60 shadow-lg shadow-slate-100/50 rounded-2xl p-5 flex items-center justify-between group hover:shadow-xl hover:shadow-slate-200/50 transition-all duration-300">
                <div className="space-y-1">
                  <p className="text-xs font-bold text-slate-500 uppercase tracking-wider">{hasCashbookRange ? "Số dư đầu khoảng" : "Số dư đầu kỳ"}</p>
                  <p className="text-2xl font-black text-slate-800">{money(data.openingAmount)} đ</p>
                  {!hasCashbookRange && (
                    <p className="text-[11px] font-medium text-slate-400" title={openingBasisHint.title}>{openingBasisHint.label}</p>
                  )}
                </div>
                <div className="w-12 h-12 rounded-xl bg-slate-50 text-slate-600 flex items-center justify-center shadow-sm">
                  <span className="material-symbols-outlined text-2xl font-bold">payments</span>
                </div>
              </div>

              <div className="bg-white/80 backdrop-blur-md border border-slate-200/60 shadow-lg shadow-slate-100/50 rounded-2xl p-5 flex items-center justify-between group hover:shadow-xl hover:shadow-slate-200/50 transition-all duration-300">
                <div className="space-y-1">
                  <p className="text-xs font-bold text-slate-500 uppercase tracking-wider">Tổng phát sinh Thu</p>
                  <p className="text-2xl font-black text-emerald-800">
                    +{money(data.cashbook.reduce((sum, row) => sum + row.receipt, 0))} đ
                  </p>
                </div>
                <div className="w-12 h-12 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center shadow-sm">
                  <span className="material-symbols-outlined text-2xl font-bold">arrow_downward</span>
                </div>
              </div>

              <div className="bg-white/80 backdrop-blur-md border border-slate-200/60 shadow-lg shadow-slate-100/50 rounded-2xl p-5 flex items-center justify-between group hover:shadow-xl hover:shadow-slate-200/50 transition-all duration-300">
                <div className="space-y-1">
                  <p className="text-xs font-bold text-slate-500 uppercase tracking-wider">Tổng phát sinh Chi</p>
                  <p className="text-2xl font-black text-rose-800">
                    -{money(data.cashbook.reduce((sum, row) => sum + row.payment, 0))} đ
                  </p>
                </div>
                <div className="w-12 h-12 rounded-xl bg-rose-50 text-rose-600 flex items-center justify-center shadow-sm">
                  <span className="material-symbols-outlined text-2xl font-bold">arrow_upward</span>
                </div>
              </div>

              <div className="bg-white/80 backdrop-blur-md border border-slate-200/60 shadow-lg shadow-slate-100/50 rounded-2xl p-5 flex items-center justify-between group hover:shadow-xl hover:shadow-slate-200/50 transition-all duration-300">
                <div className="space-y-1">
                  <p className="text-xs font-bold text-slate-500 uppercase tracking-wider">{hasCashbookRange ? "Số dư cuối khoảng" : "Số dư cuối kỳ"}</p>
                  <p className="text-2xl font-black text-indigo-900">{money(data.closingBalance)} đ</p>
                </div>
                <div className="w-12 h-12 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center shadow-sm">
                  <span className="material-symbols-outlined text-2xl font-bold">account_balance_wallet</span>
                </div>
              </div>
            </div>

            {cashierScoped && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs font-medium text-amber-900">
                Màn hình này chỉ hiện <b>quỹ tiền mặt của thu ngân</b> tại cửa hàng bạn phụ trách và chỉ để tra cứu.
                Các quỹ khác (két quản lý, tài khoản ngân hàng, ví/POS) cùng mọi thao tác ghi sổ thuộc phần việc của kế toán.
              </div>
            )}

            {canCreate && (
              <section className="overflow-hidden rounded-xl border border-indigo-200 bg-white shadow-sm">
                <div className="border-b border-indigo-100 bg-indigo-50 px-5 py-3">
                  <h3 className="text-sm font-bold text-indigo-900">Quyết toán ví / POS về ngân hàng</h3>
                  <p className="mt-0.5 text-xs text-indigo-700">
                    Doanh thu quẹt thẻ đã ghi đủ ở ví. Khi sao kê báo tiền về, nhập số gốc ở ví và số thực nhận —
                    hệ thống cộng tiền vào ngân hàng, xoá số treo ở ví và đẩy phần chênh sang chi phí trên P&amp;L.
                  </p>
                </div>
                <form
                  className="grid gap-3 p-5 md:grid-cols-3 xl:grid-cols-6"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void send(
                      { action: "CREATE_WALLET_SETTLEMENT", ...settlement, branchCode: settlement.branchCode || (branchCode === "ALL" ? "" : branchCode) },
                      "Đã ghi nhận quyết toán ví về ngân hàng.",
                    );
                  }}
                >
                  <label className="text-xs font-bold text-slate-600">
                    Ngày về tài khoản
                    <DateInput className="mt-1.5 w-full" value={settlement.transferDate} onChange={(value) => setSettlement({ ...settlement, transferDate: value })} ariaLabel="Ngày quyết toán" />
                  </label>
                  <label className="text-xs font-bold text-slate-600">
                    Cửa hàng
                    <select
                      className="control"
                      value={settlement.branchCode || (branchCode === "ALL" ? "" : branchCode)}
                      onChange={(event) => setSettlement({ ...settlement, branchCode: event.target.value, fromMoneySourceCode: "", toMoneySourceCode: "" })}
                      required
                    >
                      <option value="">-- Chọn cửa hàng --</option>
                      {visibleStoreOptions(user).map((option) => (
                        <option key={option.code} value={option.code}>{option.label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="text-xs font-bold text-slate-600">
                    Nguồn ví / POS
                    <select
                      className="control"
                      value={settlement.fromMoneySourceCode}
                      onChange={(event) => setSettlement({ ...settlement, fromMoneySourceCode: event.target.value, acknowledgeHighFee: false })}
                      required
                    >
                      <option value="">-- Chọn ví --</option>
                      {filterMoneySources(moneySources, settlement.branchCode || branchCode, ["WALLET"]).map((source) => (
                        <option key={source.code} value={source.code} title={moneySourceDebugLabel(source)}>{moneySourceDisplayName(source)}</option>
                      ))}
                    </select>
                  </label>
                  <label className="text-xs font-bold text-slate-600">
                    Tài khoản nhận
                    <select
                      className="control"
                      value={settlement.toMoneySourceCode}
                      onChange={(event) => setSettlement({ ...settlement, toMoneySourceCode: event.target.value })}
                      required
                    >
                      <option value="">-- Chọn ngân hàng --</option>
                      {filterMoneySources(moneySources, settlement.branchCode || branchCode, ["BANK"]).map((source) => (
                        <option key={source.code} value={source.code} title={moneySourceDebugLabel(source)}>{moneySourceDisplayName(source)}</option>
                      ))}
                    </select>
                  </label>
                  <label className="text-xs font-bold text-slate-600">
                    Số gốc ở ví
                    <input
                      className="control text-right"
                      inputMode="numeric"
                      placeholder="50000000"
                      value={settlement.grossAmount}
                      onChange={(event) => setSettlement({ ...settlement, grossAmount: event.target.value.replace(/\D/g, ""), acknowledgeHighFee: false })}
                      required
                    />
                  </label>
                  <label className="text-xs font-bold text-slate-600">
                    Thực nhận về ngân hàng
                    <input
                      className="control text-right"
                      inputMode="numeric"
                      placeholder="49000000"
                      value={settlement.amount}
                      onChange={(event) => setSettlement({ ...settlement, amount: event.target.value.replace(/\D/g, ""), acknowledgeHighFee: false })}
                      required
                    />
                  </label>
                  <label className="text-xs font-bold text-slate-600 md:col-span-2">
                    Khoản mục phí (lên P&amp;L)
                    <select
                      className="control"
                      value={settlement.feeCategoryCode}
                      onChange={(event) => setSettlement({ ...settlement, feeCategoryCode: event.target.value })}
                      required={settlementFee > 0}
                    >
                      <option value="">{feeCategories.length === 0 ? "-- Chưa khai báo khoản mục chi phí --" : "-- Chọn khoản mục phí --"}</option>
                      {feeCategories.map((category) => (
                        <option key={category.code} value={category.code}>{category.name}</option>
                      ))}
                    </select>
                  </label>
                  <label className="text-xs font-bold text-slate-600 md:col-span-2">
                    Tham chiếu sao kê
                    <input
                      className="control"
                      placeholder="Số tham chiếu dòng sao kê"
                      value={settlement.externalRef}
                      onChange={(event) => setSettlement({ ...settlement, externalRef: event.target.value })}
                    />
                  </label>
                  <div className="flex items-end gap-3 md:col-span-2">
                    <div className={`flex-1 rounded-lg border px-3 py-2 ${settlementFeeTooHigh ? "border-rose-300 bg-rose-50" : "border-slate-200 bg-slate-50"}`}>
                      <p className="text-[11px] font-semibold text-slate-500">
                        Phí quẹt thẻ
                        {settlementFeeCheck?.rate !== null && settlementFeeCheck !== null
                          ? ` · ${(settlementFeeCheck.rate * 100).toFixed(1)}%`
                          : ""}
                      </p>
                      <p className={`text-sm font-bold ${settlementFee < 0 || settlementFeeTooHigh ? "text-rose-600" : "text-slate-900"}`}>{money(settlementFee)} đ</p>
                    </div>
                    <button
                      type="submit"
                      disabled={submitting || settlementFee < 0 || (settlementFeeTooHigh && !settlement.acknowledgeHighFee)}
                      className="h-10 rounded-lg bg-indigo-600 px-4 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      Ghi nhận
                    </button>
                  </div>
                  {settlementFeeTooHigh && settlementFeeCheck && (
                    <div className="rounded-lg border border-rose-300 bg-rose-50 px-3 py-2.5 md:col-span-3 xl:col-span-6">
                      <p className="text-xs font-bold text-rose-700">
                        Phí {(settlementFeeCheck.rate! * 100).toFixed(1)}% — vượt ngưỡng {(settlementFeeCheck.limit * 100).toFixed(0)}% của nhóm ví này.
                      </p>
                      <p className="mt-1 text-[11px] leading-relaxed text-rose-700">
                        Thường là do tiền về làm nhiều đợt mà Số gốc ở ví lại khai cho cả ngày — phần chưa về sẽ bị ghi thành
                        chi phí trên P&amp;L. Hãy khai số gốc đúng phần tương ứng với số đã thực nhận. Nếu ví này thu phí cao thật
                        thì tích ô dưới đây.
                      </p>
                      <label className="mt-2 flex items-center gap-2 text-[11px] font-bold text-rose-700">
                        <input
                          type="checkbox"
                          checked={settlement.acknowledgeHighFee}
                          onChange={(event) => setSettlement({ ...settlement, acknowledgeHighFee: event.target.checked })}
                        />
                        Tôi xác nhận số phí này đúng
                      </label>
                    </div>
                  )}
                </form>
              </section>
            )}

            {data.moneyTransfers.some((transfer) => transfer.status === "PENDING_REVIEW" && inSelectedRange(transfer.transferDate)) && (
              <section className="overflow-hidden rounded-xl border border-amber-200 bg-white shadow-sm">
                <div className="flex items-center justify-between border-b border-amber-100 bg-amber-50 px-5 py-3">
                  <div>
                    <h3 className="text-sm font-bold text-amber-900">Điều tiền chờ duyệt</h3>
                    <p className="mt-0.5 text-xs text-amber-700">Dữ liệu import chỉ vào sổ quỹ sau khi Admin duyệt.</p>
                  </div>
                  <div className="flex items-center gap-2">
                    {canApproveTransfer && activeSelectedCashDepositIds.length > 0 && (
                      <button type="button" onClick={() => openCashApproval(activeSelectedCashDepositIds)} className="rounded-lg bg-emerald-600 px-3 py-2 text-xs font-bold text-white hover:bg-emerald-700">
                        Duyệt đã chọn ({activeSelectedCashDepositIds.length})
                      </button>
                    )}
                    <span className="rounded-full bg-white px-2.5 py-1 text-xs font-bold text-amber-800">
                      {data.moneyTransfers.filter((transfer) => transfer.status === "PENDING_REVIEW" && inSelectedRange(transfer.transferDate)).length}
                    </span>
                    <ExportExcelButton fileName="dieu_tien_cho_duyet" sheetName="Cho duyet" targetId="pending-transfer-table" />
                  </div>
                </div>
                <div id="pending-transfer-table" className="max-h-[520px] overflow-auto overscroll-contain [scrollbar-gutter:stable]">
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 z-10 bg-slate-50 text-slate-500 shadow-[0_1px_0_rgba(148,163,184,0.25)]">
                      <tr>
                        <th className="w-10 px-3 py-3 text-center">
                          {canApproveTransfer && (
                            <input
                              type="checkbox"
                              aria-label="Chọn tất cả phiếu nộp tiền mặt"
                              checked={pendingCashDeposits.length > 0 && pendingCashDeposits.every((row) => activeSelectedCashDepositIds.includes(row.id))}
                              onChange={(event) => setSelectedCashDepositIds(event.target.checked ? pendingCashDeposits.map((row) => row.id) : [])}
                            />
                          )}
                        </th>
                        <th className="px-4 py-3">Ngày / Mã</th>
                        <th className="px-4 py-3">Ngày thực tế nộp tiền</th>
                        <th className="px-4 py-3">Từ nguồn</th>
                        <th className="px-4 py-3">Đến nguồn</th>
                        <th className="px-4 py-3 text-right">Số tiền</th>
                        <th className="px-4 py-3 text-right">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {data.moneyTransfers.filter((transfer) => transfer.status === "PENDING_REVIEW" && inSelectedRange(transfer.transferDate)).map((transfer) => (
                        <tr key={transfer.id}>
                          <td className="px-3 py-3 text-center">
                            {canApproveTransfer && transfer.transferPurpose === "CASH_DEPOSIT" && (
                              <input
                                type="checkbox"
                                aria-label={`Chọn phiếu ${transfer.code}`}
                                checked={activeSelectedCashDepositIds.includes(transfer.id)}
                                onChange={(event) => setSelectedCashDepositIds((current) => event.target.checked ? [...new Set([...current, transfer.id])] : current.filter((id) => id !== transfer.id))}
                              />
                            )}
                          </td>
                          <td className="px-4 py-3">
                            <CopyableText value={transfer.code}><b>{transfer.code}</b></CopyableText>
                            <p className="text-slate-500">{new Date(transfer.transferDate).toLocaleDateString("vi-VN")}</p>
                            {transfer.transferPurpose === "CASH_DEPOSIT" && (
                              <p className="mt-1 inline-flex rounded bg-blue-50 px-2 py-0.5 text-[11px] font-bold text-blue-700">
                                {cashDepositTargetLabels[transfer.depositTargetType || ""] || "Nộp tiền"} · {shiftLabels[transfer.sourceShift || ""] || transfer.sourceShift}
                              </p>
                            )}
                          </td>
                          <td className="px-4 py-3 text-slate-500">{transfer.actualTransferDate ? new Date(transfer.actualTransferDate).toLocaleDateString("vi-VN", { timeZone: "UTC" }) : "—"}</td>
                          <td className="px-4 py-3">
                            {sourceCell(transfer.fromMoneySourceCode)}
                            {transferBranches(transfer).isCrossBranch && (
                              <p className="mt-1 text-[11px] font-bold text-indigo-700">{storeLabel(transferBranches(transfer).fromBranchCode)}</p>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            {sourceCell(transfer.toMoneySourceCode)}
                            {transferBranches(transfer).isCrossBranch && (
                              <p className="mt-1 text-[11px] font-bold text-indigo-700">
                                {storeLabel(transferBranches(transfer).toBranchCode)} · ghi công nợ nội bộ hai đầu
                              </p>
                            )}
                            {transfer.denominations && transfer.denominations.length > 0 && (
                              <p className="mt-1 text-[11px] font-medium text-slate-500">
                                {transfer.denominations.map((row) => `${money(row.denomination)} x ${row.quantity}`).join(", ")}
                              </p>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <p className="font-bold">{money(transfer.amount)} đ</p>
                            {transfer.feeAmount !== 0 && (
                              <p className={`mt-1 text-[11px] font-medium ${transfer.feeAmount > 0 ? "text-amber-700" : "text-emerald-700"}`}>
                                {transferFeeLabels(transfer, moneySourceNameByCode.get(transfer.fromMoneySourceCode)).map((line) => `${line.label}: ${money(line.amount)} đ`).join(" · ")} · Clear: {money(transfer.amount + transfer.feeAmount)} đ
                              </p>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <div className="flex justify-end gap-2">
                              {canEdit && transfer.transferPurpose === "CASH_DEPOSIT" && (
                                <ActionIcon kind="edit" title="Sửa phiếu nộp tiền" onClick={() => openCashDepositEdit(transfer)} />
                              )}
                              {canEdit && transfer.code.startsWith("CTNB") && (
                                <ActionIcon kind="edit" title="Sửa phiếu điều tiền" onClick={() => openInternalTransferEdit(transfer)} />
                              )}
                              {canApproveTransfer ? (
                                <ActionIcon kind="approve" title="Duyệt" onClick={() => transfer.transferPurpose === "CASH_DEPOSIT" ? openCashApproval([transfer.id]) : void send({ action: "APPROVE_TRANSFER", id: transfer.id }, "Đã duyệt giao dịch điều tiền.")} />
                              ) : <span className="self-center text-slate-400">Chờ Admin</span>}
                              {canEdit && (
                                <ActionIcon kind="cancel" title="Hủy phiếu chờ duyệt" onClick={() => void send({ action: "CANCEL_PENDING_TRANSFER", id: transfer.id }, "Đã hủy giao dịch chờ duyệt.")} />
                              )}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    {canApproveTransfer && pendingCashDeposits.length > 0 && (
                      <tfoot className="border-t-2 border-slate-300 bg-slate-50">
                        <tr>
                          <td className="px-3 py-3" />
                          <td className="px-4 py-3" colSpan={4}>
                            {selectedCashDepositTotals.count > 0 ? (
                              <b className="text-slate-900">Tổng đã chọn · {selectedCashDepositTotals.count}/{pendingCashDeposits.length} phiếu nộp tiền mặt</b>
                            ) : (
                              <span className="text-slate-400">Tick ô đầu dòng để cộng tổng số tiền cần nộp</span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <p className={`text-sm font-bold ${selectedCashDepositTotals.count > 0 ? "text-slate-900" : "text-slate-400"}`}>
                              {money(selectedCashDepositTotals.amount)} đ
                            </p>
                            {selectedCashDepositTotals.feeAmount !== 0 && (
                              <p className={`mt-1 text-[11px] font-medium ${selectedCashDepositTotals.feeAmount > 0 ? "text-amber-700" : "text-emerald-700"}`}>
                                Chi phí làm tròn: {money(selectedCashDepositTotals.feeAmount)} đ · Clear: {money(selectedCashDepositTotals.amount + selectedCashDepositTotals.feeAmount)} đ
                              </p>
                            )}
                          </td>
                          <td className="px-4 py-3" />
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
              </section>
            )}

            {approvedCashDeposits.length > 0 && (
              <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
                <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50 px-5 py-3">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900">Phiếu nộp tiền đã duyệt</h3>
                    <p className="mt-0.5 text-xs text-slate-500">
                      Duyệt xong mới thấy sai thì bấm Mở lại: phiếu quay về chờ duyệt để sửa, bút toán đã ghi sổ được gỡ theo.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="rounded-full bg-white px-2.5 py-1 text-xs font-bold text-slate-700">{approvedCashDeposits.length}</span>
                    <ExportExcelButton fileName="nop_tien_da_duyet" sheetName="Da duyet" targetId="approved-cash-deposit-table" />
                  </div>
                </div>
                {/* Khung cuộn cố định: danh sách đã duyệt dài dần theo kỳ, để tự do thì cả trang
                    giãn ra và form Điều chỉnh quỹ ở dưới bị đẩy khuất. */}
                <div id="approved-cash-deposit-table" className="max-h-[520px] overflow-auto overscroll-contain [scrollbar-gutter:stable]">
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 z-10 bg-slate-50 text-slate-500 shadow-[0_1px_0_rgba(148,163,184,0.25)]">
                      <tr>
                        <th className="px-4 py-3">Ngày / Mã</th>
                        <th className="px-4 py-3">Ngày thực tế nộp tiền</th>
                        <th className="px-4 py-3">Từ nguồn</th>
                        <th className="px-4 py-3">Đến nguồn</th>
                        <th className="px-4 py-3 text-right">Số tiền</th>
                        <th className="px-4 py-3 text-right">Thao tác</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {approvedCashDeposits.map((transfer) => (
                        <tr key={transfer.id}>
                          <td className="px-4 py-3">
                            <CopyableText value={transfer.code}><b>{transfer.code}</b></CopyableText>
                            <p className="text-slate-500">{new Date(transfer.transferDate).toLocaleDateString("vi-VN")}</p>
                            <p className="mt-1 inline-flex rounded bg-blue-50 px-2 py-0.5 text-[11px] font-bold text-blue-700">
                              {cashDepositTargetLabels[transfer.depositTargetType || ""] || "Nộp tiền"} · {shiftLabels[transfer.sourceShift || ""] || transfer.sourceShift}
                            </p>
                          </td>
                          <td className="px-4 py-3 text-slate-500">
                            {transfer.actualTransferDate ? new Date(transfer.actualTransferDate).toLocaleDateString("vi-VN", { timeZone: "UTC" }) : "—"}
                            {transfer.approvedBy && <p className="mt-1 text-[11px] text-slate-400">Duyệt bởi {transfer.approvedBy}</p>}
                          </td>
                          <td className="px-4 py-3">{sourceCell(transfer.fromMoneySourceCode)}</td>
                          <td className="px-4 py-3">
                            {sourceCell(transfer.toMoneySourceCode)}
                            {transfer.denominations && transfer.denominations.length > 0 && (
                              <p className="mt-1 text-[11px] font-medium text-slate-500">
                                {transfer.denominations.map((row) => `${money(row.denomination)} x ${row.quantity}`).join(", ")}
                              </p>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <p className="font-bold">{money(transfer.amount)} đ</p>
                            {transfer.feeAmount !== 0 && (
                              <p className={`mt-1 text-[11px] font-medium ${transfer.feeAmount > 0 ? "text-amber-700" : "text-emerald-700"}`}>
                                {transferFeeLabels(transfer, moneySourceNameByCode.get(transfer.fromMoneySourceCode)).map((line) => `${line.label}: ${money(line.amount)} đ`).join(" · ")} · Clear: {money(transfer.amount + transfer.feeAmount)} đ
                              </p>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right">
                            {canApproveTransfer ? (
                              <ActionIcon kind="reopen" title="Mở lại phiếu (về chờ duyệt để sửa)" onClick={() => {
                                  const reason = window.prompt(`Lý do mở lại phiếu ${transfer.code}?`);
                                  if (reason) void send({ action: "REOPEN_CASH_DEPOSIT_TRANSFER", id: transfer.id, reason }, `Đã mở lại phiếu ${transfer.code}, phiếu đang chờ duyệt để sửa.`);
                                }} />
                            ) : (
                              <span className="text-slate-400">Chờ Admin</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {/* Content Split: Form & Table */}
            <div className="grid xl:grid-cols-[340px_minmax(0,1fr)] gap-5 items-start">
              {canCreate && data.accountingPeriod.status !== "CLOSED" ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!adjustmentBranchCode) {
                      setMessage("Chọn cửa hàng cần điều chỉnh quỹ.");
                      return;
                    }
                    if (!adjustmentMoneySourceCode) {
                      setMessage("Cửa hàng này chưa có quỹ tiền mặt để điều chỉnh.");
                      return;
                    }
                    void send(
                      { action: "CREATE_ADJUSTMENT", ...adjustment, branchCode: adjustmentBranchCode, moneySourceCode: adjustmentMoneySourceCode },
                      "Đã ghi nhận điều chỉnh sổ quỹ.",
                    );
                  }}
                  className="bg-white border border-slate-200 rounded-2xl shadow-lg p-6 space-y-5"
                >
                  <div>
                    <span className="text-[10px] font-bold text-indigo-600 bg-indigo-50 border border-indigo-100 px-2 py-0.5 rounded-full uppercase tracking-wider">
                      Khớp số dư thực tế
                    </span>
                    <h2 className="font-bold text-base text-slate-900 mt-2">Điều chỉnh quỹ</h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Ghi nhận chênh lệch kiểm kê quỹ tiền mặt hoặc số dư tài khoản.
                    </p>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-bold text-slate-600">Ngày điều chỉnh</span>
                      <DateInput className="w-full" value={adjustment.entryDate} onChange={(d) => setAdjustment({ ...adjustment, entryDate: d })} ariaLabel="Ngày điều chỉnh quỹ" />
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-bold text-slate-600">Loại điều chỉnh</span>
                      <select
                        value={adjustment.entryType}
                        onChange={(e) => setAdjustment({ ...adjustment, entryType: e.target.value })}
                        className="w-full pl-3 pr-8 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none shadow-sm transition-all cursor-pointer"
                      >
                        <option value="RECEIPT">Thu (Tăng tiền)</option>
                        <option value="PAYMENT">Chi (Giảm tiền)</option>
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-bold text-slate-600">Cửa hàng</span>
                      <select
                        value={adjustmentBranchCode}
                        // Lọc đang ở một cửa hàng cụ thể thì ô này chỉ hiển thị lại cửa hàng đó;
                        // đổi cửa hàng bằng bộ lọc phía trên để sổ quỹ và form luôn cùng một chỗ.
                        disabled={branchCode !== "ALL"}
                        onChange={(e) => setAdjustment({ ...adjustment, branchCode: e.target.value, moneySourceCode: "" })}
                        className="w-full pl-3 pr-8 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none shadow-sm transition-all cursor-pointer disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500"
                        title={branchCode !== "ALL" ? "Theo bộ lọc Phạm vi cửa hàng phía trên" : undefined}
                      >
                        <option value="">-- Chọn cửa hàng --</option>
                        {visibleStoreOptions(user).map((option) => (
                          <option key={option.code} value={option.code}>
                            {storeLabel(option.code)}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <span className="text-xs font-bold text-slate-600">Nguồn tiền</span>
                      <select
                        value={adjustmentMoneySourceCode}
                        onChange={(e) => setAdjustment({ ...adjustment, moneySourceCode: e.target.value })}
                        className="w-full pl-3 pr-8 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none shadow-sm transition-all cursor-pointer"
                      >
                        <option value="">-- Chọn nguồn tiền --</option>
                        {adjustmentCashSources.map((source) => (
                          <option key={source.id || source.code} value={source.code} title={moneySourceDebugLabel(source, storeLabel(adjustmentBranchCode))}>
                            {moneySourceDisplayName(source, storeLabel(adjustmentBranchCode))}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-bold text-slate-600">Số tiền (đ)</span>
                    <input
                      type="number"
                      min="1"
                      className="w-full pl-3 pr-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none shadow-sm transition-all font-bold"
                      value={adjustment.amount}
                      onChange={(e) => setAdjustment({ ...adjustment, amount: e.target.value })}
                      required
                    />
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-bold text-slate-600">
                      Khoản mục {adjustment.entryType === "PAYMENT" ? "chi phí" : "thu"} (không bắt buộc)
                    </span>
                    <select
                      value={adjustment.categoryCode}
                      onChange={(e) => setAdjustment({ ...adjustment, categoryCode: e.target.value })}
                      className="w-full pl-3 pr-8 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none shadow-sm transition-all cursor-pointer"
                    >
                      <option value="">-- Không đưa vào P&L --</option>
                      {(adjustment.entryType === "PAYMENT" ? feeCategories : receiptCategories).map((category) => (
                        <option key={category.id || category.code} value={category.code}>{category.name}</option>
                      ))}
                    </select>
                    <p className="text-[11px] text-slate-500">
                      Khoản mục quyết định phiếu này đứng ở dòng nào trên Báo cáo nguồn tiền.
                    </p>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-bold text-slate-600">Hạng mục P&L (không bắt buộc)</span>
                    <select
                      value={adjustment.pnlItemCode}
                      onChange={(e) => setAdjustment({ ...adjustment, pnlItemCode: e.target.value })}
                      className="w-full pl-3 pr-8 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none shadow-sm transition-all cursor-pointer"
                    >
                      <option value="">-- Không đưa vào P&L --</option>
                      {adjustmentPnlItems.map((item) => (
                        <option key={item.id || item.code} value={item.code}>{item.name}</option>
                      ))}
                    </select>
                    <p className="text-[11px] text-slate-500">
                      Khai hạng mục thì khoản chênh này lên P&L đúng dòng; để trống thì chỉ đổi số dư quỹ như trước.
                      P&L chỉ tính những dòng CÓ hạng mục.
                    </p>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-bold text-slate-600">Diễn giải lý do</span>
                    <textarea
                      className="w-full pl-3 pr-3 py-2 text-sm bg-white border border-slate-300 rounded-lg h-20 resize-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none shadow-sm transition-all"
                      value={adjustment.description}
                      onChange={(e) => setAdjustment({ ...adjustment, description: e.target.value })}
                      required
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={submitting}
                    className="w-full bg-gradient-to-r from-indigo-600 to-indigo-700 hover:from-indigo-700 hover:to-indigo-800 text-white rounded-xl py-3 text-sm font-bold shadow-md hover:shadow-lg transition-all active:scale-98"
                  >
                    {submitting ? "Đang ghi nhận..." : "Ghi nhận điều chỉnh"}
                  </button>
                </form>
              ) : (
                <div className="bg-white border border-slate-200 rounded-2xl p-6 text-center text-slate-500 shadow-sm">
                  <span className="material-symbols-outlined text-4xl text-slate-300 mb-2">lock</span>
                  <p className="text-sm font-medium">Kỳ kế toán đã khóa hoặc tài khoản không có quyền điều chỉnh quỹ.</p>
                </div>
              )}

              {/* Cashbook Table */}
              <section className="min-w-0 bg-white border border-slate-200 rounded-2xl shadow-lg overflow-hidden">
                <div className="flex flex-col gap-3 border-b border-slate-200 px-6 py-5 lg:flex-row lg:items-center lg:justify-between">
                  <div>
                    <h3 className="font-bold text-slate-900">Phát sinh dòng tiền trong kỳ</h3>
                    <p className="text-xs text-slate-500 mt-1">Danh sách thu/chi và biến động số dư thực tế theo nguồn quỹ.</p>
                  </div>
                  <div className="flex w-full max-w-2xl flex-wrap justify-end gap-2">
                    {canEditAdjustment && (
                      <button
                        type="button"
                        onClick={() => void rerunAllWalletSettlements()}
                        disabled={submitting}
                        title="Tính lại phí của mọi phiếu quyết toán Ví/POS trong kỳ theo doanh thu hiện tại, theo phạm vi cửa hàng đang chọn"
                        className="h-10 shrink-0 inline-flex items-center gap-1.5 rounded-lg border border-indigo-300 bg-white px-3 text-sm font-bold text-indigo-700 shadow-sm hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-60"
                      >
                        <span className="material-symbols-outlined text-[18px]">refresh</span>
                        Chạy lại tất cả Ví/POS trong kỳ
                      </button>
                    )}
                    <input
                      value={transferFilters.draft.transferQuery}
                      onChange={(event) => transferFilters.update({ transferQuery: event.target.value })}
                      onKeyDown={(event) => { if (event.key === "Enter") transferFilters.apply(); }}
                      placeholder="Tìm mã phiếu QTVI..."
                      className="h-10 min-w-0 flex-1 rounded-lg border border-slate-300 px-3 text-sm outline-none focus:border-indigo-500"
                    />
                    <FilterApplyButton className="shrink-0" dirty={transferFilters.dirty} onApply={transferFilters.apply} />
                    {(transferQuery || transferFilters.draft.transferQuery) && (
                      <button type="button" onClick={() => applyTransferFiltersNow({ transferQuery: "" })} className="h-10 rounded-lg border border-slate-300 px-3 text-sm font-bold text-slate-600 hover:bg-slate-50">Xóa</button>
                    )}
                    <ExportExcelButton fileName="dong_tien_trong_ky" sheetName="Dong tien" targetId="cashflow-movement-table" className="h-10 shrink-0 rounded-lg border border-slate-300 bg-white px-3 text-sm font-bold text-slate-600 hover:bg-slate-50 inline-flex items-center gap-1.5" />
                  </div>
                </div>

                {transferSearchHint && (
                  <div className="border-b border-amber-100 bg-amber-50 px-6 py-2.5 text-xs font-medium text-amber-800">{transferSearchHint}</div>
                )}

                {selectedTransfer?.transferPurpose === "WALLET_SETTLEMENT" && (
                  <div className="border-b border-indigo-100 bg-indigo-50/70 px-6 py-4">
                    <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
                      <div>
                        <p className="text-xs font-bold uppercase tracking-wide text-indigo-600">Chi tiết quyết toán Ví/POS</p>
                        <p className="mt-1 font-bold text-slate-900">{selectedTransfer.code}</p>
                        <p className="mt-1 text-xs text-slate-600">{selectedTransfer.fromMoneySourceCode} → {selectedTransfer.toMoneySourceCode} · Ngày doanh thu {selectedTransfer.sourceReportDate ? new Date(selectedTransfer.sourceReportDate).toLocaleDateString("vi-VN", { timeZone: "UTC" }) : "—"}</p>
                      </div>
                      <div className="grid grid-cols-3 gap-2 text-right">
                        <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                          <p className="text-[11px] font-semibold text-slate-500">Thực nhận</p>
                          <p className="font-bold text-emerald-700">{money(selectedTransfer.amount)} đ</p>
                        </div>
                        <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                          <p className="text-[11px] font-semibold text-slate-500">Phí</p>
                          <p className="font-bold text-amber-700">{money(selectedTransfer.feeAmount)} đ</p>
                        </div>
                        <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
                          <p className="text-[11px] font-semibold text-slate-500">Gross đã clear</p>
                          <p className="font-bold text-indigo-700">{money(selectedTransfer.amount + selectedTransfer.feeAmount)} đ</p>
                        </div>
                      </div>
                    </div>
                    {/* Doanh thu ngày đó được nạp lại thì phiếu này vẫn giữ gross cũ. Nút dưới
                        tính lại phí theo doanh thu hiện tại, giữ nguyên số tiền thật đã về. */}
                    {canEdit && selectedTransfer.status === "APPROVED" && (
                      <div className="mt-3 flex flex-wrap items-center gap-3">
                        <button
                          type="button"
                          onClick={() => void rerunWalletSettlement(selectedTransfer)}
                          disabled={submitting}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-300 bg-white px-3 py-2 text-xs font-bold text-indigo-700 shadow-sm transition hover:bg-indigo-50 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          <span className="material-symbols-outlined text-[16px]">refresh</span>
                          Chạy lại theo doanh thu hiện tại
                        </button>
                        <p className="text-[11px] leading-5 text-slate-600">
                          Dùng khi đã nạp lại doanh thu của ngày {selectedTransfer.sourceReportDate ? new Date(selectedTransfer.sourceReportDate).toLocaleDateString("vi-VN", { timeZone: "UTC" }) : "doanh thu"}:
                          hệ thống tính lại phí theo doanh thu mới, số tiền thật về ngân hàng giữ nguyên. Xem số trước khi xác nhận.
                        </p>
                      </div>
                    )}
                  </div>
                )}

                <div id="cashflow-movement-table" className="max-h-[640px] overflow-auto overscroll-contain [scrollbar-gutter:stable]">
                  <table className="min-w-[1050px] w-full text-left text-sm">
                    <thead className="sticky top-0 z-10 bg-slate-50 text-xs font-bold text-slate-500 uppercase tracking-wider border-b border-slate-200 shadow-[0_1px_0_rgba(148,163,184,0.25)]">
                      <tr>
                        <th className="px-5 py-3.5 text-left">Ngày</th>
                        <th className="px-5 py-3.5 text-left">Chứng từ/Nguồn</th>
                        <th className="px-5 py-3.5 text-left">Diễn giải</th>
                        <th className="px-5 py-3.5 text-right">Phát sinh Thu</th>
                        <th className="px-5 py-3.5 text-right">Phát sinh Chi</th>
                        <th className="px-5 py-3.5 text-right">Số dư quỹ</th>
                        {/* Ghim sang phải: bảng sổ quỹ luôn phải cuộn ngang, không ghim thì nút Sửa nằm ngoài vùng nhìn. */}
                        {canEditAdjustment && <th className="sticky right-0 z-20 border-l border-slate-200 bg-slate-50 px-5 py-3.5 text-right">Thao tác</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filteredCashbook.length === 0 ? (
                        <tr>
                          <td colSpan={canEditAdjustment ? 7 : 6} className="px-5 py-12 text-center text-slate-400 font-medium">
                            Chưa có phát sinh dòng tiền nào trong kỳ này.
                          </td>
                        </tr>
                      ) : (
                        filteredCashbook.slice(0, cashbookRows.limit).map((row) => (
                          <tr key={`${row.type}-${row.id}`} className={`${normalizedTransferQuery && row.code.toLowerCase().includes(normalizedTransferQuery) ? "bg-indigo-50/70" : ""} hover:bg-slate-50/40 transition-colors`}>
                            <td className="px-5 py-4 whitespace-nowrap text-slate-500 text-xs font-medium">
                              {new Date(row.date).toLocaleDateString("vi-VN")}
                            </td>
                            <td className="px-5 py-4 whitespace-nowrap text-xs font-bold text-slate-800">
                              <div className="flex flex-col gap-0.5">
                                <CopyableText value={row.code}><span>{row.code}</span></CopyableText>
                                <span className="text-[10px] text-slate-400 font-semibold" title={`Nguồn chi tiết: ${row.moneySourceCode}`}>
                                  {moneySourceSummaryLabel.get(row.moneySourceCode) || row.moneySourceCode}
                                </span>
                              </div>
                            </td>
                            <td className="px-5 py-4 text-xs font-medium text-slate-700 max-w-xs truncate">
                              {row.description}
                            </td>
                            <td className="px-5 py-4 whitespace-nowrap text-right text-xs font-semibold text-emerald-700">
                              {row.receipt > 0 ? `+${money(row.receipt)} đ` : <span className="text-slate-300">-</span>}
                            </td>
                            <td className="px-5 py-4 whitespace-nowrap text-right text-xs font-semibold text-rose-700">
                              {row.payment > 0 ? `-${money(row.payment)} đ` : <span className="text-slate-300">-</span>}
                            </td>
                            <td className="px-5 py-4 whitespace-nowrap text-right text-xs font-bold text-slate-900">
                              {money(row.balance)} đ
                            </td>
                            {/* Chỉ phiếu điều chỉnh quỹ sửa được tại đây; phiếu thu/chi sửa ở màn
                                Phiếu thu/chi, phiếu điều tiền sửa ở bảng phiếu phía trên. */}
                            {canEditAdjustment && (
                              <td className="sticky right-0 border-l border-slate-100 bg-white px-5 py-4 whitespace-nowrap text-right">
                                {row.type === "ADJUSTMENT" ? (
                                  <ActionIcon kind="edit" title="Sửa phiếu điều chỉnh" onClick={() => openAdjustmentEdit(row)} />
                                ) : (
                                  <span className="text-slate-300">-</span>
                                )}
                              </td>
                            )}
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
                <ShowMoreRows shown={Math.min(cashbookRows.limit, filteredCashbook.length)} total={filteredCashbook.length} step={200} onMore={cashbookRows.more} onAll={cashbookRows.all} unit="dòng sổ quỹ" />
              </section>
            </div>
          </div>
        )}

        {/* TAB 2: Accruals */}
        {active === "accruals" && (
          <div className="grid xl:grid-cols-[380px_1fr] gap-6 items-start">
            {canCreate ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void send({ action: "CREATE_ACCRUAL", ...accrual }, "Đã tạo lịch phân bổ chi phí.");
                }}
                className="bg-white border border-slate-200 rounded-2xl shadow-lg p-6 space-y-5"
              >
                <div>
                  <span className="text-[10px] font-bold text-indigo-600 bg-indigo-50 border border-indigo-100 px-2 py-0.5 rounded-full uppercase tracking-wider">
                    Phân bổ nhiều kỳ (Prepaid Expense)
                  </span>
                  <h2 className="font-bold text-base text-slate-900 mt-2">Tạo khoản phân bổ</h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Khai báo chi phí trả trước (thuê nhà, bảo hiểm...) cần trích trước phân bổ hàng tháng.
                  </p>
                </div>

                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-bold text-slate-600">Tên khoản phân bổ *</span>
                  <input
                    type="text"
                    className="w-full pl-3 pr-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none shadow-sm transition-all"
                    value={accrual.name}
                    onChange={(e) => setAccrual({ ...accrual, name: e.target.value })}
                    required
                  />
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-bold text-slate-600">Cửa hàng</span>
                    <select
                      value={accrual.branchCode}
                      onChange={(e) => setAccrual({ ...accrual, branchCode: e.target.value })}
                      className="w-full pl-3 pr-8 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none shadow-sm transition-all cursor-pointer"
                    >
                      {visibleStoreOptions(user).map((option) => (
                        <option key={option.code} value={option.code}>
                          {storeLabel(option.code)}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-bold text-slate-600">Nhóm chi phí</span>
                    <select
                      value={accrual.categoryCode}
                      onChange={(e) => setAccrual({ ...accrual, categoryCode: e.target.value })}
                      className="w-full pl-3 pr-8 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none shadow-sm transition-all cursor-pointer"
                      required
                    >
                      <option value="">{feeCategories.length === 0 ? "-- Chưa khai báo khoản mục chi phí --" : "-- Chọn khoản mục chi phí --"}</option>
                      {feeCategories.map((category) => (
                        <option key={category.code} value={category.code}>
                          {category.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {/* Không có hạng mục P&L thì bút toán phân bổ hàng kỳ chỉ là 6428 trơ và rơi
                    ra khỏi bảng Tổng hợp chi phí, nên bắt buộc chọn ngay từ lúc tạo. */}
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-bold text-slate-600">Hạng mục P&amp;L *</span>
                  <select
                    value={accrual.pnlItemCode}
                    onChange={(e) => setAccrual({ ...accrual, pnlItemCode: e.target.value, departmentCode: "" })}
                    className="w-full pl-3 pr-8 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none shadow-sm transition-all cursor-pointer"
                    required
                  >
                    <option value="">{pnlItems.length === 0 ? "-- Chưa khai báo hạng mục P&L --" : "-- Chọn hạng mục P&L --"}</option>
                    {pnlItems.map((item) => (
                      <option key={item.code} value={item.code}>{item.code} - {item.name}</option>
                    ))}
                  </select>
                  <span className="text-[11px] font-medium text-slate-500">
                    Quyết định số phân bổ từng kỳ đứng ở dòng chi phí nào trên P&amp;L và tab Tổng hợp chi phí.
                  </span>
                </div>

                <label className="block text-xs font-bold text-slate-600">
                  Bộ phận *
                  <DepartmentSelect
                    value={accrual.departmentCode}
                    pnlItemCode={accrual.pnlItemCode}
                    items={pnlItems}
                    onChange={(departmentCode) => setAccrual({ ...accrual, departmentCode })}
                  />
                </label>

                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-bold text-slate-600">Tổng giá trị phân bổ (đ) *</span>
                  <input
                    type="number"
                    min="1"
                    className="w-full pl-3 pr-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none shadow-sm transition-all font-bold"
                    value={accrual.totalAmount}
                    onChange={(e) => setAccrual({ ...accrual, totalAmount: e.target.value })}
                    required
                  />
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-bold text-slate-600">Từ kỳ kế toán</span>
                    <MonthInput className="w-full" value={accrual.startPeriod} onChange={(startPeriod) => setAccrual({ ...accrual, startPeriod })} ariaLabel="Kỳ bắt đầu phân bổ" />
                  </div>

                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-bold text-slate-600">Số kỳ phân bổ</span>
                    <input
                      type="number"
                      min="0.01"
                      step="0.01"
                      className="w-full pl-3 pr-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 outline-none shadow-sm transition-all"
                      value={accrual.numberOfPeriods}
                      onChange={(e) => setAccrual({ ...accrual, numberOfPeriods: e.target.value })}
                      required
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full bg-gradient-to-r from-indigo-600 to-indigo-700 hover:from-indigo-700 hover:to-indigo-800 text-white rounded-xl py-3 text-sm font-bold shadow-md hover:shadow-lg transition-all active:scale-98"
                >
                  {submitting ? "Đang lưu..." : "Tạo lịch phân bổ"}
                </button>
              </form>
            ) : (
              <div className="bg-white border border-slate-200 rounded-2xl p-6 text-center text-slate-500 shadow-sm">
                <span className="material-symbols-outlined text-4xl text-slate-300 mb-2">lock</span>
                <p className="text-sm font-medium">Tài khoản của bạn không có quyền lập lịch trích trước phân bổ.</p>
              </div>
            )}

            {/* Accruals List */}
            <section className="space-y-6">
              {/* Ghi nhận cả tháng một lần: mỗi khoản trả trước đẻ ra 10-12 dòng, bấm từng dòng
                  không xuể (yêu cầu 09/09/2026). Bấm lại nhiều lần không ghi trùng — nút chỉ ăn
                  dòng còn "Chờ phân bổ", nên khoản thêm sau chỉ việc bấm lại đúng tháng đó. */}
              {canEdit && (
                <div className="bg-white border border-slate-200 rounded-2xl shadow-sm p-4 flex flex-wrap items-end gap-3">
                  <label className="text-xs font-bold text-slate-600 block">
                    Ghi nhận theo tháng
                    <MonthInput className="w-40 mt-1" value={accrualBulkPeriod} onChange={setAccrualBulkPeriod} ariaLabel="Tháng cần ghi nhận chi phí phân bổ" />
                  </label>
                  <button
                    type="button"
                    disabled={submitting || accrualBulkStats.planned === 0}
                    onClick={() => void send(
                      { action: "POST_ACCRUAL_MONTH", period: accrualBulkPeriod, branchCode },
                      (payload) => {
                        const locked = (payload.lockedBranches as string[] | undefined) || [];
                        const lockNote = locked.length ? ` Bỏ qua ${locked.map(storeLabel).join(", ")} vì kỳ đã khóa sổ.` : "";
                        return `Đã ghi nhận ${payload.changed ?? 0} kỳ phân bổ của tháng ${monthLabel(accrualBulkPeriod)} (${money(Number(payload.amount || 0))} đ). Chạy Đồng bộ ghi sổ trên Sổ cái để lên bút toán.${lockNote}`;
                      },
                    )}
                    className="rounded-xl bg-indigo-600 px-4 py-2 text-sm font-bold text-white shadow-md transition hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-slate-300"
                  >
                    Ghi nhận {accrualBulkStats.planned} kỳ chờ · {money(accrualBulkStats.plannedAmount)} đ
                  </button>
                  <button
                    type="button"
                    disabled={submitting || accrualBulkStats.posted === 0}
                    onClick={() => {
                      if (!confirm(`Bỏ ghi nhận ${accrualBulkStats.posted} kỳ phân bổ của tháng ${monthLabel(accrualBulkPeriod)}? Bút toán phân bổ của các kỳ này sẽ bị xoá khỏi sổ cái.`)) return;
                      void send(
                        { action: "UNPOST_ACCRUAL_MONTH", period: accrualBulkPeriod, branchCode },
                        (payload) => `Đã bỏ ghi nhận ${payload.changed ?? 0} kỳ phân bổ của tháng ${monthLabel(accrualBulkPeriod)}. Sửa lại hạng mục rồi ghi nhận lại là số vào đúng chỗ.`,
                      );
                    }}
                    className="rounded-xl border border-slate-300 px-4 py-2 text-sm font-bold text-slate-600 transition hover:bg-slate-50 disabled:cursor-not-allowed disabled:text-slate-300"
                  >
                    Bỏ ghi nhận {accrualBulkStats.posted} kỳ đã ghi
                  </button>
                  <p className="text-[11px] text-slate-500 basis-full">
                    Chỉ đụng tới các khoản của {branchCode === "ALL" ? "tất cả cửa hàng" : storeLabel(branchCode)} theo bộ lọc phía trên. Bấm lại sau khi thêm khoản mới cũng không ghi trùng: nút chỉ ăn dòng còn chờ.
                  </p>
                </div>
              )}
              {accrualFocus && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-sm text-amber-800">
                  <span>Đang xem khoản phân bổ <b>{accrualFocus}</b> (mở từ link chứng từ).</span>
                  <button type="button" onClick={() => setAccrualFocus("")} className="font-bold underline">Xem tất cả khoản phân bổ</button>
                </div>
              )}
              {visibleAccruals.length === 0 ? (
                <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center text-slate-400 font-medium shadow-sm">
                  {data.accruals.length === 0 ? "Chưa có khoản phân bổ chi phí trích trước nào được tạo." : "Không có khoản phân bổ nào có kỳ trong khoảng thời gian đang lọc."}
                </div>
              ) : (
                visibleAccruals.map((row) => (
                  <div key={row.id} className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-lg shadow-slate-100/50">
                    <div className="px-6 py-4 border-b border-slate-200 bg-slate-50/50 flex justify-between items-center gap-3">
                      <div>
                        <span className="text-[10px] font-bold text-indigo-700 bg-indigo-50 border border-indigo-100 px-2 py-0.5 rounded-full uppercase">
                          {row.code}
                        </span>
                        {/* Khoản sinh từ phiếu chi trả trước: tiền đã ra quỹ và đang treo 242,
                            mỗi kỳ ghi nhận là rút dần 242 chứ không phải khoản còn phải trả. */}
                        {row.sourceType === "VOUCHER" && (
                          <span
                            className="ml-1.5 text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full"
                            title={`Sinh tự động từ phiếu chi ${row.code.replace(/^PB-/, "")}. Tiền đã chi và đang treo chi phí trả trước (242); mỗi kỳ ghi nhận sẽ rút dần khoản treo đó vào chi phí.`}
                          >
                            Đã chi tiền · từ phiếu <DocLink code={row.code.replace(/^PB-/, "")} />
                          </span>
                        )}
                        {/* Khoản sinh từ công nợ phải trả khai tay có phân bổ: nợ NCC đã treo
                            Nợ 242 / Có 331, mỗi kỳ ghi nhận rút dần 242 vào chi phí. */}
                        {row.sourceType === "DEBT" && (
                          <span
                            className="ml-1.5 text-[10px] font-bold text-violet-700 bg-violet-50 border border-violet-200 px-2 py-0.5 rounded-full"
                            title={`Sinh tự động từ công nợ phải trả ${row.code.replace(/^PB-/, "")}. Khoản nợ đang treo chi phí trả trước (242); mỗi kỳ ghi nhận sẽ rút dần vào chi phí. Sửa số tiền/số kỳ ở màn Công nợ Đối tác.`}
                          >
                            Chưa trả tiền · từ công nợ <DocLink code={row.code.replace(/^PB-/, "")} />
                          </span>
                        )}
                        {/* Phiếu xuất khác có phân bổ: ghi sổ giá vốn theo kho đã treo Nợ 242 / Có 152. */}
                        {row.sourceType === "INVENTORY_ISSUE" && (
                          <span
                            className="ml-1.5 text-[10px] font-bold text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full"
                            title={`Sinh tự động từ phiếu xuất kho ${row.code.replace(/^PB-/, "")}. Trị giá xuất đang treo chi phí trả trước (242); mỗi kỳ ghi nhận sẽ rút dần vào hạng mục P&L của phiếu. Số tiền tự cập nhật theo trị giá phiếu khi Ghi sổ kỳ.`}
                          >
                            Xuất kho phân bổ · từ phiếu <DocLink code={row.code.replace(/^PB-/, "")} />
                          </span>
                        )}
                        <h4 className="font-bold text-slate-900 mt-1">{row.name}</h4>
                        <p className="text-xs text-slate-500 font-semibold mt-0.5">
                          Cửa hàng: {storeLabel(row.branchCode)} · Khoản mục: {feeCategoryLabel(row.categoryCode)} · Thời gian: {formatPeriodCount(row.numberOfPeriods)} kỳ
                        </p>
                        {/* Khoản tạo trước khi có ô hạng mục vẫn phải khai bù được, nếu không các
                            kỳ còn lại của nó sẽ mãi nằm ngoài bảng Tổng hợp chi phí. */}
                        <div className="mt-1.5 flex flex-wrap items-center gap-2">
                          <span className={`text-[11px] font-bold ${row.pnlItemCode ? "text-slate-500" : "text-amber-700"}`}>
                            Hạng mục P&amp;L:
                          </span>
                          {canEdit ? (
                            <select
                              value={row.pnlItemCode || ""}
                              onChange={(e) => void send({ action: "UPDATE_ACCRUAL_PNL_ITEM", accrualId: row.id, pnlItemCode: e.target.value }, "Đã cập nhật hạng mục P&L. Chạy lại hạch toán kỳ trên Sổ cái để bút toán phân bổ nhận hạng mục mới.")}
                              className={`rounded-lg border px-2 py-1 text-[11px] font-bold outline-none ${row.pnlItemCode ? "border-slate-300 bg-white text-slate-700" : "border-amber-300 bg-amber-50 text-amber-800"}`}
                            >
                              <option value="">-- Chưa phân loại, chưa lên bảng chi phí --</option>
                              {pnlItems.map((item) => (
                                <option key={item.code} value={item.code}>{item.code} - {item.name}</option>
                              ))}
                            </select>
                          ) : (
                            <span className="text-[11px] font-bold text-slate-700">
                              {row.pnlItemCode || "Chưa phân loại"}
                            </span>
                          )}
                          {canEdit && row.pnlItemCode && (
                            <DepartmentSelect
                              value={row.departmentCode || ""}
                              pnlItemCode={row.pnlItemCode}
                              items={pnlItems}
                              onChange={(departmentCode) => void send({ action: "UPDATE_ACCRUAL_PNL_ITEM", accrualId: row.id, pnlItemCode: row.pnlItemCode, departmentCode }, "Đã cập nhật bộ phận. Chạy lại hạch toán kỳ trên Sổ cái để bút toán phân bổ nhận bộ phận mới.")}
                              className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-[11px] font-bold text-slate-700 outline-none"
                            />
                          )}
                        </div>
                      </div>

                      <div className="text-right">
                        <p className="text-sm font-bold text-slate-900">{money(row.totalAmount)} đ</p>
                        <span className="text-[10px] font-bold text-slate-500 bg-slate-100 border border-slate-200 px-2.5 py-0.5 rounded-full uppercase mt-1 inline-block">
                          {row.status}
                        </span>
                      </div>
                    </div>

                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-sm">
                        <thead className="bg-slate-50/40 text-[10px] font-bold text-slate-500 uppercase tracking-wider border-b border-slate-100">
                          <tr>
                            <th className="px-5 py-2.5">Kỳ phân bổ</th>
                            <th className="px-5 py-2.5 text-right">Số tiền chi phí</th>
                            <th className="px-5 py-2.5 text-center">Trạng thái hạch toán</th>
                            <th className="px-5 py-2.5 text-right">Thao tác</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {row.schedules.filter((schedule) => periodInRange(schedule.period, selectedRange)).map((schedule) => (
                            <tr key={schedule.id} className="hover:bg-slate-50/30 transition-colors">
                              <td className="px-5 py-3 text-xs font-semibold text-slate-700">
                                {schedule.period}
                              </td>
                              <td className="px-5 py-3 text-right text-xs font-bold text-slate-900">
                                {money(schedule.amount)} đ
                              </td>
                              <td className="px-5 py-3 text-center text-xs">
                                <span className={`px-2 py-0.5 rounded text-[10px] font-bold ${schedule.status === "POSTED"
                                    ? "bg-emerald-50 text-emerald-700 border border-emerald-100"
                                    : "bg-slate-50 text-slate-500 border border-slate-200"
                                  }`}>
                                  {schedule.status === "POSTED" ? "Đã phân bổ" : "Chờ phân bổ"}
                                </span>
                              </td>
                              <td className="px-5 py-3 text-right text-xs">
                                {canEdit && schedule.status === "PLANNED" && (
                                  <button
                                    onClick={() => void send({ action: "POST_ACCRUAL", scheduleId: schedule.id }, "Đã ghi nhận chi phí phân bổ.")}
                                    className="text-xs font-bold text-indigo-600 hover:underline"
                                  >
                                    Ghi nhận chi phí
                                  </button>
                                )}
                                {schedule.status === "POSTED" && (
                                  canEdit ? (
                                    <button
                                      onClick={() => {
                                        if (!confirm(`Bỏ ghi nhận kỳ ${schedule.period} của ${row.name}? Bút toán phân bổ của kỳ này sẽ bị xoá khỏi sổ cái.`)) return;
                                        void send({ action: "UNPOST_ACCRUAL", scheduleId: schedule.id }, "Đã bỏ ghi nhận kỳ phân bổ.");
                                      }}
                                      className="text-xs font-bold text-slate-400 hover:text-rose-600 hover:underline"
                                      title="Đưa kỳ này về Chờ phân bổ và xoá bút toán phân bổ tương ứng"
                                    >
                                      Bỏ ghi nhận
                                    </button>
                                  ) : (
                                    <span className="text-slate-400 font-semibold text-[10px]">Đã ghi sổ cái</span>
                                  )
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))
              )}
            </section>
          </div>
        )}

        {/* TAB 3: Closing Period */}
        {active === "expenses" && (
          <div className="space-y-6">
            <div className="grid md:grid-cols-3 gap-4">
              <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm">
                <p className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Chi phí đã vào sổ kỳ {period.slice(5, 7)}/{period.slice(0, 4)}</p>
                <p className="text-2xl font-black text-slate-900 mt-1">{money(data.expenseSummary.postedTotal)} đ</p>
                <p className="text-xs text-slate-500 mt-1">Chỉ gồm chi phí đã gán hạng mục P&amp;L; khoản chưa phân loại không tính vào đây.</p>
              </div>
              <div className={`border rounded-2xl p-5 shadow-sm ${data.expenseSummary.pending.length ? "bg-amber-50/60 border-amber-200" : "bg-white border-slate-200"}`}>
                <p className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Chờ hạch toán</p>
                <p className={`text-2xl font-black mt-1 ${data.expenseSummary.pending.length ? "text-amber-700" : "text-slate-900"}`}>{money(data.expenseSummary.pendingTotal)} đ</p>
                <p className="text-xs text-slate-500 mt-1">
                  {data.expenseSummary.pending.length
                    ? `${data.expenseSummary.pending.reduce((sum, row) => sum + row.count, 0)} bản ghi đã nhập nhưng chưa thành bút toán.`
                    : "Mọi bản ghi chi phí của kỳ đã vào sổ."}
                </p>
              </div>
              <div className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm">
                <p className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Nguồn phát sinh</p>
                <p className="text-2xl font-black text-slate-900 mt-1">{data.expenseSummary.bySource.length} nguồn</p>
                <p className="text-xs text-slate-500 mt-1">
                  {data.expenseSummary.byLine.reduce((sum, line) => sum + line.items.length, 0)} hạng mục P&L có phát sinh trong kỳ.
                </p>
              </div>
            </div>

            {/* Tiền đã chi nhưng chưa gán hạng mục P&L không phân bổ được vào dòng chi phí nào,
                nên không cộng vào bảng. Vẫn phải hiện số để kế toán biết còn bao nhiêu phải đi
                phân loại, chứ không im lặng bỏ qua. */}
            {data.expenseSummary.unclassifiedTotal !== 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-200 bg-amber-50/60 p-4">
                <div className="flex items-start gap-2">
                  <span className="material-symbols-outlined text-base text-amber-600">rule</span>
                  <div>
                    <p className="text-sm font-bold text-amber-800">
                      Chưa phân loại hạng mục P&amp;L: {money(data.expenseSummary.unclassifiedTotal)} đ
                      <span className="font-medium"> · {data.expenseSummary.unclassifiedLines} dòng bút toán</span>
                    </p>
                    <p className="text-xs text-amber-700 mt-0.5">
                      Đây mới là khoản chi tiền, chưa gán hạng mục nên không được cộng vào bảng phân bổ bên dưới.
                      Mở phiếu gốc bổ sung Hạng mục P&amp;L thì số sẽ tự chạy vào đúng dòng chi phí.
                    </p>
                  </div>
                </div>
                <a
                  href={`/vouchers${branchCode === "ALL" ? "?voucherType=PAYMENT" : `?voucherType=PAYMENT&branchCode=${branchCode}`}`}
                  className="rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-xs font-bold text-amber-800 hover:bg-amber-100"
                >
                  Mở phiếu chi để phân loại
                </a>
              </div>
            )}

            <p className="text-xs text-slate-500 flex items-center gap-1.5">
              <span className="material-symbols-outlined text-base text-slate-400">info</span>
              Tab này gom theo kỳ kế toán và phạm vi cửa hàng. Bộ lọc khoảng thời gian và nguồn tiền phía trên chỉ áp dụng cho Sổ quỹ dòng tiền.
              Muốn thêm hoặc sửa một khoản chi phí, bấm vào nguồn tương ứng để mở đúng màn hình gốc.
            </p>

            {data.expenseSummary.bySource.length === 0 ? (
              <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center text-slate-400 font-medium shadow-sm">
                Kỳ này chưa có bút toán chi phí nào. Nếu đã nhập phiếu chi, lương hay khấu hao, chạy hạch toán kỳ trên Sổ cái Kế toán rồi tải lại.
              </div>
            ) : (
              <div className="grid xl:grid-cols-2 gap-6 items-start">
                <section className="bg-white border border-slate-200 rounded-2xl shadow-lg overflow-hidden" data-export-root>
                  <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
                    <div>
                      <h3 className="font-bold text-slate-900">Theo nguồn phát sinh</h3>
                      <p className="text-xs text-slate-500 mt-0.5">Mỗi dòng là một màn hình nhập chi phí; bấm để mở màn đó.</p>
                    </div>
                    <ExportExcelButton fileName={`tong_hop_chi_phi_theo_nguon_${period}`} sheetName="Theo nguon" className="h-9 shrink-0 rounded-lg border border-slate-300 bg-white px-3 text-xs font-bold text-slate-600 hover:bg-slate-50 inline-flex items-center gap-1.5" />
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <thead className="bg-slate-50/40 text-[10px] font-bold text-slate-500 uppercase tracking-wider border-b border-slate-100">
                        <tr>
                          <th className="px-5 py-2.5">Nguồn</th>
                          <th className="px-5 py-2.5 text-right">Số bút toán</th>
                          <th className="px-5 py-2.5 text-right">Số tiền (đ)</th>
                          <th className="px-5 py-2.5 text-right">Tỷ trọng</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {data.expenseSummary.bySource.map((row) => (
                          <tr key={row.key} className="hover:bg-slate-50/40 transition-colors">
                            <td className="px-5 py-3">
                              <a href={row.href} className="font-bold text-indigo-700 hover:underline inline-flex items-center gap-1" title={row.hint}>
                                {row.label}
                                <span className="material-symbols-outlined text-sm">open_in_new</span>
                              </a>
                              <p className="text-[11px] text-slate-500 mt-0.5">{row.hint}</p>
                            </td>
                            <td className="px-5 py-3 text-right text-slate-600">
                              <button
                                type="button"
                                onClick={() => focusExpenseDetail({ source: row.key })}
                                title="Xem từng bút toán của nguồn này ở bảng chi tiết"
                                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-indigo-50 hover:text-indigo-700"
                              >
                                {row.entries}
                                <span className="material-symbols-outlined text-sm">filter_alt</span>
                              </button>
                            </td>
                            <td className="px-5 py-3 text-right font-bold text-slate-900">{money(row.amount)}</td>
                            <td className="px-5 py-3 text-right text-slate-600">
                              {data.expenseSummary.postedTotal ? `${Math.round((row.amount / data.expenseSummary.postedTotal) * 1000) / 10}%` : "-"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot className="bg-slate-50/60 border-t border-slate-200 font-bold text-slate-900">
                        <tr>
                          <td className="px-5 py-3">Tổng chi phí đã vào sổ</td>
                          <td className="px-5 py-3 text-right">{data.expenseSummary.bySource.reduce((sum, row) => sum + row.entries, 0)}</td>
                          <td className="px-5 py-3 text-right">{money(data.expenseSummary.postedTotal)}</td>
                          <td className="px-5 py-3 text-right">100%</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </section>

                <section className="bg-white border border-slate-200 rounded-2xl shadow-lg overflow-hidden" data-export-root>
                  <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
                    <div>
                      <h3 className="font-bold text-slate-900">Theo hạng mục P&L</h3>
                      <p className="text-xs text-slate-500 mt-0.5">Cùng cách xếp dòng với báo cáo KQKD; chỉ gồm phiếu đã gán hạng mục P&amp;L.</p>
                    </div>
                    <ExportExcelButton fileName={`tong_hop_chi_phi_theo_hang_muc_${period}`} sheetName="Theo hang muc" className="h-9 shrink-0 rounded-lg border border-slate-300 bg-white px-3 text-xs font-bold text-slate-600 hover:bg-slate-50 inline-flex items-center gap-1.5" />
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <thead className="bg-slate-50/40 text-[10px] font-bold text-slate-500 uppercase tracking-wider border-b border-slate-100">
                        <tr>
                          <th className="px-5 py-2.5">Dòng KQKD / hạng mục</th>
                          <th className="px-5 py-2.5 text-right">Số tiền (đ)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {data.expenseSummary.byLine.map((line) => (
                          <React.Fragment key={line.key}>
                            <tr className="bg-slate-50/60">
                              <td className="px-5 py-2.5 font-bold text-slate-900">{line.label}</td>
                              <td className="px-5 py-2.5 text-right font-bold text-slate-900">{money(line.amount)}</td>
                            </tr>
                            {line.items.map((item) => (
                              <tr key={`${line.key}-${item.code}`} className="hover:bg-slate-50/40 transition-colors">
                                <td className={`px-5 py-2 pl-10 ${item.code === "UNCLASSIFIED" ? "text-amber-700 font-semibold" : "text-slate-700"}`}>
                                  <button
                                    type="button"
                                    onClick={() => focusExpenseDetail({ line: line.key, item: item.code })}
                                    title="Xem từng bút toán của hạng mục này ở bảng chi tiết"
                                    className="inline-flex items-center gap-1 rounded-md text-left hover:text-indigo-700 hover:underline"
                                  >
                                    {item.name}
                                    <span className="material-symbols-outlined text-sm text-slate-400">filter_alt</span>
                                  </button>
                                </td>
                                <td className="px-5 py-2 text-right text-slate-800">{money(item.amount)}</td>
                              </tr>
                            ))}
                          </React.Fragment>
                        ))}
                      </tbody>
                      <tfoot className="bg-slate-50/60 border-t border-slate-200 font-bold text-slate-900">
                        <tr>
                          <td className="px-5 py-3">Tổng chi phí đã vào sổ</td>
                          <td className="px-5 py-3 text-right">{money(data.expenseSummary.postedTotal)}</td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </section>
              </div>
            )}

            {/* Bảng chi tiết từng bút toán (yêu cầu 08/09/2026): chi phí nhập ở nhiều màn nên cần
                một chỗ liệt kê hết, lọc được theo loại phiếu và hạng mục P&L để soát "đủ chưa".
                Tổng khi không lọc phải bằng đúng Tổng chi phí đã vào sổ ở hai bảng gom. */}
            {data.expenseSummary.details.length > 0 && (
              <section id="expense-detail-section" className="bg-white border border-slate-200 rounded-2xl shadow-lg overflow-hidden scroll-mt-4">
                <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="font-bold text-slate-900">Chi tiết bút toán chi phí</h3>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Mỗi dòng là một dòng Nợ tài khoản chi phí trên sổ nhật ký. Lọc theo loại phiếu / hạng mục P&L để đối chiếu với hai bảng gom phía trên; bấm mã chứng từ để mở màn hình gốc.
                    </p>
                  </div>
                  <ExportExcelButton fileName={`chi_tiet_chi_phi_${period}${expenseFilter.source ? `_${expenseFilter.source.toLowerCase()}` : ""}`} sheetName="Chi tiet chi phi" targetId="expense-detail-table" className="h-9 shrink-0 rounded-lg border border-slate-300 bg-white px-3 text-xs font-bold text-slate-600 hover:bg-slate-50 inline-flex items-center gap-1.5" />
                </div>
                <div className="px-6 py-3 border-b border-slate-100 bg-slate-50/40 flex flex-wrap items-end gap-3">
                  <label className="text-[11px] font-bold text-slate-600">
                    Loại phiếu / nguồn
                    <select
                      value={expenseFilters.draft.source}
                      onChange={(event) => expenseFilters.update({ source: event.target.value })}
                      className="mt-1 block h-9 min-w-[200px] rounded-lg border border-slate-300 bg-white px-2 text-sm font-normal"
                    >
                      <option value="">Tất cả nguồn</option>
                      {data.expenseSummary.bySource.map((row) => (
                        <option key={row.key} value={row.key}>{row.label} ({row.entries})</option>
                      ))}
                    </select>
                  </label>
                  <label className="text-[11px] font-bold text-slate-600">
                    Dòng KQKD
                    <select
                      value={expenseFilters.draft.line}
                      onChange={(event) => expenseFilters.update({ line: event.target.value, item: "" })}
                      className="mt-1 block h-9 min-w-[180px] rounded-lg border border-slate-300 bg-white px-2 text-sm font-normal"
                    >
                      <option value="">Tất cả dòng</option>
                      {data.expenseSummary.byLine.map((line) => (
                        <option key={line.key} value={line.key}>{line.label}</option>
                      ))}
                    </select>
                  </label>
                  <label className="text-[11px] font-bold text-slate-600">
                    Hạng mục P&L
                    <select
                      value={expenseFilters.draft.item}
                      onChange={(event) => expenseFilters.update({ item: event.target.value })}
                      className="mt-1 block h-9 min-w-[220px] max-w-[320px] rounded-lg border border-slate-300 bg-white px-2 text-sm font-normal"
                    >
                      <option value="">Tất cả hạng mục</option>
                      {data.expenseSummary.byLine
                        .filter((line) => !expenseFilters.draft.line || line.key === expenseFilters.draft.line)
                        .flatMap((line) => line.items.map((item) => (
                          <option key={`${line.key}-${item.code}`} value={item.code}>{item.name}</option>
                        )))}
                    </select>
                  </label>
                  <label className="text-[11px] font-bold text-slate-600">
                    Tìm
                    <input
                      type="text"
                      value={expenseFilters.draft.query}
                      onChange={(event) => expenseFilters.update({ query: event.target.value })}
                      onKeyDown={(event) => { if (event.key === "Enter") expenseFilters.apply(); }}
                      placeholder="Mã chứng từ, diễn giải, đối tác, TK"
                      className="mt-1 block h-9 w-[240px] rounded-lg border border-slate-300 bg-white px-3 text-sm font-normal"
                    />
                  </label>
                  <FilterApplyButton dirty={expenseFilters.dirty} onApply={expenseFilters.apply} />
                  {(expenseFilterActive || expenseFilters.dirty) && (
                    <button
                      type="button"
                      onClick={() => expenseFilters.applyNow(emptyExpenseDetailFilter)}
                      className="h-9 rounded-lg border border-slate-300 bg-white px-3 text-xs font-bold text-slate-600 hover:bg-slate-50"
                    >
                      Bỏ lọc
                    </button>
                  )}
                  <div className="ml-auto text-right">
                    <p className="text-sm font-bold text-slate-900">{expenseDetailRows.length} dòng · {money(expenseDetailTotal)} đ</p>
                    {expenseFilterActive ? (
                      <p className="text-[11px] text-slate-500">Theo bộ lọc · toàn kỳ {money(data.expenseSummary.postedTotal)} đ</p>
                    ) : Math.abs(expenseDetailTotal - data.expenseSummary.postedTotal) <= expenseDetailRows.length ? (
                      <p className="text-[11px] font-semibold text-emerald-700 inline-flex items-center gap-1">
                        <span className="material-symbols-outlined text-sm">check_circle</span>
                        Khớp Tổng chi phí đã vào sổ
                      </p>
                    ) : (
                      <p className="text-[11px] font-semibold text-rose-700">Lệch {money(expenseDetailTotal - data.expenseSummary.postedTotal)} đ so với tổng đã vào sổ</p>
                    )}
                  </div>
                </div>
                <div className="max-h-[640px] overflow-auto">
                  <table id="expense-detail-table" className="w-full text-left text-sm">
                    <thead className="sticky top-0 z-10 bg-slate-50 text-[10px] font-bold text-slate-500 uppercase tracking-wider border-b border-slate-100">
                      <tr>
                        <th className="px-4 py-2.5 whitespace-nowrap">Ngày</th>
                        <th className="px-4 py-2.5">Chứng từ</th>
                        <th className="px-4 py-2.5">Loại phiếu</th>
                        <th className="px-4 py-2.5">Diễn giải</th>
                        <th className="px-4 py-2.5">Hạng mục P&L</th>
                        <th className="px-4 py-2.5">Tài khoản</th>
                        <th className="px-4 py-2.5 text-right">Số tiền (đ)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {expenseDetailRows.length === 0 && (
                        <tr>
                          <td colSpan={7} className="px-4 py-8 text-center text-slate-400">Không có bút toán nào theo bộ lọc này.</td>
                        </tr>
                      )}
                      {expenseDetailRows.map((row) => (
                        <tr key={row.id} className="hover:bg-slate-50/40 transition-colors align-top">
                          <td className="px-4 py-2 whitespace-nowrap text-slate-700">{new Date(`${row.date}T00:00:00Z`).toLocaleDateString("vi-VN", { timeZone: "UTC" })}</td>
                          <td className="px-4 py-2 whitespace-nowrap">
                            {/* Có mã chứng từ nguồn thì mở đúng phiếu (khách 27/10/2026); bút toán tay / lương vẫn mở màn gốc. */}
                            {row.sourceCode && LINKABLE_EXPENSE_SOURCES.has(row.sourceKey)
                              ? <Link href={docHref(row.sourceCode)} className="font-bold text-indigo-700 hover:underline" title={`Mở ${row.sourceLabel} ${row.sourceCode}`}>{row.sourceCode}</Link>
                              : <a href={row.href} className="font-bold text-indigo-700 hover:underline" title={`Mở ${row.sourceLabel}`}>{row.sourceCode || row.entryCode}</a>}
                            {row.sourceCode && <p className="text-[11px] text-slate-400">{row.entryCode}</p>}
                          </td>
                          <td className="px-4 py-2 whitespace-nowrap text-slate-700">{row.sourceLabel}</td>
                          <td className="px-4 py-2 max-w-[360px] text-slate-700">
                            <span className="line-clamp-2" title={row.description}>{row.description || "-"}</span>
                            {(row.partnerCode || row.departmentCode) && (
                              <p className="text-[11px] text-slate-400">{[row.partnerCode, row.departmentCode].filter(Boolean).join(" · ")}</p>
                            )}
                          </td>
                          <td className={`px-4 py-2 ${row.itemCode === "UNCLASSIFIED" ? "text-amber-700 font-semibold" : "text-slate-700"}`}>
                            {row.itemName}
                            <p className="text-[11px] font-normal text-slate-400">{row.lineLabel}</p>
                          </td>
                          <td className="px-4 py-2 whitespace-nowrap text-slate-600" title={row.accountName}>{row.accountCode}</td>
                          <td className={`px-4 py-2 text-right font-bold whitespace-nowrap ${row.amount < 0 ? "text-rose-700" : "text-slate-900"}`}>{money(row.amount)}</td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot className="sticky bottom-0 bg-slate-50/95 border-t border-slate-200 font-bold text-slate-900">
                      <tr>
                        <td colSpan={6} className="px-4 py-3">{expenseFilterActive ? "Cộng theo bộ lọc" : "Tổng chi phí đã vào sổ"} ({expenseDetailRows.length} dòng)</td>
                        <td className="px-4 py-3 text-right">{money(expenseDetailTotal)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </section>
            )}

            <section className="bg-white border border-slate-200 rounded-2xl shadow-lg overflow-hidden">
              <div className="px-6 py-4 border-b border-slate-200">
                <h3 className="font-bold text-slate-900">Chờ hạch toán</h3>
                <p className="text-xs text-slate-500 mt-0.5">Bản ghi đã nhập ở màn gốc nhưng chưa thành bút toán, nên chưa nằm trong số phía trên và chưa lên báo cáo KQKD.</p>
              </div>
              {data.expenseSummary.pending.length === 0 ? (
                <div className="px-6 py-8 text-center text-emerald-700 font-medium text-sm flex items-center justify-center gap-2">
                  <span className="material-symbols-outlined">check_circle</span>
                  Không còn khoản chi phí nào chờ hạch toán trong kỳ này.
                </div>
              ) : (
                <div className="divide-y divide-slate-100">
                  {data.expenseSummary.pending.map((row) => (
                    <div key={row.key} className="px-6 py-4 flex items-center justify-between gap-4 hover:bg-slate-50/20 transition-colors">
                      <div className="flex items-center gap-3">
                        <span className="material-symbols-outlined text-2xl text-amber-500">pending_actions</span>
                        <div>
                          <a href={row.href} className="text-sm font-bold text-slate-800 hover:text-indigo-700 hover:underline">{row.label}</a>
                          <p className="text-xs text-slate-500 mt-0.5">{row.hint}</p>
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-sm font-bold text-slate-900">{money(row.amount)} đ</p>
                        <p className="text-[11px] text-slate-500">{row.count} bản ghi</p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}

        {active === "closing" && (
          <div className="grid lg:grid-cols-[1fr_340px] gap-6 items-start">
            {/* Checklist */}
            <section className="bg-white border border-slate-200 rounded-2xl shadow-lg overflow-hidden">
              <div className="px-6 py-5 border-b border-slate-200">
                <h3 className="font-bold text-slate-900">Checklist điều kiện khóa sổ {period}</h3>
                <p className="text-xs text-slate-500 mt-1">
                  Hệ thống yêu cầu hoàn thành tất cả điều kiện kiểm tra (checklist) để đóng kỳ kế toán.
                </p>
              </div>

              <div className="divide-y divide-slate-100">
                {data.checklist.length === 0 ? (
                  <div className="px-6 py-8 text-center text-slate-400 font-medium text-sm">
                    Không có checklist kiểm tra được tải.
                  </div>
                ) : (
                  data.checklist.map((item) => (
                    <div key={item.key} className="px-6 py-4 flex items-center justify-between gap-4 hover:bg-slate-50/20 transition-colors">
                      <div className="flex items-center gap-3">
                        <span className={`material-symbols-outlined text-2xl ${item.passed ? "text-emerald-500 font-bold" : "text-rose-500 font-bold animate-pulse"
                          }`}>
                          {item.passed ? "check_circle" : "error"}
                        </span>
                        <div>
                          <p className="text-sm font-bold text-slate-800">{item.label}</p>
                          {!item.passed && (
                            <p className="text-xs text-rose-600 font-semibold mt-0.5">
                              Phát hiện {item.count} bản ghi chưa xử lý triệt để.
                            </p>
                          )}
                        </div>
                      </div>

                      <span className={`px-2.5 py-1 rounded-full text-[10px] font-bold uppercase ${item.passed
                          ? "bg-emerald-50 text-emerald-700 border border-emerald-100"
                          : "bg-rose-50 text-rose-700 border border-rose-100"
                        }`}>
                        {item.passed ? "Đạt" : "Chưa đạt"}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </section>

            {/* Closing Period Widget */}
            <aside className="bg-white border border-slate-200 rounded-2xl p-6 h-fit space-y-5 shadow-lg">
              <div className="flex items-center gap-3">
                <div className={`h-12 w-12 rounded-xl grid place-items-center shadow-sm ${data.accountingPeriod.status === "CLOSED"
                    ? "bg-rose-50 text-rose-600 border border-rose-100"
                    : "bg-emerald-50 text-emerald-600 border border-emerald-100"
                  }`}>
                  <span className="material-symbols-outlined text-2xl font-bold">
                    {data.accountingPeriod.status === "CLOSED" ? "lock" : "lock_open"}
                  </span>
                </div>
                <div>
                  <h3 className="font-bold text-slate-900">
                    {data.accountingPeriod.status === "CLOSED" ? "Kỳ đã khóa" : "Kỳ đang mở"}
                  </h3>
                  <p className="text-xs text-slate-500 font-medium">Phạm vi lọc: {storeLabel(branchCode)}</p>
                </div>
              </div>

              <div className="text-xs text-slate-500 border-t border-b border-slate-100 py-3 space-y-2 font-medium">
                {data.accountingPeriod.status === "CLOSED" && (
                  <>
                    <p>Khóa bởi: <b>{data.accountingPeriod.closedBy || "Hệ thống"}</b></p>
                    <p>Khóa lúc: <b>{data.accountingPeriod.closedAt ? new Date(data.accountingPeriod.closedAt).toLocaleString("vi-VN") : "-"}</b></p>
                  </>
                )}
                {data.accountingPeriod.status === "OPEN" && (
                  <p>Kỳ kế toán đang hoạt động bình thường. Cho phép lập chứng từ, import dữ liệu và đối soát.</p>
                )}
              </div>

              {canClose ? (
                data.accountingPeriod.status !== "CLOSED" ? (
                  <button
                    disabled={data.checklist.some((item) => !item.passed) || submitting}
                    onClick={() => void closePeriod()}
                    className="w-full bg-gradient-to-r from-rose-600 to-rose-700 hover:from-rose-700 hover:to-rose-800 disabled:from-slate-100 disabled:to-slate-100 disabled:text-slate-400 disabled:shadow-none disabled:border-slate-200 text-white rounded-xl py-3 text-sm font-bold shadow-md hover:shadow-lg transition-all active:scale-98 disabled:cursor-not-allowed flex items-center justify-center gap-1.5"
                  >
                    <span className="material-symbols-outlined text-lg">lock</span>
                    Khóa kỳ kế toán
                  </button>
                ) : (
                  <button
                    onClick={() => {
                      const reason = window.prompt("Lý do mở lại kỳ kế toán?");
                      if (reason) void send({ action: "REOPEN_PERIOD", period, branchCode, reason }, "Đã mở lại kỳ kế toán.");
                    }}
                    className="w-full bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-600 hover:to-amber-700 text-white rounded-xl py-3 text-sm font-bold shadow-md hover:shadow-lg transition-all active:scale-98 flex items-center justify-center gap-1.5"
                  >
                    <span className="material-symbols-outlined text-lg">lock_open</span>
                    Mở khóa kỳ
                  </button>
                )
              ) : (
                <p className="text-xs text-slate-500 bg-slate-50 border border-slate-200 p-3 rounded-lg text-center font-medium">
                  Chỉ tài khoản vai trò **Admin** mới được thực hiện khóa hoặc mở kỳ kế toán.
                </p>
              )}
            </aside>
          </div>
        )}

        {/* Cảnh báo nguồn tiền âm / lệch trước khi khóa (khách 13/11/2026) — không chặn khóa. */}
        {active === "closing" && (
          <div className="mt-6 space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <h3 className="font-bold text-slate-900">Kiểm tra nguồn tiền trước khi khóa sổ {period}</h3>
              <button type="button" className="secondary-button !min-h-8 !py-1" disabled={cashCheckLoading} onClick={() => {
                setCashCheckRefreshing(true);
                void loadCashCheck().finally(() => setCashCheckRefreshing(false));
              }}>
                <span className="material-symbols-outlined text-[16px]">refresh</span>
                {cashCheckLoading ? "Đang kiểm tra…" : "Kiểm tra lại"}
              </button>
              {cashCheck && cashCheck.warnings.length > 0 && (
                <span className="text-xs font-bold text-amber-700">{cashCheck.warnings.length} cảnh báo — vẫn khóa được, hệ thống sẽ hỏi xác nhận.</span>
              )}
            </div>
            {cashCheckLoading && !cashCheck && <p className="text-sm text-slate-500">Đang đối chiếu Sổ quỹ với báo cáo Nguồn tiền…</p>}
            {cashCheck && <CashSourceCheckPanel check={cashCheck} showBranch={branchCode === "ALL"} />}
          </div>
        )}
      </main>

      {cashApproval && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-slate-900/45 p-4 backdrop-blur-sm">
          <form onSubmit={approveCashDeposits} className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wide text-emerald-600">Xác nhận duyệt tiền mặt</p>
                <h2 className="mt-1 text-lg font-bold text-slate-900">Duyệt phiếu nộp tiền</h2>
                <p className="mt-1 text-xs text-slate-500">Áp dụng cho {cashApproval.ids.length} phiếu đã chọn.</p>
              </div>
              <button type="button" onClick={() => setCashApproval(null)} className="grid h-9 w-9 place-items-center rounded-lg border border-slate-200 text-slate-500 hover:bg-slate-50">
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>
            <div className="space-y-4 p-5">
              <label className="block text-xs font-bold text-slate-600">
                Ngày nộp tiền *
                <DateInput className="mt-1.5 w-full" value={cashApproval.actualTransferDate} onChange={(value) => setCashApproval((current) => current ? { ...current, actualTransferDate: value } : current)} required ariaLabel="Ngày nộp tiền" />
                <p className="mt-1.5 text-[11px] font-medium text-slate-500">
                  Mặc định ngày bấm duyệt — sửa thành đúng ngày tiền thực nộp. Cả {cashApproval.ids.length} phiếu đang chọn ghi sổ ngày này.
                </p>
              </label>
              <div className="rounded-xl border border-emerald-100 bg-emerald-50 p-4 text-xs text-emerald-900">
                <p className="font-bold">Tổng tiền: {money(data.moneyTransfers.filter((row) => cashApproval.ids.includes(row.id)).reduce((sum, row) => sum + row.amount, 0))} đ</p>
                <p className="mt-1">
                  Sổ quỹ, Báo cáo nguồn tiền và Sổ cái <b>trừ nguồn nộp và cộng nguồn nhận đúng ngày nộp tiền</b> ở trên.
                </p>
              </div>
            </div>
            {message && <p className="mx-5 mb-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-bold text-rose-700">{message}</p>}
            <div className="flex justify-end gap-2 border-t border-slate-200 bg-slate-50 p-4">
              <button type="button" onClick={() => setCashApproval(null)} className="secondary-button">Hủy</button>
              <button disabled={submitting || !cashApproval.actualTransferDate} className="primary-button disabled:opacity-50">{submitting ? "Đang duyệt..." : `Xác nhận duyệt (${cashApproval.ids.length})`}</button>
            </div>
          </form>
        </div>
      )}

      {editingInternalTransfer && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-slate-900/45 p-4 backdrop-blur-sm">
          <form onSubmit={saveInternalTransferEdit} className="w-full max-w-2xl rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wide text-blue-600">Sửa điều tiền nội bộ chờ duyệt</p>
                <h2 className="mt-1 text-lg font-bold text-slate-900">{editingInternalTransfer.transfer.code}</h2>
                <p className="mt-1 text-xs text-slate-500">{storeLabel(editingInternalTransfer.transfer.branchCode)}</p>
              </div>
              <button type="button" onClick={() => setEditingInternalTransfer(null)} className="grid h-9 w-9 place-items-center rounded-lg border border-slate-200 text-slate-500 hover:bg-slate-50">
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>
            <div className="grid gap-4 p-5 sm:grid-cols-2">
              <label className="text-xs font-bold text-slate-600">Ngày điều tiền *<DateInput className="mt-1.5 w-full" value={editingInternalTransfer.transferDate} onChange={(value) => setEditingInternalTransfer((current) => current ? { ...current, transferDate: value } : current)} ariaLabel="Ngày điều tiền nội bộ" /></label>
              <label className="text-xs font-bold text-slate-600">Số tiền *<input className="control mt-1.5 text-right" inputMode="numeric" value={editingInternalTransfer.amount} onChange={(event) => setEditingInternalTransfer((current) => current ? { ...current, amount: event.target.value.replace(/\D/g, "") } : current)} /></label>
              <label className="text-xs font-bold text-slate-600">Từ nguồn *<select className="control mt-1.5" value={editingInternalTransfer.fromMoneySourceCode} onChange={(event) => setEditingInternalTransfer((current) => current ? { ...current, fromMoneySourceCode: event.target.value } : current)}>{transferSourceOptions(moneySources, editingInternalTransfer.transfer).map(({ source, branch }) => <option key={source.code} value={source.code}>{moneySourceDisplayName(source, storeLabel(branch))} · {storeLabel(branch)}</option>)}</select></label>
              <label className="text-xs font-bold text-slate-600">Đến nguồn *<select className="control mt-1.5" value={editingInternalTransfer.toMoneySourceCode} onChange={(event) => setEditingInternalTransfer((current) => current ? { ...current, toMoneySourceCode: event.target.value } : current)}>{transferSourceOptions(moneySources, editingInternalTransfer.transfer).filter(({ source }) => source.code !== editingInternalTransfer.fromMoneySourceCode).map(({ source, branch }) => <option key={source.code} value={source.code}>{moneySourceDisplayName(source, storeLabel(branch))} · {storeLabel(branch)}</option>)}</select></label>
              <label className="text-xs font-bold text-slate-600 sm:col-span-2">Tham chiếu ngoài<input className="control mt-1.5" value={editingInternalTransfer.externalRef} onChange={(event) => setEditingInternalTransfer((current) => current ? { ...current, externalRef: event.target.value } : current)} /></label>
              <label className="text-xs font-bold text-slate-600 sm:col-span-2">Diễn giải *<textarea className="control mt-1.5 min-h-24" value={editingInternalTransfer.description} onChange={(event) => setEditingInternalTransfer((current) => current ? { ...current, description: event.target.value } : current)} /></label>
            </div>
            {message && <p className="mx-5 mb-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-bold text-rose-700">{message}</p>}
            <div className="flex justify-end gap-2 border-t border-slate-200 bg-slate-50 p-4">
              <button type="button" onClick={() => setEditingInternalTransfer(null)} className="secondary-button">Hủy</button>
              <button disabled={submitting || !editingInternalTransfer.transferDate || !editingInternalTransfer.amount || !editingInternalTransfer.fromMoneySourceCode || !editingInternalTransfer.toMoneySourceCode || editingInternalTransfer.fromMoneySourceCode === editingInternalTransfer.toMoneySourceCode || !editingInternalTransfer.description.trim()} className="primary-button disabled:opacity-50">{submitting ? "Đang lưu..." : "Lưu thay đổi"}</button>
            </div>
          </form>
        </div>
      )}

      {editingAdjustment && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-slate-900/45 p-4 backdrop-blur-sm">
          <form onSubmit={saveAdjustmentEdit} className="w-full max-w-2xl rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wide text-indigo-600">Sửa phiếu điều chỉnh quỹ</p>
                <h2 className="mt-1 text-lg font-bold text-slate-900">{editingAdjustment.code}</h2>
                <p className="mt-1 text-xs text-slate-500">Sửa trực tiếp trên phiếu cũ, không sinh phiếu đảo. Số dư quỹ tính lại ngay sau khi lưu.</p>
              </div>
              <button type="button" onClick={() => setEditingAdjustment(null)} className="grid h-9 w-9 place-items-center rounded-lg border border-slate-200 text-slate-500 hover:bg-slate-50">
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>
            <div className="grid gap-4 p-5 sm:grid-cols-2">
              <label className="text-xs font-bold text-slate-600">
                Ngày điều chỉnh *
                <DateInput className="mt-1.5 w-full" value={editingAdjustment.entryDate} onChange={(value) => setEditingAdjustment((current) => current ? { ...current, entryDate: value } : current)} ariaLabel="Ngày điều chỉnh quỹ" />
              </label>
              <label className="text-xs font-bold text-slate-600">
                Loại điều chỉnh *
                {/* Đổi Thu <-> Chi thì hạng mục cũ sai nhóm (Chi: OPEX/Giá vốn/Chi phí khác, Thu: Thu nhập khác) -> bỏ trống để chọn lại. */}
                <select className="control mt-1.5" value={editingAdjustment.entryType} onChange={(event) => setEditingAdjustment((current) => current ? { ...current, entryType: event.target.value, pnlItemCode: event.target.value === current.entryType ? current.pnlItemCode : "" } : current)}>
                  <option value="RECEIPT">Thu (Tăng tiền)</option>
                  <option value="PAYMENT">Chi (Giảm tiền)</option>
                </select>
              </label>
              <label className="text-xs font-bold text-slate-600">
                Cửa hàng *
                {/* Đổi cửa hàng thì quỹ cũ không còn hợp lệ, bỏ trống để buộc chọn lại quỹ của cửa hàng mới. */}
                <select className="control mt-1.5" value={editingAdjustment.branchCode} onChange={(event) => setEditingAdjustment((current) => current ? { ...current, branchCode: event.target.value, moneySourceCode: "" } : current)}>
                  {visibleStoreOptions(user).map((option) => (
                    <option key={option.code} value={option.code}>{storeLabel(option.code)}</option>
                  ))}
                </select>
              </label>
              <label className="text-xs font-bold text-slate-600">
                Nguồn tiền *
                <select className="control mt-1.5" value={editingAdjustment.moneySourceCode} onChange={(event) => setEditingAdjustment((current) => current ? { ...current, moneySourceCode: event.target.value } : current)}>
                  <option value="">-- Chọn quỹ tiền mặt --</option>
                  {/* Quỹ trên phiếu cũ đã bị Ngừng hoạt động vẫn phải hiện, nếu không select sẽ
                      âm thầm nhảy sang quỹ khác và lưu sai nguồn. */}
                  {editingAdjustment.moneySourceCode && !editingAdjustmentSources.some((source) => source.code === editingAdjustment.moneySourceCode) && (
                    <option value={editingAdjustment.moneySourceCode}>
                      {moneySourceSummaryLabel.get(editingAdjustment.moneySourceCode) || editingAdjustment.moneySourceCode} (quỹ cũ)
                    </option>
                  )}
                  {editingAdjustmentSources.map((source) => (
                    <option key={source.id || source.code} value={source.code} title={moneySourceDebugLabel(source, storeLabel(editingAdjustment.branchCode))}>
                      {moneySourceDisplayName(source, storeLabel(editingAdjustment.branchCode))}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-xs font-bold text-slate-600 sm:col-span-2">
                Số tiền (đ) *
                <input className="control mt-1.5 text-right font-bold" inputMode="numeric" value={editingAdjustment.amount} onChange={(event) => setEditingAdjustment((current) => current ? { ...current, amount: event.target.value.replace(/\D/g, "") } : current)} />
              </label>
              <label className="text-xs font-bold text-slate-600 sm:col-span-2">
                Hạng mục P&L (không bắt buộc)
                <select className="control mt-1.5" value={editingAdjustment.pnlItemCode} onChange={(event) => setEditingAdjustment((current) => current ? { ...current, pnlItemCode: event.target.value } : current)}>
                  <option value="">-- Không đưa vào P&L --</option>
                  {/* Hạng mục trên phiếu cũ đã ngừng / sai nhóm vẫn hiện để người dùng thấy mà đổi, không âm thầm mất. */}
                  {editingAdjustment.pnlItemCode && !editingAdjustmentPnlItems.some((item) => item.code === editingAdjustment.pnlItemCode) && (
                    <option value={editingAdjustment.pnlItemCode}>{editingAdjustment.pnlItemCode} (không còn hợp lệ — chọn lại)</option>
                  )}
                  {editingAdjustmentPnlItems.map((item) => (
                    <option key={item.id || item.code} value={item.code}>{item.name}</option>
                  ))}
                </select>
                <span className="mt-1 block text-[11px] font-normal text-slate-500">Khai hạng mục thì khoản chênh này lên P&L đúng dòng; để trống thì chỉ đổi số dư quỹ.</span>
              </label>
              <label className="text-xs font-bold text-slate-600 sm:col-span-2">
                Diễn giải lý do *
                <textarea className="control mt-1.5 min-h-24" value={editingAdjustment.description} onChange={(event) => setEditingAdjustment((current) => current ? { ...current, description: event.target.value } : current)} />
              </label>
            </div>
            {message && <p className="mx-5 mb-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-bold text-rose-700">{message}</p>}
            <div className="flex justify-end gap-2 border-t border-slate-200 bg-slate-50 p-4">
              <button type="button" onClick={() => setEditingAdjustment(null)} className="secondary-button">Hủy</button>
              <button
                disabled={submitting || !editingAdjustment.entryDate || !editingAdjustment.branchCode || !editingAdjustment.moneySourceCode || Number(editingAdjustment.amount) <= 0 || !editingAdjustment.description.trim()}
                className="primary-button disabled:opacity-50"
              >
                {submitting ? "Đang lưu..." : "Lưu thay đổi"}
              </button>
            </div>
          </form>
        </div>
      )}

      {editingCashDeposit && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-slate-900/45 p-4 backdrop-blur-sm">
          <form onSubmit={saveCashDepositEdit} className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wide text-blue-600">Sửa phiếu nộp tiền chờ duyệt</p>
                <h2 className="mt-1 text-lg font-bold text-slate-900">{editingCashDeposit.transfer.code}</h2>
                <p className="mt-1 text-xs text-slate-500">
                  {new Date(editingCashDeposit.transfer.transferDate).toLocaleDateString("vi-VN")} · {storeLabel(editingCashDeposit.transfer.branchCode)} · {shiftLabels[editingCashDeposit.transfer.sourceShift || ""] || editingCashDeposit.transfer.sourceShift}
                </p>
              </div>
              <button type="button" onClick={() => setEditingCashDeposit(null)} className="grid h-9 w-9 place-items-center rounded-lg border border-slate-200 text-slate-500 hover:bg-slate-50">
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>

            <div className="grid min-h-0 flex-1 gap-5 overflow-auto p-5 lg:grid-cols-[320px_1fr]">
              <div className="space-y-4">
                <label className="block text-xs font-bold text-slate-600">
                  Loại nộp tiền
                  <select
                    className="control"
                    value={editingCashDeposit.depositTargetType}
                    onChange={(event) => setEditingCashDeposit((current) => current ? { ...current, depositTargetType: event.target.value === "CO" ? "CO" : "PKT" } : current)}
                  >
                    <option value="PKT">Nộp Tiền PKT</option>
                    <option value="CO">Nộp Tiền Cô</option>
                  </select>
                </label>

                <label className="block text-xs font-bold text-slate-600">
                  Nguồn tiền mặt đi
                  <select
                    className="control"
                    value={editingCashDeposit.fromMoneySourceCode}
                    onChange={(event) => {
                      const nextFrom = event.target.value;
                      setEditingCashDeposit((current) => {
                        if (!current) return current;
                        const nextTarget = current.toMoneySourceCode === nextFrom
                          ? filterMoneySources(moneySources, current.transfer.branchCode).find((source) => source.code !== nextFrom)?.code || ""
                          : current.toMoneySourceCode;
                        return { ...current, fromMoneySourceCode: nextFrom, toMoneySourceCode: nextTarget };
                      });
                    }}
                  >
                    {filterMoneySources(moneySources, editingCashDeposit.transfer.branchCode, ["CASH"]).map((source) => (
                      <option key={source.code} value={source.code}>{moneySourceDisplayName(source, storeLabel(editingCashDeposit.transfer.branchCode))}</option>
                    ))}
                  </select>
                </label>

                <label className="block text-xs font-bold text-slate-600">
                  Nguồn tiền nhận
                  <select
                    className="control"
                    value={editingCashDeposit.toMoneySourceCode}
                    onChange={(event) => setEditingCashDeposit((current) => current ? { ...current, toMoneySourceCode: event.target.value } : current)}
                  >
                    {filterMoneySources(moneySources, editingCashDeposit.transfer.branchCode)
                      .filter((source) => source.code !== editingCashDeposit.fromMoneySourceCode)
                      .map((source) => (
                        <option key={source.code} value={source.code}>{moneySourceDisplayName(source, storeLabel(editingCashDeposit.transfer.branchCode))}</option>
                      ))}
                  </select>
                </label>

                <div className="rounded-xl border border-blue-100 bg-blue-50 p-4 text-xs">
                  <p className="font-bold text-blue-900">Số tiền được khóa</p>
                  <div className="mt-3 space-y-2 text-blue-800">
                    <p className="flex justify-between"><span>Thực nộp</span><b>{money(editingCashDeposit.transfer.amount)} đ</b></p>
                    <p className="flex justify-between"><span>Chi phí làm tròn</span><b>{money(editingCashDeposit.transfer.feeAmount)} đ</b></p>
                    <p className="flex justify-between border-t border-blue-200 pt-2"><span>Tổng clear</span><b>{money(editingCashDeposit.transfer.amount + editingCashDeposit.transfer.feeAmount)} đ</b></p>
                  </div>
                </div>
              </div>

              {/* self-start: ô lưới bị kéo giãn bằng chiều cao hàng mà khung này overflow-hidden
                  nên phần bảng vượt ra bị cắt thẳng, không sinh thanh cuộn. Xem chú thích cùng
                  chỗ ở màn Báo cáo (Nộp tiền trong ngày). */}
              <div className="self-start overflow-hidden rounded-xl border border-slate-200">
                <div className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-4 py-3">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900">Bảng kê mệnh giá</h3>
                    <p className="text-xs text-slate-500">Được đổi cơ cấu số tờ nhưng không đổi tổng thực nộp.</p>
                  </div>
                  <div className="text-right text-xs">
                    <p className="text-slate-500">Đã kê</p>
                    <p className={`font-bold ${editingDenominationTotal === editingCashDeposit.transfer.amount ? "text-emerald-700" : "text-rose-600"}`}>
                      {money(editingDenominationTotal)} / {money(editingCashDeposit.transfer.amount)} đ
                    </p>
                  </div>
                </div>
                {/* Không giới hạn chiều cao: 9 mệnh giá cần ~520px, khung cũ 430px nên dòng
                    đầu và dòng cuối bị giấu sau một thanh cuộn lồng bên trong hộp thoại.
                    Xem chú thích cùng chỗ ở màn Báo cáo (Nộp tiền trong ngày). */}
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="sticky top-0 bg-white text-xs uppercase text-slate-500 shadow-[inset_0_-1px_0_#e2e8f0]">
                      <tr><th className="px-4 py-2.5">Mệnh giá</th><th className="px-4 py-2.5">Số tờ</th><th className="px-4 py-2.5 text-right">Thành tiền</th></tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {editingCashDeposit.denominations.map((row) => {
                        const quantity = Math.max(0, Math.floor(Number(row.quantity) || 0));
                        return (
                          <tr key={row.denomination}>
                            <td className="px-4 py-1 font-bold tabular-nums whitespace-nowrap">{money(row.denomination)} đ</td>
                            <td className="px-4 py-1">
                              <input
                                className="control mt-0 h-8 w-28 py-1 text-right tabular-nums"
                                inputMode="numeric"
                                value={row.quantity}
                                placeholder="0"
                                onChange={(event) => {
                                  const quantityValue = event.target.value.replace(/\D/g, "");
                                  setEditingCashDeposit((current) => current ? {
                                    ...current,
                                    denominations: current.denominations.map((item) => item.denomination === row.denomination ? { ...item, quantity: quantityValue } : item),
                                  } : current);
                                }}
                              />
                            </td>
                            <td className="px-4 py-1 text-right font-bold tabular-nums whitespace-nowrap">{money(row.denomination * quantity)} đ</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                {editingDenominationTotal !== editingCashDeposit.transfer.amount && (
                  <p className="border-t border-rose-100 bg-rose-50 px-4 py-3 text-xs font-bold text-rose-700">
                    Tổng bảng kê phải bằng {money(editingCashDeposit.transfer.amount)} đ.
                  </p>
                )}
              </div>
            </div>

            {message && <p className="mx-5 mb-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-bold text-rose-700">{message}</p>}
            <div className="flex justify-end gap-2 border-t border-slate-200 bg-slate-50 p-4">
              <button type="button" onClick={() => setEditingCashDeposit(null)} className="secondary-button">Hủy</button>
              <button
                disabled={submitting || editingDenominationTotal !== editingCashDeposit.transfer.amount || !editingCashDeposit.fromMoneySourceCode || !editingCashDeposit.toMoneySourceCode}
                className="primary-button disabled:opacity-50"
              >
                {submitting ? "Đang lưu..." : "Lưu thay đổi"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
