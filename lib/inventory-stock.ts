import type { TxClient } from "@/lib/prisma";
import { isExplosionIssueType, refreshTransferExplosionStatus } from "@/lib/explosion-sources";
import { documentCodeSeries, nextSeqFromCodes } from "@/lib/voucher-code-generator";
import { safeConversionRate } from "@/lib/unit-conversion";
import { resolveVatAmount } from "@/lib/inventory-vat";
import { roundVnd } from "@/lib/money-rounding";
import { allocatePurchaseCost, PURCHASE_COST_TYPES } from "@/lib/purchase-cost";
import { resolveDiscount } from "@/lib/purchase-discount";

export const STOCK_TRANSACTION_TYPES = [
  "NHAP_MUA",
  "NHAP_KHAC",
  "NHAP_CHE_BIEN",
  "NHAP_KIEM_KE",
  "XUAT_BAN",
  "XUAT_HUY",
  "XUAT_TEST_MON",
  "XUAT_KHAC",
  "XUAT_CHE_BIEN",
  "XUAT_KIEM_KE",
  /** Xuất trả hàng NCC (khách 24/10/2026): trừ kho theo giá vốn, giảm nợ NCC — Nợ 331 / Có 152. */
  "XUAT_TRA_NCC",
  "DIEU_CHUYEN",
] as const;

export type StockTransactionType = typeof STOCK_TRANSACTION_TYPES[number];

/**
 * Loại hủy hàng — lưu ở InventoryTransaction.subType của phiếu XUAT_HUY để báo cáo
 * "mã hàng nào hủy nhiều nhất" tách được nguyên nhân.
 */
export const WASTE_SUB_TYPES = [
  { code: "HET_HAN_SU_DUNG", label: "Xuất hủy do hết hạn sử dụng" },
  { code: "KHONG_DAM_BAO_CHAT_LUONG", label: "Xuất hủy do không đảm bảo chất lượng" },
] as const;

export function normalizeWasteSubType(value: unknown) {
  const raw = text(value).toUpperCase().replace(/\s+/g, "_");
  if (!raw) return null;
  if (["HET_HAN_SU_DUNG", "HET_HAN", "EXPIRED", "HUY_HET_HAN"].includes(raw)) return "HET_HAN_SU_DUNG";
  if (["KHONG_DAM_BAO_CHAT_LUONG", "CHAT_LUONG", "KEM_CHAT_LUONG", "QUALITY", "HUY_CHAT_LUONG"].includes(raw)) {
    return "KHONG_DAM_BAO_CHAT_LUONG";
  }
  return raw;
}

export function isWasteSubType(value: string) {
  return WASTE_SUB_TYPES.some((subType) => subType.code === value);
}

type Tx = TxClient;

export type StockLineInput = {
  itemId?: string;
  itemCode?: string;
  quantity?: unknown;
  inputQuantity?: unknown;
  unitCode?: unknown;
  inputUnitCode?: unknown;
  unitCost?: unknown;
  inputUnitCost?: unknown;
  /**
   * Thue suat GTGT dau vao cua dong: so thap phan (0.08), `null` = KKKNT, `undefined` = khong
   * khai. Chi co y nghia voi phieu NHAP; xem lib/inventory-vat.ts.
   */
  vatRate?: number | null;
  /**
   * Tien thue KHAI THEO HOA DON, de trong = de he thong tu tinh. Dung khi hoa don NCC tron
   * khac may (lech vai dong) — xem resolveVatAmount trong lib/inventory-vat.ts.
   */
  vatAmount?: unknown;
  /** Chiết khấu của dòng: % (10 = 10%) hoặc số tiền — xem lib/purchase-discount.ts. Chỉ phiếu NHẬP. */
  discountRate?: unknown;
  discountAmount?: unknown;
  /** Ghi chú riêng của dòng hàng (khách 27/10/2026). */
  note?: unknown;
};

export type PostInventoryTransactionInput = {
  importBatchId?: string | null;
  code: string;
  partnerCode?: string | null;
  transactionType: string;
  /** Phân loại chi tiết, hiện dùng cho loại hủy của phiếu XUAT_HUY. */
  subType?: string | null;
  transactionDate: Date;
  branchCode: string;
  warehouseCode: string;
  toWarehouseCode?: string | null;
  /** Cửa hàng của kho nhận khi điều chuyển liên nhà hàng. Trống = cùng branchCode. */
  toBranchCode?: string | null;
  internalReceivableDebtCode?: string | null;
  internalPayableDebtCode?: string | null;
  referenceType?: string | null;
  referenceId?: string | null;
  referenceCode?: string | null;
  note?: string | null;
  createdBy?: string | null;
  /** Chi phí mua hàng của phiếu nhập mua — phân bổ vào giá nhập theo trị giá dòng (lib/purchase-cost.ts). */
  purchaseCost?: number | null;
  /** Hạng mục P&L của phiếu Xuất khác (không vào giá vốn) — lib/inventory-cogs.ts. */
  pnlItemCode?: string | null;
  lines: StockLineInput[];
};

function text(value: unknown) {
  return String(value || "").trim();
}

