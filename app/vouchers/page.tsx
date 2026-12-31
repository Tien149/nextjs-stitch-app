"use client";

import DepartmentSelect from "@/components/DepartmentSelect";
import { controlLabel, controlOfItem } from "@/lib/department-control";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatPeriodCount } from "@/lib/period-count";
import { useRouter } from "next/navigation";
import { DateInput, MonthInput } from "@/components/DateInput";
import { ModuleFrame } from "@/components/ModuleFrame";
import { ImportLauncher } from "@/components/ImportLauncher";
import { ConfirmDeleteDialog, RowActions } from "@/components/RowActions";
import { storeLabel, updateDynamicBranches } from "@/lib/branch-labels";
import { branchCodeFromInternalPartner } from "@/lib/cost-reallocation";
import { appMenuItems, canAccessMenu, canEditPastVoucher, canPerformAction, canPerformMenuAction, isCashierSubject, type DemoSession, SESSION_KEY } from "@/lib/auth-demo";
import { vnToday } from "@/lib/date-range";
import { ADVANCE_RECEIVABLE_ACTION, DEBT_COLLECTION_PURPOSE, PARTNER_COLLECTION_ACTION, PARTNER_COLLECTION_PURPOSE, isPartnerAllowedForVoucher, isSameCalendarDay, isUndeclaredPartnerName, normalizeCashflowCategoryType, PAYMENT_PURPOSES, PREPAID_ALLOCATION_ACTION, RECEIPT_PURPOSES, UNDECLARED_PARTNER_NAME, voucherEditWindowError, voucherPartnerRequirement } from "@/lib/voucher-rules";
import { filterMoneySources, firstMoneySourceCode, isMoneySourceAllowed, moneySourceDebugLabel, moneySourceDisplayName, moneySourceMatchesBranch, normalizeMoneySourceGroup, summaryMoneySourceGroups } from "@/lib/money-sources";
import CopyableText from "@/components/CopyableText";
import StickyFilterBar from "@/components/StickyFilterBar";
import { shiftLabel, WORK_SHIFTS } from "@/lib/shifts";
import { type VoucherDocumentChannel, voucherChannelLabel, voucherTypeLabel } from "@/lib/voucher-channel";
import { depositCategoryDirection } from "@/lib/bank-statement-category";
import { PartnerPicker } from "@/components/PartnerPicker";
import { SearchableSelect } from "@/components/SearchableSelect";
import { MoneyInput } from "@/components/MoneyInput";
import { exportRowsToExcel } from "@/lib/export-table-excel";
import { statValueTextClass } from "@/components/reports/report-ui";
import { money as formatVndMoney } from "@/lib/format-number";
import { DocLink } from "@/components/DocLink";
import { focusRowClass, readDocFocus, scrollToDoc } from "@/lib/doc-focus";

const MAX_BULK_SELECTION = 100;

type Voucher = {
  id: string;
  code: string;
  voucherType: string;
  voucherDate: string;
  partnerCode: string | null;
  partnerName: string;
  branchCode: string;
  documentChannel: VoucherDocumentChannel;
  businessEffect: string;
  sourceScope: string;
  sourceDocumentCode: string | null;
  moneySourceCode: string;
  categoryCode: string | null;
  pnlItemCode: string | null;
  departmentCode?: string | null;
  amount: number;
  description: string;
  status: string;
  shift: string | null;
  depositAction: string | null;
  depositCode: string | null;
  debtAction: string | null;
  debtReference: string | null;
  receivablePartnerCode?: string | null;
  receivablePartnerName?: string | null;
  /** Chi trả trước: số kỳ và kỳ bắt đầu của lịch phân bổ sinh từ phiếu (mã PB-<mã phiếu>). */
  allocationMonths?: number | null;
  allocationStartPeriod?: string | null;
  recipientName?: string | null;
  partnerAllocations?: Array<{ id: string; partnerCode: string; partnerName: string; amount: number; debtReference: string | null; note?: string | null }>;
  updatedAt: string;
};

type VoucherTypeFilter = "ALL" | "RECEIPT" | "PAYMENT";

type VoucherFilters = {
  startDate: string;
  endDate: string;
  voucherType: VoucherTypeFilter;
  /** Mã nguồn tiền (quỹ tiền mặt / tài khoản ngân hàng); rỗng nghĩa là xem tất cả nguồn. */
  moneySourceCode: string;
  /** Khoản mục thu/chi; rỗng nghĩa là gộp mọi khoản mục. */
  categoryCode: string;
  /** Chỉ hiện phiếu chưa có Khoản mục thu/chi — dòng "Chưa phân loại" trên báo cáo link về đây. */
  missingCategory?: boolean;
  /** Chỉ hiện phiếu của một đối tác — bảng "Chi theo đối tác" trên báo cáo link về đây. */
  partnerCode?: string;
  /** Gõ tên hoặc mã đối tác (khớp một phần, cả đối tác trên phiếu phân bổ nhiều đối tác). */
  partnerSearch?: string;
  /** Gõ một phần nội dung / số chứng từ (khách 21/10/2026). */
  contentSearch?: string;
};

type VoucherListSummary = {
  totalReceipts: number;
  totalPayments: number;
  pendingCount: number;
  totalCount: number;
};

type VoucherListPagination = {
  page: number;
  pageSize: number;
  totalPages: number;
  totalCount: number;
};

type VoucherListResponse = {
  rows: Voucher[];
  summary: VoucherListSummary;
  pagination: VoucherListPagination;
  /** true = tài khoản không có quyền view_all/approve, chỉ đang thấy phiếu do chính mình lập. */
  restrictedToOwn?: boolean;
};

type BulkActionKind = "APPROVE" | "UNAPPROVE" | "DELETE";

type BulkActionDialogState = {
  kind: BulkActionKind;
  ids: string[];
  requiresReason: boolean;
};

type MasterDataOption = {
  id: string;
  controlDepartment?: string | null;
  controlGroup?: string | null;
  type: string;
  code: string;
  name: string;
  group: string | null;
  branch: string | null;
  partnerType?: string | null;
  partnerGroup?: string | null;
  status?: string;
  summarySourceName?: string | null;
  /** PNL_ITEM: mã nhóm cha. */
  subGroup?: string | null;
};

const fallbackVoucherCategories: MasterDataOption[] = [
  { id: "fallback-rev-food", type: "REVENUE_EXPENSE_CATEGORY", code: "REV_FOOD", name: "Doanh thu am thuc", group: "RECEIPT", branch: null },
  { id: "fallback-rev-other", type: "REVENUE_EXPENSE_CATEGORY", code: "REV_OTHER", name: "Doanh thu khac", group: "RECEIPT", branch: null },
  { id: "fallback-exp-rent", type: "REVENUE_EXPENSE_CATEGORY", code: "EXP_RENT", name: "Chi phi thue mat bang", group: "PAYMENT", branch: null },
  { id: "fallback-exp-salary", type: "REVENUE_EXPENSE_CATEGORY", code: "EXP_SALARY", name: "Chi phi luong nhan vien", group: "PAYMENT", branch: null },
  { id: "fallback-exp-marketing", type: "REVENUE_EXPENSE_CATEGORY", code: "EXP_MARKETING", name: "Chi phi Marketing", group: "PAYMENT", branch: null },
  { id: "fallback-exp-other", type: "REVENUE_EXPENSE_CATEGORY", code: "EXP_OTHER", name: "Chi phi khac", group: "PAYMENT", branch: null },
];

/** Giá trị riêng của ô chọn đối tác cho lựa chọn "để trống" — không đụng tới mã đối tác thật nào. */
const NO_PARTNER_OPTION = "__NO_PARTNER__";

const emptyForm = {
  voucherType: "RECEIPT",
  // Ngày theo giờ VN: toISOString() trước 7h sáng ra ngày hôm qua.
  voucherDate: vnToday(),
  shift: "MORNING",
  depositAction: "",
  depositCode: "",
  debtAction: "",
  debtReference: "",
  receivablePartnerCode: "",
  allocationMonths: "",
  allocationStartPeriod: "",
  partnerCode: "",
  partnerName: "Khách hàng mua lẻ",
  branchCode: "HCM",
  moneySourceCode: "CASH_HCM",
  categoryCode: "",
  pnlItemCode: "",
  departmentCode: "",
  // Không đặt sẵn số tiền: giá trị mẫu bị bỏ quên sẽ tạo ra phiếu thu/chi sai số tiền
  // mà mọi lớp kiểm tra đều cho qua, vì nó vẫn là một số hợp lệ.
  amount: "",
  description: "Thu tiền bán hàng hàng ngày / thanh toán đối tác",
};

const initialVoucherFilters: VoucherFilters = {
  startDate: "",
  endDate: "",
  voucherType: "ALL",
  moneySourceCode: "",
  categoryCode: "",
};

const emptyVoucherSummary: VoucherListSummary = {
  totalReceipts: 0,
  totalPayments: 0,
  pendingCount: 0,
  totalCount: 0,
};

const initialVoucherPagination: VoucherListPagination = {
  page: 1,
  pageSize: 50,
  totalPages: 1,
  totalCount: 0,
};

type VoucherManagementPageProps = { documentChannel?: VoucherDocumentChannel };

