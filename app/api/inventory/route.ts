import { branchInScopeOrShared, branchScopeOf, hasAllBranches } from "@/lib/branch-scope";
import { NextResponse } from "next/server";
import { normalizeUnitCode } from "@/lib/unit-code";
import { prismaDateRange, vnRangeBounds, vnToday } from "@/lib/date-range";
import { loadActivePrices } from "@/lib/supplier-price-list-db";
import { Prisma } from "@prisma/custom-client";
import { requireMenuAccess, requireMenuAction } from "@/lib/api-auth";
import { prisma, prismaRaw, type TxClient } from "@/lib/prisma";
import { vnDay as vnDayOf } from "@/lib/recipe-validity";
import { apiError, assertPeriodOpen, businessError, cleanText, isPeriodLocked, toDate, toNumber } from "@/lib/phase3";
import { requestedBranch, assertBranchAccess, repostInventoryCogs } from "@/lib/accounting";
import { allowedWarehousesOf, assertWarehouseAccess, isTransferDestination, scopeWarehouses } from "@/lib/warehouse-scope";
import { isWasteSubType, normalizeStockTransactionType, normalizeWasteSubType, postInventoryTransaction, repostInventoryTransaction, reverseStockEffect } from "@/lib/inventory-stock";
import { createPurchasePayable, payableUnitByItem, purchasePayableCodeOf, removePurchasePayables, syncPurchasePayable, PURCHASE_PAYABLE_SOURCE } from "@/lib/purchase-payable";
import { postStockTransfer, syncTransferInternalDebt } from "@/lib/inventory-transfer";
import { STOCKTAKE_APPROVED, STOCKTAKE_PENDING, STOCKTAKE_RETURNED, isStocktakeEditable, stocktakeStatusLabel } from "@/lib/stocktake-status";
import { EXPLOSION_ISSUE_TYPES, EXPLOSION_PENDING, explodedRunOf, isExplosionIssueType, loadPendingExplosionSources, refreshTransferExplosionStatus, releaseExplosionSources, semiFinishedWithRecipeChecker } from "@/lib/explosion-sources";
import { averageCostByItem } from "@/lib/inventory-average-cost";
import { parseVatRate, VAT_RATE_CODES } from "@/lib/inventory-vat";
import { computeRecipeUnitCosts, lineConversionRate, pickRecipeForDate, recipeContentSignature, type ExplosionRecipe } from "@/lib/production-explosion";
import { writeAuditLog } from "@/lib/audit-log";
import { DOC_IMAGE_TX, parseDocImages, requireDocImages, saveDocImages } from "@/lib/document-images";
import type { DemoSession } from "@/lib/auth-demo";
import { executeExplosion, rerunExplosions, type AffectedExplosionRun } from "@/lib/inventory-explosion";
import { loadMissingRecipeReport } from "@/lib/missing-recipes";
import { buildMonthlyCostSummary } from "@/lib/recipe-cost-summary";
import { netMovementsAfter } from "@/lib/stocktake-batch";
import { buildStockSummary, type MovementTotalRow, type OpeningInventoryTotal } from "@/lib/stock-summary";
import { lockBlockers, openingMismatches, unlockBlockers } from "@/lib/stocktake-explanation-order";
import { assertStocktakeReopenAllowed, EXPLANATION_DRAFT, EXPLANATION_LOCKED, explanationNumbersChanged, inheritedExplanationNotes, listStocktakeSources, liveSiblingExplanations, loadStocktakeSource, orphanExplanations, snapshotExplanation, stocktakeUnitCosts, type ExplanationLine, type StocktakeSourceType } from "@/lib/stocktake-explanation";
import { compactFlowDocument, FLOW_DOCUMENT_LIMIT } from "@/lib/inventory-flow-list";
import { postStocktakeAdjustments, resyncOpenStocktakes, resyncStocktake, resyncStocktakeBatch, unpostStocktakeAdjustments } from "@/lib/stocktake-resync";
import { EDIT_STOCKTAKE_COUNT, countEditsOf, editStocktakeCount, loadCountDetail, loadSheetLines, type CountSourceType } from "@/lib/stocktake-count-edit";
import { approveTransferRequest, buildTransferRequestLines, canReceiveTransfer, canSendTransfer, dispatchTransferRequest, TRANSFER_APPROVED, TRANSFER_DISPATCH_REFERENCE, TRANSFER_PENDING, TRANSFER_RETURNED, undoTransferDispatch } from "@/lib/inventory-transfer-request";
import {
  duplicatedInTrashMessage,
  findDeletedByUnique,
  softDeleteRecord,
  SoftDeleteError,
} from "@/lib/soft-delete";
import { scopePayloadByTab } from "@/lib/tab-scope";
import { INVENTORY_ITEM_TYPES, isWarehouseStocktakeItemType } from "@/lib/inventory-scope";
import { ISSUE_ALLOCATION_SOURCE, issueAllocationCode, syncIssueAllocation } from "@/lib/uniform-allocation";
import { isIssuePnlCandidate, issuePnlCandidates } from "@/lib/inventory-cogs";
import { roundPeriodCount } from "@/lib/period-count";
import { PURCHASE_COST_TYPES } from "@/lib/purchase-cost";
import { packStockMovements } from "@/lib/stock-movement-pack";
import { nextStockDocCode, nextStocktakeCode } from "@/lib/inventory-stock";
import { isRevenueGroupCategory } from "@/lib/voucher-rules";
import { loadItemRevenueOptions, loadNonInventoryRevenueGroups, revenueKindFromText, tracksInventory, type CategoryLookupClient } from "@/lib/revenue-source";
import { normalizeGoodsGroup } from "@/lib/goods-group";
import { safeConversionRate } from "@/lib/unit-conversion";
import { outputConversionRateProblem, resolveOutputConversionRate } from "@/lib/recipe-output-rate";
import { roundVnd } from "@/lib/round-vnd";
import { explosionPostingDate } from "@/lib/revenue-date";
import { assertPurchaseReceiptEditable, syncPurchaseReceiptEdit } from "@/lib/purchase-receipt-edit";

const menuHref = "/inventory";

/** Sai số cho phép khi so sánh số lượng tồn kho (Float). */
const quantityEpsilon = 0.000001;
/** Đề nghị/đơn mua hàng còn hiệu lực -> mặt hàng đang được sử dụng. */
const openRequestStatuses = ["DRAFT", "PENDING_APPROVAL", "APPROVED", "ORDERED"];
const openOrderStatuses = ["DRAFT", "APPROVED", "PARTIALLY_RECEIVED"];
/** Phiếu kho sinh tự động từ nghiệp vụ khác thì phải xử lý ở chứng từ gốc. */
const derivedReferenceTypes: Record<string, string> = {
  STOCKTAKE: "phiếu kiểm kê",
  PURCHASE_ORDER: "đơn mua hàng",
  PRODUCTION: "lệnh chế biến",
  // Phiếu chuyển đi của điều chuyển chờ duyệt (hàng đi đường, 26/10/2026): sửa / huỷ ở phiếu chờ duyệt.
  [TRANSFER_DISPATCH_REFERENCE]: "phiếu điều chuyển chờ duyệt",
};

type InputLine = { sourceLineId?: unknown; itemId?: unknown; itemCode?: unknown; quantity?: unknown; actualQuantity?: unknown; inputQuantity?: unknown; unitCode?: unknown; inputUnitCode?: unknown; unitCost?: unknown; inputUnitCost?: unknown; vatRate?: unknown; vatAmount?: unknown; discountRate?: unknown; discountAmount?: unknown; note?: unknown; wasteRate?: unknown; conversionRate?: unknown; reason?: unknown };
const validItemTypes: readonly string[] = INVENTORY_ITEM_TYPES;

/**
 * Thue suat GTGT tu man hinh gui len ("8%", "KKKNT", o trong). Gia tri la thi chan ngay thay vi
 * nhan bua thanh 0%: sai thue suat la sai so cong no phai tra NCC.
 */
function vatRateFrom(value: unknown) {
  const parsed = parseVatRate(value);
  if (!parsed.ok) businessError(`Thuế suất GTGT [${cleanText(value)}] không hợp lệ. Chỉ nhận: ${VAT_RATE_CODES.join(", ")}`);
  return (parsed as { ok: true; rate: number | null }).rate;
}

/** Chi phí mua hàng của phiếu (lib/purchase-cost.ts): chỉ phiếu nhập mua, không âm. */
function purchaseCostFrom(value: unknown, transactionType: string) {
  if (!PURCHASE_COST_TYPES.has(transactionType)) return 0;
  const amount = value === undefined || value === null || value === "" ? 0 : Number(value);
  if (!Number.isFinite(amount) || amount < 0) businessError("Chi phí mua hàng phải là số không âm");
  return amount;
}

function linesFrom(value: unknown) {
  if (!Array.isArray(value)) return [];
  return (value as InputLine[]).map((line) => ({
    itemId: cleanText(line.itemId),
    itemCode: cleanText(line.itemCode),
    /** Id dòng cũ mà dòng này sửa từ đó — sửa phiếu nhận PO khớp dòng PO theo đây. */
    sourceLineId: cleanText(line.sourceLineId) || null,
    quantity: toNumber(line.inputQuantity ?? line.quantity),
    inputQuantity: toNumber(line.inputQuantity ?? line.quantity),
    unitCode: cleanText(line.inputUnitCode ?? line.unitCode),
    inputUnitCode: cleanText(line.inputUnitCode ?? line.unitCode),
    unitCost: toNumber(line.inputUnitCost ?? line.unitCost),
    inputUnitCost: toNumber(line.inputUnitCost ?? line.unitCost),
    vatRate: vatRateFrom(line.vatRate),
    // Ô "Tiền thuế" để trống thì KHÔNG gửi số 0 xuống: 0 là một lời khai (thuế đúng bằng 0),
    // còn để trống nghĩa là cứ tính theo thuế suất như cũ.
    vatAmount: cleanText(line.vatAmount) === "" ? undefined : toNumber(line.vatAmount),
    // Chiết khấu: ô % hoặc ô số tiền (khách 26/10/2026) — chuỗi thô, lib/purchase-discount đọc và kiểm.
    discountRate: cleanText(line.discountRate),
    discountAmount: cleanText(line.discountAmount),
    note: cleanText(line.note),
    wasteRate: toNumber(line.wasteRate),
    conversionRate: toNumber(line.conversionRate),
  })).filter((line) => (line.itemId || line.itemCode) && line.quantity > 0);
}

function stocktakeLinesFrom(value: unknown) {
  if (!Array.isArray(value)) return [];
  return (value as (InputLine & { systemQuantity?: unknown })[]).map((line) => ({
    itemId: cleanText(line.itemId),
    itemCode: cleanText(line.itemCode),
    actualQuantity: toNumber(line.actualQuantity ?? line.quantity),
    // Số tồn NGƯỜI ĐẾM đã thấy lúc chốt số — server so với tồn hiện tại để phát hiện tồn đã
    // đổi giữa lúc mở màn hình và lúc duyệt (bán hàng trong ngày...). Không gửi thì bỏ kiểm.
    systemQuantity: line.systemQuantity === undefined || line.systemQuantity === null || line.systemQuantity === "" ? null : toNumber(line.systemQuantity),
    unitCost: toNumber(line.unitCost ?? line.inputUnitCost),
    reason: cleanText(line.reason),
  })).filter((line) => (line.itemId || line.itemCode) && Number.isFinite(line.actualQuantity) && line.actualQuantity >= 0);
}

/** Ngày theo lịch máy chủ dạng YYYY-MM-DD — toISOString đổi sang UTC nên lệch ngày ở múi giờ +07. */
function isoDay(value: Date) {
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
}

/** Hạng mục P&L của phiếu Xuất khác: bắt buộc (trừ xuất đồng phục có phân bổ), phải có trong danh mục và đang dùng. */
async function checkedIssuePnlItem(value: unknown, optional = false) {
  const code = cleanText(value).toUpperCase();
  if (!code) {
    if (optional) return null;
    businessError("Phiếu Xuất khác phải chọn Hạng mục P&L — giá trị xuất lên thẳng hạng mục đó, không vào giá vốn.");
  }
  const item = await prisma.masterDataItem.findFirst({ where: { type: "PNL_ITEM", code }, select: { code: true, name: true, subGroup: true, group: true, status: true } });
  if (!item) businessError(`Hạng mục P&L ${code} không có trong danh mục`);
  if (item?.status && item.status !== "ACTIVE") businessError(`Hạng mục P&L ${code} đã ngừng dùng`);
  // Doanh thu / thu nhập khác / lương không nhận trị giá hàng xuất kho (khách 18/11/2026).
  const groups = await prisma.masterDataItem.findMany({ where: { type: "PNL_GROUP" }, select: { code: true, name: true, group: true } });
  if (item && !isIssuePnlCandidate(item, groups)) businessError(`Hạng mục ${item.name} không phải hạng mục chi phí dùng cho hàng xuất kho — chọn hạng mục chi phí (biến đổi, cố định, marketing, đầu tư ban đầu hoặc giá vốn).`);
  return code;
}

function stockPrefix(transactionType: string) {
  if (transactionType === "NHAP_MUA") return "NM";
  if (transactionType === "NHAP_KHAC") return "NK";
  if (transactionType === "NHAP_CHE_BIEN") return "NCB";
  if (transactionType === "NHAP_KIEM_KE") return "NKK";
  if (transactionType === "XUAT_BAN") return "XB";
  if (transactionType === "XUAT_HUY") return "HH";
  if (transactionType === "XUAT_TEST_MON") return "XTM";
  if (transactionType === "XUAT_TRA_NCC") return "XTN";
  if (transactionType === "XUAT_CHE_BIEN") return "XCB";
  if (transactionType === "XUAT_KIEM_KE") return "XKK";
  if (transactionType === "DIEU_CHUYEN") return "DCK";
  return "XK";
}

/** Số tháng phân bổ đồng phục gửi lên: trống / 0 = không phân bổ; số lẻ giữ 2 chữ số. */
function allocationMonthsFrom(value: unknown) {
  if (value === undefined || value === null || cleanText(value) === "") return 0;
  const months = roundPeriodCount(toNumber(value));
  if (!Number.isFinite(months) || months < 0 || months > 120) businessError("Số tháng phân bổ phải từ 0 đến 120");
  return months;
}

function normalizeItemType(value: unknown) {
  const raw = cleanText(value).toUpperCase();
  if (!raw || raw === "MATERIAL" || raw === "RAW" || raw === "NVL") return "RAW_MATERIAL";
  if (raw === "BTP" || raw === "SEMI" || raw === "SEMI_FINISHED_GOOD") return "SEMI_FINISHED";
  if (raw === "TP" || raw === "PRODUCT" || raw === "FINISHED_GOOD") return "FINISHED";
  if (raw === "HH" || raw === "HANG_HOA" || raw === "MERCHANDISE") return "GOODS";
  if (raw === "DP" || raw === "DONG_PHUC") return "UNIFORM";
  return raw;
}


/** Phân nhóm mặt hàng phải tồn tại, còn hoạt động và thuộc đúng loại mặt hàng. */
async function resolveItemCategory(itemType: string, value: unknown) {
  const categoryCode = cleanText(value).toUpperCase();
  if (!categoryCode) return null;
  const group = await prisma.masterDataItem.findFirst({
    where: { type: "INVENTORY_ITEM_GROUP", code: categoryCode, status: "ACTIVE" },
  });
  if (!group) businessError(`Phân nhóm [${categoryCode}] không tồn tại hoặc đã ngưng hoạt động.`);
  const groupType = (group?.group || "").toUpperCase();
  if (groupType && groupType !== "OTHER" && groupType !== itemType) {
    businessError(`Phân nhóm ${group?.name} thuộc loại ${groupType}, không gán được cho mặt hàng loại ${itemType}.`);
  }
  return group?.code || null;
}

/**
 * Nhóm doanh thu của mặt hàng: mã danh mục Thu/Chi khai ở nhóm NHÓM DOANH THU (REVENUE_SOURCE).
 * Loại thu quỹ (thu tiền thừa, thu đặt cọc, NCC hoàn tiền...) là tiền vào thật nhưng không phải
 * doanh thu nên không gán được — import doanh thu POS dùng đúng mã này làm categoryCode 511.
 *
 * `currentCode` là giá trị đang lưu của mặt hàng: dữ liệu cũ lỡ gán loại thu vẫn sửa được các
 * trường khác mà không bị chặn, giao diện lo phần cảnh báo để người dùng gán lại.
 */
async function resolveItemRevenueGroup(value: unknown, currentCode?: string | null) {
  const code = cleanText(value).toUpperCase();
  if (!code) return null;
  if (code === (currentCode || "").toUpperCase()) return currentCode || null;
  // Chỉ nhận nhóm món Bếp / Bar / Phụ thu — danh mục đang hoạt động hoặc nhóm dự phòng của P&L
  // khi khách chưa / không còn danh mục cho loại món đó (03/10/2026).
  const options = await loadItemRevenueOptions(prisma as unknown as CategoryLookupClient);
  const option = options.find((candidate) => candidate.code.toUpperCase() === code);
  if (!option) {
    businessError(`[${code}] không phải nhóm doanh thu của món — chọn ${options.map((candidate) => candidate.name).join(" / ")}.`);
  }
  return option?.code || null;
}

/** Dòng định mức khi sửa BOM: báo lỗi rõ ràng thay vì lặng lẽ loại bỏ. */
function editableRecipeLines(value: unknown) {
  if (!Array.isArray(value)) businessError("Danh sách nguyên liệu không hợp lệ");
  const lines = (value as InputLine[]).map((line) => ({
    itemId: cleanText(line.itemId),
    itemCode: cleanText(line.itemCode),
    quantity: toNumber(line.quantity ?? line.inputQuantity),
    unitCode: cleanText(line.unitCode ?? line.inputUnitCode),
    conversionRate: toNumber(line.conversionRate),
    wasteRate: toNumber(line.wasteRate),
  }));
  if (lines.length === 0) businessError("Định lượng cần ít nhất một nguyên liệu");
  for (const line of lines) {
    if (!line.itemId && !line.itemCode) businessError("Nguyên liệu là bắt buộc trên từng dòng");
    if (!(line.quantity > 0)) businessError("Định lượng của từng nguyên liệu phải lớn hơn 0");
    if (line.wasteRate < 0) businessError("Tỷ lệ hao hụt không được âm");
  }
  return lines;
}

async function createOrUpdateConversion(itemId: string, purchaseUnit: string, conversionRate: number, note?: string, options: { normalizeCode?: boolean } = {}) {
  if (!purchaseUnit && !conversionRate) return null;
  if (!purchaseUnit) businessError("ĐVT mua là bắt buộc khi khai báo quy đổi");
  if (!Number.isFinite(conversionRate) || conversionRate <= 0) businessError("Tỷ lệ quy đổi phải lớn hơn 0");
  if (conversionRate < 1) businessError("Tỷ lệ quy đổi phải tính từ ĐVT mua về ĐVT cơ bản và không được nhỏ hơn 1");
  // Mã chuẩn hoá (bỏ dấu, viết hoa, bỏ khoảng trắng — khách 23/11/2026). Mặt hàng đã có ĐVT mua
  // trùng mã sau chuẩn hoá (dòng cũ "THÙNG") thì sửa đúng dòng đó, không đẻ thêm "THUNG".
  // Chỉ áp cho ĐVT MUA; dòng ĐVT cơ bản giữ đúng chữ ĐVT tồn viết hoa như cũ (nhiều chỗ so
  // unitCode với item.unit.toUpperCase(), "MÓN" mà thành "MON" là lệch).
  const normalizedCode = options.normalizeCode ? normalizeUnitCode(purchaseUnit) : purchaseUnit.toUpperCase();
  const existingConversions = options.normalizeCode ? await prisma.itemUnitConversion.findMany({ where: { itemId }, select: { unitCode: true } }) : [];
  const unitCode = existingConversions.find((conversion) => normalizeUnitCode(conversion.unitCode) === normalizedCode)?.unitCode || normalizedCode;
  if (!unitCode) businessError("ĐVT mua là bắt buộc khi khai báo quy đổi");
  if (unitCode.length > 32) businessError("ĐVT mua không được vượt quá 32 ký tự");
  // "1 KG = 1000 KG" là khai sai (đúng ra ĐVT tồn là G). Chặn tại đây để không đẻ thêm dữ liệu
  // hỏng — thứ đã làm 1.277 mặt hàng trong danh mục nhân sai số lượng gấp 1000 lần.
  const owner = await prisma.inventoryItem.findUnique({ where: { id: itemId }, select: { unit: true, code: true } });
  if (owner && (unitCode === owner.unit.trim().toUpperCase() || normalizeUnitCode(unitCode) === normalizeUnitCode(owner.unit)) && conversionRate !== 1) {
    businessError(`ĐVT mua [${purchaseUnit}] trùng ĐVT tồn kho của ${owner.code} nên tỷ lệ quy đổi phải là 1. Nếu ý bạn là "1 ${purchaseUnit} = ${conversionRate} đơn vị nhỏ hơn" thì hãy sửa ĐVT tồn kho của mặt hàng thành đơn vị nhỏ đó (ví dụ ĐVT tồn G, ĐVT mua KG, tỷ lệ 1000).`);
  }
  return prisma.itemUnitConversion.upsert({
    where: { itemId_unitCode: { itemId, unitCode } },
    create: { itemId, unitCode, unitName: options.normalizeCode ? unitCode : purchaseUnit, conversionRate, isDefaultPurchase: conversionRate > 1, note: note || null },
    update: { ...(options.normalizeCode ? {} : { unitName: purchaseUnit }), conversionRate, isDefaultPurchase: conversionRate > 1, note: note || null },
  });
}

/** Mặt hàng đính kèm trên dòng phiếu: màn hình chỉ đọc mấy cột này, không cần cả bản ghi. */
/** Mặt hàng đi kèm từng dòng tồn: chỉ cột màn Tồn kho / Kiểm kê / Nhập Xuất Tồn đọc (không cả bản ghi). */
const balanceItemSelect = { id: true, code: true, name: true, unit: true, itemType: true, goodsGroup: true, minStock: true } as const;
const lineItemSelect = { id: true, code: true, name: true, unit: true, itemType: true, minStock: true, requiresImage: true } as const;


type MovementLineSource = {
  id: string;
  code: string;
  transactionType: string;
  subType: string | null;
  transactionDate: Date;
  branchCode: string;
  warehouseCode: string;
  toWarehouseCode: string | null;
  referenceCode: string | null;
  partnerCode: string | null;
  note: string | null;
  lines: Array<{
    quantity: number; unitCost: number; totalCost: number;
    inputQuantity?: number | null; inputUnitCode?: string | null; inputUnitCost?: number | null; vatRate?: number | null; vatAmount?: number; purchaseCostShare?: number; discountAmount?: number;
    item: { code: string; name: string; unit: string; itemType: string; goodsGroup: string | null };
  }>;
};

/**
 * Các cột tiền của dòng NHẬP MUA theo đúng phiếu nhập (khách 13/11/2026, báo cáo Chi tiết nhập):
 * trước thuế = SL × đơn giá NCC, chiết khấu, thuế suất, tiền thuế, sau thuế — cùng công thức với
 * phiếu in (lib/stock-print-rows). Phiếu nhập loại khác không có thuế / chiết khấu: trước thuế =
 * sau thuế = giá trị nhập.
 */
function purchaseLineAmounts(transactionType: string, line: MovementLineSource["lines"][number]) {
  if (transactionType !== "NHAP_MUA") return null;
  const discountAmount = line.discountAmount || 0;
  const vatAmount = line.vatAmount || 0;
  const grossAmount = line.inputQuantity !== null && line.inputQuantity !== undefined && line.inputUnitCost !== null && line.inputUnitCost !== undefined
    ? roundVnd(line.inputQuantity * line.inputUnitCost)
    : line.totalCost - (line.purchaseCostShare || 0) - vatAmount + discountAmount;
  return { grossAmount, discountAmount, vatRate: line.vatRate ?? null, vatAmount };
}

/**
 * Nhật ký nhập/xuất từng dòng của tab Tồn kho. Điều chuyển sinh hai dòng: vế xuất ở kho đi và
 * vế nhập ở kho nhận (`counterpartWarehouseCode` là kho bên kia). Đủ cột cho các báo cáo tổng hợp /
 * chi tiết nhập, xuất (nhóm hàng hóa, NCC, đơn giá, diễn giải).
 */
function buildStockMovements(transactions: MovementLineSource[], partnerNames: Map<string, string> = new Map(), unitNames: Map<string, string> = new Map()) {
  const rows: Array<{
    transactionId: string; code: string; transactionType: string; subType: string | null; transactionDate: Date; branchCode: string;
    warehouseCode: string; toWarehouseCode: string | null; counterpartWarehouseCode: string | null;
    itemCode: string; itemName: string; unit: string; itemType: string; goodsGroup: string | null;
    quantity: number; inboundQuantity: number; outboundQuantity: number; unitCost: number; value: number;
    referenceCode: string | null; partnerCode: string | null; partnerName: string | null; note: string | null;
    purchase: ReturnType<typeof purchaseLineAmounts>;
    purchaseUnit?: string | null; purchaseQuantity?: number | null;
  }> = [];
  for (const transaction of transactions) {
    const inbound = transaction.transactionType.startsWith("NHAP_");
    const outbound = transaction.transactionType.startsWith("XUAT_") || transaction.transactionType === "DIEU_CHUYEN";
    if (!inbound && !outbound) continue;
    const partnerCode = transaction.partnerCode || null;
    for (const line of transaction.lines) {
      const base = {
        transactionId: transaction.id,
        code: transaction.code,
        transactionType: transaction.transactionType,
        subType: transaction.subType,
        transactionDate: transaction.transactionDate,
        branchCode: transaction.branchCode,
        itemCode: line.item.code,
        itemName: line.item.name,
        unit: line.item.unit,
        itemType: line.item.itemType,
        goodsGroup: line.item.goodsGroup,
        quantity: line.quantity,
        unitCost: line.unitCost,
        value: line.totalCost,
        referenceCode: transaction.referenceCode,
        partnerCode,
        partnerName: partnerCode ? partnerNames.get(partnerCode.toUpperCase()) || null : null,
        note: transaction.note,
        purchase: purchaseLineAmounts(transaction.transactionType, line),
      };
      // ĐVT mua của dòng NHẬP (khách 18/11/2026): khai ĐVT khác ĐVT tồn thì báo cáo nhập có thêm
      // cột ĐVT mua / SL / đơn giá theo ĐVT mua. Nhập thẳng ĐVT tồn thì để trống — báo cáo lấy ĐVT tồn.
      const inputUnit = (line.inputUnitCode || "").trim();
      const purchaseUnit = inputUnit && line.inputQuantity !== null && line.inputQuantity !== undefined && inputUnit.toUpperCase() !== line.item.unit.trim().toUpperCase()
        ? { purchaseUnit: unitNames.get(`${line.item.code.toUpperCase()}|${inputUnit.toUpperCase()}`) || inputUnit, purchaseQuantity: line.inputQuantity }
        : {};
      rows.push({
        ...base,
        ...(inbound ? purchaseUnit : {}),
        warehouseCode: transaction.warehouseCode,
        toWarehouseCode: transaction.toWarehouseCode,
        counterpartWarehouseCode: transaction.toWarehouseCode,
        inboundQuantity: inbound ? line.quantity : 0,
        outboundQuantity: inbound ? 0 : line.quantity,
      });
      if (transaction.transactionType === "DIEU_CHUYEN" && transaction.toWarehouseCode) {
        rows.push({ ...base, ...purchaseUnit, warehouseCode: transaction.toWarehouseCode, toWarehouseCode: null, counterpartWarehouseCode: transaction.warehouseCode, inboundQuantity: line.quantity, outboundQuantity: 0 });
      }
    }
  }
  return rows;
}

/**
 * Tổng nhập/xuất từ trước tới nay theo mặt hàng × kho × loại phiếu, cộng sẵn trong SQL. Trước
 * đây GET nạp nguyên lịch sử phiếu kho kèm từng dòng và mặt hàng chỉ để cộng mấy con số này —
 * rã nguyên liệu mỗi ngày sinh hàng trăm dòng nên màn Kho càng dùng lâu càng chậm.
 * `side = 'TO'` là vế nhập của điều chuyển, đứng ở kho nhận.
 */
/**
 * Kỳ của bảng Nhập - Xuất - Tồn ở tab Tồn kho: cùng ô Từ ngày / Đến ngày với nhật ký phát sinh
 * (reportFrom / reportTo). Cắt theo NGÀY UTC như màn hình lọc nhật ký (ngày ISO), để hai bảng
 * khớp nhau. Bỏ trống đầu nào là không chặn đầu đó.
 */
function stockPeriod(searchParams: URLSearchParams) {
  // Ngày theo giờ VIỆT NAM (đầu ngày 00:00 +07): "đến 26/08" là hết 23:59:59 ngày 26/08 giờ VN,
  // khớp giờ chốt kiểm kê / Giải trình (trước đây mốc 00:00 UTC = 07:00 sáng hôm sau).
  // Kèm giờ (khách 30/10/2026): "đến 16:48" tính trọn phút như giờ chốt kiểm kê.
  const bounds = vnRangeBounds({
    from: searchParams.get("reportFrom"), to: searchParams.get("reportTo"),
    fromTime: searchParams.get("reportFromTime"), toTime: searchParams.get("reportToTime"),
  });
  return { from: bounds.start, toEnd: bounds.end };
}

async function loadMovementTotals(branchCode: string, period: { from: Date | null; toEnd: Date | null } = { from: null, toEnd: null }) {
  const branchSql = branchCode === "ALL" ? Prisma.empty : Prisma.sql`AND t."branchCode" = ${branchCode}`;
  // Không chặn đầu nào thì kỳ = toàn bộ lịch sử: tồn đầu kỳ = tồn hiện tại trừ mọi phát sinh,
  // tồn cuối kỳ = tồn hiện tại — y như trước khi có ô ngày.
  const from = period.from || new Date("1900-01-01T00:00:00Z");
  const toEnd = period.toEnd || new Date("3000-01-01T00:00:00Z");
  const columns = Prisma.sql`
    COALESCE(SUM(l."quantity") FILTER (WHERE t."transactionDate" >= ${from} AND t."transactionDate" < ${toEnd}), 0)::float8 AS quantity,
    COALESCE(SUM(l."totalCost") FILTER (WHERE t."transactionDate" >= ${from} AND t."transactionDate" < ${toEnd}), 0)::float8 AS value,
    COALESCE(SUM(l."quantity") FILTER (WHERE t."transactionDate" >= ${from}), 0)::float8 AS "afterFromQuantity",
    COALESCE(SUM(l."totalCost") FILTER (WHERE t."transactionDate" >= ${from}), 0)::float8 AS "afterFromValue",
    COALESCE(SUM(l."quantity") FILTER (WHERE t."transactionDate" >= ${toEnd}), 0)::float8 AS "afterToQuantity",
    COALESCE(SUM(l."totalCost") FILTER (WHERE t."transactionDate" >= ${toEnd}), 0)::float8 AS "afterToValue",
    COALESCE(SUM(l."quantity"), 0)::float8 AS "totalQuantity",
    COALESCE(SUM(l."totalCost"), 0)::float8 AS "totalValue"`;
  // Vế NHẬN (TO) không lọc theo cửa hàng của phiếu: điều chuyển liên nhà hàng (ASA → Nam Mê) mang
  // branchCode bên chuyển, lọc thì kho nhận mất phần nhập và tồn lùi sai (khách 21/10/2026). Kho ngoài
  // phạm vi tự rơi vì bảng chỉ dựng theo số dư của các kho đang xem.
  return prisma.$queryRaw<MovementTotalRow[]>(Prisma.sql`
    SELECT l."itemId", t."warehouseCode", t."transactionType", 'FROM' AS side, ${columns}
    FROM "InventoryTransactionLine" l
    JOIN "InventoryTransaction" t ON t."id" = l."transactionId"
    WHERE t."deletedAt" IS NULL ${branchSql}
      AND (LEFT(t."transactionType", 5) IN ('NHAP_', 'XUAT_') OR t."transactionType" = 'DIEU_CHUYEN')
    GROUP BY 1, 2, 3
    UNION ALL
    SELECT l."itemId", t."toWarehouseCode", t."transactionType", 'TO' AS side, ${columns}
    FROM "InventoryTransactionLine" l
    JOIN "InventoryTransaction" t ON t."id" = l."transactionId"
    WHERE t."deletedAt" IS NULL
      AND t."transactionType" = 'DIEU_CHUYEN' AND t."toWarehouseCode" IS NOT NULL
    GROUP BY 1, 2, 3
  `);
}