function numberValue(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function normalizeStockTransactionType(value: unknown) {
  const raw = text(value).toUpperCase();
  if (raw === "RECEIPT" || raw === "NHAP" || raw === "NHAP_KHO" || raw === "PURCHASE_RECEIPT") return "NHAP_MUA";
  if (raw === "ISSUE" || raw === "XUAT" || raw === "XUAT_KHO") return "XUAT_KHAC";
  if (raw === "WASTE" || raw === "HUY" || raw === "HANG_HUY" || raw === "XUAT_HAO_HUT") return "XUAT_HUY";
  if (raw === "TRANSFER" || raw === "CHUYEN_KHO" || raw === "DIEU_CHUYEN_KHO") return "DIEU_CHUYEN";
  // File import hay khai theo hai chiều "nhập/xuất điều chuyển" — đều là một phiếu điều chuyển.
  if (raw === "NHAP_DIEU_CHUYEN" || raw === "XUAT_DIEU_CHUYEN") return "DIEU_CHUYEN";
  if (raw === "TEST_MON" || raw === "XUAT_TEST" || raw === "MON_TEST" || raw === "XUAT_TEST_MON") return "XUAT_TEST_MON";
  if (raw === "POS_SALE" || raw === "BAN_HANG") return "XUAT_BAN";
  if (raw === "TRA_HANG_NCC" || raw === "XUAT_TRA_HANG" || raw === "TRA_NCC" || raw === "SUPPLIER_RETURN") return "XUAT_TRA_NCC";
  if (raw === "PRODUCTION_IN" || raw === "CHE_BIEN_NHAP") return "NHAP_CHE_BIEN";
  if (raw === "PRODUCTION_OUT" || raw === "CHE_BIEN_XUAT") return "XUAT_CHE_BIEN";
  if (raw === "STOCKTAKE_IN" || raw === "KIEM_KE_NHAP") return "NHAP_KIEM_KE";
  if (raw === "STOCKTAKE_OUT" || raw === "KIEM_KE_XUAT") return "XUAT_KIEM_KE";
  if (raw === "ADJUSTMENT") return "NHAP_KHAC";
  return raw;
}

export function isStockTransactionType(value: string): value is StockTransactionType {
  return STOCK_TRANSACTION_TYPES.includes(value as StockTransactionType);
}

export function isInboundStockType(value: string) {
  return value.startsWith("NHAP_");
}

export function isOutboundStockType(value: string) {
  return value.startsWith("XUAT_");
}

/**
 * Mã chứng từ kho kế tiếp: max + 1 trong đúng chuỗi mã (documentCodeSeries: từ 2027 là `PREFIX-YYMM-CH-`).
 * Không dùng COUNT + 1: xoá/rollback làm COUNT tụt xuống và mã cấp lại đâm trúng
 * phiếu đang sống (đúng lớp lỗi "Dữ liệu bị trùng" của phiếu tiền, đã sửa 19/08).
 * Tra bằng SQL thô để thấy cả phiếu đã xoá mềm — ràng buộc unique tính cả chúng.
 */
export async function nextStockDocCode(tx: Tx, prefix: string, docDate: Date, branchCode: string) {
  const { head, format } = documentCodeSeries({ prefix, date: docDate, branchCode, legacyHead: `${prefix}-${docDate.getUTCFullYear()}-` });
  // Phiếu điều chuyển chờ duyệt giữ chỗ mã DCK trước khi có phiếu kho (lib/inventory-transfer-request.ts)
  // nên phải đếm cả bảng đó, không thì phiếu lập sau đâm trùng mã lúc được duyệt.
  const rows = await tx.$queryRaw<Array<{ code: string }>>`
    SELECT "code" FROM "InventoryTransaction" WHERE "code" LIKE ${head + "%"}
    UNION ALL
    SELECT "code" FROM "InventoryTransferRequest" WHERE "code" LIKE ${head + "%"}`;
  // Mã lần rã nguyên liệu đẻ phiếu con mang hậu tố (RA-2026-0001-1X, -1N, -2XB...): phần sau
  // head không còn là số thuần, Number() trả NaN nên max kẹt ở 0 và lần rã thứ hai trong năm
  // lại được cấp -0001 -> đâm unique. Chỉ lấy cụm số đứng đầu để đếm đúng cả mã có hậu tố.
  const normalizedCodes = rows
    .map((row) => /^(\d+)/.exec(row.code.slice(head.length))?.[1])
    .filter((seq): seq is string => Boolean(seq))
    .map((seq) => head + seq);
  return format(nextSeqFromCodes(normalizedCodes, head));
}

/** Cùng luật max + 1 cho số phiếu kiểm kê kho (KK-YYMM-CH-#####, trước 2027 là KK-YYYY-####). */
export async function nextStocktakeCode(tx: Tx, docDate: Date, branchCode: string) {
  const { head, format } = documentCodeSeries({ prefix: "KK", date: docDate, branchCode, legacyHead: `KK-${docDate.getUTCFullYear()}-` });
  const rows = await tx.$queryRaw<Array<{ code: string }>>`SELECT "code" FROM "StocktakeSession" WHERE "code" LIKE ${head + "%"}`;
  return format(nextSeqFromCodes(rows.map((row) => row.code), head));
}

function stockError(message: string): never {
  throw new Error(`BUSINESS:${message}`);
}

export type TransferPriceLine = { transactionDate: Date; quantity: number; unitCost: number; totalCost: number };

function utcMonthStart(date: Date, offsetMonths = 0) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offsetMonths, 1));
}

function weightedAverage(lines: TransferPriceLine[]) {
  const quantity = lines.reduce((sum, line) => sum + line.quantity, 0);
  const value = lines.reduce((sum, line) => sum + line.totalCost, 0);
  return quantity > 0.000001 && value > 0 ? value / quantity : 0;
}

/** Số tháng lùi tối đa khi tháng liền kề không có phát sinh. */
const TRANSFER_PRICE_LOOKBACK_MONTHS = 12;

/** Loại mặt hàng mua về dùng nguyên (không chế biến): giá điều chuyển theo phiếu nhập mua. */
const PURCHASED_ITEM_TYPES = new Set(["RAW_MATERIAL", "PACKAGING", "GOODS", "UNIFORM"]);
const isPurchasedItemType = (itemType: string) => PURCHASED_ITEM_TYPES.has(String(itemType || "").toUpperCase());

