import { COMBO_CHILDREN_START, pairComboRows } from "@/lib/combo-children";
import { createHash } from "node:crypto";
import { WALLET_FEE_SOURCE_TYPE, walletFeeSourcePrefix } from "@/lib/wallet-fee-journal";
import { Prisma } from "@prisma/custom-client";
import { prisma, prismaRaw, type RawTxClient, type TxClient } from "@/lib/prisma";
import { assertPeriodOpen as assertAccountingPeriodOpen, buildAllocationSchedules, isPeriodLocked, periodFromDate, roundPeriodCount } from "@/lib/phase3";
import { ensureDefaultAccounts } from "@/lib/accounting";
import { INVENTORY_ITEM_UPDATE_TEMPLATE, isMasterDataImportType, normalizeHeader, type ImportType } from "@/lib/import-templates";
import { normalizeGoodsGroup } from "@/lib/goods-group";
import { parseImportDate, sourceLinesOf, type ParsedImportRow } from "@/lib/import-parser";
import { areaSplitsOf } from "@/lib/revenue-area";
import { withVietnamTime } from "@/lib/import-date";
import { latestKnownUnitCost, normalizeStockTransactionType, postInventoryTransaction } from "@/lib/inventory-stock";
import { parseVatRate } from "@/lib/inventory-vat";
import { createPurchasePayable, removePurchasePayables } from "@/lib/purchase-payable";
import { postStockTransfer } from "@/lib/inventory-transfer";
import { writeAuditLog } from "@/lib/audit-log";
import { ensureRevenuePosReference, revenuePosReferenceKey } from "@/lib/revenue-pos-reference";
import { buildRevenueDepartmentResolver } from "@/lib/revenue-department";
import { buildRevenueSourceResolver, cleanRevenueSourceInput, ensureRevenueCategories, loadNonInventoryRevenueGroups, loadRevenueCategoryIndex, pickRevenueSource, tracksInventory } from "@/lib/revenue-source";
import { normalizeCashflowCategoryType } from "@/lib/voucher-rules";
import { documentCodeSeries, nextSeqFromCodes, voucherCodePrefix } from "@/lib/voucher-code-generator";
import { commonBankValue, groupBankStatementRows } from "@/lib/bank-statement-import";
import { cleanMoneySourceName, normalizeMoneySourceGroup } from "@/lib/money-sources";
import { evaluateBankStatementAutoApproval } from "@/lib/bank-statement-auto-approval";
import { applyVoucherSideEffects } from "@/lib/voucher-side-effects";
import { applyOpeningDeposit } from "@/lib/opening-balance-deposit";
import { openingAssetRecordData } from "@/lib/opening-asset";
import { assertAssetCodeAvailable, nextAssetCode, nextAssetLot } from "@/lib/asset-code-generator";
import { assetAcquisitionJournalCode, assetPayableCode, distributeStocktakeCount } from "@/lib/asset-lot";
import { INVENTORY_ITEM_TYPES, isWarehouseStocktakeItemType } from "@/lib/inventory-scope";
import { EXPLOSION_PENDING, explodedRunOf, semiFinishedWithRecipeChecker } from "@/lib/explosion-sources";
import { nextStockDocCode, nextStocktakeCode } from "@/lib/inventory-stock";
import {
  WALLET_CARD_FEE_CATEGORY_CODE,
  WALLET_GRAB_EXPENSE_CATEGORY_CODE,
  checkWalletFeeRate,
  walletFeeRateMessage,
} from "@/lib/wallet-settlement-allocation";
import { walletRevenueBucket } from "@/lib/wallet-revenue-reconciliation";
import { findStaleWalletSettlements, findWalletSettlementsOnDays } from "@/lib/wallet-settlement-staleness";
import { parseDebtExpenseType } from "@/lib/debt-expense-type";
import {
  MACHINE_VOUCHER_SOURCE_SCOPES,
  MANUAL_VOUCHER_MATCH_DAY_GAP,
  pickManualVoucherForStatement,
} from "@/lib/bank-statement-voucher-match";
import { pickRevenueRowsOfDay, revenueDayKey, revenueDayLabel } from "@/lib/revenue-day-summary";
import { conversionRateForUnit, safeConversionRate } from "@/lib/unit-conversion";
import { outputConversionRateProblem, resolveOutputConversionRate } from "@/lib/recipe-output-rate";
import { applyOpeningInventoryChange } from "@/lib/opening-inventory";

/**
 * Mốc bắt đầu lưu ĐÚNG phút bán (khách 23/11/2026). Dòng doanh thu có phút nạp trước mốc này mang
 * mã tham chiếu tính theo khung 15 phút, nạp lại cùng ngày bằng file mới không bị nhận là trùng —
 * nên chặn theo ngày (xem kiểm tra minuteDays).
 */
const EXACT_MINUTE_SINCE = new Date("2026-11-23T05:30:00Z");

/**
 * Một dòng sao kê không đủ điều kiện lập chứng từ tự động.
 *
 * Trước đây mọi trường hợp như vậy đều ném lỗi thường và làm hỏng cả lô: file 580 dòng chỉ cần
 * một dòng sai khoản mục là không ghi được dòng nào, người dùng chỉ nhận một dòng chữ đỏ. Nay
 * tiền vẫn được ghi nhận (nó đã vào ngân hàng thật), chỉ riêng dòng đó không có chứng từ và
 * được đánh dấu kèm lý do để sửa rồi xử lý lại.
 *
 * Chỉ dùng cho lỗi nghiệp vụ của đúng một dòng. Lỗi database vẫn phải làm hỏng cả lô như cũ,
 * nên tuyệt đối không bắt Error chung ở chỗ gọi.
 */
/**
 * Ô "Mã combo": có BẤT KỲ ký tự nào (kể cả "-") thì dòng đó là món con combo, KHÔNG rã; trống mới rã
 * (khách chốt lại 29/10/2026 — từng đổi "-" thành bán lẻ trong commit dcbaa14, khách bảo ngược).
 */
export function normalizeComboCode(value: unknown) {
  const code = String(value ?? "").trim().toUpperCase();
  // POS xuất "COMBO-3KMQ*112118610" (mã combo * số đơn): chỉ phần trước dấu * mới khớp dòng combo.
  return code.split("*")[0].trim() || code;
}

/** Ghi chú hệ thống trên dòng món con. Câu "không rã" được revenueSkipReason / Đối chiếu bán – rã đọc lại. */
function comboChildNote(comboCode: string, paired: boolean, saleDate: Date) {
  if (paired) return `Món con combo ${comboCode} — rã theo món con (cost về combo)`;
  const realCode = /[\p{L}\p{N}]/u.test(comboCode);
  return realCode && saleDate >= COMBO_CHILDREN_START
    ? `Món con combo ${comboCode} — không rã (file không có dòng combo cùng ngày)`
    : `Món con combo ${comboCode} — không rã (rã theo dòng combo)`;
}

export class BankRowNeedsFixError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BankRowNeedsFixError";
  }
}

/**
 * Câu chỉ đường nối sau lý do "chưa vào sổ" của dòng quyết toán ví.
 *
 * Lý do được lưu nguyên văn vào autoProcessNote và hiện ở ba chỗ (kết quả import, sổ sao kê,
 * Thu chi ngày), nên chính câu này phải nói luôn bấm gì ở đâu — người dùng không tech đọc
 * xong lý do mà không biết làm gì tiếp là tiền nằm ngoài sổ hàng tuần. Nút "Vào sổ" nằm trên
 * dòng sao kê (màn Sổ sao kê), ghi đúng số tiền đã về và để phí tính sau.
 */
const WALLET_NEEDS_FIX_HINT = " Cách xử lý nhanh: mở Sổ sao kê (nút \"Xem giao dịch vừa import\"), tìm dòng có nhãn CHƯA VÀO SỔ và bấm \"Vào sổ\" để ghi nhận đúng số tiền đã về; phí sẽ tính sau khi tiền của ngày đó về đủ.";

function asText(value: unknown) {
  return String(value || "").trim();
}

function asNumber(value: unknown) {
  const numberValue = Number(value || 0);
  return Number.isFinite(numberValue) ? numberValue : 0;
}

function saleHourOf(value: unknown) {
  if (value === null || value === undefined || value === "") return null;
  const hour = Number(value);
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : null;
}

function saleMinuteOf(value: unknown) {
  if (value === null || value === undefined || value === "") return null;
  const minute = Number(value);
  return Number.isInteger(minute) && minute >= 0 && minute <= 59 ? minute : null;
}

/** Số kỳ phân bổ / khấu hao: số lẻ 2 chữ số thập phân (03/10/2026). */
function asPeriods(value: unknown) {
  return roundPeriodCount(asNumber(value));
}

function asInteger(value: unknown) {
  return Math.trunc(asNumber(value));
}

function asFlag(value: unknown) {
  if (typeof value === "boolean") return value;
  return ["1", "TRUE", "YES", "Y", "CO", "CÓ", "BAT BUOC", "BẮT BUỘC"].includes(asText(value).toUpperCase());
}

function asDate(value: unknown) {
  const parsed = parseImportDate(value);
  if (!parsed) throw new Error(`Ngày không hợp lệ: ${String(value || "(trống)")}`);
  return parsed;
}