/**
 * Số dư đầu kỳ tồn kho đã xác nhận (CONFIRMED/POSTED — cùng luật scripts/rebuild-inventory-balances)
 * theo mặt hàng × kho: gốc trị giá đi tới của bảng Nhập - Xuất - Tồn (lib/stock-summary.ts).
 */
async function loadOpeningInventoryTotals() {
  return prisma.$queryRaw<OpeningInventoryTotal[]>(Prisma.sql`
    SELECT i."id" AS "itemId", o."warehouseCode",
           SUM(COALESCE(o."quantity", 0))::float8 AS quantity,
           SUM(COALESCE(o."quantity", 0) * COALESCE(o."unitCost", 0))::float8 AS value
    FROM "OpeningBalance" o
    JOIN "InventoryItem" i ON UPPER(i."code") = UPPER(o."objectCode")
    WHERE o."balanceType" = 'INVENTORY' AND o."deletedAt" IS NULL AND o."status" IN ('CONFIRMED', 'POSTED') AND o."warehouseCode" IS NOT NULL
    GROUP BY 1, 2
  `);
}

/** Báo cáo hủy hàng cộng trong SQL: mỗi mặt hàng × loại hủy một dòng, đếm số dòng phiếu. */
async function loadWasteTotals(branchCode: string) {
  return prisma.$queryRaw<Array<{ itemId: string; itemCode: string; itemName: string; unit: string; itemType: string; subType: string; quantity: number; value: number; lineCount: number }>>(Prisma.sql`
    SELECT l."itemId", i."code" AS "itemCode", i."name" AS "itemName", i."unit", i."itemType",
           COALESCE(t."subType", 'KHONG_PHAN_LOAI') AS "subType",
           SUM(l."quantity")::float8 AS quantity, SUM(l."totalCost")::float8 AS value, COUNT(*)::int AS "lineCount"
    FROM "InventoryTransactionLine" l
    JOIN "InventoryTransaction" t ON t."id" = l."transactionId"
    JOIN "InventoryItem" i ON i."id" = l."itemId"
    WHERE t."deletedAt" IS NULL AND t."transactionType" = 'XUAT_HUY'
      ${branchCode === "ALL" ? Prisma.empty : Prisma.sql`AND t."branchCode" = ${branchCode}`}
    GROUP BY 1, 2, 3, 4, 5, 6
  `);
}

/**
 * Khoảng ngày của nhật ký nhập/xuất (tab Tồn kho). Màn hình lọc lại đúng theo ngày ISO, nên ở
 * đây nới mỗi đầu một ngày cho khỏi hụt vì lệch múi giờ. Bỏ trống đầu nào là không chặn đầu đó.
 */
function movementDateFilter(searchParams: URLSearchParams) {
  const parse = (value: string | null, shiftDays: number) => {
    if (!value) return undefined;
    const date = new Date(`${value}T00:00:00Z`);
    if (Number.isNaN(date.getTime())) return undefined;
    return new Date(date.getTime() + shiftDays * 86_400_000);
  };
  const gte = parse(searchParams.get("reportFrom"), -1);
  const lt = parse(searchParams.get("reportTo"), 2);
  return gte || lt ? { transactionDate: { ...(gte ? { gte } : {}), ...(lt ? { lt } : {}) } } : {};
}

async function loadStockMovements(branchFilter: { branchCode?: string }, searchParams: URLSearchParams) {
  const transactions = await prisma.inventoryTransaction.findMany({
    where: { ...branchFilter, ...movementDateFilter(searchParams) },
    select: {
      id: true, code: true, transactionType: true, subType: true, transactionDate: true, branchCode: true, warehouseCode: true, toWarehouseCode: true,
      referenceCode: true, partnerCode: true, note: true,
      lines: { select: {
        quantity: true, unitCost: true, totalCost: true,
        inputQuantity: true, inputUnitCode: true, inputUnitCost: true, vatRate: true, vatAmount: true, purchaseCostShare: true, discountAmount: true,
        item: { select: { code: true, name: true, unit: true, itemType: true, goodsGroup: true } },
      } },
    },
    orderBy: { transactionDate: "asc" },
  });
  const partnerCodes = [...new Set(transactions.map((row) => row.partnerCode).filter((code): code is string => !!code))];
  const partners = partnerCodes.length
    ? await prisma.masterDataItem.findMany({ where: { type: "PARTNER", code: { in: partnerCodes, mode: "insensitive" } }, select: { code: true, name: true } })
    : [];
  // Tên ĐVT quy đổi ("Thùng 24 lon") cho cột ĐVT mua — dòng phiếu chỉ lưu mã (THUNG24LON).
  const conversions = await prisma.itemUnitConversion.findMany({
    where: { unitName: { not: null } },
    select: { unitCode: true, unitName: true, item: { select: { code: true } } },
  });
  const unitNames = new Map(conversions.map((row) => [`${row.item.code.toUpperCase()}|${row.unitCode.toUpperCase()}`, row.unitName || row.unitCode]));
  return buildStockMovements(transactions, new Map(partners.map((partner) => [partner.code.toUpperCase(), partner.name])), unitNames);
}

/**
 * Lõi của nút "Rã nguyên liệu từ doanh thu" — tách riêng để RÃ LẠI được sau khi sửa định lượng
 * (UPDATE_RECIPE / CREATE_RECIPE lùi ngày áp dụng) bằng đúng một đường code với lần rã gốc.
 * Chạy trong transaction của người gọi; không kiểm tra quyền, cửa hàng, kho, khoá sổ — người
 * gọi làm việc đó.
 */
/** Một lần rã (RA-...) đã dùng định lượng của món vừa sửa. */

/**
 * Sửa định lượng mà lần rã cũ đã dùng thì phải hỏi lại người dùng trước khi rã lại —
 * ném lỗi này ra khỏi transaction để huỷ mọi thay đổi, route bắt lại trả danh sách lần rã.
 */
class RecipeRerunConfirmation extends Error {
  constructor(public runs: AffectedExplosionRun[]) {
    super("RECIPE_RERUN_CONFIRMATION");
  }
}

async function loadRecipeVersions(tx: TxClient, productCode: string) {
  const recipes = await tx.recipe.findMany({
    where: { productCode: { equals: productCode, mode: "insensitive" }, deletedAt: null },
    include: { lines: { include: { item: true } } },
  });
  return recipes as unknown as ExplosionRecipe[];
}

/**
 * Các lần rã (còn sống) có món này mà định lượng áp cho ĐÚNG ngày + cửa hàng của lần rã đó
 * đã khác đi sau thay đổi: sửa dòng nguyên liệu, đổi ngày áp dụng, hay thêm phiên bản lùi
 * ngày. Chỉ so NỘI DUNG định lượng (recipeContentSignature) — sửa tên hay giá bán không cần
 * rã lại. Lần rã dùng bản riêng của cửa hàng khác thì không bị kéo theo.
 *
 * Lần rã chọn phiên bản theo ngày cuối khoảng rã (dateTo = ngày chứng từ), nên ở đây cũng so
 * theo ngày chứng từ.
 */
async function findRunsAffectedByRecipes(
  tx: TxClient,
  productCodes: string[],
  before: ExplosionRecipe[],
  after: ExplosionRecipe[],
): Promise<AffectedExplosionRun[]> {
  const codes = [...new Set(productCodes.map((code) => code.toUpperCase()))];
  const items = await tx.inventoryItem.findMany({ where: { code: { in: codes } }, select: { id: true, code: true } });
  if (items.length === 0) return [];
  const codeById = new Map(items.map((item) => [item.id, item.code.toUpperCase()]));
  const documents = await tx.inventoryTransaction.findMany({
    where: {
      referenceType: "PRODUCTION",
      referenceCode: { startsWith: "RA-" },
      deletedAt: null,
      lines: { some: { itemId: { in: items.map((item) => item.id) } } },
    },
    select: { referenceCode: true, branchCode: true, transactionDate: true, lines: { select: { itemId: true } } },
  });
  const runs = new Map<string, AffectedExplosionRun>();
  for (const doc of documents) {
    const runCode = doc.referenceCode || "";
    if (!runCode) continue;
    const run = runs.get(runCode) || { runCode, branchCode: doc.branchCode, date: doc.transactionDate, productCodes: [] };
    // Ngày của lần rã = ngày muộn nhất trên phiếu (phiếu cho điều chuyển / kiểm kê mang ngày riêng).
    if (doc.transactionDate > run.date) run.date = doc.transactionDate;
    for (const line of doc.lines) {
      const code = codeById.get(line.itemId);
      if (code && !run.productCodes.includes(code)) run.productCodes.push(code);
    }
    runs.set(runCode, run);
  }
  const versionsOf = (list: ExplosionRecipe[], code: string) => list.filter((recipe) => recipe.productCode.toUpperCase() === code);
  return [...runs.values()]
    .filter((run) => run.productCodes.some((code) =>
      recipeContentSignature(pickRecipeForDate(versionsOf(before, code), run.date, run.branchCode))
        !== recipeContentSignature(pickRecipeForDate(versionsOf(after, code), run.date, run.branchCode))))
    .sort((a, b) => a.date.getTime() - b.date.getTime() || a.runCode.localeCompare(b.runCode));
}

/** Sau khi commit: ghi nhật ký cho từng lần rã mới để lần sửa định lượng sau còn rã lại được nó. */
async function logRecipeReruns(
  session: Parameters<typeof writeAuditLog>[0]["session"],
  reruns: Awaited<ReturnType<typeof rerunExplosions>>,
  recipeCode: string,
) {
  for (const rerun of reruns) {
    if (!rerun.newRunCode) continue;
    await writeAuditLog({
      session, module: menuHref, action: "EXPLODE_PRODUCTION",
      entityType: "InventoryTransaction", entityCode: rerun.newRunCode, branchCode: rerun.branchCode,
      metadata: {
        ...rerun.settings,
        dateTo: rerun.date,
        rerunOf: rerun.oldRunCode,
        reason: `Sửa định lượng ${recipeCode}`,
        documents: rerun.documents,
      },
    });
  }
}

/**
 * Sau khi rã / rã lại commit: tự ghi sổ lại giá vốn theo kho của đúng các kỳ x cửa hàng có phiếu
 * đổi (khách chốt 28/09/2026), để P&L không phải chờ bấm Ghi sổ kỳ. Phiếu cũ của lần rã lại có
 * cùng ngày với phiếu mới (cùng nguồn, cùng ngày chốt) nên chỉ cần ngày của phiếu mới + ngày lần rã.
 */
async function repostCogsForReruns(
  reruns: Awaited<ReturnType<typeof rerunExplosions>>,
  extra: Array<{ date: Date | string; branchCode: string | null | undefined }>,
  actor: string,
) {
  const codes = reruns.flatMap((rerun) => rerun.documents);
  const documents = codes.length > 0
    ? await prisma.inventoryTransaction.findMany({ where: { code: { in: codes } }, select: { transactionDate: true, branchCode: true } })
    : [];
  return repostInventoryCogs([
    ...reruns.map((rerun) => ({ date: rerun.date, branchCode: rerun.branchCode })),
    ...documents.map((doc) => ({ date: doc.transactionDate, branchCode: doc.branchCode })),
    ...extra,
  ], actor);
}

/** Câu trả lời 409 "cần xác nhận rã lại" dùng chung cho tạo và sửa định lượng. */
function rerunConfirmationResponse(error: RecipeRerunConfirmation) {
  return NextResponse.json({
    needsRerunConfirm: true,
    affectedRuns: error.runs.map((run) => ({
      runCode: run.runCode,
      branchCode: run.branchCode,
      date: run.date,
      productCodes: run.productCodes,
    })),
    error: `Định lượng này đã được dùng ở ${error.runs.length} lần rã nguyên liệu. Xác nhận để gỡ và rã lại theo định lượng mới.`,
  }, { status: 409 });
}

/** Nhật ký nhập/xuất: `pack=1` gửi dạng gọn (lib/stock-movement-pack), không thì từng dòng như cũ. */
function movementPayload(rows: ReturnType<typeof buildStockMovements>, searchParams: URLSearchParams) {
  return searchParams.get("pack") === "1" ? { stockMovementsPacked: packStockMovements(rows) } : { stockMovements: rows };
}

/** Khoá phản hồi của từng phần tải riêng (`sections`) — phần dùng chung không nằm ở đây. */
const INVENTORY_SECTION_KEYS: Record<string, string[]> = {
  stock: ["stockSummary", "stockMovements", "stockMovementsPacked"],
  flow: ["flowTransactions", "flowTruncated"],
  transfer: ["transferTransactions"],
  waste: ["wasteTransactions", "wasteReport"],
  recipes: ["recipes", "costSummary", "productKitchenKinds"],
  recipeUsage: ["recipeUsage"],
  stocktake: ["stocktakes"],
};

/** Phiếu Nhập / Xuất / Chế biến theo khoảng ngày chứng từ (rút gọn dòng ở compactFlowDocument). */
function loadFlowDocuments(where: Prisma.InventoryTransactionWhereInput) {
  return prisma.inventoryTransaction.findMany({
    where,
    include: { lines: { include: { item: { select: lineItemSelect } } } },
    orderBy: { transactionDate: "desc" },
    take: FLOW_DOCUMENT_LIMIT,
  });
}

/** Phiếu một loại (điều chuyển / hủy) theo khoảng ngày chứng từ. */
function loadTypedDocuments(where: Prisma.InventoryTransactionWhereInput) {
  return prisma.inventoryTransaction.findMany({
    where,
    include: { lines: { include: { item: { select: lineItemSelect } } } },
    orderBy: [{ transactionDate: "desc" }, { code: "desc" }],
    take: 2000,
  });
}

function loadRecipes() {
  return prisma.recipe.findMany({ include: { lines: { include: { item: { select: lineItemSelect } } } }, orderBy: { updatedAt: "desc" } });
}

async function loadStocktakes(where: Prisma.StocktakeSessionWhereInput) {
  const rows = await prisma.stocktakeSession.findMany({
    where,
    include: { lines: { include: { item: true } } },
    orderBy: { updatedAt: "desc" },
    // Một đợt kiểm kê mấy chục phiếu (khách 20/10/2026, duyệt hàng loạt) — 50 phiếu gần nhất không đủ một đợt.
    take: 120,
  });
  // Phiếu đã từng mở lại (khách 16/10/2026): duyệt lại mặc định tính lại sổ sách theo dữ liệu hiện tại.
  const reopened = rows.length === 0 ? [] : await prisma.auditLog.findMany({
    where: { action: "REOPEN_STOCKTAKE", entityId: { in: rows.map((row) => row.id) } },
    select: { entityId: true },
    distinct: ["entityId"],
  });
  const reopenedIds = new Set(reopened.map((row) => row.entityId));
  return rows.map((row) => ({ ...row, reopened: reopenedIds.has(row.id) }));
}

/**
 * Quyền ghi trên một định lượng: bản riêng cần quyền cửa hàng đó; bản DÙNG CHUNG áp cho mọi cửa hàng
 * nên cần quyền Tất cả cửa hàng (cùng luật với bảng giá chung và mẫu mua hàng chung ở Mua hàng).
 */
function assertRecipeBranch(session: DemoSession, branchCode: string | null) {
  if (branchCode) return assertBranchAccess(session, branchCode);
  if (!hasAllBranches(session)) businessError("Định lượng dùng chung áp cho mọi cửa hàng — cần quyền Tất cả cửa hàng. Hãy khai bản riêng cho cửa hàng của bạn.");
}

/** Kho nhận phải cùng loại với kho xuất hoặc cùng nhà hàng (lib/warehouse-scope.ts isTransferDestination). */
async function assertTransferDestination(fromWarehouseCode: string, toWarehouseCode: string) {
  const warehouses = await prisma.masterDataItem.findMany({
    where: { type: "WAREHOUSE", code: { in: [fromWarehouseCode, toWarehouseCode] } },
    select: { code: true, branch: true, group: true },
  });
  const find = (code: string) => warehouses.find((warehouse) => warehouse.code.toUpperCase() === code.toUpperCase());
  const source = find(fromWarehouseCode);
  const destination = find(toWarehouseCode);
  if (source && destination && !isTransferDestination(source, destination)) {
    businessError(`Kho nhận ${toWarehouseCode} không cùng loại với kho xuất ${fromWarehouseCode} và không cùng nhà hàng — chỉ điều chuyển sang kho cùng loại (vd Bếp → Bếp) hoặc kho trong nội bộ nhà hàng.`);
  }
}