/**
 * Luật ĐƠN GIÁ ĐIỀU CHUYỂN (khách chốt 27/09/2026) — phần thuần để test bằng node --test.
 *
 * - Nguyên liệu, bao bì, hàng hóa, đồng phục (hàng mua về): đơn giá NHẬP MUA gần nhất trong tháng của phiếu điều chuyển (ưu tiên
 *   phiếu mua cùng ngày hoặc trước đó, chưa có thì lấy phiếu mua sau trong tháng); trong
 *   tháng không mua thì lấy giá bình quân (Σ tiền / Σ lượng) nhập mua của tháng liền kề
 *   trước, tháng đó không mua thì lùi tiếp tới tháng gần nhất có mua.
 * - Bán thành phẩm: giá vốn trong tháng = bình quân các phiếu NHẬP CHẾ BIẾN của tháng (phụ
 *   thuộc việc rã BOM trong tháng); tháng chưa rã thì lấy tháng gần nhất đã rã.
 * - Nhóm khác (CCDC…): không có luật riêng, trả 0 để caller dùng giá bình quân kho.
 *
 * `lines` là phiếu NHAP_MUA (nguyên liệu, bao bì) hoặc NHAP_CHE_BIEN (bán thành phẩm) của
 * mặt hàng, đã lọc đơn giá > 0. Trả 0 khi không tìm được giá.
 */
export function pickTransferUnitCost(input: { itemType: string; transactionDate: Date; lines: TransferPriceLine[] }) {
  const { itemType, transactionDate, lines } = input;
  const monthStart = utcMonthStart(transactionDate);
  const nextMonthStart = utcMonthStart(transactionDate, 1);
  const inMonth = lines.filter((line) => line.transactionDate >= monthStart && line.transactionDate < nextMonthStart);

  if (isPurchasedItemType(itemType)) {
    if (inMonth.length > 0) {
      const onOrBefore = inMonth.filter((line) => line.transactionDate <= transactionDate);
      const pool = onOrBefore.length > 0 ? onOrBefore : inMonth;
      const nearest = pool.reduce((best, line) => (
        Math.abs(line.transactionDate.getTime() - transactionDate.getTime()) < Math.abs(best.transactionDate.getTime() - transactionDate.getTime())
          ? line
          : best
      ));
      return nearest.unitCost;
    }
  } else if (itemType === "SEMI_FINISHED") {
    const average = weightedAverage(inMonth);
    if (average > 0) return average;
  } else {
    return 0;
  }

  for (let back = 1; back <= TRANSFER_PRICE_LOOKBACK_MONTHS; back += 1) {
    const from = utcMonthStart(transactionDate, -back);
    const to = utcMonthStart(transactionDate, -back + 1);
    const average = weightedAverage(lines.filter((line) => line.transactionDate >= from && line.transactionDate < to));
    if (average > 0) return average;
  }
  return 0;
}

/** Đọc phiếu nhập cần cho luật đơn giá điều chuyển rồi giao cho pickTransferUnitCost. */
export async function transferUnitCostByRule(tx: Tx, item: { id: string; itemType: string }, transactionDate: Date) {
  const sourceType = isPurchasedItemType(item.itemType)
    ? "NHAP_MUA"
    : item.itemType === "SEMI_FINISHED" ? "NHAP_CHE_BIEN" : null;
  if (!sourceType) return 0;
  const rows = await tx.inventoryTransactionLine.findMany({
    where: {
      itemId: item.id,
      unitCost: { gt: 0 },
      transaction: {
        transactionType: sourceType,
        deletedAt: null,
        transactionDate: {
          gte: utcMonthStart(transactionDate, -TRANSFER_PRICE_LOOKBACK_MONTHS),
          lt: utcMonthStart(transactionDate, 1),
        },
      },
    },
    select: { quantity: true, unitCost: true, totalCost: true, transaction: { select: { transactionDate: true } } },
  });
  const lines: TransferPriceLine[] = rows.map((row) => ({
    transactionDate: row.transaction.transactionDate,
    quantity: row.quantity,
    unitCost: row.unitCost,
    totalCost: row.totalCost,
  }));
  return pickTransferUnitCost({ itemType: item.itemType, transactionDate, lines });
}

/**
 * Đơn giá GẦN NHẤT đã biết của một mặt hàng (quy về ĐVT tồn kho), dùng làm giá điều chuyển khi
 * kho nguồn chưa có giá vốn bình quân. Thứ tự ưu tiên:
 *   1. phiếu NHẬP MUA gần nhất;
 *   2. phiếu nhập khác có đơn giá gần nhất (nhập khác, kiểm kê, chế biến — BTP chỉ có giá ở đây)
 *      hoặc phiếu điều chuyển trước đó đã mang giá;
 *   3. giá bình quân đang có ở kho khác (tồn đầu kỳ khai ở kho khác đi vào đây);
 *   4. đơn giá khai trên số dư tồn kho đầu kỳ.
 * Không có gì thì trả 0 — điều chuyển 0 đồng (khách chốt 26/09/2026).
 */
export async function latestKnownUnitCost(tx: Tx, itemId: string, excludeWarehouseCode?: string) {
  const purchase = await tx.inventoryTransactionLine.findFirst({
    where: { itemId, unitCost: { gt: 0 }, transaction: { transactionType: "NHAP_MUA", deletedAt: null } },
    orderBy: { transaction: { transactionDate: "desc" } },
    select: { unitCost: true },
  });
  if (purchase?.unitCost) return purchase.unitCost;

  const inbound = await tx.inventoryTransactionLine.findFirst({
    where: {
      itemId,
      unitCost: { gt: 0 },
      transaction: {
        deletedAt: null,
        OR: [{ transactionType: { startsWith: "NHAP_" } }, { transactionType: "DIEU_CHUYEN" }],
      },
    },
    orderBy: { transaction: { transactionDate: "desc" } },
    select: { unitCost: true },
  });
  if (inbound?.unitCost) return inbound.unitCost;

  const balance = await tx.inventoryBalance.findFirst({
    where: { itemId, averageCost: { gt: 0 }, ...(excludeWarehouseCode ? { warehouseCode: { not: excludeWarehouseCode } } : {}) },
    orderBy: { updatedAt: "desc" },
    select: { averageCost: true },
  });
  if (balance?.averageCost) return balance.averageCost;

  const item = await tx.inventoryItem.findUnique({ where: { id: itemId }, select: { code: true } });
  if (!item) return 0;
  const opening = await tx.openingBalance.findFirst({
    where: { balanceType: "INVENTORY", objectCode: item.code, unitCost: { gt: 0 }, deletedAt: null },
    orderBy: { period: "desc" },
    select: { unitCost: true },
  });
  return opening?.unitCost || 0;
}

