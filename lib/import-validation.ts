import { hasAllBranches } from "@/lib/branch-scope";
import { claimedGrossOf } from "@/lib/wallet-claimed-gross";
import { prisma, prismaRaw } from "@/lib/prisma";
import { EQUITY_OPENING_TYPES, isEquityOpeningType, openingAmountAllowsNegative } from "@/lib/balance-sheet";
import { assertBranchAccess } from "@/lib/accounting";
import { INVENTORY_ITEM_UPDATE_TEMPLATE, isMasterDataImportType, normalizeHeader, type ImportType } from "@/lib/import-templates";
import { parseImportDate, type ParsedImportResult, type ParsedImportRow } from "@/lib/import-parser";
import type { DemoSession } from "@/lib/auth-demo";
import { isInboundStockType, isOutboundStockType, isStockTransactionType, isWasteSubType, latestKnownUnitCost, normalizeStockTransactionType, normalizeWasteSubType } from "@/lib/inventory-stock";
import { parseVatRate, resolveVatAmount, VAT_RATE_CODES, vatAmountOf, vatRateLabel } from "@/lib/inventory-vat";
import { roundVnd } from "@/lib/money-rounding";
import { resolveOpeningAsset } from "@/lib/opening-asset";
import { branchGoLiveDays, isBeforeGoLive } from "@/lib/wallet-go-live";
import { normalizeCashflowCategoryType, normalizeRevenueExpenseGroup } from "@/lib/voucher-rules";
import { ensureRevenuePosReference, revenuePosReferenceKey } from "@/lib/revenue-pos-reference";
import { REVENUE_COMPONENT_CATEGORIES } from "@/lib/revenue-pos-journal";
import { loadItemRevenueGroupResolver, loadNonInventoryRevenueGroups, loadRevenueCategoryIndex, REVENUE_PNL_GROUP_FALLBACKS, revenueKindFromText, tracksInventory, type CategoryLookupClient } from "@/lib/revenue-source";
import { bankStatementSuspectKey, groupBankStatementRows, type BankStatementImportGroup } from "@/lib/bank-statement-import";
import { isPeriodLocked } from "@/lib/phase3";
import { normalizeMoneySourceGroup } from "@/lib/money-sources";
import { DEBT_EXPENSE_TYPE_ERROR, parseDebtExpenseType } from "@/lib/debt-expense-type";
import { moneySourceBranchCode, resolveTransferMoneySource } from "@/lib/internal-transfer";
import { bankStatementSpecialCategory } from "@/lib/bank-statement-category";
import { evaluateBankStatementAutoApproval } from "@/lib/bank-statement-auto-approval";
import {
  parseSettlementRevenueRange,
  resolveWalletFromDescription,
  walletKeywordsInText,
} from "@/lib/bank-statement-wallet-hints";
import { selectWalletDeclaredRevenue, walletRevenueBucket } from "@/lib/wallet-revenue-reconciliation";
import { vietnamBusinessDayBounds, vietnamBusinessDayKey } from "@/lib/revenue-date";
import { INVENTORY_ITEM_TYPES, isWarehouseStocktakeItemType } from "@/lib/inventory-scope";
import { semiFinishedWithRecipeChecker } from "@/lib/explosion-sources";
import { conversionRateForUnit } from "@/lib/unit-conversion";

type MasterItem = {
  type: string;
  code: string;
  name: string;
  group?: string | null;
  partnerType?: string | null;
  branch: string | null;
  status: string;
  accountNo?: string | null;
  settlementBankCode?: string | null;
};

function text(value: unknown) {
  return String(value || "").trim();
}