export async function GET(request: Request) {
  try {
    const auth = requireMenuAccess(request, menuHref);
    if (!auth.ok) return auth.response;

    const { searchParams } = new URL(request.url);
    const branchCode = requestedBranch(auth.session, searchParams.get("branchCode") || "ALL");
    const branchFilter = branchCode === "ALL" ? {} : { branchCode };
    // Phạm vi kho của người dùng (xếp chồng lên phạm vi cửa hàng): null = mọi kho của cửa hàng.
    const scopedWarehouseCodes = allowedWarehousesOf(auth.session);
    const inScopedWarehouses = scopedWarehouseCodes ? { in: scopedWarehouseCodes, mode: "insensitive" as const } : undefined;
    const warehouseFilter = inScopedWarehouses
      ? { OR: [{ warehouseCode: inScopedWarehouses }, { toWarehouseCode: inScopedWarehouses }] }
      : {};
    const inScope = (warehouseCode: string | null | undefined) =>
      !scopedWarehouseCodes || scopedWarehouseCodes.includes((warehouseCode || "").toUpperCase());

    // Đổi khoảng ngày của nhật ký nhập/xuất ở tab Tồn kho chỉ cần tải lại đúng phần đó.
    if (searchParams.get("view") === "movements") {
      // Cùng khoảng ngày với bảng Nhập - Xuất - Tồn nên trả luôn bảng đó theo kỳ mới.
      const periodWarehouses = await prisma.masterDataItem.findMany({
        where: { type: "WAREHOUSE", ...(branchCode === "ALL" ? {} : { branch: branchCode }) },
        select: { code: true },
      });
      const [stockMovements, periodBalances, periodTotals, periodOpenings] = await Promise.all([
        loadStockMovements(branchFilter, searchParams).then((rows) => rows.filter((row) => inScope(row.warehouseCode))),
        prisma.inventoryBalance.findMany({
          where: { warehouseCode: { in: scopeWarehouses(auth.session, periodWarehouses).map((row) => row.code) } },
          include: { item: { select: balanceItemSelect } },
          orderBy: [{ warehouseCode: "asc" }, { item: { name: "asc" } }],
        }),
        loadMovementTotals(branchCode, stockPeriod(searchParams)),
        loadOpeningInventoryTotals(),
      ]);
      const stockSummary = buildStockSummary(periodBalances, periodTotals, periodOpenings);
      return NextResponse.json(scopePayloadByTab(auth.session, menuHref, { ...movementPayload(stockMovements, searchParams), stockSummary }));
    }

    // Giá bảng giá NCC đang hiệu lực — form Nhập mua hiện giá tham chiếu + cảnh báo lệch giá
    // (khách yêu cầu 03/10/2026). Ở API Kho để người chỉ có quyền Kho cũng tra được.
    /**
     * Phiếu nhập mua của một NCC để lập phiếu xuất trả hàng (khách 24/10/2026: trả đúng phiếu đã
     * nhập). Mỗi dòng kèm đơn giá phải trả / ĐVT tồn (gồm thuế) và số lượng đã trả ở các phiếu trả trước.
     */
    if (searchParams.get("view") === "return-sources") {
      const partnerCode = cleanText(searchParams.get("partnerCode"));
      if (!partnerCode) return NextResponse.json({ receipts: [] });
      const since = new Date(Date.now() - 365 * 86_400_000);
      const receipts = await prisma.inventoryTransaction.findMany({
        where: { transactionType: "NHAP_MUA", partnerCode, transactionDate: { gte: since }, ...branchFilter, ...(inScopedWarehouses ? { warehouseCode: inScopedWarehouses } : {}) },
        include: { lines: { include: { item: { select: { id: true, code: true, name: true, unit: true } } } } },
        orderBy: { transactionDate: "desc" },
        take: 200,
      });
      const returns = receipts.length === 0 ? [] : await prisma.inventoryTransaction.findMany({
        where: { transactionType: "XUAT_TRA_NCC", referenceCode: { in: receipts.map((row) => row.code) } },
        include: { lines: { select: { itemId: true, quantity: true } } },
      });
      const returnedBy = new Map<string, number>();
      for (const doc of returns) for (const line of doc.lines) returnedBy.set(`${doc.referenceCode}|${line.itemId}`, (returnedBy.get(`${doc.referenceCode}|${line.itemId}`) || 0) + line.quantity);
      return NextResponse.json({
        receipts: receipts.map((receipt) => {
          const unitOf = payableUnitByItem(receipt.lines);
          return {
            id: receipt.id, code: receipt.code, transactionDate: receipt.transactionDate, branchCode: receipt.branchCode, warehouseCode: receipt.warehouseCode, referenceCode: receipt.referenceCode,
            lines: [...new Map(receipt.lines.map((line) => [line.itemId, line])).values()].map((line) => {
              const quantity = receipt.lines.filter((row) => row.itemId === line.itemId).reduce((sum, row) => sum + row.quantity, 0);
              return { itemId: line.itemId, itemCode: line.item.code, itemName: line.item.name, unit: line.item.unit, quantity, returned: returnedBy.get(`${receipt.code}|${line.itemId}`) || 0, refundUnit: unitOf.get(line.itemId) || 0 };
            }),
          };
        }),
      });
    }

    if (searchParams.get("view") === "supplier-prices") {
      const supplierCode = cleanText(searchParams.get("supplierCode"));
      if (!supplierCode) return NextResponse.json({ prices: [] });
      const day = cleanText(searchParams.get("day")) || new Date().toISOString().slice(0, 10);
      const prices = await loadActivePrices({ day, branchCode, supplierCode });
      return NextResponse.json({ prices: [...prices.values()] });
    }

    // Bảng "Mã thiếu định lượng" ở tab Định lượng: tải riêng theo tháng + cửa hàng.
    if (searchParams.get("view") === "missing-recipes") {
      const month = cleanText(searchParams.get("month"));
      if (!/^\d{4}-\d{2}$/.test(month)) businessError("Tháng phải có dạng YYYY-MM");
      return NextResponse.json(await loadMissingRecipeReport(prisma as unknown as TxClient, { month, branchCode }));
    }

    /**
     * "Mã hàng hủy nhiều nhất" theo khoảng thời gian (khách yêu cầu 03/10/2026): gom theo mặt hàng ×
     * loại hủy × nhà hàng; màn hình lọc tiếp loại hủy / nhà hàng / loại hàng / nhóm hàng hóa.
     * Ngày theo giờ Việt Nam (from/to là YYYY-MM-DD, bỏ trống = không chặn đầu đó).
     */
    if (searchParams.get("view") === "waste-report") {
      const vnStart = (day: string | null, shiftDays = 0) => {
        if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
        return new Date(Date.parse(`${day}T00:00:00Z`) + shiftDays * 86_400_000 - 7 * 3_600_000);
      };
      const from = vnStart(searchParams.get("from"));
      const toExclusive = vnStart(searchParams.get("to"), 1);
      const rows = await prisma.$queryRaw<Array<{ itemCode: string; itemName: string; unit: string; itemType: string; goodsGroup: string | null; subType: string; branchCode: string; quantity: number; value: number; documentCount: number }>>(Prisma.sql`
        SELECT i."code" AS "itemCode", i."name" AS "itemName", i."unit", i."itemType", i."goodsGroup",
               COALESCE(t."subType", 'KHONG_PHAN_LOAI') AS "subType", UPPER(t."branchCode") AS "branchCode",
               SUM(l."quantity")::float8 AS quantity, SUM(l."totalCost")::float8 AS value, COUNT(DISTINCT t."id")::int AS "documentCount"
        FROM "InventoryTransactionLine" l
        JOIN "InventoryTransaction" t ON t."id" = l."transactionId"
        JOIN "InventoryItem" i ON i."id" = l."itemId"
        WHERE t."deletedAt" IS NULL AND t."transactionType" = 'XUAT_HUY'
          ${branchCode === "ALL" ? Prisma.empty : Prisma.sql`AND t."branchCode" = ${branchCode}`}
          ${scopedWarehouseCodes ? Prisma.sql`AND UPPER(t."warehouseCode") IN (${Prisma.join(scopedWarehouseCodes)})` : Prisma.empty}
          ${from ? Prisma.sql`AND t."transactionDate" >= ${from}` : Prisma.empty}
          ${toExclusive ? Prisma.sql`AND t."transactionDate" < ${toExclusive}` : Prisma.empty}
        GROUP BY 1, 2, 3, 4, 5, 6, 7
      `);
      return NextResponse.json({ rows });
    }

    // Sheet giá vốn & giá thành THEO THÁNG (03/10/2026): mỗi phiên bản áp dụng trong tháng một dòng.
    if (searchParams.get("view") === "cost-summary") {
      const month = cleanText(searchParams.get("month"));
      if (!/^\d{4}-\d{2}$/.test(month)) businessError("Tháng phải có dạng YYYY-MM");
      const [recipeRows, itemRows, balanceRows] = await Promise.all([
        prisma.recipe.findMany({ include: { lines: { include: { item: { select: lineItemSelect } } } } }),
        prisma.inventoryItem.findMany({ select: { code: true, name: true, unit: true, itemType: true } }),
        prisma.inventoryBalance.findMany({ select: { itemId: true, quantity: true, averageCost: true } }),
      ]);
      return NextResponse.json({
        month,
        rows: buildMonthlyCostSummary({
          recipes: recipeRows as unknown as ExplosionRecipe[],
          items: itemRows,
          averageCostByItemId: averageCostByItem(balanceRows),
          month,
        }).filter((row) => branchInScopeOrShared(auth.session, row.branchCode)),
      });
    }

    /**
     * Kiểm kê — 3 màn hình (khách yêu cầu 03/10/2026): danh sách phiếu, Giải trình kiểm kê, Kết quả
     * kiểm kê. Phạm vi theo cửa hàng + kho của người xem (không theo ô chọn cửa hàng chung).
     */
    const sessionBranches = (auth.session.allowedBranches || []).map((code) => code.toUpperCase());
    const stocktakeBranchScope = sessionBranches.includes("ALL") ? null : sessionBranches;
    const monthRange = (month: string | null) => {
      if (!month || !/^\d{4}-\d{2}$/.test(month)) return { from: null, to: null };
      const [year, monthNo] = month.split("-").map(Number);
      return {
        from: new Date(Date.UTC(year, monthNo - 1, 1) - 7 * 3_600_000),
        to: new Date(Date.UTC(year, monthNo, 1) - 7 * 3_600_000),
      };
    };
    /** Từ ngày / Đến ngày (khách yêu cầu 03/10/2026) thay cho ô Tháng khi có. */
    const stocktakeRange = () => {
      const range = prismaDateRange({ from: searchParams.get("from"), to: searchParams.get("to") });
      return range ? { from: range.gte || null, to: range.lt || null } : monthRange(searchParams.get("month"));
    };
    const pickBranches = (requested: string) => {
      const wanted = cleanText(requested).toUpperCase();
      if (!wanted || wanted === "ALL") return stocktakeBranchScope;
      if (stocktakeBranchScope && !stocktakeBranchScope.includes(wanted)) businessError(`Bạn không có quyền cửa hàng ${wanted}`);
      return [wanted];
    };

    // Danh sách đợt kiểm kê đã duyệt (cả hai kiểu) kèm tình trạng giải trình — màn Giải trình & Kết quả.
    if (searchParams.get("view") === "stocktake-sources") {
      const { from, to } = stocktakeRange();
      const sources = await listStocktakeSources(prisma as unknown as TxClient, {
        branchCodes: pickBranches(searchParams.get("branchCode") || "ALL"),
        warehouseCodes: scopedWarehouseCodes,
        warehouseCode: cleanText(searchParams.get("warehouseCode")) || undefined,
        from,
        to,
      });
      const explanations = await prisma.stocktakeExplanation.findMany({
        where: { OR: [{ sourceId: { in: sources.map((source) => source.sourceId) } }, { warehouseCode: { in: [...new Set(sources.map((source) => source.warehouseCode))] } }] },
        select: { id: true, sourceType: true, sourceId: true, sourceCode: true, warehouseCode: true, status: true, sourceApprovedAt: true, periodFrom: true, periodTo: true, createdAt: true, updatedAt: true },
      });
      const bySource = new Map(explanations.map((row) => [`${row.sourceType}|${row.sourceId}`, row]));
      const sourceKeys = new Set(sources.map((source) => `${source.sourceType}|${source.sourceId}`));
      return NextResponse.json({
        sources: sources.map((source) => {
          const explanation = bySource.get(`${source.sourceType}|${source.sourceId}`);
          return {
            ...source,
            explanation: explanation ? {
              id: explanation.id,
              status: explanation.status,
              needsRefresh: (explanation.sourceApprovedAt?.getTime() || 0) !== (source.approvedAt?.getTime() || 0),
            } : null,
          };
        }),
        // Giải trình của đợt đã mở lại (nguồn không còn duyệt): chờ gắn sang đợt duyệt lại, hoặc đã có
        // đợt duyệt lại thay thế (replacedBy) thì xoá được. Đợt còn duyệt mà nằm ngoài khoảng lọc
        // không phải mồ côi (KK-2026-0004 tháng 9 từng hiện ở bộ lọc tháng 10).
        orphans: (await orphanExplanations(prisma as unknown as TxClient, explanations))
          .filter((row) => !sourceKeys.has(`${row.sourceType}|${row.sourceId}`))
          .filter((row) => (!from || row.periodTo >= from) && (!to || row.periodTo < to)),
      });
    }

    // Một bản giải trình + tình trạng đợt nguồn (đã duyệt lại? đã mở lại?) + đợt có thể gắn sang.
    if (searchParams.get("view") === "stocktake-explanation") {
      const explanation = await prisma.stocktakeExplanation.findFirst({ where: { id: cleanText(searchParams.get("id")) } });
      if (!explanation) businessError("Không tìm thấy bản giải trình kiểm kê");
      const record = explanation!;
      if (stocktakeBranchScope && !stocktakeBranchScope.includes(record.branchCode.toUpperCase())) businessError("Bạn không có quyền xem giải trình của cửa hàng này");
      if (!inScope(record.warehouseCode)) businessError("Bạn không có quyền xem giải trình của kho này");
      const source = await loadStocktakeSource(prisma as unknown as TxClient, record.sourceType as StocktakeSourceType, record.sourceId);
      const sourceApproved = source?.status === STOCKTAKE_APPROVED;
      const relinkCandidates = sourceApproved ? [] : (await listStocktakeSources(prisma as unknown as TxClient, {
        branchCodes: null, warehouseCodes: null, warehouseCode: record.warehouseCode,
      })).filter((candidate) => !(candidate.sourceType === record.sourceType && candidate.sourceId === record.sourceId));
      const taken = new Set((await prisma.stocktakeExplanation.findMany({
        where: { sourceId: { in: relinkCandidates.map((candidate) => candidate.sourceId) } },
        select: { sourceType: true, sourceId: true },
      })).map((row) => `${row.sourceType}|${row.sourceId}`));
      /**
       * Đơn giá TẠM TÍNH cho cột trị giá chênh lệch (khách 20/10/2026): giá đã chụp trên dòng (đợt
       * duyệt gộp, giá khai lúc đếm) -> giá bình quân hiện tại của kho -> giá mua gần nhất / kho khác.
       */
      const explanationLines = (Array.isArray(record.lines) ? record.lines : []) as unknown as ExplanationLine[];
      const unitCosts = Object.fromEntries(await stocktakeUnitCosts(prisma as unknown as TxClient, {
        sourceId: record.sourceId,
        warehouseCode: record.warehouseCode,
        lines: explanationLines.filter((line) => Math.abs(line.variance) > 1e-6),
      }));
      // Đầu kỳ phải bằng số kiểm của đợt trước (khách 19/11/2026) — lệch thì báo để chốt lại theo thứ tự.
      const previous = (await liveSiblingExplanations(prisma as unknown as TxClient, record))
        .filter((row) => row.periodTo.getTime() < record.periodTo.getTime())
        .sort((a, b) => b.periodTo.getTime() - a.periodTo.getTime())[0];
      const mismatches = previous
        ? openingMismatches((Array.isArray(previous.lines) ? previous.lines : []) as unknown as ExplanationLine[], explanationLines)
        : [];
      return NextResponse.json({
        explanation: record,
        // Số kiểm đã sửa từ màn giải trình (khách 01/12/2026) — nhãn "đã sửa" + biên bản in.
        countEdits: await countEditsOf(prisma as unknown as TxClient, record.sourceType as CountSourceType, record.sourceId),
        openingCheck: previous ? { previousCode: previous.sourceCode, previousLocked: previous.status === EXPLANATION_LOCKED, count: mismatches.length, rows: mismatches.slice(0, 10) } : null,
        unitCosts,
        source: source ? { status: source.status, code: source.code, cutoffAt: source.cutoffAt, approvedAt: source.approvedAt } : null,
        needsRefresh: sourceApproved && (record.sourceApprovedAt?.getTime() || 0) !== (source?.approvedAt?.getTime() || 0),
        relinkCandidates: relinkCandidates.filter((candidate) => !taken.has(`${candidate.sourceType}|${candidate.sourceId}`)),
      });
    }

    // Kết quả kiểm kê của một đợt: sổ sách tại giờ chốt, số kiểm, chênh lệch từng mặt hàng.
    /**
     * Số đếm của một mã theo từng phiếu đếm của đợt (khách 01/12/2026: bấm ô SL kiểm kê trên giải
     * trình để biết phiếu nào sai, sửa ngay dòng đó) — lib/stocktake-count-edit.ts.
     */
    if (searchParams.get("view") === "stocktake-count-detail" || searchParams.get("view") === "stocktake-sheet-lines") {
      const isSheet = searchParams.get("view") === "stocktake-sheet-lines";
      const db = prisma as unknown as TxClient;
      const payload = isSheet
        ? await loadSheetLines(db, cleanText(searchParams.get("id")))
        : null;
      const sourceType = cleanText(searchParams.get("sourceType")).toUpperCase() as CountSourceType;
      if (!isSheet && !["BATCH", "SESSION"].includes(sourceType)) businessError("Thiếu đợt kiểm kê");
      const scope = isSheet
        ? { branchCode: payload!.branchCode, warehouseCode: payload!.warehouseCode }
        : sourceType === "BATCH"
          ? await prisma.stocktakeBatch.findUnique({ where: { id: cleanText(searchParams.get("sourceId")) }, select: { branchCode: true, warehouseCode: true } })
          : await prisma.stocktakeSession.findUnique({ where: { id: cleanText(searchParams.get("sourceId")) }, select: { branchCode: true, warehouseCode: true } });
      if (!scope) businessError("Không tìm thấy đợt kiểm kê");
      if (stocktakeBranchScope && !stocktakeBranchScope.includes(scope!.branchCode.toUpperCase())) businessError("Bạn không có quyền xem kiểm kê của cửa hàng này");
      if (!inScope(scope!.warehouseCode)) businessError("Bạn không có quyền xem kiểm kê của kho này");
      if (isSheet) return NextResponse.json(payload);
      return NextResponse.json(await loadCountDetail(db, { sourceType, sourceId: cleanText(searchParams.get("sourceId")), itemId: cleanText(searchParams.get("itemId")) }));
    }

    if (searchParams.get("view") === "stocktake-source-lines") {
      const sourceType = cleanText(searchParams.get("sourceType")).toUpperCase() as StocktakeSourceType;
      const source = await loadStocktakeSource(prisma as unknown as TxClient, sourceType, cleanText(searchParams.get("sourceId")));
      if (!source) businessError("Không tìm thấy đợt kiểm kê");
      if (stocktakeBranchScope && !stocktakeBranchScope.includes(source!.branchCode.toUpperCase())) businessError("Bạn không có quyền xem đợt kiểm kê của cửa hàng này");
      if (!inScope(source!.warehouseCode)) businessError("Bạn không có quyền xem đợt kiểm kê của kho này");
      const unitCosts = await stocktakeUnitCosts(prisma as unknown as TxClient, { sourceId: cleanText(searchParams.get("sourceId")), warehouseCode: source!.warehouseCode, lines: source!.countLines });
      return NextResponse.json({
        code: source!.code,
        lines: source!.countLines.map((line) => {
          const unitCost = unitCosts.get(line.itemId) ?? line.unitCost;
          return {
            ...line,
            unitCost,
            variance: line.counted - line.closing,
            varianceValue: Math.round((line.counted - line.closing) * unitCost),
            countedValue: Math.round(line.counted * unitCost),
          };
        }),
      });
    }

    // Danh sách MỌI phiếu kiểm kê (theo vị trí + cả kho) lọc nhà hàng / kho / trạng thái / tháng.
    if (searchParams.get("view") === "stocktake-documents") {
      const { from, to } = stocktakeRange();
      const branches = pickBranches(searchParams.get("branchCode") || "ALL");
      const status = cleanText(searchParams.get("status")).toUpperCase();
      const warehouseCode = cleanText(searchParams.get("warehouseCode"));
      const documents = await prisma.stocktakeSession.findMany({
        where: {
          deletedAt: null,
          ...(branches ? { branchCode: { in: branches, mode: "insensitive" as const } } : {}),
          ...(warehouseCode ? { warehouseCode } : scopedWarehouseCodes ? { warehouseCode: { in: scopedWarehouseCodes, mode: "insensitive" as const } } : {}),
          ...(status && status !== "ALL" ? { status } : {}),
          ...(from || to ? { stocktakeDate: { ...(from ? { gte: from } : {}), ...(to ? { lt: to } : {}) } } : {}),
        },
        include: {
          batch: { select: { code: true, cutoffAt: true } },
          lines: { select: { actualQuantity: true, systemQuantity: true } },
        },
        orderBy: [{ stocktakeDate: "desc" }, { code: "desc" }],
        take: 1000,
      });
      return NextResponse.json({
        documents: documents.map(({ lines, ...document }) => ({
          ...document,
          lineCount: lines.length,
          // Phiếu theo vị trí không tự so sổ — chênh lệch chỉ có ở đợt duyệt gộp.
          varianceRows: document.locationCode ? null : lines.filter((line) => Math.abs(line.actualQuantity - line.systemQuantity) > 1e-6).length,
        })),
      });
    }

    /**
     * In gộp nhiều phiếu NHẬP MUA của CÙNG một NCC trên một phiếu (khách 28/10/2026, như in gộp tài
     * sản / CCDC) — trang /inventory/print?ids=…
     */
    if (searchParams.get("view") === "documents") {
      const ids = [...new Set(cleanText(searchParams.get("ids")).split(",").map((id) => id.trim()).filter(Boolean))].slice(0, 100);
      if (ids.length === 0) businessError("Chưa chọn phiếu nào để in");
      const documents = await prisma.inventoryTransaction.findMany({
        where: { id: { in: ids }, deletedAt: null },
        include: { lines: { include: { item: { select: { code: true, name: true, unit: true } } } } },
        orderBy: [{ transactionDate: "asc" }, { code: "asc" }],
      });
      if (documents.length !== ids.length) businessError("Có phiếu đã bị xoá hoặc không còn — tải lại danh sách rồi chọn lại.");
      const allowedBranches = auth.session.allowedBranches || [];
      for (const document of documents) {
        if (document.transactionType !== "NHAP_MUA") businessError(`Phiếu ${document.code} không phải phiếu nhập mua — chỉ in gộp phiếu nhập mua.`);
        if (!(allowedBranches.includes("ALL") || allowedBranches.includes(document.branchCode.toUpperCase())) || !inScope(document.warehouseCode)) {
          return NextResponse.json({ error: `Không có quyền xem phiếu ${document.code}` }, { status: 403 });
        }
      }
      const partnerCodes = new Set(documents.map((document) => document.partnerCode || ""));
      if (partnerCodes.size > 1) businessError("Chỉ in gộp được các phiếu cùng một nhà cung cấp.");
      const partnerCode = documents[0].partnerCode;
      const warehouseCodes = [...new Set(documents.map((document) => document.warehouseCode))];
      const [warehouses, partner] = await Promise.all([
        prisma.masterDataItem.findMany({ where: { type: "WAREHOUSE", code: { in: warehouseCodes } }, select: { code: true, name: true } }),
        partnerCode ? prisma.masterDataItem.findFirst({ where: { type: "PARTNER", code: partnerCode }, select: { name: true } }) : null,
      ]);
      return NextResponse.json({
        documents,
        partnerName: partner?.name || partnerCode || null,
        warehouseNames: Object.fromEntries(warehouses.map((warehouse) => [warehouse.code, warehouse.name])),
      });
    }

    // Một phiếu kho đủ dòng hàng + tên NCC / tên kho — cho trang in Phiếu nhập kho (/inventory/[id]/print).
    if (searchParams.get("view") === "document") {
      const id = cleanText(searchParams.get("id"));
      const transaction = id
        ? await prisma.inventoryTransaction.findFirst({
          where: { id, deletedAt: null },
          include: { lines: { include: { item: { select: { code: true, name: true, unit: true } } } } },
        })
        : null;
      if (!transaction) businessError("Không tìm thấy phiếu kho");
      const document = transaction!;
      const branches = [document.branchCode, document.toBranchCode].filter(Boolean).map((code) => String(code).toUpperCase());
      const allowedBranches = auth.session.allowedBranches || [];
      const branchAllowed = allowedBranches.includes("ALL") || branches.some((code) => allowedBranches.includes(code));
      if (!branchAllowed || !(inScope(document.warehouseCode) || inScope(document.toWarehouseCode))) {
        return NextResponse.json({ error: "Không có quyền xem phiếu kho này" }, { status: 403 });
      }
      const warehouseCodes = [document.warehouseCode, document.toWarehouseCode].filter((code): code is string => Boolean(code));
      const [warehouses, partner] = await Promise.all([
        prisma.masterDataItem.findMany({ where: { type: "WAREHOUSE", code: { in: warehouseCodes } }, select: { code: true, name: true } }),
        document.partnerCode
          ? prisma.masterDataItem.findFirst({ where: { type: "PARTNER", code: document.partnerCode }, select: { code: true, name: true } })
          : null,
      ]);
      return NextResponse.json({
        transaction: document,
        partnerName: partner?.name || document.partnerCode || null,
        warehouseNames: Object.fromEntries(warehouses.map((warehouse) => [warehouse.code, warehouse.name])),
      });
    }

    /**
     * Khoảng ngày của danh sách phiếu trên hai màn Nhập kho / Xuất kho. Trước đây chỉ lấy 100
     * chứng từ mới nhất theo createdAt, nên rã nguyên liệu cả tháng xong là phiếu xuất bán của
     * những ngày đầu rơi mất và người dùng tưởng hệ thống không sinh phiếu (feedback khách
     * 05/09/2026). Mặc định 90 ngày gần nhất; người dùng chọn lại khoảng ngày thì lấy đúng khoảng đó.
     */
    // Ngày + giờ theo giờ VN (khách 30/10/2026 thêm Từ giờ / Đến giờ; giờ trống = cả ngày).
    const flowBounds = vnRangeBounds({
      from: searchParams.get("flowFrom"), to: searchParams.get("flowTo") || vnToday(),
      fromTime: searchParams.get("flowFromTime"), toTime: searchParams.get("flowToTime"),
    });
    const flowTo = new Date((flowBounds.end || vnRangeBounds({ to: vnToday() }).end!).getTime() - 1);
    const flowFrom = flowBounds.start || new Date(flowTo.getTime() + 1 - 90 * 24 * 60 * 60 * 1000);

    /**
     * Tải theo phần (khách báo màn Kho chậm 11/10/2026): một lượt tải mọi tab là ~6 giây và
     * 49 MB JSON (nhật ký nhập xuất 32k dòng, 7k phiếu 90 ngày, định lượng). Màn hình xin
     * `sections` của đúng tab đang mở; phần dùng chung (mặt hàng, kho, tồn, danh mục) luôn trả.
     * Không gửi `sections` thì trả đủ như cũ.
     *   stock     — Nhập Xuất Tồn + nhật ký nhập xuất
     *   flow      — phiếu Nhập / Xuất / Chế biến theo khoảng ngày chứng từ
     *   transfer  — phiếu điều chuyển
     *   waste     — phiếu hủy + báo cáo hủy
     *   recipes   — định lượng kèm cost + sheet giá thành
     *   stocktake — phiếu kiểm kê cả kho
     */
    const sectionParam = searchParams.get("sections");
    const sections = sectionParam === null ? null : new Set(sectionParam.split(",").map((part) => part.trim()).filter(Boolean));
    const want = (section: string) => !sections || sections.has(section);
    const none = <T,>(): Promise<T[]> => Promise.resolve([]);

    // Get warehouses belonging to this branch
    const allowedWarehouses = await prisma.masterDataItem.findMany({
      where: {
        type: "WAREHOUSE",
        ...(branchCode === "ALL" ? {} : { branch: branchCode }),
      },
      select: { code: true }
    });
    const warehouseCodes = scopeWarehouses(auth.session, allowedWarehouses).map((w) => w.code);

    const [items, balances, transactions, recentFlowTransactions, transferTransactions, wasteTransactions, movementTotals, wasteTotals, stockMovements, recipes, warehouses, stocktakes, itemGroups, receiptCategoryList, pendingRevenueRows, partners, allBalances, nonInventoryGroups] = await Promise.all([
      prisma.inventoryItem.findMany({ include: { unitConversions: { orderBy: [{ isDefaultPurchase: "desc" }, { unitCode: "asc" }] } }, orderBy: { name: "asc" } }),
      prisma.inventoryBalance.findMany({
        where: { warehouseCode: { in: warehouseCodes } },
        include: { item: { select: balanceItemSelect } },
        orderBy: [{ warehouseCode: "asc" }, { item: { name: "asc" } }]
      }),
      prisma.inventoryTransaction.findMany({
        where: { ...branchFilter, ...warehouseFilter },
        include: { lines: { include: { item: { select: lineItemSelect } } } },
        orderBy: { createdAt: "desc" },
        take: 100
      }),
      // Danh sách phiếu của hai màn Nhập kho / Xuất kho: lọc theo NGÀY CHỨNG TỪ chứ không cắt
      // 100 dòng mới nhất, để phiếu xuất bán của cả kỳ đã rã đều hiện đủ. Không còn giới hạn 2000
      // phiếu (03/10/2026): rã BOM sinh ~3000 phiếu chế biến / tháng nên giới hạn cũ cắt mất mọi
      // phiếu trước ~1 tháng, kể cả nhập mua. Phiếu chế biến được rút gọn dòng ở compactFlowDocument.
      !want("flow") ? none<Awaited<ReturnType<typeof loadFlowDocuments>>[number]>() : loadFlowDocuments({ ...branchFilter, ...warehouseFilter, transactionDate: { gte: flowFrom, lte: flowTo } }),
      // Tab Điều chuyển: truy vấn riêng theo khoảng ngày chứng từ, để phiếu xuất bán sinh từ rã
      // BOM (hàng nghìn dòng/tháng) không đẩy phiếu điều chuyển ra khỏi giới hạn của danh sách chung.
      !want("transfer") ? none<Awaited<ReturnType<typeof loadTypedDocuments>>[number]>() : loadTypedDocuments({ ...branchFilter, ...warehouseFilter, transactionType: "DIEU_CHUYEN", transactionDate: { gte: flowFrom, lte: flowTo } }),
      // Tab Hủy hàng: danh sách phiếu hủy theo cùng khoảng ngày chứng từ, cùng lý do như trên.
      !want("waste") ? none<Awaited<ReturnType<typeof loadTypedDocuments>>[number]>() : loadTypedDocuments({ ...branchFilter, ...warehouseFilter, transactionType: "XUAT_HUY", transactionDate: { gte: flowFrom, lte: flowTo } }),
      !want("stock") ? none<Awaited<ReturnType<typeof loadMovementTotals>>[number]>() : loadMovementTotals(branchCode, stockPeriod(searchParams)),
      !want("waste") ? none<Awaited<ReturnType<typeof loadWasteTotals>>[number]>() : loadWasteTotals(branchCode),
      !want("stock") ? none<Awaited<ReturnType<typeof loadStockMovements>>[number]>() : loadStockMovements(branchFilter, searchParams).then((rows) => rows.filter((row) => inScope(row.warehouseCode))),
      !want("recipes") ? none<Awaited<ReturnType<typeof loadRecipes>>[number]>() : loadRecipes(),
      prisma.masterDataItem.findMany({
        where: {
          type: "WAREHOUSE", status: "ACTIVE",
          ...(branchCode === "ALL" ? {} : { branch: branchCode }),
          ...(inScopedWarehouses ? { code: inScopedWarehouses } : {}),
        },
        orderBy: [{ branch: "asc" }, { code: "asc" }],
      }),
      // Phiếu còn chờ duyệt / bị trả lại luôn phải hiện (kế toán cần duyệt, nhà hàng cần sửa) dù đã
      // cũ; phiếu mới cập nhật lên đầu.
      !want("stocktake") ? none<Awaited<ReturnType<typeof loadStocktakes>>[number]>() : loadStocktakes({
        ...(branchCode === "ALL" ? {} : { branchCode }),
        ...(inScopedWarehouses ? { warehouseCode: inScopedWarehouses } : {}),
        OR: [{ status: { not: "APPROVED" } }, { updatedAt: { gte: new Date(Date.now() - 120 * 24 * 60 * 60 * 1000) } }],
      }),
      prisma.masterDataItem.findMany({
        where: { type: "INVENTORY_ITEM_GROUP", status: "ACTIVE" },
        orderBy: { name: "asc" },
      }),
      // Danh mục Thu để phục vụ cột "Nhóm doanh thu" của mặt hàng: lấy cả nhóm doanh thu (ô chọn)
      // lẫn loại thu quỹ (chỉ để gọi tên mã đang bị gán sai), bỏ hẳn nhóm Chi. Việc tách hai
      // danh sách làm ở dưới cho khỏi phải hai lần truy vấn.
      prisma.masterDataItem.findMany({
        where: { type: "REVENUE_EXPENSE_CATEGORY", status: "ACTIVE", NOT: { group: "PAYMENT" } },
        select: { id: true, code: true, name: true, group: true },
        orderBy: { name: "asc" },
      }),
      // Dòng doanh thu có mã hàng nhưng CHƯA rã nguyên liệu — nguồn của nút "Rã nguyên liệu".
      prisma.revenueImportRow.findMany({
        where: { inventoryStatus: "PENDING", productCode: { not: null }, deletedAt: null, ...branchFilter },
        orderBy: [{ saleDate: "asc" }, { branchCode: "asc" }],
        select: { id: true, saleDate: true, branchCode: true, productCode: true, productQuantity: true, revenueSource: true },
        take: 2000,
      }),
      // Danh mục đối tác để gọi TÊN nhà cung cấp trên phiếu nhập/xuất (phiếu chỉ lưu mã).
      // Lấy cả đối tác đã Ngưng: phiếu cũ vẫn phải hiện đúng tên NCC lúc mua.
      prisma.masterDataItem.findMany({
        where: { type: "PARTNER" },
        select: { code: true, name: true, group: true, status: true },
        orderBy: { name: "asc" },
      }),
      // Giá vốn bình quân toàn hệ thống của từng mặt hàng (tổng giá trị / tổng tồn mọi kho)
      // — dùng cho cost định lượng, không phụ thuộc bộ lọc cửa hàng của màn hình.
      !want("recipes") ? none<{ itemId: string; quantity: number; averageCost: number }>() : prisma.inventoryBalance.findMany({ select: { itemId: true, quantity: true, averageCost: true } }),
      loadNonInventoryRevenueGroups(prisma as unknown as CategoryLookupClient),
    ]);
    // Số tháng phân bổ của phiếu Xuất khác — hộp Sửa phiếu hiện lại để đổi / bỏ (khách 18/11/2026).
    const issueIds = recentFlowTransactions.filter((doc) => doc.transactionType === "XUAT_KHAC").map((doc) => doc.id);
    const issueAllocations = new Map((issueIds.length === 0 ? [] : await prisma.accrual.findMany({
      where: { sourceType: ISSUE_ALLOCATION_SOURCE, sourceId: { in: issueIds } },
      select: { sourceId: true, numberOfPeriods: true, schedules: { where: { status: "POSTED" }, select: { id: true } } },
    })).map((row) => [row.sourceId, { months: row.numberOfPeriods, postedPeriods: row.schedules.length }]));
    const flowTransactions = recentFlowTransactions.map((doc) => {
      const allocation = issueAllocations.get(doc.id);
      return allocation ? { ...compactFlowDocument(doc), allocation } : compactFlowDocument(doc);
    });
    const flowTruncated = recentFlowTransactions.length >= FLOW_DOCUMENT_LIMIT;

    /**
     * Phiếu điều chuyển chờ duyệt / bị trả lại (mọi ngày — còn treo thì phải hiện) mà người xem là
     * bên chuyển HOẶC bên nhận, kèm cờ được làm gì. Danh sách kho nhận cho form lấy MỌI kho đang
     * hoạt động: `warehouses` chỉ có kho của người xem nên nhà hàng không chọn được kho nhà hàng khác.
     */
    const allowedBranchList = (auth.session.allowedBranches || []).map((code) => code.toUpperCase());
    const branchScope = allowedBranchList.includes("ALL")
      ? {}
      : { OR: [{ branchCode: { in: allowedBranchList } }, { toBranchCode: { in: allowedBranchList } }] };
    const [openTransferRequests, transferDestinations] = await Promise.all([
      prisma.inventoryTransferRequest.findMany({
        where: { status: { in: [TRANSFER_PENDING, TRANSFER_RETURNED] }, ...branchScope },
        orderBy: [{ requestDate: "desc" }, { code: "desc" }],
      }),
      prisma.masterDataItem.findMany({
        where: { type: "WAREHOUSE", status: "ACTIVE" },
        select: { code: true, name: true, branch: true, group: true },
        orderBy: [{ branch: "asc" }, { code: "asc" }],
      }),
    ]);
    /**
     * Xuất chi tiết điều chuyển theo tuyến nhà hàng (khách 23/12/2026): phiếu nhận đi qua kho đi
     * đường (DD-…) không mang kho xuất gốc → gắn kho xuất của phiếu chờ duyệt; phiếu chuyển đi
     * "-DI" gắn trạng thái phiếu chờ duyệt để bản xuất chỉ tính mỗi lần điều chuyển một dòng.
     */
    const transferRequestCodes = [...new Set(transferTransactions.map((row) => row.code.replace(/-DI\d*$/, "")))];
    const transferRequestByCode = new Map(
      (transferRequestCodes.length
        ? await prisma.inventoryTransferRequest.findMany({ where: { code: { in: transferRequestCodes } }, select: { code: true, warehouseCode: true, status: true } })
        : []
      ).map((request) => [request.code, request]),
    );
    const transferTransactionsWithRoute = transferTransactions.map((row) => {
      const request = transferRequestByCode.get(row.code.replace(/-DI\d*$/, ""));
      return request ? { ...row, transferSourceWarehouseCode: request.warehouseCode, transferRequestStatus: request.status } : row;
    });

    const transferRequests = openTransferRequests
      .map((request) => ({ ...request, canApprove: canReceiveTransfer(auth.session, request), canEdit: canSendTransfer(auth.session, request) }))
      .filter((request) => request.canApprove || request.canEdit);

    // Bảng tra kho -> cửa hàng cho bộ lọc Cửa hàng ở tab Tồn kho. Lấy cả kho đã ngưng: kho ngưng
    // vẫn còn tồn / phát sinh cũ, danh sách `warehouses` (chỉ kho đang dùng) không gọi được cửa hàng.
    const warehouseBranches = await prisma.masterDataItem.findMany({
      where: { type: "WAREHOUSE" },
      select: { code: true, branch: true },
    });

    // Cùng một luật với nút "Tính giá vốn & giá thành" — xem lib/inventory-average-cost.ts
    // (trước đây chỗ này cộng cả kho tồn âm, giá bình quân vọt gấp chục lần).
    const averageCostByItemId = averageCostByItem(allBalances);

    // Cost đa cấp theo định lượng: BTP trong định lượng món lấy cost từ định lượng của
    // chính BTP đó (không cần BTP có tồn kho), NVL lấy giá vốn bình quân.
    const explosionRecipes = recipes as unknown as ExplosionRecipe[];
    // Định lượng khai theo cửa hàng: cùng một món mỗi nơi pha một kiểu nên cost phải tính
    // RIÊNG từng phạm vi — bản dùng chung, rồi từng cửa hàng có công thức riêng. Tính một
    // lần cho tất cả rồi tra ra là bản riêng của cửa hàng không bị gán cost của bản chung.
    const recipeScopes = [...new Set(["", ...explosionRecipes.map((recipe) => (recipe.branchCode || "").toUpperCase())])];
    const unitCostsByScope = new Map(recipeScopes.map((scope) => [
      scope,
      computeRecipeUnitCosts(explosionRecipes, averageCostByItemId, new Date(), scope || undefined),
    ]));
    const unitCostOfRecipe = (productCode: string, branchCode?: string | null) => {
      const scope = (branchCode || "").toUpperCase();
      const costs = unitCostsByScope.get(scope) || unitCostsByScope.get("");
      return costs?.get(productCode.toUpperCase());
    };
    /**
     * Cost tính theo CHÍNH các dòng của từng phiên bản (bảng chi tiết tách mỗi nguyên liệu một
     * dòng như file import, nên phải có cost từng dòng). Trước đây mọi phiên bản của một món đều
     * hiện cost của bản đang áp dụng hôm nay — V1 cũ nhìn như trùng V2.
     * Thành phần là BTP có định lượng thì lấy cost theo định lượng của BTP đó, NVL lấy bình quân.
     */
    // Tính cost trên TOÀN BỘ định lượng rồi mới lọc: định lượng của cửa hàng khác không được trả về
    // (khách 30/12/2026: Head Chef thấy định lượng nhà hàng khác). Bản dùng chung vẫn hiện.
    const recipesWithCost = recipes.filter((recipe) => branchInScopeOrShared(auth.session, recipe.branchCode)).map((recipe) => {
      const outputRate = recipe.outputConversionRate > 0 ? recipe.outputConversionRate : 1;
      const lines = recipe.lines.map((line) => {
        const componentRecipeCost = unitCostOfRecipe(line.item.code, recipe.branchCode);
        const componentUnitCost = Number.isFinite(componentRecipeCost)
          ? (componentRecipeCost as number)
          : averageCostByItemId.get(line.itemId) || 0;
        const quantityBase = line.quantity * lineConversionRate(line as unknown as ExplosionRecipe["lines"][number]) * (1 + line.wasteRate / 100);
        return { ...line, quantityBase, componentUnitCost, lineCost: quantityBase * componentUnitCost };
      });
      const batchCost = lines.reduce((sum, line) => sum + line.lineCost, 0);
      return { ...recipe, lines, estimatedCost: batchCost, estimatedUnitCost: batchCost / outputRate };
    });

    // "Sheet tổng hợp" giá vốn & giá thành: mỗi mã sản phẩm một dòng, theo phiên bản
    // định lượng đang áp dụng hôm nay. FINISHED tính %cost = giá cost / giá bán.
    // Mỗi MÓN + PHẠM VI một dòng: món khai công thức riêng ở 2 cửa hàng thì có 2 dòng giá
    // thành khác nhau, gộp một dòng như trước là che mất chênh lệch giữa hai nơi.
    const summaryScopes = new Map<string, { productCode: string; branchCode: string }>();
    for (const recipe of explosionRecipes) {
      const productCode = recipe.productCode.toUpperCase();
      const branchCode = (recipe.branchCode || "").toUpperCase();
      summaryScopes.set(`${productCode}|${branchCode}`, { productCode, branchCode });
    }
    const itemByCode = new Map(items.map((item) => [item.code.toUpperCase(), item]));
    const costSummary = [...summaryScopes.values()].filter((scope) => branchInScopeOrShared(auth.session, scope.branchCode)).map(({ productCode, branchCode }) => {
      const versions = explosionRecipes.filter((recipe) =>
        recipe.productCode.toUpperCase() === productCode && (recipe.branchCode || "").toUpperCase() === branchCode);
      const current = pickRecipeForDate(versions, new Date(), branchCode || undefined);
      const productItem = itemByCode.get(productCode);
      const unitCost = unitCostOfRecipe(productCode, branchCode) ?? 0;
      const sellingPrice = current?.sellingPrice || 0;
      return {
        productCode,
        branchCode,
        productName: current?.productName || productItem?.name || productCode,
        group: productItem?.itemType || "FINISHED",
        stockUnit: productItem?.unit || "",
        batchUnit: current?.unit || productItem?.unit || "",
        outputConversionRate: current?.outputConversionRate || 1,
        sellingPrice,
        unitCost: Number.isFinite(unitCost) ? unitCost : 0,
        costRatio: sellingPrice > 0 && Number.isFinite(unitCost) ? (unitCost as number) / sellingPrice : null,
        version: current && "version" in current ? (current as { version?: number }).version || 0 : 0,
      };
    }).sort((a, b) => a.productCode.localeCompare(b.productCode) || a.branchCode.localeCompare(b.branchCode));
    const stockSummary = want("stock") ? buildStockSummary(balances, movementTotals, await loadOpeningInventoryTotals()) : [];
    // Báo cáo hủy hàng: mã nào hủy nhiều nhất, tách theo loại hủy (hết hạn / chất lượng).
    const wasteBuckets = new Map<string, {
      itemCode: string; itemName: string; unit: string; itemType: string;
      totalQuantity: number; totalValue: number; documentCount: number;
      bySubType: Record<string, { quantity: number; value: number }>;
    }>();
    for (const row of wasteTotals) {
      const bucket = wasteBuckets.get(row.itemId) || {
        itemCode: row.itemCode, itemName: row.itemName, unit: row.unit, itemType: row.itemType,
        totalQuantity: 0, totalValue: 0, documentCount: 0, bySubType: {},
      };
      bucket.totalQuantity += row.quantity;
      bucket.totalValue += row.value;
      bucket.documentCount += row.lineCount;
      bucket.bySubType[row.subType] ||= { quantity: 0, value: 0 };
      bucket.bySubType[row.subType].quantity += row.quantity;
      bucket.bySubType[row.subType].value += row.value;
      wasteBuckets.set(row.itemId, bucket);
    }
    const wasteReport = [...wasteBuckets.values()].sort((a, b) => b.totalValue - a.totalValue);

    // Doanh thu chờ rã nguyên liệu, gom theo ngày + cửa hàng cho tab Chế biến. Dòng thuộc nhóm
    // doanh thu khai "không theo dõi tồn kho" (phụ thu, dịch vụ) bị loại ngay ở đây: dữ liệu
    // import trước khi khai cờ vẫn đang mang trạng thái PENDING, đếm vào là báo sai việc phải làm.
    const inventoryPendingRows = pendingRevenueRows.filter((row) => tracksInventory(row.revenueSource, nonInventoryGroups));
    const pendingByDay = new Map<string, { saleDate: Date; branchCode: string; rowCount: number; totalQuantity: number }>();
    for (const row of inventoryPendingRows) {
      const key = `${row.saleDate.toISOString().slice(0, 10)}|${row.branchCode}`;
      const bucket = pendingByDay.get(key) || { saleDate: row.saleDate, branchCode: row.branchCode, rowCount: 0, totalQuantity: 0 };
      bucket.rowCount += 1;
      bucket.totalQuantity += row.productQuantity || 0;
      pendingByDay.set(key, bucket);
    }
    // Danh sách xuất bán chờ rã, gom theo mã hàng: đây là số lượng sẽ chạy định lượng (chỉ nhóm
    // Đồ ăn / Đồ uống — dịch vụ đã bị loại ở trên). Tên và nhóm doanh thu lấy từ danh mục mặt hàng.
    const pendingByItem = new Map<string, { productCode: string; productName: string; revenueSource: string; rowCount: number; totalQuantity: number }>();
    for (const row of inventoryPendingRows) {
      const code = (row.productCode || "").toUpperCase();
      const bucket = pendingByItem.get(code) || {
        productCode: code,
        productName: itemByCode.get(code)?.name || code,
        revenueSource: row.revenueSource || itemByCode.get(code)?.revenueGroup || "",
        rowCount: 0,
        totalQuantity: 0,
      };
      bucket.rowCount += 1;
      bucket.totalQuantity += row.productQuantity || 0;
      pendingByItem.set(code, bucket);
    }
    // Điều chuyển bán thành phẩm + kiểm dư bán thành phẩm đang chờ rã (khách chốt 28/09/2026):
    // cùng nguồn với nút Rã (loadPendingExplosionSources) nên số hiện ra đúng bằng số sẽ rã.
    const [pendingTransferDocs, pendingSessionDocs, pendingBatchDocs] = await Promise.all([
      prisma.inventoryTransaction.findMany({ where: { ...branchFilter, transactionType: { in: EXPLOSION_ISSUE_TYPES }, explosionStatus: EXPLOSION_PENDING, deletedAt: null }, select: { id: true, branchCode: true } }),
      prisma.stocktakeSession.findMany({ where: { ...branchFilter, status: "APPROVED", explosionStatus: EXPLOSION_PENDING, deletedAt: null }, select: { id: true, branchCode: true } }),
      // Đợt duyệt gộp theo vị trí có kiểm dư bán thành phẩm (khách 26/10/2026).
      prisma.stocktakeBatch.findMany({ where: { ...branchFilter, status: "APPROVED", explosionStatus: EXPLOSION_PENDING }, select: { id: true, branchCode: true } }),
    ]);
    const pendingStocktakeDocs = [...pendingSessionDocs, ...pendingBatchDocs];
    const pendingSourceBranches = [...new Set([...pendingTransferDocs, ...pendingStocktakeDocs].map((doc) => doc.branchCode))];
    const pendingSources = [];
    for (const sourceBranch of pendingSourceBranches) {
      const sources = await loadPendingExplosionSources(prisma as unknown as TxClient, {
        branchCode: sourceBranch,
        dateFrom: new Date(0),
        rangeEnd: new Date(),
        ids: {
          transferIds: pendingTransferDocs.filter((doc) => doc.branchCode === sourceBranch).map((doc) => doc.id),
          stocktakeIds: pendingStocktakeDocs.filter((doc) => doc.branchCode === sourceBranch).map((doc) => doc.id),
        },
      });
      for (const source of sources) {
        pendingSources.push({
          kind: source.kind,
          code: source.code,
          date: source.date,
          branchCode: sourceBranch,
          warehouseCode: source.warehouseCode,
          items: source.demands.map((demand) => ({
            itemCode: demand.productCode,
            itemName: itemByCode.get(demand.productCode.toUpperCase())?.name || demand.productCode,
            unit: itemByCode.get(demand.productCode.toUpperCase())?.unit || "",
            quantity: demand.quantity,
          })),
        });
      }
    }
    pendingSources.sort((a, b) => a.date.getTime() - b.date.getTime() || a.code.localeCompare(b.code));
    const pendingSales = {
      total: inventoryPendingRows.length,
      byDay: [...pendingByDay.values()],
      byItem: [...pendingByItem.values()].sort((a, b) => b.totalQuantity - a.totalQuantity),
      sources: pendingSources,
    };
    // Ô chọn của mặt hàng chỉ nhận nhóm doanh thu; loại thu quỹ trả riêng để màn hình gọi đúng
    // tên mã đang bị gán sai thay vì hiện trơ mã "(ngoài danh mục)".
    const revenueGroups = receiptCategoryList.filter((category) => isRevenueGroupCategory(category.group));
    /** Nhóm doanh thu chọn được cho mặt hàng — chỉ nhóm món Bếp / Bar / Phụ thu (loadItemRevenueOptions). */
    const itemRevenueGroups = (await loadItemRevenueOptions(prisma as unknown as CategoryLookupClient))
      .map((option) => ({ id: option.code, code: option.code, name: option.name, group: "REVENUE_SOURCE", kind: option.kind }));
    const receiptCategories = receiptCategoryList.filter((category) => !isRevenueGroupCategory(category.group));
    // Bếp / Bar của từng món trên sheet giá thành (khách 16/10/2026): theo nhóm doanh thu gán ở mặt
    // hàng; món chưa gán thì theo cột nguồn doanh thu (Đồ ăn / Đồ uống) hay gặp nhất trong file POS.
    let productKitchenKinds: Record<string, string> | undefined;
    if (!sections || sections.has("recipes")) {
      productKitchenKinds = {};
      const kindByGroup = new Map(itemRevenueGroups.map((group) => [group.code, group.kind]));
      const sourceRows = await prisma.revenueImportRow.groupBy({
        by: ["productCode", "revenueSource"],
        where: { productCode: { not: null }, deletedAt: null },
        _count: { _all: true },
      });
      const votes = new Map<string, { FOOD: number; DRINK: number }>();
      for (const row of sourceRows) {
        const kind = revenueKindFromText(row.revenueSource);
        if (kind !== "FOOD" && kind !== "DRINK") continue;
        const code = String(row.productCode).toUpperCase();
        const vote = votes.get(code) || { FOOD: 0, DRINK: 0 };
        vote[kind] += row._count._all;
        votes.set(code, vote);
      }
      for (const [code, vote] of votes) productKitchenKinds[code] = vote.FOOD >= vote.DRINK ? "FOOD" : "DRINK";
      for (const item of items) {
        const kind = item.revenueGroup ? kindByGroup.get(item.revenueGroup) : undefined;
        if (kind === "FOOD" || kind === "DRINK") productKitchenKinds[item.code.toUpperCase()] = kind;
      }
    }

    // Tab Mặt hàng chỉ cần biết mã nằm trong bao nhiêu định lượng (khoá nút xoá) — đếm ở máy chủ
    // thay vì tải cả ~1.700 định lượng kèm nguyên liệu về máy (khách 29/10/2026: màn kho chậm).
    const recipeUsage = sections?.has("recipeUsage")
      ? Object.fromEntries((await prisma.$queryRaw<Array<{ itemId: string; count: number }>>(Prisma.sql`
          SELECT l."itemId", COUNT(DISTINCT l."recipeId")::int AS count
          FROM "RecipeLine" l JOIN "Recipe" r ON r."id" = l."recipeId"
          WHERE r."deletedAt" IS NULL
          GROUP BY 1
        `)).map((row) => [row.itemId, row.count]))
      : undefined;

    // Hạng mục P&L cho phiếu Xuất khác (khách 20/10/2026) — danh sách nhẹ, dùng chung các tab.
    // Chỉ hạng mục chi phí, xếp theo nhóm (khách 18/11/2026 "thanh lọc") — lib/inventory-cogs.
    const [pnlItemRows, pnlGroupRows] = await Promise.all([
      prisma.masterDataItem.findMany({ where: { type: "PNL_ITEM", status: "ACTIVE" }, select: { code: true, name: true, subGroup: true, group: true } }),
      prisma.masterDataItem.findMany({ where: { type: "PNL_GROUP" }, select: { code: true, name: true, group: true } }),
    ]);
    const issuePnlItems = issuePnlCandidates(pnlItemRows, pnlGroupRows);

    const payload: Record<string, unknown> = { issuePnlItems, items, balances, transactions, flowTransactions, flowTruncated, transferTransactions: transferTransactionsWithRoute, transferRequests, transferDestinations, wasteTransactions, partners, flowRange: { from: isoDay(flowFrom), to: isoDay(flowTo) }, recipes: recipesWithCost, warehouses, warehouseBranches, stocktakes, stockSummary, ...movementPayload(stockMovements, searchParams), itemGroups, revenueGroups, itemRevenueGroups, receiptCategories, costSummary, productKitchenKinds, recipeUsage, wasteReport, pendingSales };
    // Phần không xin thì bỏ hẳn khỏi phản hồi (không trả mảng rỗng) để màn hình giữ số đã tải trước đó.
    if (sections) {
      for (const [section, keys] of Object.entries(INVENTORY_SECTION_KEYS)) {
        if (!sections.has(section)) for (const key of keys) delete payload[key];
      }
      // core=0: chuyển tab chỉ cần phần của tab đó — bỏ phần dùng chung đã có trên màn hình.
      if (searchParams.get("core") === "0") {
        const sectionKeys = new Set(Object.values(INVENTORY_SECTION_KEYS).flat());
        for (const key of Object.keys(payload)) if (!sectionKeys.has(key)) delete payload[key];
      }
    }
    return NextResponse.json(scopePayloadByTab(auth.session, menuHref, payload));
  } catch (error) {
    const result = apiError(error);
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}

/**
 * Chênh lệch kiểm kê chưa chốt đi theo sổ mới nhất (khách 21/10/2026, lib/stocktake-resync.ts): sau mỗi
 * thao tác đổi phiếu kho trước giờ chốt thì ghi lại phiếu -N/-X của các phiếu kiểm kê đã duyệt, chưa
 * chốt, rồi ghi lại giá vốn kỳ đó. Lỗi đồng bộ không làm hỏng thao tác chính.
 */
async function resyncStocktakesAfterChange(input: { branchCode?: string | null; from?: Date | null }, actor: string) {
  try {
    const results = await resyncOpenStocktakes(input, actor);
    const changed = results.filter((row) => row.changed);
    if (changed.length > 0) await repostInventoryCogs(changed.map((row) => ({ date: row.date, branchCode: row.branchCode })), actor);
    return changed.map((row) => row.code);
  } catch (error) {
    console.error("Đồng bộ chênh lệch kiểm kê lỗi:", error);
    return [];
  }
}

/**
 * Hoàn tác MỘT lần rã (RA-) / lệnh chế biến (CB-): hoàn kho đúng từng dòng, xoá mềm phiếu, trả doanh thu /
 * điều chuyển / kiểm kê bán thành phẩm về chờ rã. Chặn khi đã có phiếu khác phát sinh sau trên cùng mặt
 * hàng/kho hoặc kỳ đã khoá. Dùng chung cho nút hoàn tác từng lần và hoàn tác theo khoảng ngày.
 */
async function revertExplosionRun(session: DemoSession, runCode: string, action: "REVERT_EXPLOSION" | "REVERT_PRODUCTION") {
  const runLabel = action === "REVERT_PRODUCTION" ? "lệnh chế biến" : "lần rã";
  const auth = { session };
  const documents = await prisma.inventoryTransaction.findMany({
    where: { referenceType: "PRODUCTION", referenceCode: runCode, deletedAt: null },
    include: { lines: true },
    orderBy: { createdAt: "desc" },
  });
  if (documents.length === 0) businessError(`Không tìm thấy phiếu nào của ${runLabel} ${runCode}`);
  const branchCode = documents[0]?.branchCode || "";
  assertBranchAccess(auth.session, branchCode);
  await assertPeriodOpen(documents.map((doc) => ({ date: doc.transactionDate, branchCode: doc.branchCode })), `hoàn tác ${runLabel}`);

  /**
   * Không còn chặn "đã có phiếu phát sinh sau" (khách 20/10/2026: XTM-2026-0001 ngày 25/08 import sau
   * khi rã tháng 9 làm nút Hoàn tác bị chặn): reverseStockEffect trả đúng số lượng + trị giá từng
   * phiếu nên hoàn tác ở giữa kỳ vẫn khớp — cùng cách rã lại đang làm. Chỉ kỳ khoá mới chặn.
   */
  const documentIds = documents.map((doc) => doc.id);
  await prisma.$transaction(async (tx) => {
    /**
     * Giành phiếu TRƯỚC khi hoàn kho: bấm Hoàn tác nhiều lần liền (19/10/2026 RA-2026-0040 bấm 3
     * lần trong 40 giây, cả 3 đều chạy) thì mỗi yêu cầu đều đọc phiếu còn sống rồi đều cộng/trừ
     * kho -> tồn Nam Mê lệch sổ ~600 mã, báo cáo NXT ra đầu kỳ âm. updateMany có điều kiện
     * deletedAt null: yêu cầu sau chờ khoá dòng, thấy phiếu đã xoá thì count thiếu -> dừng.
     */
    const deletedAt = new Date();
    const claimed = await tx.inventoryTransaction.updateMany({
      where: { id: { in: documentIds }, deletedAt: null },
      data: { deletedAt, deletedBy: auth.session.name },
    });
    if (claimed.count !== documentIds.length) {
      businessError(`${runLabel[0].toUpperCase()}${runLabel.slice(1)} ${runCode} vừa được hoàn tác ở một thao tác khác — tải lại trang để xem kết quả.`);
    }
    for (const doc of documents) await reverseStockEffect(tx, doc);
    await tx.revenueImportRow.updateMany({
      where: { inventoryStatus: `POSTED:${runCode}` },
      data: { inventoryStatus: "PENDING" },
    });
    // Điều chuyển / kiểm dư bán thành phẩm của lần rã về lại hàng chờ.
    await releaseExplosionSources(tx, runCode);
  }, { timeout: 10 * 60 * 1000, maxWait: 30000 });

  await writeAuditLog({
    session, module: menuHref, action,
    entityType: "InventoryTransaction", entityCode: runCode, branchCode,
    metadata: { documents: documents.map((doc) => doc.code) },
  });
  return { documents, branchCode };
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const action = cleanText(body.action);
    // Mở lại phiếu đã duyệt là sửa lại số đã chốt, không phải lập chứng từ mới -> quyền "edit".
    // Duyệt / trả lại / mở lại phiếu kiểm kê là việc của kế toán -> quyền "approve" (khách yêu
    // cầu 28/09/2026); nhà hàng chỉ có "create" để Gửi duyệt và sửa phiếu chưa duyệt.
    const auth = requireMenuAction(
      request,
      menuHref,
      ["APPROVE_STOCKTAKE", "RETURN_STOCKTAKE", "REOPEN_STOCKTAKE", "LOCK_STOCKTAKE_EXPLANATION", "UNLOCK_STOCKTAKE_EXPLANATION", "REFRESH_STOCKTAKE_EXPLANATION", "DELETE_STOCKTAKE_EXPLANATION", "EDIT_STOCKTAKE_COUNT"].includes(action) ? "approve" : ["REVERT_PRODUCTION", "BULK_SET_WASTE_SUBTYPE"].includes(action) ? "edit" : "create",
    );
    if (!auth.ok) return auth.response;

    if (action === "CREATE_ITEM") {
      const itemCode = cleanText(body.code);
      const name = cleanText(body.name);
      const unit = cleanText(body.unit);
      const itemType = normalizeItemType(body.itemType);
      const purchaseUnit = cleanText(body.purchaseUnit);
      const conversionRate = toNumber(body.conversionRate);

      if (!itemCode || !name || !unit) businessError("Mã, tên và đơn vị tính là bắt buộc");

      if (!validItemTypes.includes(itemType)) businessError("Loại mặt hàng không hợp lệ");
      const uppercaseCode = itemCode.toUpperCase();
      if (await findDeletedByUnique("InventoryItem", { code: uppercaseCode })) {
        businessError(duplicatedInTrashMessage(uppercaseCode, "Hàng hoá / Nguyên vật liệu"));
      }

      const item = await prisma.inventoryItem.create({
        data: {
          code: uppercaseCode,
          name,
          unit,
          itemType,
          category: await resolveItemCategory(itemType, body.category),
          revenueGroup: await resolveItemRevenueGroup(body.revenueGroup),
          goodsGroup: normalizeGoodsGroup(body.goodsGroup),
          // Mã hàng thuế: ghi tự do, cho phép trùng (khách 26/10/2026).
          taxItemCode: cleanText(body.taxItemCode) || null,
          minStock: toNumber(body.minStock),
          requiresImage: !!body.requiresImage,
          note: cleanText(body.note) || null,
        },
      });
      await createOrUpdateConversion(item.id, unit, 1, "ĐVT cơ bản");
      if (purchaseUnit) await createOrUpdateConversion(item.id, purchaseUnit, conversionRate, cleanText(body.conversionNote), { normalizeCode: true });
      const result = await prisma.inventoryItem.findUnique({ where: { id: item.id }, include: { unitConversions: true } });
      return NextResponse.json(result, { status: 201 });
    }

    if (action === "UPSERT_UNIT_CONVERSION") {
      const itemId = cleanText(body.itemId);
      const purchaseUnit = cleanText(body.purchaseUnit || body.unitCode);
      const conversionRate = toNumber(body.conversionRate);
      if (!itemId) businessError("Mặt hàng là bắt buộc");
      const item = await prisma.inventoryItem.findUnique({ where: { id: itemId } });
      if (!item) businessError("Không tìm thấy mặt hàng");
      const conversion = await createOrUpdateConversion(itemId, purchaseUnit, conversionRate, cleanText(body.note), { normalizeCode: true });
      return NextResponse.json(conversion, { status: 201 });
    }

    if (action === "CREATE_RECIPE") {
      // POS luôn so mã món dạng UPPERCASE; giữ nguyên chữ thường ở đây là BOM không bao giờ khớp.
      const productCode = cleanText(body.productCode).toUpperCase();
      const productName = cleanText(body.productName);
      if (!productCode || !productName) businessError("Định lượng cần mã món, tên món và nguyên liệu");
      // Cửa hàng áp dụng: trống = công thức dùng chung cho mọi cửa hàng, khai mã = bản riêng
      // của cửa hàng đó (cùng món mỗi nơi pha một kiểu — khách chốt 20/09/2026).
      //
      // Khai được NHIỀU cửa hàng một lần, đúng kiểu một mặt hàng khai nhiều ĐVT mua: công thức
      // giống nhau thì chọn hết các cửa hàng dùng chung công thức đó, hệ thống lưu mỗi nơi một
      // bản và màn hình gom lại thành MỘT dòng. Cửa hàng nào sau này pha khác thì khai riêng
      // cho nơi đó, dòng tự tách ra.
      const requestedBranches = Array.isArray(body.branchCodes) ? body.branchCodes : [body.branchCode];
      const recipeBranchCodes = [...new Set(requestedBranches
        .map((value: unknown) => cleanText(value).toUpperCase())
        .filter((value: string) => value && value !== "ALL"))] as string[];
      for (const branch of recipeBranchCodes) {
        assertBranchAccess(auth.session, branch);
        const branchMaster = await prisma.masterDataItem.findFirst({ where: { type: "BRANCH", code: branch, status: "ACTIVE" } });
        if (!branchMaster) businessError(`Cửa hàng ${branch} không tồn tại hoặc ngưng hoạt động`);
      }
      // Không chọn cửa hàng nào = bản dùng chung (một "phạm vi" rỗng).
      if (recipeBranchCodes.length === 0) assertRecipeBranch(auth.session, null);
      const recipeScopes = recipeBranchCodes.length > 0 ? recipeBranchCodes : [""];
      // Dòng nguyên liệu lỗi phải báo rõ, không lặng lẽ loại bỏ — thiếu nguyên liệu là trừ kho thiếu vĩnh viễn.
      const inputLines = editableRecipeLines(body.lines);
      const productItem = await prisma.inventoryItem.findUnique({ where: { code: productCode } });
      if (!productItem) businessError(`Khong tim thay san pham ${productCode}`);
      if (!["FINISHED", "SEMI_FINISHED"].includes(productItem.itemType)) {
        businessError("Định lượng chỉ khai cho thành phẩm (SP_) hoặc bán thành phẩm (BTP_)");
      }
      if (inputLines.some((line) => line.itemId === productItem.id || line.itemCode.toUpperCase() === productItem.code)) {
        businessError("BOM khong duoc tham chieu chinh san pham do");
      }

      // Hệ số quy đổi mẻ chuẩn bị về ĐVT tồn kho (BTP nấu 1kg = 1000 gr...). Trống = 1.
      // Trống thì suy từ ĐVT mẻ dạng "650GR"; mẻ khác ĐVT tồn mà hệ số 1 thì chặn (lib/recipe-output-rate).
      const declaredOutputRate = body.outputConversionRate !== undefined && cleanText(body.outputConversionRate) !== ""
        ? toNumber(body.outputConversionRate)
        : null;
      if (declaredOutputRate !== null && !(declaredOutputRate > 0)) businessError("Hệ số quy đổi về ĐVT tồn kho phải lớn hơn 0");
      const batchUnit = cleanText(body.unit) || productItem.unit;
      const outputConversionRate = resolveOutputConversionRate(declaredOutputRate, batchUnit, productItem.unit);
      const outputRateProblem = outputConversionRateProblem(batchUnit, productItem.unit, outputConversionRate);
      if (outputRateProblem) businessError(outputRateProblem);
      const effectiveFrom = body.effectiveFrom ? toDate(body.effectiveFrom) : new Date();
      // BTP không có giá bán (spec kế toán: cột giá bán bỏ với bán thành phẩm).
      const sellingPrice = productItem.itemType === "SEMI_FINISHED" ? 0 : toNumber(body.sellingPrice);

      // Nguyên liệu có thể khai bằng ĐVT quy đổi (chai830gr) — tra hệ số từ danh mục quy
      // đổi của mặt hàng, hoặc nhận hệ số khai thẳng trên dòng (ưu tiên số khai thẳng).
      const resolvedLines: Array<{ itemId: string; quantity: number; unitCode: string | null; conversionRate: number; wasteRate: number }> = [];
      for (const line of inputLines) {
        const item = line.itemId
          ? await prisma.inventoryItem.findUnique({ where: { id: line.itemId }, include: { unitConversions: true } })
          : await prisma.inventoryItem.findUnique({ where: { code: line.itemCode.toUpperCase() }, include: { unitConversions: true } });
        if (!item) businessError(`Không tìm thấy nguyên liệu ${line.itemCode || line.itemId}`);
        const unitCode = cleanText(line.unitCode);
        let conversionRate = line.conversionRate > 0 ? line.conversionRate : 0;
        if (!conversionRate) {
          if (!unitCode || unitCode.toUpperCase() === item.unit.toUpperCase()) {
            conversionRate = 1;
          } else {
            const conversion = item.unitConversions.find((candidate) => candidate.unitCode.toUpperCase() === unitCode.toUpperCase());
            if (!conversion) {
              businessError(`ĐVT [${unitCode}] chưa có trong quy đổi của ${item.code}. Khai quy đổi ở tab Mặt hàng hoặc điền hệ số quy đổi trên dòng định lượng.`);
            }
            conversionRate = conversion?.conversionRate || 1;
          }
        }
        // Hệ số khai THẲNG trên dòng cũng phải qua luật bất biến của lib/unit-conversion:
        // "300 GR × 1000" cho nguyên liệu vốn tính bằng GR là quy đổi một đơn vị ra chính nó,
        // và định lượng sai kiểu đó làm rã BOM lẫn giá thành nhân sai 1000 lần mỗi cấp.
        conversionRate = safeConversionRate(item.unit, { unitCode: unitCode || item.unit, conversionRate });
        resolvedLines.push({ itemId: item.id, quantity: line.quantity, unitCode: unitCode || null, conversionRate, wasteRate: line.wasteRate });
      }

      // Phiên bản đếm riêng trong từng phạm vi: bản chung và bản của mỗi cửa hàng có chuỗi
      // version độc lập, và tạo bản này chỉ hạ bản ACTIVE cùng phạm vi.
      //
      // Bản mới có ngày áp dụng LÙI về trước (sao chép bản cũ rồi chọn ngày) thì những lần rã
      // từ ngày đó trở đi đã rã theo bản cũ — phải hỏi người dùng rồi rã lại, như khi sửa.
      for (const scopeBranch of recipeScopes) {
        const latest = await prisma.recipe.findFirst({ where: { productCode, branchCode: scopeBranch || null }, orderBy: { version: "desc" } });
        const recipeCode = `${productCode}${scopeBranch ? `-${scopeBranch}` : ""}-V${(latest?.version || 0) + 1}`;
        if (await findDeletedByUnique("Recipe", { code: recipeCode })) {
          businessError(duplicatedInTrashMessage(recipeCode, "Định mức (BOM)"));
        }
      }
      let created;
      try {
        created = await prisma.$transaction(async (tx) => {
          const before = await loadRecipeVersions(tx, productCode);
          const createdRecipes = [];
          for (const scopeBranch of recipeScopes) {
            const recipeScope = { productCode, branchCode: scopeBranch || null };
            const latest = await tx.recipe.findFirst({ where: recipeScope, orderBy: { version: "desc" } });
            const recipeCode = `${productCode}${scopeBranch ? `-${scopeBranch}` : ""}-V${(latest?.version || 0) + 1}`;
            if (latest) await tx.recipe.updateMany({ where: { ...recipeScope, status: "ACTIVE" }, data: { status: "INACTIVE" } });
            createdRecipes.push(await tx.recipe.create({
              data: {
                code: recipeCode,
                productCode,
                branchCode: scopeBranch || null,
                productName,
                // Cùng mặc định với import (ĐVT tồn kho của sản phẩm) — hai luồng ra dữ liệu giống nhau.
                unit: cleanText(body.unit) || productItem.unit,
                outputConversionRate,
                sellingPrice,
                effectiveFrom,
                version: (latest?.version || 0) + 1,
                note: cleanText(body.note) || null,
                lines: { create: resolvedLines },
              },
              include: { lines: { include: { item: true } } },
            }));
          }
          const after = await loadRecipeVersions(tx, productCode);
          const affected = await findRunsAffectedByRecipes(tx, [productCode], before, after);
          if (affected.length > 0) {
            await assertPeriodOpen(affected.map((run) => ({ date: run.date, branchCode: run.branchCode })), "rã lại theo định lượng mới", tx);
            if (!body.confirmRerun) throw new RecipeRerunConfirmation(affected);
          }
          const reruns = affected.length > 0 ? await rerunExplosions(tx, affected, auth.session.name) : [];
          return { createdRecipes, reruns };
        }, { timeout: 300000, maxWait: 20000 });
      } catch (error) {
        if (error instanceof RecipeRerunConfirmation) return rerunConfirmationResponse(error);
        throw error;
      }
      const { createdRecipes, reruns } = created;
      await logRecipeReruns(auth.session, reruns, createdRecipes[0]?.code || productCode);
      const cogsRepost = reruns.length > 0 ? await repostCogsForReruns(reruns, [], auth.session.name) : [];
      // Giữ nguyên hình dạng cũ của response (một định lượng) để màn hình cũ không vỡ, kèm
      // danh sách đầy đủ khi khai một lúc nhiều cửa hàng.
      return NextResponse.json({ ...createdRecipes[0], recipes: createdRecipes, reruns: reruns.map(({ oldRunCode, newRunCode }) => ({ oldRunCode, newRunCode })), cogsRepost }, { status: 201 });
    }

    if (action === "PRODUCE_SEMI_FINISHED") {
      const productCode = cleanText(body.productCode).toUpperCase();
      const branchCode = cleanText(body.branchCode);
      const warehouseCode = cleanText(body.warehouseCode);
      const toWarehouseCode = cleanText(body.toWarehouseCode) || warehouseCode;
      const productionDate = toDate(body.productionDate);
      const productQuantity = toNumber(body.productQuantity);
      if (!productCode || !branchCode || !warehouseCode || productQuantity <= 0) businessError("Lenh che bien can san pham, cua hang, kho va so luong > 0");
      assertBranchAccess(auth.session, branchCode);
      assertWarehouseAccess(auth.session, warehouseCode, "Kho xuất NVL");
      assertWarehouseAccess(auth.session, toWarehouseCode, "Kho nhập BTP");
      const [productItem, recipeVersions] = await Promise.all([
        prisma.inventoryItem.findUnique({ where: { code: productCode } }),
        // Công thức đúng là bản có hiệu lực TẠI NGÀY CHẾ BIẾN (pickRecipeForDate bên dưới),
        // không phải bản mới nhất: đổi định lượng hôm nay rồi lập lệnh cho tuần trước phải
        // ăn theo công thức cũ.
        prisma.recipe.findMany({ where: { productCode }, include: { lines: { include: { item: true } } } }),
      ]);
      if (!productItem) businessError(`Khong tim thay ban thanh pham ${productCode}`);
      if (productItem.itemType !== "SEMI_FINISHED") businessError("Che bien chi ap dung cho mat hang ban thanh pham");
      // Chọn phiên bản định lượng theo ngày chế biến, không phải phiên bản mới nhất.
      // Công thức của CHÍNH cửa hàng đang chế biến; nơi chưa khai riêng thì dùng bản chung.
      const recipe = pickRecipeForDate(recipeVersions as unknown as ExplosionRecipe[], productionDate, branchCode);
      if (!recipe || recipe.lines.length === 0) businessError(`Chua co dinh luong ap dung cho ${productCode} tai cua hang ${branchCode}`);
      if (await isPeriodLocked(productionDate, branchCode)) businessError("Ky ke toan da khoa");
      // productQuantity khai theo ĐVT tồn kho; định lượng khai cho MỘT mẻ `unit`.
      const outputRate = recipe.outputConversionRate > 0 ? recipe.outputConversionRate : 1;
      const batchQuantity = productQuantity / outputRate;
      const result = await prisma.$transaction(async (tx) => {
        const referenceCode = cleanText(body.referenceCode) || await nextStockDocCode(tx, "CB", productionDate, branchCode);
        const issue = await postInventoryTransaction(tx, {
          code: `${referenceCode}-X`,
          transactionType: "XUAT_CHE_BIEN",
          transactionDate: productionDate,
          branchCode,
          warehouseCode,
          referenceType: "PRODUCTION",
          referenceCode,
          note: cleanText(body.note) || null,
          createdBy: auth.session.name,
          lines: recipe.lines.map((line) => ({
            itemId: line.itemId,
            inputQuantity: line.quantity * (line.conversionRate || 1) * (1 + line.wasteRate / 100) * batchQuantity,
            inputUnitCode: "",
            inputUnitCost: 0,
          })),
        });
        const totalCost = issue.lines.reduce((sum, line) => sum + line.totalCost, 0);
        const receipt = await postInventoryTransaction(tx, {
          code: `${referenceCode}-N`,
          transactionType: "NHAP_CHE_BIEN",
          transactionDate: productionDate,
          branchCode,
          warehouseCode: toWarehouseCode,
          referenceType: "PRODUCTION",
          referenceCode,
          note: cleanText(body.note) || null,
          createdBy: auth.session.name,
          lines: [{
            itemId: productItem.id,
            inputQuantity: productQuantity,
            inputUnitCode: productItem.unit,
            inputUnitCost: productQuantity > 0 ? totalCost / productQuantity : 0,
          }],
        });
        return { issue, receipt };
      });
      return NextResponse.json(result, { status: 201 });
    }

    /**
     * Kiểm kê kho HAI BƯỚC (khách yêu cầu 28/09/2026): nhà hàng đếm xong bấm "Gửi duyệt" — phiếu
     * nằm ở Chờ duyệt, CHƯA đụng tồn kho, nhà hàng mở lại sửa / bổ sung được tới khi kế toán duyệt
     * (bị trả lại cũng sửa rồi gửi lại được). Kế toán (quyền "Duyệt") bấm Duyệt ở danh sách phiếu
     * mới sinh phiếu điều chỉnh tồn — lib/stocktake-status.ts.
     *
     * Số sổ sách của từng dòng chốt lúc ĐẾM (lần đầu dòng đó được lưu); lúc duyệt ghi đúng phần
     * chênh lên tồn hiện tại, nên hàng nhập/xuất trong lúc chờ duyệt không bị đè.
     */
    if (action === "SAVE_STOCKTAKE") {
      const stocktakeId = cleanText(body.stocktakeId);
      const branchCode = cleanText(body.branchCode);
      const warehouseCode = cleanText(body.warehouseCode);
      const stocktakeDate = toDate(body.stocktakeDate);
      const rows = stocktakeLinesFrom(body.lines);
      if (!branchCode || !warehouseCode || rows.length === 0) businessError("Kiểm kê cần cửa hàng, kho và ít nhất một mặt hàng");
      assertBranchAccess(auth.session, branchCode);
      assertWarehouseAccess(auth.session, warehouseCode);
      // Trước đây ô Kho ở form kiểm kê không lọc theo cửa hàng (khách chọn NAM MÊ vẫn ra kho của
      // cửa hàng khác, 28/09/2026) và API cũng không kiểm — phiếu có thể ghi kho lạc cửa hàng.
      const stocktakeWarehouse = await prisma.masterDataItem.findFirst({ where: { type: "WAREHOUSE", code: warehouseCode, branch: branchCode } });
      if (!stocktakeWarehouse) businessError(`Kho ${warehouseCode} không thuộc cửa hàng ${branchCode}.`);
      if (await isPeriodLocked(stocktakeDate, branchCode)) businessError("Kỳ kế toán đã khoá");
      const existing = stocktakeId
        ? await prisma.stocktakeSession.findUnique({ where: { id: stocktakeId }, include: { lines: true } })
        : null;
      if (stocktakeId) {
        if (!existing) businessError("Không tìm thấy phiếu kiểm kê cần sửa");
        assertBranchAccess(auth.session, existing.branchCode);
        assertWarehouseAccess(auth.session, existing.warehouseCode);
        if (!isStocktakeEditable(existing.status)) {
          businessError(`Phiếu kiểm kê ${existing.code} đã được kế toán duyệt nên không sửa được nữa. Nhờ kế toán Mở lại phiếu trước.`);
        }
        if (existing.locationCode) businessError(`Phiếu ${existing.code} là phiếu đếm theo vị trí — sửa ở mục Kiểm kê theo vị trí.`);
      }
      const requestedStocktakeCode = cleanText(body.code);
      if (!existing && requestedStocktakeCode && await findDeletedByUnique("StocktakeSession", { code: requestedStocktakeCode })) {
        businessError(duplicatedInTrashMessage(requestedStocktakeCode, "Phiếu kiểm kê"));
      }
      const result = await prisma.$transaction(async (tx) => {
        // Phiếu đang sửa: dòng đã có giữ nguyên số sổ sách chốt lúc đếm lần đầu (đổi kho thì đếm lại từ đầu).
        const savedSystem = new Map(existing && existing.warehouseCode === warehouseCode
          ? existing.lines.map((line) => [line.itemId, line.systemQuantity] as const)
          : []);
        const lineData = [];
        for (const row of rows) {
          const item = row.itemId
            ? await tx.inventoryItem.findUnique({ where: { id: row.itemId } })
            : await tx.inventoryItem.findUnique({ where: { code: row.itemCode.toUpperCase() } });
          if (!item) businessError(`Không tìm thấy mặt hàng ${row.itemCode || row.itemId}`);
          // CCDC & Tài sản kiểm kê ở màn hình Tài sản & Khấu hao, không nằm trong kiểm kê kho.
          if (!isWarehouseStocktakeItemType(item.itemType)) {
            businessError(`Mặt hàng ${item.code} là CCDC/Tài sản và phải được kiểm kê tại phân hệ Tài sản & khấu hao.`);
          }
          const balance = await tx.inventoryBalance.findUnique({ where: { itemId_warehouseCode: { itemId: item.id, warehouseCode } } });
          let systemQuantity = savedSystem.get(item.id);
          if (systemQuantity === undefined) {
            systemQuantity = balance?.quantity || 0;
            // Khoá lạc quan: người đếm chốt số dựa trên tồn HỌ NHÌN THẤY. Tồn đã đổi từ lúc mở màn
            // hình mà cứ lưu thì chênh lệch sẽ "hoàn lại" toàn bộ phát sinh. Bắt tải lại danh sách.
            if (row.systemQuantity !== null && Math.abs(row.systemQuantity - systemQuantity) > quantityEpsilon) {
              businessError(`Tồn của ${item.code} đã thay đổi từ lúc tải danh sách (${row.systemQuantity} → ${systemQuantity}). Bấm "Nạp danh sách kho" để lấy số mới rồi kiểm lại dòng này.`);
            }
          }
          const varianceQuantity = row.actualQuantity - systemQuantity;
          // Hàng đếm THỪA chưa có giá vốn: không bắt khai đơn giá nữa — lúc duyệt lấy giá mua gần nhất / giá kho
          // khác, không có thì ghi 0 đ theo giá bình quân tháng (khách chốt 15/10/2026).
          lineData.push({
            itemId: item.id,
            systemQuantity,
            actualQuantity: row.actualQuantity,
            varianceQuantity,
            unitCost: row.unitCost > 0 ? row.unitCost : null,
            reason: row.reason || cleanText(body.reason) || null,
          });
        }
        // Gửi (lại) là về Chờ duyệt; lý do trả lại lần trước giữ nguyên để kế toán đối chiếu.
        const header = { stocktakeDate, branchCode, warehouseCode, status: STOCKTAKE_PENDING, note: cleanText(body.note) || null };
        const stocktake = existing
          ? await tx.stocktakeSession.update({ where: { id: existing.id }, data: header })
          : await tx.stocktakeSession.create({
            data: { ...header, code: requestedStocktakeCode || await nextStocktakeCode(tx, stocktakeDate, branchCode), createdBy: auth.session.name },
          });
        await tx.stocktakeLine.deleteMany({ where: { stocktakeId: stocktake.id } });
        await tx.stocktakeLine.createMany({ data: lineData.map((line) => ({ ...line, stocktakeId: stocktake.id })) });
        return tx.stocktakeSession.findUnique({ where: { id: stocktake.id }, include: { lines: { include: { item: true } } } });
      });
      await writeAuditLog({
        session: auth.session, module: menuHref, action: existing ? "RESUBMIT_STOCKTAKE" : "SUBMIT_STOCKTAKE",
        entityType: "StocktakeSession", entityId: result?.id || null, entityCode: result?.code || null, branchCode,
        metadata: { warehouseCode, lines: rows.length },
      });
      return NextResponse.json(result, { status: existing ? 200 : 201 });
    }

    /**
     * Kế toán trả lại phiếu đang Chờ duyệt kèm lý do: phiếu về "Bị trả lại", nhà hàng thấy lý do,
     * sửa rồi gửi lại. Không đụng tồn kho (chưa duyệt thì chưa có gì để hoàn).
     */
    if (action === "RETURN_STOCKTAKE") {
      const stocktakeId = cleanText(body.stocktakeId) || cleanText(body.id);
      const reason = cleanText(body.reason);
      if (!stocktakeId) businessError("Thiếu phiếu kiểm kê cần trả lại");
      if (!reason) businessError("Nhập lý do trả lại để nhà hàng biết cần sửa gì");
      const stocktake = await prisma.stocktakeSession.findUnique({ where: { id: stocktakeId } });
      if (!stocktake) businessError("Không tìm thấy phiếu kiểm kê");
      assertBranchAccess(auth.session, stocktake.branchCode);
      assertWarehouseAccess(auth.session, stocktake.warehouseCode);
      if (stocktake.status !== STOCKTAKE_PENDING) {
        businessError(`Phiếu kiểm kê ${stocktake.code} đang ở trạng thái ${stocktakeStatusLabel(stocktake.status)}, chỉ trả lại được phiếu Chờ duyệt.`);
      }
      const result = await prisma.stocktakeSession.update({
        where: { id: stocktakeId },
        data: { status: STOCKTAKE_RETURNED, returnedReason: reason, returnedBy: auth.session.name, returnedAt: new Date() },
        include: { lines: { include: { item: true } } },
      });
      await writeAuditLog({ session: auth.session, module: menuHref, action: "RETURN_STOCKTAKE", entityType: "StocktakeSession", entityId: result.id, entityCode: result.code, branchCode: result.branchCode, metadata: { reason } });
      return NextResponse.json(result);
    }

    /**
     * Giải trình kiểm kê (khách yêu cầu 03/10/2026) — lib/stocktake-explanation.ts. Lập = chụp số
     * của đợt; ghi giải trình khi còn nháp; kế toán Chốt thì khoá; Cập nhật số liệu chỉ khi đợt đã
     * duyệt lại (hoặc gắn sang đợt duyệt lại sau khi mở lại), giữ giải trình theo mã hàng.
     */
    /**
     * Xoá bản giải trình CŨ của đợt đã mở lại mà đã có đợt duyệt lại thay thế (khách 13/11/2026) —
     * ghi chú đã mang sang bản mới lúc lập. Bản nháp chưa chốt nên không có phiếu chênh lệch nào
     * để gỡ. Xoá hẳn (không xoá mềm): khoá (sourceType, sourceId) để lại bản xoá mềm thì phiếu kiểm
     * cả kho duyệt lại cùng mã sẽ không lập lại được giải trình.
     */
    /**
     * Sửa số kiểm trên một dòng phiếu đếm ngay từ giải trình (khách 01/12/2026) — không mở lại đợt.
     * body: { sourceType, sourceId, itemId, lineId? | sheetId?, quantity, reason }.
     */
    if (action === EDIT_STOCKTAKE_COUNT) {
      const sourceType = cleanText(body.sourceType).toUpperCase() as CountSourceType;
      const sourceId = cleanText(body.sourceId);
      if (!["BATCH", "SESSION"].includes(sourceType) || !sourceId) businessError("Thiếu đợt kiểm kê");
      const scope = sourceType === "BATCH"
        ? await prisma.stocktakeBatch.findUnique({ where: { id: sourceId }, select: { branchCode: true, warehouseCode: true } })
        : await prisma.stocktakeSession.findUnique({ where: { id: sourceId }, select: { branchCode: true, warehouseCode: true } });
      if (!scope) businessError("Không tìm thấy đợt kiểm kê");
      assertBranchAccess(auth.session, scope!.branchCode);
      assertWarehouseAccess(auth.session, scope!.warehouseCode);
      const result = await editStocktakeCount({
        sourceType, sourceId,
        itemId: cleanText(body.itemId),
        lineId: cleanText(body.lineId) || null,
        sheetId: cleanText(body.sheetId) || null,
        quantity: toNumber(body.quantity),
        reason: String(body.reason ?? "").slice(0, 500),
        actor: auth.session.name,
      });
      if (result.synced.changed) await repostInventoryCogs([{ date: result.synced.date, branchCode: result.synced.branchCode }], auth.session.name);
      await writeAuditLog({
        session: auth.session, module: menuHref, action, entityType: sourceType === "BATCH" ? "StocktakeBatch" : "StocktakeSession",
        entityId: sourceId, entityCode: result.sourceCode, branchCode: result.branchCode,
        message: `${result.itemCode} · ${result.sheetCode} (${result.locationName}): ${result.from} → ${result.to} ${result.unit}`,
        metadata: {
          itemId: result.itemId, itemCode: result.itemCode, sheetId: result.sheetId, sheetCode: result.sheetCode,
          locationCode: result.locationCode, locationName: result.locationName, from: result.from, to: result.to, unit: result.unit, reason: result.reason,
        },
      });
      return NextResponse.json({ ok: true, ...result });
    }

    if (action === "DELETE_STOCKTAKE_EXPLANATION") {
      const record = await prisma.stocktakeExplanation.findFirst({ where: { id: cleanText(body.id) } });
      if (!record) businessError("Không tìm thấy bản giải trình kiểm kê");
      assertBranchAccess(auth.session, record!.branchCode);
      assertWarehouseAccess(auth.session, record!.warehouseCode);
      if (record!.status === EXPLANATION_LOCKED) businessError(`Giải trình ${record!.sourceCode} đã chốt — không xoá được.`);
      const siblings = await prisma.stocktakeExplanation.findMany({ where: { warehouseCode: record!.warehouseCode } });
      const orphan = (await orphanExplanations(prisma as unknown as TxClient, siblings)).find((row) => row.id === record!.id);
      if (!orphan) businessError(`Đợt ${record!.sourceCode} vẫn đang duyệt — giải trình của đợt còn hiệu lực không xoá được.`);
      if (!orphan!.replacedBy) businessError(`Đợt ${record!.sourceCode} chưa có đợt duyệt lại nào thay thế — duyệt lại rồi gắn giải trình sang đợt mới thay vì xoá.`);
      await prismaRaw.stocktakeExplanation.delete({ where: { id: record!.id } });
      await writeAuditLog({
        session: auth.session, module: menuHref, action, entityType: "StocktakeExplanation", entityId: record!.id, entityCode: record!.sourceCode, branchCode: record!.branchCode,
        metadata: { warehouseCode: record!.warehouseCode, replacedBy: orphan!.replacedBy, lineCount: Array.isArray(record!.lines) ? record!.lines.length : 0 },
      });
      return NextResponse.json({ ok: true, sourceCode: record!.sourceCode, replacedBy: orphan!.replacedBy });
    }

    if (["CREATE_STOCKTAKE_EXPLANATION", "SAVE_STOCKTAKE_EXPLANATION", "LOCK_STOCKTAKE_EXPLANATION", "UNLOCK_STOCKTAKE_EXPLANATION", "REFRESH_STOCKTAKE_EXPLANATION"].includes(action)) {
      const assertScope = (record: { branchCode: string; warehouseCode: string }) => {
        assertBranchAccess(auth.session, record.branchCode);
        assertWarehouseAccess(auth.session, record.warehouseCode);
      };
      if (action === "CREATE_STOCKTAKE_EXPLANATION") {
        const sourceType = cleanText(body.sourceType).toUpperCase() as StocktakeSourceType;
        const sourceId = cleanText(body.sourceId);
        if (!["BATCH", "SESSION"].includes(sourceType) || !sourceId) businessError("Thiếu đợt kiểm kê cần giải trình");
        // Số giải trình theo sổ mới nhất (chênh lệch chưa chốt luôn cập nhật — lib/stocktake-resync.ts).
        if (sourceType === "SESSION") await resyncStocktake(sourceId, auth.session.name).catch((error) => console.error(error));
        const existing = await prisma.stocktakeExplanation.findFirst({ where: { sourceType, sourceId } });
        if (existing) return NextResponse.json({ explanation: existing });
        let snapshot = await snapshotExplanation(prisma as unknown as TxClient, sourceType, sourceId);
        assertScope(snapshot.source);
        // Đợt duyệt lại sau khi mở lại: mang giải trình đã gõ ở bản cũ sang (theo mã hàng).
        const inherited = await inheritedExplanationNotes(prisma as unknown as TxClient, snapshot.source.warehouseCode, snapshot.periodFrom, sourceId);
        if (inherited.size > 0) snapshot = { ...snapshot, lines: snapshot.lines.map((line) => ({ ...line, explanation: line.explanation || inherited.get(line.itemId) || "" })) };
        const created = await prisma.stocktakeExplanation.create({
          data: {
            sourceType, sourceId, sourceCode: snapshot.source.code,
            branchCode: snapshot.source.branchCode, warehouseCode: snapshot.source.warehouseCode,
            periodFrom: snapshot.periodFrom, periodTo: snapshot.source.cutoffAt,
            sourceApprovedAt: snapshot.source.approvedAt,
            status: EXPLANATION_DRAFT,
            lines: snapshot.lines,
            createdBy: auth.session.name, snapshotBy: auth.session.name, snapshotAt: new Date(),
          },
        });
        await writeAuditLog({ session: auth.session, module: menuHref, action, entityType: "StocktakeExplanation", entityId: created.id, entityCode: created.sourceCode, branchCode: created.branchCode, metadata: { lineCount: snapshot.lines.length } });
        return NextResponse.json({ explanation: created }, { status: 201 });
      }

      let current = await prisma.stocktakeExplanation.findFirst({ where: { id: cleanText(body.id) } });
      if (!current) businessError("Không tìm thấy bản giải trình kiểm kê");
      assertScope(current!);
      // Chốt theo thứ tự kỳ (khách 19/11/2026): đầu kỳ đợt sau = số kiểm đợt trước chỉ đúng khi chênh
      // lệch đợt trước đã ghi sổ trước lúc chốt đợt sau — lib/stocktake-explanation-order.ts.
      if (action === "LOCK_STOCKTAKE_EXPLANATION" || action === "UNLOCK_STOCKTAKE_EXPLANATION") {
        const siblings = await liveSiblingExplanations(prisma as unknown as TxClient, current!);
        if (action === "LOCK_STOCKTAKE_EXPLANATION") {
          const blockers = lockBlockers(current!, siblings, EXPLANATION_LOCKED);
          if (blockers.length) businessError(`Chốt giải trình kỳ trước của kho này trước: ${blockers.join(", ")}. Chốt theo thứ tự kỳ để số đầu kỳ của đợt ${current!.sourceCode} = số kiểm kê đợt trước.`);
        } else {
          const blockers = unlockBlockers(current!, siblings, EXPLANATION_LOCKED);
          if (blockers.length) businessError(`Mở chốt các kỳ sau của kho này trước: ${blockers.join(", ")} (mở từ kỳ mới nhất về). Sau khi sửa xong thì chốt lại lần lượt từ kỳ cũ tới kỳ mới.`);
        }
      }
      /**
       * Chốt / Cập nhật số liệu giải trình: trước đó đồng bộ chênh lệch theo sổ mới nhất (phiếu -N/-X +
       * số chụp nháp) — Chốt là lúc số kiểm kê đứng yên (khách 21/10/2026).
       */
      const sameSourceRefresh = action === "REFRESH_STOCKTAKE_EXPLANATION" && !cleanText(body.sourceId);
      // Bản lập ra cho đợt duyệt lại mà chưa có dòng giải trình nào (lập trước khi có luật mang sang, 29/10/2026):
      // Cập nhật tồn hệ thống lấy giải trình của bản cũ sang. Đã có ghi chú thì thôi — không ghi đè chỗ đã xoá.
      if (sameSourceRefresh && current!.status !== EXPLANATION_LOCKED) {
        const currentLines = (Array.isArray(current!.lines) ? current!.lines : []) as unknown as ExplanationLine[];
        if (!currentLines.some((line) => line.explanation?.trim())) {
          const inherited = await inheritedExplanationNotes(prisma as unknown as TxClient, current!.warehouseCode, current!.periodFrom, current!.sourceId);
          if (inherited.size > 0) {
            current = await prisma.stocktakeExplanation.update({
              where: { id: current!.id },
              data: { lines: currentLines.map((line) => ({ ...line, explanation: inherited.get(line.itemId) || "" })) },
            });
          }
        }
      }
      if ((action === "LOCK_STOCKTAKE_EXPLANATION" || sameSourceRefresh) && current!.sourceType === "SESSION" && current!.status !== EXPLANATION_LOCKED) {
        const synced = await resyncStocktake(current!.sourceId, auth.session.name);
        if (synced.changed) {
          await repostInventoryCogs([{ date: synced.date, branchCode: synced.branchCode }], auth.session.name);
        }
        current = await prisma.stocktakeExplanation.findFirst({ where: { id: current!.id } });
        if (sameSourceRefresh) return NextResponse.json({ explanation: current });
        // Chốt = lúc chênh lệch được GHI NHẬN: phiếu -N/-X theo tồn hệ thống tại giờ chốt (vào giá vốn).
        const posted = await postStocktakeAdjustments(current!.sourceId, auth.session.name);
        await repostInventoryCogs([{ date: posted.date, branchCode: posted.branchCode }], auth.session.name);
      }
      // Đợt theo vị trí (30/10/2026): chưa chốt thì chỉ số sống, Chốt mới ghi -N/-X (lib/stocktake-resync.ts).
      if ((action === "LOCK_STOCKTAKE_EXPLANATION" || sameSourceRefresh) && current!.sourceType === "BATCH" && current!.status !== EXPLANATION_LOCKED) {
        const batch = await prisma.stocktakeBatch.findUnique({ where: { id: current!.sourceId }, select: { code: true, explosionStatus: true } });
        if (action === "LOCK_STOCKTAKE_EXPLANATION" && batch?.explosionStatus === EXPLOSION_PENDING) {
          businessError(`Đợt ${batch.code} còn phần kiểm dư bán thành phẩm CHỜ RÃ — rã ở tab Chế biến (Chỉ rã phần còn chờ) trước khi chốt, để nguyên liệu làm ra phần dư được trừ đúng.`);
        }
        const synced = await resyncStocktakeBatch(current!.sourceId, auth.session.name, { post: action === "LOCK_STOCKTAKE_EXPLANATION" });
        if (synced.changed) {
          await repostInventoryCogs([{ date: synced.date, branchCode: synced.branchCode }], auth.session.name);
          current = await prisma.stocktakeExplanation.findFirst({ where: { id: current!.id } });
          if (sameSourceRefresh) return NextResponse.json({ explanation: current });
        }
      }
      const record = current!;
      const lines = (Array.isArray(record.lines) ? record.lines : []) as unknown as ExplanationLine[];

      if (action === "SAVE_STOCKTAKE_EXPLANATION") {
        if (record.status === EXPLANATION_LOCKED) businessError(`Giải trình ${record.sourceCode} đã chốt — kế toán Mở chốt mới sửa được.`);
        const notes = (body.notes && typeof body.notes === "object" ? body.notes : {}) as Record<string, unknown>;
        const updated = await prisma.stocktakeExplanation.update({
          where: { id: record.id },
          data: { lines: lines.map((line) => (line.itemId in notes ? { ...line, explanation: String(notes[line.itemId] ?? "").slice(0, 2000) } : line)) },
        });
        return NextResponse.json({ explanation: updated });
      }

      if (action === "LOCK_STOCKTAKE_EXPLANATION" || action === "UNLOCK_STOCKTAKE_EXPLANATION") {
        const lock = action === "LOCK_STOCKTAKE_EXPLANATION";
        if (lock && record.status === EXPLANATION_LOCKED) businessError("Giải trình đã chốt rồi");
        if (!lock && record.status !== EXPLANATION_LOCKED) businessError("Giải trình chưa chốt");
        let updated = await prisma.stocktakeExplanation.update({
          where: { id: record.id },
          data: lock
            ? { status: EXPLANATION_LOCKED, lockedBy: auth.session.name, lockedAt: new Date() }
            : { status: EXPLANATION_DRAFT, unlockedBy: auth.session.name, unlockedAt: new Date() },
        });
        // Mở chốt: gỡ phiếu chênh lệch đã ghi, số về lại số sống (khách 21/10/2026).
        if (!lock && record.sourceType === "SESSION") {
          const unposted = await unpostStocktakeAdjustments(record.sourceId, auth.session.name);
          await resyncStocktake(record.sourceId, auth.session.name);
          if (unposted.changed) await repostInventoryCogs([{ date: unposted.date, branchCode: unposted.branchCode }], auth.session.name);
          updated = (await prisma.stocktakeExplanation.findFirst({ where: { id: record.id } }))!;
        }
        if (!lock && record.sourceType === "BATCH") {
          const unposted = await resyncStocktakeBatch(record.sourceId, auth.session.name);
          if (unposted.changed) await repostInventoryCogs([{ date: unposted.date, branchCode: unposted.branchCode }], auth.session.name);
          updated = (await prisma.stocktakeExplanation.findFirst({ where: { id: record.id } }))!;
        }
        await writeAuditLog({ session: auth.session, module: menuHref, action, entityType: "StocktakeExplanation", entityId: record.id, entityCode: record.sourceCode, branchCode: record.branchCode });
        return NextResponse.json({ explanation: updated });
      }

      // REFRESH_STOCKTAKE_EXPLANATION
      if (record.status === EXPLANATION_LOCKED) businessError(`Giải trình ${record.sourceCode} đã chốt — Mở chốt trước rồi mới cập nhật số liệu.`);
      const targetType = (cleanText(body.sourceType).toUpperCase() || record.sourceType) as StocktakeSourceType;
      const targetId = cleanText(body.sourceId) || record.sourceId;
      const sameSource = targetType === record.sourceType && targetId === record.sourceId;
      const source = await loadStocktakeSource(prisma as unknown as TxClient, targetType, targetId);
      if (!source || source.status !== STOCKTAKE_APPROVED) businessError("Đợt kiểm kê chưa được duyệt lại — duyệt xong mới cập nhật số liệu được.");
      const reapproved = !sameSource || (record.sourceApprovedAt?.getTime() || 0) !== (source!.approvedAt?.getTime() || 0);
      if (!sameSource) {
        if (source!.warehouseCode !== record.warehouseCode) businessError("Chỉ gắn sang đợt kiểm kê của cùng kho");
        if (await prisma.stocktakeExplanation.findFirst({ where: { sourceType: targetType, sourceId: targetId } })) businessError(`Đợt ${source!.code} đã có bản giải trình riêng`);
      }
      const snapshot = await snapshotExplanation(prisma as unknown as TxClient, targetType, targetId, new Map(lines.map((line) => [line.itemId, line.explanation || ""])));
      // Chưa duyệt lại nhưng vừa rã phần kiểm dư BTP (sổ sách sau rã đổi) thì vẫn cập nhật được.
      // Đợt theo vị trí bấm "Cập nhật tồn hệ thống": chụp lại số theo sổ mới nhất, không đổi thì thôi (không báo lỗi).
      if (!reapproved && !sameSourceRefresh && !explanationNumbersChanged(lines, snapshot.lines)) {
        businessError("Đợt kiểm kê chưa được duyệt lại và chưa rã thêm gì nên số liệu không đổi — giải trình giữ nguyên số đã chụp.");
      }
      const updated = await prisma.stocktakeExplanation.update({
        where: { id: record.id },
        data: {
          sourceType: targetType, sourceId: targetId, sourceCode: snapshot.source.code,
          periodFrom: snapshot.periodFrom, periodTo: snapshot.source.cutoffAt,
          sourceApprovedAt: snapshot.source.approvedAt,
          lines: snapshot.lines,
          snapshotBy: auth.session.name, snapshotAt: new Date(),
        },
      });
      await writeAuditLog({ session: auth.session, module: menuHref, action, entityType: "StocktakeExplanation", entityId: record.id, entityCode: snapshot.source.code, branchCode: record.branchCode, metadata: { from: record.sourceCode, to: snapshot.source.code } });
      return NextResponse.json({ explanation: updated });
    }

    /**
     * "Cập nhật chênh lệch" (khách 21/10/2026): tính lại sổ sách tại giờ chốt + ghi lại phiếu -N/-X cho
     * phiếu kiểm kê đã duyệt mà giải trình chưa chốt. body: { ids?: string[], branchCode? }.
     */
    if (action === "RESYNC_STOCKTAKES") {
      const ids = Array.isArray(body.ids) ? (body.ids as unknown[]).map((id) => cleanText(id)).filter(Boolean) : undefined;
      const branchCode = cleanText(body.branchCode) || "ALL";
      if (branchCode !== "ALL") assertBranchAccess(auth.session, branchCode);
      // "ALL" của tài khoản giới hạn = lần lượt từng cửa hàng được phân.
      const scope = branchCode === "ALL" ? branchScopeOf(auth.session) : null;
      const results = [];
      for (const code of scope ?? [branchCode]) results.push(...await resyncOpenStocktakes({ ids, branchCode: code }, auth.session.name));
      const changed = results.filter((row) => row.changed);
      if (changed.length > 0) await repostInventoryCogs(changed.map((row) => ({ date: row.date, branchCode: row.branchCode })), auth.session.name);
      await writeAuditLog({ session: auth.session, module: menuHref, action, entityType: "StocktakeSession", branchCode, metadata: { results: results.map(({ code, changed: didChange, skipped, documents }) => ({ code, changed: didChange, skipped, documents })) } });
      return NextResponse.json({ results });
    }

    /** Kế toán duyệt phiếu kiểm kê đang Chờ duyệt: sinh phiếu nhập/xuất điều chỉnh theo phần chênh. */
    if (action === "APPROVE_STOCKTAKE") {
      const stocktakeId = cleanText(body.stocktakeId) || cleanText(body.id);
      if (!stocktakeId) businessError("Chọn phiếu kiểm kê cần duyệt ở danh sách phiếu (nhà hàng bấm Gửi duyệt trước).");
      const stocktake = await prisma.stocktakeSession.findUnique({ where: { id: stocktakeId }, include: { lines: { include: { item: true } } } });
      if (!stocktake) businessError("Không tìm thấy phiếu kiểm kê");
      assertBranchAccess(auth.session, stocktake.branchCode);
      assertWarehouseAccess(auth.session, stocktake.warehouseCode);
      if (stocktake.status !== STOCKTAKE_PENDING) {
        businessError(`Phiếu kiểm kê ${stocktake.code} đang ở trạng thái ${stocktakeStatusLabel(stocktake.status)}, chỉ duyệt được phiếu Chờ duyệt.`);
      }
      // Phiếu đếm theo vị trí chỉ là một phần của kho — duyệt gộp theo giờ chốt (lib/stocktake-batch.ts).
      if (stocktake.locationCode) businessError(`Phiếu ${stocktake.code} là phiếu đếm theo vị trí — chọn cùng các phiếu khác của kho và bấm Duyệt gộp.`);
      const { branchCode, warehouseCode } = stocktake;
      /**
       * Kế toán chọn GIỜ CHỐT lúc duyệt / duyệt lại (khách yêu cầu 03/10/2026): cửa hàng kiểm kê vào
       * một giờ bất kỳ trong ngày. Đổi giờ thì tính lại sổ sách tại giờ đó cho từng dòng (tồn hiện
       * tại − phát sinh sau giờ chốt) để chênh lệch đúng thời điểm; không đổi thì giữ số lúc đếm.
       */
      const requestedCutoff = cleanText(body.cutoffAt) ? toDate(body.cutoffAt) : null;
      if (requestedCutoff && requestedCutoff.getTime() > Date.now() + 60_000) businessError("Giờ chốt kiểm kê không được ở tương lai");
      const stocktakeDate = requestedCutoff || stocktake.stocktakeDate;
      /**
       * Duyệt lại sau khi mở lại (khách 16/10/2026: hoàn tác rã → up lại doanh thu → rã lại → duyệt lại kiểm kê): số sổ sách lưu lúc
       * đếm đã cũ vì phiếu xuất bán/chế biến của khoảng ngày đó vừa thay đổi. recomputeBook = true thì tính lại sổ sách tại giờ chốt
       * theo dữ liệu hiện tại kể cả khi không đổi giờ chốt.
       */
      // Từ 21/10/2026 LUÔN tính lại: sổ sách là số sống tại giờ chốt (lib/stocktake-resync.ts), ô "Tính lại" bỏ.
      const recomputeBook = true;
      if (await isPeriodLocked(stocktakeDate, branchCode)) businessError("Kỳ kế toán đã khoá");
      const result = await prisma.$transaction(async (tx) => {
        if (recomputeBook) {
          const [balances, laterNet] = await Promise.all([
            tx.inventoryBalance.findMany({ where: { warehouseCode, itemId: { in: stocktake.lines.map((line) => line.itemId) } }, select: { itemId: true, quantity: true } }),
            netMovementsAfter(tx as unknown as TxClient, warehouseCode, stocktakeDate),
          ]);
          const balanceByItem = new Map(balances.map((balance) => [balance.itemId, balance.quantity]));
          for (const line of stocktake.lines) {
            const book = (balanceByItem.get(line.itemId) || 0) - (laterNet.get(line.itemId) || 0);
            line.systemQuantity = book;
            line.varianceQuantity = line.actualQuantity - book;
            await tx.stocktakeLine.update({ where: { id: line.id }, data: { systemQuantity: book, varianceQuantity: line.actualQuantity - book } });
          }
          await tx.stocktakeSession.update({ where: { id: stocktake.id }, data: { stocktakeDate } });
        }
        /**
         * Duyệt = chốt SỐ ĐẾM, KHÔNG ghi phiếu điều chỉnh (khách 21/10/2026): chênh lệch chỉ ghi nhận khi
         * Chốt giải trình (lib/stocktake-resync postStocktakeAdjustments). Ở đây chỉ còn đánh dấu kiểm DƯ
         * bán thành phẩm có định lượng vào hàng chờ rã BOM (khách chốt 28/09/2026).
         */
        const isExplodable = await semiFinishedWithRecipeChecker(tx, branchCode, stocktakeDate);
        const deferredSurplus = stocktake.lines.some((line) => line.actualQuantity - line.systemQuantity > quantityEpsilon && isExplodable(line.item));
        await tx.stocktakeSession.update({
          where: { id: stocktake.id },
          data: {
            status: STOCKTAKE_APPROVED,
            approvedBy: auth.session.name,
            approvedAt: new Date(),
            ...(deferredSurplus ? { explosionStatus: EXPLOSION_PENDING } : {}),
          },
        });
        const docs: Array<{ code: string }> = [];
        return { stocktake: await tx.stocktakeSession.findUnique({ where: { id: stocktake.id }, include: { lines: { include: { item: true } } } }), transactions: docs };
      });
      await writeAuditLog({ session: auth.session, module: menuHref, action: "APPROVE_STOCKTAKE", entityType: "StocktakeSession", entityId: stocktake.id, entityCode: stocktake.code, branchCode, metadata: { transactions: result.transactions.map((doc) => doc.code), cutoffAt: stocktakeDate.toISOString(), recomputeBook } });
      return NextResponse.json(result);
    }

    /**
     * Mở lại phiếu kiểm kê đã duyệt.
     *
     * Duyệt kiểm kê là thao tác một chiều: phiếu sinh ra ở trạng thái APPROVED kèm 1-2 phiếu
     * nhập/xuất điều chỉnh tồn, mà cả UPDATE_STOCKTAKE lẫn DELETE đều chặn phiếu đã duyệt.
     * Đếm nhầm một dòng là không còn đường sửa, chỉ còn cách lập phiếu điều chỉnh tay.
     *
     * Mở lại = hoàn kho đúng bằng hai phiếu điều chỉnh đó rồi xoá chúng, đưa phiếu kiểm kê về
     * Chờ duyệt (luồng hai bước 28/09/2026): nhà hàng sửa số đếm rồi gửi lại, kế toán duyệt lại;
     * phiếu chưa duyệt xoá được như thường vì không còn phiếu kho nào trỏ vào.
     */
    if (action === "REOPEN_STOCKTAKE") {
      const stocktakeId = cleanText(body.stocktakeId) || cleanText(body.id);
      if (!stocktakeId) businessError("Thiếu phiếu kiểm kê cần mở lại");
      const stocktake = await prisma.stocktakeSession.findUnique({ where: { id: stocktakeId } });
      if (!stocktake) businessError("Không tìm thấy phiếu kiểm kê");
      assertBranchAccess(auth.session, stocktake.branchCode);
      assertWarehouseAccess(auth.session, stocktake.warehouseCode);
      if (stocktake.status !== "APPROVED") businessError(`Phiếu kiểm kê ${stocktake.code} đang ở trạng thái ${stocktake.status}, chưa duyệt nên không có gì để mở lại.`);
      if (stocktake.batchId || stocktake.locationCode) businessError(`Phiếu ${stocktake.code} được duyệt gộp theo vị trí — mở lại cả đợt kiểm kê ở mục Kiểm kê theo vị trí.`);
      await assertPeriodOpen({ date: stocktake.stocktakeDate, branchCode: stocktake.branchCode }, "mở lại phiếu kiểm kê");
      await assertStocktakeReopenAllowed(prisma as unknown as TxClient, { sourceType: "SESSION", sourceId: stocktake.id, code: stocktake.code, warehouseCode: stocktake.warehouseCode, cutoffAt: stocktake.stocktakeDate });
      /**
       * Phiếu điều chỉnh của chính phiếu kiểm kê + phần rã kiểm dư BTP của nó (phiếu chế biến / bù nguyên
       * liệu trong lần rã, referenceId = phiếu kiểm kê). Khách 21/10/2026: mở lại 5 phiếu T8 bị chặn vì
       * phần kiểm dư đã rã — nay gỡ riêng phần đó, không phải hoàn tác cả lần rã (chứa doanh thu cả tháng).
       * Bỏ luật "có phiếu phát sinh sau": hoàn kho trả đúng số lượng + trị giá từng phiếu (như hoàn tác rã).
       */
      const explodedRun = explodedRunOf(stocktake.explosionStatus);
      const documents = await prisma.inventoryTransaction.findMany({
        where: {
          OR: [
            { referenceType: "STOCKTAKE", referenceId: stocktake.id },
            ...(explodedRun ? [{ referenceType: "PRODUCTION", referenceId: stocktake.id, referenceCode: explodedRun }] : []),
          ],
        },
        include: { lines: true },
      });
      // Lần rã cũ (trước 20/10/2026) chưa gắn referenceId cho phần kiểm dư: không tách được, giữ luật cũ.
      if (explodedRun && !documents.some((document) => document.referenceType === "PRODUCTION")) {
        businessError(`Phần kiểm dư bán thành phẩm của phiếu ${stocktake.code} đã rã trong lần rã ${explodedRun} (bản cũ, không tách riêng được). Hoàn tác lần rã đó ở tab Chế biến trước khi mở lại phiếu.`);
      }
      const documentIds = documents.map((document) => document.id);

      const reversals = [];
      for (const document of documents) {
        reversals.push({ code: document.code, lines: await reverseTransactionStock(document) });
        await softDeleteRecord({ model: "InventoryTransaction", id: document.id, session: auth.session, reason: `Mở lại phiếu kiểm kê ${stocktake.code}` });
      }
      // Từ mốc giá vốn theo kho (INVENTORY_COGS_START_PERIOD) phiếu kiểm kê lên sổ giá vốn (INVENTORY_ISSUE, lib/inventory-cogs.ts): dọn
      // theo để P&L không giữ chênh kiểm kê của lần duyệt đã hoàn.
      if (documentIds.length > 0) {
        await prisma.journalEntry.deleteMany({ where: { sourceType: "INVENTORY_ISSUE", sourceId: { in: documentIds } } });
        await repostInventoryCogs([{ date: stocktake.stocktakeDate, branchCode: stocktake.branchCode }], auth.session.name).catch((error) => console.error(error));
      }

      const result = await prisma.stocktakeSession.update({
        where: { id: stocktakeId },
        // Về Chờ duyệt (không phải Nháp): nhà hàng sửa được, kế toán duyệt lại. Phần kiểm dư đang
        // chờ rã cũng bỏ khỏi hàng chờ: duyệt lại mới tính lại.
        data: { status: STOCKTAKE_PENDING, approvedBy: null, approvedAt: null, explosionStatus: null },
        include: { lines: { include: { item: true } } },
      });
      await writeAuditLog({ session: auth.session, module: menuHref, action: "REOPEN_STOCKTAKE", entityType: "StocktakeSession", entityId: result.id, entityCode: result.code, branchCode: result.branchCode, metadata: { reversedDocuments: documents.map((document) => document.code), reversals } });
      return NextResponse.json(result);
    }

    /**
     * Nút "Rã nguyên liệu" tab Chế biến: lấy số bán từ các dòng import doanh thu còn chờ
     * (PENDING), rã theo định lượng đang áp dụng theo thứ tự BTP → TP → combo rồi tự sinh
     * phiếu: XUAT_CHE_BIEN nguyên liệu + NHAP_CHE_BIEN sản phẩm cho từng cấp, cuối cùng
     * XUAT_BAN đúng số đã bán. Món không có định lượng (bia, nước chai) xuất bán thẳng.
     */
    if (action === "EXPLODE_PRODUCTION") {
      const branchCode = cleanText(body.branchCode);
      const warehouseCode = cleanText(body.warehouseCode);
      const toWarehouseCode = cleanText(body.toWarehouseCode) || warehouseCode;
      const dateFrom = toDate(body.dateFrom);
      const dateTo = toDate(body.dateTo || body.dateFrom);
      if (!branchCode || branchCode === "ALL") businessError("Chọn cửa hàng cần rã nguyên liệu");
      if (!warehouseCode) businessError("Chọn kho xuất nguyên liệu");
      assertBranchAccess(auth.session, branchCode);
      const sourceWarehouse = await prisma.masterDataItem.findFirst({ where: { type: "WAREHOUSE", code: warehouseCode, branch: branchCode } });
      if (!sourceWarehouse) businessError(`Kho ${warehouseCode} không thuộc cửa hàng ${branchCode}.`);
      /**
       * Đồ ăn trừ kho Bếp, đồ uống trừ kho Bar (khách chốt 20/09/2026). Bộ phận của từng món do
       * lib/revenue-department suy ra: nhóm mặt hàng -> nhóm kho, hoặc nhóm doanh thu
       * (REV_FOOD / "ĐỒ ĂN" -> Bếp, REV_BAR / "ĐỒ UỐNG" -> Bar). Món không suy được (bán thành
       * phẩm dùng chung, combo gồm cả ăn lẫn uống, món chưa gán nhóm doanh thu) vẫn đi kho mặc
       * định như trước, và được đếm lại để người dùng biết mà gán dần.
       */
      const kitchenWarehouseCode = cleanText(body.kitchenWarehouseCode);
      const barWarehouseCode = cleanText(body.barWarehouseCode);
      for (const [label, code] of [["Bếp", kitchenWarehouseCode], ["Bar", barWarehouseCode]] as const) {
        if (!code) continue;
        const warehouse = await prisma.masterDataItem.findFirst({ where: { type: "WAREHOUSE", code, branch: branchCode } });
        if (!warehouse) businessError(`Kho ${label} (${code}) không thuộc cửa hàng ${branchCode}.`);
      }
      if (dateTo.getTime() < dateFrom.getTime()) businessError("Khoảng ngày rã không hợp lệ (từ ngày sau đến ngày trước)");
      // Rã TỚI GIỜ của ngày cuối (kiểm kê chốt theo giờ, khách chốt 28/09/2026): 1–23 giờ Việt Nam,
      // chỉ lấy doanh thu có giờ bán nhỏ hơn. Trống = cả ngày.
      const timeToText = cleanText(body.timeTo);
      const timeTo = timeToText === "" ? null : Number(timeToText.split(":")[0]);
      if (timeTo !== null && !(Number.isInteger(timeTo) && timeTo >= 1 && timeTo <= 23)) businessError("Giờ rã tới phải là giờ tròn từ 01:00 đến 23:00");
      if (await isPeriodLocked(explosionPostingDate(dateTo, timeTo), branchCode)) businessError("Kỳ kế toán đã khóa");

      /**
       * RÃ LẠI (khách chốt 27/09/2026: "user muốn chỉnh thì cứ chạy, trừ khi đã khoá kỳ"): khoảng
       * ngày chọn có dòng doanh thu ĐÃ RÃ thì lần bấm đầu trả 409 kèm danh sách lần rã để xác
       * nhận; bấm đồng ý (confirmRerun) thì gỡ các lần rã đó rồi rã lại ĐÚNG các dòng của chúng
       * với kho đang chọn, sau đó rã tiếp phần còn chờ — cùng một transaction. Trước đây nút Rã
       * chỉ nhận dòng PENDING nên ngày đã rã không làm lại được, còn nút hoàn tác chỉ hiện 6 lần
       * rã mới nhất.
       */
      const rangeEnd = new Date(dateTo);
      rangeEnd.setHours(23, 59, 59, 999);
      const postedStatuses = await prisma.revenueImportRow.findMany({
        where: { branchCode, deletedAt: null, saleDate: { gte: dateFrom, lte: rangeEnd }, inventoryStatus: { startsWith: "POSTED:RA-" } },
        distinct: ["inventoryStatus"],
        select: { inventoryStatus: true },
      });
      // Điều chuyển / kiểm kê trong khoảng ngày đã rã cũng kéo lần rã của chúng vào rã lại.
      const [postedTransfers, postedStocktakes] = await Promise.all([
        prisma.inventoryTransaction.findMany({
          where: { branchCode, deletedAt: null, transactionType: { in: EXPLOSION_ISSUE_TYPES }, transactionDate: { gte: dateFrom, lte: rangeEnd }, explosionStatus: { startsWith: "POSTED:RA-" } },
          distinct: ["explosionStatus"],
          select: { explosionStatus: true },
        }),
        prisma.stocktakeSession.findMany({
          where: { branchCode, deletedAt: null, stocktakeDate: { gte: dateFrom, lte: rangeEnd }, explosionStatus: { startsWith: "POSTED:RA-" } },
          distinct: ["explosionStatus"],
          select: { explosionStatus: true },
        }),
      ]);
      /**
       * "Chỉ rã phần còn chờ" (khách 20/10/2026: rã 26/08 tới 15h, lần sau chọn lại 26/08 để rã nốt phần
       * sau 15h thì bị hỏi rã lại cả lần trước): giữ nguyên các lần rã cũ, chỉ rã dòng / phiếu còn PENDING.
       */
      const onlyPending = body.onlyPending === true;
      const rerunCodes = onlyPending ? [] : [...new Set([
        ...postedStatuses.map((row) => (row.inventoryStatus || "").slice("POSTED:".length)),
        ...[...postedTransfers, ...postedStocktakes].map((row) => explodedRunOf(row.explosionStatus) || ""),
      ].filter(Boolean))];
      const rerunRuns: AffectedExplosionRun[] = [];
      for (const runCode of rerunCodes) {
        // Ngày chứng từ của lần rã = ngày MUỘN nhất trên phiếu (phiếu điều chuyển / kiểm kê của
        // lần rã mang ngày riêng của chúng, sớm hơn ngày cuối khoảng rã).
        const doc = await prisma.inventoryTransaction.findFirst({
          where: { referenceType: "PRODUCTION", referenceCode: runCode, deletedAt: null },
          select: { branchCode: true, transactionDate: true },
          orderBy: { transactionDate: "desc" },
        });
        rerunRuns.push({ runCode, branchCode: doc?.branchCode || branchCode, date: doc?.transactionDate || dateTo, productCodes: [] });
      }
      for (const run of rerunRuns) {
        if (await isPeriodLocked(run.date, run.branchCode)) {
          businessError(`Lần rã ${run.runCode} (ngày ${run.date.toISOString().slice(0, 10)}) nằm trong kỳ kế toán đã khoá nên không rã lại được. Mở khoá kỳ trước.`);
        }
      }
      if (rerunRuns.length > 0 && body.confirmRerun !== true) {
        const rowCounts = await prisma.revenueImportRow.groupBy({
          by: ["inventoryStatus"],
          where: { inventoryStatus: { in: rerunCodes.map((code) => `POSTED:${code}`) }, deletedAt: null },
          _count: { _all: true },
        });
        const statuses = rerunCodes.map((code) => `POSTED:${code}`);
        const [transferCounts, stocktakeCounts] = await Promise.all([
          prisma.inventoryTransaction.groupBy({ by: ["explosionStatus"], where: { explosionStatus: { in: statuses }, deletedAt: null }, _count: { _all: true } }),
          prisma.stocktakeSession.groupBy({ by: ["explosionStatus"], where: { explosionStatus: { in: statuses }, deletedAt: null }, _count: { _all: true } }),
        ]);
        return NextResponse.json({
          needsRerunConfirm: true,
          runs: rerunRuns.map((run) => ({
            runCode: run.runCode,
            date: run.date,
            revenueRows: rowCounts.find((row) => row.inventoryStatus === `POSTED:${run.runCode}`)?._count._all || 0,
            transfers: transferCounts.find((row) => row.explosionStatus === `POSTED:${run.runCode}`)?._count._all || 0,
            stocktakes: stocktakeCounts.find((row) => row.explosionStatus === `POSTED:${run.runCode}`)?._count._all || 0,
          })),
        }, { status: 409 });
      }

      const { outcome, reruns } = await prisma.$transaction(async (tx) => {
        const rerunResults = rerunRuns.length > 0
          ? await rerunExplosions(tx, rerunRuns, auth.session.name, {
            overrideSettings: (_run, original) => ({ ...original, warehouseCode, toWarehouseCode, kitchenWarehouseCode, barWarehouseCode }),
            note: (run) => `rã lại ${run.runCode} theo yêu cầu`,
          })
          : [];
        // Rã lại xong, dòng còn chờ trong khoảng ngày (nếu có) rã thành một lần mới như thường.
        const fresh = await executeExplosion(tx, {
          branchCode, warehouseCode, toWarehouseCode, kitchenWarehouseCode, barWarehouseCode,
          dateFrom, dateTo, timeTo, note: cleanText(body.note), createdBy: auth.session.name,
        });
        return { outcome: fresh, reruns: rerunResults };
      }, { timeout: 10 * 60 * 1000, maxWait: 30000 });

      for (const rerun of reruns) {
        if (!rerun.newRunCode) continue;
        await writeAuditLog({
          session: auth.session, module: menuHref, action: "EXPLODE_PRODUCTION",
          entityType: "InventoryTransaction", entityCode: rerun.newRunCode, branchCode: rerun.branchCode,
          metadata: { ...rerun.settings, dateTo: rerun.date, rerunOf: rerun.oldRunCode, reason: "Rã lại theo yêu cầu", documents: rerun.documents },
        });
      }
      const rerunSummary = reruns.map((rerun) => ({ oldRunCode: rerun.oldRunCode, newRunCode: rerun.newRunCode }));
      // Rã xong (kể cả rã lại): chênh lệch các phiếu kiểm kê chưa chốt của cửa hàng đi theo sổ mới.
      await resyncStocktakesAfterChange({ branchCode }, auth.session.name);
      const cogsRepost = await repostCogsForReruns(
        reruns,
        outcome.kind === "POSTED" ? outcome.documents.map((doc) => ({ date: doc.transactionDate, branchCode: doc.branchCode })) : [],
        auth.session.name,
      );
      if (outcome.kind === "EMPTY") {
        if (reruns.length > 0) {
          return NextResponse.json({ reruns: rerunSummary, runCode: null, documentCount: reruns.reduce((sum, rerun) => sum + rerun.documents.length, 0), cogsRepost });
        }
        if (outcome.comboWarnings.length > 0) businessError(outcome.comboWarnings.join(" "));
        businessError(timeTo === null
          ? "Không có dòng doanh thu, phiếu điều chuyển hay kiểm kê bán thành phẩm nào đang chờ rã trong khoảng ngày đã chọn."
          : `Không có dòng doanh thu nào bán trước ${String(timeTo).padStart(2, "0")}:00 đang chờ rã. Rã tới giờ chỉ lấy được dòng có giờ bán — file POS chỉ ghi ngày thì phải rã cả ngày.`);
      }
      // Dòng không theo dõi tồn kho đã được thả khỏi hàng chờ (transaction trên đã commit) —
      // báo lỗi sau khi commit để lần bấm sau không gặp lại chúng.
      if (outcome.kind === "ALL_SKIPPED" && reruns.length > 0) {
        return NextResponse.json({ reruns: rerunSummary, runCode: null, documentCount: reruns.reduce((sum, rerun) => sum + rerun.documents.length, 0), cogsRepost });
      }
      if (outcome.kind === "ALL_SKIPPED") {
        businessError(`Cả ${outcome.skippedRows} dòng doanh thu trong khoảng ngày này đều thuộc nhóm doanh thu không theo dõi tồn kho — đã bỏ khỏi hàng chờ, không có gì để rã.`);
      }
      const { plan, stockUsed, negativeItems, zeroCostItems, undecidedProducts, sources, keptPriceTransfers, comboWarnings } = outcome;

      await writeAuditLog({
        session: auth.session, module: menuHref, action: "EXPLODE_PRODUCTION",
        entityType: "InventoryTransaction", entityCode: outcome.runCode, branchCode,
        metadata: {
          dateFrom, dateTo, timeTo, postedAt: outcome.postedAt, ...outcome.warehouses,
          revenueRows: outcome.revenueRows,
          skippedRows: outcome.skippedRows,
          sources: sources.map((source) => source.code),
          keptPriceTransfers,
          undecidedProducts,
          comboWarnings,
          negativeItems,
          zeroCostItems,
          productions: plan.productions.map((step) => ({ productCode: step.productCode, quantityBase: step.quantityBase })),
          stockUsed,
          documents: outcome.documents.map((doc) => doc.code),
        },
      });
      return NextResponse.json({
        reruns: rerunSummary,
        runCode: outcome.runCode,
        postedAt: outcome.postedAt,
        // Rã tới giờ: dòng doanh thu ngày cuối không có giờ bán nên còn nằm ở hàng chờ.
        unsplitRows: outcome.unsplitRows,
        documentCount: outcome.documents.length,
        revenueRows: outcome.revenueRows,
        skippedRows: outcome.skippedRows,
        transferCount: sources.filter((source) => source.kind === "TRANSFER").length,
        issueCount: sources.filter((source) => source.kind === "ISSUE").length,
        stocktakeCount: sources.filter((source) => source.kind === "STOCKTAKE" || source.kind === "STOCKTAKE_BATCH").length,
        keptPriceTransfers,
        // Số món phải dùng kho mặc định vì không suy được bếp/bar — để màn hình nhắc người dùng
        // gán Nhóm doanh thu cho những mã này.
        undecidedCount: undecidedProducts.length,
        undecidedProducts: undecidedProducts.slice(0, 20),
        comboWarnings,
        // Hệ quả của luật xuất âm, để màn hình nhắc người dùng đi khai tồn/giá cho các mã này.
        negativeCount: negativeItems.length,
        negativeItems: negativeItems.slice(0, 20),
        zeroCostCount: zeroCostItems.length,
        zeroCostItems: zeroCostItems.slice(0, 20),
        productions: plan.productions.map((step) => ({ productCode: step.productCode, quantityBase: step.quantityBase, batchQuantity: step.batchQuantity })),
        directSales: plan.directSales,
        // Phần lấy từ tồn thay vì chế biến mới (lấy tồn trước, chế biến phần thiếu).
        stockUsed,
        documents: outcome.documents,
        cogsRepost,
      }, { status: 201 });
    }

    // Nút "Tính giá vốn & giá thành" (RUN_COSTING) đã thay bằng Tính giá vốn bình quân cả tháng
    // (/api/inventory/monthly-cost, 13/10/2026): nút cũ ghi đè giá bình quân bán thành phẩm của kho
    // bằng giá định lượng, làm hàng điều chuyển vào kho bị xuất lệch giá với giá nhận.

    /**
     * Hoàn tác nguyên một lần rã nguyên liệu: hoàn kho + xoá mềm mọi phiếu của lần rã
     * (mã RA-...), trả các dòng doanh thu về trạng thái chờ rã. Phiếu của lần rã bị chặn
     * xoá lẻ (referenceType PRODUCTION) nên đây là đường lùi duy nhất — và an toàn vì đi
     * theo đúng cụm.
     */
    /**
     * Hoàn tác một lần sinh phiếu kho theo cặp: rã nguyên liệu (RA-...) và chế biến bán thành
     * phẩm (CB-...) đều đẻ ra một chùm phiếu PRODUCTION dùng chung `referenceCode`, nên hoàn
     * tác y hệt nhau — hoàn kho từng dòng rồi xoá cả chùm. Chế biến trước đây không có đường
     * lùi: lập nhầm số mẻ là nguyên liệu đã trừ khỏi kho mà không gỡ lại được.
     */
    if (action === "REVERT_EXPLOSION" || action === "REVERT_PRODUCTION") {
      const runCode = (cleanText(body.runCode) || cleanText(body.referenceCode)).toUpperCase();
      if (!runCode) businessError(action === "REVERT_PRODUCTION" ? "Thiếu mã lệnh chế biến (CB-...)" : "Thiếu mã lần rã (RA-...)");
      const { documents, branchCode: revertedBranch } = await revertExplosionRun(auth.session, runCode, action);
      const resyncedStocktakes = await resyncStocktakesAfterChange({ branchCode: revertedBranch }, auth.session.name);
      // Phiếu của lần rã / chế biến vừa hoàn tác thành mồ côi trên sổ: ghi lại giá vốn kỳ đó để dọn.
      // Chế biến (CB-) chỉ có phiếu sản xuất, không phải phiếu giá vốn — không cần ghi lại.
      const cogsRepost = action === "REVERT_EXPLOSION"
        ? await repostInventoryCogs(documents.map((doc) => ({ date: doc.transactionDate, branchCode: doc.branchCode })), auth.session.name)
        : [];
      return NextResponse.json({ runCode, revertedDocuments: documents.length, cogsRepost, resyncedStocktakes });
    }

    /**
     * Hoàn tác rã BOM theo khoảng ngày (khách 16/10/2026: import doanh thu sai đã rã, muốn huỷ để đẩy lại):
     * mọi lần rã có doanh thu / điều chuyển / kiểm kê / phiếu rã trong khoảng ngày của cửa hàng. Lần bấm
     * đầu (không confirm) chỉ trả danh sách để xác nhận — một lần rã trải ra ngoài khoảng ngày vẫn bị hoàn
     * tác cả lần. Xác nhận thì hoàn tác từ lần mới nhất về lần cũ; lần nào bị chặn thì dừng và báo.
     */
    if (action === "REVERT_EXPLOSION_RANGE") {
      const branchCode = cleanText(body.branchCode);
      if (!branchCode || branchCode === "ALL") businessError("Chọn cửa hàng cần hoàn tác rã");
      assertBranchAccess(auth.session, branchCode);
      const dateFrom = toDate(body.dateFrom);
      const dateTo = toDate(body.dateTo || body.dateFrom);
      if (dateTo.getTime() < dateFrom.getTime()) businessError("Khoảng ngày không hợp lệ (từ ngày sau đến ngày trước)");
      const rangeEnd = new Date(dateTo);
      rangeEnd.setHours(23, 59, 59, 999);
      const [revenueStatuses, transfers, stocktakes, docs] = await Promise.all([
        prisma.revenueImportRow.findMany({
          where: { branchCode, deletedAt: null, saleDate: { gte: dateFrom, lte: rangeEnd }, inventoryStatus: { startsWith: "POSTED:RA-" } },
          distinct: ["inventoryStatus"], select: { inventoryStatus: true },
        }),
        prisma.inventoryTransaction.findMany({
          where: { branchCode, deletedAt: null, transactionType: { in: EXPLOSION_ISSUE_TYPES }, transactionDate: { gte: dateFrom, lte: rangeEnd }, explosionStatus: { startsWith: "POSTED:RA-" } },
          distinct: ["explosionStatus"], select: { explosionStatus: true },
        }),
        prisma.stocktakeSession.findMany({
          where: { branchCode, deletedAt: null, stocktakeDate: { gte: dateFrom, lte: rangeEnd }, explosionStatus: { startsWith: "POSTED:RA-" } },
          distinct: ["explosionStatus"], select: { explosionStatus: true },
        }),
        prisma.inventoryTransaction.findMany({
          where: { branchCode, deletedAt: null, referenceType: "PRODUCTION", referenceCode: { startsWith: "RA-" }, transactionDate: { gte: dateFrom, lte: rangeEnd } },
          distinct: ["referenceCode"], select: { referenceCode: true },
        }),
      ]);
      const runCodes = [...new Set([
        ...revenueStatuses.map((row) => (row.inventoryStatus || "").slice("POSTED:".length)),
        ...[...transfers, ...stocktakes].map((row) => explodedRunOf(row.explosionStatus) || ""),
        ...docs.map((row) => row.referenceCode || ""),
      ].filter(Boolean))];
      const runs = [];
      for (const runCode of runCodes) {
        const [docAgg, rowAgg, lastDoc] = await Promise.all([
          prisma.inventoryTransaction.aggregate({
            where: { referenceType: "PRODUCTION", referenceCode: runCode, deletedAt: null },
            _count: { _all: true }, _min: { transactionDate: true }, _max: { transactionDate: true, createdAt: true },
          }),
          prisma.revenueImportRow.aggregate({
            where: { inventoryStatus: `POSTED:${runCode}`, deletedAt: null },
            _count: { _all: true }, _min: { saleDate: true }, _max: { saleDate: true },
          }),
          prisma.inventoryTransaction.findFirst({ where: { referenceType: "PRODUCTION", referenceCode: runCode, deletedAt: null }, select: { createdBy: true }, orderBy: { createdAt: "desc" } }),
        ]);
        const from = rowAgg._min.saleDate || docAgg._min.transactionDate;
        const to = rowAgg._max.saleDate || docAgg._max.transactionDate;
        runs.push({
          runCode, documents: docAgg._count._all, revenueRows: rowAgg._count._all, from, to,
          createdAt: docAgg._max.createdAt, createdBy: lastDoc?.createdBy || null,
          outsideRange: !!(from && to && (from.getTime() < dateFrom.getTime() || to.getTime() > rangeEnd.getTime())),
        });
      }
      runs.sort((a, b) => (b.createdAt?.getTime() || 0) - (a.createdAt?.getTime() || 0));
      if (body.confirm !== true) return NextResponse.json({ runs });
      const reverted: string[] = [];
      const touched: { date: Date; branchCode: string }[] = [];
      let stoppedAt: { runCode: string; error: string } | null = null;
      for (const run of runs) {
        try {
          const { documents } = await revertExplosionRun(auth.session, run.runCode, "REVERT_EXPLOSION");
          reverted.push(run.runCode);
          touched.push(...documents.map((doc) => ({ date: doc.transactionDate, branchCode: doc.branchCode })));
        } catch (error) {
          stoppedAt = { runCode: run.runCode, error: (error instanceof Error ? error.message : String(error)).replace(/^BUSINESS:/, "") };
          break;
        }
      }
      if (reverted.length > 0) await resyncStocktakesAfterChange({ branchCode }, auth.session.name);
      const cogsRepost = touched.length > 0 ? await repostInventoryCogs(touched, auth.session.name) : [];
      return NextResponse.json({ reverted, remaining: runs.length - reverted.length, stoppedAt, cogsRepost });
    }

    /**
     * Điều chuyển kho — tab riêng. Cùng nhà hàng: chỉ cộng trừ tồn giữa hai kho.
     * Khác nhà hàng: sinh cặp công nợ nội bộ phải thu/phải trả theo trị giá xuất kho.
     * Không cho điều chuyển nhóm FINISHED (postStockTransfer chặn tầng cuối).
     */
    /**
     * Lập phiếu điều chuyển = GỬI CHỜ DUYỆT (khách chốt 03/10/2026). Từ 26/10/2026 trừ kho xuất NGAY
     * theo ngày giờ lên phiếu (hàng sang kho "Hàng đi đường"); nhà hàng nhận Duyệt mới cộng kho nhận
     * và sinh công nợ nội bộ (APPROVE_TRANSFER_REQUEST). Bên chuyển chỉ cần quyền kho xuất.
     */
    if (action === "TRANSFER_STOCK") {
      const branchCode = cleanText(body.branchCode);
      const warehouseCode = cleanText(body.warehouseCode);
      const toWarehouseCode = cleanText(body.toWarehouseCode);
      const requestDate = toDate(body.transactionDate);
      if (!branchCode || !warehouseCode || !toWarehouseCode) businessError("Điều chuyển cần cửa hàng, kho xuất và kho nhận");
      if (warehouseCode === toWarehouseCode) businessError("Kho xuất và kho nhận không được trùng nhau");
      assertBranchAccess(auth.session, branchCode);
      assertWarehouseAccess(auth.session, warehouseCode, "Kho xuất");
      const [sourceWarehouse, destinationWarehouse] = await Promise.all([
        prisma.masterDataItem.findFirst({ where: { type: "WAREHOUSE", code: warehouseCode, branch: branchCode } }),
        prisma.masterDataItem.findFirst({ where: { type: "WAREHOUSE", code: toWarehouseCode, status: "ACTIVE" } }),
      ]);
      if (!sourceWarehouse) businessError(`Kho ${warehouseCode} không thuộc cửa hàng ${branchCode}.`);
      if (!destinationWarehouse) businessError(`Kho nhận ${toWarehouseCode} không tồn tại hoặc ngưng hoạt động`);
      await assertTransferDestination(warehouseCode, toWarehouseCode);
      const toBranchCode = (destinationWarehouse?.branch || branchCode).toUpperCase();
      const inputLines = linesFrom(body.lines);
      if (inputLines.length === 0) businessError("Cần ít nhất một dòng hàng điều chuyển");
      if (await isPeriodLocked(requestDate, branchCode)) businessError("Kỳ kế toán của cửa hàng chuyển đã khóa");
      // Điều chuyển không còn chụp ảnh (khách 30/11/2026 bỏ — vận hành không theo kịp); ảnh cũ vẫn giữ.

      const requestedCode = cleanText(body.code);
      if (requestedCode && await findDeletedByUnique("InventoryTransaction", { code: requestedCode })) {
        businessError(duplicatedInTrashMessage(requestedCode, "Phiếu điều chuyển kho"));
      }
      const created = await prisma.$transaction(async (tx) => {
        const lines = await buildTransferRequestLines(tx, inputLines);
        const code = requestedCode || await nextStockDocCode(tx, "DCK", requestDate, branchCode);
        const request = await tx.inventoryTransferRequest.create({
          data: {
            code,
            status: TRANSFER_PENDING,
            requestDate,
            branchCode: branchCode.toUpperCase(),
            warehouseCode,
            toBranchCode,
            toWarehouseCode,
            referenceCode: cleanText(body.referenceCode) || null,
            note: cleanText(body.note) || null,
            lines,
            createdBy: auth.session.name,
          },
        });
        // Trừ kho xuất ngay — phiếu chuyển đi sang kho "Hàng đi đường" (khách 26/10/2026).
        return dispatchTransferRequest(tx, request.id);
      }, { timeout: 60000 });
      await resyncStocktakesAfterChange({ branchCode, from: requestDate }, auth.session.name);
      await writeAuditLog({
        session: auth.session, module: menuHref, action: "REQUEST_TRANSFER",
        entityType: "InventoryTransferRequest", entityId: created.id, entityCode: created.code, branchCode,
        metadata: { toBranchCode, warehouseCode, toWarehouseCode, lineCount: inputLines.length },
      });
      return NextResponse.json({ request: created }, { status: 201 });
    }

    /**
     * Cập nhật LOẠI HỦY cho nhiều phiếu hủy một lúc (khách yêu cầu 03/10/2026). Loại hủy chỉ là
     * nhãn báo cáo (subType), không đụng tồn kho / giá vốn; phiếu thuộc kỳ đã khoá thì bỏ qua.
     */
    if (action === "BULK_SET_WASTE_SUBTYPE") {
      const ids = Array.isArray(body.ids) ? (body.ids as unknown[]).map((id) => cleanText(id)).filter(Boolean) : [];
      if (ids.length === 0) businessError("Chưa chọn phiếu hủy nào");
      const subType = normalizeWasteSubType(body.subType);
      if (subType && !isWasteSubType(subType)) businessError(`Loại hủy [${subType}] không hợp lệ`);
      const documents = await prisma.inventoryTransaction.findMany({
        where: { id: { in: ids }, transactionType: "XUAT_HUY", deletedAt: null },
        select: { id: true, code: true, branchCode: true, warehouseCode: true, transactionDate: true },
      });
      const locked: string[] = [];
      const updatable: string[] = [];
      for (const document of documents) {
        assertBranchAccess(auth.session, document.branchCode);
        assertWarehouseAccess(auth.session, document.warehouseCode);
        if (await isPeriodLocked(document.transactionDate, document.branchCode)) locked.push(document.code);
        else updatable.push(document.id);
      }
      const result = updatable.length > 0
        ? await prisma.inventoryTransaction.updateMany({ where: { id: { in: updatable } }, data: { subType } })
        : { count: 0 };
      await writeAuditLog({
        session: auth.session, module: menuHref, action: "BULK_SET_WASTE_SUBTYPE",
        entityType: "InventoryTransaction", entityId: updatable.join(",").slice(0, 190), entityCode: `${result.count} phiếu hủy`,
        metadata: { subType, updated: result.count, locked, missing: ids.length - documents.length },
      });
      return NextResponse.json({ updated: result.count, locked, missing: ids.length - documents.length });
    }

    // Bên chuyển sửa phiếu chưa duyệt / bị trả lại rồi gửi lại (về Chờ duyệt).
    if (action === "UPDATE_TRANSFER_REQUEST") {
      const current = await prisma.inventoryTransferRequest.findUnique({ where: { id: cleanText(body.id) } });
      if (!current) businessError("Không tìm thấy phiếu điều chuyển chờ duyệt");
      if (!canSendTransfer(auth.session, current)) businessError("Chỉ nhà hàng / kho chuyển hàng được sửa phiếu này");
      if (current.status === TRANSFER_APPROVED) businessError(`Phiếu ${current.code} đã được duyệt nhận — sửa ở danh sách phiếu điều chuyển`);
      const inputLines = linesFrom(body.lines);
      if (body.lines !== undefined && inputLines.length === 0) businessError("Phiếu phải còn ít nhất một dòng hàng — muốn bỏ hết thì Huỷ phiếu");
      const nextRequestDate = body.transactionDate ? toDate(body.transactionDate) : current.requestDate;
      if (await isPeriodLocked(nextRequestDate, current.branchCode)) businessError("Kỳ kế toán của cửa hàng chuyển đã khóa");
      const updated = await prisma.$transaction(async (tx) => {
        // Gửi lại = đảo phiếu chuyển đi cũ (nếu còn) rồi ghi phiếu chuyển đi mới theo số / ngày giờ mới.
        await undoTransferDispatch(tx, current, auth.session.name);
        await tx.inventoryTransferRequest.update({
          where: { id: current.id },
          data: {
            status: TRANSFER_PENDING,
            requestDate: nextRequestDate,
            referenceCode: body.referenceCode !== undefined ? cleanText(body.referenceCode) || null : current.referenceCode,
            note: body.note !== undefined ? cleanText(body.note) || null : current.note,
            ...(inputLines.length > 0 ? { lines: await buildTransferRequestLines(tx, inputLines) } : {}),
            returnedBy: null,
            returnedAt: null,
            returnedReason: null,
          },
        });
        return dispatchTransferRequest(tx, current.id);
      }, { timeout: 60000 });
      await resyncStocktakesAfterChange({ branchCode: current.branchCode, from: current.requestDate < nextRequestDate ? current.requestDate : nextRequestDate }, auth.session.name);
      await writeAuditLog({ session: auth.session, module: menuHref, action: "UPDATE_TRANSFER_REQUEST", entityType: "InventoryTransferRequest", entityId: updated.id, entityCode: updated.code, branchCode: updated.branchCode });
      return NextResponse.json({ request: updated });
    }

    // Bên chuyển huỷ phiếu chưa duyệt (xoá mềm, không đụng kho).
    if (action === "CANCEL_TRANSFER_REQUEST") {
      const current = await prisma.inventoryTransferRequest.findUnique({ where: { id: cleanText(body.id) } });
      if (!current) businessError("Không tìm thấy phiếu điều chuyển chờ duyệt");
      if (!canSendTransfer(auth.session, current)) businessError("Chỉ nhà hàng / kho chuyển hàng được huỷ phiếu này");
      if (current.status === TRANSFER_APPROVED) businessError(`Phiếu ${current.code} đã được duyệt nhận — xoá ở danh sách phiếu điều chuyển`);
      await prisma.$transaction(async (tx) => {
        // Huỷ: hàng trên phiếu chuyển đi quay về kho xuất.
        await undoTransferDispatch(tx, current, auth.session.name);
        await tx.inventoryTransferRequest.update({ where: { id: current.id }, data: { deletedAt: new Date(), deletedBy: auth.session.name } });
      }, { timeout: 60000 });
      if (current.dispatchTransactionId) await resyncStocktakesAfterChange({ branchCode: current.branchCode, from: current.requestDate }, auth.session.name);
      await writeAuditLog({ session: auth.session, module: menuHref, action: "CANCEL_TRANSFER_REQUEST", entityType: "InventoryTransferRequest", entityId: current.id, entityCode: current.code, branchCode: current.branchCode });
      return NextResponse.json({ ok: true });
    }

    // Bên nhận trả lại phiếu kèm lý do (hàng chưa tới, sai hàng...) — bên chuyển sửa rồi gửi lại.
    if (action === "RETURN_TRANSFER_REQUEST") {
      const current = await prisma.inventoryTransferRequest.findUnique({ where: { id: cleanText(body.id) } });
      if (!current) businessError("Không tìm thấy phiếu điều chuyển chờ duyệt");
      if (!canReceiveTransfer(auth.session, current)) businessError("Chỉ nhà hàng / kho nhận hàng được trả lại phiếu này");
      if (current.status !== TRANSFER_PENDING) businessError(`Phiếu ${current.code} không ở trạng thái chờ duyệt`);
      const reason = cleanText(body.reason);
      if (!reason) businessError("Nhập lý do trả lại để bên chuyển biết cần sửa gì");
      const updated = await prisma.$transaction(async (tx) => {
        // Trả lại: hàng về kho xuất (đảo phiếu chuyển đi); bên chuyển sửa & gửi lại thì trừ lại theo số mới.
        await undoTransferDispatch(tx, current, auth.session.name);
        return tx.inventoryTransferRequest.update({
          where: { id: current.id },
          data: { status: TRANSFER_RETURNED, returnedBy: auth.session.name, returnedAt: new Date(), returnedReason: reason },
        });
      }, { timeout: 60000 });
      if (current.dispatchTransactionId) await resyncStocktakesAfterChange({ branchCode: current.branchCode, from: current.requestDate }, auth.session.name);
      await writeAuditLog({ session: auth.session, module: menuHref, action: "RETURN_TRANSFER_REQUEST", entityType: "InventoryTransferRequest", entityId: updated.id, entityCode: updated.code, branchCode: updated.toBranchCode, metadata: { reason } });
      return NextResponse.json({ request: updated });
    }

    // Bên nhận duyệt: ghi phiếu kho theo số thực nhận + ngày nhận.
    if (action === "APPROVE_TRANSFER_REQUEST") {
      const current = await prisma.inventoryTransferRequest.findUnique({ where: { id: cleanText(body.id) } });
      if (!current) businessError("Không tìm thấy phiếu điều chuyển chờ duyệt");
      if (!canReceiveTransfer(auth.session, current)) businessError("Chỉ nhà hàng / kho nhận hàng được duyệt phiếu này");
      const receivedDate = toDate(body.receivedDate);
      for (const branch of new Set([current.branchCode, current.toBranchCode])) {
        if (await isPeriodLocked(receivedDate, branch)) businessError(`Kỳ kế toán của cửa hàng ${branch} đã khóa`);
      }
      // Nhận đúng số bên chuyển gửi (khách 26/10/2026): sai số thì Trả lại để bên chuyển sửa.
      const result = await prisma.$transaction(
        (tx) => approveTransferRequest(tx, { id: current.id, receivedDate, approvedBy: auth.session.name }),
        { timeout: 60000 },
      );
      await resyncStocktakesAfterChange({ branchCode: current.toBranchCode, from: receivedDate }, auth.session.name);
      await writeAuditLog({
        session: auth.session, module: menuHref, action: "APPROVE_TRANSFER_REQUEST",
        entityType: "InventoryTransaction", entityId: result.transaction.id, entityCode: result.transaction.code, branchCode: current.toBranchCode,
        metadata: { fromBranchCode: current.branchCode, warehouseCode: current.warehouseCode, toWarehouseCode: current.toWarehouseCode, receivable: result.receivable?.code, payable: result.payable?.code },
      });
      return NextResponse.json(result);
    }

    const transactionType = normalizeStockTransactionType(action === "RECORD_WASTE" ? "XUAT_HUY" : body.transactionType);
    const transactionDate = toDate(body.transactionDate);
    const branchCode = cleanText(body.branchCode);
    const warehouseCode = cleanText(body.warehouseCode);
    const toWarehouseCode = cleanText(body.toWarehouseCode);
    if (!branchCode || !warehouseCode) businessError("Cửa hàng và kho là bắt buộc");
    assertBranchAccess(auth.session, branchCode);
    assertWarehouseAccess(auth.session, warehouseCode);

    // Validate that the warehouse belongs to the branch
    const warehouse = await prisma.masterDataItem.findFirst({
      where: { type: "WAREHOUSE", code: warehouseCode, branch: branchCode }
    });
    if (!warehouse) {
      businessError(`Kho ${warehouseCode} không thuộc chi nhánh ${branchCode}.`);
    }
    let destinationBranchCode: string | null = null;
    if (transactionType === "DIEU_CHUYEN") {
      const destinationWarehouse = await prisma.masterDataItem.findFirst({
        where: { type: "WAREHOUSE", code: toWarehouseCode, status: "ACTIVE" }
      });
      if (!destinationWarehouse) businessError(`Kho nhận ${toWarehouseCode} không tồn tại hoặc ngưng hoạt động`);
      if (destinationWarehouse?.branch) assertBranchAccess(auth.session, destinationWarehouse.branch);
      await assertTransferDestination(warehouseCode, toWarehouseCode);
      // Điều chuyển liên nhà hàng giờ được hỗ trợ chính thức: phiếu nhớ cửa hàng nhận
      // (toBranchCode) và postStockTransfer sinh cặp công nợ nội bộ, nên báo cáo hai bên
      // đều giải thích được tồn tăng/giảm.
      destinationBranchCode = (destinationWarehouse?.branch || branchCode).toUpperCase();
    }

    if (await isPeriodLocked(transactionDate, branchCode)) businessError("Kỳ kế toán đã khóa");
    if (destinationBranchCode && destinationBranchCode !== branchCode.toUpperCase() && await isPeriodLocked(transactionDate, destinationBranchCode)) {
      businessError(`Kỳ kế toán của cửa hàng nhận ${destinationBranchCode} đã khóa`);
    }

    // Loại hủy bắt buộc khi hủy hàng từ tab Hủy hàng; phiếu XUAT_HUY khác (import cũ) thì tuỳ chọn.
    let wasteSubType: string | null = null;
    if (transactionType === "XUAT_HUY") {
      wasteSubType = normalizeWasteSubType(body.wasteType ?? body.subType);
      if (wasteSubType && !isWasteSubType(wasteSubType)) {
        businessError("Loại hủy không hợp lệ. Chọn: Hết hạn sử dụng hoặc Không đảm bảo chất lượng.");
      }
      if (action === "RECORD_WASTE" && !wasteSubType) {
        businessError("Chọn loại hủy: Hết hạn sử dụng hoặc Không đảm bảo chất lượng.");
      }
    }

    let inputLines = linesFrom(body.lines);
    if (action === "RECORD_WASTE" && cleanText(body.recipeId)) {
      // Hủy theo món: rã định lượng của món ra nguyên liệu (kể cả hệ số quy đổi ĐVT).
      const recipe = await prisma.recipe.findUnique({ where: { id: cleanText(body.recipeId) }, include: { lines: true } });
      if (!recipe) businessError("Không tìm thấy định lượng món hủy");
      if (!branchInScopeOrShared(auth.session, recipe.branchCode)) businessError("Định lượng món hủy thuộc cửa hàng khác");
      const productQuantity = toNumber(body.productQuantity);
      if (productQuantity <= 0) businessError("Số lượng món hủy phải lớn hơn 0");
      const outputRate = recipe && recipe.outputConversionRate > 0 ? recipe.outputConversionRate : 1;
      const batches = productQuantity / outputRate;
      inputLines = (recipe?.lines || []).map((line) => {
        const quantity = line.quantity * (line.conversionRate || 1) * (1 + line.wasteRate / 100) * batches;
        return {
          sourceLineId: null,
          itemId: line.itemId,
          itemCode: "",
          // Hủy hàng không có thuế đầu vào: khai rõ để cùng kiểu với dòng người dùng gửi lên.
          vatAmount: undefined,
          quantity,
          inputQuantity: quantity,
          unitCode: "",
          inputUnitCode: "",
          unitCost: 0,
          inputUnitCost: 0,
          // Huy hang la phieu XUAT: khong co hoa don dau vao nen khong co thue GTGT.
          vatRate: null,
          discountRate: "",
          discountAmount: "",
          note: "",
          wasteRate: 0,
          conversionRate: 1,
        };
      });
    }
    if (inputLines.length === 0) businessError("Cần ít nhất một dòng nguyên liệu");
    // Phiếu hủy hàng bắt buộc có ảnh (khách 28/11/2026); điều chuyển đã bỏ ảnh (30/11); file import không qua đây.
    const docImages = transactionType === "XUAT_HUY"
      ? requireDocImages(body.images, "Phiếu hủy hàng")
      : transactionType === "DIEU_CHUYEN" ? [] : parseDocImages(body.images);

    const allocationMonths = allocationMonthsFrom(body.allocationMonths);
    const requestedTransactionCode = cleanText(body.code);
    if (requestedTransactionCode && await findDeletedByUnique("InventoryTransaction", { code: requestedTransactionCode })) {
      businessError(duplicatedInTrashMessage(requestedTransactionCode, "Phiếu nhập/xuất kho"));
    }

    // NCC / đối tác của phiếu. Chỉ nhận mã có trong danh mục để cột "Tên NCC" và bộ lọc
    // đối tác trên màn Nhập/Xuất kho không bao giờ hiện mã lạ không tra được tên.
    const stockPartnerCode = cleanText(body.partnerCode) || null;
    const paymentDueDate = cleanText(body.paymentDueDate) ? new Date(cleanText(body.paymentDueDate)) : null;
    if (paymentDueDate && Number.isNaN(paymentDueDate.getTime())) businessError("Hạn thanh toán không hợp lệ");
    if (stockPartnerCode) {
      const partner = await prisma.masterDataItem.findFirst({ where: { type: "PARTNER", code: stockPartnerCode } });
      if (!partner) businessError(`Đối tác ${stockPartnerCode} không có trong danh mục`);
    }
    // Xuất khác lên thẳng hạng mục P&L người lập chọn, không vào giá vốn (khách chốt 20/10/2026).
    // Xuất đồng phục có phân bổ đi lịch PB- riêng nên không bắt chọn.
    // Hạng mục P&L không bắt buộc lúc lập (vận hành lập, văn phòng bổ sung khi sửa phiếu — 24/10/2026).
    const issuePnlItemCode = transactionType === "XUAT_KHAC" ? await checkedIssuePnlItem(body.pnlItemCode, true) : null;
    // Xuất trả hàng NCC: phải chọn NCC + phiếu nhập gốc của NCC đó; mặt hàng phải có trên phiếu nhập
    // và không trả quá số đã nhập trừ các lần trả trước (lib/purchase-payable.ts).
    if (transactionType === "XUAT_TRA_NCC") {
      if (!stockPartnerCode) businessError("Xuất trả hàng NCC phải chọn nhà cung cấp nhận hàng trả.");
      const sourceCode = cleanText(body.referenceCode);
      if (!sourceCode) businessError("Chọn phiếu nhập gốc của hàng trả.");
      const source = await prisma.inventoryTransaction.findFirst({ where: { code: sourceCode, transactionType: "NHAP_MUA" }, include: { lines: true } });
      if (!source) businessError(`Không tìm thấy phiếu nhập mua ${sourceCode}.`);
      if ((source!.partnerCode || "") !== stockPartnerCode) businessError(`Phiếu nhập ${sourceCode} không phải của NCC ${stockPartnerCode}.`);
      const previous = await prisma.inventoryTransaction.findMany({ where: { transactionType: "XUAT_TRA_NCC", referenceCode: sourceCode }, include: { lines: { select: { itemId: true, quantity: true } } } });
      const requested = Array.isArray(body.lines) ? body.lines as Array<{ itemId?: unknown; inputQuantity?: unknown; inputUnitCode?: unknown }> : [];
      for (const line of requested) {
        const itemId = cleanText(line.itemId);
        const received = source!.lines.filter((row) => row.itemId === itemId).reduce((sum, row) => sum + row.quantity, 0);
        if (!(received > 0)) businessError(`Mặt hàng không có trên phiếu nhập ${sourceCode}.`);
        const returned = previous.flatMap((doc) => doc.lines).filter((row) => row.itemId === itemId).reduce((sum, row) => sum + row.quantity, 0);
        const item = await prisma.inventoryItem.findUnique({ where: { id: itemId }, select: { unit: true, name: true, unitConversions: { where: { deletedAt: null }, select: { unitCode: true, conversionRate: true } } } });
        const unitCode = cleanText(line.inputUnitCode);
        const rate = !unitCode || unitCode.toUpperCase() === (item?.unit || "").toUpperCase() ? 1 : Number(item?.unitConversions.find((row) => row.unitCode.toUpperCase() === unitCode.toUpperCase())?.conversionRate) || 1;
        const quantity = toNumber(line.inputQuantity) * rate;
        if (quantity > received - returned + 1e-6) businessError(`${item?.name || "Mặt hàng"}: phiếu ${sourceCode} nhập ${received}${returned > 0 ? `, đã trả ${returned}` : ""} ${item?.unit || ""} — chỉ trả tối đa ${Math.max(0, received - returned)} ${item?.unit || ""}.`);
      }
    }

    const result = await prisma.$transaction(async (tx) => {
      const transactionCode = cleanText(body.code) || await nextStockDocCode(tx, stockPrefix(transactionType), transactionDate, branchCode);
      // Điều chuyển luôn đi qua postStockTransfer để chặn FINISHED và sinh công nợ nội bộ
      // khi kho nhận thuộc nhà hàng khác — kể cả phiếu tạo từ màn hình Nhập/Xuất cũ.
      if (transactionType === "DIEU_CHUYEN") {
        const transfer = await postStockTransfer(tx, {
          code: transactionCode,
          transactionDate,
          branchCode,
          warehouseCode,
          toWarehouseCode,
          toBranchCode: destinationBranchCode,
          referenceCode: cleanText(body.referenceCode) || null,
          note: cleanText(body.note) || null,
          createdBy: auth.session.name,
          lines: inputLines,
        });
        await saveDocImages(tx, DOC_IMAGE_TX, transfer.transaction.id, docImages, auth.session.name);
        return transfer.transaction;
      }
      const posted = await postInventoryTransaction(tx, {
        code: transactionCode,
        transactionType,
        subType: wasteSubType,
        transactionDate,
        branchCode,
        warehouseCode,
        toWarehouseCode,
        partnerCode: stockPartnerCode,
        referenceType: action === "RECORD_WASTE" ? "POS_WASTE" : cleanText(body.referenceType) || null,
        referenceCode: cleanText(body.referenceCode) || null,
        note: cleanText(body.note) || null,
        createdBy: auth.session.name,
        purchaseCost: purchaseCostFrom(body.purchaseCost, transactionType),
        pnlItemCode: issuePnlItemCode,
        lines: inputLines,
      });
      await saveDocImages(tx, DOC_IMAGE_TX, posted.id, docImages, auth.session.name);
      // Nhập mua có khai NCC thì sinh khoản phải trả, đúng luật của phiếu nhập từ file import.
      await createPurchasePayable(tx, posted, { dueDate: paymentDueDate });
      // Xuất đồng phục khai phân bổ N tháng: lịch PB-<mã phiếu> (lib/uniform-allocation).
      if (allocationMonths) await syncIssueAllocation(tx, posted, allocationMonths, auth.session.name);
      return posted;
    });
    // Phiếu ghi lùi trước giờ chốt kiểm kê: chênh lệch kiểm kê chưa chốt đi theo.
    await resyncStocktakesAfterChange({ branchCode, from: transactionDate }, auth.session.name);
    if (toWarehouseCode && destinationBranchCode && destinationBranchCode !== branchCode.toUpperCase()) {
      await resyncStocktakesAfterChange({ branchCode: destinationBranchCode, from: transactionDate }, auth.session.name);
    }

    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    const result = apiError(error);
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}

/**
 * Sửa thông tin nghiệp vụ của các thực thể kho.
 * body: { action: "UPDATE_ITEM" | "UPDATE_TRANSACTION" | "UPDATE_STOCKTAKE" | "UPDATE_RECIPE", ... }
 */
export async function PATCH(request: Request) {
  try {
    const auth = requireMenuAction(request, menuHref, "edit");
    if (!auth.ok) return auth.response;
    const body = await request.json();
    const action = cleanText(body.action);

    // Bật/ngưng hàng loạt: rollback lô import ngưng cả danh mục (lib/import-commit.ts),
    // import lại KHÔNG bật lại được nếu file thiếu cột Trạng thái — 3.500 mã kẹt "Ngưng" thì
    // không thể sửa tay từng mã, và mọi file BOM/nhập kho đều bị chặn.
    if (action === "BULK_SET_ITEM_STATUS") {
      const status = cleanText(body.status).toUpperCase() || "ACTIVE";
      if (!["ACTIVE", "INACTIVE"].includes(status)) businessError("Trạng thái chỉ nhận ACTIVE hoặc INACTIVE");
      const itemIds = Array.isArray(body.itemIds) ? body.itemIds.map((id: unknown) => cleanText(id)).filter(Boolean) : [];
      if (itemIds.length === 0) businessError("Chưa chọn mặt hàng nào để đổi trạng thái");
      const result = await prisma.inventoryItem.updateMany({
        where: { id: { in: itemIds }, deletedAt: null, status: { not: status } },
        data: { status },
      });
      await writeAuditLog({ session: auth.session, module: menuHref, action: "BULK_SET_ITEM_STATUS", entityType: "InventoryItem", metadata: { status, requested: itemIds.length, changed: result.count } });
      return NextResponse.json({ status, requested: itemIds.length, changed: result.count });
    }

    if (action === "UPDATE_ITEM") {
      const itemId = cleanText(body.itemId) || cleanText(body.id);
      if (!itemId) businessError("Thiếu mặt hàng cần sửa");
      const item = await prisma.inventoryItem.findUnique({ where: { id: itemId } });
      if (!item) businessError("Không tìm thấy mặt hàng");

      const name = body.name !== undefined ? cleanText(body.name) : item.name;
      if (!name) businessError("Tên mặt hàng không được để trống");
      const unit = body.unit !== undefined ? cleanText(body.unit) : item.unit;
      if (!unit) businessError("Đơn vị tính không được để trống");
      const itemType = body.itemType !== undefined ? normalizeItemType(body.itemType) : item.itemType;
      if (!validItemTypes.includes(itemType)) businessError("Loại mặt hàng không hợp lệ");
      const minStock = body.minStock !== undefined ? toNumber(body.minStock) : item.minStock;
      if (minStock < 0) businessError("Tồn tối thiểu không được âm");

      const [postedLines, stockBalance] = await Promise.all([
        prisma.inventoryTransactionLine.count({ where: { itemId } }),
        prisma.inventoryBalance.aggregate({ where: { itemId }, _sum: { quantity: true } }),
      ]);
      const onHand = stockBalance._sum.quantity || 0;
      const hasHistory = postedLines > 0 || Math.abs(onHand) > quantityEpsilon;

      if (hasHistory && unit.toUpperCase() !== item.unit.toUpperCase()) {
        businessError(`Mặt hàng ${item.code} đã phát sinh giao dịch/tồn kho nên không thể đổi đơn vị tính cơ bản. Hãy khai báo quy đổi đơn vị thay vì sửa ĐVT.`);
      }
      if (hasHistory && itemType !== item.itemType) {
        businessError(`Mặt hàng ${item.code} đã phát sinh giao dịch/tồn kho nên không thể đổi loại mặt hàng.`);
      }
      const result = await prisma.inventoryItem.update({
        where: { id: itemId },
        data: {
          name,
          unit,
          itemType,
          minStock,
          ...(body.category !== undefined ? { category: await resolveItemCategory(itemType, body.category) } : {}),
          ...(body.revenueGroup !== undefined ? { revenueGroup: await resolveItemRevenueGroup(body.revenueGroup, item.revenueGroup) } : {}),
          ...(body.goodsGroup !== undefined ? { goodsGroup: normalizeGoodsGroup(body.goodsGroup) } : {}),
          ...(body.taxItemCode !== undefined ? { taxItemCode: cleanText(body.taxItemCode) || null } : {}),
          // Hạng mục P&L riêng khi bao bì / đồng phục xuất dùng (trống = mặc định của loại).
          ...(body.expensePnlItemCode !== undefined ? { expensePnlItemCode: await checkedIssuePnlItem(body.expensePnlItemCode, true) } : {}),
          ...(body.requiresImage !== undefined ? { requiresImage: !!body.requiresImage } : {}),
          ...(body.status !== undefined ? { status: cleanText(body.status).toUpperCase() || "ACTIVE" } : {}),
          ...(body.note !== undefined ? { note: cleanText(body.note) || null } : {}),
        },
        include: { unitConversions: true },
      });
      if (unit.toUpperCase() !== item.unit.toUpperCase()) {
        await createOrUpdateConversion(itemId, unit, 1, "ĐVT cơ bản");
      }
      if (body.purchaseUnit !== undefined && cleanText(body.purchaseUnit)) {
        await createOrUpdateConversion(itemId, cleanText(body.purchaseUnit), toNumber(body.conversionRate), cleanText(body.conversionNote), { normalizeCode: true });
      }

      await writeAuditLog({ session: auth.session, module: menuHref, action: "UPDATE_ITEM", entityType: "InventoryItem", entityId: result.id, entityCode: result.code, metadata: { changedFields: Object.keys(body).filter((field) => field !== "action" && field !== "itemId" && field !== "id"), postedLines, onHand } });
      return NextResponse.json(result);
    }

    if (action === "UPDATE_TRANSACTION") {
      const transactionId = cleanText(body.transactionId) || cleanText(body.id);
      if (!transactionId) businessError("Thiếu phiếu kho cần sửa");
      const transaction = await prisma.inventoryTransaction.findUnique({
        where: { id: transactionId },
        include: { lines: true },
      });
      if (!transaction) businessError("Không tìm thấy phiếu nhập/xuất kho");
      assertBranchAccess(auth.session, transaction.branchCode);
      assertWarehouseAccess(auth.session, transaction.warehouseCode);

      // Phiếu nhận hàng PO sửa thẳng ở đây (khách 28/10/2026) — dòng PO, lần nhận, công nợ NCC đi theo.
      const isPoReceipt = transaction.referenceType === "PURCHASE_ORDER" && transaction.transactionType === "NHAP_MUA";
      const derivedFrom = transaction.referenceType && !isPoReceipt ? derivedReferenceTypes[transaction.referenceType] : undefined;
      if (derivedFrom) {
        businessError(`Phiếu ${transaction.code} được sinh tự động từ ${derivedFrom} ${transaction.referenceCode || ""}`.trim() + " nên phải sửa ở chứng từ gốc.");
      }
      if (await isPeriodLocked(transaction.transactionDate, transaction.branchCode)) businessError("Kỳ kế toán đã khóa");

      const transactionDate = body.transactionDate !== undefined ? toDate(body.transactionDate) : transaction.transactionDate;
      if (body.transactionDate !== undefined && await isPeriodLocked(transactionDate, transaction.branchCode)) {
        businessError("Kỳ kế toán của ngày chứng từ mới đã khóa");
      }

      const editedLines = body.lines !== undefined ? linesFrom(body.lines) : [];
      // Kho và NCC của phiếu nhận PO đi theo PO.
      const warehouseCode = body.warehouseCode !== undefined && !isPoReceipt ? cleanText(body.warehouseCode) : transaction.warehouseCode;
      const toWarehouseCode = body.toWarehouseCode !== undefined ? cleanText(body.toWarehouseCode) : transaction.toWarehouseCode;
      if (warehouseCode !== transaction.warehouseCode) assertWarehouseAccess(auth.session, warehouseCode);
      const isTransfer = transaction.transactionType === "DIEU_CHUYEN";
      // Điều chuyển định giá theo NGÀY chứng từ (luật đơn giá trong tháng), nên đổi ngày cũng
      // phải ghi lại dòng để giá và công nợ nội bộ đi theo tháng mới.
      // Đổi chi phí mua hàng thì phân bổ lại vào giá nhập từng dòng.
      const purchaseCost = body.purchaseCost !== undefined ? purchaseCostFrom(body.purchaseCost, transaction.transactionType) : transaction.purchaseCost;
      const rewritesLines = editedLines.length > 0 || warehouseCode !== transaction.warehouseCode || toWarehouseCode !== transaction.toWarehouseCode
        || (isTransfer && transactionDate.getTime() !== transaction.transactionDate.getTime())
        || Math.abs(purchaseCost - transaction.purchaseCost) > 0.5;

      if (body.lines !== undefined && editedLines.length === 0) businessError("Phiếu phải còn ít nhất một dòng mặt hàng");
      // Phiếu NHẬN của điều chuyển hàng đi đường: số lượng / kho phải khớp phiếu chuyển đi — sửa ở đây là
      // lệch kho đi đường. Sai thì xoá phiếu nhận (hàng về kho xuất) rồi lập điều chuyển mới.
      if (isTransfer && (editedLines.length > 0 || warehouseCode !== transaction.warehouseCode || toWarehouseCode !== transaction.toWarehouseCode)
        && await prisma.inventoryTransferRequest.findFirst({ where: { transactionId: transaction.id, dispatchTransactionId: { not: null } }, select: { id: true } })) {
        businessError(`Phiếu ${transaction.code} là phiếu nhận của điều chuyển đã duyệt — không sửa số lượng / kho được. Sai thì xoá phiếu này (hàng về lại kho xuất) rồi lập phiếu điều chuyển mới.`);
      }
      // Điều chuyển đã rã BOM: phiếu chế biến của lần rã tính theo đúng số / kho / ngày này.
      const transferRun = explodedRunOf(transaction.explosionStatus);
      if (rewritesLines && transferRun) {
        businessError(`Phiếu ${transaction.code} đã rã BOM trong lần rã ${transferRun}. Hoàn tác lần rã đó ở tab Chế biến rồi mới sửa số lượng, kho hay ngày.`);
      }

      /**
       * Điều chuyển: cửa hàng nhận đi theo KHO NHẬN, đổi kho nhận sang nhà hàng khác thì phiếu
       * đổi phạm vi (nội bộ ↔ liên nhà hàng). Cặp công nợ nội bộ được đồng bộ lại theo số mới
       * sau khi ghi phiếu (syncTransferInternalDebt) — nợ đã gạch thì chặn ở đó.
       */
      let toBranchCode = transaction.toBranchCode;
      if (isTransfer) {
        if (!toWarehouseCode) businessError("Điều chuyển kho bắt buộc có kho nhận");
        const destination = await prisma.masterDataItem.findFirst({ where: { type: "WAREHOUSE", code: toWarehouseCode } });
        if (!destination) businessError(`Kho nhận ${toWarehouseCode} không có trong danh mục`);
        const destinationBranch = (destination.branch || transaction.branchCode).toUpperCase();
        toBranchCode = destinationBranch !== transaction.branchCode.toUpperCase() ? destinationBranch : null;
        for (const branch of new Set([transaction.toBranchCode, toBranchCode].filter((value): value is string => !!value))) {
          if (await isPeriodLocked(transaction.transactionDate, branch) || await isPeriodLocked(transactionDate, branch)) {
            businessError(`Kỳ kế toán của cửa hàng nhận ${branch} đã khóa`);
          }
        }
      }

      // Nhập mua đã sinh công nợ NCC: sửa xong phải dựng lại khoản nợ theo số mới, nhưng đã
      // gạch nợ bằng phiếu chi thì không đụng được nữa.
      const purchaseDebt = await prisma.debtRecord.findFirst({
        where: { code: purchasePayableCodeOf(transaction.code), sourceType: PURCHASE_PAYABLE_SOURCE, deletedAt: null },
        include: { settlements: true },
      });
      if (purchaseDebt && purchaseDebt.settlements.length > 0) {
        businessError(`Công nợ ${purchaseDebt.code} của phiếu ${transaction.code} đã được gạch nợ nên không sửa được phiếu. Hoàn tác phiếu chi gạch nợ trước.`);
      }

      if (warehouseCode !== transaction.warehouseCode) {
        const warehouse = await prisma.masterDataItem.findFirst({
          where: { type: "WAREHOUSE", code: warehouseCode, branch: transaction.branchCode },
        });
        if (!warehouse) businessError(`Kho ${warehouseCode} không thuộc chi nhánh ${transaction.branchCode}.`);
      }

      // Phiếu hủy sửa được loại hủy (nhiều phiếu import cũ đang "Chưa phân loại"); để trống = bỏ phân loại.
      let subType = transaction.subType;
      if (transaction.transactionType === "XUAT_HUY" && body.subType !== undefined) {
        subType = normalizeWasteSubType(body.subType);
        if (subType && !isWasteSubType(subType)) {
          businessError("Loại hủy không hợp lệ. Chọn: Hết hạn sử dụng hoặc Không đảm bảo chất lượng.");
        }
      }

      const partnerCode = body.partnerCode !== undefined && !isPoReceipt ? cleanText(body.partnerCode) || null : transaction.partnerCode;
      if (partnerCode && partnerCode !== transaction.partnerCode) {
        const partner = await prisma.masterDataItem.findFirst({ where: { type: "PARTNER", code: partnerCode } });
        if (!partner) businessError(`Đối tác ${partnerCode} không có trong danh mục`);
      }

      // Xuất khác: đổi hạng mục P&L ngay trên phiếu (ghi sổ kỳ lại thì bút toán đi theo hạng mục mới).
      const nextIssuePnlItem = transaction.transactionType === "XUAT_KHAC" && body.pnlItemCode !== undefined
        ? await checkedIssuePnlItem(body.pnlItemCode, true)
        : undefined;

      if (isPoReceipt) await assertPurchaseReceiptEditable(prisma, transaction);
      // Phiếu nhận PO luôn ghi lại dòng để khớp dòng PO (đổi ngày cũng phải dời ngày lần nhận).
      const rewritesPoReceipt = isPoReceipt && editedLines.length > 0;

      const result = await prisma.$transaction(async (tx) => {
        if (nextIssuePnlItem !== undefined) await tx.inventoryTransaction.update({ where: { id: transactionId }, data: { pnlItemCode: nextIssuePnlItem } });
        const updated = rewritesLines || rewritesPoReceipt
          ? await repostInventoryTransaction(tx, transaction, {
            transactionDate,
            branchCode: transaction.branchCode,
            warehouseCode,
            toWarehouseCode,
            toBranchCode,
            subType,
            partnerCode,
            referenceCode: body.referenceCode !== undefined && !isPoReceipt ? cleanText(body.referenceCode) || null : transaction.referenceCode,
            note: body.note !== undefined ? cleanText(body.note) || null : transaction.note,
            purchaseCost,
            // Giu nguyen thue suat VA tien thue da khai cua dong cu khi chi sua phan dau phieu:
            // bo qua o day la sua ngay chung tu cung lam bay het thue (cong no NCC tut xuong so
            // truoc thue), hoac lam mat so thue khai theo hoa don va quay ve so tu tinh.
            lines: editedLines.length > 0 ? editedLines : transaction.lines.map((line) => ({
              itemId: line.itemId,
              inputQuantity: line.inputQuantity ?? line.quantity,
              inputUnitCode: line.inputUnitCode ?? "",
              // Đơn giá KHAI (giá NCC). Khai 0 đ (hàng tặng) lưu trống — lấy lại unitCost là biến hàng
              // tặng thành hàng có giá; unitCost còn gồm phần chi phí mua hàng đã phân bổ.
              inputUnitCost: line.inputQuantity !== null ? line.inputUnitCost ?? 0 : line.unitCost,
              vatRate: line.vatRate,
              vatAmount: line.vatAmount,
              // Giữ chiết khấu đã khai: theo % thì tính lại trên tiền hàng, khai số tiền thì giữ số tiền.
              discountRate: line.discountRate !== null ? String(line.discountRate * 100) : "",
              discountAmount: line.discountRate === null && line.discountAmount ? String(line.discountAmount) : "",
              note: line.note || "",
            })),
          })
          : await tx.inventoryTransaction.update({
            where: { id: transactionId },
            data: {
              transactionDate,
              partnerCode,
              subType,
              ...(body.referenceCode !== undefined && !isPoReceipt ? { referenceCode: cleanText(body.referenceCode) || null } : {}),
              ...(body.note !== undefined ? { note: cleanText(body.note) || null } : {}),
            },
            include: { lines: { include: { item: true } } },
          });

        // Điều chuyển: cặp công nợ nội bộ theo trị giá và phạm vi mới của phiếu; dòng đổi thì
        // hàng chờ rã tính lại (thêm / bỏ bán thành phẩm).
        if (isTransfer) {
          await refreshTransferExplosionStatus(tx, updated.id);
          return (await syncTransferInternalDebt(tx, updated.id)).transaction;
        }
        if (isPoReceipt) {
          if (!("inputOrderLines" in updated)) {
            // Chỉ sửa ghi chú: ngày lần nhận vẫn đi theo phiếu.
            await tx.purchaseOrderReceipt.updateMany({ where: { stockTransactionId: updated.id, status: "ACTIVE" }, data: { receivedDate: updated.transactionDate } });
            return updated;
          }
          await syncPurchaseReceiptEdit(tx, { ...transaction, transactionDate: updated.transactionDate }, transaction.lines, updated.inputOrderLines as Parameters<typeof syncPurchaseReceiptEdit>[3], editedLines.map((line) => line.sourceLineId));
          return updated;
        }
        // Huỷ / xuất khác: dòng đổi thì hàng chờ rã tính lại như điều chuyển.
        if (isExplosionIssueType(updated.transactionType)) await refreshTransferExplosionStatus(tx, updated.id);
        // Công nợ nhập mua theo số mới: sửa khoản đang có, bỏ NCC thì thu khoản nợ về.
        await syncPurchasePayable(tx, { ...updated, partnerCode }, { importBatchId: transaction.importBatchId });
        // Lịch phân bổ đồng phục theo trị giá / ngày mới; có gửi số tháng thì đổi luôn số tháng.
        await syncIssueAllocation(tx, updated, body.allocationMonths !== undefined ? allocationMonthsFrom(body.allocationMonths) : undefined, auth.session.name);
        return updated;
      });

      await writeAuditLog({ session: auth.session, module: menuHref, action: "UPDATE_TRANSACTION", entityType: "InventoryTransaction", entityId: result.id, entityCode: result.code, branchCode: result.branchCode, metadata: { previousDate: transaction.transactionDate, transactionDate, rewritesLines, lineCount: result.lines.length } });
      await resyncStocktakesAfterChange({ branchCode: result.branchCode, from: transactionDate < transaction.transactionDate ? transactionDate : transaction.transactionDate }, auth.session.name);
      return NextResponse.json(result);
    }

    if (action === "UPDATE_STOCKTAKE") {
      const stocktakeId = cleanText(body.stocktakeId) || cleanText(body.id);
      if (!stocktakeId) businessError("Thiếu phiếu kiểm kê cần sửa");
      const stocktake = await prisma.stocktakeSession.findUnique({ where: { id: stocktakeId } });
      if (!stocktake) businessError("Không tìm thấy phiếu kiểm kê");
      assertBranchAccess(auth.session, stocktake.branchCode);
      assertWarehouseAccess(auth.session, stocktake.warehouseCode);
      if (stocktake.status === "APPROVED") {
        businessError(`Phiếu kiểm kê ${stocktake.code} đã duyệt và đã điều chỉnh tồn kho nên không thể sửa.`);
      }
      if (stocktake.locationCode) businessError(`Phiếu ${stocktake.code} là phiếu đếm theo vị trí — sửa ở mục Kiểm kê theo vị trí.`);

      const warehouseCode = body.warehouseCode !== undefined ? cleanText(body.warehouseCode) : stocktake.warehouseCode;
      if (!warehouseCode) businessError("Kho kiểm kê không được để trống");
      assertWarehouseAccess(auth.session, warehouseCode);
      const stocktakeDate = body.stocktakeDate !== undefined ? toDate(body.stocktakeDate) : stocktake.stocktakeDate;
      if (await isPeriodLocked(stocktakeDate, stocktake.branchCode)) businessError("Kỳ kế toán đã khóa");
      if (warehouseCode !== stocktake.warehouseCode) {
        const warehouse = await prisma.masterDataItem.findFirst({
          where: { type: "WAREHOUSE", code: warehouseCode, branch: stocktake.branchCode },
        });
        if (!warehouse) businessError(`Kho ${warehouseCode} không thuộc chi nhánh ${stocktake.branchCode}.`);
      }

      const result = await prisma.stocktakeSession.update({
        where: { id: stocktakeId },
        data: {
          warehouseCode,
          stocktakeDate,
          ...(body.note !== undefined ? { note: cleanText(body.note) || null } : {}),
        },
        include: { lines: { include: { item: true } } },
      });

      await writeAuditLog({ session: auth.session, module: menuHref, action: "UPDATE_STOCKTAKE", entityType: "StocktakeSession", entityId: result.id, entityCode: result.code, branchCode: result.branchCode, metadata: { warehouseCode, stocktakeDate } });
      return NextResponse.json(result);
    }

    if (action === "UPDATE_RECIPE") {
      /**
       * Sửa thẳng một phiên bản định lượng. Bảng gom các cửa hàng pha giống nhau về một dòng
       * (mỗi nơi vẫn là một bản ghi riêng), nên nhận `recipeIds` để sửa cả dòng một lượt.
       *
       * Phiên bản đã được dùng để rã nguyên liệu thì sửa xong phải rã lại: lần gọi đầu trả 409
       * kèm danh sách lần rã, người dùng xác nhận thì gọi lại với `confirmRerun` — gỡ phiếu cũ
       * và rã lại theo định lượng mới trong CÙNG transaction. Kỳ đã khoá sổ thì chặn hẳn.
       */
      const requestedIds = Array.isArray(body.recipeIds) ? body.recipeIds : [body.recipeId || body.id];
      const recipeIds = [...new Set(requestedIds.map((value: unknown) => cleanText(value)).filter(Boolean))] as string[];
      if (recipeIds.length === 0) businessError("Thiếu định lượng cần sửa");
      const targets = await prisma.recipe.findMany({ where: { id: { in: recipeIds } } });
      if (targets.length !== recipeIds.length) businessError("Không tìm thấy định lượng");
      const productCode = targets[0].productCode;
      if (targets.some((recipe) => recipe.productCode.toUpperCase() !== productCode.toUpperCase())) {
        businessError("Chỉ sửa cùng lúc các định lượng của cùng một món");
      }
      for (const recipe of targets) {
        assertRecipeBranch(auth.session, recipe.branchCode);
      }

      const changes: Prisma.RecipeUpdateInput = {};
      if (body.productName !== undefined) {
        const productName = cleanText(body.productName);
        if (!productName) businessError("Tên món không được để trống");
        changes.productName = productName;
      }
      if (body.unit !== undefined) {
        const unit = cleanText(body.unit);
        if (!unit) businessError("Đơn vị tính của món không được để trống");
        changes.unit = unit;
      }
      if (body.sellingPrice !== undefined) {
        const sellingPrice = toNumber(body.sellingPrice);
        if (sellingPrice < 0) businessError("Giá bán không được âm");
        changes.sellingPrice = sellingPrice;
      }
      if (body.outputConversionRate !== undefined || body.unit !== undefined) {
        const declaredOutputRate = body.outputConversionRate === undefined
          ? targets[0].outputConversionRate
          : cleanText(body.outputConversionRate) === "" ? null : toNumber(body.outputConversionRate);
        if (declaredOutputRate !== null && !(declaredOutputRate > 0)) businessError("Hệ số quy đổi về ĐVT tồn kho phải lớn hơn 0");
        const productItem = await prisma.inventoryItem.findUnique({ where: { code: productCode }, select: { unit: true } });
        const batchUnit = typeof changes.unit === "string" ? changes.unit : targets[0].unit;
        // Hệ số 1 của bản cũ khai thiếu ("650GR" hệ số 1) cũng được suy lại như ô để trống.
        const outputConversionRate = resolveOutputConversionRate(
          declaredOutputRate === 1 ? null : declaredOutputRate, batchUnit, productItem?.unit,
        );
        const outputRateProblem = outputConversionRateProblem(batchUnit, productItem?.unit, outputConversionRate);
        if (outputRateProblem) businessError(outputRateProblem);
        changes.outputConversionRate = outputConversionRate;
      }
      if (body.effectiveFrom !== undefined) changes.effectiveFrom = toDate(body.effectiveFrom);
      // Ngưng áp dụng từ ngày (khách 28/10/2026); trống = bỏ ngưng. Ngưng lùi vào ngày đã rã thì
      // findRunsAffectedByRecipes bên dưới bắt được (định lượng tại ngày đó thành "không có") → 409 rã lại.
      if (body.stoppedFrom !== undefined) {
        const stoppedFrom = cleanText(body.stoppedFrom) ? toDate(body.stoppedFrom) : null;
        if (stoppedFrom) {
          for (const recipe of targets) {
            const from = vnDayOf(changes.effectiveFrom instanceof Date ? changes.effectiveFrom : recipe.effectiveFrom);
            if (vnDayOf(stoppedFrom) <= from) {
              businessError(`Ngày ngưng phải sau ngày áp dụng ${from.split("-").reverse().join("/")} của ${recipe.code}. Muốn bỏ hẳn phiên bản này thì xoá phiên bản.`);
            }
          }
        }
        changes.stoppedFrom = stoppedFrom;
      }
      if (body.note !== undefined) changes.note = cleanText(body.note) || null;
      const nextStatus = body.status !== undefined ? cleanText(body.status).toUpperCase() || "ACTIVE" : null;
      if (nextStatus) changes.status = nextStatus;

      const nextLines = body.lines !== undefined ? editableRecipeLines(body.lines) : null;
      const resolvedLines: { itemId: string; quantity: number; unitCode: string | null; conversionRate: number; wasteRate: number }[] = [];
      if (nextLines) {
        const productItem = await prisma.inventoryItem.findUnique({ where: { code: productCode.toUpperCase() } });
        for (const line of nextLines) {
          const item = line.itemId
            ? await prisma.inventoryItem.findUnique({ where: { id: line.itemId }, include: { unitConversions: true } })
            : await prisma.inventoryItem.findUnique({ where: { code: line.itemCode.toUpperCase() }, include: { unitConversions: true } });
          if (!item) businessError(`Không tìm thấy nguyên liệu ${line.itemCode || line.itemId}`);
          if (productItem && item.id === productItem.id) businessError("BOM không được tham chiếu chính sản phẩm đó");
          let conversionRate = line.conversionRate > 0 ? line.conversionRate : 0;
          if (!conversionRate) {
            if (!line.unitCode || line.unitCode.toUpperCase() === item.unit.toUpperCase()) {
              conversionRate = 1;
            } else {
              const conversion = item.unitConversions.find((candidate) => candidate.unitCode.toUpperCase() === line.unitCode.toUpperCase());
              if (!conversion) {
                businessError(`ĐVT [${line.unitCode}] chưa có trong quy đổi của ${item.code}. Khai quy đổi ở tab Mặt hàng hoặc điền hệ số quy đổi trên dòng.`);
              }
              conversionRate = conversion?.conversionRate || 1;
            }
          }
          // Cùng luật với đường tạo mới: hệ số tự khai không được quy một đơn vị ra chính nó.
          conversionRate = safeConversionRate(item.unit, { unitCode: line.unitCode || item.unit, conversionRate });
          resolvedLines.push({ itemId: item.id, quantity: line.quantity, unitCode: line.unitCode || null, conversionRate, wasteRate: line.wasteRate });
        }
      }

      let outcome;
      try {
        outcome = await prisma.$transaction(async (tx) => {
          const before = await loadRecipeVersions(tx, productCode);
          const updated = [];
          for (const recipe of targets) {
            if (nextLines) {
              await tx.recipeLine.deleteMany({ where: { recipeId: recipe.id } });
              await tx.recipeLine.createMany({ data: resolvedLines.map((line) => ({ recipeId: recipe.id, ...line })) });
            }
            // Bật ACTIVE cho bản này thì hạ các bản ACTIVE khác của cùng món — hai bản cùng ACTIVE
            // là POS chọn theo version cao nhất, chưa chắc bản người dùng vừa duyệt.
            if (nextStatus === "ACTIVE") {
              await tx.recipe.updateMany({ where: { productCode: recipe.productCode, branchCode: recipe.branchCode, status: "ACTIVE", id: { not: recipe.id } }, data: { status: "INACTIVE" } });
            }
            updated.push(await tx.recipe.update({
              where: { id: recipe.id },
              data: changes,
              include: { lines: { include: { item: true } } },
            }));
          }
          const after = await loadRecipeVersions(tx, productCode);
          const affected = await findRunsAffectedByRecipes(tx, [productCode], before, after);
          if (affected.length > 0) {
            await assertPeriodOpen(affected.map((run) => ({ date: run.date, branchCode: run.branchCode })), "rã lại theo định lượng mới", tx);
            if (!body.confirmRerun) throw new RecipeRerunConfirmation(affected);
          }
          const reruns = affected.length > 0 ? await rerunExplosions(tx, affected, auth.session.name) : [];
          return { updated, reruns };
        }, { timeout: 300000, maxWait: 20000 });
      } catch (error) {
        if (error instanceof RecipeRerunConfirmation) return rerunConfirmationResponse(error);
        throw error;
      }

      const { updated, reruns } = outcome;
      for (const result of updated) {
        await writeAuditLog({ session: auth.session, module: menuHref, action: "UPDATE_RECIPE", entityType: "Recipe", entityId: result.id, entityCode: result.code, metadata: { productCode: result.productCode, lines: result.lines.length, reruns: reruns.map(({ oldRunCode, newRunCode }) => ({ oldRunCode, newRunCode })) } });
      }
      await logRecipeReruns(auth.session, reruns, updated[0]?.code || productCode);
      const cogsRepost = reruns.length > 0 ? await repostCogsForReruns(reruns, [], auth.session.name) : [];
      return NextResponse.json({ ...updated[0], recipes: updated, reruns: reruns.map(({ oldRunCode, newRunCode }) => ({ oldRunCode, newRunCode })), cogsRepost });
    }

    return businessError("Thao tác cập nhật kho không hợp lệ");
  } catch (error) {
    const result = apiError(error);
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}

/**
 * Hoàn kho cho một phiếu nhập/xuất trước khi xoá mềm.
 * Chỉ chạy sau khi đã xác nhận phiếu là chứng từ mới nhất trên từng cặp mặt hàng/kho,
 * nhờ vậy tồn kho và giá vốn bình quân trở về đúng trạng thái trước khi ghi sổ.
 */
async function reverseTransactionStock(transaction: {
  id: string;
  code: string;
  transactionType: string;
  warehouseCode: string;
  toWarehouseCode: string | null;
  lines: { itemId: string; quantity: number; totalCost: number }[];
}) {
  return prisma.$transaction(async (tx) => reverseStockEffect(tx, transaction));
}

/**
 * Xoá mềm dữ liệu kho.
 * query: ?type=ITEM|TRANSACTION|STOCKTAKE|RECIPE&id=<id>&reason=<lý do>
 */
export async function DELETE(request: Request) {
  try {
    const auth = requireMenuAction(request, menuHref, "delete");
    if (!auth.ok) return auth.response;

    const { searchParams } = new URL(request.url);
    const type = (cleanText(searchParams.get("type")) || cleanText(searchParams.get("entity"))).toUpperCase();
    const id = cleanText(searchParams.get("id"));
    const reason = cleanText(searchParams.get("reason")) || null;
    if (!id) businessError("Thiếu ID bản ghi cần xoá");

    // Gỡ một ĐVT mua khai nhầm (khách hỏi 28/10/2026). Phiếu kho đã ghi tự giữ ĐVT + hệ số trên
    // từng dòng nên không bị ảnh hưởng; chỉ chặn khi ĐVT đó còn nằm trên chứng từ mua chưa xong
    // (PR/PO mở, bảng giá NCC / mẫu đặt hàng còn hiệu lực) — gỡ đi là chỗ đó nhận hàng mất hệ số.
    if (["UNIT_CONVERSION", "ITEM_UNIT_CONVERSION"].includes(type)) {
      const conversion = await prisma.itemUnitConversion.findUnique({ where: { id }, include: { item: { select: { id: true, code: true } } } });
      if (!conversion) businessError("Không tìm thấy ĐVT quy đổi");
      const itemId = conversion.itemId;
      const unitCode = conversion.unitCode;
      const unitWhere = { itemId, unitCode: { equals: unitCode, mode: "insensitive" as const } };
      const today = new Date();
      const [requests, orders, priceLists, templates] = await Promise.all([
        prisma.purchaseRequest.findMany({ where: { status: { in: openRequestStatuses.filter((status) => status !== "ORDERED").concat("REJECTED") }, lines: { some: unitWhere } }, select: { code: true }, take: 5 }),
        prisma.purchaseOrder.findMany({ where: { status: { in: openOrderStatuses }, lines: { some: unitWhere } }, select: { code: true }, take: 5 }),
        prisma.supplierPriceList.findMany({ where: { OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }], lines: { some: unitWhere } }, select: { code: true }, take: 5 }),
        prisma.purchaseRequestTemplate.findMany({ where: { status: "ACTIVE", OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }], lines: { some: unitWhere } }, select: { code: true }, take: 5 }),
      ]);
      const blockers = [
        requests.length > 0 && `đề nghị mua hàng ${requests.map((row) => row.code).join(", ")}`,
        orders.length > 0 && `đơn mua hàng chưa nhận xong ${orders.map((row) => row.code).join(", ")}`,
        priceLists.length > 0 && `bảng giá NCC ${priceLists.map((row) => row.code).join(", ")}`,
        templates.length > 0 && `mẫu đặt hàng ${templates.map((row) => row.code).join(", ")}`,
      ].filter(Boolean);
      if (blockers.length > 0) {
        businessError(`ĐVT ${unitCode} của ${conversion.item.code} đang dùng trên ${blockers.join("; ")}. Sửa ĐVT ở các chứng từ đó (hoặc huỷ / đóng / hết hiệu lực) rồi mới xoá được.`);
      }
      // Xoá HẲN dòng quy đổi: mọi chỗ đọc ĐVT đều include unitConversions mà include không lọc bản
      // ghi xoá mềm, xoá mềm thì ĐVT nhầm vẫn hiện khắp nơi. Tỷ lệ cũ nằm lại ở nhật ký thao tác.
      await prismaRaw.itemUnitConversion.delete({ where: { id } });
      await writeAuditLog({
        session: auth.session, module: menuHref, action: "DELETE",
        entityType: "ItemUnitConversion", entityId: id, entityCode: `${conversion.item.code}/${unitCode}`,
        metadata: { itemCode: conversion.item.code, unitCode, conversionRate: conversion.conversionRate, reason },
      });
      return NextResponse.json({ ok: true, itemCode: conversion.item.code, unitCode });
    }

    if (["ITEM", "INVENTORY_ITEM", "INVENTORYITEM"].includes(type)) {
      const item = await prisma.inventoryItem.findUnique({ where: { id } });
      if (!item) businessError("Không tìm thấy mặt hàng");

      const [balances, postedLines, recipeCount, openRequests, openOrders] = await Promise.all([
        prisma.inventoryBalance.findMany({ where: { itemId: id } }),
        prisma.inventoryTransactionLine.count({ where: { itemId: id } }),
        prisma.recipe.count({ where: { lines: { some: { itemId: id } } } }),
        prisma.purchaseRequest.count({ where: { status: { in: openRequestStatuses }, lines: { some: { itemId: id } } } }),
        prisma.purchaseOrder.count({ where: { status: { in: openOrderStatuses }, lines: { some: { itemId: id } } } }),
      ]);

      const remaining = balances.filter((balance) => Math.abs(balance.quantity) > quantityEpsilon);
      if (remaining.length > 0) {
        const detail = remaining.map((balance) => `${balance.warehouseCode}: ${balance.quantity}`).join(", ");
        businessError(`Mặt hàng ${item.code} vẫn còn tồn kho (${detail}) nên không thể xoá. Hãy xuất hết tồn trước khi xoá.`);
      }
      if (postedLines > 0) {
        businessError(`Mặt hàng ${item.code} đã phát sinh ${postedLines} dòng giao dịch kho nên không thể xoá. Hãy chuyển sang trạng thái Ngưng hoạt động.`);
      }
      if (recipeCount > 0) {
        businessError(`Mặt hàng ${item.code} đang được dùng trong ${recipeCount} định mức (BOM) nên không thể xoá.`);
      }
      if (openRequests > 0 || openOrders > 0) {
        businessError(`Mặt hàng ${item.code} đang nằm trong ${openRequests} đề nghị mua hàng và ${openOrders} đơn mua hàng chưa hoàn tất nên không thể xoá.`);
      }

      return NextResponse.json(await softDeleteRecord({ model: "InventoryItem", id, session: auth.session, reason }));
    }

    if (["TRANSACTION", "STOCK_TRANSACTION", "INVENTORY_TRANSACTION", "INVENTORYTRANSACTION"].includes(type)) {
      const transaction = await prisma.inventoryTransaction.findUnique({ where: { id }, include: { lines: true } });
      if (!transaction) businessError("Không tìm thấy phiếu nhập/xuất kho");
      assertBranchAccess(auth.session, transaction.branchCode);
      assertWarehouseAccess(auth.session, transaction.warehouseCode);

      // Phiếu thuộc lô import vẫn xoá được từng cái: khách import cả tháng vài nghìn dòng,
      // sai một phiếu mà bắt rollback nguyên lô là mất hết phần còn lại (khách hỏi 21/09/2026).
      const derivedFrom = transaction.referenceType ? derivedReferenceTypes[transaction.referenceType] : undefined;
      if (derivedFrom) {
        businessError(`Phiếu ${transaction.code} được sinh tự động từ ${derivedFrom} ${transaction.referenceCode || ""}`.trim() + " nên phải xử lý ở chứng từ gốc, xoá riêng phiếu này sẽ làm lệch tồn kho.");
      }
      if (await isPeriodLocked(transaction.transactionDate, transaction.branchCode)) {
        businessError(`Kỳ kế toán của phiếu ${transaction.code} đã khóa nên không thể xoá.`);
      }
      const transferRun = explodedRunOf(transaction.explosionStatus);
      if (transferRun) {
        businessError(`Phiếu ${transaction.code} đã rã BOM trong lần rã ${transferRun}. Hoàn tác lần rã đó ở tab Chế biến trước khi xoá phiếu.`);
      }
      // Phiếu NHẬN của điều chuyển hàng đi đường: xoá là bỏ cả chuyến — phiếu chuyển đi cũng phải đảo được.
      const receivedRequest = transaction.transactionType === "DIEU_CHUYEN"
        ? await prisma.inventoryTransferRequest.findFirst({ where: { transactionId: transaction.id, dispatchTransactionId: { not: null } } })
        : null;
      if (receivedRequest?.dispatchTransactionId) {
        const dispatch = await prisma.inventoryTransaction.findUnique({ where: { id: receivedRequest.dispatchTransactionId }, select: { code: true, explosionStatus: true } });
        const dispatchRun = explodedRunOf(dispatch?.explosionStatus);
        if (dispatchRun) businessError(`Phiếu chuyển đi ${dispatch?.code} của ${transaction.code} đã rã BOM trong lần rã ${dispatchRun}. Hoàn tác lần rã đó ở tab Chế biến trước khi xoá phiếu.`);
      }

      // Lịch phân bổ đồng phục đã ghi nhận kỳ nào thì chi phí đã lên sổ — bỏ ghi nhận trước.
      // Chưa ghi nhận thì lịch xoá mềm / khôi phục theo phiếu (cascade ở lib/soft-delete).
      const allocation = await prisma.accrual.findFirst({
        where: { code: issueAllocationCode(transaction.code), sourceType: ISSUE_ALLOCATION_SOURCE, sourceId: transaction.id },
        include: { schedules: { where: { status: "POSTED" }, select: { period: true } } },
      });
      if (allocation && allocation.schedules.length > 0) {
        businessError(`Lịch phân bổ ${allocation.code} của phiếu ${transaction.code} đã ghi nhận ${allocation.schedules.length} kỳ. Bỏ ghi nhận ở Vận hành tài chính → Phân bổ trước khi xoá phiếu.`);
      }

      // Phiếu điều chuyển liên nhà hàng: phải thu hồi được cặp công nợ nội bộ trước.
      const internalDebtCodes = [transaction.internalReceivableDebtCode, transaction.internalPayableDebtCode]
        .filter((value): value is string => !!value);
      if (internalDebtCodes.length > 0) {
        const internalDebts = await prisma.debtRecord.findMany({
          where: { code: { in: internalDebtCodes }, deletedAt: null },
          include: { settlements: true },
        });
        const settled = internalDebts.find((debt) => debt.settlements.length > 0);
        if (settled) {
          businessError(`Công nợ nội bộ ${settled.code} của phiếu ${transaction.code} đã được gạch nợ nên không thể xoá phiếu. Hoàn tác các phiếu thu/chi gạch nợ trước.`);
        }
        for (const debt of internalDebts) {
          await softDeleteRecord({ model: "DebtRecord", id: debt.id, session: auth.session, reason: `Xoá theo phiếu điều chuyển ${transaction.code}` });
        }
      }

      // Khoản phải trả NCC sinh từ phiếu nhập mua phải mất theo phiếu; đã gạch nợ thì chặn.
      // Helper dùng chung với rollback import (nơi message hiện thẳng), nên đổi sang lỗi nghiệp
      // vụ ở đây để API trả 400 kèm lời nhắc thay vì 500 trống.
      try {
        await removePurchasePayables(prisma, [transaction.code]);
      } catch (error) {
        businessError(error instanceof Error ? error.message : "Không thu hồi được công nợ mua hàng của phiếu");
      }
      // Hoàn kho TRƯỚC khi xoá mềm: hoàn kho báo lỗi (hàng đã xuất hết) thì phiếu còn nguyên,
      // còn xoá mềm chạy transaction riêng nên không rollback kèm được.
      const reversals = await reverseTransactionStock(transaction);
      const result = await softDeleteRecord({ model: "InventoryTransaction", id, session: auth.session, reason });
      await resyncStocktakesAfterChange({ branchCode: transaction.branchCode, from: transaction.transactionDate }, auth.session.name);
      // Phiếu điều chuyển đã duyệt nhận: xoá phiếu kho thì phiếu chờ duyệt gốc cũng đi theo (mã DCK
      // đã dùng, không đưa về chờ duyệt được) — cần chuyển lại thì lập phiếu mới.
      if (transaction.transactionType === "DIEU_CHUYEN") {
        if (receivedRequest) {
          // Hàng về lại kho xuất: đảo phiếu chuyển đi (kho xuất → kho đi đường) của chuyến này.
          await prisma.$transaction((tx) => undoTransferDispatch(tx, receivedRequest, auth.session.name), { timeout: 60000 });
          await resyncStocktakesAfterChange({ branchCode: receivedRequest.branchCode, from: receivedRequest.requestDate }, auth.session.name);
        }
        await prisma.inventoryTransferRequest.updateMany({ where: { transactionId: transaction.id }, data: { deletedAt: new Date(), deletedBy: auth.session.name } });
      }
      await writeAuditLog({ session: auth.session, module: menuHref, action: "REVERSE_STOCK", entityType: "InventoryTransaction", entityId: transaction.id, entityCode: transaction.code, branchCode: transaction.branchCode, metadata: { transactionType: transaction.transactionType, reversals, internalDebtCodes } });
      return NextResponse.json(result);
    }

    if (["STOCKTAKE", "STOCKTAKE_SESSION", "STOCKTAKESESSION"].includes(type)) {
      const stocktake = await prisma.stocktakeSession.findUnique({ where: { id } });
      if (!stocktake) businessError("Không tìm thấy phiếu kiểm kê");
      assertBranchAccess(auth.session, stocktake.branchCode);
      assertWarehouseAccess(auth.session, stocktake.warehouseCode);
      if (stocktake.status === "APPROVED") {
        businessError(`Phiếu kiểm kê ${stocktake.code} đã duyệt và đã sinh phiếu điều chỉnh tồn kho nên không thể xoá.`);
      }
      const linkedTransactions = await prisma.inventoryTransaction.count({
        where: { referenceType: "STOCKTAKE", referenceId: stocktake.id },
      });
      if (linkedTransactions > 0) {
        businessError(`Phiếu kiểm kê ${stocktake.code} đã sinh ${linkedTransactions} phiếu nhập/xuất kho nên không thể xoá.`);
      }
      return NextResponse.json(await softDeleteRecord({ model: "StocktakeSession", id, session: auth.session, reason }));
    }

    if (["RECIPE", "BOM"].includes(type)) {
      const recipe = await prisma.recipe.findUnique({ where: { id } });
      if (!recipe) businessError("Không tìm thấy định lượng");
      assertRecipeBranch(auth.session, recipe.branchCode);
      const newerVersion = await prisma.recipe.count({
        where: { productCode: recipe.productCode, branchCode: recipe.branchCode, version: { gt: recipe.version } },
      });
      if (recipe.status === "ACTIVE" && newerVersion === 0) {
        const usedInProduction = await prisma.inventoryTransaction.count({
          where: { referenceType: "PRODUCTION", lines: { some: { item: { code: recipe.productCode.toUpperCase() } } } },
        });
        if (usedInProduction > 0) {
          businessError(`Định lượng ${recipe.code} đang là phiên bản áp dụng và đã dùng để chế biến ${usedInProduction} lần nên không thể xoá. Hãy tạo phiên bản mới thay thế.`);
        }
      }
      return NextResponse.json(await softDeleteRecord({ model: "Recipe", id, session: auth.session, reason }));
    }

    return businessError(`Loại dữ liệu "${type || "(trống)"}" không được hỗ trợ. Dùng type=ITEM, TRANSACTION, STOCKTAKE hoặc RECIPE.`);
  } catch (error) {
    if (error instanceof SoftDeleteError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    const result = apiError(error);
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}