async function resolveStockLine(tx: Tx, line: StockLineInput) {
  const itemId = text(line.itemId);
  const itemCode = text(line.itemCode).toUpperCase();
  // Lọc quy đổi đã xoá mềm: quan hệ lồng không được lớp xoá mềm lọc tự động, không lọc tay thì
  // ĐVT người dùng đã xoá vẫn được chấp nhận và vẫn nhân tỷ lệ vào phiếu kho.
  const conversionFilter = { unitConversions: { where: { deletedAt: null } } } as const;
  const item = itemId
    ? await tx.inventoryItem.findUnique({ where: { id: itemId }, include: conversionFilter })
    : await tx.inventoryItem.findUnique({ where: { code: itemCode }, include: conversionFilter });

  if (!item) stockError(`Khong tim thay mat hang ${itemCode || itemId}`);
  if (item.status !== "ACTIVE") stockError(`Mat hang ${item.code} dang ngung hoat dong`);

  const inputQuantity = numberValue(line.inputQuantity ?? line.quantity);
  if (inputQuantity <= 0) stockError(`So luong cua ${item.code} phai lon hon 0`);

  const rawUnitCode = text(line.inputUnitCode ?? line.unitCode) || item.unit;
  const normalizedUnitCode = rawUnitCode.toUpperCase();
  const conversion = item.unitConversions.find((unit) => unit.unitCode.toUpperCase() === normalizedUnitCode);
  const isBaseUnit = normalizedUnitCode === item.unit.toUpperCase();
  if (!conversion && !isBaseUnit) {
    stockError(`DVT ${rawUnitCode} khong ton tai trong quy doi cua mat hang ${item.code}`);
  }

  // Ghi số theo ĐÚNG ĐVT tồn kho thì tỷ lệ luôn là 1, kể cả khi danh mục có dòng quy đổi
  // khai sai "1 LIT = 1000 LIT" (xem lib/unit-conversion.ts) — nếu không, nhận 1.000 lít
  // sẽ cộng 1.000.000 lít vào tồn kho.
  const conversionRate = isBaseUnit ? 1 : safeConversionRate(item.unit, conversion);

  const inputUnitCost = numberValue(line.inputUnitCost ?? line.unitCost);

  /**
   * Thue tinh tren SO LUONG x DON GIA KHAI TREN PHIEU, dung cong thuc khach chot
   * ("Thanh tien sau thue = Thanh tien truoc thue x (1 + thue suat)"), va nhan so khai de
   * neu hoa don NCC tron khac.
   *
   * KHONG tinh tren `totalCost` sau dinh gia: dong don gia 0 (hang khuyen mai, tang kem)
   * duoc dinh gia lai theo binh quan cua kho de gia von khong tut, nhung NCC khong xuat hoa
   * don cho hang tang nen khong co dong thue nao phai tra.
   */
  // Chiết khấu trừ TRƯỚC thuế (khách 26/10/2026): thuế và giá nhập kho tính trên tiền hàng sau chiết khấu.
  const gross = roundVnd(inputQuantity * inputUnitCost);
  const discount = resolveDiscount(gross, line.discountRate, line.discountAmount);
  if (!discount.ok) stockError(`${discount.reason} (${item.code})`);
  const amountBeforeTax = gross - discount.amount;
  const declaredVat = line.vatAmount === undefined || line.vatAmount === null || text(line.vatAmount) === ""
    ? null
    : numberValue(line.vatAmount);
  const vat = resolveVatAmount({ amountBeforeTax, rate: line.vatRate ?? null, declared: declaredVat });
  if (!vat.ok) {
    if (vat.reason === "NEGATIVE") stockError(`Tien thue cua ${item.code} khong duoc am`);
    if (vat.reason === "NO_RATE") {
      stockError(`Dong ${item.code} dang de thue suat KKKNT/0% nen khong co tien thue. Chon thue suat GTGT truoc roi hay khai tien thue theo hoa don`);
    }
    stockError(`Tien thue khai cho ${item.code} (${numberValue(declaredVat)}) lech qua xa so tu tinh (${vat.computed}). Kiem lai: o nay chi de sua vai dong chenh lech lam tron cua hoa don, khong phai o thanh tien`);
  }

  return {
    item,
    itemId: item.id,
    inputQuantity,
    inputUnitCode: conversion?.unitName || rawUnitCode,
    conversionRate,
    quantity: inputQuantity * conversionRate,
    inputUnitCost: inputUnitCost || null,
    unitCost: inputUnitCost > 0 ? (discount.amount > 0 ? amountBeforeTax / (inputQuantity * conversionRate) : inputUnitCost / conversionRate) : 0,
    vatRate: line.vatRate ?? null,
    vatAmount: vat.vatAmount,
    discountRate: discount.rate,
    discountAmount: discount.amount,
    note: text(line.note) || null,
  };
}

