"use client";

import DepartmentSelect from "@/components/DepartmentSelect";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatPeriodCount } from "@/lib/period-count";
import { ADVANCE_SETTLEMENT_DEBT_TYPE, isAdvanceSettlementDebt } from "@/lib/employee-advance";
import { PROFIT_DISTRIBUTION_DEBT_TYPE, isProfitDistributionDebt } from "@/lib/profit-distribution";
import ExportExcelButton from "@/components/ExportExcelButton";
import { ImportLauncher } from "@/components/ImportLauncher";
import { useRouter } from "next/navigation";
import { BranchScopeSelect, resolveInitialBranchScope } from "@/components/BranchScopeSelect";
import { DateInput, MonthInput } from "@/components/DateInput";
import { ConfirmDeleteDialog, RowActions } from "@/components/RowActions";
import { appMenuItems, canAccessMenu, canPerformAction, canPerformMenuAction, type DemoSession, SESSION_KEY } from "@/lib/auth-demo";
import CopyableText from "@/components/CopyableText";
import StickyFilterBar from "@/components/StickyFilterBar";
import { PartnerPicker } from "@/components/PartnerPicker";
import { SearchableSelect } from "@/components/SearchableSelect";
import { MoneyInput } from "@/components/MoneyInput";
import { visibleStoreOptions } from "@/lib/branch-labels";
import { money as formatVndMoney } from "@/lib/format-number";
import { DocLink } from "@/components/DocLink";
import { focusRowClass, readDocFocus, scrollToDoc } from "@/lib/doc-focus";
import { FilterApplyButton } from "@/components/FilterApplyButton";
import { useAppliedFilters } from "@/lib/use-applied-filters";
import { resolveDebtLineTax } from "@/lib/debt-vat";
import { VAT_RATE_CODES, vatRateLabel } from "@/lib/inventory-vat";

/** Nguồn sổ chi tiết mà mã là chứng từ ở màn khác — bấm sang đúng phiếu. */
const linkedLedgerSources = new Set(["VOUCHER", "DEPOSIT", "BANK_STATEMENT", "PURCHASE_ORDER"]);

type DebtRow = {
  partnerCode: string;
  partnerName: string;
  openingAmount: number;
  depositHolding: number;
  bankMatched: number;
  voucherNet: number;
  purchasePayable: number;
  debtReceivable: number;
  debtPayable: number;
  partnerGroup: string;
  skipDebtTracking?: boolean;
  nearestDueDate: string | null;
  overdueAmount: number;
  dueSoonAmount: number;
  openDebtCount: number;
  debtStatus: string;
  balance: number;
};

/** Một dòng phát sinh trong sổ chi tiết công nợ của đối tác. */
type LedgerRow = {
  /** Chỉ dòng đến từ khoản công nợ (RECEIVABLE/PAYABLE) mới có id để sửa/xoá. */
  id?: string;
  /** Mã phiếu cha khi khoản này là một dòng của phiếu công nợ nhiều hạng mục P&L. */
  groupCode?: string | null;
  date: string;
  dueDate?: string | null;
  source: string;
  code: string;
  description: string;
  amount: number;
  status?: string;
  agingBucket?: string;
  /** Số dư sau khi cộng dòng này (cộng dồn từ Đầu kỳ theo ngày tăng dần). */
  runningBalance?: number;
  /** Hạng mục P&L của khoản phải trả; phải thu dùng `pnlGroupCode`. */
  pnlItemCode?: string | null;
  departmentCode?: string | null;
  pnlGroupCode?: string | null;
  /** Khoản phải trả khai tay có phân bổ theo kỳ (lịch PB-<mã>). */
  allocationMonths?: number | null;
  allocationStartPeriod?: string | null;
  sourceType?: string | null;
  /** Tách thuế GTGT của khoản khai tay (lib/debt-vat); null = khai thẳng số sau thuế. */
  amountBeforeTax?: number | null;
  vatRate?: number | null;
  vatAmount?: number | null;
};

type LedgerDetail = {
  partnerCode: string;
  partnerName: string;
  /** CUSTOMER / SUPPLIER / BOTH... — quyết định tiêu đề Phải thu / Phải trả của file đối chiếu. */
  partnerType?: string | null;
  partnerTaxCode?: string | null;
  partnerAddress?: string | null;
  balance: number;
  /** Số dư dồn của mọi phát sinh trước ngày bắt đầu khoảng chọn (0 khi không chọn). */
  openingBalance: number;
  movementTotal: number;
  fromDate: string;
  toDate: string;
  rows: LedgerRow[];
};

/** Bỏ dấu tiếng Việt để gõ "tot lanh" vẫn ra "Tốt Lành". */
const normalizeSearch = (value: string) => value.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D").toLowerCase();

const dayLabel = (value: string) => (value ? new Date(`${value}T00:00:00`).toLocaleDateString("vi-VN") : "");

/** Nguồn phát sinh không thuộc màn hình Công nợ thì phải sửa ở màn hình gốc. */
const externalSourceLabels: Record<string, string> = {
  OPENING_BALANCE: "Phát sinh từ số dư đầu kỳ, hãy chỉnh tại màn hình Số dư đầu kỳ",
  DEPOSIT: "Phát sinh từ phiếu cọc, hãy chỉnh tại màn hình Tiền cọc",
  BANK_STATEMENT: "Phát sinh từ sao kê ngân hàng, hãy chỉnh tại màn hình Đối chiếu",
  VOUCHER: "Phát sinh từ phiếu thu/chi, hãy chỉnh tại màn hình Chứng từ",
  PURCHASE_ORDER: "Phát sinh từ phiếu nhập kho nhận theo PO — huỷ lần nhận ở phiếu nhập NM bên Kho",
};

/** Tên nguồn phát sinh trên sổ chi tiết và file đối chiếu gửi đối tác. */
const ledgerSourceLabels: Record<string, string> = {
  OPENING_BALANCE: "Số dư đầu kỳ",
  DEPOSIT: "Tiền cọc",
  BANK_STATEMENT: "Sao kê ngân hàng",
  VOUCHER: "Phiếu thu/chi",
  PURCHASE_ORDER: "Nhập hàng (PO)",
  RECEIVABLE: "Công nợ phải thu",
  PAYABLE: "Công nợ phải trả",
};
const ledgerSourceLabel = (source: string, sourceType?: string | null) =>
  isAdvanceSettlementDebt(sourceType) ? "Hoàn ứng" : isProfitDistributionDebt(sourceType) ? "Chia lợi nhuận" : ledgerSourceLabels[source] || source;

const emptyDebtForm = {
  documentDate: new Date().toISOString().slice(0, 10),
  dueDate: "",
  description: "",
  originalAmount: "",
  /** Tách thuế như popup Thêm công nợ: trước thuế trống = sửa thẳng số sau thuế. */
  amountBeforeTax: "",
  vatRate: "KKKNT",
  vatAmount: "",
  /** Giữ riêng hai tầng như popup Thêm công nợ: phải trả sửa hạng mục, phải thu sửa nhóm hạng mục. */
  pnlItemCode: "",
  departmentCode: "",
  pnlGroupCode: "",
  /** Rỗng = ghi chi phí ngay; từ 2 trở lên = chia đều theo lịch phân bổ. */
  allocationMonths: "",
  allocationStartPeriod: "",
};

/**
 * Khối "Phân bổ theo kỳ" dùng chung cho popup Thêm và Sửa công nợ phải trả. Bật lên thì khoản
 * nợ không vào chi phí một lần ở ngày chứng từ mà chia đều theo lịch PB-<mã công nợ> ở tab
 * Trích trước & Phân bổ — cùng cơ chế với phiếu chi trả trước.
 */
function AllocationFields({ months, startPeriod, amount, defaultPeriod, onChange }: {
  months: string;
  startPeriod: string;
  amount: number;
  defaultPeriod: string;
  onChange: (patch: { allocationMonths: string; allocationStartPeriod: string }) => void;
}) {
  const enabled = months !== "";
  const periods = Number(months);
  return (
    <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-3">
      <label className="flex items-center gap-2 text-xs font-bold text-slate-700">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => onChange(event.target.checked
            ? { allocationMonths: "12", allocationStartPeriod: startPeriod || defaultPeriod }
            : { allocationMonths: "", allocationStartPeriod: "" })}
          className="h-4 w-4 rounded border-slate-300"
        />
        Phân bổ chi phí theo kỳ
        <span className="font-normal text-slate-400">(thuê mặt bằng, bảo trì, phí dịch vụ trả cho nhiều tháng...)</span>
      </label>
      {enabled && (
        <div className="mt-3 grid grid-cols-2 gap-3">
          <label className="text-xs font-bold text-slate-600 block">
            Số kỳ phân bổ *
            <input
              type="number"
              min={1.01}
              max={120}
              step={0.01}
              value={months}
              onChange={(event) => onChange({ allocationMonths: event.target.value, allocationStartPeriod: startPeriod })}
              placeholder="VD: 12"
              className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-blue-500"
              required
            />
          </label>
          <div className="text-xs font-bold text-slate-600 block">
            Từ kỳ kế toán *
            <MonthInput
              className="mt-1"
              value={startPeriod}
              onChange={(allocationStartPeriod) => onChange({ allocationMonths: months, allocationStartPeriod })}
              ariaLabel="Kỳ bắt đầu phân bổ"
            />
          </div>
          <span className="col-span-2 text-[11px] font-medium text-slate-500">
            {periods > 1 && amount > 0
              ? <>Mỗi kỳ <span className="font-bold text-slate-700">{formatVndMoney(Math.round(amount / periods))} đ</span> × {periods} kỳ, bắt đầu từ {startPeriod || "kỳ chưa chọn"}. </>
              : null}
            Khoản nợ treo chi phí trả trước (242), không vào P&amp;L ngay; lịch <span className="font-bold">PB-&lt;mã công nợ&gt;</span> tự hiện ở tab Trích trước &amp; Phân bổ — ghi nhận từng kỳ ở đó.
          </span>
        </div>
      )}
    </div>
  );
}

/** Một dòng hạng mục trong popup Thêm công nợ; `key` chỉ để React theo dõi khi thêm/xoá dòng.
 * Phải trả khai tới hạng mục chi phí (`pnlItemCode`); phải thu chỉ khai tới nhóm hạng mục
 * (`pnlGroupCode`) — hai tầng dùng hai ô khác nhau nên giữ riêng hai trường. */
/**
 * Dòng phiếu công nợ. Tách thuế GTGT (khách 13/11/2026): khai trước thuế + thuế suất thì tiền thuế
 * tự tính (`vatAmount` rỗng = tự tính, gõ = sửa tay theo hoá đơn) và số sau thuế khoá theo; không
 * khai trước thuế thì gõ thẳng số sau thuế vào `amount` như cũ.
 */
type CreateLine = { key: number; pnlItemCode: string; departmentCode: string; pnlGroupCode: string; amount: string; note: string; amountBeforeTax: string; vatRate: string; vatAmount: string };
const emptyCreateLine = (key: number): CreateLine => ({ key, pnlItemCode: "", departmentCode: "", pnlGroupCode: "", amount: "", note: "", amountBeforeTax: "", vatRate: "KKKNT", vatAmount: "" });
/** Số sau thuế / tiền thuế của dòng đang gõ — cùng công thức máy chủ dùng khi lưu (lib/debt-vat). */
const createLineTax = (line: CreateLine) => {
  const tax = resolveDebtLineTax({ amount: line.amount, amountBeforeTax: line.amountBeforeTax, vatRate: line.vatRate, vatAmount: line.vatAmount });
  return tax.ok ? tax : { ok: true as const, amount: Number(line.amount) || 0, amountBeforeTax: null, vatRate: null, vatAmount: null };
};

const isReceivableBalance = (balance: number) => balance < 0;
const isPayableBalance = (balance: number) => balance > 0;

/**
 * Chiều của sổ đối chiếu gửi đối tác (khách chốt 03/10/2026): khách hàng → CÔNG NỢ PHẢI THU,
 * nhà cung cấp → PHẢI TRẢ; đối tác vừa mua vừa bán (BOTH) ưu tiên PHẢI TRẢ. Loại khác (nhân viên,
 * đối tác khác) theo số dư: đang phải thu thì Phải thu, còn lại Phải trả.
 */
function statementSide(partnerType: string | null | undefined, balance: number): "RECEIVABLE" | "PAYABLE" {
  const type = (partnerType || "").toUpperCase();
  if (type === "CUSTOMER") return "RECEIVABLE";
  if (type === "SUPPLIER" || type === "BOTH") return "PAYABLE";
  return isReceivableBalance(balance) ? "RECEIVABLE" : "PAYABLE";
}

function debtBalanceLabel(balance: number) {
  if (isReceivableBalance(balance)) return "Phải thu";
  if (isPayableBalance(balance)) return "Phải trả";
  return "Đã cân";
}