function numberValue(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeChoice(value: unknown, choices: Record<string, string>) {
  const normalized = normalizeHeader(text(value));
  return choices[normalized] || text(value).toUpperCase();
}

function normalizeItemType(value: unknown) {
  const normalized = normalizeHeader(text(value));
  const choices: Record<string, string> = {
    material: "RAW_MATERIAL",
    raw: "RAW_MATERIAL",
    nvl: "RAW_MATERIAL",
    "nguyen lieu": "RAW_MATERIAL",
    raw_material: "RAW_MATERIAL",
    btp: "SEMI_FINISHED",
    semi: "SEMI_FINISHED",
    "ban thanh pham": "SEMI_FINISHED",
    semi_finished: "SEMI_FINISHED",
    tp: "FINISHED",
    product: "FINISHED",
    "thanh pham": "FINISHED",
    finished: "FINISHED",
    packaging: "PACKAGING",
    baobi: "PACKAGING",
    "bao bi": "PACKAGING",
    goods: "GOODS",
    "hang hoa": "GOODS",
    hanghoa: "GOODS",
    uniform: "UNIFORM",
    "dong phuc": "UNIFORM",
    // normalizeHeader bỏ chữ "đ" (không tách dấu được) nên "Đồng phục" thành "ong phuc".
    "ong phuc": "UNIFORM",
    tool: "TOOL",
    ccdc: "TOOL",
    asset: "ASSET",
    "tai san": "ASSET",
  };
  return choices[normalized] || text(value).toUpperCase();
}

function resolveMaster(
  items: MasterItem[],
  type: string,
  rawValue: unknown,
  branchCode?: string,
) {
  const value = text(rawValue);
  if (!value) return null;
  const normalized = normalizeHeader(value);
  const requestedBranch = text(branchCode).toUpperCase();
  const candidates = items.filter(
    (item) => item.type === type && item.status === "ACTIVE" &&
      (item.code.toUpperCase() === value.toUpperCase() || normalizeHeader(item.name) === normalized),
  );
  if (!requestedBranch || requestedBranch === "ALL") return candidates[0] || null;
  return candidates.find((item) => text(item.branch).toUpperCase() === requestedBranch) ||
    candidates.find((item) => !item.branch || text(item.branch).toUpperCase() === "ALL") ||
    null;
}

function addError(row: ParsedImportRow, message: string) {
  if (!row.errors.includes(message)) row.errors.push(message);
}

function addWarning(row: ParsedImportRow, message: string) {
  row.warnings = row.warnings || [];
  if (!row.warnings.includes(message)) row.warnings.push(message);
}

/**
 * Kỳ kế toán trên file: chuẩn hoá về YYYY-MM trước khi chấm lỗi.
 *
 * Excel rất hay tự nuốt ô "2026-10" thành một ngày rồi xuất ra serial (46296.29...), và kế
 * toán cũng quen gõ "10/2026". Bắt lỗi thẳng những giá trị đó chỉ khiến người nhập loay hoay
 * sửa định dạng ô, trong khi ý họ đã rõ ràng.
 */
function validatePeriod(row: ParsedImportRow, field: string, label: string) {
  const raw = row.values[field];
  const value = text(raw);
  if (!value) return;
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return;

  const slash = /^(0?[1-9]|1[0-2])[/-](\d{4})$/.exec(value);
  if (slash) {
    row.values[field] = `${slash[2]}-${String(Number(slash[1])).padStart(2, "0")}`;
    return;
  }
  // Serial ngày của Excel có thể tới đây dưới dạng chuỗi ("46296.29..."). Chỉ nhận dải serial
  // của các năm đời thật (1954 - 2119) để "202610" gõ liền không bị hiểu thành một ngày.
  const numeric = Number(value);
  const serial = Number.isFinite(numeric) && numeric >= 20000 && numeric <= 80000 ? numeric : null;
  const parsed = parseImportDate(serial ?? (typeof raw === "string" ? value : raw));
  if (parsed) {
    row.values[field] = `${parsed.getUTCFullYear()}-${String(parsed.getUTCMonth() + 1).padStart(2, "0")}`;
    return;
  }
  addError(row, `${label} phải có dạng YYYY-MM`);
}

/**
 * Máy bán hàng ghi tên cửa hàng đầy đủ ("NAM MÊ Kitchen & Bar") thay vì mã ("NME"), nên khớp
 * thêm theo tên bắt đầu bằng tên trong danh mục. Chỉ nhận khi đúng một cửa hàng khớp, để không
 * đoán nhầm khi có hai cửa hàng tên gần giống nhau.
 */
function resolveBranchByName(masterItems: MasterItem[], rawValue: string) {
  const normalized = normalizeHeader(rawValue);
  if (!normalized) return null;
  const matches = masterItems.filter((item) => {
    if (item.type !== "BRANCH" || item.status !== "ACTIVE") return false;
    const name = normalizeHeader(item.name);
    return Boolean(name) && normalized.startsWith(name);
  });
  return matches.length === 1 ? matches[0] : null;
}

function validateBranch(row: ParsedImportRow, session: DemoSession, masterItems: MasterItem[]) {
  const rawBranch = text(row.values.branch_code);
  const branch = resolveMaster(masterItems, "BRANCH", rawBranch) || resolveBranchByName(masterItems, rawBranch);
  const branchCode = (branch?.code || rawBranch).toUpperCase();
  row.values.branch_code = branchCode;
  // Với các loại import này, cửa hàng nằm trong CỘT của từng dòng file — màn hình không có ô
  // chọn nào cả. Thông báo cũ "không được chọn Admin / Tất cả cửa hàng" làm người dùng đi tìm
  // một dropdown không tồn tại; phải chỉ thẳng vào ô cần sửa trong file.
  if (!branchCode) {
    // Cột bắt buộc đã có sẵn lỗi "Cửa hàng là bắt buộc" từ bước đọc file — không chồng thêm.
    if (!row.errors.some((message) => message.includes("Cửa hàng là bắt buộc"))) {
      addError(row, "Ô Cửa hàng của dòng này đang trống — điền mã (NME, ASA...) hoặc tên cửa hàng vào cột Cửa hàng trong file");
    }
    return;
  }
  if (branchCode === "ALL") {
    addError(row, `Cột Cửa hàng đang là [${rawBranch}] — phải ghi một cửa hàng cụ thể (mã NME/ASA... hoặc tên đầy đủ), không dùng ALL`);
    return;
  }
  try {
    assertBranchAccess(session, branchCode);
  } catch (error) {
    addError(row, error instanceof Error ? error.message : "Không có quyền với chi nhánh import");
  }
  if (!branch) addError(row, `Cửa hàng [${branchCode}] không tồn tại hoặc ngưng hoạt động`);
}

function validateVoucher(row: ParsedImportRow, masterItems: MasterItem[]) {
  const voucherType = text(row.values.voucher_type).toUpperCase();
  row.values.voucher_type = voucherType;
  if (!['RECEIPT', 'PAYMENT'].includes(voucherType)) addError(row, "Loại phiếu chỉ được là RECEIPT hoặc PAYMENT");
  if (numberValue(row.values.amount) <= 0) addError(row, "Số tiền phải lớn hơn 0");

  const branchCode = text(row.values.branch_code);
  const sourceScope = normalizeChoice(row.values.source_scope || "EXTERNAL", {
    "noi bo": "INTERNAL",
    "ben trong": "INTERNAL",
    internal: "INTERNAL",
    "ben ngoai": "EXTERNAL",
    external: "EXTERNAL",
  });
  row.values.source_scope = sourceScope;
  if (!['INTERNAL', 'EXTERNAL'].includes(sourceScope)) addError(row, "Loại nguồn chỉ được là Nội bộ hoặc Bên ngoài");

  const moneySource = resolveMaster(masterItems, "MONEY_SOURCE", row.values.money_source_code, branchCode);
  if (!moneySource) addError(row, `Nguồn tiền [${text(row.values.money_source_code)}] không tồn tại hoặc ngưng hoạt động`);
  else row.values.money_source_code = moneySource.code;

  const category = resolveMaster(masterItems, "REVENUE_EXPENSE_CATEGORY", row.values.category_code, branchCode);
  if (!category) addError(row, `Loại thu/chi [${text(row.values.category_code)}] không tồn tại hoặc ngưng hoạt động`);
  else {
    row.values.category_code = category.code;
    if (normalizeCashflowCategoryType(category.group) !== voucherType) {
      addError(row, voucherType === "RECEIPT"
        ? `Phiếu thu phải chọn danh mục loại Thu, [${category.code}] đang là loại Chi`
        : `Phiếu chi phải chọn danh mục loại Chi, [${category.code}] đang là loại Thu`);
    }
  }

  const partnerInput = row.values.partner_code || row.values.partner_name;
  const partner = resolveMaster(masterItems, "PARTNER", partnerInput, branchCode);
  if (partner) {
    row.values.partner_code = partner.code;
    row.values.partner_name = partner.name;
  } else if (text(partnerInput)) {
    addError(row, `Đối tượng [${text(partnerInput)}] không tồn tại hoặc ngưng hoạt động`);
  } else {
    addError(row, "Mã hoặc tên khách hàng/nhà cung cấp là bắt buộc");
  }

  const categoryHint = normalizeHeader(`${category?.code || ""} ${category?.name || ""}`);
  let depositAction = normalizeChoice(row.values.deposit_action, {
    "thu tien coc": "COLLECT",
    "nhan tien coc": "COLLECT",
    "khach chuyen bo sung": "SUPPLEMENT",
    "chuyen bo sung": "SUPPLEMENT",
    supplement: "SUPPLEMENT",
    collect: "COLLECT",
    "tru coc": "OFFSET",
    "can tru vao bill": "OFFSET",
    "can tru bill": "OFFSET",
    "can tru tien coc": "OFFSET",
    offset: "OFFSET",
    "hoan coc": "REFUND",
    "hoan coc khi khach thanh toan lai": "REFUND",
    "hoan coc khi cty khach thanh toan lai": "REFUND",
    "hoan coc do khong co phat sinh": "REFUND",
    refund: "REFUND",
    "chuyen doanh thu": "REVENUE",
    "ghi nhan doanh thu": "REVENUE",
    revenue: "REVENUE",
  });
  // "datcoc" bắt các mã kiểu THU_DATCOC (chuẩn hóa thành "thu datcoc", không tách được từ).
  if (!depositAction && (categoryHint.includes("tien coc") || categoryHint.includes("dat coc") || categoryHint.includes("datcoc") || categoryHint.includes("deposit"))) {
    depositAction = voucherType === "RECEIPT" ? "COLLECT" : "REFUND";
  }
  row.values.deposit_action = depositAction || null;
  if (depositAction && !['COLLECT', 'SUPPLEMENT', 'OFFSET', 'REFUND', 'REVENUE'].includes(depositAction)) {
    addError(row, "Xử lý tiền cọc chỉ được là COLLECT, SUPPLEMENT, OFFSET, REFUND hoặc REVENUE");
  }
  if (['OFFSET', 'REFUND', 'REVENUE'].includes(depositAction) && !text(row.values.deposit_code)) {
    addError(row, "Trừ/hoàn/chuyển doanh thu tiền cọc bắt buộc có Mã tiền cọc");
  }
  if (depositAction === "COLLECT" && voucherType !== "RECEIPT") addError(row, "Thu tiền cọc phải dùng phiếu Thu");
  if (depositAction === "SUPPLEMENT" && voucherType !== "RECEIPT") addError(row, "Khách chuyển bổ sung tiền cọc phải dùng phiếu Thu");
  if (depositAction === "REFUND" && voucherType !== "PAYMENT") addError(row, "Hoàn tiền cọc phải dùng phiếu Chi");

  const debtAction = normalizeChoice(row.values.debt_action, {
    "giam cong no": "SETTLE",
    "thanh toan cong no": "SETTLE",
    settle: "SETTLE",
  });
  row.values.debt_action = debtAction || (text(row.values.debt_reference) ? "SETTLE" : null);
  if (row.values.debt_action && row.values.debt_action !== "SETTLE") addError(row, "Xử lý công nợ hiện chỉ hỗ trợ SETTLE");
  if (row.values.debt_action === "SETTLE" && !text(row.values.debt_reference)) addError(row, "Thanh toán công nợ bắt buộc có Mã công nợ");

  const allocationMonths = numberValue(row.values.allocation_months);
  if (allocationMonths < 0) addError(row, "Số kỳ phân bổ không được âm");
  if (allocationMonths > 1) {
    validatePeriod(row, "allocation_start_period", "Kỳ bắt đầu phân bổ");
    if (!text(row.values.allocation_start_period)) addError(row, "Chi phí phân bổ bắt buộc có kỳ bắt đầu");
    if (voucherType !== "PAYMENT") addError(row, "Chi phí phân bổ chỉ áp dụng cho phiếu Chi");
  }
}

function validateTransfer(row: ParsedImportRow, masterItems: MasterItem[], session: DemoSession) {
  if (numberValue(row.values.amount) <= 0) addError(row, "Số tiền phải lớn hơn 0");
  const branchCode = text(row.values.branch_code).toUpperCase();
  // Nguồn tiền được phép thuộc cửa hàng KHÁC cửa hàng của dòng: tiền chạy qua lại giữa hai
  // nhà hàng là nghiệp vụ có thật (Asa chi hộ Nam Mê), trước đây bị chặn thẳng ở preview.
  const moneySources = masterItems.filter((item) => item.type === "MONEY_SOURCE");
  const from = resolveTransferMoneySource(moneySources, row.values.from_money_source_code, branchCode);
  const to = resolveTransferMoneySource(moneySources, row.values.to_money_source_code, branchCode);
  if (from.ambiguous) addError(row, `Nguồn chuyển [${text(row.values.from_money_source_code)}] đang có ở nhiều cửa hàng — ghi đúng mã nguồn tiền của cửa hàng cần dùng`);
  else if (!from.source) addError(row, `Nguồn chuyển [${text(row.values.from_money_source_code)}] không tồn tại hoặc đã ngưng hoạt động`);
  else row.values.from_money_source_code = from.source.code;
  if (to.ambiguous) addError(row, `Nguồn nhận [${text(row.values.to_money_source_code)}] đang có ở nhiều cửa hàng — ghi đúng mã nguồn tiền của cửa hàng cần dùng`);
  else if (!to.source) addError(row, `Nguồn nhận [${text(row.values.to_money_source_code)}] không tồn tại hoặc đã ngưng hoạt động`);
  else row.values.to_money_source_code = to.source.code;
  if (from.source && to.source && from.source.code === to.source.code) addError(row, "Nguồn chuyển và nguồn nhận không được giống nhau");
  if (!from.source || !to.source) return;

  const fromBranch = moneySourceBranchCode(from.source, branchCode);
  const toBranch = moneySourceBranchCode(to.source, branchCode);
  row.values.from_branch_code = fromBranch;
  row.values.to_branch_code = toBranch;
  if (fromBranch === toBranch) {
    // Cả hai nguồn cùng thuộc một cửa hàng khác hẳn cột Cửa hàng: dòng đang khai nhầm cửa hàng.
    if (branchCode && fromBranch !== branchCode) {
      addError(row, `Nguồn chuyển và nguồn nhận đều thuộc cửa hàng [${fromBranch}], không phải cửa hàng [${branchCode}] của dòng`);
    }
    return;
  }

  // Điều tiền liên nhà hàng: ghi sổ vào cả hai bên nên phải có quyền và phải là cửa hàng thật.
  if (branchCode && branchCode !== fromBranch && branchCode !== toBranch) {
    addError(row, `Cửa hàng [${branchCode}] của dòng không phải bên chuyển [${fromBranch}] cũng không phải bên nhận [${toBranch}]`);
  }
  for (const branch of [fromBranch, toBranch]) {
    if (!resolveMaster(masterItems, "BRANCH", branch)) {
      addError(row, `Cửa hàng [${branch}] của nguồn tiền không tồn tại hoặc ngưng hoạt động`);
      continue;
    }
    try {
      assertBranchAccess(session, branch);
    } catch (error) {
      addError(row, error instanceof Error ? error.message : `Không có quyền với cửa hàng ${branch}`);
    }
  }
}

function validateDebt(row: ParsedImportRow, masterItems: MasterItem[]) {
  const debtType = normalizeChoice(row.values.debt_type, {
    "phai thu": "RECEIVABLE",
    receivable: "RECEIVABLE",
    ar: "RECEIVABLE",
    "phai tra": "PAYABLE",
    payable: "PAYABLE",
    ap: "PAYABLE",
  });
  const partnerGroup = normalizeChoice(row.values.partner_group, {
    "noi bo": "INTERNAL",
    "ben trong": "INTERNAL",
    internal: "INTERNAL",
    "ben ngoai": "EXTERNAL",
    external: "EXTERNAL",
  });
  row.values.debt_type = debtType;
  row.values.partner_group = partnerGroup;
  if (!['RECEIVABLE', 'PAYABLE'].includes(debtType)) addError(row, "Loại công nợ phải là Phải thu hoặc Phải trả");
  if (!['INTERNAL', 'EXTERNAL'].includes(partnerGroup)) addError(row, "Nhóm đối tượng phải là Nội bộ hoặc Bên ngoài");
  if (numberValue(row.values.amount) <= 0) addError(row, "Số tiền công nợ phải lớn hơn 0");
  const partner = resolveMaster(masterItems, "PARTNER", row.values.partner_code || row.values.partner_name, text(row.values.branch_code));
  if (!partner) addError(row, `Đối tượng [${text(row.values.partner_code || row.values.partner_name)}] không tồn tại`);
  else {
    row.values.partner_code = partner.code;
    row.values.partner_name = partner.name;
  }
  const allocationMonths = numberValue(row.values.allocation_months);
  if (allocationMonths > 1) {
    validatePeriod(row, "allocation_start_period", "Kỳ bắt đầu phân bổ");
    if (!text(row.values.allocation_start_period)) addError(row, "Công nợ phân bổ bắt buộc có kỳ bắt đầu");
  }

  // "Loại phát sinh" quyết định khoản phải trả có ghi chi phí lên P&L hay chỉ là số dư mang
  // sang. Khai chữ lạ mà đoán bừa là lệch hẳn một dòng chi phí, nên chặn ngay ở xem trước.
  const expenseType = parseDebtExpenseType(row.values.expense_type);
  if (expenseType === null) addError(row, DEBT_EXPENSE_TYPE_ERROR);
  if (debtType === "PAYABLE" && expenseType === "INCURRED" && allocationMonths > 1) {
    addError(row, 'Khoản đã khai "Số kỳ phân bổ" thì chi phí vào P&L dần theo lịch phân bổ — bỏ cột "Loại phát sinh" hoặc bỏ số kỳ phân bổ, khai cả hai là ghi chi phí hai lần.');
  }
  const pnlItemCode = text(row.values.pnl_item_code);
  if (pnlItemCode) {
    if (debtType !== "PAYABLE") {
      addError(row, "Hạng mục P&L chỉ khai cho công nợ Phải trả");
    } else {
      const pnlItem = resolveMaster(masterItems, "PNL_ITEM", pnlItemCode);
      if (!pnlItem) addError(row, `Hạng mục P&L [${pnlItemCode}] không tồn tại`);
      else row.values.pnl_item_code = pnlItem.code;
    }
  }
  // Chi phí phát sinh mà không có hạng mục thì lên P&L nằm ở rổ chưa phân loại — cảnh báo sớm
  // còn hơn để kế toán đi tìm sau.
  if (debtType === "PAYABLE" && expenseType === "INCURRED" && !pnlItemCode && !text(row.values.category_code)) {
    addError(row, 'Khoản "Phát sinh" phải khai Hạng mục P&L hoặc Loại chi phí, nếu không chi phí lên P&L không biết xếp vào dòng nào');
  }
}

function validateInventoryTransaction(
  row: ParsedImportRow,
  masterItems: MasterItem[],
  inventoryItems: Array<{
    code: string;
    itemType?: string;
    status: string;
    unit: string;
    unitConversions: Array<{ unitCode: string; conversionRate: number }>;
  }>,
) {
  // Cột "NCC / Đối tượng" giờ được ghi thật vào phiếu — khai sai mã thì báo ngay tại preview.
  const partnerCode = text(row.values.partner_code);
  if (partnerCode) {
    const partner = resolveMaster(masterItems, "PARTNER", partnerCode);
    if (!partner) addError(row, `Đối tác [${partnerCode}] không tồn tại hoặc ngưng hoạt động`);
    else row.values.partner_code = partner.code;
  }
  const transactionType = normalizeStockTransactionType(row.values.transaction_type);
  row.values.transaction_type = transactionType;
  if (!isStockTransactionType(transactionType)) addError(row, "Loai giao dich kho khong hop le");
  const quantity = numberValue(row.values.quantity);
  if (quantity <= 0) addError(row, "So luong phai lon hon 0");
  // Đơn giá 0 KHÔNG còn là lỗi: hàng khuyến mãi / tặng kèm nhận về đúng nghĩa là 0 đ (khách
  // chốt 20/09/2026). Dòng để trống đơn giá được nhận theo giá bình quân đang có của kho, đúng
  // như mọi loại phiếu nhập khác (lib/inventory-stock.ts).

  const branchCode = text(row.values.branch_code).toUpperCase();
  const warehouse = resolveMaster(masterItems, "WAREHOUSE", row.values.warehouse_code, branchCode);
  if (!warehouse) addError(row, `Kho [${text(row.values.warehouse_code)}] khong ton tai hoac khong thuoc cua hang`);
  else row.values.warehouse_code = warehouse.code;

  if (transactionType === "DIEU_CHUYEN") {
    const toWarehouse = resolveMaster(masterItems, "WAREHOUSE", row.values.to_warehouse_code);
    if (!toWarehouse) addError(row, `Kho nhan [${text(row.values.to_warehouse_code)}] khong ton tai`);
    else {
      row.values.to_warehouse_code = toWarehouse.code;
      // Kho nhận thuộc cửa hàng khác = điều chuyển liên nhà hàng, ghi sẵn để commit sinh công nợ nội bộ.
      row.values.to_branch_code = (toWarehouse.branch || branchCode).toUpperCase();
    }
    if (warehouse && toWarehouse && warehouse.code === toWarehouse.code) addError(row, "Kho xuat va kho nhan khong duoc giong nhau");
  }

  // Xuất khác lên thẳng hạng mục P&L đã chọn, không vào giá vốn (khách chốt 20/10/2026).
  if (transactionType === "XUAT_KHAC") {
    if (!text(row.values.pnl_item_code)) addError(row, "Phieu XUAT_KHAC phai khai cot Hang muc P&L (xuat khac khong vao gia von)");
    else {
      const pnlItem = resolveMaster(masterItems, "PNL_ITEM", row.values.pnl_item_code);
      if (!pnlItem) addError(row, `Hang muc P&L [${text(row.values.pnl_item_code)}] khong ton tai hoac da ngung dung`);
      else row.values.pnl_item_code = pnlItem.code;
    }
  } else if (text(row.values.pnl_item_code)) {
    addError(row, "Cot Hang muc P&L chi dung cho giao dich XUAT_KHAC");
  }

  // Loại hủy chỉ dành cho phiếu xuất hủy và phải thuộc danh mục chuẩn.
  if (text(row.values.waste_type)) {
    if (transactionType !== "XUAT_HUY") {
      addError(row, "Cot Loai huy chi dung cho giao dich XUAT_HUY");
    } else {
      const wasteType = normalizeWasteSubType(row.values.waste_type);
      if (!wasteType || !isWasteSubType(wasteType)) {
        addError(row, "Loai huy phai la HET_HAN_SU_DUNG hoac KHONG_DAM_BAO_CHAT_LUONG");
      } else {
        row.values.waste_type = wasteType;
      }
    }
  }

  if ((isOutboundStockType(transactionType) || transactionType === "DIEU_CHUYEN") && !text(row.values.warehouse_code)) {
    addError(row, "Giao dich xuat/dieu chuyen bat buoc co kho xuat");
  }
  if (isInboundStockType(transactionType) && !text(row.values.warehouse_code)) {
    addError(row, "Giao dich nhap bat buoc co kho nhap");
  }

  const itemCode = text(row.values.item_code).toUpperCase();
  row.values.item_code = itemCode;
  const item = inventoryItems.find((candidate) => candidate.code.toUpperCase() === itemCode);
  if (!item) {
    addError(row, `Khong tim thay mat hang ${itemCode}`);
    return;
  }
  if (item.status !== "ACTIVE") addError(row, `Mat hang ${itemCode} dang ngung hoat dong`);

  const unitCode = text(row.values.unit_code) || item.unit;
  row.values.unit_code = unitCode;
  const conversion = item.unitConversions.find((unit) => unit.unitCode.toUpperCase() === unitCode.toUpperCase());
  // ĐVT trùng ĐVT tồn kho thì tỷ lệ luôn 1 — danh mục còn nhiều dòng khai sai "1 KG = 1000 KG"
  // (xem lib/unit-conversion.ts), tin thẳng tỷ lệ đó là import vào kho gấp 1000 lần.
  const conversionRate = unitCode.toUpperCase() === item.unit.toUpperCase() ? 1 : (conversion?.conversionRate || 0);
  if (!conversionRate) {
    addError(row, `DVT ${unitCode} khong ton tai trong quy doi cua mat hang ${itemCode}`);
    return;
  }
  row.values.converted_quantity = quantity * conversionRate;

  /**
   * Thuế suất GTGT đầu vào + hai cột thành tiền (khách bổ sung 21/09/2026).
   *
   * Hai cột thành tiền là CÔNG THỨC trong file Excel của kế toán, không phải số hệ thống cần
   * để chạy — nên chúng chỉ là số ĐỐI CHIẾU: khai lệch thì báo ngay ở bước xem trước, để
   * trống thì hệ thống tự điền. Kiểm chéo như vậy bắt được ca hay gặp nhất là sửa tay đơn giá
   * mà quên kéo lại công thức thành tiền.
   */
  const vatRaw = text(row.values.vat_rate);
  const parsedVat = parseVatRate(row.values.vat_rate);
  if (!parsedVat.ok) {
    addError(row, `Thue suat GTGT [${vatRaw}] khong hop le. Chi nhan: ${VAT_RATE_CODES.join(", ")}`);
    return;
  }
  const vatRate = parsedVat.rate;
  if (vatRaw && !isInboundStockType(transactionType)) {
    addError(row, "Cot Thue suat GTGT chi dung cho phieu nhap (NHAP_MUA, NHAP_KHAC)");
  }
  // Giữ lại đúng chữ KKKNT thay vì quy về ô trống: hai thứ cùng ra 0 đồng thuế nhưng KKKNT là
  // khai có chủ đích, còn ô trống là chưa khai — người xem preview phải phân biệt được.
  row.values.vat_rate = vatRaw ? (vatRate === null ? "KKKNT" : vatRateLabel(vatRate)) : "";

  const unitCost = numberValue(row.values.unit_cost);
  const expectedBeforeTax = roundVnd(quantity * unitCost);
  const expectedVat = vatAmountOf(expectedBeforeTax, vatRate);
  const expectedAfterTax = expectedBeforeTax + expectedVat;
  // Lệch 1 đồng là chuyện làm tròn của Excel, không phải khai sai — chỉ bắt lỗi từ 2 đồng trở lên.
  const roundingTolerance = 1;
  if (text(row.values.amount_before_tax)) {
    const declared = numberValue(row.values.amount_before_tax);
    if (Math.abs(declared - expectedBeforeTax) > roundingTolerance) {
      addError(row, `Thanh tien truoc thue (${declared.toLocaleString("vi-VN")}) khong bang So luong x Don gia (${expectedBeforeTax.toLocaleString("vi-VN")})`);
    }
  }
  /**
   * Cột "Thành tiền sau thuế" là SỐ TRÊN HOÁ ĐƠN, nên nó được quyền khác số tự tính vài đồng:
   * NCC tính thuế trên tổng hoá đơn hoặc làm tròn kiểu khác. Trước đây số khai bị ghi đè bằng
   * số tự tính, nên công nợ phải trả lệch đúng phần chênh đó và tới lúc gạch nợ mới lòi ra.
   *
   * Biên độ dùng chung với ô "Tiền thuế" trên màn hình (resolveVatAmount): lệch trong biên độ
   * thì lấy số khai làm tiền thuế, lệch quá xa thì chặn vì gần như chắc chắn là khai sai.
   */
  let vatAmount = expectedVat;
  if (text(row.values.amount_after_tax)) {
    const declared = roundVnd(numberValue(row.values.amount_after_tax));
    const resolved = resolveVatAmount({ amountBeforeTax: expectedBeforeTax, rate: vatRate, declared: declared - expectedBeforeTax });
    if (resolved.ok) {
      vatAmount = resolved.vatAmount;
    } else {
      addError(row, resolved.reason === "NO_RATE"
        ? `Thanh tien sau thue (${declared.toLocaleString("vi-VN")}) lon hon thanh tien truoc thue nhung dong nay khai thue suat KKKNT/0%. Khai thue suat GTGT truoc`
        : `Thanh tien sau thue (${declared.toLocaleString("vi-VN")}) lech qua xa so tu tinh (${expectedAfterTax.toLocaleString("vi-VN")}) — kiem lai So luong, Don gia va Thue suat`);
    }
  }
  // Điền số hệ thống sẽ dùng để người xem preview thấy đúng cái sắp được ghi, kể cả khi file
  // không có hai cột này. Tiền thuế đi kèm để bước ghi sổ khỏi tính lại (và làm mất số hoá đơn).
  row.values.amount_before_tax = expectedBeforeTax;
  row.values.amount_after_tax = expectedBeforeTax + vatAmount;
  row.values.vat_amount = vatAmount;

  // Chi phí mua hàng của cả phiếu (lib/purchase-cost.ts): chỉ nhập mua, không âm.
  if (text(row.values.purchase_cost)) {
    const purchaseCost = numberValue(row.values.purchase_cost);
    if (transactionType !== "NHAP_MUA") addError(row, "Cot Chi phi mua hang chi dung cho phieu NHAP_MUA");
    else if (!Number.isFinite(purchaseCost) || purchaseCost < 0) addError(row, "Chi phi mua hang phai la so khong am");
  }

  // Điều chuyển không nhận nhóm FINISHED: thành phẩm chỉ nhập từ chế biến, xuất qua bán/hủy.
  if (transactionType === "DIEU_CHUYEN" && item.itemType === "FINISHED") {
    addError(row, `Mat hang ${itemCode} thuoc nhom FINISHED nen khong duoc dieu chuyen`);
  }

  /**
   * Xuất vượt tồn KHÔNG còn là lỗi với mọi phiếu XUAT_* (luật xuất âm, khách chốt 22/09/2026)
   * và từ 26/09/2026 cả ĐIỀU CHUYỂN cũng vậy: tồn kho đi xuống âm đúng bằng phần đang thiếu
   * để kế toán khai bù sau. lib/inventory-stock.ts cũng đã bỏ chặn ở tầng ghi, nên preview
   * không còn gì để bắt sớm về số lượng nữa.
   */
}

function validateBom(
  row: ParsedImportRow,
  inventoryItems: Array<{
    code: string;
    itemType?: string;
    status: string;
    unit: string;
    unitConversions: Array<{ unitCode: string; conversionRate: number }>;
  }>,
  masterItems: MasterItem[],
  session: DemoSession,
) {
  // Cột Cửa hàng của file BOM là TUỲ CHỌN, khác mọi import khác: để trống = công thức dùng
  // chung cho mọi cửa hàng (khách chốt 20/09/2026), khai mã thì phải là cửa hàng có thật và
  // người import phải có quyền với cửa hàng đó.
  // Một ô được phép khai NHIỀU cửa hàng dùng chung một công thức (ngăn bằng dấu phẩy hoặc
  // chấm phẩy) — giống khai nhiều ĐVT mua cho một mặt hàng. Chuẩn hoá về danh sách mã, commit
  // sẽ tạo mỗi cửa hàng một bản và màn hình gom lại thành một dòng.
  const rawBranch = text(row.values.branch_code);
  const branchCodes: string[] = [];
  for (const part of rawBranch.split(/[,;]/).map((value) => value.trim()).filter(Boolean)) {
    const branch = resolveMaster(masterItems, "BRANCH", part) || resolveBranchByName(masterItems, part);
    const branchCode = (branch?.code || part).toUpperCase();
    if (branchCode === "ALL") continue;
    if (!branch) {
      addError(row, `Cua hang [${branchCode}] khong ton tai hoac ngung hoat dong`);
      continue;
    }
    try {
      assertBranchAccess(session, branchCode);
    } catch (error) {
      addError(row, error instanceof Error ? error.message : "Khong co quyen voi cua hang nay");
      continue;
    }
    if (!branchCodes.includes(branchCode)) branchCodes.push(branchCode);
  }
  row.values.branch_code = branchCodes.join(",");
  if (branchCodes.length === 0 && row.errors.length === 0 && !hasAllBranches(session)) {
    addError(row, "Định lượng dùng chung (bỏ trống cột Cửa hàng) áp cho mọi cửa hàng nên cần quyền Tất cả cửa hàng — điền mã cửa hàng của bạn vào cột Cửa hàng");
  }
  const productCode = text(row.values.product_code).toUpperCase();
  const ingredientCode = text(row.values.ingredient_code).toUpperCase();
  row.values.product_code = productCode;
  row.values.ingredient_code = ingredientCode;
  const product = inventoryItems.find((item) => item.code.toUpperCase() === productCode);
  const ingredient = inventoryItems.find((item) => item.code.toUpperCase() === ingredientCode);
  if (!product) addError(row, `Khong tim thay san pham ${productCode}`);
  if (!ingredient) addError(row, `Khong tim thay nguyen lieu ${ingredientCode}`);
  if (product && product.itemType && !["FINISHED", "SEMI_FINISHED"].includes(product.itemType)) {
    addError(row, "San pham BOM phai la thanh pham hoac ban thanh pham");
  }
  if (product && product.status !== "ACTIVE") addError(row, `San pham ${productCode} dang ngung hoat dong`);
  if (ingredient && ingredient.status !== "ACTIVE") addError(row, `Nguyen lieu ${ingredientCode} dang ngung hoat dong`);
  if (productCode && ingredientCode && productCode === ingredientCode) addError(row, "BOM khong duoc tham chieu chinh san pham do");
  if (numberValue(row.values.quantity) <= 0) addError(row, "So luong dinh muc phai lon hon 0");
  if (numberValue(row.values.waste_rate) < 0) addError(row, "Hao hut khong duoc am");
  if (numberValue(row.values.selling_price) < 0) addError(row, "Gia ban khong duoc am");

  // Cột Nhóm (nếu khai) phải khớp loại của mã sản phẩm — bắt lỗi dán nhầm dòng trong file.
  const group = text(row.values.group).toUpperCase().replace(/\s+/g, "_");
  if (group && product && product.itemType) {
    const normalizedGroup = ["TP", "THANH_PHAM"].includes(group) ? "FINISHED"
      : ["BTP", "BAN_THANH_PHAM"].includes(group) ? "SEMI_FINISHED" : group;
    row.values.group = normalizedGroup;
    if (["FINISHED", "SEMI_FINISHED"].includes(normalizedGroup) && normalizedGroup !== product.itemType) {
      addError(row, `Nhom ${normalizedGroup} khong khop loai cua ${productCode} (${product.itemType})`);
    }
  }

  // Hệ số quy đổi mẻ về ĐVT tồn kho phải dương nếu khai.
  if (text(row.values.output_conversion_rate) && numberValue(row.values.output_conversion_rate) <= 0) {
    addError(row, "He so quy doi ve DVT ton kho phai lon hon 0");
  }
  // BTP không có giá bán — commit sẽ ép về 0, chỉ cảnh báo khi khai nhầm số dương lớn.
  if (product && product.itemType === "SEMI_FINISHED" && numberValue(row.values.selling_price) > 0) {
    addError(row, `Ban thanh pham ${productCode} khong co gia ban — bo trong cot Gia ban`);
  }
  // ĐVT nguyên liệu phải là ĐVT tồn kho hoặc ĐVT quy đổi đã khai (trừ khi khai thẳng hệ số).
  const ingredientUnit = text(row.values.ingredient_unit);
  if (ingredient && ingredientUnit && numberValue(row.values.ingredient_conversion_rate) <= 0) {
    const isBase = ingredientUnit.toUpperCase() === ingredient.unit.toUpperCase();
    const conversion = ingredient.unitConversions.find((unit) => unit.unitCode.toUpperCase() === ingredientUnit.toUpperCase());
    if (!isBase && !conversion) {
      addError(row, `DVT [${ingredientUnit}] chua co trong quy doi cua ${ingredientCode} — khai quy doi o danh muc mat hang hoac dien He so quy doi nguyen lieu`);
    }
  }
}

function validateStocktake(
  row: ParsedImportRow,
  masterItems: MasterItem[],
  inventoryItems: Array<{
    code: string;
    name?: string;
    itemType?: string;
    status: string;
    unit: string;
    unitConversions: Array<{ unitCode: string; conversionRate: number }>;
  }>,
) {
  const branchCode = text(row.values.branch_code).toUpperCase();
  const warehouse = resolveMaster(masterItems, "WAREHOUSE", row.values.warehouse_code, branchCode);
  if (!warehouse) addError(row, `Kho [${text(row.values.warehouse_code)}] khong ton tai hoac khong thuoc cua hang`);
  else row.values.warehouse_code = warehouse.code;
  const itemCode = text(row.values.item_code).toUpperCase();
  row.values.item_code = itemCode;
  const item = inventoryItems.find((candidate) => candidate.code.toUpperCase() === itemCode);
  if (!item) addError(row, `Khong tim thay mat hang ${itemCode}`);
  if (item && item.status !== "ACTIVE") addError(row, `Mat hang ${itemCode} dang ngung hoat dong`);
  // CCDC & Tài sản kiểm kê ở màn hình Tài sản & Khấu hao.
  if (item && !isWarehouseStocktakeItemType(item.itemType)) {
    addError(row, `Mat hang ${itemCode} la CCDC/Tai san; hay kiem ke tai phan he Tai san & khau hao`);
  }
  if (numberValue(row.values.actual_quantity) < 0) addError(row, "Ton thuc te khong duoc am");
  if (!item) return;
  // Tên hàng chỉ để người đếm dò; hệ thống nhận theo mã nên trống thì điền tên danh mục.
  if (!text(row.values.item_name) && item.name) row.values.item_name = item.name;
  // Số đếm theo cột DVT (thùng/chai...) quy về ĐVT tồn kho trước khi so với sổ; đơn giá khai
  // theo cùng ĐVT đó nên chia lại theo tỷ lệ.
  const declaredUnit = text(row.values.unit_code) || item.unit;
  const unitCode = declaredUnit.toUpperCase() === item.unit.toUpperCase()
    ? item.unit
    : item.unitConversions.find((unit) => unit.unitCode.toUpperCase() === declaredUnit.toUpperCase())?.unitCode || declaredUnit;
  row.values.unit_code = unitCode;
  const rate = conversionRateForUnit(item.unit, item.unitConversions, unitCode);
  if (rate === null) {
    addError(row, `DVT [${unitCode}] chua co trong quy doi cua ${itemCode} — khai quy doi o danh muc mat hang hoac de trong DVT (= ${item.unit})`);
    return;
  }
  row.values.converted_quantity = Math.round(numberValue(row.values.actual_quantity) * rate * 1e6) / 1e6;
  if (text(row.values.unit_cost)) row.values.converted_unit_cost = numberValue(row.values.unit_cost) / rate;
}

function validateAsset(row: ParsedImportRow, masterItems: MasterItem[], existingAssetCodes: Set<string>) {
  const branchCode = text(row.values.branch_code).toUpperCase();
  const assetCode = text(row.values.asset_code).toUpperCase();
  row.values.branch_code = branchCode;
  row.values.asset_code = assetCode || null;

  // Mã đã có trong hệ thống = mua tăng cùng loại: lúc ghi sẽ thành ĐỢT kế tiếp của mã đó
  // (lib/asset-lot.ts), không ghi đè hồ sơ cũ. Ghi rõ ở cột ghi chú của preview để người import biết.
  if (assetCode && existingAssetCodes.has(assetCode)) {
    const lotNote = `Mua tăng: mã ${assetCode} đã có, ghi thành đợt mới`;
    const note = text(row.values.note);
    row.values.note = note && !note.includes(lotNote) ? `${note} · ${lotNote}` : (note || lotNote);
  }

  const warehouse = resolveMaster(masterItems, "WAREHOUSE", row.values.warehouse_code, branchCode);
  if (!warehouse) addError(row, `Kho/Vi tri [${text(row.values.warehouse_code)}] khong ton tai hoac khong thuoc cua hang ${branchCode}`);
  else row.values.warehouse_code = warehouse.code;

  const assetGroup = resolveMaster(masterItems, "ASSET_GROUP", row.values.asset_group);
  if (!assetGroup) addError(row, `Nhom tai san [${text(row.values.asset_group)}] khong ton tai hoac ngung hoat dong`);
  else row.values.asset_group = assetGroup.code;

  const departmentInput = text(row.values.department_code);
  if (departmentInput) {
    const department = resolveMaster(masterItems, "DEPARTMENT", departmentInput, branchCode);
    if (!department) addError(row, `Phong ban [${departmentInput}] khong ton tai hoac ngung hoat dong`);
    else row.values.department_code = department.code;
  }
  if (!assetCode && !departmentInput) addError(row, "Phong ban la bat buoc khi de trong Ma tai san de tu sinh ma");

  const supplierInput = row.values.supplier_code || row.values.supplier_name;
  if (text(supplierInput)) {
    const supplier = resolveMaster(masterItems, "PARTNER", supplierInput, branchCode);
    const supplierType = text(supplier?.partnerType || supplier?.group).toUpperCase();
    if (supplier && ["SUPPLIER", "BOTH"].includes(supplierType)) {
      row.values.supplier_code = supplier.code;
      row.values.supplier_name = supplier.name;
    } else addError(row, `Doi tac [${text(supplierInput)}] khong phai Nha cung cap/Phai tra dang hoat dong`);
  }

  const paymentStatus = normalizeChoice(row.values.payment_status || "PAID", {
    paid: "PAID", "da thanh toan": "PAID", payable: "PAYABLE", "cong no": "PAYABLE", "phai tra": "PAYABLE",
  });
  row.values.payment_status = paymentStatus;
  if (!["PAID", "PAYABLE"].includes(paymentStatus)) addError(row, "Thanh toan chi nhan PAID hoac PAYABLE");
  if (paymentStatus === "PAYABLE") {
    const originalCost = numberValue(row.values.original_cost);
    const payableAmount = numberValue(row.values.payable_amount) || originalCost;
    row.values.payable_amount = payableAmount;
    // Chỉ nhánh công nợ mới sinh bút toán và sổ phải trả, nên mới cần nguyên giá thật.
    if (originalCost <= 0) addError(row, "Tai san ghi cong no phai co Nguyen gia lon hon 0");
    if (!text(row.values.supplier_code)) addError(row, "Tai san cong no phai co Nha cung cap/Phai tra");
    if (payableAmount !== originalCost) addError(row, "So tien cong no tai san phai bang nguyen gia");
    if (row.values.payment_due_date && row.values.purchase_date && new Date(String(row.values.payment_due_date)) < new Date(String(row.values.purchase_date))) {
      addError(row, "Han thanh toan khong duoc truoc ngay mua");
    }
  } else {
    row.values.payable_amount = 0;
    row.values.payment_due_date = null;
  }

  if (numberValue(row.values.quantity) <= 0) addError(row, "So luong tai san/CCDC phai lon hon 0");
  // Theo dõi quản trị không cần nguyên giá — để trống hoặc 0 đều được, chỉ cấm số âm.
  if (numberValue(row.values.original_cost) < 0) addError(row, "Nguyen gia khong duoc am");
  if (numberValue(row.values.residual_value) < 0) addError(row, "Gia tri thu hoi khong duoc am");
  if (numberValue(row.values.residual_value) > numberValue(row.values.original_cost)) {
    addError(row, "Gia tri thu hoi khong duoc lon hon nguyen gia");
  }

  const usefulLifeMonths = numberValue(row.values.useful_life_months);
  if (usefulLifeMonths < 0) addError(row, "So ky phan bo/khau hao khong duoc am");
  if (usefulLifeMonths > 0 && !row.values.depreciation_start_date) {
    addError(row, "Tai san co so ky phan bo/khau hao phai co ngay bat dau phan bo");
  }

  const status = text(row.values.status).toUpperCase() || "IN_USE";
  row.values.status = status;
  if (!["IN_USE", "FULLY_ALLOCATED", "DISPOSED", "INACTIVE"].includes(status)) {
    addError(row, "Trang thai tai san chi duoc la IN_USE, FULLY_ALLOCATED, DISPOSED hoac INACTIVE");
  }
}

/**
 * Cột "Loại thu/chi" trên file sao kê: để trống thì giao dịch vẫn import được và chờ
 * đối soát phân loại sau, có khai thì phải là khoản mục đang dùng và đúng chiều tiền —
 * tiền vào (Ghi có) chỉ nhận khoản mục nhóm doanh thu, tiền ra (Ghi nợ) chỉ nhận
 * khoản mục chi phí, để không tạo ra dữ liệu phân loại ngược.
 */
function validateBankStatementCategory(
  row: ParsedImportRow,
  masterItems: MasterItem[],
  debit: number,
  credit: number,
  validateDirection = true,
) {
  const input = row.values.category_code;
  if (!text(input)) {
    row.values.category_code = null;
    return;
  }

  const category = resolveMaster(masterItems, "REVENUE_EXPENSE_CATEGORY", input, text(row.values.branch_code));
  if (!category) {
    addError(row, `Loại thu/chi [${text(input)}] không tồn tại hoặc đã ngưng hoạt động`);
    return;
  }
  row.values.category_code = category.code;

  const cashflowType = normalizeCashflowCategoryType(category.group);
  if (validateDirection && credit > 0 && cashflowType !== "RECEIPT") {
    addError(row, `Giao dịch tiền vào phải chọn danh mục loại Thu, [${category.code}] đang là loại Chi`);
  }
  if (validateDirection && debit > 0 && cashflowType !== "PAYMENT") {
    addError(row, `Giao dịch tiền ra phải chọn danh mục loại Chi, [${category.code}] đang là loại Thu`);
  }
}

const bankMoneySourceAliases: Record<string, string> = {
  "fds vpbank": "FDSCHKHVPBANK",
  "fds vietinbank": "FDSCHKHVIET",
  "momo edc": "MOMO_EDC_FDS",
};

function resolveBankMoneySource(masterItems: MasterItem[], rawValue: unknown, branchCode?: string) {
  const aliasCode = bankMoneySourceAliases[normalizeHeader(text(rawValue))];
  return resolveMaster(masterItems, "MONEY_SOURCE", aliasCode || rawValue, branchCode);
}

/**
 * Dò nguồn tiền theo SỐ TÀI KHOẢN mà ngân hàng in ra trên sao kê.
 *
 * Mỗi tài khoản ngân hàng đã khai sẵn ở danh mục Nguồn tiền, nên cột Tài khoản của file là
 * đủ để biết tiền vào/ra nguồn nào và thuộc cửa hàng nào. Nhờ đó người dùng không phải gõ
 * tay nguồn tiền và cửa hàng cho từng dòng sao kê.
 */
function resolveMoneySourceByAccountNo(masterItems: MasterItem[], rawValue: unknown) {
  const digits = text(rawValue).replace(/[^0-9]/g, "");
  if (!digits) return null;
  const matches = masterItems.filter((item) => item.type === "MONEY_SOURCE"
    && item.status === "ACTIVE"
    && text(item.accountNo).replace(/[^0-9]/g, "") === digits);
  // Số tài khoản dùng chung cho nhiều nguồn thì không suy ra được, để người dùng khai rõ.
  return matches.length === 1 ? matches[0] : null;
}

function inferBankOperationType(input: {
  row: ParsedImportRow;
  debit: number;
  credit: number;
  category?: MasterItem | null;
  increaseSource?: MasterItem | null;
  decreaseSource?: MasterItem | null;
}) {
  const { row, debit, credit, category, increaseSource, decreaseSource } = input;
  const categoryText = normalizeHeader(`${category?.code || ""} ${category?.name || ""}`);
  const categoryType = normalizeCashflowCategoryType(category?.group);
  const increaseGroup = text(increaseSource?.group).toUpperCase();
  const decreaseGroup = text(decreaseSource?.group).toUpperCase();

  if (credit > 0 && decreaseGroup === "WALLET") return "WALLET_SETTLEMENT";
  if (
    increaseSource
    && decreaseSource
    && increaseSource.code !== decreaseSource.code
    && increaseGroup !== "WALLET"
    && decreaseGroup !== "WALLET"
  ) return "INTERNAL_TRANSFER";
  if (text(row.values.debt_reference)) return credit > 0 ? "AR_COLLECTION" : "AP_PAYMENT";
  // Cột đối tác tách chiều công nợ: khai "phải trả" + tiền ra là trả nợ NCC, khai "phải thu"
  // + tiền vào là thu nợ khách — không cần Mã công nợ cụ thể (không có mã thì chứng từ vẫn
  // lập, chỉ chưa gạch sổ nợ chi tiết). "Phải thu" + tiền ra là khoản chi hộ: chưa có nghiệp
  // vụ tự sinh sổ phải thu nên để category quyết định, đối tác vẫn được gắn vào chứng từ.
  if (text(row.values.payable_partner_code) && debit > 0) return "AP_PAYMENT";
  if (text(row.values.receivable_partner_code) && credit > 0) return "AR_COLLECTION";
  // Danh mục công nợ + cột "Mã đối tác" cũ cũng là nghiệp vụ công nợ — trước đây các dòng
  // này rơi xuống "chi khác", chứng từ không gắn đối tác và báo cáo Chi theo đối tác dồn
  // cục thành một dòng vô danh.
  if (categoryText.includes("cong no") && text(row.values.partner_code)) {
    return debit > 0 ? "AP_PAYMENT" : "AR_COLLECTION";
  }
  if (text(row.values.deposit_code)) return debit > 0 ? "DEPOSIT_REFUND" : "DEPOSIT_RECEIPT";
  if (categoryText.includes("coc") || categoryText.includes("deposit")) {
    return debit > 0 ? "DEPOSIT_REFUND" : "DEPOSIT_RECEIPT";
  }
  if (debit > 0 && categoryText.includes("phi") && categoryText.includes("ngan hang")) return "BANK_FEE";
  if (debit > 0 && text(row.values.pnl_item_code)) return "DIRECT_EXPENSE";
  if (credit > 0 && categoryType === "RECEIPT") {
    return categoryText.includes("ban hang") || categoryText.includes("doanh thu")
      ? "REVENUE_RECEIPT"
      : "OTHER_RECEIPT";
  }
  if (debit > 0 && categoryType === "PAYMENT") return "OTHER_PAYMENT";
  return "";
}

function normalizeBankStatementRow(row: ParsedImportRow, masterItems: MasterItem[], session: DemoSession) {
  row.values.transaction_code = text(row.values.transaction_code).toUpperCase();
  const debit = numberValue(row.values.debit_amount);
  const credit = numberValue(row.values.credit_amount);
  if ((debit <= 0 && credit <= 0) || (debit > 0 && credit > 0)) {
    addError(row, "Mỗi dòng sao kê phải có đúng một bên: tiền ra điền cột Ghi nợ, tiền vào điền cột Ghi có, bên còn lại để trống hoặc 0");
  }

  // Số tài khoản trên sao kê là căn cứ chắc nhất: một tài khoản chỉ thuộc một nguồn tiền.
  const accountSource = resolveMoneySourceByAccountNo(masterItems, row.values.bank_account);
  if (accountSource) {
    if (!text(row.values.summary_money_source_code)) row.values.summary_money_source_code = accountSource.code;
    // Tiền vào thì tài khoản là nguồn tăng, tiền ra thì là nguồn giảm.
    if (credit > 0 && !text(row.values.increase_money_source_code)) row.values.increase_money_source_code = accountSource.code;
    if (debit > 0 && !text(row.values.decrease_money_source_code)) row.values.decrease_money_source_code = accountSource.code;
  }

  const rawSources = [
    row.values.summary_money_source_code,
    row.values.increase_money_source_code,
    row.values.decrease_money_source_code,
  ];
  let branchCode = text(row.values.branch_code).toUpperCase();
  if (!branchCode) {
    branchCode = accountSource?.branch || rawSources
      .map((value) => resolveBankMoneySource(masterItems, value)?.branch || "")
      .find(Boolean) || "";
    row.values.branch_code = branchCode;
  }
  if (branchCode) validateBranch(row, session, masterItems);
  else addError(row, "Không xác định được Cửa hàng từ file sao kê");

  const resolvedSources = {
    summary_money_source_code: resolveBankMoneySource(masterItems, row.values.summary_money_source_code, branchCode),
    increase_money_source_code: resolveBankMoneySource(masterItems, row.values.increase_money_source_code, branchCode),
    decrease_money_source_code: resolveBankMoneySource(masterItems, row.values.decrease_money_source_code, branchCode),
  };
  for (const [field, source] of Object.entries(resolvedSources)) {
    if (text(row.values[field]) && !source) {
      addError(row, `Nguồn tiền [${text(row.values[field])}] không tồn tại hoặc đã ngưng hoạt động`);
    } else if (source) {
      row.values[field] = source.code;
    }
  }

  const summaryBank = resolvedSources.summary_money_source_code?.group === "BANK"
    ? resolvedSources.summary_money_source_code
    : null;
  const detailBank = [resolvedSources.increase_money_source_code, resolvedSources.decrease_money_source_code]
    .find((source) => source?.group === "BANK");
  const bankSource = summaryBank || detailBank;
  row.values.bank_account = bankSource?.code || text(row.values.bank_account).toUpperCase();
  if (!text(row.values.bank_account)) addError(row, "Không xác định được tài khoản ngân hàng từ Nguồn tiền tổng/chi tiết");

  // Tiền ví đổ về ngân hàng: diễn giải của ngân hàng đã nói rõ ví nào và doanh thu ngày nào.
  if (credit > 0 && bankSource && walletKeywordsInText(row.values.description).length > 0) {
    if (!text(row.values.decrease_money_source_code)) {
      const wallet = resolveWalletFromDescription({
        description: row.values.description,
        bankSourceCode: bankSource.code,
        branchCode,
        walletSources: masterItems.filter((item) => item.type === "MONEY_SOURCE"
          && normalizeMoneySourceGroup(item.group) === "WALLET"),
      });
      if (wallet) {
        row.values.decrease_money_source_code = wallet.code;
        resolvedSources.decrease_money_source_code = masterItems.find((item) => item.type === "MONEY_SOURCE" && item.code === wallet.code) || null;
      }
    }
    if (!row.values.revenue_date) {
      const range = parseSettlementRevenueRange(row.values.description);
      if (range) row.values.revenue_date = range.from;
    }
  }

  // Hướng Thu/Chi được kiểm tra lại theo số ròng của cả nhóm sau khi gom mã giao dịch.
  validateBankStatementCategory(row, masterItems, debit, credit, false);

  const explicitOperationType = normalizeChoice(row.values.operation_type, {
    "thu doanh thu": "REVENUE_RECEIPT",
    "thu ban hang": "REVENUE_RECEIPT",
    "chi phi truc tiep": "DIRECT_EXPENSE",
    "thu cong no": "AR_COLLECTION",
    "tra cong no": "AP_PAYMENT",
    "thanh toan cong no": "AP_PAYMENT",
    "thu tien coc": "DEPOSIT_RECEIPT",
    "hoan tien coc": "DEPOSIT_REFUND",
    "dieu tien noi bo": "INTERNAL_TRANSFER",
    "quyet toan vi": "WALLET_SETTLEMENT",
    "phi ngan hang": "BANK_FEE",
    "thu khac": "OTHER_RECEIPT",
    "chi khac": "OTHER_PAYMENT",
  });
  const supportedOperations = new Set([
    "REVENUE_RECEIPT", "DIRECT_EXPENSE", "AR_COLLECTION", "AP_PAYMENT",
    "DEPOSIT_RECEIPT", "DEPOSIT_REFUND", "INTERNAL_TRANSFER",
    "WALLET_SETTLEMENT", "BANK_FEE", "OTHER_RECEIPT", "OTHER_PAYMENT",
  ]);
  const bankCategory = masterItems.find((item) => item.type === "REVENUE_EXPENSE_CATEGORY" && item.code === text(row.values.category_code));
  const operationType = explicitOperationType || inferBankOperationType({
    row,
    debit,
    credit,
    category: bankCategory,
    increaseSource: resolvedSources.increase_money_source_code,
    decreaseSource: resolvedSources.decrease_money_source_code,
  });
  row.values.operation_type = operationType;
  // Từ 19/08/2026 file sao kê không còn cột "Ngày hạch toán" (khách xin bỏ: 758/758 giao dịch
  // đã import đều để trống). Cột DB và các nhánh dùng accountingDate vẫn giữ nguyên, chỉ là giá
  // trị nay luôn suy từ Ngày giao dịch tại đây. Muốn tách kỳ P&L trở lại thì khai lại field
  // accounting_date trong import-templates.ts, phần còn lại chạy được ngay.
  row.values.accounting_date = row.values.accounting_date || row.values.transaction_date;
  if (!operationType) {
    addError(
      row,
      "Không tự xác định được Loại nghiệp vụ đích (chứng từ hệ thống sẽ tạo khi Commit). "
      + "Hay gặp nhất là Loại thu/chi ngược chiều tiền: Ghi nợ = tiền ra, Ghi có = tiền vào. "
      + "Nếu chiều đã đúng thì bổ sung Mã đối tác / Mã công nợ / Mã tiền cọc / nguồn tiền tăng - giảm, "
      + "hoặc khai thẳng cột Loại nghiệp vụ đích: Thu doanh thu, Thu công nợ, Trả công nợ, Chi phí trực tiếp, "
      + "Thu tiền cọc, Hoàn tiền cọc, Điều tiền nội bộ, Quyết toán ví, Phí ngân hàng, Thu khác, Chi khác.",
    );
  } else if (!supportedOperations.has(operationType)) {
    addError(row, `Loại nghiệp vụ đích [${operationType}] không được hỗ trợ`);
  }
  if (operationType !== "INTERNAL_TRANSFER" && !bankCategory) {
    addError(row, `${operationType || "Giao dịch"} bắt buộc có Loại thu/chi hợp lệ`);
  }
  if (operationType === "WALLET_SETTLEMENT") {
    const categoryValue = normalizeHeader(`${bankCategory?.code || ""} ${bankCategory?.name || ""}`);
    if (!categoryValue.includes("thu") || !categoryValue.includes("ban hang")) {
      addError(row, "WALLET_SETTLEMENT phải dùng loại Thu Tiền Từ Bán Hàng Tại Nhà Hàng");
    }
  }

  // Hai cột đối tác tách chiều công nợ đổ chung về partner_code để mọi luồng phía sau
  // (lập chứng từ, gạch nợ, báo cáo chi theo đối tác) dùng một mối.
  const payablePartnerText = text(row.values.payable_partner_code);
  const receivablePartnerText = text(row.values.receivable_partner_code);
  if (payablePartnerText && receivablePartnerText) {
    addError(row, "Mỗi dòng chỉ khai một trong hai cột Mã đối tác (phải trả) / (phải thu)");
  }
  const sidePartnerText = payablePartnerText || receivablePartnerText;
  if (sidePartnerText) {
    if (text(row.values.partner_code) && text(row.values.partner_code).toUpperCase() !== sidePartnerText.toUpperCase()) {
      addError(row, "Mã đối tác và cột đối tác phải thu/phải trả đang khai hai mã khác nhau");
    }
    row.values.partner_code = sidePartnerText;
  }

  const partner = resolveMaster(masterItems, "PARTNER", row.values.partner_code, branchCode);
  if (text(row.values.partner_code) && !partner) {
    addError(row, `Đối tác [${text(row.values.partner_code)}] không tồn tại hoặc đã ngừng hoạt động`);
  } else if (partner) row.values.partner_code = partner.code;

  const pnlItem = resolveMaster(masterItems, "PNL_ITEM", row.values.pnl_item_code, branchCode);
  if (text(row.values.pnl_item_code) && !pnlItem) {
    addError(row, `Hạng mục P&L [${text(row.values.pnl_item_code)}] không tồn tại hoặc đã ngừng hoạt động`);
  } else if (pnlItem) row.values.pnl_item_code = pnlItem.code;

  if (["AR_COLLECTION", "AP_PAYMENT", "DEPOSIT_RECEIPT", "DEPOSIT_REFUND"].includes(operationType) && !partner) {
    addError(row, `${operationType} bắt buộc có Mã đối tác hợp lệ`);
  }
  // Chi/thu công nợ mà không biết của ai là dữ liệu hỏng: chứng từ sinh ra không gắn đối tác
  // và báo cáo Chi theo đối tác dồn cục thành một dòng vô danh. Bắt khai ngay tại preview.
  if (bankStatementSpecialCategory(bankCategory) === "DEBT" && !partner) {
    addError(row, "Loại thu/chi công nợ bắt buộc khai Mã đối tác — dùng cột Mã đối tác (phải trả)/(phải thu) trên file");
  }
  const partnerType = text(partner?.partnerType || partner?.group).toUpperCase();
  if (["AR_COLLECTION", "DEPOSIT_RECEIPT", "DEPOSIT_REFUND"].includes(operationType) && partner && !["CUSTOMER", "BOTH", "OTHER_PARTNER"].includes(partnerType)) {
    addError(row, `${operationType} phải dùng đối tác Khách hàng/BOTH`);
  }
  if (operationType === "AP_PAYMENT" && partner && !["SUPPLIER", "BOTH"].includes(partnerType)) {
    addError(row, "AP_PAYMENT phải dùng đối tác Nhà cung cấp/BOTH");
  }
  if (operationType === "DEPOSIT_REFUND" && !text(row.values.deposit_code)) {
    addError(row, "DEPOSIT_REFUND bắt buộc có Mã tiền cọc");
  }
  if (operationType === "DIRECT_EXPENSE" && !pnlItem) {
    addError(row, "DIRECT_EXPENSE bắt buộc có Hạng mục P&L");
  }
  if (["REVENUE_RECEIPT", "AR_COLLECTION", "DEPOSIT_RECEIPT", "OTHER_RECEIPT", "WALLET_SETTLEMENT"].includes(operationType) && credit <= 0) {
    addError(row, `${operationType} phải là giao dịch Ghi Có`);
  }
  if (["DIRECT_EXPENSE", "AP_PAYMENT", "DEPOSIT_REFUND", "BANK_FEE", "OTHER_PAYMENT"].includes(operationType) && debit <= 0) {
    addError(row, `${operationType} phải là giao dịch Ghi Nợ`);
  }
  if (credit > 0 && resolvedSources.increase_money_source_code?.group !== "BANK") {
    addError(row, "Giao dịch Ghi Có bắt buộc khai báo Cộng nguồn tiền chi tiết là nguồn BANK");
  }
  if (debit > 0 && resolvedSources.decrease_money_source_code?.group !== "BANK") {
    addError(row, "Giao dịch Ghi Nợ bắt buộc khai báo Trừ nguồn tiền chi tiết là nguồn BANK");
  }
  if (operationType === "WALLET_SETTLEMENT" && resolvedSources.decrease_money_source_code?.group !== "WALLET") {
    addError(row, "WALLET_SETTLEMENT bắt buộc khai báo Trừ nguồn tiền chi tiết là nguồn Ví/POS");
  }
  if (operationType === "INTERNAL_TRANSFER") {
    if (!resolvedSources.increase_money_source_code || !resolvedSources.decrease_money_source_code) {
      addError(row, "INTERNAL_TRANSFER bắt buộc có đủ nguồn tiền tăng và nguồn tiền giảm");
    }
    if (resolvedSources.increase_money_source_code?.code === resolvedSources.decrease_money_source_code?.code) {
      addError(row, "Nguồn tiền tăng và nguồn tiền giảm của INTERNAL_TRANSFER không được giống nhau");
    }
  }
  if (operationType === "WALLET_SETTLEMENT") {
    const grabExpense = numberValue(row.values.grab_expense_amount);
    const cardFee = numberValue(row.values.card_fee_amount);
    const gross = numberValue(row.values.gross_amount);
    if (!row.values.revenue_date) addError(row, "WALLET_SETTLEMENT bắt buộc có Ngày doanh thu");
    if (grabExpense < 0 || cardFee < 0) addError(row, "Phí Grab và phí cà thẻ/Ví không được âm");
    // Gross ví là số của luồng doanh thu POS, không phải thứ sao kê ngân hàng biết. File khai
    // thì kiểm tra cho khớp; không khai thì vẫn ghi nhận tiền về, phần phí đối chiếu sau khi
    // có doanh thu POS của đúng ví và đúng ngày doanh thu.
    if (gross > 0) {
      if (gross < credit) addError(row, "Gross Ví không được nhỏ hơn số tiền ngân hàng ghi Có");
      if (Math.abs(gross - credit - grabExpense - cardFee) > 1) {
        addError(row, "Gross Ví phải bằng Ghi Có ngân hàng + Phí Grab + Phí cà thẻ/Ví khác");
      }
    } else if (grabExpense > 0 || cardFee > 0) {
      addError(row, "Đã khai phí Ví thì phải khai luôn Gross doanh thu Ví để đối chiếu");
    }
  }

  const autoProcessType = operationType === "WALLET_SETTLEMENT"
    ? "WALLET_SETTLEMENT"
    : debit > 0 ? "PAYMENT" : "RECEIPT";
  const autoProcessNote = "Đủ dữ liệu file để ghi nhận tự động khi Commit";
  row.values.auto_process_type = autoProcessType;
  row.values.auto_process_note = autoProcessNote;
  row.values.import_action = "CREATE";

  // Flow chốt với khách: mọi lỗi phải hiện NGAY Ở PREVIEW để sửa file, không để dòng nào
  // rơi vào trạng thái chờ xử lý tay sau Commit. Chạy chính bộ kiểm auto-duyệt của Commit
  // tại đây — cùng một hàm nên hai bước không bao giờ lệch nhau; Gross ví không kiểm ở
  // bước này vì có thể được tự suy sau (các phép kiểm gross đã nằm riêng phía trên).
  if (operationType !== "INTERNAL_TRANSFER" && row.errors.length === 0) {
    const approval = evaluateBankStatementAutoApproval({
      autoProcessType,
      debitAmount: debit,
      creditAmount: credit,
      branchCode,
      revenueDate: row.values.revenue_date instanceof Date ? row.values.revenue_date : null,
      increaseSource: resolvedSources.increase_money_source_code,
      decreaseSource: resolvedSources.decrease_money_source_code,
      category: bankCategory || null,
      walletGrossAmount: null,
      categoryCodeText: text(row.values.category_code) || null,
      increaseSourceCodeText: text(row.values.increase_money_source_code) || null,
      decreaseSourceCodeText: text(row.values.decrease_money_source_code) || null,
    });
    if (!approval.autoApprove) addError(row, approval.reason);
  }
}

/**
 * Điền Gross doanh thu Ví và phí cho các dòng quyết toán ví chưa khai.
 *
 * Gross ví là số của luồng doanh thu POS chứ không phải thứ sao kê ngân hàng biết, nên người
 * dùng không việc gì phải gõ tay: hệ thống tra doanh thu đã import của đúng ví và đúng Ngày
 * doanh thu, trừ đi phần đã được quyết toán ở các lần import trước, phần còn lại là gross của
 * dòng này. Phí = gross - số tiền ngân hàng thực nhận, rồi tách về Phí Grab hoặc Phí cà thẻ
 * theo nhóm ví.
 *
 * Chưa import doanh thu POS thì để trống, dòng sao kê vẫn được ghi nhận và phí đối chiếu sau.
 */
/**
 * Tiền về cho doanh thu TRƯỚC ngày cửa hàng lên hệ thống (vd. đầu tháng 8 trả doanh thu 31/07):
 * không ghi phí ví — gross = tiền thực về, phí Grab/thẻ = 0, kể cả khi file khai sẵn gross hay
 * hoa hồng. Luật chung cho mọi ví, xem lib/wallet-go-live.ts.
 */
async function zeroPreGoLiveWalletFees(rows: ParsedImportRow[]) {
  const walletRows = rows.filter((row) => row.errors.length === 0
    && text(row.values.operation_type) === "WALLET_SETTLEMENT"
    && row.values.revenue_date instanceof Date
    && text(row.values.branch_code));
  if (walletRows.length === 0) return;
  const goLive = await branchGoLiveDays(walletRows.map((row) => text(row.values.branch_code)));
  for (const row of walletRows) {
    const day = vietnamBusinessDayKey(row.values.revenue_date as Date);
    if (!isBeforeGoLive(day, goLive.get(text(row.values.branch_code)))) continue;
    row.values.gross_amount = numberValue(row.values.credit_amount);
    row.values.grab_expense_amount = 0;
    row.values.card_fee_amount = 0;
  }
}

async function fillWalletGrossFromPosRevenue(rows: ParsedImportRow[], masterItems: MasterItem[]) {
  const pending = rows.filter((row) => row.errors.length === 0
    && text(row.values.operation_type) === "WALLET_SETTLEMENT"
    && numberValue(row.values.gross_amount) <= 0
    && row.values.revenue_date instanceof Date
    && text(row.values.decrease_money_source_code)
    && text(row.values.branch_code));
  if (pending.length === 0) return;

  const revenueDates = [...new Set(pending.map((row) => (row.values.revenue_date as Date).toISOString()))]
    .map((value) => new Date(value));
  const branchCodes = [...new Set(pending.map((row) => text(row.values.branch_code)))];
  const walletCodes = [...new Set(pending.map((row) => text(row.values.decrease_money_source_code)))];
  // Doanh thu nhập trên giao diện lưu nửa đêm giờ Việt Nam, còn ngày trên file import là UTC
  // midnight. Truy vấn theo khoảng ngày nghiệp vụ để bắt được cả hai, rồi gom lại theo ngày.
  const dayRanges = revenueDates.map((date) => vietnamBusinessDayBounds(date));
  const rangeStart = new Date(Math.min(...dayRanges.map((range) => range.start.getTime())));
  const rangeEnd = new Date(Math.max(...dayRanges.map((range) => range.end.getTime())));

  const [posRows, manualRows, claimed] = await Promise.all([
    prisma.revenueImportRow.findMany({
      where: { branchCode: { in: branchCodes }, saleDate: { gte: rangeStart, lt: rangeEnd } },
      select: { saleDate: true, branchCode: true, paymentMethod: true, revenueSource: true, channel: true, netAmount: true },
    }),
    prisma.manualRevenueEntry.findMany({
      where: { branchCode: { in: branchCodes }, reportDate: { gte: rangeStart, lt: rangeEnd } },
      select: { reportDate: true, branchCode: true, cardAmount: true, grabAmount: true },
    }),
    // Phần doanh thu ví đã được quyết toán ở các batch trước, để không clear trùng.
    // Phải bỏ dòng sao kê đã xoá: giao dịch trong Thùng rác không còn clear doanh thu nào,
    // tính vào đây thì lần quyết toán sau nhận thiếu gross và phí ví bị hụt đúng phần đó.
    prisma.bankStatementAllocation.findMany({
      where: {
        revenueDate: { gte: rangeStart, lt: rangeEnd },
        decreaseMoneySourceCode: { in: walletCodes },
        // Dòng tách ngày chưa tính gross vẫn đã nhận số tiền về (claimedGrossOf); phần tách sang
        // thu hộ không phải doanh thu ví.
        OR: [{ operationType: null }, { operationType: { not: "OTHER_RECEIPT" } }],
        bankTransaction: { deletedAt: null },
      },
      select: { revenueDate: true, decreaseMoneySourceCode: true, grossAmount: true, creditAmount: true },
    }),
  ]);

  const dayKey = vietnamBusinessDayKey;
  const claimedByWallet = new Map<string, number>();
  for (const row of claimed) {
    if (!row.revenueDate || !row.decreaseMoneySourceCode) continue;
    const key = `${row.decreaseMoneySourceCode}|${dayKey(row.revenueDate)}`;
    claimedByWallet.set(key, (claimedByWallet.get(key) || 0) + claimedGrossOf(row));
  }

  // Nhiều dòng cùng ví + cùng ngày doanh thu thì chia theo tỷ trọng tiền thực nhận.
  const groups = new Map<string, ParsedImportRow[]>();
  for (const row of pending) {
    const key = `${text(row.values.branch_code)}|${text(row.values.decrease_money_source_code)}|${dayKey(row.values.revenue_date as Date)}`;
    groups.set(key, [...(groups.get(key) || []), row]);
  }

  // Cùng một cửa hàng và cùng một ngày có thể có nhiều ví cùng nhóm, ví dụ hai ví Momo của hai
  // cửa hàng dùng chung số thu ngân khai. Cần biết trước ai đang tranh khoản doanh thu nào.
  const rivalsByBucket = new Map<string, string[]>();
  for (const key of groups.keys()) {
    const [branchCode, walletCode, day] = key.split("|");
    const wallet = masterItems.find((item) => item.type === "MONEY_SOURCE" && item.code === walletCode);
    if (!wallet) continue;
    const bucketKey = `${branchCode}|${day}|${walletRevenueBucket({ code: wallet.code, name: wallet.name })}`;
    rivalsByBucket.set(bucketKey, [...(rivalsByBucket.get(bucketKey) || []), walletCode]);
  }

  for (const [key, groupRows] of groups) {
    const [branchCode, walletCode, day] = key.split("|");
    const wallet = masterItems.find((item) => item.type === "MONEY_SOURCE" && item.code === walletCode);
    if (!wallet) continue;

    const dayPosRows = posRows
      .filter((item) => item.branchCode === branchCode && dayKey(item.saleDate) === day)
      .map((item) => ({
        paymentMethod: item.paymentMethod,
        revenueSource: item.revenueSource,
        channel: item.channel,
        netAmount: item.netAmount,
      }));
    const rivals = (rivalsByBucket.get(`${branchCode}|${day}|${walletRevenueBucket({ code: wallet.code, name: wallet.name })}`) || [])
      .filter((code) => code !== walletCode)
      .map((code) => masterItems.find((item) => item.type === "MONEY_SOURCE" && item.code === code))
      .filter((item): item is MasterItem => Boolean(item))
      .map((item) => ({ code: item.code, name: item.name }));

    const declared = selectWalletDeclaredRevenue({
      posRows: dayPosRows,
      manualRows: manualRows
        .filter((item) => item.branchCode === branchCode && dayKey(item.reportDate) === day)
        .map((item) => ({ cardAmount: item.cardAmount, grabAmount: item.grabAmount })),
      bucketSources: [{ code: wallet.code, name: wallet.name }],
      bucket: walletRevenueBucket({ code: wallet.code, name: wallet.name }),
      rivalSources: rivals,
    });

    // Doanh thu không quy được về đúng một ví thì không suy Gross. Chia đại sẽ đẻ ra phí sai rồi
    // vào thẳng chi phí; để trống thì phí vẫn được đối chiếu ở báo cáo "Tiền về đủ chưa".
    if (declared.contested) continue;

    const available = Math.round(declared.amount - (claimedByWallet.get(`${walletCode}|${day}`) || 0));
    const bankTotal = groupRows.reduce((sum, row) => sum + numberValue(row.values.credit_amount), 0);
    // Doanh thu chưa import, hoặc đã clear hết ở lần trước, hoặc không đủ để phủ số tiền về:
    // giữ nguyên trống để commit ghi nhận theo số thực nhận và đối chiếu phí sau.
    if (available < bankTotal) continue;

    const isGrab = walletRevenueBucket({ code: wallet.code, name: wallet.name }) === "GRAB";
    let remaining = available;
    groupRows.forEach((row, index) => {
      const credit = Math.round(numberValue(row.values.credit_amount));
      const gross = index === groupRows.length - 1
        ? remaining
        : Math.round((available * credit) / bankTotal);
      remaining -= gross;
      const fee = Math.max(0, gross - credit);
      row.values.gross_amount = gross;
      row.values.grab_expense_amount = isGrab ? fee : 0;
      row.values.card_fee_amount = isGrab ? 0 : fee;
    });
  }
}

export async function validateImportResult(
  result: ParsedImportResult,
  importType: ImportType,
  session: DemoSession,
  options: { expectedMasterType?: string; skipSuspectedDuplicates?: boolean; templateCode?: string } = {},
) {
  const expectedMasterType = text(options.expectedMasterType).toUpperCase();
  if (importType === "MASTER_DATA" && expectedMasterType && !isMasterDataImportType(expectedMasterType)) {
    throw new Error(`Loại danh mục yêu cầu [${expectedMasterType}] không được hỗ trợ import`);
  }
  const masterItems = await prisma.masterDataItem.findMany({
    where: { type: { in: ["BRANCH", "MONEY_SOURCE", "PARTNER", "PNL_ITEM", "PNL_GROUP", "REVENUE_EXPENSE_CATEGORY", "WAREHOUSE", "INVENTORY_ITEM_GROUP", "ASSET_GROUP", "DEPARTMENT"] } },
    select: { type: true, code: true, name: true, group: true, partnerType: true, branch: true, status: true, accountNo: true, settlementBankCode: true },
  });
  const inventoryItems = ["OPENING_BALANCE", "INVENTORY_TRANSACTION", "BOM", "STOCKTAKE", "REVENUE_POS", "INVENTORY_ITEM", "PRODUCTION", "WASTE"].includes(importType)
    ? await prisma.inventoryItem.findMany({ select: { id: true, code: true, name: true, itemType: true, status: true, unit: true, unitConversions: { select: { unitCode: true, conversionRate: true } } } })
    : [];
  const inventoryBalances = importType === "STOCKTAKE"
    ? await prisma.inventoryBalance.findMany({ include: { item: { select: { code: true } } } })
    : [];
  const existingAssetCodes = importType === "ASSET"
    ? new Set((await prismaRaw.assetRecord.findMany({ select: { code: true } })).map((asset) => asset.code.toUpperCase()))
    : new Set<string>();
  // Che bien/huy can BOM; kiem ke tai san can ho so tai san dang song.
  const recipesForImport = ["PRODUCTION", "WASTE"].includes(importType)
    ? await prisma.recipe.findMany({ select: { productCode: true, effectiveFrom: true, lines: { select: { id: true } } } })
    : [];
  const assetsForStocktake = importType === "ASSET_STOCKTAKE"
    ? await prisma.assetRecord.findMany({ select: { code: true, branchCode: true, quantity: true } })
    : [];
  // Nhóm doanh thu khai "không theo dõi tồn kho" (phụ thu, dịch vụ, thuê không gian): mã trong
  // cột Mã hàng của file POS không phải mặt hàng kho nên không đòi nó có trong danh mục mặt
  // hàng. Cột nhóm doanh thu ghi bằng chữ nên phải quy về mã danh mục trước (lib/revenue-source.ts).
  // prisma ở đây đã gắn extension xoá mềm, kiểu không khớp TransactionClient thuần.
  const [revenueCategoryIndex, nonInventoryRevenueGroups] = importType === "REVENUE_POS"
    ? await Promise.all([
        loadRevenueCategoryIndex(prisma as unknown as CategoryLookupClient),
        loadNonInventoryRevenueGroups(prisma as unknown as CategoryLookupClient),
      ])
    : [null, new Set<string>()];

  const branchTypes: ImportType[] = ["VOUCHER", "INTERNAL_TRANSFER", "DEBT_OPENING", "OPENING_BALANCE", "REVENUE_POS", "PAYROLL", "INVENTORY_TRANSACTION", "STOCKTAKE", "ASSET", "PRODUCTION", "WASTE", "ASSET_STOCKTAKE"];
  const openingBalanceKeys = new Set<string>();
  // BOM: cac dong cung mon + cung ngay hieu luc phai khai product_name/selling_price giong nhau,
  // vi ca nhom se thanh MOT phien ban cong thuc.
  const bomGroupHeader = new Map<string, { name: string; price: number; rowNumber: number }>();
  const stocktakeCodesInFile = new Map<string, number>();
  // Kiểm dư bán thành phẩm có định lượng chờ rã BOM, không cần khai đơn giá (khách chốt 28/09/2026).
  const explodableCheckers = new Map<string, Awaited<ReturnType<typeof semiFinishedWithRecipeChecker>>>();
  const fallbackUnitCosts = new Map<string, number>();
  const assetStocktakeRows = new Map<string, number>();
  const inventoryItemRows = new Map<string, { name: string; itemType: string; unit: string; rowNumber: number }>();
  // Mẫu "Cập nhật bổ sung mặt hàng": chỉ sửa mã đã có, ô trống giữ nguyên (03/10/2026).
  const isItemUpdate = importType === "INVENTORY_ITEM" && options.templateCode === INVENTORY_ITEM_UPDATE_TEMPLATE;
  const existingItemByCode = new Map(inventoryItems.map((item) => [item.code.toUpperCase(), item]));
  const resolveItemRevenueGroup = importType === "INVENTORY_ITEM"
    ? await loadItemRevenueGroupResolver(prisma as unknown as CategoryLookupClient)
    : null;
  const revenueReferenceRows = new Map<string, ParsedImportRow>();
  /**
   * File POS thô (REVENUE_POS_RAW_V1): Hình thức bán, Nhóm doanh thu, Đơn vị tính phải ghi đúng
   * MÃ đã setup trong hệ thống, không nhận tên ("Tại chỗ", "Grab", "Phần") — khách chốt 23/11/2026.
   * - Hình thức bán: mã Hạng mục P&L nhóm Nguồn doanh thu (PNL_DT_TAICHO, PNL_DT_GRAB...).
   * - Nhóm doanh thu: mã Nhóm hạng mục P&L nhóm Nguồn doanh thu khách setup (REV_BEP, REV_BAR,
   *   REV_COMBO, REV_PHU), trừ REV_SVC / REV_VAT.
   * - Đơn vị tính: ĐVT tồn hoặc ĐVT quy đổi của chính mã hàng; mã chưa có thì phải là ĐVT đã
   *   dùng ở danh mục mặt hàng.
   */
  const strictRevenueCodes = importType === "REVENUE_POS" && options.templateCode === "REVENUE_POS_RAW_V1";
  const channelCodes = new Set(strictRevenueCodes
    ? masterItems.filter((item) => item.type === "PNL_ITEM" && text(item.group).toUpperCase() === "REVENUE_SOURCE" && item.status === "ACTIVE").map((item) => item.code.toUpperCase())
    : []);
  // Nhóm doanh thu khách setup ở Nhóm hạng mục P&L nhóm Nguồn doanh thu (REV_BEP, REV_BAR, REV_COMBO,
  // REV_PHU — khách 23/11/2026: "REV_FOOD không có tạo mã, nó đang REV_BEP"). Bỏ REV_SVC / REV_VAT
  // vì đó là cột SVC / Thuế riêng trên file. Chưa setup nhóm nào thì mới dùng bộ mã cũ.
  const componentCodes = new Set(REVENUE_COMPONENT_CATEGORIES.map((component) => component.code.toUpperCase()));
  const setupRevenueGroups = masterItems
    .filter((item) => item.type === "PNL_GROUP" && text(item.group).toUpperCase() === "REVENUE_SOURCE" && item.status === "ACTIVE" && !componentCodes.has(item.code.toUpperCase()))
    .map((item) => item.code.toUpperCase());
  const revenueGroupCodes = new Set(!strictRevenueCodes ? [] : setupRevenueGroups.length > 0
    ? setupRevenueGroups
    : [
        ...Object.values(REVENUE_PNL_GROUP_FALLBACKS).map((group) => group.code.toUpperCase()),
        ...masterItems
          .filter((item) => item.type === "REVENUE_EXPENSE_CATEGORY" && text(item.group).toUpperCase() === "REVENUE_SOURCE" && item.status === "ACTIVE"
            && revenueKindFromText(`${item.code} ${item.name}`))
          .map((item) => item.code.toUpperCase()),
      ]);
  const knownUnits = new Set(strictRevenueCodes
    ? inventoryItems.flatMap((item) => [item.unit, ...item.unitConversions.map((conversion) => conversion.unitCode)]).map((unit) => text(unit).toUpperCase()).filter(Boolean)
    : []);
  const codeList = (codes: Set<string>) => [...codes].sort().join(", ") || "chưa setup mã nào";
  const importAssetCodes = new Set<string>();
  for (const row of result.rows) {
    if (branchTypes.includes(importType)) validateBranch(row, session, masterItems);

    if (importType === "VOUCHER") validateVoucher(row, masterItems);
    if (importType === "INTERNAL_TRANSFER") validateTransfer(row, masterItems, session);
    if (importType === "DEBT_OPENING") validateDebt(row, masterItems);
    if (importType === "INVENTORY_TRANSACTION") validateInventoryTransaction(row, masterItems, inventoryItems);
    if (importType === "BOM") {
      validateBom(row, inventoryItems, masterItems, session);
      // Khoá nhóm phải kèm cửa hàng: cùng món cùng ngày nhưng khác cửa hàng là HAI công thức
      // khác nhau, gộp chung thì bắt lỗi "khai tên/giá khác nhau" oan.
      const bomKey = `${text(row.values.product_code).toUpperCase()}|${text(row.values.branch_code).toUpperCase()}|${text(row.values.effective_date)}`;
      const header = bomGroupHeader.get(bomKey);
      const rowName = text(row.values.product_name);
      const rowPrice = numberValue(row.values.selling_price);
      if (!header) bomGroupHeader.set(bomKey, { name: rowName, price: rowPrice, rowNumber: row.rowNumber });
      else if (header.name !== rowName || Math.abs(header.price - rowPrice) > 0.5) {
        addError(row, `Cac dong cung mon + cung Ngay ap dung phai khai Ten san pham va Gia ban giong nhau (khac voi dong ${header.rowNumber})`);
      }
    }
    if (importType === "STOCKTAKE") {
      validateStocktake(row, masterItems, inventoryItems);
      const declaredCode = text(row.values.code).toUpperCase();
      if (declaredCode) {
        // Cung mot so phieu chi duoc dung cho MOT nhom ngay+cua hang+kho.
        row.values.code = declaredCode;
        const groupKey = `${text(row.values.stocktake_date)}|${text(row.values.branch_code).toUpperCase()}|${text(row.values.warehouse_code).toUpperCase()}`;
        const claimedRow = stocktakeCodesInFile.get(declaredCode + "::" + groupKey);
        if (!claimedRow) {
          for (const [key, atRow] of stocktakeCodesInFile) {
            if (key.startsWith(declaredCode + "::")) addError(row, `So phieu [${declaredCode}] da dung cho nhom khac trong file (dong ${atRow})`);
          }
          stocktakeCodesInFile.set(declaredCode + "::" + groupKey, row.rowNumber);
        }
      }
      // Hang dem THUA o kho chua co gia von: bat khai "Don gia" ngay tu preview.
      const stItem = inventoryItems.find((candidate) => candidate.code.toUpperCase() === text(row.values.item_code).toUpperCase());
      if (stItem) {
        const stBalance = inventoryBalances.find((balance) => balance.item.code.toUpperCase() === stItem.code.toUpperCase() && balance.warehouseCode === text(row.values.warehouse_code));
        const stActual = numberValue(row.values.converted_quantity ?? row.values.actual_quantity);
        const stSystem = stBalance?.quantity || 0;
        const stAvg = (stBalance as { averageCost?: number } | undefined)?.averageCost || 0;
        const stBranch = text(row.values.branch_code).toUpperCase();
        if (!explodableCheckers.has(stBranch)) {
          explodableCheckers.set(stBranch, await semiFinishedWithRecipeChecker(prisma as unknown as Parameters<typeof semiFinishedWithRecipeChecker>[0], stBranch));
        }
        const stExplodable = explodableCheckers.get(stBranch)?.(stItem) ?? false;
        if (stActual > stSystem && !stExplodable && stAvg <= 0 && numberValue(row.values.unit_cost) <= 0) {
          // Kho kiểm chưa có giá thì lấy giá mua gần nhất / giá kho khác như lúc ghi (khách chốt 15/10/2026);
          // mã chưa có giá ở đâu cả: vẫn cho ghi phần thừa 0 đ, đi theo giá bình quân tháng (khách chốt 15/10/2026) — chỉ cảnh báo.
          if (!fallbackUnitCosts.has(stItem.id)) {
            fallbackUnitCosts.set(stItem.id, await latestKnownUnitCost(prisma as unknown as Parameters<typeof latestKnownUnitCost>[0], stItem.id));
          }
          if (!((fallbackUnitCosts.get(stItem.id) || 0) > 0)) {
            addWarning(row, `${stItem.code} chưa có giá ở kho nào — phần thừa ghi 0 đ, theo giá bình quân khi Tính giá vốn tháng (khai cột "Đơn giá" nếu biết giá)`);
          }
        }
      }
    }
    if (importType === "ASSET") {
      validateAsset(row, masterItems, existingAssetCodes);
      const assetCode = text(row.values.asset_code).toUpperCase();
      if (assetCode) {
        if (importAssetCodes.has(assetCode)) addError(row, `File co ma tai san [${assetCode}] bi trung dong`);
        importAssetCodes.add(assetCode);
      }
    }
    if (importType === "PRODUCTION" || importType === "WASTE") {
      const dateField = importType === "PRODUCTION" ? "production_date" : "waste_date";
      const productCode = text(row.values.product_code).toUpperCase();
      row.values.product_code = productCode;
      const quantity = numberValue(row.values.product_quantity);
      if (quantity <= 0) addError(row, "So luong phai lon hon 0");
      const branchCode = text(row.values.branch_code).toUpperCase();
      const warehouse = resolveMaster(masterItems, "WAREHOUSE", row.values.warehouse_code, branchCode);
      if (!warehouse) addError(row, `Kho [${text(row.values.warehouse_code)}] khong ton tai hoac khong thuoc cua hang`);
      else row.values.warehouse_code = warehouse.code;
      if (importType === "PRODUCTION" && text(row.values.to_warehouse_code)) {
        const toWarehouse = resolveMaster(masterItems, "WAREHOUSE", row.values.to_warehouse_code, branchCode);
        if (!toWarehouse) addError(row, `Kho nhap BTP [${text(row.values.to_warehouse_code)}] khong ton tai hoac khong thuoc cua hang`);
        else row.values.to_warehouse_code = toWarehouse.code;
      }
      const product = inventoryItems.find((candidate) => candidate.code.toUpperCase() === productCode);
      if (!product) addError(row, `Khong tim thay mat hang ${productCode}`);
      if (importType === "PRODUCTION" && product && product.itemType !== "SEMI_FINISHED") {
        addError(row, "Che bien chi ap dung cho ban thanh pham (BTP_)");
      }
      const docDate = row.values[dateField] instanceof Date ? (row.values[dateField] as Date) : null;
      if (docDate) {
        const recipe = recipesForImport
          .filter((candidate) => candidate.productCode.toUpperCase() === productCode && candidate.effectiveFrom <= docDate && candidate.lines.length > 0)
          .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime())[0];
        if (!recipe) addError(row, `Chua co dinh luong/BOM hieu luc tai ngay do cho ${productCode}`);
      }
    }
    if (importType === "ASSET_STOCKTAKE") {
      const assetCode = text(row.values.asset_code).toUpperCase();
      row.values.asset_code = assetCode;
      const asset = assetsForStocktake.find((candidate) => candidate.code.toUpperCase() === assetCode);
      if (!asset) addError(row, `Khong tim thay tai san ${assetCode}`);
      const branchCode = text(row.values.branch_code).toUpperCase();
      if (asset && asset.branchCode !== branchCode) {
        addError(row, `Tai san ${assetCode} thuoc cua hang ${asset.branchCode}, khong phai ${branchCode}`);
      }
      if (numberValue(row.values.actual_quantity) < 0) addError(row, "So dem thuc te khong duoc am");
      const dupKey = `${text(row.values.stocktake_date)}|${branchCode}|${assetCode}`;
      const dupRow = assetStocktakeRows.get(dupKey);
      if (dupRow) addError(row, `Tai san ${assetCode} bi trung dong trong cung ngay kiem (dong ${dupRow})`);
      else assetStocktakeRows.set(dupKey, row.rowNumber);
    }
    if (importType === "INVENTORY_ITEM") {
      const updateTarget = isItemUpdate ? existingItemByCode.get(text(row.values.code).toUpperCase()) : null;
      if (isItemUpdate && !updateTarget) {
        addError(row, `Mã [${text(row.values.code)}] chưa có trong danh mục — mẫu Cập nhật bổ sung không tạo mã mới (thêm mã mới dùng mẫu Danh mục mặt hàng)`);
      }
      const itemType = isItemUpdate ? updateTarget?.itemType || "" : normalizeItemType(row.values.item_type);
      if (!isItemUpdate) row.values.item_type = itemType;
      if (!isItemUpdate && !(INVENTORY_ITEM_TYPES as readonly string[]).includes(itemType)) {
        addError(row, "Loại mặt hàng không hợp lệ");
      }
      const revenueGroupResult = resolveItemRevenueGroup?.(row.values.revenue_group);
      if (revenueGroupResult?.error) addError(row, revenueGroupResult.error);
      else if (revenueGroupResult?.code) row.values.revenue_group = revenueGroupResult.code;
      const itemStatusValue = text(row.values.status).toUpperCase();
      if (itemStatusValue && !["ACTIVE", "INACTIVE"].includes(itemStatusValue)) {
        addError(row, "Trạng thái chỉ nhận ACTIVE hoặc INACTIVE");
      }
      const importItemCode = text(row.values.code).toUpperCase();
      if (isItemUpdate && importItemCode) {
        const firstRow = inventoryItemRows.get(importItemCode);
        if (firstRow) addError(row, `Mã [${importItemCode}] lặp lại (đã có ở dòng ${firstRow.rowNumber}) — mỗi mã một dòng`);
        else inventoryItemRows.set(importItemCode, { name: "", itemType, unit: "", rowNumber: row.rowNumber });
      }
      // Nhiều dòng cùng mã = khai thêm ĐVT quy đổi; nhưng các cột master phải giống hệt nhau,
      // vì dòng sau sẽ ghi đè dòng trước trong cùng lượt import.
      if (importItemCode && !isItemUpdate) {
        const firstRow = inventoryItemRows.get(importItemCode);
        const thisRow = { name: text(row.values.name), itemType, unit: text(row.values.unit), rowNumber: row.rowNumber };
        if (!firstRow) inventoryItemRows.set(importItemCode, thisRow);
        else if (firstRow.name !== thisRow.name || firstRow.itemType !== thisRow.itemType || firstRow.unit !== thisRow.unit) {
          addError(row, `Các dòng cùng mã [${importItemCode}] phải khai Tên/Loại/ĐVT giống nhau (khác với dòng ${firstRow.rowNumber})`);
        }
      }
      const itemGroupInput = text(row.values.category);
      if (itemGroupInput) {
        const itemGroup = resolveMaster(masterItems, "INVENTORY_ITEM_GROUP", itemGroupInput);
        if (!itemGroup) addError(row, `Nhóm mặt hàng [${itemGroupInput}] không tồn tại hoặc ngưng hoạt động`);
        else {
          // Phân nhóm phải cùng loại với item_type (trừ nhóm OTHER dùng chung).
          const groupType = (itemGroup.group || "").toUpperCase();
          if (groupType && groupType !== "OTHER" && groupType !== itemType) {
            addError(row, `Phân nhóm [${itemGroup.code}] thuộc loại ${groupType}, không gán được cho mặt hàng loại ${itemType}`);
          } else {
            row.values.category = itemGroup.code;
          }
        }
      }
      const purchaseUnit = text(row.values.purchase_unit);
      const conversionRate = numberValue(row.values.conversion_rate);
      if ((purchaseUnit || conversionRate > 0) && (!purchaseUnit || conversionRate < 1)) {
        addError(row, "ĐVT mua và tỷ lệ quy đổi phải hợp lệ");
      }
      // Bắt ngay ở bước xem trước, cùng luật với lúc ghi (lib/import-commit.ts): nếu để lọt thì
      // cả lô vài nghìn dòng bị rollback ở bước ghi kèm lỗi thô, người dùng không biết dòng nào sai.
      const baseUnitRow = text(row.values.unit);
      if (purchaseUnit && baseUnitRow && purchaseUnit.toUpperCase() === baseUnitRow.toUpperCase() && conversionRate !== 1) {
        addError(row, `ĐVT mua [${purchaseUnit}] trùng ĐVT tồn kho nên tỷ lệ quy đổi phải là 1. Muốn khai "1 ${purchaseUnit} = ${conversionRate} đơn vị nhỏ" thì cột ĐVT tồn kho phải là đơn vị nhỏ đó.`);
      }
    }
    if (importType === "OPENING_BALANCE") {
      validatePeriod(row, "period", "Kỳ");
      // Mẫu "Tài sản / CCDC đầu kỳ" không có cột Loại số dư: mọi dòng là ASSET.
      const isAssetTemplate = !result.mapping.balance_type;
      const balanceType = isAssetTemplate ? "ASSET" : text(row.values.balance_type).toUpperCase();
      row.values.balance_type = balanceType;
      if (balanceType === "ASSET") {
        // Nhóm tài sản đi ở cột Nguồn tiền như từ trước (màn Số dư đầu kỳ vẫn đọc cột đó).
        // Mẫu CCDC khai ở cột Nhóm tài sản; bỏ trống thì lấy nhóm CCDC đầu tiên.
        const groupCode = text(row.values.asset_group) || text(row.values.money_source_code);
        const assetGroups = masterItems.filter((item) => item.type === "ASSET_GROUP" && item.status === "ACTIVE");
        const group = groupCode
          ? assetGroups.find((item) => item.code.toUpperCase() === groupCode.toUpperCase())
          : isAssetTemplate ? assetGroups.find((item) => ["CCDC", "TOOL"].includes(text(item.group).toUpperCase())) : null;
        if (groupCode && !group) addError(row, `Nhóm tài sản [${groupCode}] không tồn tại hoặc đã ngưng hoạt động`);
        if (!groupCode && isAssetTemplate && !group) addError(row, "Chưa có nhóm tài sản loại CCDC trong danh mục — khai cột Nhóm tài sản");
        // Ghi lại mã nhóm đã chốt (kể cả nhóm CCDC mặc định) để bảng xem trước hiện đúng nhóm.
        if (group) {
          row.values.money_source_code = group.code;
          row.values.asset_group = group.code;
        }
        const optionalNumber = (value: unknown) => (value === "" || value === undefined || value === null ? null : numberValue(value));
        const { values, errors } = resolveOpeningAsset({
          quantity: optionalNumber(row.values.quantity),
          unitCost: optionalNumber(row.values.unit_cost),
          originalCost: optionalNumber(row.values.original_cost),
          totalPeriods: numberValue(row.values.allocation_months) || null,
          depreciatedPeriods: optionalNumber(row.values.depreciated_periods),
          depreciatedAmount: optionalNumber(row.values.depreciated_amount),
          remainingPeriods: optionalNumber(row.values.remaining_periods),
          remainingValue: numberValue(row.values.amount),
        });
        errors.forEach((message) => addError(row, message));
        row.values.original_cost = values.originalCost;
        row.values.depreciated_amount = values.depreciatedAmount;
        row.values.depreciated_periods = values.depreciatedPeriods;
        row.values.remaining_periods = values.remainingPeriods;
        if (text(row.values.allocation_start_period)) validatePeriod(row, "allocation_start_period", "Kỳ bắt đầu phân bổ");
        for (const [field, type, label] of [["department_code", "DEPARTMENT", "Bộ phận"], ["warehouse_code", "WAREHOUSE", "Kho"]] as const) {
          const code = text(row.values[field]);
          if (!code) continue;
          const found = masterItems.find((item) => item.type === type && item.code.toUpperCase() === code.toUpperCase());
          if (!found) addError(row, `${label} [${code}] không có trong danh mục`);
          else row.values[field] = found.code;
        }
        if (numberValue(row.values.quantity) <= 0) addError(row, "Tài sản đầu kỳ cần Số lượng lớn hơn 0");
        if (!text(row.values.object_name)) addError(row, "Tài sản đầu kỳ cần Tên");
        const purchaseDate = row.values.purchase_date;
        if (purchaseDate !== undefined && purchaseDate !== null && purchaseDate !== "" && !(purchaseDate instanceof Date) && !parseImportDate(purchaseDate)) {
          addError(row, `Ngày nhập [${String(purchaseDate)}] không đúng định dạng ngày (dd/mm/yyyy)`);
        }
      }
      // Tài sản hết kỳ phân bổ vẫn còn hiện vật cần theo dõi — giá trị 0 là hợp lệ.
      // Tồn kho đầu kỳ 0 đồng cũng hợp lệ (26/09/2026): hàng còn số lượng nhưng chưa có giá vốn
      // (hàng tặng, chưa chốt giá) — chỉ cần Số lượng > 0, đơn giá bình quân ghi 0.
      // Các loại số dư khác thì 0 đồng là dòng thừa, giữ nguyên chặn.
      if (balanceType === "ASSET") {
        if (numberValue(row.values.amount) < 0) addError(row, "Giá trị tài sản đầu kỳ không được âm");
      } else if (balanceType === "INVENTORY") {
        if (numberValue(row.values.amount) < 0) addError(row, "Tồn kho đầu kỳ không được âm");
      } else if (numberValue(row.values.amount) === 0) {
        addError(row, "Số dư đầu kỳ không được bằng 0");
      } else if (numberValue(row.values.amount) < 0 && isEquityOpeningType(balanceType) && !openingAmountAllowsNegative(balanceType)) {
        addError(row, "Vốn góp / Vay đầu kỳ không được âm (chỉ Lợi nhuận chưa phân phối ghi âm khi lỗ lũy kế)");
      }
      // Nguồn vốn đầu kỳ (EQUITY_CAPITAL / RETAINED_EARNINGS / LOAN — lib/balance-sheet.ts): không sinh
      // nghiệp vụ phụ; lợi nhuận chưa phân phối được âm (lỗ lũy kế).
      if (!["CASH", "BANK", "WALLET_POS", "AR", "AP", "DEPOSIT", "INVENTORY", "ASSET", "PREPAID_EXPENSE", ...EQUITY_OPENING_TYPES].includes(balanceType)) {
        addError(row, "Loại số dư không hợp lệ");
      }
      const openingKey = [
        text(row.values.period),
        text(row.values.branch_code).toUpperCase(),
        balanceType,
        text(row.values.object_code).toUpperCase(),
        text(row.values.money_source_code).toUpperCase(),
        text(row.values.warehouse_code).toUpperCase(),
        text(row.values.department_code).toUpperCase(),
        // Tài sản/CCDC cùng mã khai hai ĐỢT (khác kỳ bắt đầu phân bổ / nguyên giá) là hợp lệ
        // (lib/asset-lot.ts); chỉ trùng khi cả hai cột này cũng giống nhau.
        ...(balanceType === "ASSET"
          ? [text(row.values.allocation_start_period), String(Math.round(numberValue(row.values.original_cost) || 0))]
          : []),
      ].join("|");
      if (openingBalanceKeys.has(openingKey)) {
        addError(row, "File co dong so du dau ky bi trung nguon/doi tuong");
      }
      openingBalanceKeys.add(openingKey);
      if (["CASH", "BANK", "WALLET_POS"].includes(balanceType) && !text(row.values.money_source_code)) {
        addError(row, "Loại số dư này bắt buộc có Nguồn tiền");
      }
      if (["AR", "AP", "DEPOSIT", "INVENTORY", "ASSET", "PREPAID_EXPENSE"].includes(balanceType) && !text(row.values.object_code)) {
        addError(row, "Loại số dư này bắt buộc có Mã đối tượng/Mã nguồn");
      }
      if (balanceType === "INVENTORY") {
        const itemCode = text(row.values.object_code).toUpperCase();
        const item = inventoryItems.find((candidate) => candidate.code.toUpperCase() === itemCode);
        if (itemCode && !item) addError(row, `Không tìm thấy mặt hàng ${itemCode}. Vui lòng tạo/import Danh mục mặt hàng trước`);
        if (item && item.status !== "ACTIVE") addError(row, `Mặt hàng ${itemCode} đang ngưng hoạt động`);
        if (!text(row.values.warehouse_code)) addError(row, "Tồn kho đầu kỳ bắt buộc có Kho");
        if (numberValue(row.values.quantity) <= 0) addError(row, "Tồn kho đầu kỳ bắt buộc có Số lượng > 0");
      }
      if (balanceType === "PREPAID_EXPENSE") {
        validatePeriod(row, "allocation_start_period", "Kỳ bắt đầu phân bổ");
        if (numberValue(row.values.allocation_months) < 1) addError(row, "Chi phí phân bổ đầu kỳ cần số kỳ phân bổ từ 1 trở lên");
        // Hạng mục P&L không bắt buộc; khai sai mã thì chặn ngay ở preview thay vì để khoản
        // phân bổ sinh ra với mã rỗng rồi phải dò lại trên tab Trích trước.
        if (text(row.values.pnl_item_code)) {
          const pnlItem = resolveMaster(masterItems, "PNL_ITEM", row.values.pnl_item_code, text(row.values.branch_code));
          if (!pnlItem) addError(row, `Hạng mục P&L [${text(row.values.pnl_item_code)}] không tồn tại hoặc đã ngưng hoạt động`);
          else row.values.pnl_item_code = pnlItem.code;
        }
      } else {
        row.values.pnl_item_code = null;
      }
    }
    if (importType === "REVENUE_POS" && strictRevenueCodes) {
      const channelInput = text(row.values.channel);
      if (channelInput) {
        if (!channelCodes.has(channelInput.toUpperCase())) addError(row, `Hình thức bán [${channelInput}] phải ghi MÃ trong danh mục (Hạng mục P&L nhóm Nguồn doanh thu): ${codeList(channelCodes)}`);
        else row.values.channel = channelInput.toUpperCase();
      }
      const groupInput = text(row.values.revenue_source);
      if (groupInput) {
        if (!revenueGroupCodes.has(groupInput.toUpperCase())) addError(row, `Nhóm doanh thu [${groupInput}] phải ghi MÃ nhóm doanh thu: ${codeList(revenueGroupCodes)}`);
        else row.values.revenue_source = groupInput.toUpperCase();
      }
      const unitInput = text(row.values.unit);
      if (unitInput) {
        const unitCode = unitInput.toUpperCase();
        const item = inventoryItems.find((candidate) => candidate.code.toUpperCase() === text(row.values.product_code).toUpperCase());
        const itemUnits = item ? [item.unit, ...item.unitConversions.map((conversion) => conversion.unitCode)].map((unit) => text(unit).toUpperCase()) : [];
        if (item && !itemUnits.includes(unitCode)) addError(row, `Đơn vị tính [${unitInput}] không khớp mã ĐVT của ${item.code} trong danh mục mặt hàng: ${[...new Set(itemUnits)].join(", ")}`);
        else if (!item && !knownUnits.has(unitCode)) addError(row, `Đơn vị tính [${unitInput}] chưa có trong danh mục mặt hàng — ghi MÃ ĐVT (VD PHAN, LY, CHAI)`);
        else row.values.unit = unitCode;
      }
    }
    if (importType === "REVENUE_POS") {
      if (numberValue(row.values.gross_amount) < 0 || numberValue(row.values.net_amount) < 0
        || numberValue(row.values.fee_amount) < 0 || numberValue(row.values.vat_amount) < 0) addError(row, "Doanh thu không được âm");
      // Tổng doanh thu là số lên báo cáo Tiền về đủ chưa, còn Doanh thu/SVC/VAT là ba phần
      // cấu thành. File dùng công thức thì luôn khớp; lệch nghĩa là sửa tay sót — chặn ngay
      // tại preview thay vì để số sai chảy vào đối soát. Dung sai 5 đ cho làm tròn từng món.
      // Riêng file POS chi tiết (sheet Import doanh thu của "Theo dõi nguồn tiền") có thêm các
      // cột điều chỉnh không map vào hệ thống — Chiết khấu, Phiếu GG, Hoa hồng, Phí ship,
      // Phí hỗ trợ marketing, Thuế khấu trừ, Giảm giá VAT — nên công thức ba phần không còn
      // đúng; cột Tổng tiền do máy tự tính là số chuẩn, bỏ kiểm đẳng thức để không chặn oan.
      const adjustmentHeaders = ["chiet khau", "phieu gg", "hoa hong", "phi ship", "phi ho tro marketing", "thue khau tru", "giam gia vat"];
      const hasUnmappedAdjustments = result.headers.some((header) => adjustmentHeaders.includes(normalizeHeader(header)));
      // Đẳng thức chỉ kiểm được khi file có đủ ba phần cấu thành; file chỉ có cột Tổng tiền
      // (không tách SVC/VAT) thì Tổng tiền là số duy nhất và là số chuẩn.
      const hasAllComponents = Boolean(result.mapping.fee_amount && result.mapping.vat_amount);
      const posParts = numberValue(row.values.gross_amount) - numberValue(row.values.discount_amount)
        + numberValue(row.values.fee_amount) + numberValue(row.values.vat_amount);
      if (hasAllComponents && !hasUnmappedAdjustments && posParts > 0 && Math.abs(posParts - numberValue(row.values.net_amount)) > 5) {
        addError(row, `Tổng doanh thu (${numberValue(row.values.net_amount).toLocaleString("vi-VN")}) không bằng Doanh thu - Giảm giá + SVC + VAT (${posParts.toLocaleString("vi-VN")})`);
      }
      const productCode = text(row.values.product_code).toUpperCase();
      const productQuantity = numberValue(row.values.product_quantity);
      if (productCode || productQuantity > 0) {
        row.values.product_code = productCode;
        if (!productCode || productQuantity <= 0) addError(row, "Ma mon POS va So luong ban phai di cung nhau");
        // Kho xuất không còn bắt buộc: kho trừ nguyên liệu chọn lúc "Rã nguyên liệu" ở tab
        // Chế biến, không phải lúc import. Nếu file có khai thì vẫn phải là kho hợp lệ.
        if (text(row.values.warehouse_code)) {
          const warehouse = resolveMaster(masterItems, "WAREHOUSE", row.values.warehouse_code, text(row.values.branch_code).toUpperCase());
          if (!warehouse) addError(row, `Kho [${text(row.values.warehouse_code)}] khong ton tai hoac khong thuoc cua hang`);
          else row.values.warehouse_code = warehouse.code;
        }
        // Dòng thuộc nhóm doanh thu không theo dõi tồn kho (phụ thu dịch vụ...) vẫn ghi nhận
        // doanh thu bình thường nhưng không dính gì tới kho, nên bỏ qua cả cụm kiểm mặt hàng.
        // Chưa quy được về mã thì đưa chữ thô vào để vẫn nhận ra nhóm "Dịch vụ" (không theo dõi kho).
        const revenueGroupCode = revenueCategoryIndex?.toCode(row.values.revenue_source) || "";
        if (tracksInventory(revenueGroupCode || text(row.values.revenue_source), nonInventoryRevenueGroups)) {
          const product = inventoryItems.find((item) => item.code.toUpperCase() === productCode);
          // Mã món chưa có trong danh mục: file có cột Tên hàng thì commit tự tạo thành phẩm mới
          // (đúng ghi chú của template file POS thô) — chỉ chặn khi file không có tên để tạo.
          if (!product && !result.mapping.product_name) addError(row, `Khong tim thay ma mon POS ${productCode} (file khong co cot Ten hang de he thong tu tao mat hang)`);
          if (product && product.status !== "ACTIVE") addError(row, `Ma mon POS ${productCode} dang ngung hoat dong`);
          if (product?.itemType && !["FINISHED", "SEMI_FINISHED", "GOODS"].includes(product.itemType)) addError(row, `Ma mon POS ${productCode} phai la thanh pham, ban thanh pham hoac hang hoa`);
        }
        // Không đòi định lượng ở bước import nữa: món không có định lượng (bia, nước đóng
        // chai) sẽ xuất bán thẳng từ tồn kho khi rã; món thiếu định lượng thật sự sẽ bị
        // chặn ở nút Rã nguyên liệu với thông báo thiếu tồn.
      }
      ensureRevenuePosReference(row.values);
      const referenceKey = revenuePosReferenceKey(row.values);
      const duplicateReferenceRow = revenueReferenceRows.get(referenceKey);
      if (duplicateReferenceRow) {
        const message = `Mã tham chiếu POS [${text(row.values.external_ref)}] bị trùng trong file; hãy cung cấp mã riêng để phân biệt giao dịch`;
        addError(duplicateReferenceRow, message);
        addError(row, message);
      } else {
        revenueReferenceRows.set(referenceKey, row);
      }
    }
    if (importType === "MASTER_DATA") {
      const masterType = text(row.values.type).toUpperCase();
      row.values.type = masterType;
      if (!isMasterDataImportType(masterType)) {
        addError(row, `Loại danh mục [${masterType || "trống"}] không hợp lệ`);
      } else if (expectedMasterType && masterType !== expectedMasterType) {
        addError(row, `Màn hình này chỉ cho phép import loại ${expectedMasterType}, dòng hiện tại đang là ${masterType}`);
      }

      const group = text(row.values.group).toUpperCase();
      if (group) row.values.group = group;
      if (masterType === "PARTNER") {
        const partnerGroup = (text(row.values.partner_group) || "EXTERNAL").toUpperCase();
        row.values.partner_group = partnerGroup;
        if (!group || !["CUSTOMER", "SUPPLIER", "BOTH", "EMPLOYEE", "OTHER_PARTNER"].includes(group)) {
          addError(row, "Đối tác phải có Nhóm/Phân loại là CUSTOMER, SUPPLIER, BOTH, EMPLOYEE hoặc OTHER_PARTNER");
        }
        if (!["EXTERNAL", "INTERNAL"].includes(partnerGroup)) {
          addError(row, "Nhóm đối tượng phải là EXTERNAL hoặc INTERNAL");
        }
      } else if (masterType === "MONEY_SOURCE" && !["CASH", "BANK", "WALLET"].includes(group)) {
        addError(row, "Nguồn tiền phải có Nhóm/Phân loại là CASH, BANK hoặc WALLET");
      } else if (masterType === "REVENUE_EXPENSE_CATEGORY") {
        // Giữ nguyên REVENUE_SOURCE: nhóm doanh thu là loại Thu riêng, quy về "Thu" chung là
        // mất luôn thứ phân biệt được doanh thu bán hàng với thu tiền thừa/đặt cọc.
        const categoryGroup = normalizeRevenueExpenseGroup(text(row.values.group));
        row.values.group = categoryGroup;
        if (!["REVENUE_SOURCE", "RECEIPT", "PAYMENT"].includes(categoryGroup || "")) {
          addError(row, "Danh mục Thu/Chi phải có Nhóm/Phân loại là Nhóm doanh thu, Thu khác hoặc Chi");
        }
      }
    }
    if (importType === "PAYROLL") {
      validatePeriod(row, "period", "Kỳ lương");
      // Phòng ban phải quy về MÃ danh mục: file hay ghi tên ("Team Bar") thay vì mã, lưu nguyên
      // chữ đó thì lương không khớp bộ phận nào ở Ngân sách nhân sự / chart lương vs ngân sách.
      const departmentInput = text(row.values.department_code);
      if (departmentInput) {
        const department = resolveMaster(masterItems, "DEPARTMENT", departmentInput);
        if (!department) addError(row, `Phòng ban [${departmentInput}] không có trong danh mục Phòng ban (ghi mã hoặc đúng tên)`);
        else row.values.department_code = department.code;
      }
      // Hai mẫu lương sống song song. Mẫu theo bộ phận nhận diện bằng chính cột riêng của nó
      // (Tổng chi phí công ty), không cần biết template nào đã được chọn ở màn import.
      const isDepartmentPayroll = row.values.total_company_cost !== undefined;
      if (isDepartmentPayroll) {
        // Chi phí nhân sự trên P&L lấy ĐÚNG cột TỔNG CHI PHÍ CÔNG TY trong file (khách chốt
        // 28/09/2026, cột bắt buộc) — gồm bảo hiểm công ty chịu, không gồm bảo hiểm bắt buộc.
        // Trước đây hệ thống tự tính lại bằng tổng bảy cột con (lương giờ công ... bảo hiểm công
        // ty chịu) và bỏ qua ô tổng của file.
        // Bảo hiểm bắt buộc trừ vào lương người lao động nên nằm ngoài công thức trên; nó chỉ
        // đi cùng bảo hiểm công ty chịu thành khoản phải trả cơ quan BHXH.
        const companyInsurance = numberValue(row.values.company_insurance);
        const mandatoryInsurance = numberValue(row.values.mandatory_insurance);
        if (mandatoryInsurance < 0) addError(row, "Bảo hiểm bắt buộc không được âm");
        if (companyInsurance < 0) addError(row, "Bảo hiểm (công ty chịu) không được âm");
        const netAmount = numberValue(row.values.net_amount);
        if (netAmount <= 0) addError(row, "LƯƠNG THỰC NHẬN phải lớn hơn 0");
        /**
         * KHÔNG kiểm "LƯƠNG THỰC NHẬN + hai cột bảo hiểm <= TỔNG CHI PHÍ CÔNG TY" (khách bỏ luật
         * này 22/09/2026: "lương thực nhận không có công thức này").
         *
         * Luật cũ đoán rằng mọi đồng thực nhận đều nằm trong tổng chi phí công ty của ĐÚNG kỳ
         * đó. Bảng lương thật không chạy vậy — thực nhận còn gánh những khoản ngoài bảy cột chi
         * phí (truy lĩnh kỳ trước, tạm ứng hoàn lại...) nên vượt tổng là chuyện bình thường, và
         * file đúng vẫn bị chặn không import được. Số ghi sổ không phụ thuộc phép so này: chi
         * phí lấy TỔNG CHI PHÍ CÔNG TY, công nợ lấy thực nhận và hai cột bảo hiểm, mỗi số đi
         * một đường (lib/import-commit.ts commitDepartmentPayroll).
         */
        if (numberValue(row.values.headcount) < 0) addError(row, "Số lượng nhân sự không được âm");
        if (!text(row.values.department_code)) addError(row, "Bảng lương theo bộ phận bắt buộc có Phòng ban");
      } else {
        const gross = numberValue(row.values.base_salary) + numberValue(row.values.allowance_amount) + numberValue(row.values.bonus_amount);
        const deductions = numberValue(row.values.insurance_amount) + numberValue(row.values.tax_amount) + numberValue(row.values.deduction_amount);
        if (Math.abs(gross - deductions - numberValue(row.values.net_amount)) > 1) {
          addError(row, "Thực nhận không khớp thu nhập trừ các khoản khấu trừ");
        }
      }
    }
    if (importType === "BANK_STATEMENT") {
      normalizeBankStatementRow(row, masterItems, session);
    }
  }

  if (importType === "BANK_STATEMENT") {
    const groups = groupBankStatementRows(result.rows);
    const existing = groups.length > 0
      ? await prisma.bankStatementTransaction.findMany({
          where: {
            OR: groups.map((group) => ({
              bankAccount: text(group.rows[0].values.bank_account),
              transactionCode: text(group.rows[0].values.transaction_code),
            })),
          },
          select: { id: true, bankAccount: true, transactionCode: true },
        })
      : [];
    const existingKeys = new Set(existing.map((row) => `${row.bankAccount}|${row.transactionCode}`.toUpperCase()));

    /**
     * Giao dịch đang nằm trong Thùng rác.
     *
     * `prisma` tự lọc bản ghi đã xoá nên truy vấn trên coi như không có, nhưng ràng buộc
     * @@unique(bankAccount, transactionCode) ở tầng CSDL thì vẫn tính cả dòng đã xoá — cứ để
     * commit chạy thì vỡ ở bước create với thông báo "đã tồn tại" trong khi preview vừa bảo là
     * chưa có. Nói thẳng ra ở bước xem trước, kèm đường xử lý.
     */
    const deletedExisting = groups.length > 0
      ? await prismaRaw.bankStatementTransaction.findMany({
          where: {
            deletedAt: { not: null },
            OR: groups.map((group) => ({
              bankAccount: text(group.rows[0].values.bank_account),
              transactionCode: text(group.rows[0].values.transaction_code),
            })),
          },
          select: { bankAccount: true, transactionCode: true },
        })
      : [];
    const deletedKeys = new Set(deletedExisting.map((row) => `${row.bankAccount}|${row.transactionCode}`.toUpperCase()));

    /**
     * Nghi trùng: cùng tài khoản + cùng ngày + cùng số tiền nhưng KHÁC số tham chiếu.
     *
     * Chống trùng cứng chỉ chạy theo (Tài khoản, Số tham chiếu) — đúng ràng buộc @@unique của
     * bảng. Khi khách sửa rồi import lại, cột Số tham chiếu hay đổi (bị cắt bớt, đổi định
     * dạng), thế là một lần chuyển tiền của ngân hàng nằm hai dòng trong sổ. Dòng thừa đó
     * không gỡ được bằng cách xoá chứng từ — xoá chứng từ chỉ cắt liên kết đối soát — mà vẫn
     * cộng vào "Tiền đã vô" của báo cáo Tiền về đủ chưa, nên báo cáo lệch đúng số tiền của nó.
     *
     * Không chặn cứng: ngân hàng hoàn toàn có thể có hai giao dịch giống hệt nhau trong ngày
     * (hai bill cà thẻ cùng giá). Chỉ đánh dấu để kế toán quyết ở bước xem trước.
     */
    const groupDate = (group: BankStatementImportGroup) => {
      const value = group.rows[0].values.transaction_date;
      return value instanceof Date ? value : parseImportDate(value);
    };
    const pendingGroups = groups.filter((group) => !existingKeys.has(
      `${text(group.rows[0].values.bank_account)}|${text(group.rows[0].values.transaction_code)}`.toUpperCase(),
    ) && groupDate(group));
    const suspectCandidates = pendingGroups.length > 0
      ? await prisma.bankStatementTransaction.findMany({
          where: {
            deletedAt: null,
            OR: pendingGroups.map((group) => ({
              bankAccount: text(group.rows[0].values.bank_account),
              transactionDate: groupDate(group) as Date,
              debitAmount: group.debitAmount,
              creditAmount: group.creditAmount,
            })),
          },
          select: { id: true, bankAccount: true, transactionCode: true, transactionDate: true, debitAmount: true, creditAmount: true },
        })
      : [];
    const suspectByKey = new Map<string, { id: string; transactionCode: string }>();
    for (const candidate of suspectCandidates) {
      const key = bankStatementSuspectKey(candidate.bankAccount, candidate.transactionDate, candidate.debitAmount, candidate.creditAmount);
      if (!suspectByKey.has(key)) suspectByKey.set(key, { id: candidate.id, transactionCode: candidate.transactionCode });
    }

    for (const group of groups) {
      const existingKey = `${text(group.rows[0].values.bank_account)}|${text(group.rows[0].values.transaction_code)}`.toUpperCase();
      if (deletedKeys.has(existingKey)) {
        for (const row of group.rows) {
          addError(
            row,
            `Giao dịch ${text(group.rows[0].values.transaction_code)} đang nằm trong Thùng rác (đã xoá khỏi sổ sao kê). `
            + "Khôi phục lại từ Thùng rác nếu muốn giữ, hoặc bỏ dòng này khỏi file — import lại cùng số tham chiếu sẽ vỡ ràng buộc dữ liệu.",
          );
        }
        continue;
      }

      if (existingKeys.has(existingKey)) {
        for (const row of group.rows) {
          row.values.import_action = "SKIP_EXISTING";
          row.values.auto_process_type = "SKIP_EXISTING";
          row.values.auto_process_note = "Giao dịch đã tồn tại trong hệ thống — commit sẽ bỏ qua, không làm lỗi cả batch";
        }
        continue;
      }

      const groupDateValue = groupDate(group);
      const suspect = groupDateValue
        ? suspectByKey.get(bankStatementSuspectKey(group.rows[0].values.bank_account, groupDateValue, group.debitAmount, group.creditAmount))
        : undefined;
      // Cờ riêng, không mượn `import_action`: các nhánh bên dưới còn ghi đè trường đó
      // (NET_ZERO, GROUP_ALLOCATION) nên cảnh báo sẽ bị mất.
      if (suspect && suspect.transactionCode.toUpperCase() !== text(group.rows[0].values.transaction_code).toUpperCase()) {
        for (const row of group.rows) {
          row.values.suspect_duplicate_id = suspect.id;
          row.values.suspect_duplicate_code = suspect.transactionCode;
        }
        if (options.skipSuspectedDuplicates) {
          for (const row of group.rows) {
            row.values.import_action = "SKIP_SUSPECT_DUPLICATE";
            row.values.auto_process_type = "SKIP_SUSPECT_DUPLICATE";
            row.values.auto_process_note = `Nghi trùng với giao dịch ${suspect.transactionCode} (cùng tài khoản, cùng ngày, cùng số tiền) — kế toán chọn bỏ qua khi Commit`;
          }
          continue;
        }
      }

      if (group.isNetZero) {
        for (const row of group.rows) {
          row.values.import_action = "NET_ZERO";
          row.values.auto_process_type = "NET_ZERO";
          row.values.auto_process_note = `Cặp Nợ/Có đảo nhau, giá trị ròng 0 đ — lưu dấu vết và không tạo phiếu`;
        }
        continue;
      }

      for (const row of group.rows) {
        const category = masterItems.find((item) => item.type === "REVENUE_EXPENSE_CATEGORY" && item.code === text(row.values.category_code));
        const categoryType = normalizeCashflowCategoryType(category?.group);
        const directionMismatch = (group.creditAmount > 0 && categoryType !== "RECEIPT")
          || (group.debitAmount > 0 && categoryType !== "PAYMENT");
        if (directionMismatch) {
          // Kế toán quen nhìn theo sổ 112 (tiền về là Nợ 112) nên hay điền ngược hai cột của
          // sao kê. Nói thẳng quy ước cột và hai đường sửa, đừng chỉ báo "ngược chiều".
          const isInflow = group.creditAmount > 0;
          const columnLabel = isInflow ? "Ghi có" : "Ghi nợ";
          const otherColumn = isInflow ? "Ghi nợ" : "Ghi có";
          const needType = isInflow ? "Thu" : "Chi";
          const currentType = categoryType === "RECEIPT" ? "loại Thu" : categoryType === "PAYMENT" ? "loại Chi" : "chưa phân loại Thu/Chi";
          addError(
            row,
            `Số tiền đang nằm ở cột ${columnLabel} nghĩa là tiền ${isInflow ? "VÀO" : "RA"} tài khoản `
            + `(Ghi nợ = tiền ra, Ghi có = tiền vào), nên Loại thu/chi phải là ${needType}; `
            + `[${text(row.values.category_code)}] đang là ${currentType}. `
            + `Sửa một trong hai: chuyển số tiền sang cột ${otherColumn} nếu điền nhầm cột, hoặc đổi Loại thu/chi sang loại ${needType}.`,
          );
        }
      }

      if (group.rows.length > 1) {
        if (!group.isMultiAllocation) {
          for (const row of group.rows) {
            addError(row, "Mã giao dịch có cả Nợ và Có nhưng giá trị ròng khác 0; cần sửa file trước khi Commit");
          }
        } else {
          const operationTypes = new Set(group.rows.map((row) => text(row.values.operation_type)));
          if (operationTypes.size !== 1) {
            for (const row of group.rows) addError(row, "Các dòng cùng mã giao dịch phải có cùng Loại nghiệp vụ đích");
          }
          const operationType = text(group.rows[0].values.operation_type);
          if (operationType !== "WALLET_SETTLEMENT") {
            // Từ 19/08/2026 đối tác và mã công nợ ĐƯỢC phép khác nhau giữa các dòng cùng mã
            // giao dịch: một lần chuyển tiền trả cho nhiều NCC là nghiệp vụ thật của khách.
            // Chứng từ sẽ có bảng phân bổ theo từng đối tác và gạch nợ từng dòng.
            const businessFields = [
              "branch_code",
              "category_code",
              "increase_money_source_code",
              "decrease_money_source_code",
              "pnl_item_code",
              "deposit_code",
              // Trước đây là "accounting_date"; cột đó đã bỏ nên giá trị luôn bằng Ngày giao dịch.
              // Giữ phép kiểm bằng chính cột nguồn: các dòng cùng một mã giao dịch phải cùng ngày.
              "transaction_date",
            ];
            const hasMixedBusinessAllocation = businessFields.some((field) => (
              new Set(group.rows.map((row) => text(row.values[field]))).size > 1
            ));
            if (hasMixedBusinessAllocation) {
              for (const row of group.rows) {
                addError(row, "Một mã giao dịch ngoài Ví không được phân bổ sang nhiều nghiệp vụ (khác Loại thu/chi, nguồn tiền, ngày...); hãy tách mã giao dịch trong file trước khi Commit");
              }
            }
          }
          for (const row of group.rows) {
            row.values.import_action = "GROUP_ALLOCATION";
            row.values.auto_process_note = `Gộp ${group.rows.length} dòng thành 1 giao dịch; giữ từng ngày doanh thu ở bảng phân bổ`;
          }
        }
      }
    }

    const debtRows = result.rows.filter((row) => ["AR_COLLECTION", "AP_PAYMENT"].includes(text(row.values.operation_type)));
    const debtReferences = [...new Set(debtRows.map((row) => text(row.values.debt_reference)).filter(Boolean))];
    const debts = debtReferences.length > 0
      ? await prisma.debtRecord.findMany({
          where: { code: { in: debtReferences }, deletedAt: null },
          select: { code: true, debtType: true, partnerCode: true, branchCode: true, outstandingAmount: true, status: true },
        })
      : [];
    const debtByCode = new Map(debts.map((debt) => [debt.code, debt]));
    const amountByDebt = new Map<string, number>();
    for (const row of debtRows) {
      const reference = text(row.values.debt_reference);
      // Dòng công nợ suy từ cột đối tác không có mã công nợ cụ thể: chứng từ vẫn lập,
      // chỉ chưa gạch sổ nợ chi tiết — không phải lỗi.
      if (!reference) continue;
      const debt = debtByCode.get(reference);
      const expectedType = text(row.values.operation_type) === "AR_COLLECTION" ? "RECEIVABLE" : "PAYABLE";
      const amount = Math.round(numberValue(row.values.credit_amount) || numberValue(row.values.debit_amount));
      amountByDebt.set(reference, (amountByDebt.get(reference) || 0) + amount);
      if (!debt) addError(row, `Mã công nợ [${reference}] không tồn tại`);
      else {
        if (debt.status === "SETTLED" || debt.outstandingAmount <= 0) addError(row, `Công nợ [${reference}] đã tất toán`);
        if (debt.debtType !== expectedType) addError(row, `Công nợ [${reference}] không đúng loại ${expectedType}`);
        if (debt.partnerCode !== text(row.values.partner_code)) addError(row, `Công nợ [${reference}] không thuộc đối tác đã khai báo`);
        if (debt.branchCode !== text(row.values.branch_code)) addError(row, `Công nợ [${reference}] không thuộc cửa hàng đã khai báo`);
      }
    }
    for (const row of debtRows) {
      const reference = text(row.values.debt_reference);
      const debt = debtByCode.get(reference);
      if (debt && (amountByDebt.get(reference) || 0) > debt.outstandingAmount + 1) {
        addError(row, `Tổng thanh toán công nợ [${reference}] vượt số còn phải thu/trả`);
      }
    }

    const refundRows = result.rows.filter((row) => text(row.values.operation_type) === "DEPOSIT_REFUND");
    const depositCodes = [...new Set(refundRows.map((row) => text(row.values.deposit_code)).filter(Boolean))];
    const deposits = depositCodes.length > 0
      ? await prisma.deposit.findMany({
          where: { code: { in: depositCodes }, deletedAt: null },
          select: { code: true, branchCode: true, partnerCode: true, remainingAmount: true },
        })
      : [];
    const depositByCode = new Map(deposits.map((deposit) => [deposit.code, deposit]));
    const amountByDeposit = new Map<string, number>();
    for (const row of refundRows) {
      const code = text(row.values.deposit_code);
      const deposit = depositByCode.get(code);
      const amount = Math.round(numberValue(row.values.debit_amount));
      amountByDeposit.set(code, (amountByDeposit.get(code) || 0) + amount);
      if (!deposit) addError(row, `Mã tiền cọc [${code}] không tồn tại`);
      else {
        if (deposit.branchCode !== text(row.values.branch_code)) addError(row, `Tiền cọc [${code}] không thuộc cửa hàng đã khai báo`);
        if (deposit.partnerCode !== text(row.values.partner_code)) addError(row, `Tiền cọc [${code}] không thuộc đối tác đã khai báo`);
      }
    }
    for (const row of refundRows) {
      const code = text(row.values.deposit_code);
      const deposit = depositByCode.get(code);
      if (deposit && (amountByDeposit.get(code) || 0) > deposit.remainingAmount + 1) {
        addError(row, `Tổng hoàn cọc [${code}] vượt số dư cọc còn lại`);
      }
    }

    await zeroPreGoLiveWalletFees(result.rows);
    await fillWalletGrossFromPosRevenue(result.rows, masterItems);

    // Commit khóa sổ theo CẢ HAI mốc ngày, và chỉ cần một dòng vướng kỳ đã khóa là rollback
    // sạch batch. Preview vì vậy phải soi đủ hai mốc, nếu không người dùng sẽ thấy file "hợp lệ"
    // rồi chết ở bước Commit mà không biết dòng nào sai.
    //
    // Không soi accounting_date nữa: cột "Ngày hạch toán" đã bỏ khỏi file nên giá trị luôn bằng
    // Ngày giao dịch — để lại thì thông báo lỗi chỉ vào một cột người dùng không hề có.
    const bankStatementPeriodFields = [
      { field: "transaction_date", label: "Ngày giao dịch" },
      { field: "source_date", label: "Ngày nguồn tiền" },
    ];
    const periodChecks = new Map<string, { date: Date; branchCode: string; labels: Set<string>; rows: Set<ParsedImportRow> }>();
    for (const row of result.rows) {
      const branchCode = text(row.values.branch_code);
      if (!branchCode) continue;
      for (const { field, label } of bankStatementPeriodFields) {
        const date = row.values[field] instanceof Date ? (row.values[field] as Date) : null;
        if (!date) continue;
        const key = `${branchCode}:${date.toISOString().slice(0, 7)}`;
        const current = periodChecks.get(key);
        if (current) {
          current.labels.add(label);
          current.rows.add(row);
        } else {
          periodChecks.set(key, { date, branchCode, labels: new Set([label]), rows: new Set([row]) });
        }
      }
    }
    for (const { date, branchCode, labels, rows } of periodChecks.values()) {
      if (await isPeriodLocked(date, branchCode)) {
        const period = date.toISOString().slice(0, 7);
        const fieldList = [...labels].join(" / ");
        for (const row of rows) addError(row, `Kỳ ${period} của ${branchCode} đã khóa (theo ${fieldList})`);
      }
    }
  }

  // Kỳ khoá phải báo ngay ở preview cho cả import kho/kiểm kê/POS — commit đã có chốt chặn
  // (assertImportPeriodsOpen) nhưng để người dùng thấy file "hợp lệ" rồi chết ở Commit là tệ.
  const periodDateFieldByType: Partial<Record<ImportType, string>> = {
    INVENTORY_TRANSACTION: "transaction_date",
    STOCKTAKE: "stocktake_date",
    REVENUE_POS: "sale_date",
    PRODUCTION: "production_date",
    WASTE: "waste_date",
  };
  const periodDateField = periodDateFieldByType[importType];
  if (periodDateField) {
    const lockChecks = new Map<string, { date: Date; branchCode: string; rows: ParsedImportRow[] }>();
    for (const row of result.rows) {
      const branchCode = text(row.values.branch_code);
      const date = row.values[periodDateField] instanceof Date ? (row.values[periodDateField] as Date) : null;
      if (!branchCode || !date) continue;
      const key = `${branchCode}:${date.toISOString().slice(0, 7)}`;
      const current = lockChecks.get(key);
      if (current) current.rows.push(row);
      else lockChecks.set(key, { date, branchCode, rows: [row] });
    }
    for (const { date, branchCode, rows } of lockChecks.values()) {
      if (await isPeriodLocked(date, branchCode)) {
        const period = date.toISOString().slice(0, 7);
        for (const row of rows) addError(row, `Kỳ ${period} của ${branchCode} đã khóa sổ — không thể ghi thêm chứng từ`);
      }
    }
  }

  result.validRows = result.rows.filter((row) => row.errors.length === 0).length;
  result.errorRows = result.rows.length - result.validRows;
  return result;
}