/**
 * Phần tính thuần của một lần cộng/trừ tồn — tách ra khỏi DB để test được bằng node --test.
 *
 * `allowNegative` là luật XUẤT ÂM (khách chốt 22/09/2026): phiếu XUAT_* vẫn ghi được khi kho
 * chưa có tồn, vì nghiệp vụ "rã bom" phải chạy cho cả những mã chưa kịp khai tồn đầu kỳ.
 * Tồn xuống âm chính là số nợ kho đang thiếu, để kế toán nhìn thấy mà đi khai bù — chứ không
 * phải cái cớ để chặn cả lần rã. Từ 26/09/2026 điều chuyển kho cũng được xuất âm (khách chốt):
 * kho đi âm đúng bằng phần chưa khai tồn, kho nhận ghi theo giá điều chuyển như bình thường.
 * Cờ này giữ lại cho phiếu NHẬP (nhập không bao giờ làm âm) và cho test thuần.
 */
export function computeBalanceChange(input: {
  currentQuantity: number;
  currentAverage: number;
  quantity: number;
  unitCost: number;
  direction: "IN" | "OUT";
}) {
  const { currentQuantity, currentAverage, quantity, direction } = input;
  const effectiveUnitCost = input.unitCost > 0 ? input.unitCost : currentAverage;
  const newQuantity = direction === "IN" ? currentQuantity + quantity : currentQuantity - quantity;
  /**
   * Nhập vào lúc tồn đang ÂM (hoặc bằng 0) thì lấy thẳng giá lô nhập, không bình quân với
   * phần âm: phần âm là hàng đã xuất mà chưa có giá, giá trị của nó bằng 0 chứ không âm tiền.
   * Bình quân kiểu cũ ((-50 x 0) + 100 x 30.000) / 50 sẽ thổi giá vốn lên gấp đôi giá mua.
   */
  const averageCost = direction !== "IN"
    ? currentAverage
    : currentQuantity > 0.000001
      ? (newQuantity > 0.000001 ? ((currentQuantity * currentAverage) + (quantity * effectiveUnitCost)) / newQuantity : currentAverage)
      : (effectiveUnitCost > 0 ? effectiveUnitCost : currentAverage);

  return {
    newQuantity,
    averageCost,
    unitCost: effectiveUnitCost,
    totalCost: quantity * effectiveUnitCost,
    /** Phần tồn bị âm sau bút toán này (0 nếu vẫn dương) — để báo lại cho người dùng. */
    negativeQuantity: newQuantity < -0.000001 ? -newQuantity : 0,
  };
}

async function applyBalanceChange(
  tx: Tx,
  itemId: string,
  warehouseCode: string,
  quantity: number,
  unitCost: number,
  direction: "IN" | "OUT",
  allowNegative = false,
) {
  // Khoá dòng tồn trước khi đọc: hai phiếu chạy song song sẽ xếp hàng thay vì cùng đọc
  // một số tồn rồi cùng ghi đè (lost update — xuất 16.000 khỏi kho 10.000 mà không ai báo lỗi).
  // Dòng chưa tồn tại thì không khoá được, nhưng nhánh tạo mới đã có unique (itemId, warehouseCode) chặn.
  await tx.$queryRaw`SELECT "id" FROM "InventoryBalance" WHERE "itemId" = ${itemId} AND "warehouseCode" = ${warehouseCode} FOR UPDATE`;
  const balance = await tx.inventoryBalance.findUnique({
    where: { itemId_warehouseCode: { itemId, warehouseCode } },
  });
  const change = computeBalanceChange({
    currentQuantity: balance?.quantity || 0,
    currentAverage: balance?.averageCost || 0,
    quantity,
    unitCost,
    direction,
  });
  // Chỉ chặn ở chiều XUẤT. Nhập vào kho đang âm (rã BOM đã xuất âm trước) mà chưa bù hết
  // phần âm thì tồn vẫn âm — đó là nhập bù, không phải xuất vượt tồn, không được chặn.
  if (change.negativeQuantity > 0 && direction === "OUT" && !allowNegative) {
    const item = await tx.inventoryItem.findUnique({ where: { id: itemId }, select: { code: true } });
    stockError(`Ton kho cua ${item?.code || itemId} o kho ${warehouseCode} khong du de xuat (thieu ${change.negativeQuantity})`);
  }

  await tx.inventoryBalance.upsert({
    where: { itemId_warehouseCode: { itemId, warehouseCode } },
    create: { itemId, warehouseCode, quantity: change.newQuantity, averageCost: change.averageCost },
    update: { quantity: change.newQuantity, averageCost: change.averageCost },
  });

  return { unitCost: change.unitCost, totalCost: change.totalCost, negativeQuantity: change.negativeQuantity };
}

/**
 * Trả lại tồn kho phần mà một phiếu đã cộng/trừ — dùng khi xoá phiếu hoặc sửa phiếu.
 *
 * Trừ ngược đúng số lượng và đúng GIÁ TRỊ đã ghi trên dòng, nên số tồn và tổng giá trị kho
 * luôn khớp tuyệt đối dù phiếu nằm ở giữa kỳ. Giá vốn của những phiếu xuất phát sinh SAU vẫn
 * giữ số lịch sử của chúng — đúng tinh thần bình quân gia quyền, sửa quá khứ không đi định giá
 * lại các lần xuất đã chốt. Nhờ vậy không cần luật "chỉ xoá được phiếu cuối cùng" như trước.
 */