function normalizeInventoryItemType(value: unknown) {
  const raw = asText(value).toUpperCase();
  const normalized = normalizeHeader(asText(value));
  const aliases: Record<string, string> = {
    material: "RAW_MATERIAL",
    raw: "RAW_MATERIAL",
    nvl: "RAW_MATERIAL",
    "nguyen lieu": "RAW_MATERIAL",
    "raw material": "RAW_MATERIAL",
    btp: "SEMI_FINISHED",
    semi: "SEMI_FINISHED",
    "ban thanh pham": "SEMI_FINISHED",
    "semi finished": "SEMI_FINISHED",
    "semi finished good": "SEMI_FINISHED",
    tp: "FINISHED",
    product: "FINISHED",
    "thanh pham": "FINISHED",
    finished: "FINISHED",
    "finished good": "FINISHED",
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
  return aliases[normalized] || raw;
}

function jsonValue(value: unknown) {
  return JSON.stringify(value, (_key, item) => item instanceof Date ? item.toISOString() : item);
}

function rowFingerprint(importType: ImportType, row: ParsedImportRow) {
  return createHash("sha256")
    .update(`${importType}:${jsonValue(row.values)}`)
    .digest("hex");
}

/**
 * Ngày nhập + đối tác bán của CCDC đầu kỳ (khách 20/10/2026, chỉ để tra nguồn gốc). Có mã mà
 * không ghi tên thì lấy tên trong danh mục Đối tác.
 */
async function openingAssetOrigin(tx: TxClient, values: Record<string, unknown>) {
  const partnerCode = asText(values.partner_code).toUpperCase() || null;
  let partnerName = asText(values.partner_name) || null;
  if (partnerCode && !partnerName) {
    const partner = await tx.masterDataItem.findFirst({ where: { type: "PARTNER", code: partnerCode }, select: { name: true } });
    partnerName = partner?.name || null;
  }
  return { purchaseDate: values.purchase_date ? asDate(values.purchase_date) : null, partnerCode, partnerName };
}

async function nextVoucherCode(
  tx: TxClient,
  voucherType: string,
  voucherDate: Date,
  branchCode: string,
  documentChannel: "CASH" | "BANK",
) {
  // Số thứ tự phải là max + 1 trong ĐÚNG chuỗi mã (loại phiếu + tháng + cửa hàng), không phải
  // COUNT: rollback xoá phiếu làm COUNT tụt xuống và mã cấp lại đâm trúng phiếu còn sống của
  // batch sau — người dùng chỉ thấy "Dữ liệu bị trùng" mà không có cách nào tự gỡ.
  // Hai commit chạy song song vẫn có thể lấy cùng một số; khi đó ràng buộc unique chặn một
  // batch với thông điệp rõ ràng, chạy lại là xong — còn hơn cấp trùng trong im lặng.
  // `deletedAt: undefined` tắt bộ lọc xoá mềm: phiếu trong thùng rác (batch đã rollback, phiếu
  // nháp bị thay khi khớp sao kê) vẫn giữ mã unique, bỏ qua chúng là cấp lại đúng mã đó.
  const prefix = voucherCodePrefix({ voucherType, documentChannel, voucherDate, branchCode });
  const issued = await tx.financialVoucher.findMany({
    where: { code: { startsWith: prefix }, deletedAt: undefined },
    select: { code: true },
  });
  return prefix + String(nextSeqFromCodes(issued.map((row) => row.code), prefix)).padStart(5, "0");
}

/** Cùng luật max + 1 cho mã chuyển tiền (QTVI/CTNB/NOPT nằm ở bảng MoneyTransfer). */
async function nextTransferCode(
  tx: TxClient,
  voucherType: string,
  voucherDate: Date,
  branchCode: string,
) {
  const prefix = voucherCodePrefix({ voucherType, voucherDate, branchCode });
  const issued = await tx.moneyTransfer.findMany({
    where: { code: { startsWith: prefix }, deletedAt: undefined },
    select: { code: true },
  });
  return prefix + String(nextSeqFromCodes(issued.map((row) => row.code), prefix)).padStart(5, "0");
}

type CommitInput = {
  importType: ImportType;
  templateCode: string;
  fileName: string;
  uploadedBy: string;
  branchCode?: string;
  fileChecksum?: string;
  mapping: Record<string, string>;
  rows: ParsedImportRow[];
  expectedMasterType?: string;
  /** Dòng tiêu đề nguyên văn của file — lưu cùng dòng gốc doanh thu POS để xuất lại y như lúc nạp. */
  sourceHeaders?: string[];
};

type RollbackInput = {
  batchId: string;
  actor: string;
  note?: string;
};

function parseStoredJson(value: string | null) {
  if (!value) return {};
  try {
    return JSON.parse(value) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Luật khoá sổ dùng chung (lib/phase3), chỉ đổi lại câu động từ cho đúng ngữ cảnh import. */
async function assertPeriodOpen(
  tx: RawTxClient,
  period: string,
  branchCode?: string | null,
  action: "commit" | "rollback" = "rollback",
) {
  try {
    await assertAccountingPeriodOpen(
      { period, branchCode },
      action === "commit" ? "ghi lô import" : "huỷ lô import",
      tx,
    );
  } catch (error) {
    // Các route import trả thẳng `error.message` cho người dùng chứ không đi qua `apiError`,
    // nên phải bóc tiền tố BUSINESS: ở đây, kẻo câu báo lỗi lộ ra ở dạng thô.
    throw new Error(error instanceof Error ? error.message.replace(/^BUSINESS:/, "") : String(error));
  }
}

async function assertImportPeriodsOpen(tx: RawTxClient, batchId: string, importType: string, action: "commit" | "rollback" = "rollback") {
  if (importType === "BANK_STATEMENT") {
    const rows = await tx.bankStatementTransaction.findMany({ where: { importBatchId: batchId }, select: { transactionDate: true, branchCode: true } });
    for (const row of rows) await assertPeriodOpen(tx, periodFromDate(row.transactionDate), row.branchCode);
  }
  if (importType === "PAYROLL") {
    const rows = await tx.payrollImportRow.findMany({ where: { importBatchId: batchId }, select: { period: true, branchCode: true } });
    for (const row of rows) await assertPeriodOpen(tx, row.period, row.branchCode);
  }
  if (importType === "VOUCHER") {
    const rows = await tx.financialVoucher.findMany({ where: { importBatchId: batchId }, select: { voucherDate: true, branchCode: true } });
    for (const row of rows) await assertPeriodOpen(tx, periodFromDate(row.voucherDate), row.branchCode);
  }
  if (importType === "INTERNAL_TRANSFER") {
    const rows = await tx.moneyTransfer.findMany({ where: { importBatchId: batchId }, select: { transferDate: true, branchCode: true } });
    for (const row of rows) await assertPeriodOpen(tx, periodFromDate(row.transferDate), row.branchCode);
  }
  if (importType === "DEBT_OPENING") {
    const rows = await tx.debtRecord.findMany({ where: { importBatchId: batchId }, select: { documentDate: true, branchCode: true } });
    for (const row of rows) await assertPeriodOpen(tx, periodFromDate(row.documentDate), row.branchCode);
  }
  if (importType === "OPENING_BALANCE") {
    const rows = await tx.importRow.findMany({ where: { importBatchId: batchId }, select: { normalizedJson: true } });
    for (const row of rows) {
      const values = parseStoredJson(row.normalizedJson);
      await assertPeriodOpen(tx, asText(values.period), asText(values.branch_code));
    }
  }
  // Mọi loại import sinh phiếu kho đều chung luật khoá kỳ — kiểm kê/chế biến/hủy trước đây
  // không có nhánh nào nên ghi được vào tháng đã chốt sổ.
  if (["INVENTORY_TRANSACTION", "STOCKTAKE", "PRODUCTION", "WASTE"].includes(importType)) {
    const rows = await tx.inventoryTransaction.findMany({ where: { importBatchId: batchId }, select: { transactionDate: true, branchCode: true } });
    for (const row of rows) await assertPeriodOpen(tx, periodFromDate(row.transactionDate), row.branchCode, action);
  }
  if (importType === "REVENUE_POS") {
    const rows = await tx.revenueImportRow.findMany({ where: { importBatchId: batchId }, select: { saleDate: true, branchCode: true } });
    for (const row of rows) await assertPeriodOpen(tx, periodFromDate(row.saleDate), row.branchCode, action);
  }
  if (importType === "ASSET") {
    const rows = await tx.importRow.findMany({ where: { importBatchId: batchId, targetType: "ASSET" }, select: { normalizedJson: true } });
    for (const row of rows) {
      const values = parseStoredJson(row.normalizedJson);
      const purchaseDate = values.purchase_date ? asDate(values.purchase_date) : null;
      if (purchaseDate) await assertPeriodOpen(tx, periodFromDate(purchaseDate), asText(values.branch_code));
    }
  }
}

async function createStagingRows(
  tx: TxClient,
  batchId: string,
  importType: ImportType,
  rows: ParsedImportRow[],
) {
  await tx.importRow.createMany({
    data: rows.map((row) => ({
      importBatchId: batchId,
      sheetName: row.sheetName,
      sourceRowNumber: row.rowNumber,
      rawJson: jsonValue(row.rawValues),
      normalizedJson: jsonValue(row.values),
      errorJson: row.errors.length ? jsonValue(row.errors) : null,
      rowFingerprint: rowFingerprint(importType, row),
    })),
  });
  const stagingRows = await tx.importRow.findMany({ where: { importBatchId: batchId } });
  return new Map(stagingRows.map((row) => [`${row.sheetName}:${row.sourceRowNumber}`, row.id]));
}

async function setImportTarget(
  tx: TxClient,
  staging: Map<string, string>,
  row: ParsedImportRow,
  targetType: string,
  targetId: string,
) {
  const importRowId = staging.get(`${row.sheetName}:${row.rowNumber}`);
  if (!importRowId) return;
  await tx.importRow.update({ where: { id: importRowId }, data: { targetType, targetId } });
}

export async function commitImport(input: CommitInput) {
  if (input.importType === "MASTER_DATA") {
    const expectedMasterType = asText(input.expectedMasterType).toUpperCase();
    if (expectedMasterType && !isMasterDataImportType(expectedMasterType)) {
      throw new Error(`Loại danh mục yêu cầu [${expectedMasterType}] không được hỗ trợ import`);
    }
    for (const row of input.rows) {
      const masterType = asText(row.values.type).toUpperCase();
      if (!isMasterDataImportType(masterType)) {
        throw new Error(`Dòng ${row.rowNumber}: Loại danh mục [${masterType || "trống"}] không hợp lệ`);
      }
      if (expectedMasterType && masterType !== expectedMasterType) {
        throw new Error(`Dòng ${row.rowNumber}: Chỉ được import loại ${expectedMasterType}, không chấp nhận ${masterType}`);
      }
    }
  }
  if (input.importType === "REVENUE_POS") {
    const referenceKeys = input.rows.map((row) => {
      ensureRevenuePosReference(row.values);
      return revenuePosReferenceKey(row.values);
    });
    if (new Set(referenceKeys).size !== referenceKeys.length) {
      throw new Error("File có các dòng doanh thu trùng Mã tham chiếu POS");
    }
  }
  const errorRows = input.rows.filter((row) => row.errors.length > 0);
  if (errorRows.length > 0) throw new Error("File còn dòng lỗi, vui lòng sửa trước khi commit");
  if (input.rows.length === 0) throw new Error("File không có dòng dữ liệu để commit");

  const payableAssetRows = input.importType === "ASSET"
    ? input.rows.filter((row) => asText(row.values.payment_status).toUpperCase() === "PAYABLE")
    : [];
  for (const row of payableAssetRows) {
    const purchaseDate = asDate(row.values.purchase_date);
    const branchCode = asText(row.values.branch_code);
    if (await isPeriodLocked(purchaseDate, branchCode)) {
      throw new Error(`Kỳ ${periodFromDate(purchaseDate)} của ${branchCode} đã khóa, không thể import công nợ tài sản`);
    }
  }
  const assetAccounts = payableAssetRows.length > 0 ? await ensureDefaultAccounts() : [];
  const assetAccountByCode = new Map(assetAccounts.map((account) => [account.code, account.id]));

  const batchResult = await prisma.$transaction(async (tx) => {
    if (input.fileChecksum) {
      const duplicateBatch = await tx.importBatch.findFirst({
        where: {
          fileChecksum: input.fileChecksum,
          templateCode: input.templateCode,
          branchCode: input.branchCode || null,
          status: { in: ["COMMITTED", "APPROVED"] },
        },
        select: { id: true, fileName: true, committedAt: true, createdAt: true, uploadedBy: true, validRows: true },
      });
      // "Đã commit trong batch <uuid>" làm người dùng tưởng dữ liệu chưa vào: họ không có cách
      // nào tra uuid đó, đi tìm ở màn nghiệp vụ không thấy (lọc sai ngày/cửa hàng) rồi kết luận
      // import hỏng (khách báo 20/09/2026). Nói thẳng lô đó đã ghi bao nhiêu dòng, lúc nào, ai
      // làm — và chỉ đúng chỗ xem lại.
      if (duplicateBatch) {
        const at = duplicateBatch.committedAt || duplicateBatch.createdAt;
        const by = duplicateBatch.uploadedBy ? ` do ${duplicateBatch.uploadedBy} thực hiện` : "";
        const duplicateFileMessage = [
          `File này đã được import rồi nên hệ thống không ghi lần hai:`,
          `lô ${duplicateBatch.fileName} ghi ${duplicateBatch.validRows} dòng lúc ${at.toLocaleString("vi-VN")}${by}.`,
          `Xem lại ở tab Lịch sử import (lô ${duplicateBatch.id}) — mở lô ra sẽ thấy đúng những dòng đã ghi.`,
          "Số liệu chưa hiện ở màn nghiệp vụ thì kiểm tra bộ lọc NGÀY và CỬA HÀNG trước, vì dữ liệu đứng theo ngày ghi trong file.",
          "Muốn ghi đè thì rollback lô cũ rồi import lại.",
        ].join(" ");
        throw new Error(duplicateFileMessage);
      }
    }

    // BANK_STATEMENT được kiểm tra theo nhóm khi ghi: dòng trùng trong file có thể là
    // phân bổ hợp lệ, còn giao dịch đã tồn tại sẽ được bỏ qua thay vì rollback cả batch.

    if (input.importType === "REVENUE_POS") {
      // Hỏi từng lô 5.000 dòng: Prisma dồn các findUnique cùng lúc thành MỘT câu (3 tham số mỗi dòng),
      // quá 32.767 tham số là Postgres từ chối — file trên ~10.900 dòng gộp từng không nạp được.
      const duplicateKeys: Array<{ id: string } | null> = [];
      for (let start = 0; start < input.rows.length; start += 5000) {
        duplicateKeys.push(...await Promise.all(input.rows.slice(start, start + 5000).map((row) => tx.revenueImportRow.findUnique({
          where: {
            branchCode_saleDate_externalRef: {
              branchCode: asText(row.values.branch_code),
              saleDate: asDate(row.values.sale_date),
              externalRef: asText(row.values.external_ref),
            },
          },
          select: { id: true },
        }))));
      }
      // Nói rõ TRÙNG NGÀY NÀO: từ khi xoá được doanh thu theo ngày, ca hay gặp nhất là nạp lại
      // nguyên file cả tháng trong khi chỉ một ngày vừa bị xoá — người dùng phải biết ngay là
      // cần cắt file lại còn đúng ngày đó chứ không phải đi rollback cả lô.
      const duplicateDays = [...new Set(input.rows
        .filter((_, index) => duplicateKeys[index])
        .map((row) => `${revenueDayLabel(revenueDayKey(asDate(row.values.sale_date)))} (${asText(row.values.branch_code)})`))];
      if (duplicateDays.length > 0) {
        throw new Error([
          `File có dòng doanh thu trùng với dữ liệu đã import: ${duplicateDays.slice(0, 5).join(", ")}`,
          duplicateDays.length > 5 ? ` và ${duplicateDays.length - 5} ngày khác` : "",
          ". Những ngày này đã nằm trong hệ thống — chỉ nạp lại file của ngày đã xoá, hoặc xoá ngày đó trước khi nạp.",
        ].join(""));
      }
      // Từ 23/11/2026 lưu ĐÚNG phút trên file (khách: "lấy đúng giờ chị up lên"); 20–23/11 lưu theo
      // khung 15 phút. Từ 20/11/2026 file có giờ:phút gộp theo khung 15 phút nên mã tham chiếu khác mã của lần
      // nạp trước (gộp theo giờ). Nạp lại trùng ngày cũ thì kiểm tra theo mã ở trên KHÔNG bắt
      // được -> doanh thu ngày đó vào hai lần. Chặn theo ngày: ngày đã có dòng gộp theo giờ
      // (có giờ, chưa có phút) thì phải xoá ngày đó ở Sổ doanh thu trước khi nạp file có phút.
      const minuteDays = new Map<string, { branchCode: string; saleDate: Date }>();
      for (const row of input.rows) {
        if (saleMinuteOf(row.values.sale_minute) === null) continue;
        const saleDate = asDate(row.values.sale_date);
        const branchCode = asText(row.values.branch_code);
        minuteDays.set(`${branchCode}|${saleDate.toISOString()}`, { branchCode, saleDate });
      }
      if (minuteDays.size > 0) {
        const hourOnly = await tx.revenueImportRow.findMany({
          where: {
            saleHour: { not: null },
            AND: [
              // Gộp theo giờ (chưa có phút), hoặc nạp trước khi lưu đúng phút (khung 15 phút):
              // mã tham chiếu của các dòng này khác mã file mới tính ra -> phải chặn theo ngày.
              { OR: [{ saleMinute: null }, { createdAt: { lt: EXACT_MINUTE_SINCE } }] },
              {
                // Ngày lưu nửa đêm UTC (file mới) hoặc nửa đêm giờ VN (file cũ, lùi 7 tiếng).
                OR: [...minuteDays.values()].map((day) => ({
                  branchCode: day.branchCode,
                  saleDate: { gte: new Date(day.saleDate.getTime() - 7 * 3600_000), lt: new Date(day.saleDate.getTime() + 3600_000) },
                })),
              },
            ],
          },
          select: { branchCode: true, saleDate: true },
          distinct: ["branchCode", "saleDate"],
          take: 50,
        });
        if (hourOnly.length > 0) {
          const days = [...new Set(hourOnly.map((row) => `${revenueDayLabel(revenueDayKey(row.saleDate))} (${row.branchCode})`))];
          throw new Error([
            `File có doanh thu của ngày đã import trước đó: ${days.slice(0, 5).join(", ")}`,
            days.length > 5 ? ` và ${days.length - 5} ngày khác` : "",
            ". Xoá các ngày này ở Sổ doanh thu rồi nạp lại, hoặc cắt file bỏ các ngày đó — nạp chồng thì doanh thu bị tính hai lần.",
          ].join(""));
        }
      }
    }

    if (input.importType === "PAYROLL" && input.rows.some((row) => row.values.total_company_cost !== undefined)) {
      const duplicateKeys = await Promise.all(input.rows.map((row) => tx.payrollDepartmentRow.findUnique({
        where: {
          period_branchCode_departmentCode: {
            period: asText(row.values.period),
            branchCode: asText(row.values.branch_code),
            departmentCode: asText(row.values.department_code),
          },
        },
        select: { id: true },
      })));
      if (duplicateKeys.some(Boolean)) throw new Error("File có bộ phận trùng kỳ lương và cửa hàng với dữ liệu đã import");
    } else if (input.importType === "PAYROLL") {
      const duplicateKeys = await Promise.all(input.rows.map((row) => tx.payrollImportRow.findUnique({
        where: {
          period_employeeCode_branchCode: {
            period: asText(row.values.period),
            employeeCode: asText(row.values.employee_code),
            branchCode: asText(row.values.branch_code),
          },
        },
        select: { id: true },
      })));
      if (duplicateKeys.some(Boolean)) throw new Error("File có nhân viên trùng kỳ lương và chi nhánh");
    }

    if (["VOUCHER", "INTERNAL_TRANSFER", "DEBT_OPENING", "INVENTORY_TRANSACTION", "BOM", "STOCKTAKE", "ASSET"].includes(input.importType)) {
      const fingerprints = input.rows.map((row) => rowFingerprint(input.importType, row));
      /**
       * Hai dòng GIỐNG HỆT NHAU TỪNG Ô là dấu hiệu file bị lặp (copy nhầm, xuất hai lần), nên
       * chặn trước khi ghi. Nhưng "File có các dòng nghiệp vụ bị trùng nhau" mà không chỉ dòng
       * nào thì với file 5.843 dòng người dùng không có cách nào dò ra (khách hỏi 20/09/2026).
       * Chỉ thẳng từng cặp dòng, và nói luôn cách hợp lệ hoá nếu đó là hai nghiệp vụ thật.
       */
      const rowsByFingerprint = new Map<string, number[]>();
      fingerprints.forEach((fingerprint, index) => {
        rowsByFingerprint.set(fingerprint, [...(rowsByFingerprint.get(fingerprint) || []), input.rows[index].rowNumber]);
      });
      const duplicateGroups = [...rowsByFingerprint.values()].filter((rowNumbers) => rowNumbers.length > 1);
      if (duplicateGroups.length > 0) {
        const samples = duplicateGroups.slice(0, 5)
          .map((rowNumbers) => `dòng ${rowNumbers.slice(1).join(", ")} trùng hệt dòng ${rowNumbers[0]}`)
          .join("; ");
        const duplicateRowCount = duplicateGroups.reduce((sum, rowNumbers) => sum + rowNumbers.length - 1, 0);
        const more = duplicateGroups.length > 5 ? `; ... còn ${duplicateGroups.length - 5} nhóm nữa` : "";
        const duplicateMessage = [
          `File có ${duplicateRowCount} dòng bị lặp (giống hệt nhau ở MỌI cột): ${samples}${more}.`,
          "Xoá bớt dòng thừa rồi import lại.",
          "Nếu đúng là hai nghiệp vụ khác nhau (mua hai lần cùng ngày, cùng số lượng, cùng giá) thì phải phân biệt được bằng dữ liệu:",
          "điền Số chứng từ riêng cho từng lần, hoặc ghi chú khác nhau.",
        ].join(" ");
        throw new Error(duplicateMessage);
      }
      const existingRows = await tx.importRow.findMany({
        where: {
          rowFingerprint: { in: fingerprints },
          targetType: input.importType,
          importBatch: { status: { in: ["COMMITTED", "APPROVED"] } },
        },
        select: { importBatchId: true, sourceRowNumber: true, rowFingerprint: true },
        take: 5,
      });
      if (existingRows.length > 0) {
        // Nói rõ dòng nào của FILE ĐANG IMPORT đã có rồi, kèm lô cũ — người dùng mở lô đó ra đối
        // chiếu được, thay vì chỉ nhận một uuid trơ trọi.
        const oldBatch = await tx.importBatch.findUnique({
          where: { id: existingRows[0].importBatchId },
          select: { fileName: true, committedAt: true, createdAt: true },
        });
        const samples = existingRows
          .map((existing) => {
            const index = fingerprints.indexOf(existing.rowFingerprint || "");
            const currentRow = index >= 0 ? input.rows[index].rowNumber : null;
            return `${currentRow ? `dòng ${currentRow}` : "một dòng"} (đã ghi ở dòng ${existing.sourceRowNumber} của lô cũ)`;
          })
          .join("; ");
        const at = oldBatch?.committedAt || oldBatch?.createdAt;
        const oldBatchLabel = `${oldBatch?.fileName || existingRows[0].importBatchId}${at ? ` (${at.toLocaleString("vi-VN")})` : ""}`;
        const existedMessage = [
          `Những nghiệp vụ này đã được import trước đó nên hệ thống không ghi lần hai: ${samples}.`,
          `Lô cũ: ${oldBatchLabel} — xem ở tab Lịch sử import.`,
          "Bỏ những dòng đã có ra khỏi file rồi import phần còn lại, hoặc rollback lô cũ nếu muốn ghi lại từ đầu.",
        ].join(" ");
        throw new Error(existedMessage);
      }
    }

    if (input.importType === "ASSET") {
      const explicitCodes = input.rows.map((row) => asText(row.values.asset_code).toUpperCase()).filter(Boolean);
      if (new Set(explicitCodes).size !== explicitCodes.length) throw new Error("File co ma tai san/CCDC bi trung nhau");
      if (explicitCodes.length > 0) {
        const existingAsset = await tx.assetRecord.findFirst({
          where: { code: { in: explicitCodes }, deletedAt: undefined },
          select: { code: true },
        });
        if (existingAsset) throw new Error(`Ma tai san ${existingAsset.code} da ton tai, khong tu ghi de khi import hang loat`);
      }
    }

    if (input.importType === "VOUCHER") {
      const referenceRows = input.rows.filter((row) => asText(row.values.external_ref));
      const referenceKeys = referenceRows.map((row) => [
        asText(row.values.branch_code).toUpperCase(),
        asText(row.values.voucher_type).toUpperCase(),
        asText(row.values.external_ref).toUpperCase(),
      ].join(":"));
      if (new Set(referenceKeys).size !== referenceKeys.length) {
        throw new Error("File có Số giao dịch Thu/Chi bị trùng nhau");
      }
      const existingReference = await tx.financialVoucher.findFirst({
        where: {
          OR: referenceRows.map((row) => ({
            branchCode: asText(row.values.branch_code),
            voucherType: asText(row.values.voucher_type),
            externalRef: { equals: asText(row.values.external_ref), mode: "insensitive" },
          })),
        },
        select: { code: true, externalRef: true },
      });
      if (existingReference) {
        throw new Error(`Số giao dịch ${existingReference.externalRef} đã tồn tại ở chứng từ ${existingReference.code}`);
      }
    }

    if (input.importType === "INTERNAL_TRANSFER") {
      const referenceRows = input.rows.filter((row) => asText(row.values.external_ref));
      const referenceKeys = referenceRows.map((row) => [
        asText(row.values.branch_code).toUpperCase(),
        asText(row.values.external_ref).toUpperCase(),
      ].join(":"));
      if (new Set(referenceKeys).size !== referenceKeys.length) {
        throw new Error("File có Số giao dịch điều tiền bị trùng nhau");
      }
      const existingReference = await tx.moneyTransfer.findFirst({
        where: {
          OR: referenceRows.map((row) => ({
            branchCode: asText(row.values.branch_code),
            externalRef: { equals: asText(row.values.external_ref), mode: "insensitive" },
          })),
        },
        select: { code: true, externalRef: true },
      });
      if (existingReference) {
        throw new Error(`Số giao dịch ${existingReference.externalRef} đã tồn tại ở lệnh điều tiền ${existingReference.code}`);
      }
    }

    const batch = await tx.importBatch.create({
      data: {
        importType: input.importType,
        templateCode: input.templateCode,
        fileName: input.fileName,
        branchCode: input.branchCode || null,
        fileChecksum: input.fileChecksum || null,
        uploadedBy: input.uploadedBy,
        status: "COMMITTED",
        totalRows: input.rows.length,
        validRows: input.rows.length,
        errorRows: 0,
        mappingJson: JSON.stringify(input.mapping),
        sourceHeadersJson: input.importType === "REVENUE_POS" && input.sourceHeaders ? JSON.stringify(input.sourceHeaders) : null,
        committedAt: new Date(),
      },
    });
    const staging = await createStagingRows(tx, batch.id, input.importType, input.rows);

    if (input.importType === "BANK_STATEMENT") {
      const groups = groupBankStatementRows(input.rows);

      for (const group of groups) {
        const firstRow = group.rows[0];
        const bankAccount = asText(firstRow.values.bank_account);
        const transactionCode = asText(firstRow.values.transaction_code);
        const existing = await tx.bankStatementTransaction.findFirst({
          where: { bankAccount, transactionCode },
          select: { id: true },
        });
        if (existing) {
          for (const row of group.rows) await setImportTarget(tx, staging, row, "BANK_STATEMENT_EXISTING", existing.id);
          continue;
        }

        // Kế toán đã tick "bỏ qua dòng nghi trùng" ở bước xem trước: giao dịch này trùng tài
        // khoản + ngày + số tiền với một dòng đã có, chỉ khác số tham chiếu nên ràng buộc
        // @@unique không bắt được. Vẫn lưu dấu vết ở ImportRow, chỉ không ghi thêm dòng sao kê.
        if (commonBankValue(group.rows, "import_action") === "SKIP_SUSPECT_DUPLICATE") {
          const suspectId = asText(firstRow.values.suspect_duplicate_id);
          for (const row of group.rows) {
            await setImportTarget(tx, staging, row, "BANK_STATEMENT_SUSPECT_DUPLICATE", suspectId);
          }
          continue;
        }

        const sourceDateText = commonBankValue(group.rows, "source_date");
        const revenueDateText = commonBankValue(group.rows, "revenue_date");
        const sourceDate = sourceDateText ? asDate(sourceDateText) : null;
        const revenueDate = revenueDateText ? asDate(revenueDateText) : null;
        const statementDate = asDate(firstRow.values.transaction_date);
        const accountingDateValue = commonBankValue(group.rows, "accounting_date")
          ? asDate(commonBankValue(group.rows, "accounting_date"))
          : statementDate;
        const branchCodeForPeriod = asText(firstRow.values.branch_code);
        await assertPeriodOpen(tx as unknown as RawTxClient, periodFromDate(statementDate), branchCodeForPeriod, "commit");
        if (sourceDate && periodFromDate(sourceDate) !== periodFromDate(statementDate)) {
          await assertPeriodOpen(tx as unknown as RawTxClient, periodFromDate(sourceDate), branchCodeForPeriod, "commit");
        }
        if (periodFromDate(accountingDateValue) !== periodFromDate(statementDate)) {
          await assertPeriodOpen(tx as unknown as RawTxClient, periodFromDate(accountingDateValue), branchCodeForPeriod, "commit");
        }
        const operationType = commonBankValue(group.rows, "operation_type");
        const autoProcessType = group.isNetZero
          ? "NET_ZERO"
          : commonBankValue(group.rows, "auto_process_type");
        if (!group.isNetZero && !autoProcessType) throw new Error(`Giao dịch ${transactionCode} thiếu Loại nghiệp vụ đích hợp lệ`);
        let autoProcessNote = group.isNetZero
          ? "Cặp Nợ/Có đảo nhau, giá trị ròng 0 đ — không tạo phiếu"
          : commonBankValue(group.rows, "auto_process_note") || null;

        const bankTransaction = await tx.bankStatementTransaction.create({
          data: {
            importBatchId: batch.id,
            transactionDate: statementDate,
            bankAccount,
            transactionCode,
            description: group.rows.length === 1
              ? asText(firstRow.values.description)
              : `${asText(firstRow.values.description)} (${group.rows.length} dòng phân bổ)`,
            debitAmount: group.debitAmount,
            creditAmount: group.creditAmount,
            balanceAfter: group.rows.length === 1 && firstRow.values.balance_after !== null
              ? asNumber(firstRow.values.balance_after)
              : null,
            branchCode: asText(firstRow.values.branch_code) || null,
            partnerHint: commonBankValue(group.rows, "partner_hint") || null,
            categoryCode: commonBankValue(group.rows, "category_code") || null,
            sourceDate,
            revenueDate,
            summaryMoneySourceCode: commonBankValue(group.rows, "summary_money_source_code") || null,
            increaseMoneySourceCode: commonBankValue(group.rows, "increase_money_source_code") || null,
            decreaseMoneySourceCode: commonBankValue(group.rows, "decrease_money_source_code") || null,
            operationType: operationType || null,
            accountingDate: accountingDateValue,
            partnerCode: commonBankValue(group.rows, "partner_code") || null,
            pnlItemCode: commonBankValue(group.rows, "pnl_item_code") || null,
            debtReference: commonBankValue(group.rows, "debt_reference") || null,
            depositCode: commonBankValue(group.rows, "deposit_code") || null,
            grossAmount: group.rows.reduce((sum, row) => sum + asNumber(row.values.gross_amount), 0) || null,
            grabExpenseAmount: group.rows.reduce((sum, row) => sum + asNumber(row.values.grab_expense_amount), 0),
            cardFeeAmount: group.rows.reduce((sum, row) => sum + asNumber(row.values.card_fee_amount), 0),
            autoProcessType,
            autoProcessNote,
            reconcileStatus: group.isNetZero ? "MATCHED" : "UNMATCHED",
          },
        });
        await tx.bankStatementAllocation.createMany({
          data: group.rows.map((row) => ({
            bankTransactionId: bankTransaction.id,
            sourceRowNumber: row.rowNumber,
            sheetName: row.sheetName,
            description: asText(row.values.description),
            debitAmount: asNumber(row.values.debit_amount),
            creditAmount: asNumber(row.values.credit_amount),
            sourceDate: row.values.source_date ? asDate(row.values.source_date) : null,
            revenueDate: row.values.revenue_date ? asDate(row.values.revenue_date) : null,
            categoryCode: asText(row.values.category_code) || null,
            summaryMoneySourceCode: asText(row.values.summary_money_source_code) || null,
            increaseMoneySourceCode: asText(row.values.increase_money_source_code) || null,
            decreaseMoneySourceCode: asText(row.values.decrease_money_source_code) || null,
            operationType: asText(row.values.operation_type) || null,
            accountingDate: row.values.accounting_date ? asDate(row.values.accounting_date) : asDate(row.values.transaction_date),
            partnerCode: asText(row.values.partner_code) || null,
            pnlItemCode: asText(row.values.pnl_item_code) || null,
            debtReference: asText(row.values.debt_reference) || null,
            depositCode: asText(row.values.deposit_code) || null,
            grossAmount: asNumber(row.values.gross_amount) || null,
            grabExpenseAmount: asNumber(row.values.grab_expense_amount),
            cardFeeAmount: asNumber(row.values.card_fee_amount),
            autoProcessType: asText(row.values.auto_process_type) || null,
            autoProcessNote: asText(row.values.auto_process_note) || null,
          })),
        });
        for (const row of group.rows) await setImportTarget(tx, staging, row, "BANK_STATEMENT", bankTransaction.id);

        if (autoProcessType === "NET_ZERO") continue;
        try {
        if (autoProcessType === "MANUAL_REQUIRED") throw new BankRowNeedsFixError("Hệ thống chưa đủ thông tin để tự lập chứng từ cho dòng này (bước Preview đã đánh dấu). Kiểm tra lại Loại nghiệp vụ, Loại thu/chi và nguồn tiền của dòng này trên file rồi import lại.");
        const branchCode = asText(firstRow.values.branch_code);
        const transactionDate = asDate(firstRow.values.transaction_date);
        const accountingDateText = commonBankValue(group.rows, "accounting_date");
        const documentDate = accountingDateText ? asDate(accountingDateText) : transactionDate;
        const bankAmount = Math.round(group.creditAmount || group.debitAmount);
        const increaseSourceCode = commonBankValue(group.rows, "increase_money_source_code");
        const decreaseSourceCode = commonBankValue(group.rows, "decrease_money_source_code");
        const categoryCode = commonBankValue(group.rows, "category_code");
        const [increaseSource, decreaseSource, category] = await Promise.all([
          increaseSourceCode
            ? tx.masterDataItem.findFirst({
                where: { type: "MONEY_SOURCE", code: increaseSourceCode, deletedAt: null },
                select: { code: true, name: true, group: true, status: true },
              })
            : null,
          decreaseSourceCode
            ? tx.masterDataItem.findFirst({
                where: { type: "MONEY_SOURCE", code: decreaseSourceCode, deletedAt: null },
                select: { code: true, name: true, group: true, status: true },
              })
            : null,
          categoryCode
            ? tx.masterDataItem.findFirst({
                where: { type: "REVENUE_EXPENSE_CATEGORY", code: categoryCode, deletedAt: null },
                select: { code: true, name: true, group: true, status: true },
              })
            : null,
        ]);
        let targetType = "VOUCHER";
        let targetId = "";
        let targetCode = "";
        /** Có nối vào chứng từ kế toán lập tay không — câu ghi chú cuối phải nói đúng chuyện đó. */
        let linkedManualVoucher = false;

        if (autoProcessType === "WALLET_SETTLEMENT") {
          const walletSourceCode = decreaseSourceCode;
          const bankSourceCode = increaseSourceCode;
          const allocationGross = group.rows.map((row) => {
            const rowRevenueDate = row.values.revenue_date ? asDate(row.values.revenue_date) : null;
            const rowBankAmount = Math.round(asNumber(row.values.credit_amount));
            return {
              row,
              rowRevenueDate,
              rowBankAmount,
              grossAmount: Math.round(asNumber(row.values.gross_amount)),
              grabExpenseAmount: Math.round(asNumber(row.values.grab_expense_amount)),
              cardFeeAmount: Math.round(asNumber(row.values.card_fee_amount)),
            };
          });
          // File có thể không khai Gross ví (số này thuộc luồng doanh thu POS). Khi đó vẫn ghi
          // nhận đủ tiền đã về ngân hàng, coi gross bằng đúng số thực nhận và để phí bằng 0;
          // phần chênh sẽ lộ ra ở bảng đối chiếu khi doanh thu POS của ngày đó được import.
          const declaredGross = allocationGross.some((item) => item.grossAmount > 0);
          const invalidAllocation = allocationGross.find((item) => !item.rowRevenueDate
            || (declaredGross && (item.grossAmount < item.rowBankAmount || item.grossAmount <= 0)));
          const grossAmount = declaredGross
            ? allocationGross.reduce((sum, item) => sum + item.grossAmount, 0)
            : bankAmount;
          if (invalidAllocation || grossAmount < bankAmount) {
            throw new BankRowNeedsFixError(
              "Dòng này thiếu Ngày doanh thu, hoặc số gốc ở ví (cột Gross) trên file nhỏ hơn số tiền ngân hàng đã trả. "
              + "Sửa lại cột Gross / Ngày doanh thu trên file rồi import lại, hoặc để trống cột Gross để hệ thống chỉ ghi số tiền thực về."
              + WALLET_NEEDS_FIX_HINT,
            );
          }
          for (const allocation of allocationGross) {
            await tx.bankStatementAllocation.updateMany({
              where: {
                bankTransactionId: bankTransaction.id,
                sheetName: allocation.row.sheetName,
                sourceRowNumber: allocation.row.rowNumber,
              },
              data: { grossAmount: allocation.grossAmount },
            });
          }
          const feeAmount = grossAmount - bankAmount;
          // Phí đã khai trên file doanh thu POS thì đã vào chi phí ngay từ bút toán doanh thu.
          // Ghi thêm lần nữa ở đây là chi phí lên gấp đôi — chặn ngay và chỉ đúng chỗ phải sửa,
          // thay vì để số sai âm thầm chạy vào P&L.
          if (feeAmount > 0) {
            const revenueDates = allocationGross
              .map((item) => item.rowRevenueDate)
              .filter((date): date is Date => Boolean(date));
            if (revenueDates.length > 0) {
              const declaredPosFee = await tx.revenueImportRow.aggregate({
                where: { branchCode, saleDate: { in: revenueDates }, deletedAt: null },
                _sum: { cardFeeAmount: true, appFeeAmount: true },
              });
              const posFeeTotal = (declaredPosFee._sum.cardFeeAmount || 0) + (declaredPosFee._sum.appFeeAmount || 0);
              if (posFeeTotal > 0) {
                throw new BankRowNeedsFixError(
                  `Ngày doanh thu này đã khai phí ${Math.round(posFeeTotal).toLocaleString("vi-VN")} đ trên file doanh thu POS (cột Phí cà thẻ / Phí bán hàng qua app) và phí đó đã vào chi phí rồi. `
                  + "Nếu ghi thêm phí từ sao kê nữa thì chi phí bị tính hai lần, nên hệ thống dừng lại."
                  + WALLET_NEEDS_FIX_HINT,
                );
              }
            }
          }
          const grabExpenseAmount = allocationGross.reduce((sum, item) => sum + item.grabExpenseAmount, 0);
          const cardFeeAmount = allocationGross.reduce((sum, item) => sum + item.cardFeeAmount, 0);
          if (declaredGross && Math.abs(feeAmount - grabExpenseAmount - cardFeeAmount) > 1) {
            throw new BankRowNeedsFixError(
              "Trên file, số gốc ở ví trừ tiền về ngân hàng không bằng Phí Grab cộng Phí cà thẻ. Sửa hai cột phí trên file cho khớp rồi import lại."
              + WALLET_NEEDS_FIX_HINT,
            );
          }
          // Gross khai quá tay thì phần chưa về bị ghi hết thành phí. Chặn tại đây, dòng rơi về
          // danh sách xử lý tay kèm lý do — nhập hàng loạt mà sai âm thầm thì không ai soát nổi.
          if (declaredGross && feeAmount > 0) {
            const feeCheck = checkWalletFeeRate(
              walletRevenueBucket({ code: walletSourceCode, name: decreaseSource?.name || "" }),
              grossAmount,
              bankAmount,
            );
            if (!feeCheck.ok) throw new BankRowNeedsFixError(walletFeeRateMessage(feeCheck, grossAmount, bankAmount) + WALLET_NEEDS_FIX_HINT);
          }
          const approval = evaluateBankStatementAutoApproval({
            autoProcessType,
            debitAmount: group.debitAmount,
            creditAmount: group.creditAmount,
            branchCode,
            revenueDate,
            increaseSource,
            decreaseSource,
            category,
            walletGrossAmount: grossAmount,
            categoryCodeText: categoryCode,
            increaseSourceCodeText: increaseSourceCode,
            decreaseSourceCodeText: decreaseSourceCode,
          });
          if (!approval.autoApprove) {
            throw new BankRowNeedsFixError(approval.reason);
          }
          const transfer = await tx.moneyTransfer.create({
            data: {
              importBatchId: batch.id,
              code: await nextTransferCode(tx, "QTVI", documentDate, branchCode),
              transferDate: documentDate,
              branchCode,
              fromMoneySourceCode: walletSourceCode,
              toMoneySourceCode: bankSourceCode,
              amount: bankAmount,
              feeAmount,
              feeCategoryCode: cardFeeAmount > 0 ? WALLET_CARD_FEE_CATEGORY_CODE : null,
              grabExpenseAmount,
              grabExpenseCategoryCode: grabExpenseAmount > 0 ? WALLET_GRAB_EXPENSE_CATEGORY_CODE : null,
              externalRef: transactionCode,
              description: `Quyết toán ví theo sao kê ${transactionCode}${group.rows.length > 1 ? ` (${group.rows.length} ngày doanh thu)` : ""}${feeAmount > 0 ? ` (phí ${feeAmount.toLocaleString("vi-VN")} đ)` : ""}${declaredGross ? "" : " — chưa có doanh thu ví để tính phí"}`,
              transferPurpose: "WALLET_SETTLEMENT",
              sourceReportDate: revenueDate,
              status: "APPROVED",
              createdBy: input.uploadedBy,
              approvedBy: input.uploadedBy,
            },
          });
          targetType = "WALLET_SETTLEMENT";
          targetId = transfer.id;
          targetCode = transfer.code;
          autoProcessNote = declaredGross
            ? `Đã ghi nhận quyết toán Ví theo gross/phí khách khai trên file với ${targetCode}`
            : `Đã ghi nhận ${targetCode} theo số tiền ngân hàng thực nhận; phí ví đối chiếu sau khi có doanh thu POS`;
        } else if (operationType === "INTERNAL_TRANSFER") {
          const transfer = await tx.moneyTransfer.create({
            data: {
              importBatchId: batch.id,
              code: await nextTransferCode(tx, "CTNB", documentDate, branchCode),
              transferDate: documentDate,
              branchCode,
              fromMoneySourceCode: decreaseSourceCode,
              toMoneySourceCode: increaseSourceCode,
              amount: bankAmount,
              externalRef: transactionCode,
              description: asText(firstRow.values.description),
              transferPurpose: "INTERNAL_TRANSFER",
              sourceReportDate: sourceDate || transactionDate,
              status: "APPROVED",
              createdBy: input.uploadedBy,
              approvedBy: input.uploadedBy,
              approvedAt: new Date(),
            },
          });
          targetType = "INTERNAL_TRANSFER";
          targetId = transfer.id;
          targetCode = transfer.code;
        } else {
          const voucherType = autoProcessType === "PAYMENT" ? "PAYMENT" : "RECEIPT";
          const moneySourceCode = voucherType === "RECEIPT"
            ? increaseSourceCode
            : decreaseSourceCode;
          const approval = evaluateBankStatementAutoApproval({
            autoProcessType,
            debitAmount: group.debitAmount,
            creditAmount: group.creditAmount,
            branchCode,
            revenueDate,
            increaseSource,
            decreaseSource,
            category,
            categoryCodeText: categoryCode,
            increaseSourceCodeText: increaseSourceCode,
            decreaseSourceCodeText: decreaseSourceCode,
          });
          if (!approval.autoApprove) {
            throw new BankRowNeedsFixError(approval.reason);
          }
          /**
           * Kế toán đã lập phiếu tay cho đúng khoản này thì NỐI vào phiếu đó, không lập phiếu
           * thứ hai: giữ nguyên ghi chú họ đã ghi, và dòng sao kê có chứng từ nên bảng "Tiền về
           * đủ chưa" cùng Báo cáo nguồn tiền đọc đúng một lần. Mập mờ (nhiều phiếu cùng số tiền
           * trong vài ngày) thì không đoán — cứ lập phiếu như cũ, để kế toán tự nối trên báo cáo.
           */
          /**
           * Dòng sao kê DỰNG TAY từ phiếu thu (entrySource = MANUAL_VOUCHER) phải nhường chỗ cho
           * sao kê thật: gỡ liên kết rồi xoá mềm dòng dựng tay, trả phiếu về trạng thái "chưa
           * nối" để chính luồng nối bên dưới gắn phiếu vào dòng thật. Không làm bước này thì
           * bảng "Tiền về đủ chưa" đếm cả dòng dựng tay lẫn dòng thật — đúng cái đếm hai lần mà
           * luật "chỉ đọc sổ sao kê" sinh ra để tránh.
           */
          const draftRows = await tx.bankStatementTransaction.findMany({
            where: {
              entrySource: "MANUAL_VOUCHER",
              deletedAt: null,
              branchCode,
              ...(voucherType === "RECEIPT" ? { creditAmount: bankAmount } : { debitAmount: bankAmount }),
              transactionDate: {
                gte: new Date(documentDate.getTime() - MANUAL_VOUCHER_MATCH_DAY_GAP * 86_400_000),
                lte: new Date(documentDate.getTime() + MANUAL_VOUCHER_MATCH_DAY_GAP * 86_400_000),
              },
            },
            select: {
              id: true, transactionCode: true,
              matches: { where: { deletedAt: null, targetType: "VOUCHER" }, select: { id: true, targetId: true } },
            },
          });
          for (const draft of draftRows) {
            const draftVoucherIds = draft.matches.map((match) => match.targetId);
            // Chỉ nhường chỗ khi phiếu đứng sau dòng dựng tay đúng là khoản này (cùng nguồn tiền).
            const sameSource = draftVoucherIds.length > 0 && await tx.financialVoucher.count({
              where: { id: { in: draftVoucherIds }, moneySourceCode: moneySourceCode || undefined, deletedAt: null },
            }) > 0;
            if (!sameSource) continue;
            await tx.reconciliationMatch.deleteMany({ where: { id: { in: draft.matches.map((match) => match.id) } } });
            await tx.bankStatementTransaction.update({
              where: { id: draft.id },
              data: {
                deletedAt: new Date(),
                deletedBy: input.uploadedBy || "Import sao kê",
                autoProcessNote: `Đã có sao kê thật ${transactionCode} cho khoản này`,
              },
            });
          }

          const manualCandidates = await tx.financialVoucher.findMany({
            where: {
              branchCode,
              voucherType,
              documentChannel: "BANK",
              status: { in: ["APPROVED", "POSTED"] },
              deletedAt: null,
              sourceScope: { notIn: MACHINE_VOUCHER_SOURCE_SCOPES },
              moneySourceCode: moneySourceCode || undefined,
              amount: bankAmount,
              voucherDate: {
                gte: new Date(documentDate.getTime() - MANUAL_VOUCHER_MATCH_DAY_GAP * 86_400_000),
                lte: new Date(documentDate.getTime() + MANUAL_VOUCHER_MATCH_DAY_GAP * 86_400_000),
              },
              // Phiếu đã gắn một dòng sao kê khác thì không phải khoản này.
              id: { notIn: (await tx.reconciliationMatch.findMany({
                where: { targetType: "VOUCHER", deletedAt: null },
                select: { targetId: true },
              })).map((row) => row.targetId) },
            },
            select: {
              id: true, code: true, voucherType: true, documentChannel: true, sourceScope: true,
              moneySourceCode: true, amount: true, voucherDate: true, externalRef: true, businessEffect: true,
            },
          });
          const manualPick = pickManualVoucherForStatement(manualCandidates, {
            voucherType,
            moneySourceCode,
            amount: bankAmount,
            documentDate,
          });

          if (manualPick.voucher) {
            const manual = manualPick.voucher;
            await tx.financialVoucher.update({
              where: { id: manual.id },
              data: {
                externalRef: manual.externalRef || transactionCode,
                // Thu doanh thu: doanh thu đã ghi từ file POS, phiếu chỉ còn xác nhận dòng tiền —
                // đúng như phiếu mà import tự lập. Không đổi thì khoản này ghi Có 511 lần nữa.
                ...(operationType === "REVENUE_RECEIPT" && manual.businessEffect === "RECOGNITION"
                  ? { businessEffect: "SETTLEMENT" }
                  : {}),
              },
            });
            // Cùng luật với nút "Nối" trên báo cáo: file sao kê không khai Ngày doanh thu /
            // Trừ nguồn tiền thì lấy ngày tiền về và nguồn tiền của chính phiếu tay, để tiền
            // hiện ra ngay trên "Tiền về đủ chưa" thay vì nằm im chờ ai đó phát hiện.
            const groupRevenueDate = group.rows.some((row) => row.values.revenue_date);
            const groupDecreaseSource = group.rows.some((row) => asText(row.values.decrease_money_source_code));
            if (!groupRevenueDate || !groupDecreaseSource) {
              const patch: Record<string, unknown> = {};
              if (!groupRevenueDate) patch.revenueDate = sourceDate || transactionDate;
              if (!groupDecreaseSource && manual.moneySourceCode) patch.decreaseMoneySourceCode = manual.moneySourceCode;
              await tx.bankStatementTransaction.update({ where: { id: bankTransaction.id }, data: patch });
              for (const [field, value] of Object.entries(patch)) {
                await tx.bankStatementAllocation.updateMany({
                  where: { bankTransactionId: bankTransaction.id, [field]: null },
                  data: { [field]: value },
                });
              }
            }
            targetId = manual.id;
            targetCode = manual.code;
            linkedManualVoucher = true;
          } else {
            const partnerCode = commonBankValue(group.rows, "partner_code") || null;
            const partner = partnerCode
              ? await tx.masterDataItem.findFirst({
                  where: { type: "PARTNER", code: partnerCode, status: "ACTIVE", deletedAt: null },
                  select: { code: true, name: true },
                })
              : null;
            // Một mã giao dịch trả cho nhiều đối tác: các dòng file khác đối tác/mã công nợ
            // thành bảng phân bổ trên chứng từ, gạch nợ từng dòng — commonBankValue lúc này
            // trả rỗng nên partner tổng của phiếu để trống, tên phiếu ghi số đối tác.
            const rowPartnerCodes = group.rows.map((row) => asText(row.values.partner_code)).filter(Boolean);
            const isMultiPartnerGroup = group.rows.length > 1 && !partnerCode && rowPartnerCodes.length > 0;
            const multiPartnerByCode = isMultiPartnerGroup
              ? new Map((await tx.masterDataItem.findMany({
                  where: { type: "PARTNER", code: { in: [...new Set(rowPartnerCodes)] }, deletedAt: null },
                  select: { code: true, name: true },
                })).map((row) => [row.code, row.name]))
              : new Map<string, string>();
            const isSalesReceipt = operationType === "REVENUE_RECEIPT";
            const businessEffect = isSalesReceipt ? "SETTLEMENT" : "RECOGNITION";
            const counterpartyName = commonBankValue(group.rows, "partner_hint") || null;
            const depositAction = operationType === "DEPOSIT_RECEIPT" ? "COLLECT"
              : operationType === "DEPOSIT_REFUND" ? "REFUND"
              : null;
            // Chỉ gạch sổ nợ (SETTLE) khi file khai Mã công nợ cụ thể. Khai mỗi Mã đối tác
            // phải thu/phải trả thì chứng từ vẫn lập và gắn đối tác — trước đây các dòng này
            // kẹt lại vì SETTLE bắt buộc có mã công nợ, đúng case "thanh toán công nợ chưa
            // bắt hết" khách báo.
            const debtAction = ["AR_COLLECTION", "AP_PAYMENT"].includes(operationType)
              && commonBankValue(group.rows, "debt_reference") ? "SETTLE" : null;
            const voucher = await tx.financialVoucher.create({
              data: {
                importBatchId: batch.id,
                code: await nextVoucherCode(tx, voucherType, documentDate, branchCode, "BANK"),
                sourceDocumentCode: null,
                voucherType,
                voucherDate: documentDate,
                partnerCode: partner?.code || null,
                partnerName: partner?.name
                  || (isMultiPartnerGroup ? `${new Set(rowPartnerCodes).size} đối tác theo sao kê` : null)
                  || counterpartyName
                  // Tên trung thực thay cho "Đối tác theo sao kê" cũ: dòng này thiếu Mã đối tác
                  // thật trên file (chỉ còn xảy ra với loại chi phí không bắt buộc đối tác).
                  || "Chưa khai đối tác",
                branchCode,
                sourceScope: "BANK_STATEMENT_AUTO",
                documentChannel: "BANK",
                businessEffect,
                moneySourceCode,
                categoryCode: categoryCode || null,
                pnlItemCode: commonBankValue(group.rows, "pnl_item_code") || null,
                counterpartyAccountName: counterpartyName,
                depositAction,
                depositCode: commonBankValue(group.rows, "deposit_code") || null,
                debtAction,
                debtReference: commonBankValue(group.rows, "debt_reference") || null,
                externalRef: transactionCode,
                amount: bankAmount,
                description: group.rows.length === 1
                  ? asText(firstRow.values.description)
                  : `${asText(firstRow.values.description)} (${group.rows.length} dòng phân bổ)`,
                status: "APPROVED",
                createdBy: input.uploadedBy,
                approvedBy: input.uploadedBy,
              },
            });
            if (isMultiPartnerGroup) {
              await tx.voucherAllocation.createMany({
                data: group.rows
                  .filter((row) => asText(row.values.partner_code))
                  .map((row) => ({
                    voucherId: voucher.id,
                    partnerCode: asText(row.values.partner_code),
                    partnerName: multiPartnerByCode.get(asText(row.values.partner_code)) || asText(row.values.partner_code),
                    amount: asNumber(row.values.credit_amount) || asNumber(row.values.debit_amount),
                    debtReference: asText(row.values.debt_reference) || null,
                    note: asText(row.values.description) || null,
                  })),
              });
            }
            if (depositAction || debtAction || isMultiPartnerGroup) {
              await applyVoucherSideEffects(tx as unknown as RawTxClient, voucher, input.uploadedBy);
            }
            targetId = voucher.id;
            targetCode = voucher.code;
            autoProcessNote = `Đã tạo ${targetCode} theo Loại nghiệp vụ đích ${operationType}`;
          }

        }

        autoProcessNote = autoProcessType === "WALLET_SETTLEMENT" && autoProcessNote
          ? autoProcessNote
          : linkedManualVoucher
            ? `Đã nối vào chứng từ lập tay ${targetCode}, không lập phiếu mới`
            : `Đã tự động duyệt và đối soát với ${targetCode}`;
        await tx.reconciliationMatch.create({
          data: {
            bankTransactionId: bankTransaction.id,
            targetType,
            targetId,
            targetCode,
            targetDate: documentDate,
            targetAmount: bankAmount,
            matchedAmount: bankAmount,
            status: "MATCHED",
            note: "Tạo tự động từ các cột nghiệp vụ trên file sao kê",
            matchedBy: input.uploadedBy,
          },
        });
        await tx.bankStatementTransaction.update({
          where: { id: bankTransaction.id },
          data: {
            reconcileStatus: "MATCHED",
            autoProcessNote: autoProcessNote || `Đã tạo chứng từ ${targetCode}`,
          },
        });
        } catch (error) {
          // Chỉ dòng này hỏng, không phải cả lô. Tiền vẫn được ghi nhận; chỉ thiếu chứng từ.
          // Lý do lưu lại nguyên văn để màn hình hiển thị đúng việc phải làm.
          if (!(error instanceof BankRowNeedsFixError)) throw error;
          await tx.bankStatementTransaction.update({
            where: { id: bankTransaction.id },
            data: {
              reconcileStatus: "UNMATCHED",
              autoProcessType: "MANUAL_REQUIRED",
              autoProcessNote: error.message,
            },
          });
        }
      }
    }

    if (input.importType === "REVENUE_POS") {
      // Gắn bộ phận (Bếp/Bar/FOH) ngay lúc import để báo cáo ngân sách nhân sự so được
      // doanh thu từng bộ phận với tỷ trọng lương chuẩn. Mã hàng mới toanh trong chính
      // file này chưa có nhóm mặt hàng nên rơi về suy từ nguồn doanh thu — đúng ý muốn.
      const productCodes = input.rows.map((row) => asText(row.values.product_code).toUpperCase());
      const resolveRevenueDepartment = await buildRevenueDepartmentResolver(
        tx as unknown as Prisma.TransactionClient,
        productCodes,
      );
      // File POS xuất ra cột "Nhóm doanh thu" toàn dấu "-": lấy nhóm doanh thu đã khai sẵn
      // trên danh mục mặt hàng theo mã hàng. Ô nào trong file có giá trị thật thì file thắng.
      const resolveRevenueSource = await buildRevenueSourceResolver(
        tx as unknown as Prisma.TransactionClient,
        productCodes,
      );
      // File của khách ghi cột này bằng chữ ("ĐỒ ĂN"/"ĐỒ UỐNG") chứ không phải mã danh mục:
      // quy về mã trước khi lưu, nếu không dòng Có 511 mang chữ đó làm categoryCode và doanh
      // thu nằm ở "Chưa phân loại". Chữ không quy được thì nhường danh mục mặt hàng.
      // Nhóm "Dịch vụ" (-> Doanh thu phụ thu) và các dòng SVC / thuế GTGT tách riêng khi ghi sổ
      // cần danh mục có sẵn trước khi quy chữ, nếu không "DỊCH VỤ" rơi vào "Chưa phân loại".
      await ensureRevenueCategories(tx as unknown as Prisma.TransactionClient);
      const revenueCategoryIndex = await loadRevenueCategoryIndex(tx as unknown as Prisma.TransactionClient);
      // Nhóm doanh thu khai "không theo dõi tồn kho" (phụ thu, dịch vụ...): dòng bán ra không
      // rút gì khỏi kho nên không được vào hàng chờ rã nguyên liệu, cũng không tự sinh mặt hàng.
      const nonInventoryGroups = await loadNonInventoryRevenueGroups(tx as unknown as Prisma.TransactionClient);
      // Dòng gốc của file (mỗi dòng file một bản ghi, đúng thứ tự) — xuất lại y như lúc nạp.
      const sourceLines: Array<{ importBatchId: string; revenueRowId: string; rowNumber: number; cellsJson: string }> = [];
      // Tiền theo khu vực / bàn của từng dòng — báo cáo Doanh thu theo khu vực.
      const areaSplits: Array<{ revenueRowId: string; areaName: string; tableName: string; netAmount: number }> = [];
      const revenueSourceOf = (row: (typeof input.rows)[number]) => pickRevenueSource(row.values.revenue_source, resolveRevenueSource(asText(row.values.product_code).toUpperCase()), revenueCategoryIndex);
      // Món con ghép được với dòng combo cùng ngày trong file thì rã theo món con, cost về combo.
      const comboCodes = pairComboRows(input.rows.map((row) => ({
        branchCode: asText(row.values.branch_code),
        saleDate: asDate(row.values.sale_date),
        productCode: asText(row.values.product_code),
        quantity: asNumber(row.values.product_quantity),
        comboCode: normalizeComboCode(row.values.combo_code),
        tracksInventory: tracksInventory(revenueSourceOf(row), nonInventoryGroups),
      })));
      for (const [rowIndex, row] of input.rows.entries()) {
        const productCode = asText(row.values.product_code).toUpperCase();
        const productQuantity = asNumber(row.values.product_quantity);
        const revenueSource = revenueSourceOf(row);
        const needsInventory = tracksInventory(revenueSource, nonInventoryGroups);
        /**
         * Món con của combo (khách chốt 12/10/2026): file POS có dòng mã combo (mang doanh thu,
         * rã theo định lượng combo) và các dòng món con 0 đ ghi mã combo ở cột "Mã combo". Rã cả
         * món con là trừ kho hai lần nên món con không vào hàng chờ rã.
         * Ngày bán từ 01/08/2026 (COMBO_CHILDREN_START): món con ghép được với dòng combo thì CHỜ RÃ, và lúc rã món con thay cho
         * định lượng combo (lib/combo-children.ts) — vẫn chỉ trừ kho một lần.
         */
        const pairedCombo = comboCodes[rowIndex];
        const comboCode = normalizeComboCode(row.values.combo_code);
        const comboChild = Boolean(comboCode) && comboCode !== productCode;
        const rowNote = [asText(row.values.note), comboChild ? comboChildNote(comboCode, Boolean(pairedCombo), asDate(row.values.sale_date)) : ""].filter(Boolean).join(" · ");
        const revenueRow = await tx.revenueImportRow.create({
          data: {
            importBatchId: batch.id,
            saleDate: asDate(row.values.sale_date),
            // Giờ bán (0–23) khi file POS có giờ — rã nguyên liệu tới đúng giờ chốt kiểm kê.
            saleHour: saleHourOf(row.values.sale_hour),
            // Phút bắt đầu khung 15 phút — chia ca theo mốc phút (báo cáo DT theo ca & món).
            saleMinute: saleHourOf(row.values.sale_hour) === null ? null : saleMinuteOf(row.values.sale_minute),
            branchCode: asText(row.values.branch_code),
            channel: row.values.channel === null ? null : asText(row.values.channel),
            revenueSource,
            paymentMethod: asText(row.values.payment_method),
            orderCount: row.values.order_count === null ? null : asInteger(row.values.order_count),
            guestCount: row.values.guest_count === null || row.values.guest_count === undefined ? null : asInteger(row.values.guest_count),
            grossAmount: asNumber(row.values.gross_amount),
            discountAmount: asNumber(row.values.discount_amount),
            vatAmount: asNumber(row.values.vat_amount),
            feeAmount: asNumber(row.values.fee_amount),
            // Phí sàn giữ lại: là CHI PHÍ của nhà hàng, khác hẳn cột SVC (doanh thu) ở trên.
            cardFeeAmount: Math.max(0, asNumber(row.values.card_fee_amount)),
            appFeeAmount: Math.max(0, asNumber(row.values.app_fee_amount)),
            netAmount: asNumber(row.values.net_amount),
            externalRef: asText(row.values.external_ref),
            note: rowNote || null,
            productCode: productCode || null,
            productQuantity: productQuantity > 0 ? productQuantity : null,
            inventoryStatus: productCode && productQuantity > 0 && needsInventory && (!comboChild || pairedCombo) ? "PENDING" : "NOT_REQUIRED",
            comboCode: pairedCombo,
            departmentCode: resolveRevenueDepartment({ productCode, revenueSource }),
          },
        });
        for (const split of areaSplitsOf(input.sourceHeaders || [], sourceLinesOf(row), input.mapping.net_amount)) {
          areaSplits.push({ revenueRowId: revenueRow.id, ...split });
        }
        for (const line of sourceLinesOf(row)) {
          sourceLines.push({ importBatchId: batch.id, revenueRowId: revenueRow.id, rowNumber: line.rowNumber, cellsJson: JSON.stringify(line.cells) });
        }

        // Mã của nhóm không theo dõi tồn kho (ET040 phụ thu dịch vụ...) không phải mặt hàng kho,
        // tạo ra chỉ làm bẩn danh mục và đẻ thêm dòng "thành phẩm thiếu nhóm doanh thu".
        // Mã mới toanh thì tạo thành phẩm theo Tên hàng / ĐVT trong file và gán luôn nhóm doanh
        // thu đã quy được (Đồ ăn -> bếp, Đồ uống -> bar) để danh mục mặt hàng khỏi thiếu nhóm;
        // mặt hàng đã có thì giữ nguyên khai báo của người dùng.
        if (productCode && needsInventory) {
          const productName = asText(row.values.product_name) || `Mặt hàng ${productCode}`;
          const unit = asText(row.values.unit) || "Cái";
          await tx.inventoryItem.upsert({
            where: { code: productCode },
            create: {
              code: productCode,
              name: productName,
              unit,
              itemType: "FINISHED",
              minStock: 0,
              revenueGroup: revenueCategoryIndex.toCode(revenueSource) || null,
            },
            update: {},
          });
        }

        await setImportTarget(tx, staging, row, "REVENUE_POS", revenueRow.id);
        // KHÔNG trừ kho ngay lúc import nữa. Dòng có mã món nằm ở trạng thái PENDING chờ
        // nút "Rã nguyên liệu" tab Chế biến: rã theo định lượng BTP → TP → combo rồi mới
        // sinh phiếu xuất chế biến / nhập chế biến / xuất bán — nhờ vậy một file doanh thu
        // vừa lên doanh thu vừa đủ dữ liệu chế biến, không phải import thêm lần nào.
      }
      for (let start = 0; start < sourceLines.length; start += 2000) {
        await tx.revenueImportSourceLine.createMany({ data: sourceLines.slice(start, start + 2000) });
      }
      for (let start = 0; start < areaSplits.length; start += 2000) {
        await tx.revenueAreaSplit.createMany({ data: areaSplits.slice(start, start + 2000) });
      }
    }

    if (input.importType === "PAYROLL" && input.rows.some((row) => row.values.total_company_cost !== undefined)) {
      await commitDepartmentPayroll(tx, batch.id, input.rows);
    } else if (input.importType === "PAYROLL") {
      await tx.payrollImportRow.createMany({
        data: input.rows.map((row) => ({
          importBatchId: batch.id,
          period: asText(row.values.period),
          employeeCode: asText(row.values.employee_code),
          employeeName: asText(row.values.employee_name),
          branchCode: asText(row.values.branch_code),
          departmentCode: asText(row.values.department_code),
          baseSalary: asNumber(row.values.base_salary),
          allowanceAmount: asNumber(row.values.allowance_amount),
          bonusAmount: asNumber(row.values.bonus_amount),
          insuranceAmount: asNumber(row.values.insurance_amount),
          taxAmount: asNumber(row.values.tax_amount),
          deductionAmount: asNumber(row.values.deduction_amount),
          netAmount: asNumber(row.values.net_amount),
          externalRef: row.values.external_ref === null ? null : asText(row.values.external_ref),
        })),
      });
    }

    if (input.importType === "MASTER_DATA") {
      for (const row of input.rows) {
        const type = asText(row.values.type).toUpperCase();
        const code = asText(row.values.code).toUpperCase();
        // Nguồn tiền import từ file cũng phải theo cùng luật đặt tên với màn Danh mục.
        const name = type === "MONEY_SOURCE" ? cleanMoneySourceName(asText(row.values.name)) : asText(row.values.name);
        const rawGroup = row.values.group ? asText(row.values.group).toUpperCase() : null;
        const group = type === "REVENUE_EXPENSE_CATEGORY"
          ? normalizeCashflowCategoryType(rawGroup)
          : rawGroup;
        const partnerGroup = row.values.partner_group ? asText(row.values.partner_group).toUpperCase() : "EXTERNAL";
        const branch = row.values.branch ? asText(row.values.branch).toUpperCase() : null;
        // Nhóm kho tương ứng của phân nhóm mặt hàng (BEP/BAR/FOH...) — chỉ INVENTORY_ITEM_GROUP dùng.
        const subGroup = type === "INVENTORY_ITEM_GROUP" && row.values.sub_group ? asText(row.values.sub_group).toUpperCase() : null;
        if (type === "PARTNER" && (!group || !["CUSTOMER", "SUPPLIER", "BOTH", "EMPLOYEE", "OTHER_PARTNER"].includes(group))) {
          throw new Error(`Dòng ${row.rowNumber}: Nhóm đối tác không hợp lệ`);
        }
        if (type === "PARTNER" && !["EXTERNAL", "INTERNAL"].includes(partnerGroup)) {
          throw new Error(`Dòng ${row.rowNumber}: Nhóm đối tượng không hợp lệ`);
        }
        if (type === "MONEY_SOURCE" && (!group || !["CASH", "BANK", "WALLET"].includes(group))) {
          throw new Error(`Dòng ${row.rowNumber}: Nhóm nguồn tiền không hợp lệ`);
        }
        if (type === "REVENUE_EXPENSE_CATEGORY" && !["RECEIPT", "PAYMENT"].includes(group || "")) {
          throw new Error(`Dòng ${row.rowNumber}: Loại Thu/Chi phải là Thu hoặc Chi`);
        }
        const masterStatus = asText(row.values.status).toUpperCase();
        if (masterStatus && !["ACTIVE", "INACTIVE"].includes(masterStatus)) {
          throw new Error(`Dòng ${row.rowNumber}: Trạng thái chỉ nhận ACTIVE hoặc INACTIVE`);
        }
        // Cột không map thì không ghi đè — cùng luật với INVENTORY_ITEM.
        const hasMasterColumn = (field: string) => Boolean(input.mapping[field]);
        const item = await tx.masterDataItem.upsert({
          where: { type_code: { type, code } },
          create: {
            type, code, name, group, subGroup, partnerType: type === "PARTNER" ? group : null, partnerGroup: type === "PARTNER" ? partnerGroup : null, branch,
            taxCode: row.values.tax_code ? asText(row.values.tax_code) : null,
            accountNo: row.values.account_no ? asText(row.values.account_no) : null,
            contactName: asText(row.values.contact_name) || null,
            phone: asText(row.values.phone) || null,
            email: asText(row.values.email) || null,
            address: asText(row.values.address) || null,
            note: asText(row.values.note) || null,
            summarySourceName: type === "MONEY_SOURCE" ? (cleanMoneySourceName(asText(row.values.summary_source_name)) || null) : null,
            status: masterStatus || "ACTIVE",
          },
          update: {
            name, group, partnerType: type === "PARTNER" ? group : null, partnerGroup: type === "PARTNER" ? partnerGroup : null, branch,
            ...(subGroup !== null ? { subGroup } : {}),
            taxCode: row.values.tax_code ? asText(row.values.tax_code) : null,
            accountNo: row.values.account_no ? asText(row.values.account_no) : null,
            ...(hasMasterColumn("contact_name") ? { contactName: asText(row.values.contact_name) || null } : {}),
            ...(hasMasterColumn("phone") ? { phone: asText(row.values.phone) || null } : {}),
            ...(hasMasterColumn("email") ? { email: asText(row.values.email) || null } : {}),
            ...(hasMasterColumn("address") ? { address: asText(row.values.address) || null } : {}),
            ...(hasMasterColumn("note") ? { note: asText(row.values.note) || null } : {}),
            ...(hasMasterColumn("summary_source_name") && type === "MONEY_SOURCE" ? { summarySourceName: cleanMoneySourceName(asText(row.values.summary_source_name)) || null } : {}),
            ...(hasMasterColumn("status") && masterStatus ? { status: masterStatus } : {}),
          },
        });
        await setImportTarget(tx, staging, row, "MASTER_DATA", item.id);
      }
    }

    /**
     * Mẫu "Cập nhật bổ sung mặt hàng" (khách yêu cầu 03/10/2026): chỉ sửa mã ĐÃ CÓ; cột có trong
     * file VÀ ô có giá trị mới ghi đè, ô trống giữ nguyên. Không đụng Loại / ĐVT / quy đổi. Bước
     * xem trước đã chặn mã chưa có và quy Nhóm doanh thu về mã nhóm món.
     */
    if (input.importType === "INVENTORY_ITEM" && input.templateCode === INVENTORY_ITEM_UPDATE_TEMPLATE) {
      const hasValue = (row: ParsedImportRow, field: string) => Boolean(input.mapping[field]) && asText(row.values[field]) !== "";
      for (const row of input.rows) {
        const code = asText(row.values.code).toUpperCase();
        const existing = await tx.inventoryItem.findUnique({ where: { code }, select: { id: true } });
        if (!existing) throw new Error(`Dòng ${row.rowNumber}: Mã [${code}] chưa có trong danh mục — mẫu Cập nhật bổ sung không tạo mã mới`);
        const statusValue = asText(row.values.status).toUpperCase();
        if (statusValue && !["ACTIVE", "INACTIVE"].includes(statusValue)) throw new Error(`Dòng ${row.rowNumber}: Trạng thái chỉ nhận ACTIVE hoặc INACTIVE`);
        const data: Prisma.InventoryItemUpdateInput = {
          ...(hasValue(row, "name") ? { name: asText(row.values.name) } : {}),
          ...(hasValue(row, "goods_group") ? { goodsGroup: normalizeGoodsGroup(row.values.goods_group) } : {}),
          ...(hasValue(row, "tax_item_code") ? { taxItemCode: asText(row.values.tax_item_code) } : {}),
          ...(hasValue(row, "revenue_group") ? { revenueGroup: asText(row.values.revenue_group).toUpperCase() } : {}),
          ...(hasValue(row, "category") ? { category: asText(row.values.category).toUpperCase() } : {}),
          ...(hasValue(row, "min_stock") ? { minStock: asNumber(row.values.min_stock) } : {}),
          ...(hasValue(row, "requires_image") ? { requiresImage: asFlag(row.values.requires_image) } : {}),
          ...(hasValue(row, "note") ? { note: asText(row.values.note) } : {}),
          ...(statusValue ? { status: statusValue } : {}),
        };
        if (Object.keys(data).length > 0) await tx.inventoryItem.update({ where: { id: existing.id }, data });
        await setImportTarget(tx, staging, row, "INVENTORY_ITEM", existing.id);
      }
    } else if (input.importType === "INVENTORY_ITEM") {
      // Cột không được map thì KHÔNG ghi đè giá trị đang có: file thiếu cột "Yêu cầu hình ảnh"
      // mà cứ ghi asFlag(undefined) = false là mọi lần re-import đều reset cờ của item cũ.
      const hasColumn = (field: string) => Boolean(input.mapping[field]);
      // Nhiều dòng cùng mã = khai nhiều ĐVT quy đổi. Chỉ dòng ĐẦU TIÊN (hoặc dòng cắm cờ
      // "ĐVT mua mặc định") được isDefaultPurchase — trước đây mọi dòng đều true, mặc định
      // thành ngẫu nhiên theo thứ tự alphabet.
      const seenDefaultPurchase = new Set<string>();
      const upsertedItemIds = new Map<string, string>();
      // Cột Nhóm doanh thu trên file danh mục cũng hay ghi chữ ("Đồ ăn") thay vì mã.
      const revenueCategoryIndex = await loadRevenueCategoryIndex(tx as unknown as Prisma.TransactionClient);
      for (const row of input.rows) {
        const code = asText(row.values.code).toUpperCase();
        const name = asText(row.values.name);
        const itemType = normalizeInventoryItemType(row.values.item_type);
        const category = asText(row.values.category).toUpperCase() || null;
        // Nhóm doanh thu khai bằng MÃ danh mục Thu (REV_FOOD...) nên chuẩn hoá hoa như category.
        // Mã lạ vẫn giữ nguyên để giao diện hiện "(ngoài danh mục)" thay vì im lặng nuốt mất.
        const revenueGroupInput = cleanRevenueSourceInput(row.values.revenue_group);
        const revenueGroup = revenueCategoryIndex.toCode(revenueGroupInput) || revenueGroupInput.toUpperCase() || null;
        const unit = asText(row.values.unit);
        if (!(INVENTORY_ITEM_TYPES as readonly string[]).includes(itemType)) {
          throw new Error(`Dòng ${row.rowNumber}: Loại hàng không hợp lệ`);
        }
        const statusValue = asText(row.values.status).toUpperCase();
        if (statusValue && !["ACTIVE", "INACTIVE"].includes(statusValue)) {
          throw new Error(`Dòng ${row.rowNumber}: Trạng thái chỉ nhận ACTIVE hoặc INACTIVE`);
        }
        // Dòng LẶP MÃ trong cùng file chỉ để khai thêm ĐVT quy đổi — không đụng master data
        // lần nữa, nếu không ô trống của dòng sau sẽ đè giá trị dòng đầu (note, tồn tối thiểu...).
        const repeatedItemId = upsertedItemIds.get(code);
        if (repeatedItemId) {
          const purchaseUnitRepeat = row.values.purchase_unit ? asText(row.values.purchase_unit) : "";
          const conversionRateRepeat = row.values.conversion_rate ? asNumber(row.values.conversion_rate) : 0;
          if (purchaseUnitRepeat || conversionRateRepeat) {
            if (!purchaseUnitRepeat || conversionRateRepeat < 1) throw new Error(`Dòng ${row.rowNumber}: ĐVT mua và tỷ lệ quy đổi phải hợp lệ`);
            // Cùng luật với dòng đầu: ĐVT mua trùng ĐVT tồn thì tỷ lệ bắt buộc là 1. Thiếu chốt
            // này thì dòng lặp mã GHI ĐÈ luôn tỷ lệ của dòng ĐVT cơ bản (1 -> 1000) — đúng cơ chế
            // đã đẻ ra 1.277 mặt hàng khai sai trong danh mục hiện tại.
            const baseUnitRepeat = (await tx.inventoryItem.findUnique({ where: { id: repeatedItemId }, select: { unit: true } }))?.unit || "";
            if (purchaseUnitRepeat.trim().toUpperCase() === baseUnitRepeat.trim().toUpperCase() && conversionRateRepeat !== 1) {
              throw new Error(`Dòng ${row.rowNumber}: ĐVT mua [${purchaseUnitRepeat}] trùng ĐVT tồn kho nên tỷ lệ quy đổi phải là 1. Muốn khai "1 ${purchaseUnitRepeat} = ${conversionRateRepeat} đơn vị nhỏ" thì cột ĐVT tồn kho phải là đơn vị nhỏ đó.`);
            }
            const explicitDefaultRepeat = hasColumn("is_default_purchase") ? asFlag(row.values.is_default_purchase) : !seenDefaultPurchase.has(code);
            const isDefaultRepeat = explicitDefaultRepeat && !seenDefaultPurchase.has(code);
            if (isDefaultRepeat) seenDefaultPurchase.add(code);
            await tx.itemUnitConversion.upsert({
              where: { itemId_unitCode: { itemId: repeatedItemId, unitCode: purchaseUnitRepeat.toUpperCase() } },
              create: { itemId: repeatedItemId, unitCode: purchaseUnitRepeat.toUpperCase(), unitName: purchaseUnitRepeat, conversionRate: conversionRateRepeat, isDefaultPurchase: isDefaultRepeat, note: asText(row.values.conversion_note) || null },
              update: { unitName: purchaseUnitRepeat, conversionRate: conversionRateRepeat, isDefaultPurchase: isDefaultRepeat, note: asText(row.values.conversion_note) || null },
            });
          }
          await setImportTarget(tx, staging, row, "INVENTORY_ITEM", repeatedItemId);
          continue;
        }
        const item = await tx.inventoryItem.upsert({
          where: { code },
          create: {
            code, name, itemType, category, revenueGroup, unit,
            goodsGroup: normalizeGoodsGroup(row.values.goods_group),
            taxItemCode: asText(row.values.tax_item_code) || null,
            minStock: asNumber(row.values.min_stock),
            requiresImage: asFlag(row.values.requires_image),
            note: asText(row.values.note) || null,
            status: statusValue || "ACTIVE",
          },
          update: {
            name, itemType, unit,
            // Nhóm mặt hàng cũng phải theo luật "cột không map thì không ghi đè". File bổ sung
            // ĐVT mua thường chỉ mang Mã/Tên/Loại/ĐVT — để category ngoài guard này thì mỗi lần
            // import bổ sung là xoá sạch phân nhóm của toàn bộ mã trong file.
            ...(hasColumn("category") ? { category } : {}),
            ...(hasColumn("revenue_group") ? { revenueGroup } : {}),
            ...(hasColumn("goods_group") ? { goodsGroup: normalizeGoodsGroup(row.values.goods_group) } : {}),
            ...(hasColumn("tax_item_code") ? { taxItemCode: asText(row.values.tax_item_code) || null } : {}),
            ...(hasColumn("min_stock") ? { minStock: asNumber(row.values.min_stock) } : {}),
            ...(hasColumn("requires_image") ? { requiresImage: asFlag(row.values.requires_image) } : {}),
            ...(hasColumn("note") ? { note: asText(row.values.note) || null } : {}),
            // Có mặt trong file danh mục = mã còn dùng, nên bật lại ACTIVE khi file KHÔNG khai
            // cột Trạng thái. Không có luật này thì mã bị rollback lô import ngưng hàng loạt
            // (rollbackInventoryItems) kẹt "Ngưng" vĩnh viễn: import lại vẫn không bật lên được
            // và mọi file BOM/nhập kho sau đó đều bị chặn "dang ngung hoat dong".
            // File khai rõ INACTIVE thì vẫn tôn trọng file.
            ...(hasColumn("status") ? (statusValue ? { status: statusValue } : {}) : { status: "ACTIVE" }),
          },
        });
        await tx.itemUnitConversion.upsert({
          where: { itemId_unitCode: { itemId: item.id, unitCode: unit.toUpperCase() } },
          create: { itemId: item.id, unitCode: unit.toUpperCase(), unitName: unit, conversionRate: 1, note: "ĐVT cơ bản" },
          update: { unitName: unit, conversionRate: 1 },
        });
        const purchaseUnit = row.values.purchase_unit ? asText(row.values.purchase_unit) : "";
        const conversionRate = row.values.conversion_rate ? asNumber(row.values.conversion_rate) : 0;
        if (purchaseUnit || conversionRate) {
          if (!purchaseUnit || conversionRate < 1) throw new Error(`Dòng ${row.rowNumber}: ĐVT mua và tỷ lệ quy đổi phải hợp lệ`);
          // Chặn khai "1 KG = 1000 KG": ĐVT mua trùng ĐVT tồn thì tỷ lệ bắt buộc là 1, nếu không
          // mọi phiếu sau này nhân sai gấp `conversionRate` lần (xem lib/unit-conversion.ts).
          if (purchaseUnit.trim().toUpperCase() === unit.trim().toUpperCase() && conversionRate !== 1) {
            throw new Error(`Dòng ${row.rowNumber}: ĐVT mua [${purchaseUnit}] trùng ĐVT tồn kho nên tỷ lệ quy đổi phải là 1. Muốn khai "1 ${purchaseUnit} = ${conversionRate} đơn vị nhỏ" thì cột ĐVT tồn kho phải là đơn vị nhỏ đó.`);
          }
          const explicitDefault = hasColumn("is_default_purchase") ? asFlag(row.values.is_default_purchase) : !seenDefaultPurchase.has(code);
          const isDefaultPurchase = explicitDefault && !seenDefaultPurchase.has(code);
          if (isDefaultPurchase) seenDefaultPurchase.add(code);
          await tx.itemUnitConversion.upsert({
            where: { itemId_unitCode: { itemId: item.id, unitCode: purchaseUnit.toUpperCase() } },
            create: { itemId: item.id, unitCode: purchaseUnit.toUpperCase(), unitName: purchaseUnit, conversionRate, isDefaultPurchase, note: asText(row.values.conversion_note) || null },
            update: { unitName: purchaseUnit, conversionRate, isDefaultPurchase, note: asText(row.values.conversion_note) || null },
          });
        }
        upsertedItemIds.set(code, item.id);
        await setImportTarget(tx, staging, row, "INVENTORY_ITEM", item.id);
      }
    }

    if (input.importType === "INVENTORY_TRANSACTION") {
      const groups = new Map<string, ParsedImportRow[]>();
      for (const row of input.rows) {
        const transactionType = normalizeStockTransactionType(row.values.transaction_type);
        /**
         * Khoá gom phiếu: SỐ CHỨNG TỪ trước, không có thì tới GHI CHÚ, cuối cùng mới tách từng dòng.
         *
         * Nhiều nơi không đánh số chứng từ cho từng lần giao hàng (chợ, đặt lẻ) — trước đây mỗi
         * dòng như vậy thành một phiếu riêng, một lần giao 30 mặt hàng ra 30 phiếu. Nay khai
         * cùng một câu ghi chú là gom được thành một phiếu, đúng như số chứng từ (khách hỏi
         * 21/09/2026). Vẫn phải cùng ngày, cùng cửa hàng, cùng kho, cùng loại giao dịch.
         */
        const referenceCode = asText(row.values.reference_code)
          || asText(row.values.note)
          || `ROW-${row.rowNumber}`;
        const key = [
          referenceCode,
          // NGÀY phải nằm trong khoá gom: cùng một hoá đơn mà hàng về hai ngày thì phải ra hai
          // phiếu. Thiếu ngày (như trước) thì hai ngày dính làm một và cả lô ghi vào ngày của
          // dòng ĐẦU TIÊN — tồn kho đứng sai ngày mà không ai thấy (khách chốt 20/09/2026).
          asDate(row.values.transaction_date).toISOString().slice(0, 10),
          transactionType,
          // Hai loại hủy khác nhau không được gộp chung một phiếu dù cùng số chứng từ.
          asText(row.values.waste_type).toUpperCase(),
          // Xuất khác hai hạng mục P&L khác nhau là hai phiếu.
          asText(row.values.pnl_item_code).toUpperCase(),
          asText(row.values.branch_code).toUpperCase(),
          asText(row.values.warehouse_code).toUpperCase(),
          asText(row.values.to_warehouse_code).toUpperCase(),
        ].join("|");
        groups.set(key, [...(groups.get(key) || []), row]);
      }
      for (const rows of groups.values()) {
        const first = rows[0];
        // Có giờ thì phiếu mang đúng giờ Việt Nam để tách trước / sau giờ chốt kiểm kê; không có = 07:00 như cũ.
        const transactionDate = withVietnamTime(asDate(first.values.transaction_date), asText(first.values.transaction_time) || null);
        const transactionType = normalizeStockTransactionType(first.values.transaction_type);
        const prefix = transactionType === "NHAP_MUA" ? "NM"
          : transactionType === "NHAP_KHAC" ? "NK"
          : transactionType === "XUAT_HUY" ? "HH"
          : transactionType === "XUAT_TEST_MON" ? "XTM"
          : transactionType === "XUAT_TRA_NCC" ? "XTN"
          : transactionType === "DIEU_CHUYEN" ? "DCK" : "XK";
        /**
         * Mã phiếu LUÔN do hệ thống cấp; số chứng từ của NCC chỉ nằm ở cột `referenceCode`.
         *
         * Trước đây mã phiếu lấy thẳng số chứng từ, mà `code` là duy nhất toàn hệ thống: một
         * hoá đơn về hai kho, hoặc số hoá đơn đã dùng ở lô import trước / phiếu lập tay, là
         * commit chết với "Dữ liệu bị trùng với bản ghi đã tồn tại (InventoryTransaction: code)"
         * — khách gặp đúng lỗi này ngày 20/09/2026 và không có cách nào tự gỡ.
         *
         * nextStockDocCode tra bằng SQL thô nên thấy cả phiếu đã xoá mềm: max + 1 trong đúng
         * chuỗi loại + năm, không bao giờ cấp trúng mã đang sống.
         */
        const transactionCode = await nextStockDocCode(tx, prefix, transactionDate, asText(first.values.branch_code));
        const lines = rows.map((row) => {
          // Bước xem trước đã chuẩn hoá ô này về "KKKNT" / "8%" và chặn mọi giá trị lạ, nên
          // tới đây luôn đọc được; không đọc được thì coi như không có thuế.
          const vat = parseVatRate(row.values.vat_rate);
          return {
            itemCode: asText(row.values.item_code).toUpperCase(),
            inputQuantity: asNumber(row.values.quantity),
            inputUnitCode: asText(row.values.unit_code),
            inputUnitCost: asNumber(row.values.unit_cost),
            vatRate: vat.ok ? vat.rate : null,
            // Bước xem trước đã chốt tiền thuế: số tự tính, hoặc số trên hoá đơn khi file khai
            // cột "Thành tiền sau thuế" lệch vài đồng do NCC làm tròn kiểu khác.
            vatAmount: row.values.vat_amount === undefined ? undefined : asNumber(row.values.vat_amount),
          };
        });
        // Điều chuyển đi qua postStockTransfer: chặn FINISHED + tự sinh công nợ nội bộ
        // khi kho nhận thuộc nhà hàng khác (preview đã điền to_branch_code).
        const transaction = transactionType === "DIEU_CHUYEN"
          ? (await postStockTransfer(tx, {
              importBatchId: batch.id,
              code: transactionCode,
              transactionDate,
              branchCode: asText(first.values.branch_code),
              warehouseCode: asText(first.values.warehouse_code),
              toWarehouseCode: asText(first.values.to_warehouse_code),
              toBranchCode: asText(first.values.to_branch_code) || null,
              referenceCode: asText(first.values.reference_code) || null,
              note: asText(first.values.note) || null,
              createdBy: input.uploadedBy,
              lines,
            })).transaction
          : await postInventoryTransaction(tx, {
              importBatchId: batch.id,
              code: transactionCode,
              transactionType,
              subType: transactionType === "XUAT_HUY" ? asText(first.values.waste_type) || null : null,
              pnlItemCode: transactionType === "XUAT_KHAC" ? asText(first.values.pnl_item_code).toUpperCase() || null : null,
              transactionDate,
              branchCode: asText(first.values.branch_code),
              warehouseCode: asText(first.values.warehouse_code),
              toWarehouseCode: asText(first.values.to_warehouse_code) || null,
              referenceType: "IMPORT",
              referenceCode: asText(first.values.reference_code) || null,
              partnerCode: asText(first.values.partner_code) || null,
              note: asText(first.values.note) || null,
              createdBy: input.uploadedBy,
              // Chi phí mua hàng ghi một lần cho cả phiếu, ở dòng nào cũng được — cộng các dòng lại.
              purchaseCost: rows.reduce((sum, row) => sum + (asNumber(row.values.purchase_cost) || 0), 0),
              lines,
            });
        // Nhập mua có khai NCC thì sinh luôn khoản phải trả: hàng về kho là nợ NCC, trừ khi
        // phiếu chi trả tiền cho chính đối tác đó cấn lại (khách chốt 21/09/2026).
        await createPurchasePayable(tx, transaction, {
          importBatchId: batch.id,
          dueDate: first.values.payment_due_date ? asDate(first.values.payment_due_date) : null,
        });
        for (const row of rows) await setImportTarget(tx, staging, row, "INVENTORY_TRANSACTION", transaction.id);
      }
    }

    if (input.importType === "BOM") {
      // Gom theo MÓN + NGÀY HIỆU LỰC: một file được phép chứa nhiều phiên bản công thức của
      // cùng một món (V1 hiệu lực 01/07, V2 hiệu lực 01/08). Gom chỉ theo mã món như trước
      // là hai phiên bản dính thành một công thức cộng dồn nguyên liệu — trừ kho gấp đôi.
      const groups = new Map<string, ParsedImportRow[]>();
      for (const row of input.rows) {
        const productCode = asText(row.values.product_code).toUpperCase();
        // Cột Cửa hàng để trống = công thức dùng chung; khai mã = bản riêng của cửa hàng đó.
        // Phải nằm trong khoá nhóm, nếu không hai cửa hàng pha khác nhau sẽ dính thành một
        // công thức cộng dồn nguyên liệu.
        const branchCode = asText(row.values.branch_code).toUpperCase();
        const effective = asDate(row.values.effective_date).toISOString().slice(0, 10);
        const key = `${productCode}|${branchCode}|${effective}`;
        groups.set(key, [...(groups.get(key) || []), row]);
      }
      // Tạo theo thứ tự ngày hiệu lực tăng dần để version tăng cùng chiều thời gian.
      const orderedGroups = [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      for (const [groupKey, rows] of orderedGroups) {
        const [productCode, branchList] = groupKey.split("|");
        const first = rows[0];
        const productItem = await tx.inventoryItem.findUnique({ where: { code: productCode } });
        if (!productItem) throw new Error(`Dong ${first.rowNumber}: Khong tim thay san pham ${productCode}`);
        // Một ô Cửa hàng khai nhiều nơi ("NME,ASA") = cùng một công thức áp cho từng nơi đó:
        // lưu mỗi cửa hàng một bản, màn hình gom lại thành một dòng. Ô trống = một bản chung.
        const branchScopes = branchList ? branchList.split(",").filter(Boolean) : [""];
        const createdForGroup = [];
        for (const branchCode of branchScopes) {
        // Phiên bản và việc hạ bản cũ chỉ tính TRONG phạm vi của chính nó: import bản dùng
        // chung không được đụng tới công thức riêng của cửa hàng nào (khách chốt 20/09/2026),
        // và ngược lại.
        const branchScope = branchCode ? { branchCode } : { branchCode: null };
        const latest = await tx.recipe.findFirst({ where: { productCode, ...branchScope }, orderBy: { version: "desc" } });
        await tx.recipe.updateMany({ where: { productCode, ...branchScope, status: "ACTIVE" }, data: { status: "INACTIVE" } });
        // Hệ số quy đổi mẻ chuẩn bị về ĐVT tồn kho (sheet Chi tiết cột "He so quy doi ve DVT ton kho").
        // Ô hệ số trống thì suy từ ĐVT mẻ dạng "650GR"; mẻ khác ĐVT tồn mà hệ số 1 thì chặn cả file.
        const batchUnit = asText(first.values.product_unit) || productItem.unit;
        const outputConversionRate = resolveOutputConversionRate(asNumber(first.values.output_conversion_rate), batchUnit, productItem.unit);
        const outputRateProblem = outputConversionRateProblem(batchUnit, productItem.unit, outputConversionRate);
        if (outputRateProblem) throw new Error(`Dong ${first.rowNumber} (${productCode}): ${outputRateProblem}`);
        const recipe = await tx.recipe.create({
          data: {
            // Mã bản riêng có thêm mã cửa hàng để không đụng mã bản chung (code là UNIQUE).
            code: `${productCode}${branchCode ? `-${branchCode}` : ""}-V${(latest?.version || 0) + 1}`,
            productCode,
            branchCode: branchCode || null,
            productName: asText(first.values.product_name),
            unit: batchUnit,
            outputConversionRate,
            // BTP không có giá bán theo file mẫu; FINISHED lấy từ cột Gia ban.
            sellingPrice: productItem.itemType === "SEMI_FINISHED" ? 0 : asNumber(first.values.selling_price),
            version: (latest?.version || 0) + 1,
            effectiveFrom: asDate(rows[0].values.effective_date),
            note: asText(rows[0].values.note) || null,
            status: "ACTIVE",
            lines: {
              create: await Promise.all(rows.map(async (row) => {
                const item = await tx.inventoryItem.findUnique({ where: { code: asText(row.values.ingredient_code).toUpperCase() }, include: { unitConversions: true } });
                if (!item) throw new Error(`Dong ${row.rowNumber}: Khong tim thay nguyen lieu ${asText(row.values.ingredient_code)}`);
                // ĐVT nguyên liệu có thể là ĐVT quy đổi: ưu tiên hệ số khai thẳng, sau đó tra danh mục.
                const ingredientUnit = asText(row.values.ingredient_unit);
                let conversionRate = asNumber(row.values.ingredient_conversion_rate);
                if (!(conversionRate > 0)) {
                  if (!ingredientUnit || ingredientUnit.toUpperCase() === item.unit.toUpperCase()) {
                    conversionRate = 1;
                  } else {
                    const conversion = item.unitConversions.find((unit) => unit.unitCode.toUpperCase() === ingredientUnit.toUpperCase());
                    if (!conversion) throw new Error(`Dong ${row.rowNumber}: DVT [${ingredientUnit}] chua co trong quy doi cua ${item.code}`);
                    conversionRate = conversion.conversionRate;
                  }
                }
                // File định lượng của khách điền sẵn cột hệ số bằng 1000 cho cả nguyên liệu vốn
                // đã tính bằng GR — quy một đơn vị ra chính nó, đúng thứ lib/unit-conversion.ts
                // chặn. Ép qua luật đó, nếu không mỗi lần import lại là BOM hỏng lại.
                conversionRate = safeConversionRate(item.unit, { unitCode: ingredientUnit || item.unit, conversionRate });
                return {
                  itemId: item.id,
                  quantity: asNumber(row.values.quantity),
                  unitCode: ingredientUnit || null,
                  conversionRate,
                  wasteRate: asNumber(row.values.waste_rate),
                };
              })),
            },
          },
        });
        createdForGroup.push(recipe);
        }
        // Gắn dòng file với bản ĐẦU TIÊN đã tạo (rollback tra theo mã món + cửa hàng trong
        // normalizedJson nên vẫn hạ/bật đúng mọi bản của nhóm).
        for (const row of rows) await setImportTarget(tx, staging, row, "BOM", createdForGroup[0].id);
      }
    }

    if (input.importType === "STOCKTAKE") {
      const groups = new Map<string, ParsedImportRow[]>();
      for (const row of input.rows) {
        const key = [
          asDate(row.values.stocktake_date).toISOString().slice(0, 10),
          asText(row.values.branch_code).toUpperCase(),
          asText(row.values.warehouse_code).toUpperCase(),
        ].join("|");
        groups.set(key, [...(groups.get(key) || []), row]);
      }
      for (const rows of groups.values()) {
        const first = rows[0];
        const stocktakeDate = asDate(first.values.stocktake_date);
        const stocktake = await tx.stocktakeSession.create({
          data: {
            code: asText(first.values.code) || await nextStocktakeCode(tx, stocktakeDate, asText(first.values.branch_code)),
            stocktakeDate,
            branchCode: asText(first.values.branch_code),
            warehouseCode: asText(first.values.warehouse_code),
            status: "APPROVED",
            approvedBy: input.uploadedBy,
            approvedAt: new Date(),
            note: asText(first.values.note) || null,
            createdBy: input.uploadedBy,
          },
        });
        const inboundLines = [];
        const outboundLines = [];
        // Kiểm DƯ bán thành phẩm có định lượng chờ rã BOM thay vì nhập kiểm kê — cùng luật với
        // duyệt kiểm kê trên màn hình (khách chốt 28/09/2026).
        const isExplodable = await semiFinishedWithRecipeChecker(tx as unknown as TxClient, asText(first.values.branch_code), stocktakeDate);
        let deferredSurplus = false;
        for (const row of rows) {
          const item = await tx.inventoryItem.findUnique({
            where: { code: asText(row.values.item_code).toUpperCase() },
            include: { unitConversions: { select: { unitCode: true, conversionRate: true } } },
          });
          if (!item) throw new Error(`Dong ${row.rowNumber}: Khong tim thay mat hang ${asText(row.values.item_code)}`);
          if (!isWarehouseStocktakeItemType(item.itemType)) {
            throw new Error(`Dong ${row.rowNumber}: ${item.code} la CCDC/Tai san; hay kiem ke tai phan he Tai san & khau hao`);
          }
          const balance = await tx.inventoryBalance.findUnique({ where: { itemId_warehouseCode: { itemId: item.id, warehouseCode: asText(first.values.warehouse_code) } } });
          const systemQuantity = balance?.quantity || 0;
          // Số đếm khai theo cột DVT (thùng/chai...) — quy về ĐVT tồn kho; đơn giá cùng ĐVT đó.
          const unitCode = asText(row.values.unit_code) || item.unit;
          const rate = conversionRateForUnit(item.unit, item.unitConversions, unitCode);
          if (rate === null) throw new Error(`Dong ${row.rowNumber}: DVT [${unitCode}] chua co trong quy doi cua ${item.code}`);
          const countedQuantity = asNumber(row.values.actual_quantity);
          const actualQuantity = Math.round(countedQuantity * rate * 1e6) / 1e6;
          const varianceQuantity = actualQuantity - systemQuantity;
          const declaredUnitCost = asNumber(row.values.unit_cost) / rate;
          await tx.stocktakeLine.create({
            data: {
              stocktakeId: stocktake.id, itemId: item.id, systemQuantity, actualQuantity, varianceQuantity,
              unitCost: declaredUnitCost > 0 ? declaredUnitCost : null,
              unitInputs: rate === 1 ? null : JSON.stringify([{ unitCode, quantity: countedQuantity, conversionRate: rate }]),
              reason: asText(row.values.reason) || null,
            },
          });
          await setImportTarget(tx, staging, row, "STOCKTAKE", stocktake.id);
          // Hàng đếm THỪA mà kho chưa có giá vốn và file không khai "Đơn giá": lấy giá mua gần nhất / giá kho
          // khác; không có ở đâu cả thì ghi 0 đ, phần thừa đi theo giá bình quân tháng (khách chốt 15/10/2026).
          const surplusToExplode = varianceQuantity > 0 && isExplodable(item);
          let surplusUnitCost = (balance?.averageCost || 0) > 0 ? balance?.averageCost || 0 : declaredUnitCost;
          if (varianceQuantity > 0 && !surplusToExplode && surplusUnitCost <= 0) {
            surplusUnitCost = await latestKnownUnitCost(tx, item.id, asText(first.values.warehouse_code));
          }
          if (surplusToExplode) deferredSurplus = true;
          else if (varianceQuantity > 0) inboundLines.push({ itemId: item.id, inputQuantity: varianceQuantity, inputUnitCode: item.unit, inputUnitCost: surplusUnitCost });
          if (varianceQuantity < 0) outboundLines.push({ itemId: item.id, inputQuantity: Math.abs(varianceQuantity), inputUnitCode: item.unit, inputUnitCost: 0 });
        }
        if (deferredSurplus) await tx.stocktakeSession.update({ where: { id: stocktake.id }, data: { explosionStatus: EXPLOSION_PENDING } });
        if (inboundLines.length > 0) await postInventoryTransaction(tx, {
          importBatchId: batch.id,
          code: `${stocktake.code}-N`,
          transactionType: "NHAP_KIEM_KE",
          transactionDate: stocktakeDate,
          branchCode: asText(first.values.branch_code),
          warehouseCode: asText(first.values.warehouse_code),
          referenceType: "STOCKTAKE",
          referenceId: stocktake.id,
          referenceCode: stocktake.code,
          createdBy: input.uploadedBy,
          lines: inboundLines,
        });
        if (outboundLines.length > 0) await postInventoryTransaction(tx, {
          importBatchId: batch.id,
          code: `${stocktake.code}-X`,
          transactionType: "XUAT_KIEM_KE",
          transactionDate: stocktakeDate,
          branchCode: asText(first.values.branch_code),
          warehouseCode: asText(first.values.warehouse_code),
          referenceType: "STOCKTAKE",
          referenceId: stocktake.id,
          referenceCode: stocktake.code,
          createdBy: input.uploadedBy,
          lines: outboundLines,
        });
      }
    }

    if (input.importType === "PRODUCTION") {
      for (const row of input.rows) {
        const productionDate = asDate(row.values.production_date);
        const productCode = asText(row.values.product_code).toUpperCase();
        const branchCode = asText(row.values.branch_code);
        const warehouseCode = asText(row.values.warehouse_code);
        const toWarehouseCode = asText(row.values.to_warehouse_code) || warehouseCode;
        const productQuantity = asNumber(row.values.product_quantity);
        const productItem = await tx.inventoryItem.findUnique({ where: { code: productCode } });
        if (!productItem) throw new Error(`Dong ${row.rowNumber}: Khong tim thay ban thanh pham ${productCode}`);
        // Cong thuc hieu luc TAI NGAY CHE BIEN — cung luat voi POS va man Che bien.
        const recipe = await tx.recipe.findFirst({
          where: { productCode, effectiveFrom: { lte: productionDate } },
          include: { lines: true },
          orderBy: [{ effectiveFrom: "desc" }, { version: "desc" }],
        });
        if (!recipe || recipe.lines.length === 0) throw new Error(`Dong ${row.rowNumber}: Chua co BOM hieu luc tai ngay ${asText(row.values.production_date)} cho ${productCode}`);
        // Cùng luật với import Nhập/Xuất kho: mã phiếu do hệ thống cấp, số chứng từ của người
        // dùng chỉ nằm ở cột referenceCode. Lấy số chứng từ làm mã thì hai lệnh chế biến khai
        // cùng số là commit chết vì trùng mã, không tự gỡ được.
        const runCode = await nextStockDocCode(tx, "CB", productionDate, asText(row.values.branch_code));
        const referenceCode = asText(row.values.reference_code) || runCode;
        const issue = await postInventoryTransaction(tx, {
          importBatchId: batch.id,
          code: `${runCode}-X`,
          transactionType: "XUAT_CHE_BIEN",
          transactionDate: productionDate,
          branchCode,
          warehouseCode,
          referenceType: "PRODUCTION",
          referenceCode,
          note: asText(row.values.note) || null,
          createdBy: input.uploadedBy,
          lines: recipe.lines.map((line) => ({
            itemId: line.itemId,
            inputQuantity: line.quantity * (1 + line.wasteRate / 100) * productQuantity,
            inputUnitCode: "",
            inputUnitCost: 0,
          })),
        });
        const totalCost = issue.lines.reduce((sum, line) => sum + line.totalCost, 0);
        await postInventoryTransaction(tx, {
          importBatchId: batch.id,
          code: `${runCode}-N`,
          transactionType: "NHAP_CHE_BIEN",
          transactionDate: productionDate,
          branchCode,
          warehouseCode: toWarehouseCode,
          referenceType: "PRODUCTION",
          referenceCode,
          note: asText(row.values.note) || null,
          createdBy: input.uploadedBy,
          lines: [{
            itemId: productItem.id,
            inputQuantity: productQuantity,
            inputUnitCode: productItem.unit,
            inputUnitCost: productQuantity > 0 ? totalCost / productQuantity : 0,
          }],
        });
        await setImportTarget(tx, staging, row, "PRODUCTION", issue.id);
      }
    }

    if (input.importType === "WASTE") {
      for (const row of input.rows) {
        const wasteDate = asDate(row.values.waste_date);
        const productCode = asText(row.values.product_code).toUpperCase();
        const productQuantity = asNumber(row.values.product_quantity);
        const recipe = await tx.recipe.findFirst({
          where: { productCode, effectiveFrom: { lte: wasteDate } },
          include: { lines: true },
          orderBy: [{ effectiveFrom: "desc" }, { version: "desc" }],
        });
        if (!recipe || recipe.lines.length === 0) throw new Error(`Dong ${row.rowNumber}: Chua co BOM hieu luc tai ngay ${asText(row.values.waste_date)} cho ${productCode}`);
        const transaction = await postInventoryTransaction(tx, {
          importBatchId: batch.id,
          code: await nextStockDocCode(tx, "HH", wasteDate, asText(row.values.branch_code)),
          transactionType: "XUAT_HUY",
          transactionDate: wasteDate,
          branchCode: asText(row.values.branch_code),
          warehouseCode: asText(row.values.warehouse_code),
          referenceType: "POS_WASTE",
          referenceCode: productCode,
          note: `Huy ${productQuantity} x ${productCode}: ${asText(row.values.reason)}`,
          createdBy: input.uploadedBy,
          lines: recipe.lines.map((line) => ({
            itemId: line.itemId,
            inputQuantity: line.quantity * (1 + line.wasteRate / 100) * productQuantity,
            inputUnitCode: "",
            inputUnitCost: 0,
          })),
        });
        await setImportTarget(tx, staging, row, "WASTE", transaction.id);
      }
    }

    if (input.importType === "ASSET_STOCKTAKE") {
      const groups = new Map<string, ParsedImportRow[]>();
      for (const row of input.rows) {
        const key = [asDate(row.values.stocktake_date).toISOString().slice(0, 10), asText(row.values.branch_code).toUpperCase()].join("|");
        groups.set(key, [...(groups.get(key) || []), row]);
      }
      for (const rows of groups.values()) {
        const first = rows[0];
        const stocktakeDate = asDate(first.values.stocktake_date);
        const { head, format } = documentCodeSeries({ prefix: "KKTS", date: stocktakeDate, branchCode: asText(first.values.branch_code), legacyHead: `KKTS-${stocktakeDate.getUTCFullYear()}-` });
        const issued = await tx.$queryRaw<Array<{ code: string }>>`SELECT "code" FROM "AssetStocktakeSession" WHERE "code" LIKE ${head + "%"}`;
        const session = await tx.assetStocktakeSession.create({
          data: {
            importBatchId: batch.id,
            code: format(nextSeqFromCodes(issued.map((row) => row.code), head)),
            stocktakeDate,
            branchCode: asText(first.values.branch_code),
            status: "APPROVED",
            approvedBy: input.uploadedBy,
            approvedAt: new Date(),
            createdBy: input.uploadedBy,
          },
        });
        for (const row of rows) {
          const assetCode = asText(row.values.asset_code).toUpperCase();
          // Một mã có thể nhiều đợt: file kiểm kê đếm THEO MÃ, hệ thống chia về từng đợt
          // (lib/asset-lot.ts distributeStocktakeCount — thừa vào đợt mới nhất, thiếu trừ từ đợt mới).
          // Chỉ các đợt của cửa hàng đang kiểm: cùng mã có thể nằm ở nhiều nhà hàng.
          const lots = await tx.assetRecord.findMany({ where: { code: assetCode, branchCode: session.branchCode, deletedAt: null, status: { notIn: ["DISPOSED", "TRANSFERRED"] } }, orderBy: { lotNo: "asc" } });
          if (lots.length === 0) throw new Error(`Dong ${row.rowNumber}: Khong tim thay tai san ${assetCode} o cua hang ${session.branchCode}`);
          const actualQuantity = asNumber(row.values.actual_quantity);
          const distributed = distributeStocktakeCount(lots.map((lot) => ({ id: lot.id, lotNo: lot.lotNo, quantity: lot.quantity })), actualQuantity);
          for (const lot of distributed) {
            await tx.assetStocktakeLine.create({
              data: {
                sessionId: session.id,
                assetId: lot.id,
                systemQuantity: lot.systemQuantity,
                actualQuantity: lot.actualQuantity,
                varianceQuantity: lot.actualQuantity - lot.systemQuantity,
                condition: asText(row.values.condition) || null,
                note: asText(row.values.note) || null,
                imageUrl: asText(row.values.image_url) || null,
              },
            });
            // Duyệt kiểm kê = số đếm là số chốt: cập nhật số lượng sổ sách theo thực tế.
            await tx.assetRecord.update({ where: { id: lot.id }, data: { quantity: lot.actualQuantity } });
          }
          await setImportTarget(tx, staging, row, "ASSET_STOCKTAKE", session.id);
        }
      }
    }

    if (input.importType === "OPENING_BALANCE") {
      const openingKeys = Array.from(new Map(input.rows.map((row) => {
        const values = row.values;
        const key = [
          asText(values.period),
          asText(values.branch_code),
          asText(values.balance_type).toUpperCase(),
          asText(values.object_code).toUpperCase(),
          asText(values.money_source_code).toUpperCase(),
          asText(values.warehouse_code).toUpperCase(),
          asText(values.department_code).toUpperCase(),
        ].join("|");
        return [key, values];
      })).values());
      // Đầu kỳ tồn kho ĐANG có hiệu lực của các khoá sắp thay: import lại chỉ cộng / trừ phần
      // chênh vào tồn (applyOpeningInventoryChange), không ghi đè mất phát sinh đã có.
      const replacedInventoryOpenings = await tx.openingBalance.findMany({
        where: {
          balanceType: "INVENTORY",
          status: { in: ["CONFIRMED", "POSTED"] },
          deletedAt: null,
          OR: openingKeys.map((values) => ({
            period: asText(values.period),
            branchCode: asText(values.branch_code),
            balanceType: asText(values.balance_type).toUpperCase(),
            objectCode: asText(values.object_code) || null,
            moneySourceCode: asText(values.money_source_code) || null,
            warehouseCode: asText(values.warehouse_code) || null,
            departmentCode: asText(values.department_code) || null,
          })),
        },
        select: { objectCode: true, warehouseCode: true, quantity: true, unitCost: true },
      });
      const replacedOpeningOf = (objectCode: string, warehouseCode: string) => {
        const rows = replacedInventoryOpenings.filter((row) => (row.objectCode || "").toUpperCase() === objectCode.toUpperCase() && (row.warehouseCode || "") === warehouseCode);
        const quantity = rows.reduce((sum, row) => sum + (row.quantity || 0), 0);
        const value = rows.reduce((sum, row) => sum + (row.quantity || 0) * (row.unitCost || 0), 0);
        return { quantity, unitCost: Math.abs(quantity) > 0.000001 ? value / quantity : 0 };
      };
      await tx.openingBalance.deleteMany({
        where: {
          OR: openingKeys.map((values) => ({
            period: asText(values.period),
            branchCode: asText(values.branch_code),
            balanceType: asText(values.balance_type).toUpperCase(),
            objectCode: asText(values.object_code) || null,
            moneySourceCode: asText(values.money_source_code) || null,
            warehouseCode: asText(values.warehouse_code) || null,
            departmentCode: asText(values.department_code) || null,
          })),
        },
      });
      for (const row of input.rows) {
        const opening = await tx.openingBalance.create({
          data: {
            period: asText(row.values.period),
            branchCode: asText(row.values.branch_code),
            balanceType: asText(row.values.balance_type).toUpperCase(),
            objectCode: row.values.object_code ? asText(row.values.object_code) : null,
            objectName: row.values.object_name ? asText(row.values.object_name) : null,
            moneySourceCode: row.values.money_source_code ? asText(row.values.money_source_code) : null,
            warehouseCode: row.values.warehouse_code ? asText(row.values.warehouse_code) : null,
            departmentCode: row.values.department_code ? asText(row.values.department_code) : null,
            quantity: row.values.quantity ? asNumber(row.values.quantity) : null,
            unitCost: row.values.unit_cost ? asNumber(row.values.unit_cost) : null,
            allocationMonths: row.values.allocation_months ? asPeriods(row.values.allocation_months) : null,
            allocationStartPeriod: row.values.allocation_start_period ? asText(row.values.allocation_start_period) : null,
            pnlItemCode: row.values.pnl_item_code ? asText(row.values.pnl_item_code).toUpperCase() : null,
            amount: asNumber(row.values.amount),
            // Tài sản/CCDC đang phân bổ dở (đã chuẩn hoá ở bước kiểm tra — lib/opening-asset.ts).
            ...(asText(row.values.balance_type).toUpperCase() === "ASSET"
              ? {
                originalCost: asNumber(row.values.original_cost),
                depreciatedPeriods: asPeriods(row.values.depreciated_periods),
                depreciatedAmount: asNumber(row.values.depreciated_amount),
              }
              : {}),
            ...(asText(row.values.balance_type).toUpperCase() === "ASSET" ? await openingAssetOrigin(tx, row.values) : {}),
            note: row.values.note ? asText(row.values.note) : null,
            status: "POSTED",
          },
        });
        await setImportTarget(tx, staging, row, "OPENING_BALANCE", opening.id);

        const balanceType = asText(row.values.balance_type).toUpperCase();
        if (balanceType === "DEPOSIT" && row.values.object_code) {
          const deposit = await applyOpeningDeposit(tx as Prisma.TransactionClient, {
            id: opening.id,
            period: opening.period,
            branchCode: opening.branchCode,
            objectCode: opening.objectCode,
            objectName: opening.objectName,
            moneySourceCode: opening.moneySourceCode,
            amount: opening.amount,
            note: opening.note,
          }, input.uploadedBy);
          await setImportTarget(tx, staging, row, "DEPOSIT", deposit.id);
        }

        if (balanceType === "INVENTORY" && row.values.object_code && row.values.warehouse_code) {
          const item = await tx.inventoryItem.findUnique({ where: { code: asText(row.values.object_code).toUpperCase() } });
          if (!item) throw new Error(`Dòng ${row.rowNumber}: Không tìm thấy mặt hàng ${asText(row.values.object_code)}`);
          const quantity = asNumber(row.values.quantity);
          const unitCost = row.values.unit_cost ? asNumber(row.values.unit_cost) : Math.abs(asNumber(row.values.amount) / quantity);
          const warehouseCode = asText(row.values.warehouse_code);
          await applyOpeningInventoryChange(tx as Prisma.TransactionClient, {
            itemId: item.id,
            warehouseCode,
            before: replacedOpeningOf(item.code, warehouseCode),
            after: { quantity, unitCost },
          });
          await setImportTarget(tx, staging, row, "INVENTORY_BALANCE", item.id);
        }

        if (balanceType === "ASSET" && row.values.object_code) {
          const code = asText(row.values.object_code).toUpperCase();
          const data = openingAssetRecordData(opening);
          /**
           * Một mã nhiều đợt (lib/asset-lot.ts): cùng loại CCDC mua ở hai thời điểm khai hai dòng
           * cùng mã, khác kỳ bắt đầu phân bổ / nguyên giá. Dòng khớp một ĐỢT đã có (cùng kỳ bắt đầu
           * và nguyên giá) thì cập nhật đợt đó — giữ được cách import lại file sửa; không khớp đợt
           * nào mà mã đã có thì thành đợt kế tiếp; mã chưa có thì là đợt 1.
           * Đợt đã chạy khấu hao trên hệ thống thì không được ghi đè: tiến độ và giá trị còn lại
           * sẽ lệch hẳn các kỳ đã trích.
           * Đợt khớp phải CÙNG CỬA HÀNG: hai nhà hàng dùng chung mã (cùng model tủ đông, cùng giá,
           * cùng kỳ) là hai tài sản — trước 29/09/2026 file ASA ghi đè luôn đợt của NME
           * (TSCDKIT0014), nhà hàng import sau "cướp" mất tài sản của nhà hàng import trước.
           */
          const lots = await tx.assetRecord.findMany({
            where: { code, deletedAt: undefined },
            orderBy: { lotNo: "asc" },
            select: { id: true, lotNo: true, branchCode: true, originalCost: true, depreciationStartDate: true, deletedAt: true, _count: { select: { depreciations: true } } },
          });
          const sameLot = lots.find((lot) => !lot.deletedAt
            && lot.branchCode === data.branchCode
            && Math.abs((lot.originalCost || 0) - data.originalCost) < 0.5
            && (lot.depreciationStartDate?.getTime() ?? null) === (data.depreciationStartDate?.getTime() ?? null));
          if (sameLot && sameLot._count.depreciations > 0) {
            throw new Error(`Dòng ${row.rowNumber}: Tài sản ${code} (đợt ${sameLot.lotNo}) đã chạy khấu hao ${sameLot._count.depreciations} kỳ trên hệ thống, không ghi đè bằng số dư đầu kỳ được`);
          }
          const asset = sameLot
            ? await tx.assetRecord.update({ where: { id: sameLot.id }, data: { ...data, note: asText(row.values.note) || "Cập nhật từ số dư đầu kỳ" } })
            : await tx.assetRecord.create({ data: { code, lotNo: lots.length > 0 ? (await nextAssetLot(tx, code)).lotNo : 1, ...data } });
          await setImportTarget(tx, staging, row, "ASSET", asset.id);
        }

        if (balanceType === "PREPAID_EXPENSE" && row.values.object_code) {
          const months = asPeriods(row.values.allocation_months);
          const startPeriod = asText(row.values.allocation_start_period);
          const code = `PB-DK-${asText(row.values.object_code).toUpperCase()}`;
          const amount = asNumber(row.values.amount);
          const existing = await tx.accrual.findUnique({ where: { code } });
          if (existing) {
            await tx.accrualSchedule.deleteMany({ where: { accrualId: existing.id } });
            await tx.accrual.update({
              where: { id: existing.id },
              data: {
                name: asText(row.values.object_name) || code,
                branchCode: asText(row.values.branch_code),
                categoryCode: asText(row.values.money_source_code) || "OPEX",
                totalAmount: amount,
                startPeriod,
                numberOfPeriods: months,
                sourceType: "OPENING_BALANCE",
                pnlItemCode: asText(row.values.pnl_item_code).toUpperCase() || null,
                note: asText(row.values.note) || "Cập nhật từ chi phí phân bổ đầu kỳ",
                schedules: { create: buildAllocationSchedules(startPeriod, amount, months) },
              },
            });
            await setImportTarget(tx, staging, row, "ACCRUAL", existing.id);
          } else {
            const accrual = await tx.accrual.create({
              data: {
                code,
                name: asText(row.values.object_name) || code,
                branchCode: asText(row.values.branch_code),
                categoryCode: asText(row.values.money_source_code) || "OPEX",
                totalAmount: amount,
                startPeriod,
                numberOfPeriods: months,
                // Tiền đã chi trước khi lên hệ thống: vế Có của bút toán phân bổ là 242, không phải 335.
                sourceType: "OPENING_BALANCE",
                // Hạng mục P&L khai sẵn trên file, khỏi gán lại từng khoản sau khi import.
                pnlItemCode: asText(row.values.pnl_item_code).toUpperCase() || null,
                note: asText(row.values.note) || "Tạo từ chi phí phân bổ đầu kỳ",
                createdBy: input.uploadedBy,
                schedules: { create: buildAllocationSchedules(startPeriod, amount, months) },
              },
            });
            await setImportTarget(tx, staging, row, "ACCRUAL", accrual.id);
          }
        }
      }
    }

    if (input.importType === "ASSET") {
      for (const row of input.rows) {
        const requestedCode = asText(row.values.asset_code).toUpperCase();
        // Mã đã có trong hệ thống = mua tăng cùng loại: ghi thành đợt kế tiếp của mã đó
        // (lib/asset-lot.ts) thay vì báo trùng như trước 26/09/2026.
        const existingLot = requestedCode
          ? await tx.assetRecord.findFirst({ where: { code: requestedCode }, select: { id: true } })
          : null;
        const lot = existingLot
          ? await nextAssetLot(tx, requestedCode)
          : {
              code: requestedCode
                ? await assertAssetCodeAvailable(tx, requestedCode)
                : await nextAssetCode(tx, asText(row.values.asset_group), asText(row.values.department_code)),
              lotNo: 1,
            };
        const code = lot.code;
        const originalCost = asNumber(row.values.original_cost);
        const paymentStatus = asText(row.values.payment_status).toUpperCase() || "PAID";
        const payableAmount = paymentStatus === "PAYABLE" ? (asNumber(row.values.payable_amount) || originalCost) : 0;
        const purchaseDate = asDate(row.values.purchase_date);
        const asset = await tx.assetRecord.create({
          data: {
            code,
            lotNo: lot.lotNo,
            name: asText(row.values.asset_name),
            branchCode: asText(row.values.branch_code),
            departmentCode: asText(row.values.department_code) || null,
            assetGroup: asText(row.values.asset_group),
            imageUrl: asText(row.values.image_url) || null,
            location: asText(row.values.warehouse_code) || null,
            warehouseCode: asText(row.values.warehouse_code) || null,
            quantity: asNumber(row.values.quantity) || 1,
            purchaseDate,
            originalCost,
            currentValue: originalCost,
            usefulLifeMonths: row.values.useful_life_months ? asPeriods(row.values.useful_life_months) : null,
            depreciationStartDate: row.values.depreciation_start_date ? asDate(row.values.depreciation_start_date) : null,
            residualValue: row.values.residual_value ? asNumber(row.values.residual_value) : 0,
            supplierCode: asText(row.values.supplier_code) || null,
            supplierName: asText(row.values.supplier_name) || null,
            paymentStatus,
            payableAmount,
            paymentDueDate: row.values.payment_due_date ? asDate(row.values.payment_due_date) : null,
            status: asText(row.values.status) || "IN_USE",
            note: asText(row.values.note) || null,
          },
        });
        if (paymentStatus === "PAYABLE") {
          const assetGroupItem = await tx.masterDataItem.findFirst({
            where: { type: "ASSET_GROUP", code: asText(row.values.asset_group), status: "ACTIVE" },
            select: { group: true },
          });
          const debitAccountCode = ["CCDC", "TOOL"].includes(asText(assetGroupItem?.group).toUpperCase()) ? "242" : "211";
          const debitAccountId = assetAccountByCode.get(debitAccountCode);
          const payableAccountId = assetAccountByCode.get("331");
          if (!debitAccountId || !payableAccountId) throw new Error("Thiếu tài khoản kế toán 211/242 hoặc 331");
          await tx.debtRecord.create({ data: {
            importBatchId: batch.id,
            code: assetPayableCode(asset),
            debtType: "PAYABLE",
            partnerGroup: "SUPPLIER",
            partnerCode: asText(row.values.supplier_code),
            partnerName: asText(row.values.supplier_name) || asText(row.values.supplier_code),
            branchCode: asset.branchCode,
            documentDate: purchaseDate,
            dueDate: row.values.payment_due_date ? asDate(row.values.payment_due_date) : null,
            originalAmount: payableAmount,
            outstandingAmount: payableAmount,
            description: `Công nợ mua tài sản/CCDC ${asset.code} - ${asset.name}`,
            sourceType: "ASSET",
            sourceId: asset.id,
            status: "OPEN",
          } });
          await tx.journalEntry.create({ data: {
            code: assetAcquisitionJournalCode(asset),
            entryDate: purchaseDate,
            period: periodFromDate(purchaseDate),
            branchCode: asset.branchCode,
            sourceType: "ASSET_ACQUISITION",
            sourceId: asset.id,
            sourceCode: asset.code,
            description: `Ghi nhận mua tài sản/CCDC công nợ ${asset.code}`,
            status: "POSTED",
            createdBy: input.uploadedBy,
            lines: { create: [
              { accountId: debitAccountId, debit: originalCost, credit: 0, departmentCode: asset.departmentCode, description: asset.name },
              { accountId: payableAccountId, debit: 0, credit: payableAmount, partnerCode: asset.supplierCode, description: asset.name },
            ] },
          } });
        }
        await setImportTarget(tx, staging, row, "ASSET", asset.id);
      }
    }

    if (input.importType === "VOUCHER") {
      for (const row of input.rows) {
        const voucherType = asText(row.values.voucher_type).toUpperCase();
        const voucherDate = asDate(row.values.voucher_date);
        const branchCode = asText(row.values.branch_code);
        const moneySourceCode = asText(row.values.money_source_code);
        const moneySource = await tx.masterDataItem.findFirst({
          where: { type: "MONEY_SOURCE", code: moneySourceCode, deletedAt: null },
          select: { group: true },
        });
        const documentChannel = normalizeMoneySourceGroup(moneySource?.group) === "BANK" ? "BANK" : "CASH";
        const voucher = await tx.financialVoucher.create({
          data: {
            importBatchId: batch.id,
            code: await nextVoucherCode(tx, voucherType, voucherDate, branchCode, documentChannel),
            sourceDocumentCode: asText(row.values.source_document_code) || null,
            voucherType,
            voucherDate,
            partnerCode: asText(row.values.partner_code) || null,
            partnerName: asText(row.values.partner_name),
            branchCode,
            sourceScope: asText(row.values.source_scope) || "EXTERNAL",
            documentChannel,
            businessEffect: "RECOGNITION",
            moneySourceCode,
            categoryCode: asText(row.values.category_code) || null,
            externalRef: asText(row.values.external_ref) || null,
            counterpartyAccountNo: asText(row.values.counterparty_account_no) || null,
            counterpartyAccountName: asText(row.values.counterparty_account_name) || null,
            depositAction: asText(row.values.deposit_action) || null,
            depositCode: asText(row.values.deposit_code) || null,
            debtAction: asText(row.values.debt_action) || null,
            debtReference: asText(row.values.debt_reference) || null,
            allocationMonths: row.values.allocation_months ? asPeriods(row.values.allocation_months) : null,
            allocationStartPeriod: asText(row.values.allocation_start_period) || null,
            amount: asNumber(row.values.amount),
            description: asText(row.values.description),
            // Phiếu import được duyệt luôn (chốt với khách 24/08/2026): trước đây nằm chờ duyệt,
            // kế toán phải vào màn Phiếu tiền mặt duyệt tay từng phiếu thì số mới lên Sổ quỹ.
            // Đi đúng luồng phiếu lập tay tự duyệt của màn Phiếu tiền mặt: APPROVED + side
            // effects (thu/hoàn cọc, gạch công nợ, chi phí phân bổ) trong cùng transaction.
            // Rollback batch vẫn gỡ được trọn vẹn — rollbackVouchers vốn xử lý phiếu đã duyệt.
            status: "APPROVED",
            createdBy: input.uploadedBy,
            approvedBy: input.uploadedBy,
          },
        });
        await applyVoucherSideEffects(tx as unknown as RawTxClient, voucher, input.uploadedBy);
        await setImportTarget(tx, staging, row, "VOUCHER", voucher.id);
      }
    }

    if (input.importType === "INTERNAL_TRANSFER") {
      for (let index = 0; index < input.rows.length; index += 1) {
        const row = input.rows[index];
        const transferDate = asDate(row.values.transfer_date);
        const branchCode = asText(row.values.branch_code);
        const transfer = await tx.moneyTransfer.create({
          data: {
            importBatchId: batch.id,
            // Trước đây mã tự chế bằng COUNT toàn bảng MoneyTransfer — đếm lẫn cả QTVI/NOPT và
            // CTNB của tháng/cửa hàng khác nên số thứ tự không thuộc chuỗi mã nào, lại tụt khi
            // rollback và cấp trúng mã đang sống. Dùng chung nextTransferCode như luồng sao kê:
            // max + 1 trong ĐÚNG chuỗi CTNB + tháng + cửa hàng, và đúng quy tắc mã đã chốt.
            code: await nextTransferCode(tx, "CTNB", transferDate, branchCode),
            transferDate,
            branchCode,
            // Điều tiền liên nhà hàng: nhớ cửa hàng của TỪNG nguồn để lúc duyệt ghi sổ đúng
            // bên và sinh công nợ nội bộ. Cùng cửa hàng thì hai cột này bằng branchCode.
            fromBranchCode: asText(row.values.from_branch_code) || branchCode,
            toBranchCode: asText(row.values.to_branch_code) || branchCode,
            fromMoneySourceCode: asText(row.values.from_money_source_code),
            toMoneySourceCode: asText(row.values.to_money_source_code),
            amount: asNumber(row.values.amount),
            externalRef: asText(row.values.external_ref) || null,
            description: asText(row.values.description),
            status: "PENDING_REVIEW",
            createdBy: input.uploadedBy,
          },
        });
        await setImportTarget(tx, staging, row, "INTERNAL_TRANSFER", transfer.id);
      }
    }

    if (input.importType === "DEBT_OPENING") {
      for (let index = 0; index < input.rows.length; index += 1) {
        const row = input.rows[index];
        const documentDate = asDate(row.values.document_date);
        const debtType = asText(row.values.debt_type);
        // Cùng lý do với mã chuyển tiền: COUNT toàn bảng DebtRecord không thuộc chuỗi mã này
        // và tụt sau rollback. Lấy max + 1 trong đúng chuỗi CN-PT/PP + ngày chứng từ.
        const debtKind = `CN-${debtType === "RECEIVABLE" ? "PT" : "PP"}`;
        const { head: debtPrefix, format: formatDebtCode } = documentCodeSeries({
          prefix: debtKind, date: documentDate, branchCode: asText(row.values.branch_code),
          legacyHead: `${debtKind}-${documentDate.toISOString().slice(0, 10).replace(/-/g, "")}-`,
        });
        const issuedDebtCodes = await tx.debtRecord.findMany({
          where: { code: { startsWith: debtPrefix }, deletedAt: undefined },
          select: { code: true },
        });
        const code = asText(row.values.document_code) ||
          formatDebtCode(nextSeqFromCodes(issuedDebtCodes.map((item) => item.code), debtPrefix));
        const debt = await tx.debtRecord.create({
          data: {
            importBatchId: batch.id,
            code,
            debtType,
            partnerGroup: asText(row.values.partner_group),
            partnerCode: asText(row.values.partner_code),
            partnerName: asText(row.values.partner_name),
            branchCode: asText(row.values.branch_code),
            documentDate,
            dueDate: row.values.due_date ? asDate(row.values.due_date) : null,
            categoryCode: asText(row.values.category_code) || null,
            pnlItemCode: debtType === "PAYABLE" ? asText(row.values.pnl_item_code) || null : null,
            originalAmount: asNumber(row.values.amount),
            outstandingAmount: asNumber(row.values.amount),
            allocationMonths: row.values.allocation_months ? asPeriods(row.values.allocation_months) : null,
            allocationStartPeriod: asText(row.values.allocation_start_period) || null,
            description: asText(row.values.description),
            sourceType: "IMPORT",
            // Chỉ khoản khai rõ "phát sinh trong kỳ" mới ghi chi phí; bỏ trống vẫn là số dư đầu
            // kỳ như mọi file cũ. Khoản có lịch phân bổ thì chi phí đi theo lịch, bật cờ ở đây
            // nữa là tính hai lần.
            recognizeExpense: debtType === "PAYABLE"
              && parseDebtExpenseType(row.values.expense_type) === "INCURRED"
              && asPeriods(row.values.allocation_months) <= 1,
            status: "OPEN",
          },
        });
        await setImportTarget(tx, staging, row, "DEBT_OPENING", debt.id);

        const allocationMonths = asPeriods(row.values.allocation_months);
        if (debtType === "PAYABLE" && allocationMonths > 1) {
          const startPeriod = asText(row.values.allocation_start_period);
          await tx.accrual.create({
            data: {
              code: `PB-${code}`,
              name: asText(row.values.description),
              branchCode: asText(row.values.branch_code),
              categoryCode: asText(row.values.category_code) || "OPEX",
              totalAmount: asNumber(row.values.amount),
              startPeriod,
              numberOfPeriods: allocationMonths,
              note: `Tạo từ công nợ đầu kỳ ${code}`,
              createdBy: input.uploadedBy,
              schedules: { create: buildAllocationSchedules(startPeriod, asNumber(row.values.amount), allocationMonths) },
            },
          });
        }
      }
    }

    // Khoá kỳ kế toán kiểm ở CUỐI, khi mọi bản ghi của batch đã nằm trong transaction:
    // một dòng rơi vào kỳ đã chốt là huỷ sạch cả batch. Trước đây import kho/kiểm kê/POS
    // không kiểm gì và ghi thẳng vào tháng đã chốt sổ được.
    await assertImportPeriodsOpen(tx as unknown as RawTxClient, batch.id, input.importType, "commit");

    return tx.importBatch.findUnique({
      where: { id: batch.id },
      include: {
        bankTransactions: input.importType === "BANK_STATEMENT"
          ? { include: { allocations: { orderBy: { sourceRowNumber: "asc" } } } }
          : false,
        revenueRows: input.importType === "REVENUE_POS",
        payrollRows: input.importType === "PAYROLL",
        payrollDeptRows: input.importType === "PAYROLL",
        importRows: { orderBy: [{ sheetName: "asc" }, { sourceRowNumber: "asc" }] },
        vouchers: ["VOUCHER", "BANK_STATEMENT"].includes(input.importType),
        moneyTransfers: ["INTERNAL_TRANSFER", "BANK_STATEMENT"].includes(input.importType),
        debtRecords: ["DEBT_OPENING", "PAYROLL"].includes(input.importType),
        inventoryTransactions: ["INVENTORY_TRANSACTION", "PRODUCTION", "WASTE"].includes(input.importType),
        assetStocktakes: input.importType === "ASSET_STOCKTAKE" ? { include: { lines: { include: { asset: true } } } } : false,
      },
    });
  }, {
    maxWait: 10_000,
    // Sao kê cả tháng mấy nghìn dòng (khách 20/10/2026) chạy quá 2 phút — nginx cũng nâng lên 10 phút.
    timeout: 600_000,
  });
  const bankAutoApproved = input.importType === "BANK_STATEMENT"
    ? (batchResult?.bankTransactions || []).filter((row) => row.reconcileStatus === "MATCHED" && row.autoProcessType !== "NET_ZERO").length
    : 0;
  // Dòng đã ghi được tiền nhưng chưa lập được chứng từ. Trả về ngay để màn Import nói rõ còn
  // bao nhiêu tiền chưa vào sổ, thay vì để người dùng phát hiện sau nhiều tuần.
  const bankNeedsFix = (batchResult?.bankTransactions || [])
    .filter((row) => row.autoProcessType === "MANUAL_REQUIRED")
    .map((row) => ({
      transactionCode: row.transactionCode,
      transactionDate: row.transactionDate,
      amount: Math.round(row.creditAmount || row.debitAmount),
      reason: row.autoProcessNote || "Chưa rõ lý do",
    }));
  // Import lại doanh thu của ngày đã quyết toán ví thì phiếu quyết toán cũ thành số lạc hậu.
  // Báo ngay tại đây, lúc người dùng còn đang mở file — phát hiện sau vài tuần thì phí ảo đã
  // nằm trong P&L và không ai truy được vì sao.
  const staleWalletSettlements = input.importType === "REVENUE_POS"
    ? await findStaleWalletSettlements(
        (batchResult?.revenueRows || []).map((row) => ({ branchCode: row.branchCode, saleDate: row.saleDate })),
      )
    : [];
  await writeAuditLog({
    actorName: input.uploadedBy,
    module: "IMPORT",
    action: "COMMIT_IMPORT",
    entityType: "ImportBatch",
    entityId: batchResult?.id || null,
    entityCode: input.fileName,
    branchCode: input.branchCode || null,
    metadata: {
      importType: input.importType,
      templateCode: input.templateCode,
      totalRows: input.rows.length,
      bankAutoApproved,
      bankNeedsFix: bankNeedsFix.length,
      bankRecordingMode: input.importType === "BANK_STATEMENT" ? "DIRECT_INGESTION" : null,
      staleWalletSettlements: staleWalletSettlements.map((row) => row.code),
    },
  });
  return batchResult ? { ...batchResult, needsFix: bankNeedsFix, staleWalletSettlements } : batchResult;
}

async function rollbackBankStatement(tx: RawTxClient, batchId: string) {
  const bankRows = await tx.bankStatementTransaction.findMany({
    where: { importBatchId: batchId },
    select: { id: true, transactionCode: true },
  });
  const bankIds = bankRows.map((row) => row.id);
  if (bankIds.length > 0) {
    // Lô này có thể đã NỐI vào chứng từ kế toán lập tay (không thuộc batch nên rollback không
    // xoá). Trả phiếu đó về đúng trạng thái trước khi nối: bỏ số tham chiếu vừa ghi và trả lại
    // vế ghi nhận — để nguyên SETTLEMENT là phiếu hết sinh bút toán, tiền biến mất khỏi sổ.
    const linkedManual = await tx.financialVoucher.findMany({
      where: {
        id: { in: (await tx.reconciliationMatch.findMany({
          where: { bankTransactionId: { in: bankIds }, targetType: "VOUCHER" },
          select: { targetId: true },
        })).map((row) => row.targetId) },
        // Phiếu lập tay có importBatchId NULL; `not: batchId` không bắt được NULL (so sánh với
        // NULL luôn ra NULL trong SQL) nên phải kể tường minh, nếu không rollback bỏ sót đúng
        // những phiếu cần trả về trạng thái cũ.
        OR: [{ importBatchId: null }, { importBatchId: { not: batchId } }],
        sourceScope: { notIn: MACHINE_VOUCHER_SOURCE_SCOPES },
      },
      select: { id: true, externalRef: true, businessEffect: true },
    });
    const rolledCodes = new Set(bankRows.map((row) => row.transactionCode));
    for (const voucher of linkedManual) {
      await tx.financialVoucher.update({
        where: { id: voucher.id },
        data: {
          ...(voucher.externalRef && rolledCodes.has(voucher.externalRef) ? { externalRef: null } : {}),
          ...(voucher.businessEffect === "SETTLEMENT" ? { businessEffect: "RECOGNITION" } : {}),
        },
      });
    }
    await tx.reconciliationMatch.deleteMany({ where: { bankTransactionId: { in: bankIds } } });
  }
  await rollbackVouchers(tx, batchId);
  await rollbackTransfers(tx, batchId);
  await tx.bankStatementTransaction.deleteMany({ where: { importBatchId: batchId } });
}

async function rollbackRevenue(tx: RawTxClient, batchId: string) {
  // Dòng đã rã nguyên liệu (POSTED) sinh phiếu chế biến/xuất bán KHÔNG gắn batch này,
  // rollback mù sẽ làm doanh thu biến mất nhưng kho vẫn bị trừ. Bắt xử lý phiếu rã trước.
  const explodedRows = await tx.revenueImportRow.count({
    where: { importBatchId: batchId, inventoryStatus: { startsWith: "POSTED" }, deletedAt: null },
  });
  if (explodedRows > 0) {
    throw new Error(`Lô doanh thu này có ${explodedRows} dòng đã rã nguyên liệu ở tab Chế biến. Xoá các phiếu rã (mã RA-...) để hoàn kho trước khi rollback lô import.`);
  }
  await rollbackInventoryTransactions(tx, batchId);
  const rows = await tx.revenueImportRow.findMany({ where: { importBatchId: batchId }, select: { id: true } });
  const ids = rows.map((row) => row.id);
  if (ids.length > 0) {
    await tx.journalEntry.deleteMany({ where: { sourceType: "REVENUE_POS", sourceId: { in: ids } } });
  }
  await tx.revenueImportRow.deleteMany({ where: { importBatchId: batchId } });
}

/** Đối tác nhận tiền bảo hiểm — mã do khách chốt trong danh mục nhà cung cấp. */
const SOCIAL_INSURANCE_PARTNER_CODE = "VE00117";
const SOCIAL_INSURANCE_PARTNER_NAME = "Bảo Hiểm Xã Hội";
/**
 * Nợ lương thực nhận đứng tên MỘT đối tác Nhân viên chung (khách chốt 28/09/2026: "Nhân viên
 * (EMPLOYEE): cột lương thực nhận"). Trước đây mỗi bộ phận một đối tác tự tạo NV-<cửa hàng>-<bộ
 * phận> nên khách mở đối tác Nhân viên không thấy khoản nợ nào. Mã khoản nợ vẫn mang cửa hàng +
 * bộ phận (CNPT-LUONG-<kỳ>-<cửa hàng>-<bộ phận>) nên vẫn tách được nợ lương bếp với bar.
 */
const EMPLOYEE_PARTNER_CODE = "EMPLOYEE";
const EMPLOYEE_PARTNER_NAME = "Nhân viên";

/** Tìm đối tác theo mã, chưa có thì tạo; đang ngừng hoạt động thì báo lỗi thay vì tự bật lại. */
async function ensurePayrollPartner(
  tx: TxClient,
  input: { code: string; name: string; partnerType: string; branchCode?: string },
) {
  const partner = await tx.masterDataItem.findFirst({
    where: { type: "PARTNER", code: input.code },
    select: { name: true, status: true, partnerType: true },
  });
  if (!partner) {
    await tx.masterDataItem.create({
      data: {
        type: "PARTNER",
        code: input.code,
        name: input.name,
        partnerType: input.partnerType,
        partnerGroup: "EXTERNAL",
        branch: input.branchCode,
        status: "ACTIVE",
        note: "Tự tạo khi import bảng lương theo bộ phận",
      },
    });
    return input.name;
  }
  if (partner.status !== "ACTIVE") {
    throw new Error(`Đối tác [${input.code}] đang ngừng hoạt động, hãy bật lại trước khi import bảng lương`);
  }
  // Công nợ phải trả chỉ gạch được bằng phiếu chi cho đối tác thuộc nhóm trả tiền được. Nếu
  // đối tác đang khai sai loại thì phải chặn ngay ở import, chứ để sinh nợ rồi mới phát hiện
  // thì khoản nợ nằm đó không có cách nào thanh toán.
  if (!["SUPPLIER", "BOTH", "EMPLOYEE", "OTHER_PARTNER"].includes(partner.partnerType || "")) {
    throw new Error(`Đối tác [${input.code}] đang khai loại "${partner.partnerType || "chưa khai"}" nên không nhận được công nợ phải trả — sửa loại đối tác thành SUPPLIER, BOTH, EMPLOYEE hoặc OTHER_PARTNER rồi import lại`);
  }
  return partner.name;
}

/**
 * Ghi bảng lương theo bộ phận và sinh luôn hai khoản phải trả cho mỗi dòng.
 *
 * Tiền công ty bỏ ra (TỔNG CHI PHÍ CÔNG TY) chảy về hai chỗ khác nhau nên không thể treo chung
 * một chủ nợ: phần LƯƠNG THỰC NHẬN là nợ người lao động, còn hai cột bảo hiểm — công ty chịu
 * và bắt buộc trừ vào lương — đều nộp cho cơ quan BHXH nên gộp lại thành nợ của đối tác BHXH.
 * Mã nợ suy được từ kỳ + cửa hàng + bộ phận nên import lại đúng bộ đó sẽ đụng khoá trùng thay
 * vì lặng lẽ tạo hai khoản nợ.
 */
async function commitDepartmentPayroll(tx: TxClient, batchId: string, rows: ParsedImportRow[]) {
  const branchCodes = [...new Set(rows.map((row) => asText(row.values.branch_code).toUpperCase()))];
  const departmentCodes = [...new Set(rows.map((row) => asText(row.values.department_code).toUpperCase()))];
  const masters = await tx.masterDataItem.findMany({
    where: { type: { in: ["BRANCH", "DEPARTMENT"] }, code: { in: [...branchCodes, ...departmentCodes] } },
    select: { type: true, code: true, name: true },
  });
  const nameOf = (type: string, code: string) =>
    masters.find((item) => item.type === type && item.code === code)?.name || code;

  for (const row of rows) {
    const period = asText(row.values.period);
    const branchCode = asText(row.values.branch_code).toUpperCase();
    const departmentCode = asText(row.values.department_code).toUpperCase();
    // Nhân sự chia đôi hai bộ phận ghi số lẻ (0,5) — giữ 2 chữ số thập phân, không làm tròn về người.
    const headcount = Math.max(0, Math.round(asNumber(row.values.headcount) * 100) / 100);
    const netAmount = asNumber(row.values.net_amount);
    const companyInsurance = asNumber(row.values.company_insurance);
    const mandatoryInsurance = asNumber(row.values.mandatory_insurance);
    const insurancePayable = companyInsurance + mandatoryInsurance;
    const documentDate = new Date(`${period}-28T00:00:00`);

    const created = await tx.payrollDepartmentRow.create({
      data: {
        importBatchId: batchId,
        period,
        branchCode,
        departmentCode,
        headcount,
        monthlySalary: asNumber(row.values.monthly_salary),
        hourlySalary: asNumber(row.values.hourly_salary),
        mealAllowance: asNumber(row.values.meal_allowance),
        parkingAllowance: asNumber(row.values.parking_allowance),
        svcAmount: asNumber(row.values.svc_amount),
        kpiAmount: asNumber(row.values.kpi_amount),
        otherAllowance: asNumber(row.values.other_allowance),
        companyInsurance,
        mandatoryInsurance,
        totalCompanyCost: asNumber(row.values.total_company_cost),
        netAmount,
        externalRef: row.values.external_ref === null || row.values.external_ref === undefined ? null : asText(row.values.external_ref),
      },
    });

    if (netAmount > 0) {
      // Nợ lương thực nhận đứng tên đối tác Nhân viên chung (EMPLOYEE_PARTNER_CODE); bộ phận
      // nằm ở mã khoản nợ và diễn giải.
      const partnerCode = EMPLOYEE_PARTNER_CODE;
      const partnerName = await ensurePayrollPartner(tx, {
        code: partnerCode,
        name: EMPLOYEE_PARTNER_NAME,
        partnerType: "EMPLOYEE",
      });

      await tx.debtRecord.create({
        data: {
          importBatchId: batchId,
          code: `CNPT-LUONG-${period.replace("-", "")}-${branchCode}-${departmentCode}`,
          debtType: "PAYABLE",
          partnerGroup: "EXTERNAL",
          partnerCode,
          partnerName,
          branchCode,
          documentDate,
          originalAmount: netAmount,
          outstandingAmount: netAmount,
          description: `Lương thực nhận ${period} - ${nameOf("DEPARTMENT", departmentCode)} - ${nameOf("BRANCH", branchCode)}${headcount > 0 ? ` (${headcount.toLocaleString("vi-VN")} nhân sự)` : ""}`,
          sourceType: "PAYROLL",
          sourceId: created.id,
          status: "OPEN",
        },
      });
    }

    if (insurancePayable > 0) {
      // Cơ quan BHXH là đối tác dùng chung mọi cửa hàng nên không gắn branch cho danh mục,
      // còn khoản nợ vẫn mang cửa hàng của bộ phận để đối chiếu công nợ theo chi nhánh.
      const insurancePartnerName = await ensurePayrollPartner(tx, {
        code: SOCIAL_INSURANCE_PARTNER_CODE,
        name: SOCIAL_INSURANCE_PARTNER_NAME,
        partnerType: "SUPPLIER",
      });

      await tx.debtRecord.create({
        data: {
          importBatchId: batchId,
          code: `CNPT-BHXH-${period.replace("-", "")}-${branchCode}-${departmentCode}`,
          debtType: "PAYABLE",
          partnerGroup: "EXTERNAL",
          partnerCode: SOCIAL_INSURANCE_PARTNER_CODE,
          partnerName: insurancePartnerName,
          branchCode,
          documentDate,
          originalAmount: insurancePayable,
          outstandingAmount: insurancePayable,
          description: `Bảo hiểm ${period} - ${nameOf("DEPARTMENT", departmentCode)} (công ty chịu ${Math.round(companyInsurance).toLocaleString("vi-VN")} đ + bắt buộc ${Math.round(mandatoryInsurance).toLocaleString("vi-VN")} đ)`,
          sourceType: "PAYROLL",
          sourceId: created.id,
          status: "OPEN",
        },
      });
    }
  }
}

async function rollbackPayroll(tx: RawTxClient, batchId: string) {
  const rows = await tx.payrollImportRow.findMany({ where: { importBatchId: batchId }, select: { id: true } });
  const ids = rows.map((row) => row.id);
  if (ids.length > 0) {
    await tx.journalEntry.deleteMany({ where: { sourceType: "PAYROLL", sourceId: { in: ids } } });
  }
  await tx.payrollImportRow.deleteMany({ where: { importBatchId: batchId } });

  // Mẫu theo bộ phận còn kéo theo công nợ phải trả người lao động. Đã trả bớt lương rồi thì
  // không được rollback âm thầm — trả lại đúng trạng thái trước khi import là bất khả.
  const deptRows = await tx.payrollDepartmentRow.findMany({ where: { importBatchId: batchId }, select: { id: true } });
  const deptIds = deptRows.map((row) => row.id);
  if (deptIds.length === 0) return;
  const debts = await tx.debtRecord.findMany({ where: { importBatchId: batchId, sourceType: "PAYROLL" }, select: { id: true } });
  const debtIds = debts.map((debt) => debt.id);
  if (debtIds.length > 0) {
    const settled = await tx.debtSettlement.count({ where: { debtId: { in: debtIds } } });
    if (settled > 0) throw new Error("Bảng lương này đã có phiếu chi trả lương gạch công nợ, không thể rollback tự động");
    await tx.debtRecord.deleteMany({ where: { id: { in: debtIds } } });
  }
  await tx.journalEntry.deleteMany({ where: { sourceType: "PAYROLL_DEPARTMENT", sourceId: { in: deptIds } } });
  await tx.payrollDepartmentRow.deleteMany({ where: { importBatchId: batchId } });
}

async function rollbackVouchers(tx: RawTxClient, batchId: string) {
  const vouchers = await tx.financialVoucher.findMany({ where: { importBatchId: batchId }, select: { id: true, code: true } });
  const voucherIds = vouchers.map((voucher) => voucher.id);
  if (voucherIds.length === 0) return;

  await tx.journalEntry.deleteMany({ where: { sourceType: { in: ["VOUCHER", "VOUCHER_COUNTERPART"] }, sourceId: { in: voucherIds } } });

  const histories = await tx.depositHistory.findMany({
    where: { voucherId: { in: voucherIds } },
    include: { deposit: { include: { histories: true } } },
  });
  for (const history of histories) {
    if (history.action === "COLLECT") {
      if (history.deposit.histories.length > 1) {
        throw new Error(`Tiền cọc ${history.deposit.code} đã phát sinh xử lý sau khi thu, không thể rollback tự động`);
      }
      await tx.deposit.delete({ where: { id: history.depositId } });
    } else if (history.action === "SUPPLEMENT") {
      if (history.deposit.histories.length === 1) {
        await tx.deposit.delete({ where: { id: history.depositId } });
      } else {
        const amount = history.amount || 0;
        await tx.deposit.update({
          where: { id: history.depositId },
          data: {
            amount: history.deposit.amount - amount,
            remainingAmount: history.deposit.remainingAmount - amount,
            status: "HOLDING",
          },
        });
        await tx.depositHistory.delete({ where: { id: history.id } });
      }
    } else {
      const remainingAmount = history.deposit.remainingAmount + (history.amount || 0);
      await tx.deposit.update({
        where: { id: history.depositId },
        data: { remainingAmount, status: "HOLDING" },
      });
      await tx.depositHistory.delete({ where: { id: history.id } });
    }
  }

  const settlements = await tx.debtSettlement.findMany({ where: { voucherId: { in: voucherIds } }, include: { debt: true } });
  for (const settlement of settlements) {
    const outstandingAmount = settlement.debt.outstandingAmount + settlement.amount;
    await tx.debtRecord.update({
      where: { id: settlement.debtId },
      data: {
        outstandingAmount,
        status: outstandingAmount >= settlement.debt.originalAmount ? "OPEN" : "PARTIAL",
      },
    });
    await tx.debtSettlement.delete({ where: { id: settlement.id } });
  }

  const accrualCodes = vouchers.map((voucher) => `PB-${voucher.code}`);
  const postedSchedules = await tx.accrualSchedule.count({
    where: { accrual: { code: { in: accrualCodes } }, status: "POSTED" },
  });
  if (postedSchedules > 0) throw new Error("Batch đã tạo chi phí phân bổ và có kỳ đã ghi nhận, không thể rollback");
  await tx.accrual.deleteMany({ where: { code: { in: accrualCodes } } });
  await tx.financialVoucher.deleteMany({ where: { id: { in: voucherIds } } });
}

async function rollbackTransfers(tx: RawTxClient, batchId: string) {
  const transfers = await tx.moneyTransfer.findMany({
    where: { importBatchId: batchId },
    select: { id: true, internalReceivableDebtCode: true, internalPayableDebtCode: true },
  });
  if (transfers.length === 0) return;
  // Phiếu liên nhà hàng đã duyệt để lại công nợ nội bộ hai đầu và bút toán ở cả hai cửa
  // hàng; xoá phiếu mà bỏ lại hai thứ đó thì sổ của cửa hàng bên kia treo số vĩnh viễn.
  const debtCodes = transfers
    .flatMap((transfer) => [transfer.internalReceivableDebtCode, transfer.internalPayableDebtCode])
    .filter((code): code is string => Boolean(code));
  if (debtCodes.length > 0) {
    const settled = await tx.debtSettlement.count({ where: { debt: { code: { in: debtCodes } } } });
    if (settled > 0) throw new Error("Công nợ nội bộ của phiếu điều tiền đã có thanh toán, không thể rollback tự động");
    await tx.debtRecord.deleteMany({ where: { code: { in: debtCodes } } });
  }
  const transferIds = transfers.map((transfer) => transfer.id);
  await tx.journalEntry.deleteMany({
    where: { sourceType: { in: ["MONEY_TRANSFER", "MONEY_TRANSFER_COUNTERPART"] }, sourceId: { in: transferIds } },
  });
  // Vế phí quyết toán ví ghi riêng theo từng ngày doanh thu, mã nguồn "<id phiếu>:<ngày>".
  if (transferIds.length > 0) {
    await tx.journalEntry.deleteMany({
      where: { sourceType: WALLET_FEE_SOURCE_TYPE, OR: transferIds.map((id) => ({ sourceId: { startsWith: walletFeeSourcePrefix(id) } })) },
    });
  }
  await tx.moneyTransfer.deleteMany({ where: { importBatchId: batchId } });
}

async function rollbackDebtOpening(tx: RawTxClient, batchId: string) {
  const debts = await tx.debtRecord.findMany({ where: { importBatchId: batchId }, select: { id: true, code: true } });
  const debtIds = debts.map((debt) => debt.id);
  if (debtIds.length === 0) return;
  const settled = await tx.debtSettlement.count({ where: { debtId: { in: debtIds } } });
  if (settled > 0) throw new Error("Batch công nợ đã có thanh toán, không thể rollback tự động");
  const accrualCodes = debts.map((debt) => `PB-${debt.code}`);
  const postedSchedules = await tx.accrualSchedule.count({ where: { accrual: { code: { in: accrualCodes } }, status: "POSTED" } });
  if (postedSchedules > 0) throw new Error("Batch công nợ đã tạo phân bổ và có kỳ đã ghi nhận, không thể rollback");
  await tx.accrual.deleteMany({ where: { code: { in: accrualCodes } } });
  // Khoản khai "phát sinh trong kỳ" đã ghi Nợ 632/6428 khi đồng bộ sổ; xoá mỗi khoản nợ thì
  // bút toán chi phí nằm lại mồ côi và P&L vẫn gánh số của một lô đã rollback.
  await tx.journalEntry.deleteMany({ where: { sourceType: "DEBT_PAYABLE", sourceId: { in: debtIds } } });
  await tx.debtRecord.deleteMany({ where: { id: { in: debtIds } } });
}

async function rollbackMasterData(tx: RawTxClient, batchId: string) {
  const rows = await tx.importRow.findMany({ where: { importBatchId: batchId, targetType: "MASTER_DATA" }, select: { targetId: true } });
  const ids = rows.map((row) => row.targetId).filter((id): id is string => Boolean(id));
  if (ids.length === 0) return;
  const batch = await tx.importBatch.findUnique({ where: { id: batchId }, select: { createdAt: true } });
  const existingBeforeBatch = await tx.masterDataItem.count({
    where: { id: { in: ids }, createdAt: { lt: batch?.createdAt || new Date(0) } },
  });
  if (existingBeforeBatch > 0) {
    throw new Error("Batch có cập nhật danh mục đã tồn tại trước đó, cần rollback thủ công để không làm mất cấu hình đang dùng");
  }
  await tx.masterDataItem.updateMany({
    where: { id: { in: ids } },
    data: { status: "INACTIVE", note: "Rollback từ batch import" },
  });
}

async function rollbackInventoryItems(tx: RawTxClient, batchId: string) {
  const rows = await tx.importRow.findMany({ where: { importBatchId: batchId, targetType: "INVENTORY_ITEM" }, select: { targetId: true } });
  const ids = rows.map((row) => row.targetId).filter((id): id is string => Boolean(id));
  if (ids.length === 0) return;
  const batch = await tx.importBatch.findUnique({ where: { id: batchId }, select: { createdAt: true } });
  const existingBeforeBatch = await tx.inventoryItem.count({
    where: { id: { in: ids }, createdAt: { lt: batch?.createdAt || new Date(0) } },
  });
  if (existingBeforeBatch > 0) {
    throw new Error("Batch có cập nhật mặt hàng đã tồn tại trước đó, cần rollback thủ công để không làm mất danh mục đang dùng");
  }
  const usedBalances = await tx.inventoryBalance.count({ where: { itemId: { in: ids }, quantity: { not: 0 } } });
  const usedLines = await tx.inventoryTransactionLine.count({ where: { itemId: { in: ids } } });
  if (usedBalances > 0 || usedLines > 0) throw new Error("Mặt hàng import đã phát sinh tồn kho/giao dịch, không thể rollback tự động");
  await tx.inventoryItem.updateMany({ where: { id: { in: ids } }, data: { status: "INACTIVE" } });
}

async function adjustInventoryBalanceForRollback(
  tx: RawTxClient,
  itemId: string,
  warehouseCode: string,
  quantityDelta: number,
  valueDelta: number,
) {
  const balance = await tx.inventoryBalance.findUnique({ where: { itemId_warehouseCode: { itemId, warehouseCode } } });
  const currentQuantity = balance?.quantity || 0;
  const currentAverage = balance?.averageCost || 0;
  const nextQuantity = currentQuantity + quantityDelta;
  /**
   * Không chặn âm nữa (khách 20/10/2026 rollback lô Nhập mua T08 bị chặn): luật xuất âm (22/09) đã cho
   * tồn âm ở mọi đường hoàn kho — gỡ phiếu nhập mà hàng đã xuất/rã thì tồn âm đúng bằng phần đang thiếu,
   * import lại là bù về. Cũng không cắt về 0: cắt là mất số lượng im lặng, tồn lệch sổ vĩnh viễn.
   */
  // Hoàn cả GIÁ TRỊ theo totalCost của từng dòng phiếu, không chỉ số lượng: chỉ trả số lượng
  // thì giá vốn bình quân kẹt ở mức phiếu import đã kéo lên/xuống, và mọi phiếu xuất sau
  // ăn giá vốn sai vĩnh viễn (nhập 100 chai @40k vào kho @20k rồi rollback -> kẹt @30k).
  const nextValue = currentQuantity * currentAverage + valueDelta;
  const averageCost = nextQuantity > 0.000001 ? Math.max(nextValue / nextQuantity, 0) : currentAverage;
  if (!balance) {
    await tx.inventoryBalance.create({ data: { itemId, warehouseCode, quantity: nextQuantity, averageCost: nextQuantity > 0.000001 ? Math.max(valueDelta / nextQuantity, 0) : 0 } });
  } else {
    await tx.inventoryBalance.update({ where: { id: balance.id }, data: { quantity: nextQuantity, averageCost } });
  }
}

async function rollbackInventoryTransactions(tx: RawTxClient, batchId: string) {
  const transactions = await tx.inventoryTransaction.findMany({
    // Bỏ qua phiếu đã bị xoá lẻ trên màn Kho: tồn của nó đã hoàn rồi, hoàn lần nữa là lệch kho.
    // Client thô ở đây không có lớp lọc xoá mềm nên phải khai tay.
    where: { importBatchId: batchId, deletedAt: null },
    include: { lines: true },
    orderBy: { createdAt: "desc" },
  });
  await unwindInventoryTransactions(tx, transactions);
}

/**
 * Hoàn tồn kho rồi xoá cứng đúng những phiếu được truyền vào.
 *
 * Tách khỏi `rollbackInventoryTransactions` để xoá doanh thu MỘT NGÀY còn dùng lại được: lô
 * import cũ (trước 09/2026) trừ kho ngay lúc import, nên chỉ được hoàn phiếu của ngày bị xoá,
 * không đụng tới phiếu của những ngày khác trong cùng lô.
 */
type UnwindInventoryTransaction = {
  id: string;
  code: string;
  transactionType: string;
  warehouseCode: string;
  toWarehouseCode: string | null;
  internalReceivableDebtCode: string | null;
  internalPayableDebtCode: string | null;
  lines: Array<{ itemId: string; quantity: number; totalCost: number }>;
};

async function unwindInventoryTransactions(tx: RawTxClient, transactions: UnwindInventoryTransaction[]) {
  if (transactions.length === 0) return;
  // Điều chuyển bán thành phẩm đã rã BOM: phiếu chế biến của lần rã dựa trên số chuyển này,
  // gỡ phiếu mà để phiếu chế biến lại là nguyên liệu bị trừ oan.
  const exploded = await tx.inventoryTransaction.findFirst({
    where: { id: { in: transactions.map((transaction) => transaction.id) }, explosionStatus: { startsWith: "POSTED:" } },
    select: { code: true, explosionStatus: true },
  });
  if (exploded) {
    throw new Error(`Phiếu điều chuyển ${exploded.code} đã rã BOM trong lần rã ${explodedRunOf(exploded.explosionStatus)}, không thể rollback lô import. Hoàn tác lần rã ở tab Chế biến trước.`);
  }
  // Phiếu điều chuyển liên nhà hàng kéo theo cặp công nợ nội bộ: đã gạch nợ thì phải
  // hoàn tác phiếu gạch trước, chưa gạch thì xoá cứng cùng lô.
  const internalDebtCodes = transactions.flatMap((transaction) =>
    [transaction.internalReceivableDebtCode, transaction.internalPayableDebtCode].filter((value): value is string => !!value));
  if (internalDebtCodes.length > 0) {
    const debts = await tx.debtRecord.findMany({
      where: { code: { in: internalDebtCodes } },
      include: { settlements: true },
    });
    const settled = debts.find((debt) => debt.settlements.length > 0);
    if (settled) {
      throw new Error(`Công nợ nội bộ ${settled.code} (điều chuyển kho liên nhà hàng) đã được gạch nợ, không thể rollback lô import. Hoàn tác phiếu thu/chi gạch nợ trước.`);
    }
    await tx.debtRecord.deleteMany({ where: { code: { in: internalDebtCodes } } });
  }
  // Khoản phải trả NCC sinh từ phiếu nhập mua đi theo phiếu: rollback lô import là khoản nợ
  // cũng phải mất, nếu không NCC còn treo nợ của lô hàng không còn tồn tại.
  await removePurchasePayables(tx, transactions.map((transaction) => transaction.code));
  for (const transaction of transactions) {
    for (const line of transaction.lines) {
      if (transaction.transactionType.startsWith("NHAP_")) {
        await adjustInventoryBalanceForRollback(tx, line.itemId, transaction.warehouseCode, -line.quantity, -line.totalCost);
      } else if (transaction.transactionType.startsWith("XUAT_")) {
        await adjustInventoryBalanceForRollback(tx, line.itemId, transaction.warehouseCode, line.quantity, line.totalCost);
      } else if (transaction.transactionType === "DIEU_CHUYEN") {
        await adjustInventoryBalanceForRollback(tx, line.itemId, transaction.warehouseCode, line.quantity, line.totalCost);
        if (transaction.toWarehouseCode) await adjustInventoryBalanceForRollback(tx, line.itemId, transaction.toWarehouseCode, -line.quantity, -line.totalCost);
      }
    }
  }
  await tx.inventoryTransaction.deleteMany({ where: { id: { in: transactions.map((transaction) => transaction.id) } } });
}

async function rollbackBom(tx: RawTxClient, batchId: string) {
  const targets = await tx.importRow.findMany({
    where: { importBatchId: batchId, targetType: "BOM", targetId: { not: null } },
    select: { targetId: true },
  });
  const recipeIds = Array.from(new Set(targets.map((target) => target.targetId).filter(Boolean))) as string[];
  if (recipeIds.length === 0) return;

  const affectedProducts = await tx.importRow.findMany({
    where: { importBatchId: batchId, targetType: "BOM" },
    select: { normalizedJson: true },
  });
  // Phạm vi mà lô import đã đụng tới: món + từng cửa hàng khai trong ô (một ô khai nhiều nơi
  // sinh nhiều bản, ImportRow chỉ trỏ được về một bản nên phải tra lại theo chính dữ liệu dòng).
  const scopes = new Map<string, { productCode: string; branchCode: string | null }>();
  for (const row of affectedProducts) {
    const values = parseStoredJson(row.normalizedJson);
    const productCode = asText(values.product_code).toUpperCase();
    if (!productCode) continue;
    const branchList = asText(values.branch_code).toUpperCase().split(",").map((value) => value.trim()).filter(Boolean);
    const branches: Array<string | null> = branchList.length > 0 ? branchList : [null];
    for (const branchCode of branches) {
      scopes.set(`${productCode}|${branchCode || ""}`, { productCode, branchCode });
    }
  }

  const batch = await tx.importBatch.findUnique({ where: { id: batchId }, select: { createdAt: true } });
  const createdAtFloor = batch?.createdAt || new Date(0);
  // Xoá cả những bản "anh em" do chính lô này tạo cho các cửa hàng còn lại của cùng một dòng:
  // chúng sinh ra trong lúc commit nên createdAt không thể sớm hơn thời điểm tạo lô.
  for (const scope of scopes.values()) {
    await tx.recipe.deleteMany({
      where: { productCode: scope.productCode, branchCode: scope.branchCode, createdAt: { gte: createdAtFloor } },
    });
  }
  await tx.recipe.deleteMany({ where: { id: { in: recipeIds } } });

  // Bật lại bản ACTIVE trong ĐÚNG phạm vi đã bị lô import hạ xuống: món + cửa hàng. Gom theo
  // mỗi mã món như trước thì rollback một lô BOM riêng của cửa hàng lại đi bật bản chung lên.
  for (const scope of scopes.values()) {
    const latest = await tx.recipe.findFirst({
      where: { productCode: scope.productCode, branchCode: scope.branchCode },
      orderBy: { version: "desc" },
    });
    if (latest) await tx.recipe.update({ where: { id: latest.id }, data: { status: "ACTIVE" } });
  }
}

async function rollbackStocktake(tx: RawTxClient, batchId: string) {
  await rollbackInventoryTransactions(tx, batchId);
  const targets = await tx.importRow.findMany({
    where: { importBatchId: batchId, targetType: "STOCKTAKE", targetId: { not: null } },
    select: { targetId: true },
  });
  const stocktakeIds = Array.from(new Set(targets.map((target) => target.targetId).filter(Boolean))) as string[];
  if (stocktakeIds.length > 0) {
    const exploded = await tx.stocktakeSession.findFirst({
      where: { id: { in: stocktakeIds }, explosionStatus: { startsWith: "POSTED:" } },
      select: { code: true, explosionStatus: true },
    });
    if (exploded) {
      throw new Error(`Phiếu kiểm kê ${exploded.code} đã rã BOM phần kiểm dư trong lần rã ${explodedRunOf(exploded.explosionStatus)}, không thể rollback lô import. Hoàn tác lần rã ở tab Chế biến trước.`);
    }
    await tx.stocktakeSession.deleteMany({ where: { id: { in: stocktakeIds } } });
  }
}

async function rollbackAssetStocktake(tx: RawTxClient, batchId: string) {
  const targets = await tx.importRow.findMany({
    where: { importBatchId: batchId, targetType: "ASSET_STOCKTAKE", targetId: { not: null } },
    select: { targetId: true },
  });
  const sessionIds = Array.from(new Set(targets.map((target) => target.targetId).filter(Boolean))) as string[];
  if (sessionIds.length === 0) return;
  // Trả số lượng sổ sách về số TRƯỚC kiểm kê rồi mới xoá phiên — thứ tự ngược sẽ mất dấu.
  const lines = await tx.assetStocktakeLine.findMany({ where: { sessionId: { in: sessionIds } } });
  for (const line of lines) {
    await tx.assetRecord.update({ where: { id: line.assetId }, data: { quantity: line.systemQuantity } });
  }
  await tx.assetStocktakeSession.deleteMany({ where: { id: { in: sessionIds } } });
}

async function rollbackAssets(tx: RawTxClient, batchId: string) {
  const targets = await tx.importRow.findMany({
    where: { importBatchId: batchId, targetType: "ASSET", targetId: { not: null } },
    select: { targetId: true },
  });
  const assetIds = Array.from(new Set(targets.map((target) => target.targetId).filter(Boolean))) as string[];
  if (assetIds.length === 0) return;

  const assets = await tx.assetRecord.findMany({
    where: { id: { in: assetIds } },
    select: { id: true, code: true, disposalStatus: true, disposalDate: true },
  });
  for (const asset of assets) {
    const used = await Promise.all([
      tx.assetDepreciation.count({ where: { assetId: asset.id } }),
      tx.assetMaintenance.count({ where: { assetId: asset.id } }),
      tx.assetDamageReport.count({ where: { assetId: asset.id } }),
      tx.debtSettlement.count({ where: { debt: { sourceType: "ASSET", sourceId: asset.id } } }),
    ]);
    if (used.some((count) => count > 0) || asset.disposalStatus || asset.disposalDate) {
      throw new Error(`Tai san ${asset.code} da phat sinh nghiep vu, khong the rollback tu dong`);
    }
  }

  await tx.journalEntry.deleteMany({ where: { sourceType: "ASSET_ACQUISITION", sourceId: { in: assetIds } } });
  await tx.debtRecord.deleteMany({ where: { sourceType: "ASSET", sourceId: { in: assetIds } } });
  await tx.assetRecord.deleteMany({ where: { id: { in: assetIds } } });
}

async function rollbackOpeningBalances(tx: RawTxClient, batchId: string) {
  const rows = await tx.importRow.findMany({ where: { importBatchId: batchId }, select: { normalizedJson: true } });
  const openingFilters: Prisma.OpeningBalanceWhereInput[] = [];
  for (const row of rows) {
    const values = parseStoredJson(row.normalizedJson);
    const period = asText(values.period);
    const branchCode = asText(values.branch_code);
    const balanceType = asText(values.balance_type).toUpperCase();
    const objectCode = asText(values.object_code) || null;
    const moneySourceCode = asText(values.money_source_code) || null;
    openingFilters.push({
      period,
      branchCode,
      balanceType,
      objectCode,
      moneySourceCode,
      amount: asNumber(values.amount),
    });

    if (balanceType === "DEPOSIT" && objectCode) {
      const code = `COC-DK-${period.replace("-", "")}-${branchCode}-${objectCode}`;
      const deposit = await tx.deposit.findUnique({ where: { code }, include: { histories: true } });
      if (deposit) {
        if (deposit.histories.length > 1 || Math.abs(deposit.remainingAmount - deposit.amount) > 0.0001) {
          throw new Error(`Tiền cọc ${code} đã phát sinh xử lý sau import, không thể rollback tự động`);
        }
        await tx.deposit.delete({ where: { id: deposit.id } });
      }
    }

    if (balanceType === "PREPAID_EXPENSE" && objectCode) {
      const code = `PB-DK-${objectCode.toUpperCase()}`;
      const postedSchedules = await tx.accrualSchedule.count({ where: { accrual: { code }, status: "POSTED" } });
      if (postedSchedules > 0) throw new Error(`Chi phí phân bổ ${code} đã ghi nhận kỳ, không thể rollback`);
      await tx.accrual.deleteMany({ where: { code } });
    }

    if (balanceType === "ASSET" && objectCode) {
      // Chỉ gỡ đúng các ĐỢT sinh từ những dòng số dư của lô này (openingBalanceId), không đụng
      // đợt mua tăng hay đợt khai ở lô khác của cùng mã.
      const openings = await tx.openingBalance.findMany({
        where: { period, branchCode, balanceType: "ASSET", objectCode },
        select: { id: true },
      });
      const assets = await tx.assetRecord.findMany({
        where: { code: objectCode.toUpperCase(), openingBalanceId: { in: openings.map((opening) => opening.id) } },
      });
      for (const asset of assets) {
        const used = await Promise.all([
          tx.assetDepreciation.count({ where: { assetId: asset.id } }),
          tx.assetMaintenance.count({ where: { assetId: asset.id } }),
          tx.assetDamageReport.count({ where: { assetId: asset.id } }),
        ]);
        if (used.some((count) => count > 0)) throw new Error(`Tài sản ${asset.code}${asset.lotNo > 1 ? ` (đợt ${asset.lotNo})` : ""} đã phát sinh nghiệp vụ, không thể rollback`);
        await tx.journalEntry.deleteMany({ where: { sourceType: "ASSET_ACQUISITION", sourceId: asset.id } });
        await tx.assetRecord.delete({ where: { id: asset.id } });
      }
    }

    if (balanceType === "INVENTORY" && objectCode && asText(values.warehouse_code)) {
      const item = await tx.inventoryItem.findUnique({ where: { code: objectCode.toUpperCase() } });
      if (item) {
        const quantity = asNumber(values.quantity);
        const unitCost = values.unit_cost ? asNumber(values.unit_cost) : Math.abs(asNumber(values.amount) / quantity);
        // Trừ đúng phần đầu kỳ đã cộng; tồn đã có phiếu sau đó vẫn giữ nguyên phát sinh.
        await applyOpeningInventoryChange(tx as Prisma.TransactionClient, {
          itemId: item.id,
          warehouseCode: asText(values.warehouse_code),
          before: { quantity, unitCost },
          after: { quantity: 0, unitCost: 0 },
        });
      }
    }
  }

  if (openingFilters.length > 0) {
    const openings = await tx.openingBalance.findMany({ where: { OR: openingFilters }, select: { id: true } });
    const ids = openings.map((opening) => opening.id);
    if (ids.length > 0) {
      await tx.journalEntry.deleteMany({ where: { sourceType: "OPENING_BALANCE", sourceId: { in: ids } } });
      await tx.openingBalance.deleteMany({ where: { id: { in: ids } } });
    }
  }
}

export async function rollbackImportBatch(input: RollbackInput) {
  // Rollback là hoàn tác một lần import máy sinh, không phải người dùng xoá dữ liệu:
  // phải xoá cứng để giải phóng các mã unique, nếu không import lại cùng file sẽ báo trùng mã.
  // Vì vậy dùng prismaRaw (bỏ qua lớp xoá mềm) và mọi thao tác nằm gọn trong 1 transaction.
  const result = await prismaRaw.$transaction(async (tx) => {
    const batch = await tx.importBatch.findUnique({ where: { id: input.batchId } });
    if (!batch) throw new Error("Không tìm thấy batch import");
    if (!["COMMITTED", "APPROVED", "COMMITTED_WITH_ERRORS", "ROLLBACK_FAILED"].includes(batch.status)) {
      throw new Error(`Batch trạng thái ${batch.status} không thể rollback`);
    }

    await assertImportPeriodsOpen(tx, batch.id, batch.importType);

    if (batch.importType === "BANK_STATEMENT") await rollbackBankStatement(tx, batch.id);
    else if (batch.importType === "REVENUE_POS") await rollbackRevenue(tx, batch.id);
    else if (batch.importType === "PAYROLL") await rollbackPayroll(tx, batch.id);
    else if (batch.importType === "VOUCHER") await rollbackVouchers(tx, batch.id);
    else if (batch.importType === "INTERNAL_TRANSFER") await rollbackTransfers(tx, batch.id);
    else if (batch.importType === "DEBT_OPENING") await rollbackDebtOpening(tx, batch.id);
    else if (batch.importType === "MASTER_DATA") await rollbackMasterData(tx, batch.id);
    else if (batch.importType === "INVENTORY_ITEM") await rollbackInventoryItems(tx, batch.id);
    else if (batch.importType === "INVENTORY_TRANSACTION") await rollbackInventoryTransactions(tx, batch.id);
    else if (batch.importType === "PRODUCTION" || batch.importType === "WASTE") await rollbackInventoryTransactions(tx, batch.id);
    else if (batch.importType === "ASSET_STOCKTAKE") await rollbackAssetStocktake(tx, batch.id);
    else if (batch.importType === "BOM") await rollbackBom(tx, batch.id);
    else if (batch.importType === "STOCKTAKE") await rollbackStocktake(tx, batch.id);
    else if (batch.importType === "ASSET") await rollbackAssets(tx, batch.id);
    else if (batch.importType === "OPENING_BALANCE") await rollbackOpeningBalances(tx, batch.id);
    else throw new Error(`Chưa hỗ trợ rollback loại import ${batch.importType}`);

    return tx.importBatch.update({
      where: { id: batch.id },
      data: {
        status: "ROLLED_BACK",
        rolledBackAt: new Date(),
        rolledBackBy: input.actor,
        rollbackNote: input.note || null,
      },
    });
  }, {
    maxWait: 10_000,
    timeout: 600_000,
  });
  await writeAuditLog({
    actorName: input.actor,
    module: "IMPORT",
    action: "ROLLBACK_IMPORT",
    entityType: "ImportBatch",
    entityId: result.id,
    entityCode: result.fileName,
    branchCode: result.branchCode || null,
    message: input.note || null,
    metadata: { importType: result.importType, totalRows: result.totalRows },
  });
  return result;
}

type DeleteRevenueDayInput = {
  batchId: string;
  /** Ngày bán nghiệp vụ "YYYY-MM-DD" — đúng ô Ngày của bảng "Doanh thu theo ngày". */
  day: string;
  /** Một cửa hàng cụ thể; bỏ trống là mọi cửa hàng của ngày đó trong lô. */
  branchCode?: string | null;
  actor: string;
  note: string;
};

/**
 * Xoá doanh thu của ĐÚNG MỘT NGÀY trong một lô import đã commit.
 *
 * Khách import cả tháng trong một lần; sai một ngày mà phải rollback cả lô rồi nạp lại toàn bộ
 * file là quá nặng (yêu cầu chị Bình 17/09/2026). Hàm này cắt đúng phần của ngày đó ra, những
 * ngày khác trong lô giữ nguyên, rồi người dùng nạp lại file CHỈ CHỨA ngày vừa xoá.
 *
 * Xoá CỨNG như rollback chứ không xoá mềm: khoá unique (branchCode, saleDate, externalRef) phải
 * được giải phóng, để lại dòng xoá mềm thì nạp lại chính ngày đó sẽ báo trùng dữ liệu đã import.
 */
export async function deleteRevenueImportDay(input: DeleteRevenueDayInput) {
  const day = revenueDayKey(input.day);
  if (!day) throw new Error(`Ngày cần xoá không hợp lệ: ${input.day || "(trống)"}`);
  const dayText = revenueDayLabel(day);

  const result = await prismaRaw.$transaction(async (tx) => {
    const batch = await tx.importBatch.findUnique({ where: { id: input.batchId } });
    if (!batch) throw new Error("Không tìm thấy batch import");
    if (batch.importType !== "REVENUE_POS") throw new Error("Chỉ lô import doanh thu POS mới xoá được theo ngày");
    if (!["COMMITTED", "APPROVED", "COMMITTED_WITH_ERRORS"].includes(batch.status)) {
      throw new Error(`Batch trạng thái ${batch.status} không xoá được theo ngày`);
    }

    const rows = await tx.revenueImportRow.findMany({
      where: { importBatchId: batch.id },
      select: { id: true, saleDate: true, branchCode: true, inventoryStatus: true },
    });
    const target = pickRevenueRowsOfDay(rows, day, input.branchCode);
    if (target.length === 0) throw new Error(`Lô này không còn dòng doanh thu nào của ngày ${dayText}`);

    // Cùng luật với rollback cả lô: dòng đã rã nguyên liệu sinh phiếu kho KHÔNG gắn lô này,
    // xoá mù thì doanh thu biến mất mà kho vẫn bị trừ.
    const exploded = target.filter((row) => (row.inventoryStatus || "").startsWith("POSTED")).length;
    if (exploded > 0) {
      throw new Error(`Ngày ${dayText} có ${exploded} dòng đã rã nguyên liệu ở tab Chế biến. Xoá các phiếu rã (mã RA-...) để hoàn kho trước khi xoá doanh thu ngày này.`);
    }

    // Khoá sổ kiểm theo đúng kỳ của ngày bị xoá, không kiểm cả lô: lô trải nhiều tháng mà
    // tháng khác đã chốt sổ vẫn được xoá một ngày của tháng đang mở.
    for (const key of new Set(target.map((row) => `${periodFromDate(row.saleDate)}|${row.branchCode}`))) {
      const [period, branchCode] = key.split("|");
      await assertPeriodOpen(tx, period, branchCode);
    }

    // Lô cũ (trước 09/2026) còn trừ kho ngay lúc import — hoàn đúng phiếu của ngày này.
    // Lô mới không sinh phiếu nào lúc import nên danh sách này rỗng.
    const stockDocs = await tx.inventoryTransaction.findMany({
      where: { importBatchId: batch.id, deletedAt: null },
      include: { lines: true },
      orderBy: { createdAt: "desc" },
    });
    await unwindInventoryTransactions(
      tx,
      stockDocs.filter((doc) => pickRevenueRowsOfDay(
        [{ saleDate: doc.transactionDate, branchCode: doc.branchCode }],
        day,
        input.branchCode,
      ).length > 0),
    );

    const ids = target.map((row) => row.id);
    await tx.journalEntry.deleteMany({ where: { sourceType: "REVENUE_POS", sourceId: { in: ids } } });
    // Dòng staging của ngày này cũng phải đi, nếu không lô vẫn khai là có ngày đó và bảng
    // chi tiết vẫn vẽ ra những dòng không còn tồn tại.
    await tx.importRow.deleteMany({ where: { importBatchId: batch.id, targetType: "REVENUE_POS", targetId: { in: ids } } });
    await tx.revenueImportRow.deleteMany({ where: { id: { in: ids } } });

    const remainingRows = rows.length - target.length;
    const branches = [...new Set(target.map((row) => row.branchCode))];
    const noteLine = `${new Date().toISOString().slice(0, 10)} · ${input.actor} xoá ngày ${dayText}${branches.length === 1 ? ` (${branches[0]})` : ""}: ${target.length} dòng — ${input.note}`;
    const updated = await tx.importBatch.update({
      where: { id: batch.id },
      data: {
        totalRows: Math.max(batch.totalRows - target.length, 0),
        validRows: Math.max(batch.validRows - target.length, 0),
        // Xoá tới ngày cuối cùng thì lô này không còn gì: hạ về ROLLED_BACK để lịch sử không
        // treo một lô COMMITTED rỗng, và để đúng file đó nạp lại được (chặn trùng file chỉ
        // soi các lô COMMITTED/APPROVED).
        ...(remainingRows === 0
          ? { status: "ROLLED_BACK", rolledBackAt: new Date(), rolledBackBy: input.actor }
          : {}),
        rollbackNote: [batch.rollbackNote, noteLine].filter(Boolean).join("\n"),
      },
    });
    return {
      batch: updated,
      deletedRows: target.length,
      remainingRows,
      branches,
      saleDates: target.map((row) => ({ branchCode: row.branchCode, saleDate: row.saleDate })),
    };
  }, {
    maxWait: 10_000,
    timeout: 120_000,
  });

  // Phiếu quyết toán ví của ngày vừa xoá giờ không còn căn cứ: nhắc ngay, vì phát hiện sau
  // vài tuần thì phí ảo đã nằm trong P&L và không ai truy được vì sao.
  const walletSettlements = await findWalletSettlementsOnDays(result.saleDates);
  await writeAuditLog({
    actorName: input.actor,
    module: "IMPORT",
    action: "DELETE_REVENUE_DAY",
    entityType: "ImportBatch",
    entityId: result.batch.id,
    entityCode: result.batch.fileName,
    branchCode: result.batch.branchCode || null,
    message: `Xoá doanh thu ngày ${dayText}: ${result.deletedRows} dòng — ${input.note}`,
    metadata: {
      day,
      branchCode: input.branchCode || null,
      deletedRows: result.deletedRows,
      remainingRows: result.remainingRows,
      branches: result.branches,
      walletSettlements: walletSettlements.map((row) => row.code),
    },
  });
  return {
    batch: result.batch,
    day,
    dayLabel: dayText,
    deletedRows: result.deletedRows,
    remainingRows: result.remainingRows,
    walletSettlements,
  };
}

/**
 * Xoá TỪNG DÒNG doanh thu ngay trên màn "Doanh thu theo dòng import" (khách 21/10/2026: xoá
 * thẳng tại phiếu, không phải vào Import). Cùng luật với xoá theo ngày: xoá CỨNG để nạp lại đúng
 * dòng đó không báo trùng; chặn dòng đã rã nguyên liệu (RA-...), kỳ đã khoá, và lô cũ còn phiếu
 * kho tạo lúc import (dòng lẻ không gỡ được phiếu kho — dùng Xoá theo ngày ở Import).
 */
export async function deleteRevenueImportRows(input: { ids: string[]; actor: string; note: string }) {
  const ids = [...new Set(input.ids.filter(Boolean))];
  if (ids.length === 0) throw new Error("Chưa chọn dòng doanh thu nào để xoá");
  if (ids.length > 3000) throw new Error("Mỗi lần xoá tối đa 3.000 dòng");

  const result = await prismaRaw.$transaction(async (tx) => {
    const rows = await tx.revenueImportRow.findMany({
      where: { id: { in: ids } },
      select: { id: true, importBatchId: true, saleDate: true, branchCode: true, inventoryStatus: true, externalRef: true, netAmount: true },
    });
    if (rows.length !== ids.length) throw new Error("Có dòng doanh thu không còn tồn tại — tải lại danh sách rồi thử lại.");
    const exploded = rows.filter((row) => (row.inventoryStatus || "").startsWith("POSTED"));
    if (exploded.length > 0) {
      const runs = [...new Set(exploded.map((row) => (row.inventoryStatus || "").replace(/^POSTED:?/, "")).filter(Boolean))];
      throw new Error(`${exploded.length} dòng đã rã nguyên liệu${runs.length ? ` (${runs.join(", ")})` : ""} — hoàn tác lần rã ở tab Chế biến trước rồi mới xoá doanh thu, không thì kho vẫn bị trừ.`);
    }
    for (const key of new Set(rows.map((row) => `${periodFromDate(row.saleDate)}|${row.branchCode}`))) {
      const [period, branchCode] = key.split("|");
      await assertPeriodOpen(tx, period, branchCode);
    }
    const batchIds = [...new Set(rows.map((row) => row.importBatchId))];
    const legacyStock = await tx.inventoryTransaction.count({ where: { importBatchId: { in: batchIds }, deletedAt: null } });
    if (legacyStock > 0) {
      throw new Error("Lô import cũ này còn phiếu kho tạo lúc import — xoá theo ngày ở màn Import để hoàn kho đúng ngày.");
    }

    await tx.journalEntry.deleteMany({ where: { sourceType: "REVENUE_POS", sourceId: { in: ids } } });
    await tx.importRow.deleteMany({ where: { targetType: "REVENUE_POS", targetId: { in: ids } } });
    await tx.revenueImportRow.deleteMany({ where: { id: { in: ids } } });

    const stamp = `${new Date().toISOString().slice(0, 10)} · ${input.actor}`;
    for (const batchId of batchIds) {
      const batch = await tx.importBatch.findUnique({ where: { id: batchId } });
      if (!batch) continue;
      const removed = rows.filter((row) => row.importBatchId === batchId).length;
      const remaining = await tx.revenueImportRow.count({ where: { importBatchId: batchId } });
      await tx.importBatch.update({
        where: { id: batchId },
        data: {
          totalRows: Math.max(batch.totalRows - removed, 0),
          validRows: Math.max(batch.validRows - removed, 0),
          ...(remaining === 0 ? { status: "ROLLED_BACK", rolledBackAt: new Date(), rolledBackBy: input.actor } : {}),
          rollbackNote: [batch.rollbackNote, `${stamp} xoá ${removed} dòng doanh thu: ${input.note}`].filter(Boolean).join("\n"),
        },
      });
    }
    return rows;
  }, { maxWait: 10_000, timeout: 120_000 });

  const walletSettlements = await findWalletSettlementsOnDays(result.map((row) => ({ branchCode: row.branchCode, saleDate: row.saleDate })));
  await writeAuditLog({
    actorName: input.actor,
    module: "IMPORT",
    action: "DELETE_REVENUE_ROWS",
    entityType: "RevenueImportRow",
    entityId: result[0]?.id || null,
    entityCode: result.length === 1 ? result[0].externalRef : `${result.length} dòng`,
    branchCode: result[0]?.branchCode || null,
    message: `Xoá ${result.length} dòng doanh thu — ${input.note}`,
    metadata: {
      rows: result.map((row) => ({ id: row.id, externalRef: row.externalRef, branchCode: row.branchCode, saleDate: row.saleDate, netAmount: row.netAmount })),
      walletSettlements: walletSettlements.map((row) => row.code),
    },
  });
  return { deletedRows: result.length, walletSettlements };
}

export function isUniqueConstraintError(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}