export default function DebtsPage() {
  const router = useRouter();
  const [rows, setRows] = useState<DebtRow[]>([]);
  const [ledger, setLedger] = useState<LedgerDetail | null>(null);
  /** Tab "Chi tiết công nợ đối tác" tách khỏi bảng tổng hợp để xuất file đối chiếu từng đối tác. */
  const [view, setView] = useState<"summary" | "detail">("summary");
  const [branchInfo, setBranchInfo] = useState<Array<{ code: string; name: string; address?: string | null }>>([]);
  const [brandName, setBrandName] = useState("");
  const [user, setUser] = useState<DemoSession | null>(null);
  const [loading, setLoading] = useState(true);
  const [debtType, setDebtType] = useState<"ALL" | "RECEIVABLE" | "PAYABLE">("ALL");
  const [partnerGroup, setPartnerGroup] = useState<"ALL" | "EXTERNAL" | "INTERNAL">("ALL");
  const [agingFilter, setAgingFilter] = useState<"ALL" | "OVERDUE" | "DUE_7" | "OPEN">("ALL");
  /**
   * Tìm đối tác theo tên/mã (lọc tại chỗ), khoảng thời gian (server tính lại Đầu kỳ / phát sinh), cửa hàng
   * và đối tác đang mở sổ chi tiết (ledgerPartner — đổi khoảng ngày thì tải lại sổ mà không đóng).
   * Bộ lọc chỉ chạy khi bấm Lọc (khách 28/10/2026).
   */
  const filters = useAppliedFilters({ branchScope: "ALL", partnerQuery: "", fromDate: "", toDate: "", ledgerPartner: "" });
  const { applyNow: applyFiltersNow } = filters;
  const { branchScope, partnerQuery, ledgerPartner } = filters.applied;
  const dateRange = { fromDate: filters.applied.fromDate, toDate: filters.applied.toDate };
  /** Khoản được trỏ tới từ link chứng từ (?partner=&code=): mở sổ chi tiết đối tác, tô sáng dòng. */
  const [focusCode, setFocusCode] = useState("");
  const focusHandledRef = useRef(false);
  const [message, setMessage] = useState("");
  /** Khoản công nợ đang sửa trong hộp thoại; null nghĩa là hộp thoại đang đóng. */
  const [editingDebt, setEditingDebt] = useState<LedgerRow | null>(null);
  const [debtForm, setDebtForm] = useState(emptyDebtForm);
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [deletingDebt, setDeletingDebt] = useState<LedgerRow | null>(null);
  /** Phiếu nhiều hạng mục đang chờ xoá cả cụm (mọi dòng `<mã phiếu>/n`). */
  const [deletingGroup, setDeletingGroup] = useState<{ groupCode: string; rows: LedgerRow[] } | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Tạo tay công nợ ngay trên màn này: khoản phải trả NCC đã phát sinh chi phí nhưng chưa
  // thanh toán, hoặc công nợ nội bộ giữa hai nhà hàng (khoản chi hộ).
  const [createOpen, setCreateOpen] = useState(false);
  const [createSaving, setCreateSaving] = useState(false);
  const [createError, setCreateError] = useState("");
  const [partners, setPartners] = useState<Array<{ id: string; code: string; name: string }>>([]);
  const [pnlItems, setPnlItems] = useState<Array<{ id: string; code: string; name: string; group: string | null; status?: string }>>([]);
  /** Nhóm hạng mục P&L (tầng cha) — ô chọn của phiếu PHẢI THU. */
  const [pnlGroups, setPnlGroups] = useState<Array<{ id: string; code: string; name: string; group: string | null; status?: string }>>([]);
  const [createForm, setCreateForm] = useState({
    debtType: "PAYABLE",
    partnerGroup: "EXTERNAL",
    partnerCode: "",
    branchCode: "",
    documentDate: new Date().toISOString().slice(0, 10),
    dueDate: "",
    description: "",
    allocationMonths: "",
    allocationStartPeriod: "",
  });
  // Chuyển công nợ phải trả A → B, không qua thu chi (khách 23/10/2026, lib/debt-transfer.ts).
  const [transferOpen, setTransferOpen] = useState(false);
  const [transferSaving, setTransferSaving] = useState(false);
  const [transferError, setTransferError] = useState("");
  const [transferForm, setTransferForm] = useState({ branchCode: "", documentDate: new Date().toISOString().slice(0, 10), fromPartnerCode: "", toPartnerCode: "", amount: "", dueDate: "", description: "" });
  // Bảng chi tiết của phiếu: mỗi dòng một hạng mục P&L + số tiền riêng (trích trước cuối tháng
  // cùng NCC nhưng nhiều hạng mục). Một dòng thì tạo khoản đơn như trước.
  const [createLines, setCreateLines] = useState<CreateLine[]>([emptyCreateLine(1)]);
  const createTotal = createLines.reduce((sum, line) => sum + Math.max(0, createLineTax(line).amount), 0);
  const createTotalBeforeTax = createLines.reduce((sum, line) => sum + (createLineTax(line).amountBeforeTax ?? Math.max(0, createLineTax(line).amount)), 0);
  const createTotalVat = createLines.reduce((sum, line) => sum + (createLineTax(line).vatAmount ?? 0), 0);
  /** Phải thu phân loại theo NHÓM hạng mục P&L; phải trả theo từng hạng mục chi phí. */
  const createIsReceivable = createForm.debtType === "RECEIVABLE";
  /** Hoàn ứng nhân viên: phải trả cấn thẳng vào tạm ứng — không hạn trả, không phân bổ, không qua quỹ. */
  const createIsAdvance = createForm.debtType === ADVANCE_SETTLEMENT_DEBT_TYPE;
  /** Chia lợi nhuận cho BOD: Nợ 421 / Có 331 — không hạng mục P&L, không phân bổ, không chi phí. */
  const createIsDistribution = createForm.debtType === PROFIT_DISTRIBUTION_DEBT_TYPE;
  /** Số nhân viên đang giữ tạm ứng (số dư phải thu trên bảng tổng hợp) — để đối chiếu trước khi lập. */
  const createAdvanceBalance = createIsAdvance && createForm.partnerCode
    ? -(rows.find((row) => row.partnerCode === createForm.partnerCode)?.balance || 0)
    : null;
  const createPnlLabel = createIsDistribution ? "Tài khoản đối ứng" : createIsReceivable ? "Nhóm hạng mục P&L" : "Hạng mục P&L";
  /** Popup Sửa công nợ: cùng luật hai tầng như popup Thêm, nhưng loại lấy từ chính khoản đang sửa. */
  const editIsReceivable = editingDebt?.source === "RECEIVABLE";
  const editPnlCode = editIsReceivable ? debtForm.pnlGroupCode : debtForm.pnlItemCode;
  const editCanAllocate = editingDebt?.source === "PAYABLE" && editingDebt?.sourceType === "MANUAL";
  const editPnlSource = editIsReceivable ? pnlGroups : pnlItems.filter((item) => ["OPEX", "COGS"].includes((item.group || "").toUpperCase()));
  const editPnlOptions = [
    { value: "", label: "-- Chưa phân loại P&L --" },
    ...editPnlSource.map((item) => ({ value: item.code, label: `${item.code} - ${item.name}` })),
    // Hạng mục đã chuyển sang Ngừng không còn trong danh sách ACTIVE. Vẫn phải hiện ra, nếu
    // không thì ô trông như chưa phân loại và người sửa vô tình xoá mất phân loại cũ.
    ...(editPnlCode && !editPnlSource.some((item) => item.code.toUpperCase() === editPnlCode.toUpperCase())
      ? [{ value: editPnlCode, label: `${editPnlCode} - (đã ngừng hoạt động)` }]
      : []),
  ];
  const updateCreateLine = (key: number, patch: Partial<CreateLine>) =>
    setCreateLines((current) => current.map((line) => (line.key === key ? { ...line, ...patch } : line)));
  const addCreateLine = () => setCreateLines((current) => [...current, emptyCreateLine(Math.max(...current.map((line) => line.key)) + 1)]);
  const removeCreateLine = (key: number) => setCreateLines((current) => (current.length > 1 ? current.filter((line) => line.key !== key) : current));
  const canCreateDebts = user ? canPerformAction(user, "create") : false;
  const canDeleteDebts = user ? canPerformAction(user, "delete") : false;
  const canCreatePartner = user ? canPerformMenuAction(user, "/settings", "config") : false;

  /** Danh mục P&L cho ô chọn hạng mục — dùng chung cho popup Thêm và popup Sửa công nợ. */
  const loadPnlOptions = () => {
    if (pnlItems.length === 0) {
      void fetch("/api/master-data?type=PNL_ITEM&status=ACTIVE")
        .then((response) => response.ok ? response.json() : [])
        .then((data) => setPnlItems(data));
    }
    if (pnlGroups.length === 0) {
      void fetch("/api/master-data?type=PNL_GROUP&status=ACTIVE")
        .then((response) => response.ok ? response.json() : [])
        .then((data) => setPnlGroups(data));
    }
  };

  const openCreateDialog = () => {
    setCreateError("");
    setCreateForm((current) => ({
      ...current,
      branchCode: current.branchCode || (branchScope !== "ALL" ? branchScope : visibleStoreOptions(user)[0]?.code || ""),
    }));
    setCreateOpen(true);
    if (partners.length === 0) {
      void fetch("/api/master-data?type=PARTNER&status=ACTIVE")
        .then((response) => response.ok ? response.json() : [])
        .then((data) => setPartners(data));
    }
    loadPnlOptions();
  };

  const openTransferDialog = () => {
    setTransferError("");
    setTransferForm((current) => ({
      ...current,
      branchCode: current.branchCode || (branchScope !== "ALL" ? branchScope : visibleStoreOptions(user)[0]?.code || ""),
    }));
    setTransferOpen(true);
    if (partners.length === 0) {
      void fetch("/api/master-data?type=PARTNER&status=ACTIVE")
        .then((response) => response.ok ? response.json() : [])
        .then((data) => setPartners(data));
    }
  };

  const submitTransfer = async (event: React.FormEvent) => {
    event.preventDefault();
    if (transferSaving) return;
    setTransferError("");
    if (!transferForm.branchCode || !transferForm.fromPartnerCode || !transferForm.toPartnerCode || !(Number(transferForm.amount) > 0)) {
      setTransferError("Cần chọn cửa hàng, đối tác chuyển đi, đối tác nhận và số tiền lớn hơn 0.");
      return;
    }
    if (transferForm.fromPartnerCode === transferForm.toPartnerCode) {
      setTransferError("Đối tác nhận phải khác đối tác chuyển đi.");
      return;
    }
    setTransferSaving(true);
    try {
      const response = await fetch("/api/debts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "TRANSFER_PAYABLE", ...transferForm, amount: Number(transferForm.amount) }),
      });
      const payload = await response.json().catch(() => ({})) as { code?: string; settled?: string[]; error?: string };
      if (!response.ok) {
        setTransferError(payload.error || "Không lập được phiếu chuyển công nợ.");
        return;
      }
      setTransferOpen(false);
      setTransferForm((current) => ({ ...current, fromPartnerCode: "", toPartnerCode: "", amount: "", dueDate: "", description: "" }));
      setMessage(`Đã lập phiếu chuyển công nợ ${payload.code}${payload.settled?.length ? ` · gạch ${payload.settled.join(", ")}` : ""}. Bút toán Nợ 331 / Có 331, không qua quỹ, không vào P&L.`);
      await reloadRowsAndLedger();
    } finally {
      setTransferSaving(false);
    }
  };

  const submitCreateDebt = async (event: React.FormEvent) => {
    event.preventDefault();
    if (createSaving) return;
    // Nút "Tạo & in" (khách 13/11/2026): mở tab in ngay trong cú bấm, kẻo trình duyệt chặn popup.
    const submitter = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    const wantsPrint = submitter?.value === "print";
    setCreateError("");
    if (!createForm.partnerCode || !createForm.branchCode || !createForm.description.trim()) {
      setCreateError("Cần chọn đối tác, cửa hàng và diễn giải.");
      return;
    }
    const badLine = createLines.findIndex((line) => !(createLineTax(line).amount > 0));
    if (badLine >= 0) {
      setCreateError(createLines.length === 1 ? "Số tiền phải lớn hơn 0." : `Dòng ${badLine + 1}: số tiền phải lớn hơn 0.`);
      return;
    }
    if (!createIsReceivable && !createIsAdvance && !createIsDistribution && createForm.allocationMonths !== "") {
      if (!(Number(createForm.allocationMonths) > 1)) {
        setCreateError("Số kỳ phân bổ phải lớn hơn 1, được ghi số lẻ 2 chữ số (vd 10,37) — bỏ tick nếu ghi chi phí một lần.");
        return;
      }
      if (!createForm.allocationStartPeriod) {
        setCreateError("Chọn kỳ bắt đầu phân bổ.");
        return;
      }
    }
    // Còn đồng bộ với cú bấm (chưa có await nào) nên trình duyệt không chặn tab mới.
    const printWindow = wantsPrint ? window.open("about:blank", "_blank") : null;
    setCreateSaving(true);
    try {
      const response = await fetch("/api/debts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...createForm,
          allocationMonths: createIsReceivable || createIsAdvance || createIsDistribution ? "" : createForm.allocationMonths,
          dueDate: createIsAdvance ? "" : createForm.dueDate,
          lines: createLines.map((line) => ({
            pnlItemCode: line.pnlItemCode, departmentCode: line.departmentCode, pnlGroupCode: line.pnlGroupCode, note: line.note,
            amount: String(createLineTax(line).amount),
            amountBeforeTax: line.amountBeforeTax, vatRate: line.vatRate, vatAmount: line.vatAmount,
          })),
        }),
      });
      const payload = await response.json();
      if (!response.ok) {
        printWindow?.close();
        setCreateError(payload.error || "Không tạo được công nợ.");
        return;
      }
      if (printWindow) printWindow.location.href = `/debts/print?code=${encodeURIComponent(payload.code)}`;
      setCreateOpen(false);
      setCreateForm((current) => ({ ...current, partnerCode: "", description: "", dueDate: "", allocationMonths: "", allocationStartPeriod: "" }));
      setCreateLines([emptyCreateLine(1)]);
      const allocationNote = Number(payload.allocationMonths) > 1 ? ` Chi phí phân bổ ${formatPeriodCount(Number(payload.allocationMonths))} kỳ từ ${payload.allocationStartPeriod} (lịch PB-${payload.lineCount > 1 ? `${payload.code}/n` : payload.code}).` : "";
      setMessage(createIsAdvance
        ? `Đã lập phiếu hoàn ứng ${payload.code} (${money(payload.totalAmount)} đ) — đã trừ vào tạm ứng của nhân viên; chi phí lên P&L sau khi Đồng bộ ghi sổ.`
        : createIsDistribution
          ? `Đã lập phiếu chia lợi nhuận ${payload.code} (${money(payload.totalAmount)} đ) — giảm lợi nhuận chưa phân phối 421, tăng phải trả đối tác sau khi Đồng bộ ghi sổ.`
          : (payload.lineCount > 1 ? `Đã tạo phiếu công nợ ${payload.code} gồm ${payload.lineCount} dòng hạng mục.` : `Đã tạo công nợ ${payload.code}.`) + allocationNote);
      await reloadRowsAndLedger();
    } catch {
      printWindow?.close();
      setCreateError("Không kết nối được máy chủ. Vui lòng thử lại.");
    } finally {
      setCreateSaving(false);
    }
  };

  useEffect(() => {
    const raw = localStorage.getItem(SESSION_KEY);
    const menu = appMenuItems.find((item) => item.href === "/debts");
    if (!raw) {
      router.push("/login?next=/debts");
      return;
    }
    const session = JSON.parse(raw) as DemoSession;
    if (!menu || !canAccessMenu(session.role, menu)) {
      router.push("/");
      return;
    }
    window.setTimeout(() => {
      setUser(session);
      applyFiltersNow({ branchScope: resolveInitialBranchScope(session) });
      setLoading(false);
    }, 0);
    // Tên + địa chỉ nhà hàng cho đầu file đối chiếu công nợ.
    void fetch("/api/master-data?type=BRANCH")
      .then((response) => (response.ok ? response.json() : []))
      .then((data) => setBranchInfo(Array.isArray(data) ? data : []));
    void fetch("/api/branding")
      .then((response) => (response.ok ? response.json() : {}))
      .then((data: { name?: string }) => setBrandName(data.name || ""));
  }, [router, applyFiltersNow]);

  const rangeQuery = `${dateRange.fromDate ? `&fromDate=${dateRange.fromDate}` : ""}${dateRange.toDate ? `&toDate=${dateRange.toDate}` : ""}`;

  const loadRows = useCallback(async () => {
    const response = await fetch(`/api/debts?branchCode=${encodeURIComponent(branchScope)}${rangeQuery}`);
    if (response.ok) setRows((await response.json()) as DebtRow[]);
  }, [branchScope, rangeQuery]);

  const loadLedger = useCallback(async (partnerCode: string) => {
    const response = await fetch(`/api/debts?partnerCode=${encodeURIComponent(partnerCode)}&branchCode=${encodeURIComponent(branchScope)}${rangeQuery}`);
    if (response.ok) setLedger((await response.json()) as LedgerDetail);
  }, [branchScope, rangeQuery]);

  /** Sau khi lưu: bảng tổng và sổ chi tiết đang mở tải SONG SONG (mỗi lượt dựng lại công nợ — trước đây chờ lần lượt). */
  const reloadRowsAndLedger = () => Promise.all([loadRows(), ledger ? loadLedger(ledger.partnerCode) : null]);

  const closeLedger = () => {
    applyFiltersNow({ ledgerPartner: "" });
  };

  useEffect(() => {
    if (!loading) window.setTimeout(() => void loadRows(), 0);
  }, [loading, loadRows]);

  useEffect(() => {
    if (loading) return;
    // Đổi cửa hàng / khoảng ngày: ledger đang mở tải lại theo bộ lọc mới thay vì bị đóng,
    // để người dùng đổi kỳ mà vẫn nhìn cùng một đối tác.
    window.setTimeout(() => {
      if (ledgerPartner) void loadLedger(ledgerPartner);
      else setLedger(null);
    }, 0);
  }, [loading, loadLedger, ledgerPartner]);

  useEffect(() => {
    if (loading || focusHandledRef.current) return;
    focusHandledRef.current = true;
    const focus = readDocFocus();
    const partner = new URLSearchParams(window.location.search).get("partner") || "";
    if (!focus || !partner) return;
    window.setTimeout(() => {
      setFocusCode(focus.code);
      setView("detail");
      applyFiltersNow({ ledgerPartner: partner });
      scrollToDoc(focus.code);
    }, 0);
  }, [loading, applyFiltersNow]);

  const money = (value: number) => formatVndMoney(value);

  /** Chỉ khoản công nợ còn nguyên gốc (OPEN) mới được sửa/xoá tại đây. */
  const debtLockReason = (row: LedgerRow) => {
    if (!row.id) return externalSourceLabels[row.source] || "Phát sinh này không sửa/xoá được tại màn hình Công nợ";
    if (row.status && row.status !== "OPEN") {
      return "Khoản công nợ đã có phát sinh thanh toán hoặc đã tất toán, không thể sửa/xoá. Hãy điều chỉnh bằng phiếu thu/chi.";
    }
    return null;
  };

  const editTax = (() => {
    const tax = resolveDebtLineTax({ amount: debtForm.originalAmount, amountBeforeTax: debtForm.amountBeforeTax, vatRate: debtForm.vatRate, vatAmount: debtForm.vatAmount });
    return tax.ok ? tax : { ok: true as const, amount: Number(debtForm.originalAmount) || 0, amountBeforeTax: null, vatRate: null, vatAmount: null };
  })();
  const startEditDebt = (row: LedgerRow) => {
    setMessage("");
    setEditError(null);
    setEditingDebt(row);
    setDebtForm({
      documentDate: row.date.slice(0, 10),
      dueDate: row.dueDate ? row.dueDate.slice(0, 10) : "",
      description: row.description,
      // Làm tròn về đồng: ô nhập tiền chỉ nhận chữ số (dấu chấm là phân cách hàng nghìn), số lẻ
      // thập phân lọt vào đây sẽ bị đọc thành hàng nghìn — "1234.56" thành 123.456.
      originalAmount: String(Math.round(Math.abs(row.amount))),
      amountBeforeTax: row.amountBeforeTax ? String(Math.round(row.amountBeforeTax)) : "",
      vatRate: row.amountBeforeTax ? vatRateLabel(row.vatRate) : "KKKNT",
      vatAmount: row.amountBeforeTax && row.vatAmount !== null && row.vatAmount !== undefined ? String(Math.round(row.vatAmount)) : "",
      pnlItemCode: row.pnlItemCode || "",
      departmentCode: row.departmentCode || "",
      pnlGroupCode: row.pnlGroupCode || "",
      allocationMonths: (row.allocationMonths || 0) > 1 ? String(row.allocationMonths) : "",
      allocationStartPeriod: (row.allocationMonths || 0) > 1 ? row.allocationStartPeriod || "" : "",
    });
    loadPnlOptions();
  };

  const submitDebtEdit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!editingDebt?.id) return;
    if (editCanAllocate && debtForm.allocationMonths !== "" && (!(Number(debtForm.allocationMonths) > 1) || !debtForm.allocationStartPeriod)) {
      setEditError("Phân bổ theo kỳ cần số kỳ lớn hơn 1 (được ghi số lẻ 2 chữ số) và kỳ bắt đầu (bỏ tick nếu ghi chi phí một lần).");
      return;
    }
    setSaving(true);
    setEditError(null);
    try {
      const response = await fetch("/api/debts", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "UPDATE",
          id: editingDebt.id,
          documentDate: debtForm.documentDate,
          dueDate: debtForm.dueDate,
          description: debtForm.description,
          originalAmount: debtForm.originalAmount,
          amountBeforeTax: debtForm.amountBeforeTax,
          vatRate: debtForm.vatRate,
          vatAmount: debtForm.vatAmount,
          pnlItemCode: debtForm.pnlItemCode,
          departmentCode: debtForm.departmentCode,
          pnlGroupCode: debtForm.pnlGroupCode,
          // Chỉ khoản khai tay mới sửa phân bổ ở đây; khoản import giữ lịch sinh lúc nhập file.
          ...(editCanAllocate ? { allocationMonths: debtForm.allocationMonths, allocationStartPeriod: debtForm.allocationStartPeriod } : {}),
        }),
      });
      const payload = await response.json();
      if (!response.ok) {
        setEditError(payload.error || "Không lưu được thay đổi công nợ");
        return;
      }
      const savedCode = editingDebt.code;
      setEditingDebt(null);
      await reloadRowsAndLedger();
      setMessage(`Đã lưu thay đổi khoản công nợ ${savedCode}.`);
    } finally {
      setSaving(false);
    }
  };

  const confirmDeleteDebt = async (reason: string) => {
    if (!deletingDebt?.id) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const query = new URLSearchParams({ id: deletingDebt.id });
      if (reason) query.set("reason", reason);
      const response = await fetch(`/api/debts?${query.toString()}`, { method: "DELETE" });
      const payload = await response.json();
      if (!response.ok) {
        setDeleteError(payload.error || "Không xoá được khoản công nợ");
        return;
      }
      const deletedCode = deletingDebt.code;
      if (editingDebt?.id === deletingDebt.id) setEditingDebt(null);
      setDeletingDebt(null);
      await reloadRowsAndLedger();
      setMessage(`Đã chuyển khoản công nợ ${deletedCode} vào Thùng rác.`);
    } finally {
      setDeleting(false);
    }
  };

  /** Xoá cả phiếu nhiều hạng mục: API kiểm tra từng dòng, một dòng vướng thì không xoá dòng nào. */
  const confirmDeleteGroup = async (reason: string) => {
    if (!deletingGroup) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const query = new URLSearchParams({ groupCode: deletingGroup.groupCode });
      if (reason) query.set("reason", reason);
      const response = await fetch(`/api/debts?${query.toString()}`, { method: "DELETE" });
      const payload = await response.json();
      if (!response.ok) {
        setDeleteError(payload.error || "Không xoá được phiếu công nợ");
        return;
      }
      const deletedGroup = deletingGroup.groupCode;
      if (editingDebt?.groupCode === deletedGroup) setEditingDebt(null);
      setDeletingGroup(null);
      await reloadRowsAndLedger();
      setMessage(`Đã chuyển cả phiếu công nợ ${deletedGroup} (${payload.deleted?.length || 0} dòng) vào Thùng rác.`);
    } finally {
      setDeleting(false);
    }
  };

  /**
   * Dòng công nợ đầu tiên của mỗi phiếu nhiều hạng mục trong sổ, kèm các dòng còn lại — để chèn
   * một dải tiêu đề phiếu ngay phía trên dòng đầu (sổ đã xếp các dòng cùng phiếu liền nhau).
   */
  /** Sổ chi tiết đọc theo ngày TĂNG dần như bảng đối chiếu (API trả mới nhất trước). */
  const ledgerRowsAsc = ledger ? [...ledger.rows].reverse() : [];
  const ledgerGroupStarts = (() => {
    const starts = new Map<number, LedgerRow[]>();
    ledgerRowsAsc.forEach((row, index) => {
      if (!row.groupCode || ledgerRowsAsc[index - 1]?.groupCode === row.groupCode) return;
      starts.set(index, ledgerRowsAsc.filter((item) => item.groupCode === row.groupCode));
    });
    return starts;
  })();

  /**
   * Tách phát sinh thành tăng / giảm theo chiều của sổ đối chiếu (statementSide): sổ phải trả thì
   * dòng dương (ghi thêm phải trả) là tăng; sổ phải thu thì dòng âm (ghi thêm phải thu) là tăng.
   * Số dư hiện theo đúng chiều đó (âm = đang nghiêng về bên kia). Đầu kỳ + tăng − giảm = cuối kỳ.
   */
  const ledgerMovement = (() => {
    const rowsInLedger = ledger?.rows || [];
    const positive = rowsInLedger.reduce((sum, row) => sum + Math.max(0, row.amount), 0);
    const negative = rowsInLedger.reduce((sum, row) => sum + Math.max(0, -row.amount), 0);
    // Theo chiều của sổ đối chiếu (loại đối tác), để màn hình và file gửi đối tác cùng một chiều.
    const side = statementSide(ledger?.partnerType, ledger?.balance || 0);
    const direction = side === "PAYABLE" ? 1 : -1;
    return {
      side,
      direction,
      sideLabel: direction > 0 ? "phải trả" : "phải thu",
      increase: direction > 0 ? positive : negative,
      decrease: direction > 0 ? negative : positive,
    };
  })();

  /**
   * File đối chiếu công nợ gửi từng đối tác (khách yêu cầu 03/10/2026), đúng mẫu: tên + địa chỉ
   * nhà hàng, tiêu đề CÔNG NỢ PHẢI THU / PHẢI TRẢ, kỳ, bảng STT · Ngày · Nguồn · Mã · Diễn giải ·
   * Phát sinh tăng · Phát sinh giảm · Số dư sau; thêm dòng đầu kỳ / cộng / cuối kỳ và ô ký xác nhận.
   */
  /**
   * Nội dung đối chiếu dùng chung cho file Excel và bản in / PDF (khách 13/11/2026) — hai bản gửi
   * đối tác phải ra cùng một con số.
   */
  const statementData = (() => {
    if (!ledger) return null;
    const branch = branchScope !== "ALL" ? branchInfo.find((item) => item.code === branchScope) : null;
    const sideAmount = (value: number) => Math.round(value * ledgerMovement.direction) || 0;
    const firstDate = ledgerRowsAsc[0]?.date ? new Date(ledgerRowsAsc[0].date).toLocaleDateString("vi-VN") : "";
    return {
      restaurantName: branch?.name || brandName || "",
      address: branch?.address || "",
      title: ledgerMovement.side === "PAYABLE" ? "CÔNG NỢ PHẢI TRẢ" : "CÔNG NỢ PHẢI THU",
      partnerLine: `${ledger.partnerName} (${ledger.partnerCode})${ledger.partnerTaxCode ? ` · MST: ${ledger.partnerTaxCode}` : ""}${ledger.partnerAddress ? ` · ${ledger.partnerAddress}` : ""}`,
      fromLabel: ledger.fromDate ? dayLabel(ledger.fromDate) : firstDate,
      toLabel: ledger.toDate ? dayLabel(ledger.toDate) : new Date().toLocaleDateString("vi-VN"),
      opening: sideAmount(ledger.openingBalance),
      rows: ledgerRowsAsc.map((row, index) => {
        const signed = row.amount * ledgerMovement.direction;
        return {
          key: `${row.code}-${index}`,
          index: index + 1,
          date: new Date(row.date).toLocaleDateString("vi-VN"),
          source: ledgerSourceLabel(row.source, row.sourceType),
          code: row.code,
          description: row.description,
          increase: signed > 0 ? Math.round(Math.abs(row.amount)) : null,
          decrease: signed < 0 ? Math.round(Math.abs(row.amount)) : null,
          balance: sideAmount(row.runningBalance || 0),
        };
      }),
      increase: Math.round(ledgerMovement.increase),
      decrease: Math.round(ledgerMovement.decrease),
      closing: sideAmount(ledger.balance),
    };
  })();

  /**
   * In / lưu PDF đối chiếu công nợ gửi đối tác (khách 13/11/2026): chỉ in khối #debt-statement-print,
   * khổ A4 dọc. CSS in gắn lúc bấm và gỡ sau khi in để các trang khác không bị ảnh hưởng.
   */
  const printStatement = () => {
    if (!statementData) return;
    const style = document.createElement("style");
    style.textContent = `@media print {
      @page { size: A4 portrait; margin: 10mm; }
      body > *:not(#debt-statement-print) { display: none !important; }
      #debt-statement-print { display: block !important; }
    }`;
    document.head.appendChild(style);
    // Ẩn chữ "FIN ERP" ở lề trên trang in (Chrome in tiêu đề tab vào đó) — khách 14/11.
    const previousTitle = document.title;
    document.title = "\u00a0";
    window.addEventListener("afterprint", () => { style.remove(); document.title = previousTitle; }, { once: true });
    window.print();
  };

  const exportStatement = async () => {
    if (!ledger || !statementData) return;
    const XLSX = await import("xlsx");
    const { restaurantName, fromLabel, toLabel } = statementData;
    const width = 8;
    const aoa: Array<Array<string | number>> = [
      [restaurantName.toUpperCase()],
      [`Địa chỉ: ${statementData.address}`],
      [statementData.title],
      [`Đối tác: ${statementData.partnerLine}`],
      [`Từ ngày ${fromLabel || "......."} đến ngày ${toLabel}`],
      ["STT", "Ngày", "Nguồn", "Mã", "Diễn giải", "Phát sinh tăng", "Phát sinh giảm", "Số dư sau"],
      ["", fromLabel, "", "", "Số dư đầu kỳ", "", "", statementData.opening],
      ...statementData.rows.map((row) => [row.index, row.date, row.source, row.code, row.description, row.increase ?? "", row.decrease ?? "", row.balance]),
      ["", "", "", "", "Cộng phát sinh", statementData.increase, statementData.decrease, ""],
      ["", toLabel, "", "", "Số dư cuối kỳ", "", "", statementData.closing],
      [],
      ["", "Xác nhận của đối tác", "", "", "", "Người lập", "", "Kế toán"],
    ];
    const sheet = XLSX.utils.aoa_to_sheet(aoa);
    sheet["!merges"] = [0, 1, 2, 3, 4].map((row) => ({ s: { r: row, c: 0 }, e: { r: row, c: width - 1 } }));
    sheet["!cols"] = [{ wch: 6 }, { wch: 12 }, { wch: 18 }, { wch: 20 }, { wch: 60 }, { wch: 16 }, { wch: 16 }, { wch: 18 }];
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, sheet, "Doi chieu cong no");
    const slug = (ledger.partnerCode || ledger.partnerName).replace(/[^\w-]+/g, "_");
    XLSX.writeFile(workbook, `doi_chieu_cong_no_${slug}_${new Date().toISOString().slice(0, 10)}.xlsx`);
  };

  const openPartnerDetail = (partnerCode: string) => {
    setView("detail");
    applyFiltersNow({ ledgerPartner: partnerCode });
  };

  const searchTerm = normalizeSearch(partnerQuery.trim());
  const rangeActive = Boolean(dateRange.fromDate || dateRange.toDate);
  const filteredRows = rows.filter((row) => {
    if (searchTerm && !normalizeSearch(`${row.partnerName} ${row.partnerCode}`).includes(searchTerm)) return false;
    if (partnerGroup !== "ALL" && row.partnerGroup !== partnerGroup) return false;
    if (agingFilter !== "ALL" && row.debtStatus !== agingFilter) return false;
    if (debtType === "RECEIVABLE" && !isReceivableBalance(row.balance)) return false;
    if (debtType === "PAYABLE" && !isPayableBalance(row.balance)) return false;
    return true;
  });
  const receivableTotal = rows
    .filter((row) => isReceivableBalance(row.balance))
    .reduce((sum, row) => sum + Math.abs(row.balance), 0);
  const payableTotal = rows
    .filter((row) => isPayableBalance(row.balance))
    .reduce((sum, row) => sum + row.balance, 0);
  const overdueTotal = rows.reduce((sum, row) => sum + row.overdueAmount, 0);
  const dueSoonTotal = rows.reduce((sum, row) => sum + row.dueSoonAmount, 0);

  if (loading) return <div className="h-screen grid place-items-center bg-slate-100">Đang tải...</div>;

  return (
    <div className="min-h-screen bg-slate-100 text-slate-800">
      <header className="sticky top-0 z-20 bg-white border-b border-slate-200 px-6 py-4 flex items-center justify-between shadow-sm">
        <div className="flex items-center gap-3">
          <div>
            <h1 className="text-xl font-bold">Quản lý Công nợ</h1>
            <p className="text-xs text-slate-500">GĐ2 - 6.4: tổng hợp từ số dư đầu kỳ, tiền cọc, sao kê và phiếu thu/chi.</p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          {canCreateDebts && (
            <button
              type="button"
              onClick={openCreateDialog}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-bold text-white hover:bg-blue-700"
            >
              + Thêm công nợ
            </button>
          )}
          {canCreateDebts && (
            <button
              type="button"
              onClick={openTransferDialog}
              className="rounded-lg border border-blue-300 bg-white px-4 py-2 text-sm font-bold text-blue-700 hover:bg-blue-50"
              title="Giảm phải trả đối tác A, tăng phải trả đối tác B — không qua thu chi"
            >
              Chuyển công nợ
            </button>
          )}
          <ImportLauncher tabIds={["debt-receivable", "debt-payable", "debt-internal"]} onClosed={() => void loadRows()} />
          <BranchScopeSelect session={user} value={filters.draft.branchScope} onChange={(value) => filters.update({ branchScope: value })} />
          <p className="hidden text-xs font-bold text-slate-500 sm:block">{user?.role}</p>
        </div>
      </header>

      <main className="max-w-7xl mx-auto p-6 space-y-6">
        <StickyFilterBar className="!-mx-6 !px-6 !mb-0">
          <div className="grid md:grid-cols-5 gap-4">
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <p className="text-xs text-slate-500">Đối tác</p>
              <p className="text-2xl font-bold">{rows.length}</p>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <p className="text-xs text-slate-500">Phải thu</p>
              <p className="text-2xl font-bold text-blue-700">{money(receivableTotal)} đ</p>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <p className="text-xs text-slate-500">Phải trả</p>
              <p className="text-2xl font-bold text-rose-700">{money(payableTotal)} đ</p>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <p className="text-xs text-slate-500">Tiền cọc còn giữ</p>
              <p className="text-2xl font-bold text-emerald-700">{money(rows.reduce((s, r) => s + r.depositHolding, 0))} đ</p>
            </div>
            <div className="bg-white border border-slate-200 rounded-xl p-4">
              <p className="text-xs text-slate-500">Quá hạn / sắp hạn</p>
              <p className="text-lg font-bold text-rose-700">{money(overdueTotal)} đ</p>
              <p className="text-xs font-bold text-amber-600">{money(dueSoonTotal)} đ trong 7 ngày</p>
            </div>
          </div>
        </StickyFilterBar>

        {/* Chi tiết công nợ từng đối tác đứng ở tab riêng để xuất file đối chiếu gửi đối tác
            (khách yêu cầu 03/10/2026); bấm một đối tác ở bảng tổng hợp là sang tab này. */}
        <div className="flex gap-1 border-b border-slate-200" role="tablist" aria-label="Màn công nợ">
          {([["summary", "Tổng hợp công nợ", "table_view"], ["detail", "Chi tiết công nợ đối tác", "receipt_long"]] as const).map(([id, label, icon]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={view === id}
              onClick={() => setView(id)}
              className={`-mb-px inline-flex items-center gap-1.5 border-b-2 px-4 py-2.5 text-sm font-bold ${view === id ? "border-blue-600 text-blue-700" : "border-transparent text-slate-500 hover:text-slate-700"}`}
            >
              <span className="material-symbols-outlined text-[18px]">{icon}</span>
              {label}
              {id === "detail" && ledger && <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[11px] text-blue-700">{ledger.partnerName}</span>}
            </button>
          ))}
        </div>

        {view === "summary" && (
        <section className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
          <div className="p-5 border-b border-slate-200 flex items-center justify-between">
            <div>
              <h2 className="font-bold">Bảng công nợ đối tác</h2>
              <p className="text-xs text-slate-500 mt-1">
                Số dư âm được phân loại là Phải thu, số dư dương là Phải trả. Bấm đối tác để mở tab Chi tiết công nợ đối tác.
                Sổ ghi gộp: cột CN phải thu / phải trả là số <b>phát sinh</b> (kể cả phần đã gạch), phiếu gạch nợ và thu lại chi hộ đứng ở cột Phiếu thu/chi — chỉ cột Số dư mới là còn nợ.
              </p>
              {rangeActive && (
                <p className="mt-1 text-xs font-semibold text-indigo-700">
                  Đang xem {dateRange.fromDate ? `từ ${dayLabel(dateRange.fromDate)}` : "từ đầu"} {dateRange.toDate ? `đến ${dayLabel(dateRange.toDate)}` : "đến nay"}:
                  {" "}phát sinh trước ngày bắt đầu dồn vào cột Đầu kỳ, phát sinh sau ngày kết thúc không tính.
                  Số công nợ và tiền cọc lấy theo phần còn lại hiện tại.
                </p>
              )}
            </div>
            <button onClick={loadRows} className="rounded-lg border border-slate-200 px-3 py-2 text-sm font-bold hover:bg-slate-50">Tải lại</button>
          </div>
          {/* Thanh tìm đối tác + khoảng thời gian dùng chung cho cả ba tab Tất cả / Phải thu / Phải trả
              (yêu cầu 08/09/2026: 109 đối tác không tìm nổi, và cần đối chiếu số dư tại từng thời điểm). */}
          <div className="flex flex-wrap items-end gap-3 border-b border-slate-200 bg-white px-4 py-3">
            <label className="text-[11px] font-bold text-slate-600">
              Tìm đối tác
              <span className="mt-1 flex h-10 w-[300px] items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 focus-within:border-blue-400">
                <span className="material-symbols-outlined text-base text-slate-400">search</span>
                <input
                  type="text"
                  value={filters.draft.partnerQuery}
                  onChange={(event) => filters.update({ partnerQuery: event.target.value })}
                  onKeyDown={(event) => { if (event.key === "Enter") filters.apply(); }}
                  placeholder="Tên hoặc mã đối tác, gõ không dấu cũng được"
                  aria-label="Tìm đối tác"
                  className="w-full bg-transparent text-sm font-normal outline-none"
                />
                {filters.draft.partnerQuery && (
                  <button type="button" onClick={() => applyFiltersNow({ partnerQuery: "" })} aria-label="Xoá ô tìm" className="text-slate-400 hover:text-slate-700">
                    <span className="material-symbols-outlined text-base">close</span>
                  </button>
                )}
              </span>
            </label>
            <label className="text-[11px] font-bold text-slate-600">
              Từ ngày
              <div className="mt-1 w-[150px]">
                <DateInput value={filters.draft.fromDate} onChange={(value) => filters.update({ fromDate: value })} ariaLabel="Công nợ từ ngày" className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm font-normal" />
              </div>
            </label>
            <label className="text-[11px] font-bold text-slate-600">
              Đến ngày
              <div className="mt-1 w-[150px]">
                <DateInput value={filters.draft.toDate} onChange={(value) => filters.update({ toDate: value })} ariaLabel="Công nợ đến ngày" className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm font-normal" />
              </div>
            </label>
            <FilterApplyButton dirty={filters.dirty} onApply={filters.apply} />
            {(rangeActive || partnerQuery || filters.draft.partnerQuery || filters.draft.fromDate || filters.draft.toDate) && (
              <button
                type="button"
                onClick={() => applyFiltersNow({ partnerQuery: "", fromDate: "", toDate: "" })}
                className="h-10 rounded-lg border border-slate-300 bg-white px-3 text-xs font-bold text-slate-600 hover:bg-slate-50"
              >
                Bỏ lọc
              </button>
            )}
            <p className="ml-auto text-xs text-slate-500">
              {filteredRows.length}/{rows.length} đối tác
              {searchTerm ? ` khớp "${partnerQuery.trim()}"` : ""}
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-slate-50 px-4 py-3">
            <div className="flex gap-1" role="tablist" aria-label="Loại công nợ">
              {(["ALL", "RECEIVABLE", "PAYABLE"] as const).map((value) => (
                <button key={value} type="button" onClick={() => setDebtType(value)} className={`border-b-2 px-3 py-2 text-sm font-bold ${debtType === value ? "border-blue-600 text-blue-700" : "border-transparent text-slate-500"}`}>
                  {value === "ALL" ? "Tất cả" : value === "RECEIVABLE" ? "Phải thu" : "Phải trả"}
                </button>
              ))}
            </div>
            <select value={partnerGroup} onChange={(event) => setPartnerGroup(event.target.value as "ALL" | "EXTERNAL" | "INTERNAL")} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
              <option value="ALL">Tất cả đối tượng</option>
              <option value="EXTERNAL">Bên ngoài</option>
              <option value="INTERNAL">Nội bộ</option>
            </select>
            <select value={agingFilter} onChange={(event) => setAgingFilter(event.target.value as "ALL" | "OVERDUE" | "DUE_7" | "OPEN")} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
              <option value="ALL">Tất cả hạn</option>
              <option value="OVERDUE">Quá hạn</option>
              <option value="DUE_7">Sắp đến hạn 7 ngày</option>
              <option value="OPEN">Còn hạn</option>
            </select>
            <ExportExcelButton fileName="cong_no_doi_tac" sheetName="Cong no" targetId="debt-summary-table" className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50 inline-flex items-center gap-1.5" />
          </div>
          <div id="debt-summary-table" className="overflow-x-auto max-h-[560px] overflow-y-auto custom-scrollbar">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-50 text-slate-500 text-xs uppercase border-b border-slate-200 sticky top-0 z-10 shadow-sm">
                <tr>
                  <th className="px-4 py-3">Đối tác</th>
                  <th className="px-4 py-3">Nhóm</th>
                  <th className="px-4 py-3">Hạn gần nhất</th>
                  <th className="px-4 py-3 text-right" title={dateRange.fromDate ? `Số dư đầu kỳ khai + mọi phát sinh trước ${dayLabel(dateRange.fromDate)}` : "Số dư đầu kỳ đã khai"}>
                    {dateRange.fromDate ? `Đầu kỳ (trước ${dayLabel(dateRange.fromDate)})` : "Đầu kỳ"}
                  </th>
                  <th className="px-4 py-3 text-right" title="Phát sinh phải thu trong kỳ, kể cả phần đã được gạch bằng phiếu thu">CN phải thu</th>
                  <th className="px-4 py-3 text-right" title="Phát sinh phải trả trong kỳ, kể cả phần đã được gạch bằng phiếu chi">CN phải trả</th>
                  <th className="px-4 py-3 text-right">Nhập hàng</th>
                  <th className="px-4 py-3 text-right">Cọc còn giữ</th>
                  <th className="px-4 py-3 text-right">Sao kê match</th>
                  <th className="px-4 py-3 text-right" title="Phiếu thu/chi của đối tác, gồm cả phiếu gạch nợ và thu lại tiền chi hộ (phần trả dư nằm ở đây)">Phiếu thu/chi</th>
                  <th className="px-4 py-3 text-right">Số dư</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredRows.map((row) => (
                  <tr key={row.partnerCode} onClick={() => openPartnerDetail(row.partnerCode)} className="hover:bg-slate-50 cursor-pointer">
                    <td className="px-4 py-3">
                      <b>{row.partnerName}</b>
                      <p className="text-xs text-slate-500">{row.partnerCode}</p>
                      {/* Nói rõ tại chỗ: đối tác này cố tình không tính phiếu thu/chi vào công nợ,
                          để không ai đi tìm phần số đã bị loại rồi tưởng bảng sai. */}
                      {row.skipDebtTracking && (
                        <p className="mt-0.5 flex items-center gap-1 text-[11px] font-semibold text-amber-700" title="Khai ở Cấu hình Danh mục → Đối tác. Chứng từ thu/chi và dòng sao kê của đối tác này không cộng vào công nợ; khoản nợ, công nợ NCC, tiền cọc và số dư đầu kỳ thì vẫn tính.">
                          <span className="material-symbols-outlined text-[13px]">money_off</span>
                          Không theo dõi công nợ
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs font-bold text-slate-500">{row.partnerGroup === "INTERNAL" ? "Nội bộ" : "Bên ngoài"}</td>
                    <td className="px-4 py-3">
                      <p className={`text-xs font-bold ${row.debtStatus === "OVERDUE" ? "text-rose-700" : row.debtStatus === "DUE_7" ? "text-amber-700" : "text-slate-500"}`}>
                        {row.nearestDueDate ? new Date(row.nearestDueDate).toLocaleDateString("vi-VN") : "-"}
                      </p>
                      <p className="text-[11px] text-slate-400">{row.openDebtCount ? `${row.openDebtCount} khoản mở` : "Không có hạn"}</p>
                    </td>
                    <td className="px-4 py-3 text-right">{money(row.openingAmount)}</td>
                    <td className="px-4 py-3 text-right text-blue-700">{money(row.debtReceivable)}</td>
                    <td className="px-4 py-3 text-right text-rose-700">{money(row.debtPayable)}</td>
                    <td className="px-4 py-3 text-right text-rose-700">{money(row.purchasePayable)}</td>
                    <td className="px-4 py-3 text-right">{money(row.depositHolding)}</td>
                    <td className="px-4 py-3 text-right">{money(row.bankMatched)}</td>
                    <td className="px-4 py-3 text-right">{money(row.voucherNet)}</td>
                    <td className="px-4 py-3 text-right">
                      <p className={`font-bold ${isReceivableBalance(row.balance) ? "text-blue-700" : isPayableBalance(row.balance) ? "text-rose-700" : "text-slate-500"}`}>
                        {money(Math.abs(row.balance))}
                      </p>
                      <p className={`mt-0.5 text-[10px] font-bold uppercase ${isReceivableBalance(row.balance) ? "text-blue-600" : isPayableBalance(row.balance) ? "text-rose-600" : "text-slate-400"}`}>
                        {debtBalanceLabel(row.balance)}
                      </p>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
        )}

        {view === "detail" && (
          <section className="bg-white border border-slate-200 rounded-xl shadow-sm p-4">
            <div className="flex flex-wrap items-end gap-3">
              <div className="w-[340px] text-[11px] font-bold text-slate-600">
                Đối tác
                <SearchableSelect
                  className="mt-1"
                  value={filters.draft.ledgerPartner}
                  onChange={(code) => { if (code) filters.update({ ledgerPartner: code }); }}
                  placeholder="-- Chọn đối tác để xem chi tiết --"
                  options={rows.map((row) => ({ value: row.partnerCode, label: `${row.partnerName} (${row.partnerCode})` }))}
                />
              </div>
              <label className="text-[11px] font-bold text-slate-600">
                Từ ngày
                <div className="mt-1 w-[150px]">
                  <DateInput value={filters.draft.fromDate} onChange={(value) => filters.update({ fromDate: value })} ariaLabel="Chi tiết công nợ từ ngày" className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm font-normal" />
                </div>
              </label>
              <label className="text-[11px] font-bold text-slate-600">
                Đến ngày
                <div className="mt-1 w-[150px]">
                  <DateInput value={filters.draft.toDate} onChange={(value) => filters.update({ toDate: value })} ariaLabel="Chi tiết công nợ đến ngày" className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm font-normal" />
                </div>
              </label>
              <FilterApplyButton dirty={filters.dirty} onApply={filters.apply} />
              <button
                type="button"
                disabled={!ledger}
                onClick={() => void exportStatement()}
                className="ml-auto inline-flex h-10 items-center gap-1.5 rounded-lg bg-blue-600 px-4 text-sm font-bold text-white hover:bg-blue-700 disabled:opacity-50"
                title="File Excel theo mẫu đối chiếu: tên nhà hàng, tiêu đề Công nợ phải thu / phải trả, kỳ, phát sinh tăng / giảm, số dư sau"
              >
                <span className="material-symbols-outlined text-[18px]">download</span>
                Xuất file đối chiếu công nợ
              </button>
              <button
                type="button"
                disabled={!ledger}
                onClick={printStatement}
                className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-blue-300 bg-white px-4 text-sm font-bold text-blue-700 hover:bg-blue-50 disabled:opacity-50"
                title="In bản đối chiếu, hoặc chọn máy in 'Lưu thành PDF' để gửi file cho đối tác"
              >
                <span className="material-symbols-outlined text-[18px]">print</span>
                In / Lưu PDF
              </button>
            </div>
            {!ledger && <p className="mt-4 text-sm text-slate-500">Chọn một đối tác (hoặc bấm đối tác ở tab Tổng hợp công nợ) để xem sổ chi tiết.</p>}
          </section>
        )}

        {view === "detail" && ledger && (
          <section className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
            <div className="p-5 border-b border-slate-200 flex items-center justify-between">
              <div>
                <h2 className="font-bold">
                  {ledgerMovement.side === "PAYABLE" ? "Công nợ phải trả" : "Công nợ phải thu"}: {ledger.partnerName}
                  <span className="ml-2 text-xs font-normal text-slate-500">{ledger.partnerCode}</span>
                </h2>
                <p className="text-xs text-slate-500 mt-1">
                  {ledger.fromDate || ledger.toDate ? `Số dư đến ${ledger.toDate ? dayLabel(ledger.toDate) : "nay"}: ` : "Số dư hiện tại: "}
                  <b className={isReceivableBalance(ledger.balance) ? "text-blue-700" : isPayableBalance(ledger.balance) ? "text-rose-700" : "text-slate-600"}>
                    {money(Math.abs(ledger.balance))} đ · {debtBalanceLabel(ledger.balance)}
                  </b>
                </p>
                {(ledger.fromDate || ledger.toDate) && (
                  // Ba con số để đối chiếu với bảng kê của đối tác tại một thời điểm: đầu kỳ + phát sinh = cuối kỳ.
                  <p className="mt-1 text-xs text-slate-600">
                    Đầu kỳ{ledger.fromDate ? ` (trước ${dayLabel(ledger.fromDate)})` : ""}: <b>{money(ledger.openingBalance * ledgerMovement.direction)} đ</b>
                    {" · "}Phát sinh trong kỳ ({ledger.rows.length} dòng): tăng <b>{money(ledgerMovement.increase)} đ</b>, giảm <b>{money(ledgerMovement.decrease)} đ</b>
                    {" · "}Cuối kỳ: <b>{money(ledger.balance * ledgerMovement.direction)} đ</b>
                  </p>
                )}
                {message && (
                  <p className="mt-2 text-sm rounded-lg bg-blue-50 border border-blue-100 text-blue-700 px-3 py-2">{message}</p>
                )}
              </div>
              <div className="flex items-center gap-2">
                <ExportExcelButton fileName={`ledger_cong_no_${ledger.partnerCode || ledger.partnerName}`} sheetName="Ledger" targetId="debt-ledger-table" className="rounded-lg border border-slate-200 px-3 py-2 text-sm font-bold hover:bg-slate-50 inline-flex items-center gap-1.5" />
                <button onClick={closeLedger} className="rounded-lg border border-slate-200 px-3 py-2 text-sm font-bold hover:bg-slate-50">Bỏ chọn</button>
              </div>
            </div>
            <div id="debt-ledger-table" className="overflow-x-auto max-h-[420px]">
              <table className="w-full text-left text-sm">
                <thead className="bg-slate-50 text-slate-500 text-xs uppercase sticky top-0">
                  <tr>
                    <th className="px-4 py-3">Ngày</th>
                    <th className="px-4 py-3">Nguồn</th>
                    <th className="px-4 py-3">Mã</th>
                    <th className="px-4 py-3">Hạn/TT</th>
                    <th className="px-4 py-3">Diễn giải</th>
                    <th className="px-4 py-3 text-right" title={`Làm tăng ${ledgerMovement.sideLabel} của đối tác`}>Phát sinh tăng</th>
                    <th className="px-4 py-3 text-right" title={`Làm giảm ${ledgerMovement.sideLabel} của đối tác`}>Phát sinh giảm</th>
                    <th className="px-4 py-3 text-right" title="Số dư cộng dồn sau dòng này, tính từ Đầu kỳ theo ngày tăng dần">Số dư sau</th>
                    <th className="px-4 py-3 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {ledger.fromDate && (
                    // Sổ đọc theo ngày tăng dần: dòng Đầu kỳ đứng trên cùng, cộng dồn xuống dưới.
                    <tr className="bg-slate-50 font-bold text-slate-700">
                      <td className="px-4 py-3">{dayLabel(ledger.fromDate)}</td>
                      <td className="px-4 py-3" colSpan={4}>Số dư đầu kỳ (mọi phát sinh trước {dayLabel(ledger.fromDate)})</td>
                      <td className="px-4 py-3 text-right">-</td>
                      <td className="px-4 py-3 text-right">-</td>
                      <td className="px-4 py-3 text-right tabular-nums">{money(ledger.openingBalance * ledgerMovement.direction)}</td>
                      <td className="px-4 py-3" />
                    </tr>
                  )}
                  {ledger.rows.length === 0 && !ledger.fromDate ? (
                    <tr><td colSpan={9} className="px-4 py-10 text-center text-slate-400">Chưa có phát sinh.</td></tr>
                  ) : ledgerRowsAsc.map((item, index) => {
                    const groupRows = ledgerGroupStarts.get(index);
                    const groupTotal = groupRows ? groupRows.reduce((sum, row) => sum + Math.abs(row.amount), 0) : 0;
                    const groupLocked = groupRows ? groupRows.map(debtLockReason).find(Boolean) || null : null;
                    return (
                    <Fragment key={`${item.source}-${item.code}-${index}`}>
                    {groupRows && (
                      <tr className="bg-blue-50/70">
                        <td colSpan={8} className="px-4 py-2 text-xs font-bold text-blue-700">
                          Phiếu {item.groupCode} · {groupRows.length} dòng hạng mục · {money(groupTotal)} đ
                        </td>
                        <td className="px-4 py-2 text-right">
                          {canDeleteDebts && (
                            <button
                              type="button"
                              disabled={Boolean(groupLocked)}
                              title={groupLocked || "Chuyển cả phiếu (mọi dòng) vào Thùng rác"}
                              onClick={() => {
                                setDeleteError(null);
                                setDeletingGroup({ groupCode: item.groupCode!, rows: groupRows });
                              }}
                              className="rounded-lg border border-blue-200 bg-white px-2.5 py-1 text-[11px] font-bold text-blue-700 hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              Xoá cả phiếu
                            </button>
                          )}
                        </td>
                      </tr>
                    )}
                    <tr data-doc-code={item.code} className={item.code === focusCode ? focusRowClass : "hover:bg-slate-50"}>
                      <td className="px-4 py-3">{new Date(item.date).toLocaleDateString("vi-VN")}</td>
                      <td className="px-4 py-3 whitespace-nowrap">{ledgerSourceLabel(item.source, item.sourceType)}</td>
                      {/* Chứng từ ở màn khác (phiếu thu/chi, cọc, sao kê, PO) bấm sang đúng phiếu (khách 27/10/2026). */}
                      <td className="px-4 py-3 font-bold">{linkedLedgerSources.has(item.source) ? <DocLink code={item.code} /> : <CopyableText value={item.code} />}</td>
                      <td className="px-4 py-3">
                        <p className={`text-xs font-bold ${item.agingBucket === "OVERDUE" ? "text-rose-700" : item.agingBucket === "DUE_7" ? "text-amber-700" : "text-slate-500"}`}>
                          {item.dueDate ? new Date(item.dueDate).toLocaleDateString("vi-VN") : "-"}
                        </p>
                        <p className="text-[11px] text-slate-400">{item.status || "-"}</p>
                      </td>
                      <td className="px-4 py-3">
                        {item.description}
                        {(item.allocationMonths || 0) > 1 && (
                          <span
                            className="ml-2 inline-flex rounded-full bg-violet-50 px-2 py-0.5 text-[11px] font-bold text-violet-700"
                            title={`Chi phí phân bổ ${formatPeriodCount(item.allocationMonths)} kỳ từ ${item.allocationStartPeriod || "?"} theo lịch PB-${item.code} ở tab Trích trước & Phân bổ — không vào P&L một lần.`}
                          >
                            Phân bổ {formatPeriodCount(item.allocationMonths)} kỳ từ {item.allocationStartPeriod}
                          </span>
                        )}
                      </td>
                      <td className={`px-4 py-3 text-right font-bold ${item.amount > 0 ? "text-rose-700" : "text-blue-700"}`}>
                        {item.amount * ledgerMovement.direction > 0 ? `${money(Math.abs(item.amount))} đ` : ""}
                      </td>
                      <td className={`px-4 py-3 text-right font-bold ${item.amount > 0 ? "text-rose-700" : "text-blue-700"}`}>
                        {item.amount * ledgerMovement.direction < 0 ? `${money(Math.abs(item.amount))} đ` : ""}
                      </td>
                      {/* Số dư theo chiều của sổ (phải trả / phải thu) như file đối chiếu; âm = đang nghiêng về bên kia. */}
                      <td className={`px-4 py-3 text-right tabular-nums whitespace-nowrap ${(item.runningBalance || 0) * ledgerMovement.direction < 0 ? "text-amber-700" : "text-slate-700"}`}>
                        {money((item.runningBalance || 0) * ledgerMovement.direction)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-1">
                        {/* In chứng từ công nợ (khách 13/11/2026) — phiếu nhiều dòng in chung một tờ. */}
                        {item.id && ["PAYABLE", "RECEIVABLE"].includes(item.source) && (
                          <button
                            type="button"
                            onClick={() => window.open(`/debts/print?code=${encodeURIComponent(item.groupCode || item.code)}`, "_blank")}
                            className="grid h-8 w-8 place-items-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-blue-700"
                            title="In chứng từ công nợ"
                            aria-label={`In chứng từ ${item.groupCode || item.code}`}
                          >
                            <span className="material-symbols-outlined text-[18px] leading-none">print</span>
                          </button>
                        )}
                        <RowActions
                          session={user}
                          module="/debts"
                          compact
                          onEdit={() => startEditDebt(item)}
                          onDelete={() => {
                            setDeleteError(null);
                            setDeletingDebt(item);
                          }}
                          editDisabledReason={debtLockReason(item)}
                          deleteDisabledReason={debtLockReason(item)}
                        />
                        </div>
                      </td>
                    </tr>
                    </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        )}
        {/* Bản in đối chiếu công nợ (khách 13/11/2026) — ẩn trên màn hình, chỉ hiện khi bấm "In / Lưu PDF". */}
        {statementData && typeof document !== "undefined" && createPortal(
          <div id="debt-statement-print" className="hidden bg-white text-slate-950 text-[12px]">
            <p className="text-lg font-bold uppercase">{statementData.restaurantName}</p>
            {statementData.address && <p className="text-xs text-slate-600">Địa chỉ: {statementData.address}</p>}
            {/* Khung tóm tắt bên phải tiêu đề (khách 14/11) thay cho dòng tổng cuối bảng; cột trái cùng bề rộng để tiêu đề vẫn giữa trang. */}
            <div className="mt-4 flex items-start gap-3">
              <div className="w-[190px] shrink-0" />
              <div className="flex-1 pt-1 text-center">
                <h2 className="text-2xl font-bold uppercase tracking-wide">{statementData.title}</h2>
                <p className="mt-1 text-sm">Từ ngày {statementData.fromLabel || "......."} đến ngày {statementData.toLabel}</p>
              </div>
              <table className="w-[190px] shrink-0 border-collapse text-[11px] [&_td]:border [&_td]:border-slate-300 [&_td]:px-1.5 [&_td]:py-0.5">
                <tbody>
                  <tr><td>Số dư đầu kỳ</td><td className="text-right tabular-nums whitespace-nowrap">{money(statementData.opening)}</td></tr>
                  <tr><td>Phát sinh tăng</td><td className="text-right tabular-nums whitespace-nowrap">{money(statementData.increase)}</td></tr>
                  <tr><td>Phát sinh giảm</td><td className="text-right tabular-nums whitespace-nowrap">{money(statementData.decrease)}</td></tr>
                  <tr className="font-bold"><td>Số dư cuối kỳ</td><td className="text-right tabular-nums whitespace-nowrap">{money(statementData.closing)}</td></tr>
                </tbody>
              </table>
            </div>
            <p className="mt-4 text-sm"><b>Đối tác:</b> {statementData.partnerLine}</p>
            <table className="mt-3 w-full border-collapse [&_td]:border [&_td]:border-slate-300 [&_td]:px-1.5 [&_td]:py-1 [&_th]:border [&_th]:border-slate-300 [&_th]:px-1.5 [&_th]:py-1">
              <thead className="bg-slate-100 text-[11px] uppercase">
                <tr>
                  <th className="w-8">STT</th><th>Ngày</th><th>Nguồn</th><th>Mã</th><th>Diễn giải</th>
                  <th className="text-right">Phát sinh tăng</th><th className="text-right">Phát sinh giảm</th><th className="text-right">Số dư sau</th>
                </tr>
              </thead>
              <tbody className="align-top">
                <tr className="font-bold">
                  <td /><td className="whitespace-nowrap">{statementData.fromLabel}</td><td /><td /><td>Số dư đầu kỳ</td><td /><td />
                  <td className="text-right tabular-nums">{money(statementData.opening)}</td>
                </tr>
                {statementData.rows.map((row) => (
                  <tr key={row.key} className="break-inside-avoid">
                    <td className="text-center">{row.index}</td>
                    <td className="whitespace-nowrap">{row.date}</td>
                    <td>{row.source}</td>
                    {/* Mã chứng từ in một dòng (khách 13/11: mã bị bẻ 5 dòng); Diễn giải tự xuống dòng ăn phần còn lại. */}
                    <td className="whitespace-nowrap">{row.code}</td>
                    <td>{row.description}</td>
                    <td className="text-right tabular-nums whitespace-nowrap">{row.increase !== null ? money(row.increase) : ""}</td>
                    <td className="text-right tabular-nums whitespace-nowrap">{row.decrease !== null ? money(row.decrease) : ""}</td>
                    <td className="text-right tabular-nums whitespace-nowrap">{money(row.balance)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {/* Ô ký để trống cho ký tay / đóng dấu xác nhận. */}
            <div className="mt-10 grid grid-cols-3 gap-6 text-center text-sm break-inside-avoid">
              <div><b>Xác nhận của đối tác</b><div className="h-20" /></div>
              <div><b>Người lập</b><div className="h-20" /></div>
              <div><b>Kế toán</b><div className="h-20" /></div>
            </div>
          </div>,
          document.body,
        )}
      </main>

      {editingDebt && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <form onSubmit={submitDebtEdit} className="bg-white rounded-xl w-full max-w-md shadow-xl">
            <div className="p-5 border-b border-slate-200">
              <h3 className="font-bold text-slate-900">Sửa khoản công nợ {editingDebt.code}</h3>
              <p className="text-sm text-slate-500 mt-1">
                {editingDebt.source === "RECEIVABLE" ? "Công nợ phải thu" : "Công nợ phải trả"} · {ledger?.partnerName}
              </p>
            </div>

            <div className="p-5 space-y-4">
              <label className="text-xs font-bold text-slate-600 block">
                Ngày chứng từ *
                <DateInput
                  value={debtForm.documentDate}
                  onChange={(documentDate) => setDebtForm((value) => ({ ...value, documentDate }))}
                  className="mt-1"
                  required
                  ariaLabel="Ngày chứng từ công nợ"
                />
              </label>

              <label className="text-xs font-bold text-slate-600 block">
                Hạn thanh toán
                <DateInput
                  value={debtForm.dueDate}
                  onChange={(dueDate) => setDebtForm((value) => ({ ...value, dueDate }))}
                  className="mt-1"
                  ariaLabel="Hạn thanh toán công nợ"
                />
              </label>

              {/* Tách thuế như popup Thêm công nợ: trước thuế trống thì sửa thẳng số sau thuế. */}
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <label className="text-xs font-bold text-slate-600 block">
                  Số tiền trước thuế
                  <MoneyInput
                    value={debtForm.amountBeforeTax}
                    onChange={(amountBeforeTax) => setDebtForm((value) => ({ ...value, amountBeforeTax, vatAmount: "" }))}
                    className="mt-1 w-full border border-slate-300 rounded-lg px-3 py-2 text-sm tabular-nums outline-none focus:border-blue-500"
                    placeholder="Không tách thuế"
                    ariaLabel="Số tiền trước thuế"
                  />
                </label>
                <label className="text-xs font-bold text-slate-600 block">
                  Thuế suất GTGT
                  <select
                    value={debtForm.vatRate}
                    onChange={(event) => setDebtForm((value) => ({ ...value, vatRate: event.target.value, vatAmount: "" }))}
                    disabled={!debtForm.amountBeforeTax}
                    className="mt-1 w-full border border-slate-300 rounded-lg px-2 py-2 text-sm outline-none focus:border-blue-500 disabled:bg-slate-50 disabled:text-slate-400"
                  >
                    {VAT_RATE_CODES.map((code) => <option key={code} value={code}>{code}</option>)}
                  </select>
                </label>
                <label className="text-xs font-bold text-slate-600 block">
                  Tiền thuế GTGT
                  <MoneyInput
                    value={debtForm.amountBeforeTax ? (debtForm.vatAmount !== "" ? debtForm.vatAmount : String(editTax.vatAmount ?? 0)) : ""}
                    onChange={(vatAmount) => setDebtForm((value) => ({ ...value, vatAmount }))}
                    disabled={!debtForm.amountBeforeTax}
                    className="mt-1 w-full border border-slate-300 rounded-lg px-3 py-2 text-sm tabular-nums outline-none focus:border-blue-500 disabled:bg-slate-50"
                    placeholder="0"
                    ariaLabel="Tiền thuế GTGT"
                  />
                </label>
                <label className="text-xs font-bold text-slate-600 block">
                  Số tiền sau thuế (đ) *
                  {debtForm.amountBeforeTax ? (
                    <p className="mt-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-right text-sm font-bold tabular-nums">{money(editTax.amount)}</p>
                  ) : (
                    <MoneyInput
                      value={debtForm.originalAmount}
                      onChange={(originalAmount) => setDebtForm((value) => ({ ...value, originalAmount }))}
                      className="mt-1 w-full border border-slate-300 rounded-lg px-3 py-2 text-sm font-bold tabular-nums outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                      placeholder="0"
                      required
                      ariaLabel="Số tiền công nợ"
                    />
                  )}
                </label>
              </div>

              {/* Hạng mục P&L phải sửa được ngay ở đây: user tạo phiếu chọn nhầm hạng mục thì
                  khoản chi phí nằm sai dòng trên P&L, mà không có ô này thì chỉ còn cách xoá
                  phiếu tạo lại. Phải trả sửa hạng mục chi phí, phải thu sửa nhóm hạng mục. */}
              {isProfitDistributionDebt(editingDebt?.sourceType) ? (
                <p className="text-xs text-slate-500">Khoản chia lợi nhuận: Nợ 421 / Có 331, không có hạng mục P&amp;L.</p>
              ) : (
              <div className="text-xs font-bold text-slate-600">
                {editIsReceivable ? "Nhóm hạng mục P&L" : "Hạng mục P&L"}
                <SearchableSelect
                  className="mt-1"
                  value={editIsReceivable ? debtForm.pnlGroupCode : debtForm.pnlItemCode}
                  onChange={(code) => setDebtForm((value) => (editIsReceivable ? { ...value, pnlGroupCode: code } : { ...value, pnlItemCode: code, departmentCode: "" }))}
                  placeholder="-- Chưa phân loại P&L --"
                  options={editPnlOptions}
                />
                <p className="mt-1 font-normal text-[11px] text-slate-400">
                  {editIsReceivable
                    ? "Khoản thu về chỉ khai tới nhóm hạng mục trên P&L."
                    : "Hạng mục quyết định khoản chi phí này nằm ở dòng nào trên P&L."}
                </p>
                {!editIsReceivable && (
                  <label className="mt-3 block">
                    Bộ phận *
                    <DepartmentSelect
                      value={debtForm.departmentCode}
                      pnlItemCode={debtForm.pnlItemCode}
                      items={pnlItems}
                      onChange={(departmentCode) => setDebtForm((value) => ({ ...value, departmentCode }))}
                    />
                  </label>
                )}
              </div>
              )}

              {editCanAllocate && (
                <AllocationFields
                  months={debtForm.allocationMonths}
                  startPeriod={debtForm.allocationStartPeriod}
                  amount={Number(debtForm.originalAmount) || 0}
                  defaultPeriod={debtForm.documentDate.slice(0, 7)}
                  onChange={(patch) => setDebtForm((value) => ({ ...value, ...patch }))}
                />
              )}

              <label className="text-xs font-bold text-slate-600 block">
                Diễn giải *
                <textarea
                  value={debtForm.description}
                  onChange={(event) => setDebtForm((value) => ({ ...value, description: event.target.value }))}
                  className="mt-1 w-full border border-slate-300 rounded-lg px-3 py-2 text-sm h-20 resize-none outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                  required
                />
              </label>

              {editError && (
                <p className="text-sm rounded-lg bg-rose-50 border border-rose-200 text-rose-700 px-3 py-2">{editError}</p>
              )}
            </div>

            <div className="p-5 border-t border-slate-200 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setEditingDebt(null);
                  setEditError(null);
                }}
                className="px-4 py-2 rounded-lg text-sm font-bold text-slate-600 hover:bg-slate-100"
              >
                Huỷ
              </button>
              <button type="submit" disabled={saving} className="px-4 py-2 rounded-lg text-sm font-bold bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white">
                {saving ? "Đang lưu..." : "Lưu thay đổi"}
              </button>
            </div>
          </form>
        </div>
      )}

      {createOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <form onSubmit={submitCreateDebt} className="max-h-[92vh] w-full max-w-6xl overflow-y-auto rounded-xl bg-white shadow-xl">
            <div className="border-b border-slate-200 p-5">
              <h2 className="font-bold text-slate-900">{createIsAdvance ? "Hoàn ứng nhân viên" : createIsDistribution ? "Chia lợi nhuận" : "Thêm công nợ"}</h2>
              {createIsDistribution ? (
                <p className="mt-1 text-xs text-slate-500">
                  Chia lãi cho BOD / thành viên góp vốn: giảm Lợi nhuận sau thuế chưa phân phối (Nợ 421), tăng phải trả đối tác (Có 331).
                  Không phải chi phí nên không lên P&amp;L; bảng cân đối hiện dòng &ldquo;Đã chia lợi nhuận&rdquo; trong 421.
                  <span className="mt-1 block font-medium text-amber-700">
                    Lúc chuyển tiền cho BOD, phiếu chi chọn &ldquo;Thanh toán công nợ&rdquo; và gạch mã CLN này.
                  </span>
                </p>
              ) : createIsAdvance ? (
                <p className="mt-1 text-xs text-slate-500">
                  Nhân viên đã nhận tiền tạm ứng (phiếu chi khoản mục tạm ứng) và mua hàng về nộp chứng từ. Phiếu hoàn ứng
                  KHÔNG qua quỹ nào: chỉ trừ vào số tiền nhân viên đang tạm ứng và đưa từng khoản vào đúng hạng mục chi phí.
                  <span className="mt-1 block font-medium text-amber-700">
                    Còn thừa tiền thì nhân viên nộp lại bằng phiếu thu khoản mục &ldquo;Thu Hoàn Tạm Ứng Nhân Viên&rdquo;; chi vượt
                    tạm ứng thì lập thêm phiếu chi khoản mục tạm ứng cho phần thiếu. Đừng lập phiếu chi thường cho các khoản này — chi phí sẽ bị tính hai lần.
                  </span>
                </p>
              ) : (
              <p className="mt-1 text-xs text-slate-500">
                Khai khoản phải trả đã phát sinh chi phí nhưng chưa thanh toán, hoặc công nợ nội bộ giữa hai nhà hàng.
                Khi thanh toán, phiếu chi/sao kê gạch thẳng vào mã công nợ này.
                <span className="mt-1 block font-medium text-amber-700">
                  Khoản phải trả vào chi phí ngay theo ngày chứng từ (sau khi Đồng bộ ghi sổ), trừ khi tick Phân bổ theo kỳ. Lúc trả tiền nhớ chọn
                  &ldquo;Thanh toán công nợ&rdquo; trên phiếu chi — khai như phiếu chi thường sẽ tính chi phí hai lần.
                </span>
              </p>
              )}
            </div>
            <div className="grid grid-cols-2 gap-3 p-5">
              <label className="text-xs font-bold text-slate-600 block">
                Loại công nợ *
                <select
                  value={createForm.debtType}
                  onChange={(event) => {
                    // Đổi loại công nợ là đổi tầng phân loại: xoá mã đã chọn của tầng cũ, nếu
                    // không thì phiếu phải thu vẫn mang mã hạng mục chi phí vừa chọn.
                    setCreateForm((value) => ({ ...value, debtType: event.target.value }));
                    setCreateLines((current) => current.map((line) => ({ ...line, pnlItemCode: "", departmentCode: "", pnlGroupCode: "" })));
                  }}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-blue-500"
                >
                  <option value="PAYABLE">Phải trả</option>
                  <option value="RECEIVABLE">Phải thu</option>
                  <option value={ADVANCE_SETTLEMENT_DEBT_TYPE}>Hoàn ứng nhân viên (không qua quỹ)</option>
                  <option value={PROFIT_DISTRIBUTION_DEBT_TYPE}>Chia lợi nhuận (giảm LN chưa phân phối 421)</option>
                </select>
              </label>
              {createIsAdvance ? (
                <div className="text-xs font-bold text-slate-600">
                  Nhân viên đang tạm ứng
                  <div className={`mt-1 rounded-lg border px-3 py-2 text-sm ${createAdvanceBalance !== null && createAdvanceBalance > 0 ? "border-blue-200 bg-blue-50 text-blue-800" : "border-slate-200 bg-slate-50 text-slate-500"}`}>
                    {createAdvanceBalance === null
                      ? "Chọn nhân viên để xem số đang tạm ứng"
                      : createAdvanceBalance > 0
                        ? <>{money(createAdvanceBalance)} đ{createTotal > 0 && <span className="font-normal"> · sau hoàn ứng còn {money(createAdvanceBalance - createTotal)} đ</span>}</>
                        : "Không có số dư tạm ứng trong khoảng đang xem"}
                  </div>
                </div>
              ) : (
              <label className="text-xs font-bold text-slate-600 block">
                Nhóm đối tác *
                <select
                  value={createForm.partnerGroup}
                  onChange={(event) => setCreateForm((value) => ({ ...value, partnerGroup: event.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-blue-500"
                >
                  <option value="EXTERNAL">Bên ngoài (NCC/khách)</option>
                  <option value="INTERNAL">Nội bộ (giữa nhà hàng)</option>
                </select>
              </label>
              )}
              <div className="col-span-2 text-xs font-bold text-slate-600 block">
                {createIsAdvance ? "Nhân viên hoàn ứng *" : "Đối tác *"}
                <PartnerPicker
                  className="mt-1"
                  value={createForm.partnerCode}
                  onChange={(partnerCode) => setCreateForm((value) => ({ ...value, partnerCode }))}
                  options={partners.map((item) => ({ value: item.code, label: `${item.code} - ${item.name}` }))}
                  required
                  canCreate={canCreatePartner}
                  defaultPartnerType={createIsAdvance ? "EMPLOYEE" : createForm.debtType === "PAYABLE" ? "SUPPLIER" : "CUSTOMER"}
                  onCreated={(partner) => {
                    setPartners((current) => [...current, partner]);
                    setCreateForm((value) => ({ ...value, partnerCode: partner.code }));
                  }}
                />
              </div>
              <label className="text-xs font-bold text-slate-600 block">
                Cửa hàng *
                <select
                  value={createForm.branchCode}
                  onChange={(event) => setCreateForm((value) => ({ ...value, branchCode: event.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-blue-500"
                  required
                >
                  <option value="">-- Chọn cửa hàng --</option>
                  {visibleStoreOptions(user).map((option) => (
                    <option key={option.code} value={option.code}>{option.label}</option>
                  ))}
                </select>
              </label>
              <div className="flex flex-col text-xs font-bold text-slate-600">
                <span>Ngày chứng từ *</span>
                <DateInput
                  value={createForm.documentDate}
                  onChange={(documentDate) => setCreateForm((value) => ({ ...value, documentDate }))}
                  className="mt-1"
                  required
                  ariaLabel="Ngày chứng từ công nợ"
                />
              </div>
              {!createIsAdvance && (
              <div className="flex flex-col text-xs font-bold text-slate-600">
                <span>Hạn thanh toán</span>
                <DateInput
                  value={createForm.dueDate}
                  onChange={(dueDate) => setCreateForm((value) => ({ ...value, dueDate }))}
                  className="mt-1"
                  ariaLabel="Hạn thanh toán công nợ"
                />
              </div>
              )}
              <label className="col-span-2 text-xs font-bold text-slate-600 block">
                Diễn giải chung *
                <input
                  value={createForm.description}
                  onChange={(event) => setCreateForm((value) => ({ ...value, description: event.target.value }))}
                  placeholder={createIsDistribution ? "VD: Chia lợi nhuận quý 3/2026 cho BOD Cô Thoa" : createIsAdvance ? "VD: Hoàn ứng tiền mua đồ trang trí team MKT theo PCHI-2610-NME-00002" : "VD: Trích trước chi phí tháng 9 / Tiền hàng tháng 8 chưa thanh toán / B trả A khoản chi hộ..."}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500"
                  required
                />
              </label>

              {/* Mỗi dòng một hạng mục P&L + số tiền riêng; nhiều dòng → phiếu chung mã cha, dòng mang mã /1, /2... */}
              <div className="col-span-2">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-xs font-bold text-slate-600">Chi tiết theo {createIsReceivable ? "nhóm hạng mục" : "hạng mục"} P&amp;L *</span>
                  <span className="text-[11px] text-slate-400">Mỗi dòng một {createIsReceivable ? "nhóm hạng mục" : "hạng mục"} · số tiền riêng · nhiều dòng sẽ chung một số phiếu</span>
                </div>
                {/* Không overflow-hidden: dropdown chọn hạng mục là absolute bên trong bảng, cắt là mất danh sách. */}
                <div className="mt-1 rounded-lg border border-slate-200">
                  {/* table-fixed: bảng tự dàn cột thì tên hạng mục dài bóp ô số tiền còn vài chữ số,
                      nhìn không ra số đang nhập. Cột số tiền chốt 190px — đủ chỗ cho số hàng tỷ. */}
                  <table className="w-full table-fixed text-left text-sm">
                    <thead className="text-[11px] uppercase text-slate-500 [&_th]:bg-slate-50 [&_th:first-child]:rounded-tl-lg [&_th:last-child]:rounded-tr-lg">
                      <tr>
                        <th className="w-8 px-3 py-2">#</th>
                        <th className="px-3 py-2">{createPnlLabel}</th>
                        {/* Ba cột thuế đứng TRƯỚC cột số tiền (khách 13/11/2026); cột số tiền vẫn là
                            số sau thuế mà báo cáo đọc, nên cách lấy dữ liệu các báo cáo không đổi. */}
                        <th className="w-[150px] px-2 py-2 text-right whitespace-nowrap">Số tiền trước thuế</th>
                        <th className="w-[96px] px-2 py-2 whitespace-nowrap">Thuế suất GTGT</th>
                        <th className="w-[130px] px-2 py-2 text-right whitespace-nowrap">Tiền thuế GTGT</th>
                        <th className="w-[160px] px-2 py-2 text-right whitespace-nowrap">Số tiền sau thuế (đ)</th>
                        <th className="w-[150px] px-3 py-2">Ghi chú dòng</th>
                        <th className="w-10 px-3 py-2"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {createLines.map((line, index) => (
                        <tr key={line.key}>
                          <td className="px-3 py-2 text-xs font-bold text-slate-400">{index + 1}</td>
                          <td className="px-3 py-2">
                            {/* Phải thu: chọn NHÓM hạng mục P&L (khoản thu về không thuộc hạng mục chi
                                phí nào). Phải trả: chọn hạng mục chi phí OPEX/COGS như trước. */}
                            {createIsDistribution ? (
                              <span className="block rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-600">421 · Lợi nhuận chưa phân phối</span>
                            ) : createIsReceivable ? (
                              <SearchableSelect
                                value={line.pnlGroupCode}
                                onChange={(pnlGroupCode) => updateCreateLine(line.key, { pnlGroupCode })}
                                placeholder="-- Chưa phân loại P&L --"
                                options={[
                                  { value: "", label: "-- Chưa phân loại P&L --" },
                                  ...pnlGroups.map((item) => ({ value: item.code, label: `${item.code} - ${item.name}` })),
                                ]}
                              />
                            ) : (
                              <>
                              <SearchableSelect
                                value={line.pnlItemCode}
                                onChange={(pnlItemCode) => updateCreateLine(line.key, { pnlItemCode, departmentCode: "" })}
                                placeholder="-- Chưa phân loại P&L --"
                                options={[
                                  { value: "", label: "-- Chưa phân loại P&L --" },
                                  ...pnlItems
                                    .filter((item) => ["OPEX", "COGS"].includes((item.group || "").toUpperCase()))
                                    .map((item) => ({ value: item.code, label: `${item.code} - ${item.name}` })),
                                ]}
                              />
                              {line.pnlItemCode && (
                                <DepartmentSelect
                                  value={line.departmentCode}
                                  pnlItemCode={line.pnlItemCode}
                                  items={pnlItems}
                                  onChange={(departmentCode) => updateCreateLine(line.key, { departmentCode })}
                                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-700 outline-none focus:border-blue-500"
                                />
                              )}
                              </>
                            )}
                          </td>
                          <td className="px-2 py-2">
                            <MoneyInput
                              value={line.amountBeforeTax}
                              onChange={(amountBeforeTax) => updateCreateLine(line.key, { amountBeforeTax, vatAmount: "" })}
                              className="w-full rounded-lg border border-slate-300 px-2 py-2 text-right text-sm tabular-nums outline-none focus:border-blue-500"
                              placeholder="Không tách thuế"
                              ariaLabel={`Số tiền trước thuế dòng ${index + 1}`}
                            />
                          </td>
                          <td className="px-2 py-2">
                            <select
                              value={line.vatRate}
                              onChange={(event) => updateCreateLine(line.key, { vatRate: event.target.value, vatAmount: "" })}
                              disabled={!line.amountBeforeTax}
                              className="w-full rounded-lg border border-slate-300 px-1.5 py-2 text-sm outline-none focus:border-blue-500 disabled:bg-slate-50 disabled:text-slate-400"
                              aria-label={`Thuế suất dòng ${index + 1}`}
                            >
                              {VAT_RATE_CODES.map((code) => <option key={code} value={code}>{code}</option>)}
                            </select>
                          </td>
                          <td className="px-2 py-2">
                            {/* Tự tính theo thuế suất; sửa tay được khi hoá đơn lệch vài đồng làm tròn. */}
                            <MoneyInput
                              value={line.amountBeforeTax ? (line.vatAmount !== "" ? line.vatAmount : String(createLineTax(line).vatAmount ?? 0)) : ""}
                              onChange={(vatAmount) => updateCreateLine(line.key, { vatAmount })}
                              disabled={!line.amountBeforeTax}
                              className="w-full rounded-lg border border-slate-300 px-2 py-2 text-right text-sm tabular-nums outline-none focus:border-blue-500 disabled:bg-slate-50"
                              placeholder="0"
                              ariaLabel={`Tiền thuế dòng ${index + 1}`}
                            />
                          </td>
                          <td className="px-2 py-2">
                            {line.amountBeforeTax ? (
                              <p className="rounded-lg border border-slate-200 bg-slate-50 px-2 py-2 text-right text-sm font-bold tabular-nums text-slate-900" title="Trước thuế + tiền thuế">
                                {money(createLineTax(line).amount)}
                              </p>
                            ) : (
                              <MoneyInput
                                value={line.amount}
                                onChange={(amount) => updateCreateLine(line.key, { amount })}
                                className="w-full rounded-lg border border-slate-300 px-2 py-2 text-right text-sm font-bold tabular-nums outline-none focus:border-blue-500"
                                placeholder="0"
                                required
                                ariaLabel={`Số tiền sau thuế dòng ${index + 1}`}
                              />
                            )}
                          </td>
                          <td className="px-3 py-2">
                            <input
                              value={line.note}
                              onChange={(event) => updateCreateLine(line.key, { note: event.target.value })}
                              placeholder="VD: Điện tháng 9"
                              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500"
                            />
                          </td>
                          <td className="px-3 py-2 text-center">
                            <button
                              type="button"
                              onClick={() => removeCreateLine(line.key)}
                              disabled={createLines.length === 1}
                              title={createLines.length === 1 ? "Phiếu cần ít nhất một dòng" : "Bỏ dòng này"}
                              className="text-slate-400 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-30"
                              aria-label={`Bỏ dòng ${index + 1}`}
                            >
                              <span className="material-symbols-outlined text-[18px] leading-none">delete</span>
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t border-slate-200">
                        <td colSpan={8} className="px-3 py-2">
                          <button
                            type="button"
                            onClick={addCreateLine}
                            className="inline-flex items-center gap-1 rounded-lg border border-dashed border-blue-300 bg-blue-50 px-3 py-1.5 text-xs font-bold text-blue-700 hover:bg-blue-100"
                          >
                            <span className="material-symbols-outlined text-[16px] leading-none">add</span>
                            Thêm dòng {createIsReceivable ? "nhóm hạng mục" : "hạng mục"}
                          </button>
                        </td>
                      </tr>
                      <tr className="border-t border-slate-200 [&_td]:bg-slate-50 [&_td:first-child]:rounded-bl-lg [&_td:last-child]:rounded-br-lg">
                        <td colSpan={2} className="px-3 py-2 text-xs font-bold text-slate-600">Tổng cộng · {createLines.length} {createLines.length > 1 ? (createIsReceivable ? "nhóm hạng mục" : "hạng mục") : "dòng"}</td>
                        <td className="px-2 py-2 text-right text-sm font-bold tabular-nums text-slate-700">{money(createTotalBeforeTax)}</td>
                        <td></td>
                        <td className="px-2 py-2 text-right text-sm font-bold tabular-nums text-slate-700">{money(createTotalVat)}</td>
                        <td className="px-2 py-2 text-right text-base font-extrabold tabular-nums text-blue-800">{money(createTotal)}</td>
                        <td colSpan={2}></td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>
              {!createIsReceivable && !createIsAdvance && !createIsDistribution && (
                <div className="col-span-2">
                  <AllocationFields
                    months={createForm.allocationMonths}
                    startPeriod={createForm.allocationStartPeriod}
                    amount={createTotal}
                    defaultPeriod={createForm.documentDate.slice(0, 7)}
                    onChange={(patch) => setCreateForm((value) => ({ ...value, ...patch }))}
                  />
                  {createForm.allocationMonths !== "" && createLines.length > 1 && (
                    <p className="mt-1 text-[11px] text-slate-500">Mỗi dòng hạng mục một lịch phân bổ riêng, cùng số kỳ và kỳ bắt đầu.</p>
                  )}
                </div>
              )}
              {createError && (
                <p className="col-span-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700">{createError}</p>
              )}
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-200 p-4">
              <button type="button" onClick={() => setCreateOpen(false)} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-bold text-slate-600 hover:bg-slate-50">
                Đóng
              </button>
              <button type="submit" value="print" disabled={createSaving} className="inline-flex items-center gap-1 rounded-lg border border-blue-300 px-4 py-2 text-sm font-bold text-blue-700 hover:bg-blue-50 disabled:opacity-60" title="Tạo xong mở chứng từ để in">
                <span className="material-symbols-outlined text-[18px] leading-none">print</span>
                {createIsAdvance ? "Lập & in" : "Tạo & in"}
              </button>
              <button type="submit" disabled={createSaving} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-bold text-white hover:bg-blue-700 disabled:opacity-60">
                {createSaving ? "Đang tạo..." : createIsAdvance ? "Lập phiếu hoàn ứng" : createIsDistribution ? "Lập phiếu chia lợi nhuận" : "Tạo công nợ"}
              </button>
            </div>
          </form>
        </div>
      )}

      {transferOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <form onSubmit={submitTransfer} className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-xl bg-white shadow-xl">
            <div className="border-b border-slate-200 p-5">
              <h2 className="font-bold text-slate-900">Chuyển công nợ phải trả</h2>
              <p className="mt-1 text-xs text-slate-500">
                Giảm phải trả đối tác A, tăng phải trả đối tác B — không qua quỹ, không vào P&amp;L. Bút toán <b>Nợ 331 (A) / Có 331 (B)</b>.
                Các khoản đang nợ A được gạch theo thứ tự cũ trước; B có khoản phải trả mới mã CTCN-…, trả tiền thì phiếu chi gạch vào mã đó.
              </p>
            </div>
            <div className="grid grid-cols-2 gap-3 p-5">
              <div className="col-span-2 text-xs font-bold text-slate-600">
                Chuyển từ đối tác (A — giảm phải trả) *
                <PartnerPicker
                  className="mt-1"
                  value={transferForm.fromPartnerCode}
                  onChange={(fromPartnerCode) => setTransferForm((value) => ({ ...value, fromPartnerCode }))}
                  options={partners.map((item) => ({ value: item.code, label: `${item.code} - ${item.name}` }))}
                  required
                />
                {transferForm.fromPartnerCode && (() => {
                  const balance = rows.find((row) => row.partnerCode === transferForm.fromPartnerCode)?.balance;
                  return balance === undefined ? null : (
                    <span className={`mt-1 block font-normal ${balance > 0 ? "text-slate-500" : "text-amber-700"}`}>
                      Số dư công nợ đang xem: {balance > 0 ? `phải trả ${money(balance)} đ` : balance < 0 ? `phải thu ${money(-balance)} đ` : "0 đ"}
                    </span>
                  );
                })()}
              </div>
              <div className="col-span-2 text-xs font-bold text-slate-600">
                Sang đối tác (B — tăng phải trả) *
                <PartnerPicker
                  className="mt-1"
                  value={transferForm.toPartnerCode}
                  onChange={(toPartnerCode) => setTransferForm((value) => ({ ...value, toPartnerCode }))}
                  options={partners.filter((item) => item.code !== transferForm.fromPartnerCode).map((item) => ({ value: item.code, label: `${item.code} - ${item.name}` }))}
                  required
                  canCreate={canCreatePartner}
                  defaultPartnerType="SUPPLIER"
                  onCreated={(partner) => {
                    setPartners((current) => [...current, partner]);
                    setTransferForm((value) => ({ ...value, toPartnerCode: partner.code }));
                  }}
                />
              </div>
              <label className="text-xs font-bold text-slate-600 block">
                Cửa hàng *
                <select
                  value={transferForm.branchCode}
                  onChange={(event) => setTransferForm((value) => ({ ...value, branchCode: event.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-blue-500"
                  required
                >
                  <option value="">-- Chọn cửa hàng --</option>
                  {visibleStoreOptions(user).map((option) => (
                    <option key={option.code} value={option.code}>{option.label}</option>
                  ))}
                </select>
              </label>
              <label className="text-xs font-bold text-slate-600 block">
                Số tiền chuyển *
                <MoneyInput
                  value={transferForm.amount}
                  onChange={(amount) => setTransferForm((value) => ({ ...value, amount }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-right outline-none focus:border-blue-500"
                  ariaLabel="Số tiền chuyển"
                />
              </label>
              <div className="flex flex-col text-xs font-bold text-slate-600">
                <span>Ngày chứng từ *</span>
                <DateInput value={transferForm.documentDate} onChange={(documentDate) => setTransferForm((value) => ({ ...value, documentDate }))} className="mt-1" required ariaLabel="Ngày chuyển công nợ" />
              </div>
              <div className="flex flex-col text-xs font-bold text-slate-600">
                <span>Hạn trả B</span>
                <DateInput value={transferForm.dueDate} onChange={(dueDate) => setTransferForm((value) => ({ ...value, dueDate }))} className="mt-1" ariaLabel="Hạn trả đối tác nhận" />
              </div>
              <label className="col-span-2 text-xs font-bold text-slate-600 block">
                Diễn giải
                <input
                  value={transferForm.description}
                  onChange={(event) => setTransferForm((value) => ({ ...value, description: event.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500"
                  placeholder="VD: NCC A chỉ định thanh toán cho NCC B theo biên bản 3 bên"
                />
              </label>
              {transferError && (
                <p className="col-span-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-semibold text-rose-700">{transferError}</p>
              )}
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-200 p-4">
              <button type="button" onClick={() => setTransferOpen(false)} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-bold text-slate-600 hover:bg-slate-50">
                Đóng
              </button>
              <button type="submit" disabled={transferSaving} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-bold text-white hover:bg-blue-700 disabled:opacity-60">
                {transferSaving ? "Đang lập..." : "Lập phiếu chuyển"}
              </button>
            </div>
          </form>
        </div>
      )}

      <ConfirmDeleteDialog
        open={Boolean(deletingDebt)}
        title={`Xoá khoản công nợ ${deletingDebt?.code || ""}?`}
        description={deletingDebt ? `${deletingDebt.description} · ${money(Math.abs(deletingDebt.amount))} đ` : undefined}
        submitting={deleting}
        error={deleteError}
        onCancel={() => {
          setDeletingDebt(null);
          setDeleteError(null);
        }}
        onConfirm={confirmDeleteDebt}
      />

      <ConfirmDeleteDialog
        open={Boolean(deletingGroup)}
        title={`Xoá cả phiếu công nợ ${deletingGroup?.groupCode || ""}?`}
        description={deletingGroup ? `${deletingGroup.rows.length} dòng hạng mục · ${money(deletingGroup.rows.reduce((sum, row) => sum + Math.abs(row.amount), 0))} đ sẽ cùng chuyển vào Thùng rác.` : undefined}
        submitting={deleting}
        error={deleteError}
        onCancel={() => {
          setDeletingGroup(null);
          setDeleteError(null);
        }}
        onConfirm={confirmDeleteGroup}
      />
    </div>
  );
}