export async function reverseStockEffect(
  tx: Tx,
  transaction: {
    code: string;
    transactionType: string;
    warehouseCode: string;
    toWarehouseCode: string | null;
    lines: Array<{ itemId: string; quantity: number; totalCost: number }>;
  },
) {
  type Reversal = { itemId: string; warehouseCode: string; direction: "IN" | "OUT"; quantity: number; totalCost: number };
  const reversals = new Map<string, Reversal>();
  const add = (itemId: string, warehouseCode: string, direction: "IN" | "OUT", quantity: number, totalCost: number) => {
    const key = `${itemId}|${warehouseCode}|${direction}`;
    const current = reversals.get(key) || { itemId, warehouseCode, direction, quantity: 0, totalCost: 0 };
    current.quantity += quantity;
    current.totalCost += totalCost;
    reversals.set(key, current);
  };
  for (const line of transaction.lines) {
    if (transaction.transactionType === "DIEU_CHUYEN") {
      add(line.itemId, transaction.warehouseCode, "OUT", line.quantity, line.totalCost);
      if (transaction.toWarehouseCode) add(line.itemId, transaction.toWarehouseCode, "IN", line.quantity, line.totalCost);
    } else if (isInboundStockType(transaction.transactionType)) {
      add(line.itemId, transaction.warehouseCode, "IN", line.quantity, line.totalCost);
    } else {
      add(line.itemId, transaction.warehouseCode, "OUT", line.quantity, line.totalCost);
    }
  }

  for (const reversal of reversals.values()) {
    await tx.$queryRaw`SELECT "id" FROM "InventoryBalance" WHERE "itemId" = ${reversal.itemId} AND "warehouseCode" = ${reversal.warehouseCode} FOR UPDATE`;
    const balance = await tx.inventoryBalance.findUnique({
      where: { itemId_warehouseCode: { itemId: reversal.itemId, warehouseCode: reversal.warehouseCode } },
    });
    const currentQuantity = balance?.quantity || 0;
    const currentAverage = balance?.averageCost || 0;
    const currentValue = currentQuantity * currentAverage;
    // Phiếu đã làm tồn TĂNG -> hoàn kho là GIẢM lại, và ngược lại.
    const newQuantity = reversal.direction === "IN" ? currentQuantity - reversal.quantity : currentQuantity + reversal.quantity;
    /**
     * Hoàn kho KHÔNG chặn ở mức 0 nữa (luật xuất âm, khách chốt 22/09/2026): bỏ một phiếu nhập
     * mà hàng của nó đã xuất ra rồi thì tồn xuống âm đúng bằng phần đang thiếu — chấp nhận
     * được, và là cách duy nhất để hoàn tác được một lần rã chạy trên kho đang âm. Cắt về 0
     * như trước còn tệ hơn: số lượng mất im lặng, tồn với giá trị kho lệch nhau vĩnh viễn.
     */
    const newValue = reversal.direction === "IN" ? currentValue - reversal.totalCost : currentValue + reversal.totalCost;
    const averageCost = newQuantity > 0.000001 ? Math.max(newValue / newQuantity, 0) : currentAverage;
    await tx.inventoryBalance.upsert({
      where: { itemId_warehouseCode: { itemId: reversal.itemId, warehouseCode: reversal.warehouseCode } },
      create: { itemId: reversal.itemId, warehouseCode: reversal.warehouseCode, quantity: newQuantity, averageCost },
      update: { quantity: newQuantity, averageCost },
    });
  }
  return [...reversals.values()];
}

/**
 * Chi phí mua hàng (khách chốt 13/10/2026): phân bổ theo tiền hàng trước thuế từng dòng rồi cộng vào
 * giá nhập kho — `unitCost` = (tiền hàng + phần phân bổ) ÷ SL tồn. `inputUnitCost` giữ đơn giá NCC.
 */
function withPurchaseCost<T extends { inputQuantity: number; inputUnitCost: number | null; quantity: number; unitCost: number; discountAmount?: number }>(
  transactionType: string,
  cost: number | null | undefined,
  lines: T[],
) {
  const purchaseCost = PURCHASE_COST_TYPES.has(transactionType) ? roundVnd(Math.max(0, Number(cost) || 0)) : 0;
  // Tiền hàng SAU chiết khấu — chi phí mua hàng chia theo số này và cộng vào trên số này.
  const amountOf = (line: T) => roundVnd(line.inputQuantity * (line.inputUnitCost || 0)) - (line.discountAmount || 0);
  const shares = allocatePurchaseCost(purchaseCost, lines.map((line) => ({ amount: amountOf(line), quantity: line.quantity })));
  return {
    purchaseCost,
    lines: lines.map((line, index) => {
      const share = shares[index] || 0;
      if (!(share > 0) || !(line.quantity > 0)) return { ...line, purchaseCostShare: 0 };
      return { ...line, unitCost: (amountOf(line) + share) / line.quantity, purchaseCostShare: share };
    }),
  };
}

/**
 * Thuế GTGT đầu vào CỘNG vào giá nhập kho (khách chốt 21/10/2026, đảo luật 21/09): doanh thu đã gồm
 * thuế GTGT đầu ra nên giá vốn lấy SAU thuế. Đơn giá tồn kho = (tiền hàng + chi phí mua phân bổ +
 * thuế) ÷ SL; công nợ NCC không đổi (lib/purchase-payable tính từ đơn giá khai + thuế, không từ
 * totalCost). Hàng tặng 0 đ không có thuế nên không đổi.
 */
export function withInputVat<T extends { quantity: number; unitCost: number; vatAmount?: number | null }>(transactionType: string, lines: T[]) {
  if (!isInboundStockType(transactionType)) return lines;
  return lines.map((line) => {
    const vat = Number(line.vatAmount) || 0;
    if (!(vat > 0) || !(line.quantity > 0) || !(line.unitCost > 0)) return line;
    return { ...line, unitCost: (line.unitCost * line.quantity + vat) / line.quantity };
  });
}