export function VoucherManagementPage({ documentChannel = "CASH" }: VoucherManagementPageProps) {
  const router = useRouter();
  const isBankChannel = documentChannel === "BANK";
  const moduleHref = isBankChannel ? "/bank-vouchers" : "/vouchers";
  const sourceGroups = useMemo(() => [documentChannel], [documentChannel]);
  const screenLabel = voucherChannelLabel(documentChannel);
  const [user, setUser] = useState<DemoSession | null>(null);
  const [vouchers, setVouchers] = useState<Voucher[]>([]);
  const [filterDraft, setFilterDraft] = useState<VoucherFilters>(initialVoucherFilters);
  const [appliedFilters, setAppliedFilters] = useState<VoucherFilters>(initialVoucherFilters);
  const [voucherSummary, setVoucherSummary] = useState<VoucherListSummary>(emptyVoucherSummary);
  const [voucherPagination, setVoucherPagination] = useState<VoucherListPagination>(initialVoucherPagination);
  const [listLoading, setListLoading] = useState(false);
  const [restrictedToOwn, setRestrictedToOwn] = useState(false);
  const [listError, setListError] = useState("");
  const [branchCode, setBranchCode] = useState("ALL");
  const [form, setForm] = useState(emptyForm);
  const [message, setMessage] = useState("");
  const [messageType, setMessageType] = useState<"success" | "error">("success");
  const [loading, setLoading] = useState(true);
  /** Chứng từ đang sửa; null nghĩa là biểu mẫu đang ở chế độ tạo mới. */
  const [editingVoucher, setEditingVoucher] = useState<Voucher | null>(null);
  const [deletingVoucher, setDeletingVoucher] = useState<Voucher | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pastEditDialogOpen, setPastEditDialogOpen] = useState(false);
  const [pastEditReason, setPastEditReason] = useState("");
  const [pastEditError, setPastEditError] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  /** Phiếu được trỏ tới từ link chứng từ: tô sáng + cuộn tới. */
  const [focusCode, setFocusCode] = useState("");
  const [bulkRunning, setBulkRunning] = useState(false);
  const [bulkDialog, setBulkDialog] = useState<BulkActionDialogState | null>(null);
  const [bulkReason, setBulkReason] = useState("");
  const [bulkDialogError, setBulkDialogError] = useState("");
  const [moneySources, setMoneySources] = useState<MasterDataOption[]>([]);
  const [moneySourcesLoading, setMoneySourcesLoading] = useState(false);
  const [moneySourcesError, setMoneySourcesError] = useState("");
  /** Nguồn tiền dùng cho bộ lọc danh sách: tải theo mọi cửa hàng được phép nên độc lập với cửa hàng trên biểu mẫu. */
  const [filterableMoneySources, setFilterableMoneySources] = useState<MasterDataOption[]>([]);
  const [formBranches, setFormBranches] = useState<MasterDataOption[]>([]);
  const [categories, setCategories] = useState<MasterDataOption[]>([]);
  const [pnlItems, setPnlItems] = useState<MasterDataOption[]>([]);
  const [pnlGroups, setPnlGroups] = useState<MasterDataOption[]>([]);
  const [partners, setPartners] = useState<MasterDataOption[]>([]);
  const [isExporting, setIsExporting] = useState(false);
  const moneySourceRequestRef = useRef(0);
  const selectAllRef = useRef<HTMLInputElement>(null);

  const loadVouchers = useCallback(async (branch: string, filters: VoucherFilters, requestedPage = 1) => {
    setListLoading(true);
    setListError("");
    try {
      const query = new URLSearchParams({
        branchCode: branch,
        channel: documentChannel,
        voucherType: filters.voucherType,
        page: String(requestedPage),
        pageSize: String(initialVoucherPagination.pageSize),
      });
      if (filters.startDate) query.set("startDate", filters.startDate);
      if (filters.endDate) query.set("endDate", filters.endDate);
      if (filters.moneySourceCode) query.set("moneySourceCode", filters.moneySourceCode);
      if (filters.categoryCode) query.set("categoryCode", filters.categoryCode);
      if (filters.missingCategory) query.set("missingCategory", "1");
      if (filters.partnerCode) query.set("partnerCode", filters.partnerCode);
      if (filters.partnerSearch?.trim()) query.set("partnerSearch", filters.partnerSearch.trim());
      if (filters.contentSearch?.trim()) query.set("contentSearch", filters.contentSearch.trim());

      const response = await fetch(`/api/vouchers?${query.toString()}`);
      const payload = await response.json().catch(() => null) as VoucherListResponse | { error?: string } | null;
      if (!response.ok || !payload || !("rows" in payload)) {
        throw new Error(payload && "error" in payload ? payload.error || "Không tải được danh sách chứng từ" : "Không tải được danh sách chứng từ");
      }
      setVouchers(payload.rows);
      setVoucherSummary(payload.summary);
      setVoucherPagination(payload.pagination);
      setRestrictedToOwn(Boolean(payload.restrictedToOwn));
      // Không giữ lựa chọn cũ sau khi đổi trang, đổi bộ lọc hoặc tải lại danh sách.
      setSelectedIds([]);
    } catch (error) {
      setListError(error instanceof Error ? error.message : "Không tải được danh sách chứng từ");
    } finally {
      setListLoading(false);
    }
  }, [documentChannel]);

  /**
   * Danh sách chứng từ phân trang phía máy chủ nên nút xuất phải quét hết các trang của đúng
   * bộ lọc đang áp dụng; xuất theo bảng thì chỉ được số phiếu của trang đang xem.
   */
  const exportVouchers = async () => {
    if (voucherPagination.totalCount === 0) return void window.alert("Không có chứng từ nào để xuất.");
    setIsExporting(true);
    try {
      const collected: Voucher[] = [];
      const pageSize = 100;
      const lastPage = Math.max(1, Math.ceil(voucherPagination.totalCount / pageSize));
      for (let current = 1; current <= lastPage; current += 1) {
        const query = new URLSearchParams({
          branchCode,
          channel: documentChannel,
          voucherType: appliedFilters.voucherType,
          page: String(current),
          pageSize: String(pageSize),
        });
        if (appliedFilters.startDate) query.set("startDate", appliedFilters.startDate);
        if (appliedFilters.endDate) query.set("endDate", appliedFilters.endDate);
        if (appliedFilters.moneySourceCode) query.set("moneySourceCode", appliedFilters.moneySourceCode);
        if (appliedFilters.categoryCode) query.set("categoryCode", appliedFilters.categoryCode);
        if (appliedFilters.missingCategory) query.set("missingCategory", "1");
        if (appliedFilters.partnerCode) query.set("partnerCode", appliedFilters.partnerCode);
        if (appliedFilters.partnerSearch?.trim()) query.set("partnerSearch", appliedFilters.partnerSearch.trim());
        if (appliedFilters.contentSearch?.trim()) query.set("contentSearch", appliedFilters.contentSearch.trim());
        const response = await fetch(`/api/vouchers?${query.toString()}`);
        const payload = await response.json().catch(() => null) as VoucherListResponse | { error?: string } | null;
        if (!response.ok || !payload || !("rows" in payload)) {
          throw new Error(payload && "error" in payload ? payload.error || "Không tải được chứng từ để xuất" : "Không tải được chứng từ để xuất");
        }
        collected.push(...payload.rows);
      }
      await exportRowsToExcel(
        collected.map((voucher) => ({
          "Mã chứng từ": voucher.code,
          "Ngày chứng từ": new Date(voucher.voucherDate).toLocaleDateString("vi-VN"),
          "Loại": voucher.voucherType === "RECEIPT" ? "Phiếu thu" : "Phiếu chi",
          "Cửa hàng": storeLabel(voucher.branchCode),
          "Đối tác": voucher.partnerCode || "",
          "Người nhận/nộp": voucher.recipientName || "",
          "Nguồn tiền": voucher.moneySourceCode,
          "Khoản mục thu/chi": voucher.categoryCode || "",
          "Hạng mục P&L": voucher.pnlItemCode || "",
          "Bộ phận": voucherDepartment(voucher),
          "Số tiền": voucher.amount,
          "Diễn giải": voucher.description,
          "Ca": voucher.shift || "",
          "Chứng từ nguồn": voucher.sourceDocumentCode || "",
          "Trạng thái": voucher.status,
          "Cập nhật": new Date(voucher.updatedAt).toLocaleString("vi-VN"),
        })),
        { fileName: "chung_tu_thu_chi", sheetName: "Chung tu" },
      );
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "Không xuất được file Excel");
    } finally {
      setIsExporting(false);
    }
  };

  const loadMasterData = useCallback(async (session: DemoSession, initialBranch: string) => {
    const rawSession = localStorage.getItem(SESSION_KEY);
    const headers: Record<string, string> = rawSession ? { "x-demo-session": encodeURIComponent(rawSession) } : {};
    const [branchResponse, categoryResponse, pnlItemResponse, partnerResponse, moneySourceResponse] = await Promise.all([
      fetch("/api/master-data?type=BRANCH&status=ACTIVE", { headers }),
      fetch("/api/master-data?type=REVENUE_EXPENSE_CATEGORY&status=ACTIVE", { headers }),
      fetch("/api/master-data?type=PNL_ITEM", { headers }),
      fetch("/api/master-data?type=PARTNER&status=ACTIVE", { headers }),
      fetch("/api/master-data?type=MONEY_SOURCE", { headers }),
    ]);
    // Nhóm Thu nhập khác chưa có hạng mục con: phiếu thu chọn thẳng nhóm (vd. OTHER_IN_VAT).
    void fetch("/api/master-data?type=PNL_GROUP&status=ACTIVE", { headers })
      .then((response) => (response.ok ? response.json() : []))
      .then((groups: MasterDataOption[]) => setPnlGroups(groups));
    if (branchResponse.ok) {
      const branchItems = (await branchResponse.json()) as MasterDataOption[];
      const allowedBranches = session.allowedBranches?.length ? session.allowedBranches : ["ALL"];
      const visibleBranches = allowedBranches.includes("ALL")
        ? branchItems
        : branchItems.filter((branch) => allowedBranches.includes(branch.code));
      updateDynamicBranches(visibleBranches.map((branch) => ({ code: branch.code, name: branch.name })));
      setFormBranches(visibleBranches);
      setForm((current) => {
        const preferredBranch = initialBranch !== "ALL" ? initialBranch : current.branchCode;
        const nextBranch = visibleBranches.some((branch) => branch.code === preferredBranch)
          ? preferredBranch
          : visibleBranches[0]?.code || "";
        return nextBranch === current.branchCode
          ? current
          : { ...current, branchCode: nextBranch, moneySourceCode: "" };
      });
    }
    if (categoryResponse.ok) {
      setCategories((await categoryResponse.json()) as MasterDataOption[]);
    }
    if (pnlItemResponse.ok) {
      setPnlItems((await pnlItemResponse.json()) as MasterDataOption[]);
    }
    if (partnerResponse.ok) {
      setPartners((await partnerResponse.json()) as MasterDataOption[]);
    }
    if (moneySourceResponse.ok) {
      setFilterableMoneySources((await moneySourceResponse.json()) as MasterDataOption[]);
    }
  }, []);

  const loadMoneySources = useCallback(async (selectedBranch: string) => {
    const branch = selectedBranch.trim().toUpperCase();
    const requestId = ++moneySourceRequestRef.current;
    if (!branch || branch === "ALL") {
      setMoneySources([]);
      setMoneySourcesError("");
      setMoneySourcesLoading(false);
      return;
    }

    setMoneySourcesLoading(true);
    setMoneySourcesError("");
    try {
      const rawSession = localStorage.getItem(SESSION_KEY);
      const headers: Record<string, string> = rawSession ? { "x-demo-session": encodeURIComponent(rawSession) } : {};
      const response = await fetch(`/api/master-data?type=MONEY_SOURCE&branchCode=${encodeURIComponent(branch)}`, { headers });
      const payload = await response.json().catch(() => null) as MasterDataOption[] | { error?: string } | null;
      if (requestId !== moneySourceRequestRef.current) return;
      if (!response.ok || !Array.isArray(payload)) {
        const error = payload && !Array.isArray(payload) ? payload.error : null;
        throw new Error(error || "Không tải được nguồn tiền của cửa hàng đã chọn");
      }

      setMoneySources(payload);
      setForm((current) => {
        if (current.branchCode.trim().toUpperCase() !== branch) return current;
        const keepsActiveSource = isMoneySourceAllowed(payload, current.moneySourceCode, branch, sourceGroups);
        const keepsHistoricalSource = Boolean(
          editingVoucher
          && editingVoucher.moneySourceCode === current.moneySourceCode
          && payload.some((source) => source.code === current.moneySourceCode),
        );
        return {
          ...current,
          moneySourceCode: keepsActiveSource || keepsHistoricalSource
            ? current.moneySourceCode
            : firstMoneySourceCode(payload, branch, sourceGroups),
        };
      });
    } catch (error) {
      if (requestId !== moneySourceRequestRef.current) return;
      setMoneySources([]);
      setForm((current) => current.branchCode.trim().toUpperCase() === branch
        ? { ...current, moneySourceCode: "" }
        : current);
      setMoneySourcesError(error instanceof Error ? error.message : "Không tải được nguồn tiền của cửa hàng đã chọn");
    } finally {
      if (requestId === moneySourceRequestRef.current) setMoneySourcesLoading(false);
    }
  }, [editingVoucher, sourceGroups]);

  useEffect(() => {
    const raw = localStorage.getItem(SESSION_KEY);
    const menu = appMenuItems.find((item) => item.href === moduleHref);
    if (!raw) {
      router.push(`/login?next=${moduleHref}`);
      return;
    }
    const session = JSON.parse(raw) as DemoSession;
    if (!menu || !canAccessMenu(session.role, menu)) {
      router.push("/");
      return;
    }

    let initialBranch = "ALL";
    if (session.allowedBranches?.length === 1 && !session.allowedBranches.includes("ALL")) {
      initialBranch = session.allowedBranches[0];
    } else {
      initialBranch = localStorage.getItem("global_branch_code") || "ALL";
    }

    // Link từ dòng "Chưa phân loại" trên báo cáo mang sẵn bộ lọc trong URL.
    const urlParams = new URLSearchParams(window.location.search);
    // Link từ báo cáo mang theo cửa hàng đang xem; ưu tiên hơn cửa hàng ghi nhớ trong máy
    // để danh sách mở ra khớp đúng con số trên báo cáo (chỉ nhận khi tài khoản có quyền).
    const urlBranch = (urlParams.get("branchCode") || "").toUpperCase();
    if (urlBranch) {
      const allowed = session.allowedBranches || [];
      if (urlBranch === "ALL" ? (!allowed.length || allowed.includes("ALL")) : (!allowed.length || allowed.includes("ALL") || allowed.includes(urlBranch))) {
        initialBranch = urlBranch;
      }
    }
    const urlType = (urlParams.get("voucherType") || "").toUpperCase();
    const urlPartner = (urlParams.get("partnerCode") || "").trim();
    // Link chứng từ từ màn khác (/open/<mã> → ?code=&date=&branch=): lọc đúng số phiếu, ngày phiếu.
    const docFocus = readDocFocus();
    if (docFocus?.branch) {
      const allowed = session.allowedBranches || [];
      if (!allowed.length || allowed.includes("ALL") || allowed.includes(docFocus.branch)) initialBranch = docFocus.branch;
    }
    const hasUrlFilters = urlParams.get("missingCategory") === "1" || Boolean(urlPartner) || Boolean(docFocus);
    const urlFilters: VoucherFilters = hasUrlFilters
      ? {
          startDate: docFocus?.date || urlParams.get("from") || "",
          endDate: docFocus?.date || urlParams.get("to") || "",
          ...(docFocus ? { contentSearch: docFocus.code } : {}),
          voucherType: ["RECEIPT", "PAYMENT"].includes(urlType) ? (urlType as VoucherTypeFilter) : "ALL",
          moneySourceCode: "",
          categoryCode: "",
          missingCategory: urlParams.get("missingCategory") === "1",
          partnerCode: urlPartner,
        }
      : initialVoucherFilters;

    window.setTimeout(() => {
      setUser(session);
      setBranchCode(initialBranch);
      setLoading(false);
      if (hasUrlFilters) {
        setFilterDraft(urlFilters);
        setAppliedFilters(urlFilters);
      }
      if (docFocus) {
        setFocusCode(docFocus.code);
        scrollToDoc(docFocus.code);
      }
      void loadVouchers(initialBranch, urlFilters, 1);
      void loadMasterData(session, initialBranch);
    }, 0);
  }, [router, loadVouchers, loadMasterData, moduleHref]);

  useEffect(() => {
    window.setTimeout(() => {
      setForm((current) => {
        if (branchCode === "ALL" || current.branchCode === branchCode) return current;
        return { ...current, branchCode, moneySourceCode: "" };
      });
    }, 0);
  }, [branchCode]);

  useEffect(() => {
    if (!user || !form.branchCode) return;
    const timer = window.setTimeout(() => void loadMoneySources(form.branchCode), 0);
    return () => window.clearTimeout(timer);
  }, [user, form.branchCode, loadMoneySources]);

  /** Nguồn tiền đưa vào ô lọc: khớp cửa hàng đang xem và đúng kênh (tiền mặt / ngân hàng).
      Không loại nguồn đã ngừng vì chứng từ cũ của nguồn đó vẫn cần tra lại được. */
  const moneySourceFilterOptions = useMemo(() => (
    filterableMoneySources
      .filter((source) => moneySourceMatchesBranch(source, branchCode)
        && (sourceGroups as string[]).includes(normalizeMoneySourceGroup(source.group)))
      .sort((a, b) => moneySourceDisplayName(a).localeCompare(moneySourceDisplayName(b), "vi"))
  ), [filterableMoneySources, branchCode, sourceGroups]);

  /** Nhóm "Nguồn tiền tổng": chọn một dòng là lọc được cả cụm nguồn chi tiết cùng tài khoản. */
  const moneySourceSummaryGroups = useMemo(
    () => summaryMoneySourceGroups(moneySourceFilterOptions),
    [moneySourceFilterOptions],
  );

  const handleBranchChange = (code: string) => {
    setBranchCode(code);
    // Nguồn tiền đang lọc có thể không thuộc cửa hàng mới -> bỏ lọc nguồn để tránh danh sách rỗng khó hiểu.
    const nextFilters = { ...appliedFilters, moneySourceCode: "" };
    setFilterDraft((current) => ({ ...current, moneySourceCode: "" }));
    setAppliedFilters(nextFilters);
    void loadVouchers(code, nextFilters, 1);
  };

  const applyVoucherFilters = (event: React.FormEvent) => {
    event.preventDefault();
    if (filterDraft.startDate && filterDraft.endDate && filterDraft.startDate > filterDraft.endDate) {
      setListError("Từ ngày không được lớn hơn đến ngày.");
      return;
    }
    const nextFilters = { ...filterDraft };
    setAppliedFilters(nextFilters);
    void loadVouchers(branchCode, nextFilters, 1);
  };

  const resetVoucherFilters = () => {
    const nextFilters = { ...initialVoucherFilters };
    setFilterDraft(nextFilters);
    setAppliedFilters(nextFilters);
    if (appliedFilters.missingCategory || appliedFilters.partnerCode) window.history.replaceState(null, "", moduleHref);
    void loadVouchers(branchCode, nextFilters, 1);
  };

  const changeVoucherPage = (page: number) => {
    if (listLoading || page < 1 || page > voucherPagination.totalPages || page === voucherPagination.page) return;
    void loadVouchers(branchCode, appliedFilters, page);
  };

  const canCreate = user ? canPerformAction(user, "create") : false;
  const canApprove = user ? canPerformMenuAction(user, moduleHref, "approve") : false;
  // Nút "+" tạo nhanh đối tác đi qua API danh mục nên cần đúng quyền cấu hình danh mục.
  const canCreatePartner = user ? canPerformMenuAction(user, "/settings", "config") : false;

  // Phiếu chi đại diện: một người nhận đi trả cho nhiều đối tác trên cùng một phiếu.
  const [multiPartnerMode, setMultiPartnerMode] = useState(false);
  const [recipientName, setRecipientName] = useState("");
  const [allocationDraft, setAllocationDraft] = useState<Array<{ key: number; partnerCode: string; amount: string; debtReference: string; partnerName?: string; note?: string | null }>>([
    { key: 1, partnerCode: "", amount: "", debtReference: "" },
  ]);
  const allocationTotal = allocationDraft.reduce((sum, line) => sum + (Number(line.amount) || 0), 0);
  const receiptPurposeHint = (RECEIPT_PURPOSES.find((purpose) => purpose.id === form.depositAction) || RECEIPT_PURPOSES[0]).hint;
  const canUseMultiPartner = form.voucherType === "PAYMENT" && !editingVoucher;
  // Sửa phiếu thì kiểu một / nhiều đối tác theo đúng phiếu đã lập, không đổi qua lại.
  const isMultiPartnerActive = editingVoucher
    ? (editingVoucher.partnerAllocations?.length || 0) > 0
    : multiPartnerMode && canUseMultiPartner;
  const paymentPurposeHint = (PAYMENT_PURPOSES.find((purpose) => purpose.id === form.debtAction) || PAYMENT_PURPOSES[0]).hint;
  /** Thu lại công nợ: gạch thẳng vào một khoản phải thu (khoản chi hộ, khách còn nợ). */
  const isDebtCollection = form.voucherType === "RECEIPT" && form.depositAction === DEBT_COLLECTION_PURPOSE;
  /** Thu lại tiền chi hộ theo đối tác: không cần mã nợ, hệ thống tự gạch khoản phải thu đang mở của đối tác. */
  const isPartnerCollection = form.voucherType === "RECEIPT" && form.depositAction === PARTNER_COLLECTION_PURPOSE;
  /** Chi hộ: phiếu treo phải thu của đối tác khác, không vào chi phí và không có hạng mục P&L. */
  const isAdvanceReceivable = form.voucherType === "PAYMENT" && form.debtAction === ADVANCE_RECEIVABLE_ACTION;
  /** Chi trả trước: phiếu treo 242 và tự sinh lịch phân bổ, không vào chi phí ngay trong kỳ chi. */
  const isPrepaidAllocation = form.voucherType === "PAYMENT" && form.debtAction === PREPAID_ALLOCATION_ACTION;
  /**
   * Hạng mục P&L chọn được theo loại phiếu — phải khớp VOUCHER_PNL_GROUPS ở app/api/vouchers,
   * nếu không người dùng chọn được thứ mà máy chủ từ chối lúc lưu.
   */
  const voucherPnlGroups = form.voucherType === "RECEIPT" ? ["OTHER_INCOME"] : ["OPEX", "COGS", "OTHER_EXPENSE"];
  const canDelete = user ? canPerformMenuAction(user, moduleHref, "delete") : false;
  /** Quyền sửa/bỏ duyệt chứng từ đã qua ngày (mặc định Admin và Kế toán tổng hợp). */
  const canEditPast = canEditPastVoucher(user);
  /** Thu ngân lập phiếu mới chỉ theo ngày hôm nay (khách 23/10/2026); sửa phiếu vẫn theo luật cửa sổ sửa. */
  const cashierTodayOnly = Boolean(user && isCashierSubject(user)) && !editingVoucher;
  const money = (value: number) => formatVndMoney(value);
  const categoryName = (code: string | null) => {
    if (!code) return "Chưa gán khoản mục";
    const source = categories.length > 0 ? categories : fallbackVoucherCategories;
    return source.find((item) => item.code === code)?.name || code;
  };
  const pnlItemName = (code: string | null) => {
    if (!code) return null;
    return pnlItems.find((item) => item.code === code)?.name || pnlGroups.find((group) => group.code === code)?.name || code;
  };
  const normalizedCategoryOptions = useMemo(() => {
    const source = categories.length > 0 ? categories : fallbackVoucherCategories;
    return source.map((category) => ({
      ...category,
      group: normalizeCashflowCategoryType(category.group),
    }));
  }, [categories]);
  const categoryOptionsForType = useCallback(
    (voucherType: string) =>
      normalizedCategoryOptions.filter((category) => {
        return normalizeCashflowCategoryType(category.group) === voucherType;
      }),
    [normalizedCategoryOptions],
  );
  const voucherCategoryOptions = useMemo(
    () => categoryOptionsForType(form.voucherType),
    [categoryOptionsForType, form.voucherType],
  );

  /** Khoản mục đưa vào ô lọc: bám theo Thu/Chi đang chọn để không hiện khoản mục ngược loại. */
  const categoryFilterOptions = useMemo(() => {
    const source = filterDraft.voucherType === "ALL"
      ? normalizedCategoryOptions
      : categoryOptionsForType(filterDraft.voucherType);
    return [...source].sort((a, b) => a.name.localeCompare(b.name, "vi"));
  }, [categoryOptionsForType, filterDraft.voucherType, normalizedCategoryOptions]);
  const partnerOptions = useMemo(() => {
    const availablePartners = partners.filter((partner) => {
      if (partner.status && partner.status !== "ACTIVE") return false;
      if (!partner.branch || partner.branch === "ALL") return true;
      return partner.branch === form.branchCode;
    }).filter((partner) => isPartnerAllowedForVoucher({
      voucherType: form.voucherType,
      categoryCode: form.categoryCode,
      isBankChannel,
      partnerType: partner.partnerType || partner.group,
    }));
    const retailOption = { id: "retail-customer", type: "PARTNER", code: "", name: "Khách hàng mua lẻ", group: "CUSTOMER", branch: null };
    return form.voucherType === "RECEIPT" ? [
      retailOption,
      ...availablePartners,
    ] : [
      ...availablePartners,
    ];
  }, [form.branchCode, form.categoryCode, form.voucherType, isBankChannel, partners]);

  // Người trả lại tiền chi hộ có thể là khách, nhà cung cấp hay nhân viên nên không lọc
  // theo chiều thu/chi như ô đối tác chính; chỉ giới hạn theo cửa hàng của phiếu.
  // Gợi ý các khoản phải thu đang mở của đối tác đã chọn để khỏi phải nhớ mã công nợ.
  // Kết quả mang theo khoá đối tác/cửa hàng đã hỏi, nên đổi đối tác là danh sách cũ tự hết
  // hiệu lực mà không cần xoá state trong effect.
  const receivableLookupKey = (isDebtCollection || isPartnerCollection) && form.partnerCode ? `${form.partnerCode}|${form.branchCode || "ALL"}` : "";
  const [receivableCache, setReceivableCache] = useState<{ key: string; rows: Array<{ code: string; amount: number; description: string }> }>({ key: "", rows: [] });
  useEffect(() => {
    if (!receivableLookupKey) return;
    let cancelled = false;
    const [partnerCode, lookupBranch] = receivableLookupKey.split("|");
    const params = new URLSearchParams({ partnerCode, branchCode: lookupBranch });
    fetch(`/api/debts?${params.toString()}`)
      .then((response) => (response.ok ? response.json() : { rows: [] }))
      .then((payload: { rows?: Array<{ source?: string; code?: string; amount?: number; description?: string }> }) => {
        if (cancelled) return;
        setReceivableCache({
          key: receivableLookupKey,
          // Sổ công nợ trả số ÂM cho khoản phải thu (quy ước dấu của bảng đối chiếu), nên lọc
          // `> 0` như trước là không bao giờ thấy chip nào — kế toán tưởng chưa có khoản nợ và
          // đi gõ tay mã đối tác vào ô mã nợ (case khách 19/09/2026). Lấy trị tuyệt đối.
          rows: (payload.rows || [])
            .filter((row) => row.source === "RECEIVABLE" && Math.abs(row.amount || 0) > 0 && row.code)
            .map((row) => ({ code: row.code as string, amount: Math.abs(row.amount || 0), description: row.description || "" })),
        });
      })
      .catch(() => { if (!cancelled) setReceivableCache({ key: receivableLookupKey, rows: [] }); });
    return () => { cancelled = true; };
  }, [receivableLookupKey]);
  const openReceivables = receivableCache.key === receivableLookupKey ? receivableCache.rows : [];

  const receivablePartnerOptions = useMemo(() => partners.filter((partner) => {
    if (!partner.code) return false;
    if (partner.status && partner.status !== "ACTIVE") return false;
    if (!partner.branch || partner.branch === "ALL") return true;
    return partner.branch === form.branchCode;
  }), [form.branchCode, partners]);

  /**
   * Chứng từ đang lập có bắt buộc khai đối tác không — cùng luật với preview import sao kê.
   * Khoản phí ngân hàng, lãi tiền gửi... đưa thẳng vào P&L nên để trống được; nghiệp vụ đụng
   * sổ nợ/sổ cọc thì vẫn bắt.
   */
  const partnerRequirement = useMemo(() => voucherPartnerRequirement({
    depositAction: form.voucherType === "RECEIPT" && form.depositAction !== DEBT_COLLECTION_PURPOSE && form.depositAction !== PARTNER_COLLECTION_PURPOSE ? form.depositAction : "",
    debtAction: form.voucherType === "RECEIPT"
      ? (form.depositAction === DEBT_COLLECTION_PURPOSE ? "SETTLE" : form.depositAction === PARTNER_COLLECTION_PURPOSE ? PARTNER_COLLECTION_ACTION : "")
      : form.debtAction,
    category: voucherCategoryOptions.find((option) => option.code === form.categoryCode) || null,
  }), [form.categoryCode, form.debtAction, form.depositAction, form.voucherType, voucherCategoryOptions]);

  const partnerSelectValue = useMemo(() => {
    if (!form.partnerCode && isUndeclaredPartnerName(form.partnerName)) return NO_PARTNER_OPTION;
    const selected = partnerOptions.find((partner) =>
      (partner.code && partner.code === form.partnerCode) || partner.name === form.partnerName
    );
    return selected ? selected.id || selected.code || selected.name : "__CURRENT__";
  }, [form.partnerCode, form.partnerName, partnerOptions]);

  const applyPartnerSelection = (selectedKey: string) => {
    if (selectedKey === NO_PARTNER_OPTION) {
      setForm((current) => ({ ...current, partnerCode: "", partnerName: UNDECLARED_PARTNER_NAME }));
      return;
    }
    const selected = partnerOptions.find((partner) => (partner.id || partner.code || partner.name) === selectedKey);
    if (!selected) return;
    setForm((current) => ({
      ...current,
      partnerCode: selected.code,
      partnerName: selected.name,
    }));
  };

  useEffect(() => {
    if (editingVoucher || partnerOptions.length === 0) return;
    // Người dùng chủ động chọn "Chưa khai đối tác" thì đừng kéo họ về đối tác đầu danh sách.
    if (!form.partnerCode && isUndeclaredPartnerName(form.partnerName)) return;
    const currentPartnerStillAllowed = partnerOptions.some((partner) =>
      (partner.code && partner.code === form.partnerCode) || partner.name === form.partnerName
    );
    if (currentPartnerStillAllowed) return;
    const nextPartner = partnerOptions[0];
    window.setTimeout(() => {
      setForm((current) => ({
        ...current,
        partnerCode: nextPartner.code,
        partnerName: nextPartner.name,
      }));
    }, 0);
  }, [editingVoucher, form.partnerCode, form.partnerName, partnerOptions]);

  // Đổi sang khoản mục công nợ/tiền cọc sau khi đã chọn "Chưa khai đối tác": bỏ lựa chọn đó
  // đi để ô đối tác quay về bắt buộc, thay vì giữ một giá trị không còn nằm trong danh sách.
  useEffect(() => {
    if (!partnerRequirement) return;
    if (form.partnerCode || !isUndeclaredPartnerName(form.partnerName)) return;
    window.setTimeout(() => {
      setForm((current) => ({ ...current, partnerName: "" }));
    }, 0);
  }, [form.partnerCode, form.partnerName, partnerRequirement]);

  useEffect(() => {
    if (!form.categoryCode || voucherCategoryOptions.length === 0) return;
    if (voucherCategoryOptions.some((category) => category.code === form.categoryCode)) return;
    // Khoản mục đang chọn không thuộc loại phiếu hiện tại -> bỏ chọn thay vì ép sang mục khác.
    window.setTimeout(() => {
      setForm((current) => ({ ...current, categoryCode: "" }));
    }, 0);
  }, [form.categoryCode, voucherCategoryOptions]);

  /**
   * Phiếu duyệt ngay khi tạo nên "đã duyệt" không còn là lý do khoá sửa. Chặn theo cửa
   * sổ ngày: trong ngày ai có quyền sửa đều sửa được, qua ngày phải có quyền edit_past.
   */
  const lockedForChange = (voucher: Voucher) => {
    if (voucher.status === "POSTED") return "Chứng từ đã ghi sổ, không thể sửa hoặc xoá";
    if (voucher.status === "CANCELLED") return "Chứng từ đã huỷ";
    return voucherEditWindowError(new Date(voucher.voucherDate), canEditPast);
  };

  const resetFormState = (clearSavedFields: boolean) => {
    const nextBranch = branchCode === "ALL" ? form.branchCode : branchCode;
    setEditingVoucher(null);
    setPastEditDialogOpen(false);
    setPastEditReason("");
    setPastEditError("");
    setMultiPartnerMode(false);
    setRecipientName("");
    setAllocationDraft([{ key: 1, partnerCode: "", amount: "", debtReference: "" }]);
    setForm({
      ...emptyForm,
      voucherDate: vnToday(),
      branchCode: nextBranch,
      moneySourceCode: firstMoneySourceCode(moneySources, nextBranch, sourceGroups),
      categoryCode: emptyForm.categoryCode,
      amount: "",
      description: clearSavedFields ? "" : emptyForm.description,
    });
  };

  const resetForm = () => resetFormState(false);
  const resetFormAfterSave = () => resetFormState(true);
  const clearPreviousSuccess = () => {
    if (messageType === "success" && message) setMessage("");
  };

  const startEditVoucher = (voucher: Voucher) => {
    setMessage("");
    setEditingVoucher(voucher);
    setMultiPartnerMode(false);
    setRecipientName(voucher.recipientName || "");
    setAllocationDraft(voucher.partnerAllocations?.length
      ? voucher.partnerAllocations.map((line, index) => ({
          key: index + 1,
          partnerCode: line.partnerCode,
          partnerName: line.partnerName,
          amount: String(line.amount),
          debtReference: line.debtReference || "",
          note: line.note,
        }))
      : [{ key: 1, partnerCode: "", amount: "", debtReference: "" }]);
    setForm({
      voucherType: voucher.voucherType,
      shift: voucher.shift || "MORNING",
      // Phiếu thu gạch nợ không có depositAction; hiện lên form dưới dạng "Thu lại công nợ".
      depositAction: voucher.voucherType === "RECEIPT" && voucher.debtAction === "SETTLE"
        ? DEBT_COLLECTION_PURPOSE
        : voucher.voucherType === "RECEIPT" && voucher.debtAction === PARTNER_COLLECTION_ACTION
          ? PARTNER_COLLECTION_PURPOSE
          : (voucher.depositAction || ""),
      depositCode: voucher.depositCode || "",
      debtReference: voucher.debtReference || "",
      // Chỉ nạp lại nội dung chi do form này quản; phiếu gạch nợ (SETTLE) từ import giữ nguyên.
      debtAction: voucher.debtAction === ADVANCE_RECEIVABLE_ACTION || voucher.debtAction === PREPAID_ALLOCATION_ACTION
        ? voucher.debtAction
        : "",
      receivablePartnerCode: voucher.receivablePartnerCode || "",
      allocationMonths: voucher.allocationMonths ? String(voucher.allocationMonths) : "",
      allocationStartPeriod: voucher.allocationStartPeriod || "",
      voucherDate: voucher.voucherDate.slice(0, 10),
      partnerCode: voucher.partnerCode || "",
      partnerName: voucher.partnerName,
      branchCode: voucher.branchCode,
      // Không tự thay nguồn lịch sử bằng nguồn ACTIVE đầu tiên khi mở phiếu cũ để sửa.
      moneySourceCode: voucher.moneySourceCode,
      categoryCode: voucher.categoryCode || "",
      pnlItemCode: voucher.pnlItemCode || "",
      departmentCode: voucher.departmentCode || "",
      amount: String(voucher.amount),
      description: voucher.description,
    });
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  /** Bộ phận chịu khoản chi: ghi trên phiếu, không có thì theo hạng mục P&L. */
  const voucherDepartment = (voucher: Voucher) => {
    if (voucher.voucherType !== "PAYMENT" || !voucher.pnlItemCode) return "";
    if (voucher.departmentCode) return controlLabel(voucher.departmentCode);
    const item = pnlItems.find((row) => row.code === voucher.pnlItemCode);
    return item ? controlLabel(controlOfItem(item).department) : "";
  };

  const saveVoucher = async (reason = "") => {
    if (saving) return;
    setMessage("");

    if (!form.categoryCode) {
      setMessage("Phiếu thu/chi bắt buộc chọn Khoản mục thu/chi — mọi khoản thu/chi phải có loại cụ thể trên báo cáo.");
      setMessageType("error");
      return;
    }

    // Phiếu đại diện nhiều đối tác khai đối tác ở từng dòng phân bổ, không ở ô này.
    if (partnerRequirement && !isMultiPartnerActive && !form.partnerCode && (!form.partnerName || isUndeclaredPartnerName(form.partnerName))) {
      setMessage(partnerRequirement);
      setMessageType("error");
      return;
    }

    if (isDebtCollection && !form.debtReference) {
      setMessage("Chưa chọn khoản nợ cần gạch. Chọn đối tác trước, các khoản phải thu đang mở của họ sẽ hiện thành nút ngay dưới ô — bấm vào là điền sẵn cả mã lẫn số tiền.");
      setMessageType("error");
      return;
    }

    if (isAdvanceReceivable && !form.receivablePartnerCode) {
      setMessage("Chi hộ phải chọn đối tác sẽ trả lại tiền — không có đối tác thì khoản phải thu sinh ra không ai đòi.");
      setMessageType("error");
      return;
    }

    if (isPrepaidAllocation) {
      if (!(Number(form.allocationMonths) > 1)) {
        setMessage("Chi trả trước phải khai số kỳ phân bổ lớn hơn 1 (được ghi số lẻ 2 chữ số, vd 10,37) — một kỳ thì đó là chi phí thường của tháng này.");
        setMessageType("error");
        return;
      }
      if (!form.allocationStartPeriod) {
        setMessage("Chi trả trước phải chọn kỳ bắt đầu phân bổ.");
        setMessageType("error");
        return;
      }
      if (!form.pnlItemCode) {
        setMessage("Chi trả trước phải chọn Hạng mục P&L — không có thì các kỳ phân bổ không lên được dòng chi phí nào.");
        setMessageType("error");
        return;
      }
    }

    let multiPartnerPayload: Record<string, unknown> = {};
    if (!isMultiPartnerActive && !(Number(form.amount) > 0)) {
      setMessage("Vui lòng nhập Số tiền lớn hơn 0 cho phiếu thu/chi.");
      setMessageType("error");
      return;
    }

    if (isMultiPartnerActive) {
      const lines = allocationDraft.filter((line) => line.partnerCode || line.amount || line.debtReference);
      if (lines.length === 0 || lines.some((line) => !line.partnerCode || !(Number(line.amount) > 0))) {
        setMessage("Mỗi dòng phân bổ phải chọn đối tác và số tiền lớn hơn 0.");
        setMessageType("error");
        return;
      }
      multiPartnerPayload = {
        amount: allocationTotal,
        partnerCode: "",
        partnerName: recipientName,
        recipientName,
        allocations: lines.map((line) => ({
          partnerCode: line.partnerCode,
          amount: Number(line.amount),
          debtReference: line.debtReference || undefined,
          note: line.note || undefined,
        })),
      };
    }
    setSaving(true);

    try {
      const response = editingVoucher
        ? await fetch("/api/vouchers", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...form,
              ...multiPartnerPayload,
              documentChannel,
              action: "UPDATE",
              id: editingVoucher.id,
              expectedUpdatedAt: editingVoucher.updatedAt,
              reason: reason || undefined,
            }),
          })
        : await fetch("/api/vouchers", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            // Thu ngân chỉ lập phiếu ngày hôm nay — không để trang mở qua đêm gửi ngày hôm qua.
            body: JSON.stringify({ ...form, ...(cashierTodayOnly ? { voucherDate: vnToday() } : {}), ...multiPartnerPayload, documentChannel }),
          });

      const payload = await response.json();
      if (!response.ok) {
        const error = payload.error || (editingVoucher ? "Không lưu được thay đổi" : "Không tạo được chứng từ");
        if (pastEditDialogOpen) setPastEditError(error);
        else {
          setMessage(error);
          setMessageType("error");
        }
        return;
      }

      setMessage(editingVoucher
        ? payload.status === "APPROVED"
          ? `Đã lưu thay đổi và tự động duyệt lại phiếu ${payload.code || editingVoucher.code}.`
          : `Đã lưu thay đổi phiếu ${payload.code || editingVoucher.code}.`
        : `Đã tạo và tự động duyệt phiếu ${payload.code || ""}.`);
      setMessageType("success");
      resetFormAfterSave();
      await loadVouchers(branchCode, appliedFilters, voucherPagination.page);
    } catch {
      const error = "Không kết nối được máy chủ. Vui lòng thử lại.";
      if (pastEditDialogOpen) setPastEditError(error);
      else {
        setMessage(error);
        setMessageType("error");
      }
    } finally {
      setSaving(false);
    }
  };

  const submitVoucher = async (event: React.FormEvent) => {
    event.preventDefault();
    setMessage("");

    const now = new Date();
    const originalDateIsDifferent = editingVoucher
      ? !isSameCalendarDay(new Date(editingVoucher.voucherDate), now)
      : false;
    const editedDateIsDifferent = editingVoucher && form.voucherDate
      ? !isSameCalendarDay(new Date(form.voucherDate), now)
      : false;

    if (editingVoucher && (originalDateIsDifferent || editedDateIsDifferent)) {
      setPastEditReason("");
      setPastEditError("");
      setPastEditDialogOpen(true);
      return;
    }

    await saveVoucher();
  };

  const confirmPastEdit = async () => {
    const reason = pastEditReason.trim();
    if (!reason) {
      setPastEditError("Vui lòng nhập lý do chỉnh sửa phiếu ngày cũ.");
      return;
    }
    setPastEditError("");
    await saveVoucher(reason);
  };

  const confirmDeleteVoucher = async (reason: string) => {
    if (!deletingVoucher) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const query = new URLSearchParams({ id: deletingVoucher.id, channel: documentChannel });
      if (reason) query.set("reason", reason);
      const response = await fetch(`/api/vouchers?${query.toString()}`, { method: "DELETE" });
      const payload = await response.json();
      if (!response.ok) {
        setDeleteError(payload.error || "Không xoá được chứng từ");
        return;
      }
      setMessage(`Đã chuyển chứng từ ${deletingVoucher.code} vào Thùng rác.`);
      if (editingVoucher?.id === deletingVoucher.id) resetForm();
      setDeletingVoucher(null);
      await loadVouchers(branchCode, appliedFilters, voucherPagination.page);
    } finally {
      setDeleting(false);
    }
  };

  const canBulkApproveVoucher = (voucher: Voucher) =>
    canApprove
    && ["DRAFT", "PENDING_REVIEW"].includes(voucher.status)
    && !lockedForChange(voucher);

  const canBulkUnapproveVoucher = (voucher: Voucher) =>
    canApprove
    && voucher.status === "APPROVED"
    && !lockedForChange(voucher);

  const canBulkDeleteVoucher = (voucher: Voucher) =>
    canDelete && !lockedForChange(voucher);

  // Phiếu nào cũng tích được để in (khách 25/12/2026); nút Duyệt / Bỏ duyệt / Xoá tự lọc phiếu hợp lệ.
  const selectedVouchers = vouchers.filter((voucher) => selectedIds.includes(voucher.id));
  const bulkApproveIds = selectedVouchers.filter(canBulkApproveVoucher).map((voucher) => voucher.id);
  const bulkUnapproveIds = selectedVouchers.filter(canBulkUnapproveVoucher).map((voucher) => voucher.id);
  const bulkDeleteIds = selectedVouchers.filter(canBulkDeleteVoucher).map((voucher) => voucher.id);
  const allChecked = vouchers.length > 0 && vouchers.every((voucher) => selectedIds.includes(voucher.id));
  const someChecked = vouchers.some((voucher) => selectedIds.includes(voucher.id));

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someChecked && !allChecked;
    }
  }, [allChecked, someChecked]);

  const toggleSelectAll = () => {
    setSelectedIds(allChecked ? [] : vouchers.map((voucher) => voucher.id));
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  };

  /**
   * Gọi API cho cả lô rồi tóm tắt lại: API trả về danh sách phiếu hỏng kèm lý do nên
   * người dùng biết chính xác phiếu nào không xử lý được thay vì chỉ thấy "có lỗi".
   */
  const openBulkDialog = (kind: BulkActionKind) => {
    const targetIds = kind === "APPROVE"
      ? bulkApproveIds
      : kind === "UNAPPROVE"
        ? bulkUnapproveIds
        : bulkDeleteIds;
    const labels = { APPROVE: "duyệt", UNAPPROVE: "bỏ duyệt", DELETE: "xoá" } as const;
    if (targetIds.length === 0) {
      setMessage(`Không có chứng từ phù hợp để ${labels[kind]}.`);
      setMessageType("error");
      return;
    }
    if (targetIds.length > MAX_BULK_SELECTION) {
      setMessage(`Chỉ được xử lý tối đa ${MAX_BULK_SELECTION} chứng từ mỗi lần.`);
      setMessageType("error");
      return;
    }

    const targetIdSet = new Set(targetIds);
    const requiresReason = kind !== "APPROVE" && selectedVouchers.some((voucher) =>
      targetIdSet.has(voucher.id) && !isSameCalendarDay(new Date(voucher.voucherDate), new Date()));
    setBulkReason("");
    setBulkDialogError("");
    setBulkDialog({ kind, ids: targetIds, requiresReason });
  };

  const closeBulkDialog = () => {
    if (bulkRunning) return;
    setBulkDialog(null);
    setBulkReason("");
    setBulkDialogError("");
  };

  const runBulk = async () => {
    if (!bulkDialog || bulkRunning) return;
    const { kind, ids: targetIds, requiresReason } = bulkDialog;
    const reason = bulkReason.trim();
    const labels = { APPROVE: "duyệt", UNAPPROVE: "bỏ duyệt", DELETE: "xoá" } as const;
    if (requiresReason && !reason) {
      setBulkDialogError("Vui lòng nhập lý do vì danh sách có chứng từ ngày cũ.");
      return;
    }

    setBulkRunning(true);
    setMessage("");
    setBulkDialogError("");
    try {
      const response = kind === "DELETE"
        ? await fetch("/api/vouchers", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids: targetIds, reason: reason || undefined, documentChannel }),
          })
        : await fetch("/api/vouchers", {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ids: targetIds,
              documentChannel,
              status: kind === "APPROVE" ? "APPROVED" : "DRAFT",
              reason: reason || undefined,
            }),
          });
      const payload = await response.json();
      if (!response.ok) {
        setBulkDialogError(payload.error || `Không ${labels[kind]} được chứng từ.`);
        return;
      }
      const failed = (payload.failed || []) as Array<{ code?: string; error?: string }>;
      setMessage(
        failed.length === 0
          ? `Đã ${labels[kind]} ${payload.succeeded}/${payload.total} chứng từ.`
          : `Đã ${labels[kind]} ${payload.succeeded}/${payload.total} chứng từ. Không xử lý được: ${failed.map((row) => `${row.code || "?"} (${row.error})`).join("; ")}`,
      );
      setMessageType(failed.length === 0 ? "success" : "error");
      setBulkDialog(null);
      setBulkReason("");
      setBulkDialogError("");
      setSelectedIds([]);
      await loadVouchers(branchCode, appliedFilters, voucherPagination.page);
    } catch {
      setBulkDialogError("Lỗi kết nối máy chủ.");
    } finally {
      setBulkRunning(false);
    }
  };

  const { totalReceipts, totalPayments, pendingCount, totalCount } = voucherSummary;

  if (loading || !user) return <div className="h-screen grid place-items-center bg-slate-100">Đang tải...</div>;

  return (
    <ModuleFrame
      title={screenLabel}
      subtitle={isBankChannel
        ? "Quản lý Ủy nhiệm thu/chi và chứng từ phát sinh trên tài khoản ngân hàng"
        : "Quản lý Phiếu thu/chi sử dụng nguồn tiền mặt tại cửa hàng"}
      role={user.role}
      branchCode={branchCode}
      onChangeBranch={handleBranchChange}
      contentClassName="max-w-[1600px]"
      headerActions={<ImportLauncher tabIds={["receipt", "payment"]} onClosed={() => void loadVouchers(branchCode, appliedFilters, 1)} />}
    >
      <div className="space-y-6">
        {/* Operational Summary Cards */}
        <StickyFilterBar className="!mb-0">
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-500">Tổng thu trong kỳ</span>
              <span className="material-symbols-outlined text-emerald-500 text-xl">arrow_downward</span>
            </div>
            <p className={`font-bold text-emerald-600 mt-1 leading-tight tabular-nums whitespace-nowrap ${statValueTextClass(`${money(totalReceipts)} đ`)}`}>{money(totalReceipts)} đ</p>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-500">Tổng chi trong kỳ</span>
              <span className="material-symbols-outlined text-rose-500 text-xl">arrow_upward</span>
            </div>
            <p className={`font-bold text-rose-600 mt-1 leading-tight tabular-nums whitespace-nowrap ${statValueTextClass(`${money(totalPayments)} đ`)}`}>{money(totalPayments)} đ</p>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-500">Chờ duyệt / Nháp</span>
              <span className="material-symbols-outlined text-amber-500 text-xl">pending_actions</span>
            </div>
            <p className="text-lg font-bold text-amber-600 mt-1">{pendingCount} chứng từ</p>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-500">Tổng số chứng từ</span>
              <span className="material-symbols-outlined text-slate-400 text-xl">receipt_long</span>
            </div>
            <p className="text-lg font-bold text-slate-800 mt-1">{totalCount} chứng từ</p>
          </div>
        </div>
        </StickyFilterBar>

        {/* Cột form khóa theo pixel như các màn Sổ quỹ/Đặt cọc/Tài sản, không lấy 1/4 bề ngang:
            màn 1280px thì một phần tư chỉ còn ~295px, không đủ chỗ cho cặp ô nhập nào. */}
        <main className="grid gap-4 items-start xl:grid-cols-[360px_minmax(0,1fr)] 2xl:grid-cols-[400px_minmax(0,1fr)]">
          {(canCreate || editingVoucher) && (
            <form
              onSubmit={submitVoucher}
              onChangeCapture={clearPreviousSuccess}
              onInvalidCapture={clearPreviousSuccess}
              /* @container: các cặp ô bên trong xuống dòng theo bề ngang thật của form,
                 không theo bề ngang màn hình - nhờ vậy cột hẹp và điện thoại đều đúng. */
              className="@container bg-white border border-slate-200 rounded-2xl shadow-sm p-5 space-y-4"
            >
              <div>
                <span className="text-[10px] font-bold text-blue-600 bg-blue-50 border border-blue-100 px-2 py-0.5 rounded-full uppercase">
                  {isBankChannel ? "Bank Receipt / Payment" : "6.3 Receipt / Payment"}
                </span>
                <h2 className="font-bold text-lg mt-2 text-slate-800">
                  {editingVoucher ? `Sửa ${voucherTypeLabel(editingVoucher.voucherType, documentChannel).toLowerCase()} ${editingVoucher.code}` : `Tạo ${screenLabel.toLowerCase()}`}
                </h2>
              </div>

              <div className="grid grid-cols-1 @sm:grid-cols-2 gap-3">
                <label className="text-xs font-bold text-slate-600 block">
                  Loại chứng từ *
                  <select
                    value={form.voucherType}
                    onChange={(event) => {
                      const voucherType = event.target.value;
                      setForm((value) => ({
                        ...value,
                        voucherType,
                        categoryCode: "",
                        pnlItemCode: "",
                        departmentCode: "",
                        depositAction: voucherType === "RECEIPT" ? value.depositAction : "",
                        depositCode: voucherType === "RECEIPT" ? value.depositCode : "",
                        debtAction: voucherType === "PAYMENT" ? value.debtAction : "",
                        receivablePartnerCode: voucherType === "PAYMENT" ? value.receivablePartnerCode : "",
                      }));
                    }}
                    className="mt-1 w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:border-blue-500 focus:ring-1 focus:ring-blue-500 bg-white"
                  >
                    <option value="RECEIPT">{voucherTypeLabel("RECEIPT", documentChannel)}</option>
                    <option value="PAYMENT">{voucherTypeLabel("PAYMENT", documentChannel)}</option>
                  </select>
                </label>

                <div className="flex flex-col">
                  <span className="text-xs font-bold text-slate-600 mb-1">Ngày chứng từ *</span>
                  <DateInput
                    value={cashierTodayOnly ? vnToday() : form.voucherDate}
                    onChange={(d) => setForm((value) => ({ ...value, voucherDate: d }))}
                    className="w-full"
                    disabled={cashierTodayOnly}
                    ariaLabel="Ngày chứng từ"
                  />
                  {cashierTodayOnly && <span className="mt-1 text-[11px] text-slate-500">Thu ngân chỉ lập phiếu ngày hôm nay.</span>}
                </div>
              </div>

              {!isBankChannel && <label className="text-xs font-bold text-slate-600 block">
                Ca làm việc *
                <select
                  value={form.shift}
                  onChange={(event) => setForm((value) => ({ ...value, shift: event.target.value }))}
                  className="control"
                >
                  {WORK_SHIFTS.map((option) => (
                    <option key={option.id} value={option.id}>{option.label} ({option.hint})</option>
                  ))}
                </select>
                <span className="mt-1 block text-[11px] font-medium text-slate-500">
                  Quyết định phiếu này nằm ở ca nào trong báo cáo Thu chi ngày.
                </span>
              </label>}

              {form.voucherType === "RECEIPT" && (
                <div className={`grid gap-3 ${form.depositAction ? "grid-cols-1 @sm:grid-cols-2" : "grid-cols-1"}`}>
                  <label className="text-xs font-bold text-slate-600 block">
                    Nội dung thu *
                    <select
                      value={form.depositAction}
                      onChange={(event) => setForm((value) => ({
                        ...value,
                        depositAction: event.target.value,
                        depositCode: event.target.value === "COLLECT" ? value.depositCode : "",
                        debtReference: event.target.value === DEBT_COLLECTION_PURPOSE ? value.debtReference : "",
                      }))}
                      className="control"
                    >
                      {RECEIPT_PURPOSES.map((purpose) => (
                        <option key={purpose.id} value={purpose.id}>{purpose.label}</option>
                      ))}
                    </select>
                    <span className="mt-1 block text-[11px] font-medium text-slate-500">
                      {receiptPurposeHint}
                    </span>
                  </label>

                  {isDebtCollection && (
                    <label className="text-xs font-bold text-slate-600 block">
                      Mã công nợ cần gạch *
                      <input
                        type="text"
                        value={form.debtReference}
                        onChange={(event) => setForm((value) => ({ ...value, debtReference: event.target.value.toUpperCase().trim() }))}
                        placeholder="VD: CNTHU-PCHI-2609-HCM-00001"
                        className="control"
                      />
                      {openReceivables.length > 0 ? (
                        <span className="mt-1 flex flex-wrap gap-1">
                          {openReceivables.map((debt) => (
                            <button
                              key={debt.code}
                              type="button"
                              onClick={() => setForm((value) => ({ ...value, debtReference: debt.code, amount: String(debt.amount) }))}
                              title={debt.description}
                              className={`rounded-lg border px-2 py-0.5 text-[11px] font-bold ${
                                form.debtReference === debt.code
                                  ? "border-blue-300 bg-blue-50 text-blue-700"
                                  : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                              }`}
                            >
                              {debt.code} · {money(debt.amount)} đ
                            </button>
                          ))}
                        </span>
                      ) : (
                        <span className="mt-1 block text-[11px] font-medium text-slate-500">
                          {form.partnerCode
                            ? "Đối tác này chưa có khoản phải thu nào đang mở ở cửa hàng đang chọn. Khoản chi hộ chỉ hiện ra sau khi phiếu chi đã được DUYỆT; khoản nợ nằm ở sổ cửa hàng đã bỏ tiền ra, nên có thể phải đổi ô Cửa hàng. Nợ có từ trước thì khai ở tab Công nợ rồi quay lại."
                            : "Chọn đối tác để hiện các khoản phải thu đang mở của họ — bấm vào là điền sẵn cả mã lẫn số tiền, khỏi gõ tay."}
                        </span>
                      )}
                    </label>
                  )}

                  {isPartnerCollection && (
                    <div className="text-xs font-bold text-slate-600 block">
                      Khoản phải thu sẽ được gạch
                      {!form.partnerCode ? (
                        <span className="mt-1 block text-[11px] font-medium text-slate-500">Chọn đối tác ở ô Tên đối tác — không cần gõ mã khoản nợ.</span>
                      ) : openReceivables.length > 0 ? (
                        <>
                          <span className="mt-1 flex flex-wrap gap-1">
                            {openReceivables.map((debt) => (
                              <span key={debt.code} title={debt.description} className="rounded-lg border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-bold text-emerald-700">
                                {debt.code} · {money(debt.amount)} đ
                              </span>
                            ))}
                          </span>
                          <span className="mt-1 block text-[11px] font-medium text-slate-500">
                            Khi duyệt sẽ gạch lần lượt từ khoản cũ nhất cho tới hết {form.amount ? `${money(Number(form.amount) || 0)} đ` : "số tiền trên phiếu"}. Thu nhiều hơn tổng nợ thì phần dư treo phải thu của đối tác.
                          </span>
                        </>
                      ) : (
                        <span className="mt-1 block text-[11px] font-medium text-amber-700">
                          Đối tác này chưa có khoản phải thu nào đang mở ở cửa hàng đang chọn — phiếu vẫn lưu được, tiền sẽ treo phải thu của họ (không phải doanh thu). Khoản chi hộ chỉ hiện sau khi phiếu chi đã DUYỆT, và nằm ở sổ cửa hàng đã bỏ tiền ra.
                        </span>
                      )}
                    </div>
                  )}

                  {form.depositAction === "COLLECT" && (
                    <label className="text-xs font-bold text-slate-600 block">
                      Mã tiền cọc
                      <input
                        type="text"
                        value={form.depositCode}
                        onChange={(event) => setForm((value) => ({ ...value, depositCode: event.target.value }))}
                        placeholder="Để trống sẽ tự sinh theo mã phiếu"
                        className="control"
                      />
                      <span className="mt-1 block text-[11px] font-medium text-slate-500">
                        Phải chọn đối tác có mã thì mới thu cọc được.
                      </span>
                    </label>
                  )}
                </div>
              )}

              {form.voucherType === "PAYMENT" && !isMultiPartnerActive && (
                <div className={`grid gap-3 ${isAdvanceReceivable || isPrepaidAllocation ? "grid-cols-1 @sm:grid-cols-2" : "grid-cols-1"}`}>
                  <label className="text-xs font-bold text-slate-600 block">
                    Nội dung chi *
                    <select
                      value={form.debtAction}
                      onChange={(event) => setForm((value) => ({
                        ...value,
                        debtAction: event.target.value,
                        receivablePartnerCode: event.target.value === ADVANCE_RECEIVABLE_ACTION ? value.receivablePartnerCode : "",
                        // Chi hộ không lên P&L nên hạng mục P&L đã khai trước đó phải bỏ đi.
                        // Chi trả trước thì giữ: chính hạng mục đó đi vào lịch phân bổ.
                        pnlItemCode: event.target.value === ADVANCE_RECEIVABLE_ACTION ? "" : value.pnlItemCode,
                        // Kỳ bắt đầu mặc định là kỳ của ngày phiếu — khoản trả trước gần như
                        // luôn bắt đầu phục vụ ngay từ tháng chi tiền.
                        allocationStartPeriod: event.target.value === PREPAID_ALLOCATION_ACTION
                          ? (value.allocationStartPeriod || value.voucherDate.slice(0, 7))
                          : "",
                        allocationMonths: event.target.value === PREPAID_ALLOCATION_ACTION ? value.allocationMonths : "",
                      }))}
                      className="control"
                    >
                      {PAYMENT_PURPOSES.map((purpose) => (
                        <option key={purpose.id} value={purpose.id}>{purpose.label}</option>
                      ))}
                    </select>
                    <span className="mt-1 block text-[11px] font-medium text-slate-500">
                      {paymentPurposeHint}
                    </span>
                  </label>

                  {isAdvanceReceivable && (
                    <div className="text-xs font-bold text-slate-600 block">
                      Đối tác sẽ trả lại tiền *
                      <SearchableSelect
                        className="mt-1"
                        value={form.receivablePartnerCode}
                        onChange={(receivablePartnerCode) => setForm((value) => ({ ...value, receivablePartnerCode }))}
                        placeholder="-- Chọn đối tác sẽ hoàn tiền --"
                        options={[
                          ...(editingVoucher && form.receivablePartnerCode && !receivablePartnerOptions.some((partner) => partner.code === form.receivablePartnerCode)
                            ? [{ value: form.receivablePartnerCode, label: `${form.receivablePartnerCode} - ${editingVoucher.receivablePartnerName || "Đã ngừng"}` }]
                            : []),
                          ...receivablePartnerOptions.map((partner) => ({ value: partner.code, label: `${partner.code} - ${partner.name}` })),
                        ]}
                      />
                      <span className="mt-1 block text-[11px] font-medium text-slate-500">
                        Khi duyệt, phiếu sinh một khoản phải thu <span className="font-bold">CNTHU-&lt;mã phiếu&gt;</span> cho đối tác này. Lúc họ trả tiền thì lập phiếu thu gạch đúng mã đó.
                        {branchCodeFromInternalPartner(form.receivablePartnerCode, formBranches.map((branch) => branch.code)) && (
                          <> Chi hộ nhà hàng khác còn ghi thêm vế bên đó: <span className="font-bold">giảm công nợ nhà cung cấp</span> và chuyển thành khoản phải trả nội bộ cho {form.branchCode || "nhà hàng lập phiếu"}.</>
                        )}
                      </span>
                    </div>
                  )}

                  {isPrepaidAllocation && (
                    <div className="grid grid-cols-2 gap-3">
                      <label className="text-xs font-bold text-slate-600 block">
                        Số kỳ phân bổ *
                        <input
                          type="number"
                          min={1.01}
                          step={0.01}
                          value={form.allocationMonths}
                          onChange={(event) => setForm((value) => ({ ...value, allocationMonths: event.target.value }))}
                          placeholder="VD: 12"
                          className="mt-1 w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                        />
                      </label>
                      <div className="text-xs font-bold text-slate-600 block">
                        Từ kỳ kế toán *
                        <MonthInput
                          className="mt-1"
                          value={form.allocationStartPeriod}
                          onChange={(allocationStartPeriod) => setForm((value) => ({ ...value, allocationStartPeriod }))}
                          ariaLabel="Kỳ bắt đầu phân bổ"
                        />
                      </div>
                      <span className="col-span-2 text-[11px] font-medium text-slate-500">
                        {Number(form.allocationMonths) > 1 && Number(form.amount) > 0
                          ? <>Mỗi kỳ <span className="font-bold text-slate-700">{money(Math.round(Number(form.amount) / Number(form.allocationMonths)))} đ</span> × {Number(form.allocationMonths)} kỳ, bắt đầu từ {form.allocationStartPeriod || "kỳ chưa chọn"}. Khi duyệt, lịch phân bổ <span className="font-bold">PB-&lt;mã phiếu&gt;</span> tự hiện ở tab Trích trước &amp; Phân bổ — không phải khai lại.</>
                          : <>Khai số kỳ rồi hệ thống tự chia đều số tiền phiếu và sinh lịch phân bổ <span className="font-bold">PB-&lt;mã phiếu&gt;</span> ở tab Trích trước &amp; Phân bổ.</>}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {canUseMultiPartner && !isAdvanceReceivable && !isPrepaidAllocation && (
                <label className="flex items-center gap-2 rounded-lg border border-indigo-100 bg-indigo-50/60 px-3 py-2 text-xs font-bold text-indigo-800">
                  <input
                    type="checkbox"
                    checked={multiPartnerMode}
                    onChange={(event) => setMultiPartnerMode(event.target.checked)}
                    className="h-4 w-4 accent-indigo-600"
                  />
                  Chi cho nhiều đối tác (một người nhận đại diện)
                </label>
              )}

              {isMultiPartnerActive ? (
                <div className="space-y-3 rounded-xl border border-indigo-100 bg-indigo-50/40 p-3">
                  <label className="text-xs font-bold text-slate-600 block">
                    Người nhận tiền
                    <input
                      value={recipientName}
                      onChange={(event) => setRecipientName(event.target.value)}
                      placeholder="VD: Anh A — người đại diện đi thanh toán"
                      className="mt-1 w-full border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                    />
                    <span className="mt-1 block text-[11px] font-medium text-slate-500">
                      Không cần là đối tác trong danh mục; sổ nợ vẫn gạch theo từng dòng bên dưới.
                    </span>
                  </label>
                  <div className="space-y-2">
                    {allocationDraft.map((line, index) => (
                      /* Cột form chỉ rộng ~1/4 trang: xếp dọc từng dòng, để 4 cột ngang thì ô chọn đối tác bị co về 0px. */
                      <div key={line.key} className="space-y-2 rounded-lg border border-indigo-100 bg-white p-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[11px] font-bold text-slate-500">Dòng {index + 1}</span>
                          {allocationDraft.length > 1 && (
                            <button
                              type="button"
                              onClick={() => setAllocationDraft((current) => current.length > 1 ? current.filter((item) => item.key !== line.key) : current)}
                              className="rounded-lg border border-rose-200 px-2 py-0.5 text-xs font-bold text-rose-600 hover:bg-rose-50"
                              title="Xóa dòng"
                            >
                              ×
                            </button>
                          )}
                        </div>
                        <SearchableSelect
                          value={line.partnerCode}
                          onChange={(partnerCode) => setAllocationDraft((current) => current.map((item) => item.key === line.key ? { ...item, partnerCode } : item))}
                          options={[
                            // Đối tác của phiếu cũ nay đã ngừng / khác nhóm vẫn phải hiện đúng tên.
                            ...(line.partnerCode && !partnerOptions.some((partner) => partner.code === line.partnerCode)
                              ? [{ value: line.partnerCode, label: `${line.partnerCode} - ${line.partnerName || line.partnerCode}` }]
                              : []),
                            ...partnerOptions.filter((partner) => partner.code).map((partner) => ({ value: partner.code, label: `${partner.code} - ${partner.name}` })),
                          ]}
                          placeholder="Chọn đối tác"
                        />
                        <div className="grid grid-cols-1 @sm:grid-cols-2 gap-2">
                          <label className="block text-[11px] font-bold text-slate-600">
                            Số tiền (đ) *
                            <MoneyInput
                              value={line.amount}
                              onChange={(amount) => setAllocationDraft((current) => current.map((item) => item.key === line.key ? { ...item, amount } : item))}
                              placeholder="0"
                              className="mt-1 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-sm font-medium text-slate-800 outline-none focus:border-blue-500"
                            />
                          </label>
                          <label className="block text-[11px] font-bold text-slate-600">
                            Mã công nợ <span className="font-medium text-slate-400">(nếu có)</span>
                            <input
                              value={line.debtReference}
                              onChange={(event) => setAllocationDraft((current) => current.map((item) => item.key === line.key ? { ...item, debtReference: event.target.value.toUpperCase() } : item))}
                              placeholder="Bỏ trống"
                              className="mt-1 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-sm outline-none focus:border-blue-500"
                            />
                          </label>
                        </div>
                      </div>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setAllocationDraft((current) => [...current, { key: Math.max(...current.map((item) => item.key)) + 1, partnerCode: "", amount: "", debtReference: "" }])}
                      className="rounded-lg border border-indigo-200 bg-white px-3 py-1.5 text-xs font-bold text-indigo-700 hover:bg-indigo-50"
                    >
                      + Thêm dòng đối tác
                    </button>
                    <span className="text-xs font-bold text-slate-800">
                      Tổng phân bổ: {money(allocationTotal)} đ · {allocationDraft.filter((line) => line.partnerCode).length} đối tác
                    </span>
                  </div>
                  <p className="text-[11px] font-medium text-slate-500">
                    Dòng có Mã công nợ sẽ gạch thẳng vào sổ nợ của đối tác đó khi phiếu được duyệt; để trống thì chỉ ghi chi cho đối tác, đối chiếu nợ sau.
                    Mã công nợ có dạng <span className="font-bold">CNPT-YYMM-CH-XXXXX</span>, hoặc <span className="font-bold">CNPT-YYMM-CH-XXXXX/1</span>, <span className="font-bold">/2</span>... với từng dòng của phiếu nhiều hạng mục (hoặc <span className="font-bold">CN-&lt;mã tài sản&gt;</span>), hoặc mã phiếu nhập hàng <span className="font-bold">NM-YYMM-CH-XXXXX</span> như trên sổ công nợ; phải đúng đối tác và cùng chi nhánh với phiếu.
                  </p>
                </div>
              ) : (
                <div className="grid grid-cols-1 @sm:grid-cols-2 gap-3">
                  <label className="text-xs font-bold text-slate-600 block">
                    Mã đối tác
                    <input
                      type="text"
                      value={form.partnerCode}
                      placeholder="Tự điền khi chọn đối tác"
                      readOnly
                      className="mt-1 w-full border border-slate-300 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600"
                    />
                  </label>

                  <div className="text-xs font-bold text-slate-600 block">
                    Tên đối tác {partnerRequirement ? "*" : ""}
                    <PartnerPicker
                      className="mt-1"
                      value={partnerSelectValue}
                      onChange={applyPartnerSelection}
                      options={[
                        ...(partnerSelectValue === "__CURRENT__"
                          ? [{ value: "__CURRENT__", label: form.partnerName || "-- Chọn đối tác --" }]
                          : []),
                        // Khoản chi thẳng vào P&L (phí ngân hàng, phí duy trì...) không có đối
                        // tác nào để theo dõi công nợ — import sao kê vốn đã cho qua, nên lập
                        // phiếu lẻ cũng phải có lựa chọn này thay vì bịa một đối tác rác.
                        ...(partnerRequirement ? [] : [{ value: NO_PARTNER_OPTION, label: `— ${UNDECLARED_PARTNER_NAME} —` }]),
                        ...partnerOptions.map((partner) => ({
                          value: partner.id || partner.code || partner.name,
                          label: partner.code ? `${partner.code} - ${partner.name}` : partner.name,
                        })),
                      ]}
                      required={Boolean(partnerRequirement)}
                      canCreate={canCreatePartner}
                      defaultPartnerType={form.voucherType === "RECEIPT" ? "CUSTOMER" : "SUPPLIER"}
                      onCreated={(partner) => {
                        setPartners((current) => [...current, partner]);
                        setForm((current) => ({ ...current, partnerCode: partner.code, partnerName: partner.name }));
                      }}
                    />
                    <span className="mt-1 block text-[11px] font-medium text-slate-500">
                      {partnerRequirement
                        ? partnerRequirement
                        : <>Không bắt buộc: khoản đưa thẳng vào P&amp;L (phí ngân hàng, phí duy trì...) chọn <span className="font-bold">— {UNDECLARED_PARTNER_NAME} —</span> như dòng import sao kê.</>}
                    </span>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 @sm:grid-cols-2 gap-3">
                <label className="text-xs font-bold text-slate-600 block">
                  Cửa hàng *
                  <select
                    value={form.branchCode}
                    onChange={(event) => {
                      const nextBranch = event.target.value;
                      setForm((value) => ({
                        ...value,
                        branchCode: nextBranch,
                        moneySourceCode: "",
                      }));
                    }}
                    className="mt-1 w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:border-blue-500 focus:ring-1 focus:ring-blue-500 bg-white disabled:opacity-75"
                    disabled={branchCode !== "ALL" || Boolean(editingVoucher)}
                    required
                  >
                    {formBranches.map((option) => (
                      <option key={option.code} value={option.code}>
                        {storeLabel(option.code)}
                      </option>
                    ))}
                  </select>
                  {editingVoucher && (
                    <span className="mt-1 block text-[11px] font-medium text-slate-500">
                      Mã chứng từ đã gắn với cửa hàng; muốn đổi cửa hàng cần hủy và lập phiếu mới.
                    </span>
                  )}
                </label>

                <label className="text-xs font-bold text-slate-600 block">
                  Nguồn tiền *
                  <select
                    value={form.moneySourceCode}
                    onChange={(event) => setForm((value) => ({ ...value, moneySourceCode: event.target.value }))}
                    className="mt-1 w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:border-blue-500 focus:ring-1 focus:ring-blue-500 bg-white text-ellipsis overflow-hidden"
                    disabled={moneySourcesLoading || !form.branchCode}
                    required
                  >
                    <option value="">{moneySourcesLoading ? "-- Đang tải nguồn tiền --" : "-- Chọn nguồn tiền --"}</option>
                    {editingVoucher && form.moneySourceCode && !isMoneySourceAllowed(moneySources, form.moneySourceCode, form.branchCode, sourceGroups) && (() => {
                      const historicalSource = moneySources.find((source) => source.code === form.moneySourceCode);
                      return historicalSource ? (
                        <option key={historicalSource.id || historicalSource.code} value={historicalSource.code}>
                          {moneySourceDisplayName(historicalSource, storeLabel(form.branchCode))} (Đã ngừng)
                        </option>
                      ) : null;
                    })()}
                    {filterMoneySources(moneySources, form.branchCode, sourceGroups).map((source) => (
                      <option key={source.id || source.code} value={source.code} title={moneySourceDebugLabel(source, storeLabel(form.branchCode))}>
                        {moneySourceDisplayName(source, storeLabel(form.branchCode))}
                      </option>
                    ))}
                    {filterMoneySources(moneySources, form.branchCode, sourceGroups).length === 0 && (
                      <option value="" disabled>{moneySourcesError || `Chưa có nguồn ${isBankChannel ? "ngân hàng" : "tiền mặt"} cho cửa hàng này`}</option>
                    )}
                  </select>
                  {moneySourcesError && <span className="mt-1 block text-[11px] font-medium text-rose-600">{moneySourcesError}</span>}
                </label>
              </div>

              <div className="grid grid-cols-1 @sm:grid-cols-2 gap-3">
                <div className="text-xs font-bold text-slate-600 block">
                  Khoản mục thu/chi *
                  {/* Danh mục dài nên dùng ô chọn gõ-tìm; logic tự bật thu cọc giữ nguyên.
                      Bắt buộc chọn: phiếu không danh mục sinh dòng "Chưa phân loại" trên báo cáo. */}
                  <SearchableSelect
                    className="mt-1"
                    value={form.categoryCode}
                    onChange={(categoryCode) => {
                      // Chọn danh mục đặt cọc thì tự bật "Thu tiền đặt cọc": nếu để trống,
                      // phiếu sẽ không sinh sổ theo dõi cọc và server cũng sẽ từ chối lệch pha.
                      const category = voucherCategoryOptions.find((option) => option.code === categoryCode);
                      const isDepositCategory = form.voucherType === "RECEIPT"
                        && depositCategoryDirection(category) === "RECEIPT";
                      setForm((value) => ({
                        ...value,
                        categoryCode,
                        depositAction: isDepositCategory && !value.depositAction ? "COLLECT" : value.depositAction,
                      }));
                    }}
                    placeholder="-- Chọn khoản mục thu/chi --"
                    options={voucherCategoryOptions.map((category) => ({ value: category.code, label: `${category.code} - ${category.name}` }))}
                  />
                </div>

                <label className="text-xs font-bold text-slate-600 block">
                  Số tiền (đ) *
                  <MoneyInput
                    value={isMultiPartnerActive ? String(allocationTotal) : form.amount}
                    onChange={(amount) => setForm((value) => ({ ...value, amount }))}
                    readOnly={isMultiPartnerActive}
                    placeholder="Nhập số tiền"
                    className="mt-1 w-full border border-slate-300 rounded-lg px-3 py-2 text-sm font-bold focus:border-blue-500 focus:ring-1 focus:ring-blue-500 read-only:bg-slate-100"
                    required
                  />
                  {isMultiPartnerActive && (
                    <span className="mt-1 block text-[11px] font-medium text-slate-500">Tự cộng từ các dòng phân bổ.</span>
                  )}
                </label>
              </div>

              {(form.voucherType === "PAYMENT" || form.voucherType === "RECEIPT") && !isAdvanceReceivable && (
                <div className="text-xs font-bold text-slate-600 block">
                  {/* Chi trả trước bắt buộc khai: hạng mục này chính là hạng mục mà từng kỳ
                      phân bổ mang theo, để trống thì cả 12 kỳ rơi khỏi bảng Tổng hợp chi phí. */}
                  Hạng mục P&amp;L {isPrepaidAllocation ? "*" : <span className="font-medium text-slate-400">(không bắt buộc)</span>}
                  {/* Danh mục P&L dài vài chục dòng nên dùng ô chọn gõ-tìm thay dropdown thường. */}
                  <SearchableSelect
                    className="mt-1"
                    value={form.pnlItemCode}
                    onChange={(pnlItemCode) => setForm((value) => ({ ...value, pnlItemCode, departmentCode: "" }))}
                    placeholder="-- Chưa phân loại P&L --"
                    options={[
                      { value: "", label: "-- Chưa phân loại P&L --" },
                      ...(editingVoucher && form.pnlItemCode && !pnlItems.some((item) => item.code === form.pnlItemCode && item.status === "ACTIVE")
                        ? pnlItems
                            .filter((item) => item.code === form.pnlItemCode)
                            .map((item) => ({ value: item.code, label: `${item.name} (Đã ngừng)` }))
                        : []),
                      ...pnlItems
                        .filter((item) => item.status === "ACTIVE" && voucherPnlGroups.includes((item.group || "").toUpperCase()))
                        .map((item) => ({ value: item.code, label: `${item.code} - ${item.name}` })),
                      ...(form.voucherType === "RECEIPT"
                        ? pnlGroups
                            .filter((group) => (group.group || "").toUpperCase() === "OTHER_INCOME"
                              && !pnlItems.some((item) => item.status === "ACTIVE" && item.subGroup === group.code))
                            .map((group) => ({ value: group.code, label: `${group.code} - ${group.name} (nhóm)` }))
                        : []),
                    ]}
                  />
                  <span className="mt-1 block text-[11px] font-medium text-slate-500">
                    {isPrepaidAllocation
                      ? "Quyết định số phân bổ từng kỳ đứng ở dòng chi phí nào trên P&L; phiếu chi trả trước bắt buộc khai."
                      : form.voucherType === "RECEIPT"
                        ? "Khoản thu ngoài bán hàng (lãi ngân hàng, thanh lý tài sản, bồi thường): chọn hạng mục để tách dòng \"Thu nhập khác\" trên P&L. Để trống vẫn vào Thu nhập khác nhưng gom một cục."
                        : "Dùng để phân loại chi tiết trên báo cáo P&L; không thay thế khoản mục thu/chi của báo cáo dòng tiền."}
                  </span>
                  {form.voucherType === "PAYMENT" && (
                    <label className="mt-3 block">
                      Bộ phận *
                      <DepartmentSelect
                        value={form.departmentCode}
                        pnlItemCode={form.pnlItemCode}
                        items={pnlItems}
                        onChange={(departmentCode) => setForm((value) => ({ ...value, departmentCode }))}
                      />
                      <span className="mt-1 block text-[11px] font-medium text-slate-500">
                        Tự có theo hạng mục; chỉ đổi khi khoản này là của bộ phận khác.
                      </span>
                    </label>
                  )}
                </div>
              )}

              <label className="text-xs font-bold text-slate-600 block">
                Diễn giải *
                <textarea
                  value={form.description}
                  onChange={(event) => setForm((value) => ({ ...value, description: event.target.value }))}
                  className="mt-1 w-full border border-slate-300 rounded-lg px-3 py-2 text-sm h-20 resize-none focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                  required
                />
              </label>

              {message && (
                <div
                  className={`text-sm rounded-lg px-3.5 py-2.5 font-medium border flex items-center gap-2 ${
                    messageType === "error"
                      ? "bg-rose-50 border-rose-200 text-rose-700"
                      : "bg-emerald-50 border-emerald-200 text-emerald-700"
                  }`}
                >
                  <span className="material-symbols-outlined text-base shrink-0">
                    {messageType === "error" ? "error" : "check_circle"}
                  </span>
                  <span>{message}</span>
                </div>
              )}
              <div className="flex gap-2">
                {editingVoucher && (
                  <button type="button" onClick={resetForm} className="px-4 bg-white border border-slate-300 text-slate-600 hover:bg-slate-50 rounded-xl py-2.5 text-sm font-bold transition-all">Huỷ</button>
                )}
                <button disabled={saving} className="flex-1 bg-blue-600 hover:bg-blue-700 disabled:bg-blue-300 disabled:cursor-not-allowed text-white rounded-xl py-2.5 text-sm font-bold transition-all shadow-sm active:scale-[0.99]">
                  {saving ? "Đang lưu..." : editingVoucher ? "Lưu thay đổi" : "Tạo chứng từ"}
                </button>
              </div>
            </form>
          )}

          <section className="min-w-0 bg-white border border-slate-200 rounded-2xl shadow-sm overflow-hidden flex flex-col">
            <div className="p-5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 shrink-0">
              <div>
                <h2 className="font-bold text-slate-800">Danh sách {screenLabel.toLowerCase()}</h2>
                <p className="text-xs text-slate-500 mt-1">
                  {isBankChannel
                    ? "Chứng từ từ sao kê ở trạng thái chờ duyệt; chứng từ lập tay được duyệt ngay."
                    : "Phiếu tiền mặt được duyệt ngay khi lập. Tích chọn để in, duyệt, bỏ duyệt hoặc xoá hàng loạt."}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {selectedIds.length > 0 && (
                  <>
                    <span className="rounded-lg bg-blue-50 border border-blue-200 px-2.5 py-1.5 text-xs font-bold text-blue-700">
                      Đã chọn {selectedIds.length}
                    </span>
                    <button
                      type="button"
                      onClick={() => window.open(`/vouchers/print?ids=${selectedVouchers.map((voucher) => voucher.id).join(",")}`, "_blank", "noopener")}
                      className="rounded-lg border border-blue-200 bg-white px-3 py-1.5 text-xs font-bold text-blue-700 hover:bg-blue-50"
                    >
                      In {selectedVouchers.length} phiếu
                    </button>
                    {canApprove && (
                      <button
                        type="button"
                        disabled={bulkRunning || bulkApproveIds.length === 0}
                        onClick={() => openBulkDialog("APPROVE")}
                        className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
                      >
                        Duyệt ({bulkApproveIds.length})
                      </button>
                    )}
                    {canApprove && (
                      <button
                        type="button"
                        disabled={bulkRunning || bulkUnapproveIds.length === 0}
                        onClick={() => openBulkDialog("UNAPPROVE")}
                        className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-bold text-amber-700 hover:bg-amber-100 disabled:opacity-50"
                      >
                        Bỏ duyệt ({bulkUnapproveIds.length})
                      </button>
                    )}
                    {canDelete && (
                      <button
                        type="button"
                        disabled={bulkRunning || bulkDeleteIds.length === 0}
                        onClick={() => openBulkDialog("DELETE")}
                        className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-bold text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                      >
                        Xoá ({bulkDeleteIds.length})
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setSelectedIds([])}
                      className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-50"
                    >
                      Bỏ chọn
                    </button>
                  </>
                )}
                <button
                  type="button"
                  disabled={listLoading}
                  onClick={() => void loadVouchers(branchCode, appliedFilters, voucherPagination.page)}
                  className="rounded-lg border border-slate-200 px-3.5 py-1.5 text-xs font-bold hover:bg-slate-50 text-slate-700 transition-colors disabled:opacity-50"
                >
                  {listLoading ? "Đang tải..." : "Tải lại"}
                </button>
              </div>
            </div>
            <form onSubmit={applyVoucherFilters} className="flex flex-wrap items-end gap-3 border-b border-slate-200 bg-slate-50/70 px-5 py-3">
              <div className="min-w-[150px] flex-1 sm:max-w-[190px]">
                <label className="mb-1 block text-xs font-bold text-slate-600">Từ ngày</label>
                <DateInput
                  value={filterDraft.startDate}
                  onChange={(startDate) => {
                    setFilterDraft((current) => ({ ...current, startDate }));
                    setListError("");
                  }}
                  ariaLabel="Lọc chứng từ từ ngày"
                  className="w-full"
                />
              </div>
              <div className="min-w-[150px] flex-1 sm:max-w-[190px]">
                <label className="mb-1 block text-xs font-bold text-slate-600">Đến ngày</label>
                <DateInput
                  value={filterDraft.endDate}
                  onChange={(endDate) => {
                    setFilterDraft((current) => ({ ...current, endDate }));
                    setListError("");
                  }}
                  ariaLabel="Lọc chứng từ đến ngày"
                  className="w-full"
                />
              </div>
              <label className="min-w-[170px] flex-1 text-xs font-bold text-slate-600 sm:max-w-[210px]">
                Loại thu/chi
                <select
                  value={filterDraft.voucherType}
                  onChange={(event) => {
                    const voucherType = event.target.value as VoucherTypeFilter;
                    setFilterDraft((current) => ({
                      ...current,
                      voucherType,
                      // Khoản mục đang lọc có thể ngược loại với Thu/Chi vừa chọn -> bỏ lọc
                      // khoản mục thay vì để danh sách rỗng không rõ lý do.
                      categoryCode: voucherType === "ALL"
                        || categoryOptionsForType(voucherType).some((category) => category.code === current.categoryCode)
                        ? current.categoryCode
                        : "",
                    }));
                    setListError("");
                  }}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-normal text-slate-700 focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                >
                  <option value="ALL">Tất cả thu và chi</option>
                  <option value="RECEIPT">Thu</option>
                  <option value="PAYMENT">Chi</option>
                </select>
              </label>
              <label className="min-w-[190px] flex-1 text-xs font-bold text-slate-600 sm:max-w-[260px]">
                Khoản mục thu/chi
                <select
                  value={filterDraft.categoryCode}
                  onChange={(event) => {
                    setFilterDraft((current) => ({ ...current, categoryCode: event.target.value }));
                    setListError("");
                  }}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-normal text-slate-700 focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                >
                  <option value="">Tất cả khoản mục</option>
                  {categoryFilterOptions.map((category) => (
                    <option key={category.id || category.code} value={category.code}>
                      {category.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="min-w-[190px] flex-1 text-xs font-bold text-slate-600 sm:max-w-[260px]">
                Nguồn tiền
                <select
                  value={filterDraft.moneySourceCode}
                  onChange={(event) => {
                    setFilterDraft((current) => ({ ...current, moneySourceCode: event.target.value }));
                    setListError("");
                  }}
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-normal text-slate-700 focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                >
                  <option value="">Tất cả nguồn tiền</option>
                  {moneySourceSummaryGroups.length > 0 ? (
                    <>
                      <optgroup label="Nguồn tiền tổng">
                        {moneySourceSummaryGroups.map((group) => (
                          <option key={group.value} value={group.value} title={group.codes.join(", ")}>
                            {group.name} · Tổng {group.codes.length} nguồn
                            {branchCode === "ALL" && group.branch && group.branch !== "ALL" ? ` · ${storeLabel(group.branch)}` : ""}
                          </option>
                        ))}
                      </optgroup>
                      <optgroup label="Nguồn chi tiết">
                        {moneySourceFilterOptions.map((source) => (
                          <option key={source.id || source.code} value={source.code} title={moneySourceDebugLabel(source, storeLabel(source.branch || ""))}>
                            {moneySourceDisplayName(source)}
                            {branchCode === "ALL" && source.branch && source.branch !== "ALL" ? ` · ${storeLabel(source.branch)}` : ""}
                            {source.status && source.status !== "ACTIVE" ? " (Đã ngừng)" : ""}
                          </option>
                        ))}
                      </optgroup>
                    </>
                  ) : moneySourceFilterOptions.map((source) => (
                    <option key={source.id || source.code} value={source.code} title={moneySourceDebugLabel(source, storeLabel(source.branch || ""))}>
                      {moneySourceDisplayName(source)}
                      {branchCode === "ALL" && source.branch && source.branch !== "ALL" ? ` · ${storeLabel(source.branch)}` : ""}
                      {source.status && source.status !== "ACTIVE" ? " (Đã ngừng)" : ""}
                    </option>
                  ))}
                </select>
              </label>
              <label className="min-w-[190px] flex-1 text-xs font-bold text-slate-600 sm:max-w-[260px]">
                Đối tác
                <input
                  type="search"
                  value={filterDraft.partnerSearch || ""}
                  onChange={(event) => {
                    setFilterDraft((current) => ({ ...current, partnerSearch: event.target.value }));
                    setListError("");
                  }}
                  placeholder="Tên hoặc mã đối tác"
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-normal text-slate-700 focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                />
              </label>
              <label className="min-w-[190px] flex-1 text-xs font-bold text-slate-600 sm:max-w-[300px]">
                Nội dung
                <input
                  type="search"
                  value={filterDraft.contentSearch || ""}
                  onChange={(event) => {
                    setFilterDraft((current) => ({ ...current, contentSearch: event.target.value }));
                    setListError("");
                  }}
                  placeholder="Nội dung hoặc số chứng từ"
                  className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-normal text-slate-700 focus:border-blue-500 focus:ring-1 focus:ring-blue-500"
                />
              </label>
              <button
                type="submit"
                disabled={listLoading}
                className="h-[38px] rounded-lg bg-blue-600 px-4 text-sm font-bold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-blue-300"
              >
                {listLoading ? "Đang lọc..." : "Lọc dữ liệu"}
              </button>
              <button
                type="button"
                disabled={listLoading}
                onClick={resetVoucherFilters}
                className="h-[38px] rounded-lg border border-slate-300 bg-white px-4 text-sm font-bold text-slate-600 hover:bg-slate-50 disabled:opacity-50"
              >
                Xóa lọc
              </button>
              <button
                type="button"
                disabled={isExporting || listLoading}
                onClick={() => void exportVouchers()}
                title="Xuất đủ chứng từ của bộ lọc hiện tại, không chỉ trang đang xem"
                className="inline-flex h-[38px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 text-sm font-bold text-slate-600 hover:bg-slate-50 disabled:opacity-50"
              >
                <span className="material-symbols-outlined text-[18px]">download</span>
                {isExporting ? "Đang xuất..." : `Xuất Excel (${voucherPagination.totalCount})`}
              </button>
              {listError && <p className="w-full text-xs font-semibold text-rose-600">{listError}</p>}
            </form>
            {restrictedToOwn && (
              <div className="border-b border-slate-200 bg-slate-50 px-4 py-2 text-xs font-semibold text-slate-600">
                Tài khoản của bạn chỉ xem được chứng từ do chính bạn lập. Cần xem phiếu của người khác thì nhờ Admin bật quyền <b>view_all</b> cho vai trò của bạn ở màn Phân quyền.
              </div>
            )}
            {appliedFilters.partnerCode && (
              <div className="flex items-center justify-between border-b border-indigo-200 bg-indigo-50 px-4 py-2 text-xs font-semibold text-indigo-800">
                <span>Đang lọc phiếu của đối tác <b>{appliedFilters.partnerCode}</b> (tính cả phiếu phân bổ nhiều đối tác) — link từ bảng &quot;Chi theo đối tác&quot; trên báo cáo nguồn tiền.</span>
                <button
                  type="button"
                  onClick={resetVoucherFilters}
                  className="rounded-lg border border-indigo-300 bg-white px-2.5 py-1 font-bold text-indigo-800 hover:bg-indigo-100"
                >
                  Bỏ lọc
                </button>
              </div>
            )}
            {appliedFilters.missingCategory && (
              <div className="flex items-center justify-between border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs font-semibold text-amber-800">
                <span>Đang lọc các phiếu CHƯA có Khoản mục thu/chi — mở từng phiếu để bổ sung danh mục, dòng &quot;Chưa phân loại&quot; trên báo cáo sẽ giảm theo.</span>
                <button
                  type="button"
                  onClick={resetVoucherFilters}
                  className="rounded-lg border border-amber-300 bg-white px-2.5 py-1 font-bold text-amber-800 hover:bg-amber-100"
                >
                  Bỏ lọc
                </button>
              </div>
            )}
            <div className="h-[calc(100vh-245px)] min-h-[720px] max-h-[900px] overflow-auto overscroll-contain">
              <table className="w-full min-w-[890px] table-fixed text-left text-sm">
                <thead className="sticky top-0 z-10 bg-slate-50 text-slate-500 text-xs uppercase font-bold border-b border-slate-200 shadow-[0_1px_0_0_rgb(226_232_240)]">
                  <tr>
                    <th className="w-10 px-4 py-3 text-left">
                      <input
                        ref={selectAllRef}
                        type="checkbox"
                        title="Chọn tất cả phiếu trên trang này"
                        className="h-4 w-4 cursor-pointer accent-blue-600 disabled:cursor-not-allowed"
                        checked={allChecked}
                        disabled={vouchers.length === 0}
                        onChange={toggleSelectAll}
                      />
                    </th>
                    <th className="w-[200px] px-4 py-3 text-left">Chứng từ</th>
                    <th className="w-[180px] px-4 py-3 text-left">Đối tác</th>
                    {/* Bảng table-fixed nên cột không tự nới theo nội dung: cột 120px cũ không
                        chứa nổi số hàng tỷ ("3.928.699.540 đ" cần ~102px chữ + 32px padding).
                        190px đủ chỗ cho tới số 15 chữ số mà vẫn còn dư. */}
                    <th className="w-[190px] px-4 py-3 text-right whitespace-nowrap">Số tiền</th>
                    <th className="w-[135px] px-4 py-3 text-left">Trạng thái</th>
                    <th className="w-[145px] px-4 py-3 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {vouchers.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-10 text-center text-slate-400">
                        {listLoading ? "Đang tải danh sách..." : "Không có chứng từ phù hợp với bộ lọc."}
                      </td>
                    </tr>
                  ) : vouchers.map((voucher) => {
                    const lockReason = lockedForChange(voucher);
                    return (
                    <tr key={voucher.id} data-doc-code={voucher.code} className={`transition-colors ${voucher.code === focusCode ? focusRowClass : selectedIds.includes(voucher.id) ? "bg-blue-50/60" : "hover:bg-slate-50/80"}`}>
                      <td className="px-4 py-3.5 align-top">
                        <input
                          type="checkbox"
                          className="mt-1 h-4 w-4 cursor-pointer accent-blue-600 disabled:cursor-not-allowed"
                          checked={selectedIds.includes(voucher.id)}
                          title="Chọn chứng từ"
                          onChange={() => toggleSelect(voucher.id)}
                        />
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide ${
                            voucher.voucherType === "RECEIPT"
                              ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                              : "bg-rose-50 text-rose-700 border border-rose-200"
                          }`}>
                            {voucherTypeLabel(voucher.voucherType, documentChannel)}
                          </span>
                          {voucher.voucherType === "RECEIPT" && (
                            <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                              voucher.depositAction
                                ? "bg-amber-50 text-amber-700 border border-amber-200"
                                : "bg-blue-50 text-blue-700 border border-blue-200"
                            }`}>
                              {voucher.depositAction
                                ? "Tiền cọc"
                                : voucher.businessEffect === "SETTLEMENT"
                                  ? "Đối soát POS"
                                  : isBankChannel ? "Thu ngân hàng" : "Thu khác"}
                            </span>
                          )}
                          {voucher.debtAction === ADVANCE_RECEIVABLE_ACTION && (
                            <span
                              className="rounded border border-violet-200 bg-violet-50 px-1.5 py-0.5 text-[10px] font-bold text-violet-700"
                              title={`Chi hộ — thu lại của ${voucher.receivablePartnerName || voucher.receivablePartnerCode || "đối tác"}. Không tính vào chi phí.`}
                            >
                              Chi hộ
                            </span>
                          )}
                          {voucher.debtAction === PREPAID_ALLOCATION_ACTION && (
                            <span
                              className="rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[10px] font-bold text-indigo-700"
                              title={`Chi trả trước — treo chi phí trả trước, phân bổ ${formatPeriodCount(voucher.allocationMonths)} kỳ từ ${voucher.allocationStartPeriod || "?"} theo lịch PB-${voucher.code}. Không vào chi phí ngay trong kỳ chi.`}
                            >
                              Trả trước {formatPeriodCount(voucher.allocationMonths)} kỳ
                            </span>
                          )}
                          <CopyableText value={voucher.code}><b className="text-slate-800 font-semibold">{voucher.code}</b></CopyableText>
                        </div>
                        <p className="mt-0.5 text-xs leading-4 text-slate-500">{categoryName(voucher.categoryCode)}</p>
                        {voucher.pnlItemCode && (
                          <p className="mt-1 text-[11px] font-medium text-indigo-600">
                            P&amp;L: {pnlItemName(voucher.pnlItemCode)}{voucherDepartment(voucher) && ` · ${voucherDepartment(voucher)}`}
                          </p>
                        )}
                        <p className="mt-1 flex items-center gap-1.5 whitespace-nowrap text-xs leading-4 text-slate-500">
                          <span>{new Date(voucher.voucherDate).toLocaleDateString("vi-VN")}</span>
                          {voucher.shift && (
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-600">
                              {shiftLabel(voucher.shift)}
                            </span>
                          )}
                        </p>
                      </td>
                      <td className="px-4 py-3.5 align-top whitespace-normal break-words">
                        <b className="block text-slate-800 font-medium leading-5">
                          {voucher.partnerName}
                          {(voucher.partnerAllocations?.length || 0) > 0 && (
                            <span
                              className="ml-1.5 inline-block rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-bold text-indigo-700 align-middle"
                              title={voucher.partnerAllocations?.map((line) => `${line.partnerCode} — ${money(line.amount)} đ${line.debtReference ? ` (${line.debtReference})` : ""}`).join("\n")}
                            >
                              {voucher.partnerAllocations?.length} đối tác
                            </span>
                          )}
                        </b>
                        <p className="mt-0.5 text-xs leading-4 text-slate-500 whitespace-normal break-words">{voucher.description}</p>
                        {voucher.debtAction === PREPAID_ALLOCATION_ACTION && voucher.allocationStartPeriod && (
                          <p className="mt-1 text-[11px] font-medium text-indigo-600">
                            Phân bổ: <DocLink code={`PB-${voucher.code}`} /> · {formatPeriodCount(voucher.allocationMonths)} kỳ từ {voucher.allocationStartPeriod}
                          </p>
                        )}
                        {voucher.debtAction === ADVANCE_RECEIVABLE_ACTION && voucher.receivablePartnerCode && (
                          <p className="mt-1 text-[11px] font-medium text-violet-700">
                            Thu lại của: {voucher.receivablePartnerName || voucher.receivablePartnerCode} · <DocLink code={`CNTHU-${voucher.code}`} />
                          </p>
                        )}
                        {voucher.debtReference && (
                          <p className="mt-1 text-[11px] font-medium text-slate-600">Công nợ: <DocLink code={voucher.debtReference} /></p>
                        )}
                        {voucher.debtAction === PARTNER_COLLECTION_ACTION && (
                          <p className="mt-1 text-[11px] font-medium text-violet-700">
                            Thu lại tiền chi hộ theo đối tác — tự gạch khoản phải thu đang mở của {voucher.partnerName}
                          </p>
                        )}
                        {isBankChannel && (
                          <p className="mt-1 text-[11px] font-medium text-blue-700">
                            Tài khoản: {voucher.moneySourceCode}
                            {voucher.sourceDocumentCode ? ` · POS: ${voucher.sourceDocumentCode}` : ""}
                          </p>
                        )}
                      </td>
                      <td className="px-4 py-3.5 text-right font-bold text-slate-900 whitespace-nowrap tabular-nums">{money(voucher.amount)} đ</td>
                      <td className="px-4 py-3.5 whitespace-nowrap">
                        <span className={`text-[11px] font-bold px-2.5 py-1 rounded-full uppercase tracking-wider ${
                          voucher.status === "APPROVED"
                            ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                            : voucher.status === "DRAFT" || voucher.status === "PENDING_REVIEW"
                            ? "bg-amber-50 text-amber-700 border border-amber-200"
                            : "bg-rose-50 text-rose-700 border border-rose-200"
                        }`}>
                          {voucher.status === "APPROVED" ? "Đã duyệt" : voucher.status === "DRAFT" ? "Bản nháp" : voucher.status}
                        </span>
                      </td>
                      <td className="px-4 py-3.5 text-right align-top whitespace-nowrap space-x-1.5">
                        <button onClick={() => window.open(`/vouchers/${voucher.id}/print`, "_blank")} className="px-2.5 py-1 bg-blue-50 text-blue-700 hover:bg-blue-100 border border-blue-200 rounded-lg text-xs font-bold transition-colors">In</button>
                        <RowActions
                          session={user}
                          module={moduleHref}
                          compact
                          onEdit={() => startEditVoucher(voucher)}
                          onDelete={() => {
                            setDeleteError(null);
                            setDeletingVoucher(voucher);
                          }}
                          editDisabledReason={lockReason}
                          deleteDisabledReason={lockReason}
                        />
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-5 py-3 text-xs text-slate-600">
              <span>
                Trang <b>{voucherPagination.page}</b>/{voucherPagination.totalPages} · Tổng <b>{voucherPagination.totalCount}</b> chứng từ
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={listLoading || voucherPagination.page <= 1}
                  onClick={() => changeVoucherPage(voucherPagination.page - 1)}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-bold hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Trang trước
                </button>
                <button
                  type="button"
                  disabled={listLoading || voucherPagination.page >= voucherPagination.totalPages}
                  onClick={() => changeVoucherPage(voucherPagination.page + 1)}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-bold hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Trang sau
                </button>
              </div>
            </div>
          </section>
        </main>
      </div>

      {bulkDialog && (
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-slate-950/45 p-4" role="dialog" aria-modal="true" aria-labelledby="bulk-action-title">
          <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wider text-blue-600">Thao tác hàng loạt</p>
                <h3 id="bulk-action-title" className="mt-1 text-base font-bold text-slate-900">
                  {bulkDialog.kind === "APPROVE"
                    ? `Duyệt ${bulkDialog.ids.length} chứng từ?`
                    : bulkDialog.kind === "UNAPPROVE"
                      ? `Bỏ duyệt ${bulkDialog.ids.length} chứng từ?`
                      : `Xoá ${bulkDialog.ids.length} chứng từ?`}
                </h3>
                <p className="mt-1 text-xs text-slate-500">
                  {vouchers
                    .filter((voucher) => bulkDialog.ids.includes(voucher.id))
                    .slice(0, 4)
                    .map((voucher) => voucher.code)
                    .join(", ")}
                  {bulkDialog.ids.length > 4 ? ` và ${bulkDialog.ids.length - 4} phiếu khác` : ""}
                </p>
              </div>
              <button
                type="button"
                disabled={bulkRunning}
                onClick={closeBulkDialog}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 disabled:opacity-50"
                aria-label="Đóng"
              >
                <span className="material-symbols-outlined text-xl">close</span>
              </button>
            </div>

            <div className="space-y-4 px-5 py-4">
              <p className={`rounded-xl border px-3 py-2.5 text-xs leading-5 ${
                bulkDialog.kind === "APPROVE"
                  ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                  : "border-amber-200 bg-amber-50 text-amber-800"
              }`}>
                {bulkDialog.kind === "APPROVE"
                  ? "Các chứng từ sẽ được duyệt và ghi nhận các hệ quả liên quan vào sổ quỹ."
                  : bulkDialog.kind === "UNAPPROVE"
                    ? "Các chứng từ sẽ về Bản nháp; dòng tiền, tiền cọc, công nợ và phân bổ liên quan sẽ được hoàn tác."
                    : "Các chứng từ đã duyệt sẽ được hoàn tác hệ quả liên quan trước khi chuyển vào Thùng rác."}
              </p>

              {bulkDialog.kind !== "APPROVE" && (
                <div>
                  <label htmlFor="bulk-action-reason" className="text-sm font-bold text-slate-700">
                    Lý do {bulkDialog.requiresReason
                      ? <span className="text-rose-600">*</span>
                      : <span className="font-normal text-slate-400">(không bắt buộc)</span>}
                  </label>
                  <textarea
                    id="bulk-action-reason"
                    autoFocus
                    value={bulkReason}
                    onChange={(event) => {
                      setBulkReason(event.target.value);
                      if (bulkDialogError) setBulkDialogError("");
                    }}
                    rows={3}
                    placeholder={bulkDialog.requiresReason
                      ? "Nhập lý do xử lý chứng từ ngày cũ..."
                      : "VD: Điều chỉnh phiếu nhập nhầm"}
                    className="mt-2 w-full resize-none rounded-xl border border-slate-300 px-3 py-2.5 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
                  />
                  {bulkDialog.requiresReason && (
                    <p className={`mt-1 text-[11px] font-medium ${bulkReason.trim() ? "text-emerald-600" : "text-rose-600"}`}>
                      {bulkReason.trim() ? "Đã nhập lý do." : "Lý do là bắt buộc."}
                    </p>
                  )}
                </div>
              )}

              {bulkDialogError && (
                <p className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-sm font-semibold text-rose-700">
                  {bulkDialogError}
                </p>
              )}
            </div>

            <div className="flex justify-end gap-2 border-t border-slate-200 bg-slate-50 px-5 py-4">
              <button
                type="button"
                disabled={bulkRunning}
                onClick={closeBulkDialog}
                className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-bold text-slate-600 hover:bg-slate-50 disabled:opacity-50"
              >
                Huỷ
              </button>
              <button
                type="button"
                disabled={bulkRunning || (bulkDialog.requiresReason && !bulkReason.trim())}
                onClick={() => void runBulk()}
                className={`rounded-xl px-4 py-2 text-sm font-bold text-white disabled:cursor-not-allowed disabled:opacity-50 ${
                  bulkDialog.kind === "APPROVE"
                    ? "bg-emerald-600 hover:bg-emerald-700"
                    : bulkDialog.kind === "UNAPPROVE"
                      ? "bg-amber-600 hover:bg-amber-700"
                      : "bg-rose-600 hover:bg-rose-700"
                }`}
              >
                {bulkRunning
                  ? "Đang xử lý..."
                  : bulkDialog.kind === "APPROVE"
                    ? "Xác nhận duyệt"
                    : bulkDialog.kind === "UNAPPROVE"
                      ? "Xác nhận bỏ duyệt"
                      : "Xác nhận xoá"}
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmDeleteDialog
        open={Boolean(deletingVoucher)}
        title={`Xoá chứng từ ${deletingVoucher?.code || ""}?`}
        description={deletingVoucher ? `${deletingVoucher.partnerName} · ${money(deletingVoucher.amount)} đ` : undefined}
        submitting={deleting}
        error={deleteError}
        onCancel={() => {
          setDeletingVoucher(null);
          setDeleteError(null);
        }}
        onConfirm={confirmDeleteVoucher}
      />

      {pastEditDialogOpen && editingVoucher && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/45 p-4" role="dialog" aria-modal="true" aria-labelledby="past-edit-title">
          <div className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-start justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <p className="text-[11px] font-bold uppercase tracking-wider text-amber-600">Phiếu đã qua ngày</p>
                <h3 id="past-edit-title" className="mt-1 text-base font-bold text-slate-900">Lý do chỉnh sửa phiếu ngày cũ</h3>
                <p className="mt-1 text-xs text-slate-500">
                  {editingVoucher.code} · {new Date(editingVoucher.voucherDate).toLocaleDateString("vi-VN")}
                </p>
              </div>
              <button
                type="button"
                disabled={saving}
                onClick={() => setPastEditDialogOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600 disabled:opacity-50"
                aria-label="Đóng"
              >
                <span className="material-symbols-outlined text-xl">close</span>
              </button>
            </div>
            <div className="space-y-3 px-5 py-4">
              <p className="text-xs leading-5 text-slate-600">
                Sau khi lưu, hệ thống sẽ tự động duyệt lại phiếu và ghi dữ liệu trước/sau cùng lý do này vào Audit Log.
              </p>
              <textarea
                autoFocus
                value={pastEditReason}
                onChange={(event) => {
                  setPastEditReason(event.target.value);
                  if (pastEditError) setPastEditError("");
                }}
                placeholder="Nhập lý do chỉnh sửa..."
                className="h-28 w-full resize-none rounded-xl border border-slate-300 px-3 py-2.5 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
              />
              <div className="flex items-center justify-between gap-3">
                <span className={`text-[11px] font-medium ${pastEditReason.trim() ? "text-emerald-600" : "text-rose-600"}`}>
                  {pastEditReason.trim() ? "Đã nhập lý do." : "Lý do là bắt buộc."}
                </span>
                {pastEditError && <span className="text-right text-xs font-semibold text-rose-600">{pastEditError}</span>}
              </div>
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-200 bg-slate-50 px-5 py-4">
              <button
                type="button"
                disabled={saving}
                onClick={() => setPastEditDialogOpen(false)}
                className="rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-bold text-slate-600 hover:bg-slate-50 disabled:opacity-50"
              >
                Huỷ
              </button>
              <button
                type="button"
                disabled={saving || !pastEditReason.trim()}
                onClick={() => void confirmPastEdit()}
                className="rounded-xl bg-blue-600 px-4 py-2 text-sm font-bold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-blue-300"
              >
                {saving ? "Đang lưu..." : "Lưu và tự động duyệt lại"}
              </button>
            </div>
          </div>
        </div>
      )}
    </ModuleFrame>
  );
}

export default function VouchersPage() {
  return <VoucherManagementPage documentChannel="CASH" />;
}