export async function postInventoryTransaction(tx: Tx, input: PostInventoryTransactionInput) {
  const transactionType = normalizeStockTransactionType(input.transactionType);
  if (!isStockTransactionType(transactionType)) stockError("Loai giao dich kho khong hop le");
  if (!input.branchCode || !input.warehouseCode) stockError("Cua hang va kho la bat buoc");
  if (transactionType === "DIEU_CHUYEN" && !input.toWarehouseCode) stockError("Dieu chuyen kho bat buoc co kho nhan");
  if (transactionType === "DIEU_CHUYEN" && input.toWarehouseCode === input.warehouseCode) {
    stockError("Kho xuat va kho nhan khong duoc giong nhau");
  }
  if (!input.lines.length) stockError("Can it nhat mot dong mat hang");

  // Nhập mua đơn giá 0 là hợp lệ: hàng khuyến mãi / tặng kèm nhận về đúng 0 đ (khách chốt
  // 20/09/2026). Dòng 0 đ được tính theo giá bình quân đang có của kho như mọi phiếu nhập khác,
  // nên giá vốn tồn kho không bị kéo xuống bởi hàng tặng.
  const resolvedLines = [];
  for (const line of input.lines) {
    resolvedLines.push(await resolveStockLine(tx, line));
  }
  const priced = withPurchaseCost(transactionType, input.purchaseCost, resolvedLines);

  const valuedLines = [];
  for (const line of withInputVat(transactionType, priced.lines)) {
    if (isInboundStockType(transactionType)) {
      const valued = await applyBalanceChange(tx, line.itemId, input.warehouseCode, line.quantity, line.unitCost, "IN");
      valuedLines.push({ ...line, unitCost: valued.unitCost, totalCost: valued.totalCost });
    } else if (isOutboundStockType(transactionType)) {
      // Phiếu xuất được phép đẩy tồn xuống âm (xem computeBalanceChange).
      const valued = await applyBalanceChange(tx, line.itemId, input.warehouseCode, line.quantity, line.unitCost, "OUT", true);
      valuedLines.push({ ...line, unitCost: valued.unitCost, totalCost: valued.totalCost });
    } else {
      // Điều chuyển cũng được đẩy tồn kho đi xuống âm (khách chốt 26/09/2026).
      const outValue = await applyBalanceChange(tx, line.itemId, input.warehouseCode, line.quantity, line.unitCost, "OUT", true);
      // Giá điều chuyển theo luật riêng (pickTransferUnitCost): nguyên liệu/bao bì theo giá
      // mua gần nhất trong tháng, BTP theo giá vốn rã BOM trong tháng. Luật không ra giá thì
      // mới tới bình quân kho nguồn, rồi đơn giá gần nhất đã biết — không chặn cứng người dùng.
      let transferUnitCost = await transferUnitCostByRule(tx, line.item, input.transactionDate);
      if (transferUnitCost <= 0) transferUnitCost = outValue.unitCost;
      if (transferUnitCost <= 0) transferUnitCost = await latestKnownUnitCost(tx, line.itemId, input.warehouseCode);
      // Không còn giá nào để lấy thì điều chuyển 0 đồng (khách chốt 26/09/2026): kho nhận
      // sẽ nhận giá khi khai tồn / nhập mua bù, giống hệ quả của luật xuất âm ở phiếu xuất.
      await applyBalanceChange(tx, line.itemId, input.toWarehouseCode || "", line.quantity, transferUnitCost, "IN");
      valuedLines.push({ ...line, unitCost: transferUnitCost, totalCost: transferUnitCost * line.quantity });
    }
  }

  const created = await tx.inventoryTransaction.create({
    data: {
      importBatchId: input.importBatchId || null,
      code: input.code,
      transactionType,
      subType: input.subType || null,
      transactionDate: input.transactionDate,
      branchCode: input.branchCode,
      warehouseCode: input.warehouseCode,
      toWarehouseCode: transactionType === "DIEU_CHUYEN" ? input.toWarehouseCode : null,
      toBranchCode: transactionType === "DIEU_CHUYEN" ? input.toBranchCode || null : null,
      internalReceivableDebtCode: input.internalReceivableDebtCode || null,
      internalPayableDebtCode: input.internalPayableDebtCode || null,
      referenceType: input.referenceType || null,
      referenceId: input.referenceId || null,
      referenceCode: input.referenceCode || null,
      partnerCode: input.partnerCode || null,
      purchaseCost: priced.purchaseCost,
      pnlItemCode: transactionType === "XUAT_KHAC" ? input.pnlItemCode || null : null,
      note: input.note || null,
      createdBy: input.createdBy || null,
      lines: {
        create: valuedLines.map((line) => ({
          itemId: line.itemId,
          inputQuantity: line.inputQuantity,
          inputUnitCode: line.inputUnitCode,
          conversionRate: line.conversionRate,
          quantity: line.quantity,
          inputUnitCost: line.inputUnitCost,
          unitCost: line.unitCost,
          totalCost: line.totalCost,
          vatRate: line.vatRate,
          vatAmount: line.vatAmount,
          purchaseCostShare: line.purchaseCostShare,
          discountRate: line.discountRate,
          discountAmount: line.discountAmount,
          note: line.note,
        })),
      },
    },
    include: { lines: { include: { item: true } } },
  });
  // Điều chuyển / huỷ / xuất khác có bán thành phẩm có định lượng: vào hàng chờ rã để kho xuất
  // chế biến phần xuất đi (lib/explosion-sources.ts). Đặt ở đây nên lập tay, import, huỷ theo
  // định lượng... mọi đường tạo phiếu đều vào hàng chờ như nhau.
  if (isExplosionIssueType(transactionType)) {
    created.explosionStatus = await refreshTransferExplosionStatus(tx, created.id);
  }
  // Dòng đã định giá theo ĐÚNG thứ tự dòng gửi vào (`created.lines` đọc lại từ DB không chắc giữ thứ
  // tự) — nhận gộp nhiều PO một phiếu cần biết dòng nào của PO nào để tách công nợ.
  return Object.assign(created, { inputOrderLines: valuedLines });
}

/**
 * Ghi đè nội dung một phiếu kho đã lưu (sửa phiếu).
 *
 * Hoàn tác tác động tồn kho của bản CŨ rồi ghi bản MỚI y như lúc lập phiếu, nên sửa được phiếu
 * nằm giữa kỳ mà tồn kho và tổng giá trị kho vẫn khớp. Dòng xuất được định giá lại theo bình
 * quân hiện hành sau khi đã hoàn tác — tức là đúng mặt bằng giá của kho tại thời điểm sửa.
 */
export type RepostStockInput = {
  transactionDate: Date;
  branchCode: string;
  warehouseCode: string;
  toWarehouseCode?: string | null;
  toBranchCode?: string | null;
  partnerCode?: string | null;
  subType?: string | null;
  referenceCode?: string | null;
  note?: string | null;
  /** Chi phí mua hàng (phiếu nhập mua); `undefined` = giữ số đang có của phiếu. */
  purchaseCost?: number | null;
  lines: StockLineInput[];
};

export async function repostInventoryTransaction(
  tx: Tx,
  current: {
    id: string;
    code: string;
    transactionType: string;
    warehouseCode: string;
    toWarehouseCode: string | null;
    purchaseCost?: number | null;
    lines: Array<{ itemId: string; quantity: number; totalCost: number }>;
  },
  input: RepostStockInput,
) {
  const transactionType = current.transactionType;
  if (!input.lines.length) stockError("Can it nhat mot dong mat hang");
  if (transactionType === "DIEU_CHUYEN" && !input.toWarehouseCode) stockError("Dieu chuyen kho bat buoc co kho nhan");
  if (transactionType === "DIEU_CHUYEN" && input.toWarehouseCode === input.warehouseCode) {
    stockError("Kho xuat va kho nhan khong duoc giong nhau");
  }

  await reverseStockEffect(tx, current);

  /**
   * Phiếu XUẤT / ĐIỀU CHUYỂN sửa lại thì KHÔNG nhận đơn giá gửi lên: giá của nó là bình quân kho
   * (điều chuyển theo luật giá điều chuyển). Trước đây hộp thoại Sửa gửi lại ô "Đơn giá" — vốn là
   * giá theo ĐVT TỒN (đ/gr) — như giá của ĐVT nhập (đ/chai), resolveStockLine chia tiếp cho hệ số
   * quy đổi: bấm Lưu không đổi gì mà phiếu hủy 2 chai tương ớt rớt từ 64.000 đ xuống 77 đ
   * (khách báo 27/09/2026). Phiếu NHẬP vẫn nhận đơn giá khai như cũ.
   */
  const lines = isInboundStockType(transactionType)
    ? input.lines
    : input.lines.map((line) => ({ ...line, inputUnitCost: null, unitCost: null, vatRate: null, vatAmount: null, discountRate: null, discountAmount: null }));
  const resolvedLines = [];
  for (const line of lines) resolvedLines.push(await resolveStockLine(tx, line));
  const priced = withPurchaseCost(transactionType, input.purchaseCost ?? current.purchaseCost ?? 0, resolvedLines);

  const valuedLines = [];
  for (const line of withInputVat(transactionType, priced.lines)) {
    if (isInboundStockType(transactionType)) {
      const valued = await applyBalanceChange(tx, line.itemId, input.warehouseCode, line.quantity, line.unitCost, "IN");
      valuedLines.push({ ...line, unitCost: valued.unitCost, totalCost: valued.totalCost });
    } else if (isOutboundStockType(transactionType)) {
      // Phiếu xuất được phép đẩy tồn xuống âm (xem computeBalanceChange).
      const valued = await applyBalanceChange(tx, line.itemId, input.warehouseCode, line.quantity, line.unitCost, "OUT", true);
      valuedLines.push({ ...line, unitCost: valued.unitCost, totalCost: valued.totalCost });
    } else {
      // Điều chuyển cũng được đẩy tồn kho đi xuống âm (khách chốt 26/09/2026).
      const outValue = await applyBalanceChange(tx, line.itemId, input.warehouseCode, line.quantity, line.unitCost, "OUT", true);
      let transferUnitCost = await transferUnitCostByRule(tx, line.item, input.transactionDate);
      if (transferUnitCost <= 0) transferUnitCost = outValue.unitCost;
      if (transferUnitCost <= 0) transferUnitCost = await latestKnownUnitCost(tx, line.itemId, input.warehouseCode);
      // Không còn giá nào thì điều chuyển 0 đồng (khách chốt 26/09/2026), không chặn.
      await applyBalanceChange(tx, line.itemId, input.toWarehouseCode || "", line.quantity, transferUnitCost, "IN");
      valuedLines.push({ ...line, unitCost: transferUnitCost, totalCost: transferUnitCost * line.quantity });
    }
  }

  await tx.inventoryTransactionLine.deleteMany({ where: { transactionId: current.id } });
  const updated = await tx.inventoryTransaction.update({
    where: { id: current.id },
    data: {
      transactionDate: input.transactionDate,
      branchCode: input.branchCode,
      warehouseCode: input.warehouseCode,
      toWarehouseCode: transactionType === "DIEU_CHUYEN" ? input.toWarehouseCode || null : null,
      toBranchCode: transactionType === "DIEU_CHUYEN" ? input.toBranchCode || null : null,
      subType: input.subType ?? null,
      partnerCode: input.partnerCode || null,
      purchaseCost: priced.purchaseCost,
      referenceCode: input.referenceCode || null,
      note: input.note || null,
      lines: {
        create: valuedLines.map((line) => ({
          itemId: line.itemId,
          inputQuantity: line.inputQuantity,
          inputUnitCode: line.inputUnitCode,
          conversionRate: line.conversionRate,
          quantity: line.quantity,
          inputUnitCost: line.inputUnitCost,
          unitCost: line.unitCost,
          totalCost: line.totalCost,
          vatRate: line.vatRate,
          vatAmount: line.vatAmount,
          purchaseCostShare: line.purchaseCostShare,
          discountRate: line.discountRate,
          discountAmount: line.discountAmount,
          note: line.note,
        })),
      },
    },
    include: { lines: { include: { item: true } } },
  });
  // Dòng theo ĐÚNG thứ tự gửi lên (dòng đọc lại từ DB không giữ thứ tự) — sửa phiếu nhận PO cần khớp từng dòng.
  return Object.assign(updated, { inputOrderLines: valuedLines });
}
