/**
 * SỬA SỐ KIỂM NGAY TỪ GIẢI TRÌNH (khách 01/12/2026: "nếu có sai thì mở đúng phiếu điều chỉnh lại chứ
 * hiện tại là chị phải mở từng phiếu để xem").
 *
 * Số kiểm của một mã trên giải trình = tổng các dòng phiếu đếm (đợt duyệt gộp: nhiều phiếu theo vị
 * trí; phiếu kiểm cả kho: một phiếu). Bấm vào ô SL kiểm kê → xem từng phiếu / vị trí / người đếm /
 * số đếm, sửa thẳng trên DÒNG PHIẾU ĐẾM (chứng từ gốc) rồi tính lại đợt + chụp lại giải trình —
 * phiếu đếm, đợt duyệt và giải trình luôn khớp nhau. Không cần mở lại cả đợt.
 *
 * An toàn vì chênh lệch chỉ ghi vào kho khi CHỐT giải trình (lib/stocktake-resync.ts): giải trình
 * còn nháp thì sửa số đếm chưa đụng tồn kho / giá vốn. Chặn khi:
 *   - giải trình đã chốt (Mở chốt trước), đợt chưa duyệt / đã mở lại, kỳ đã khoá sổ;
 *   - mã bán thành phẩm có định lượng mà phần kiểm dư của đợt ĐÃ RÃ (lần rã có thể gồm cả doanh thu
 *     cả tháng — để kế toán tự hoàn tác lần rã đó rồi sửa, không tự gỡ ngầm).
 * Mỗi lần sửa ghi nhật ký (AuditLog EDIT_STOCKTAKE_COUNT, gắn vào đợt) — hiện "đã sửa" trên giải
 * trình & biên bản in.
 */
import { prisma, type TxClient } from "@/lib/prisma";
import { isPeriodLocked } from "@/lib/phase3";
import { latestKnownUnitCost } from "@/lib/inventory-stock";
import { EXPLOSION_PENDING, explodedRunOf, semiFinishedWithRecipeChecker } from "@/lib/explosion-sources";
import { STOCKTAKE_APPROVED } from "@/lib/stocktake-status";
import { STOCKTAKE_BATCH_APPROVED } from "@/lib/stocktake-batch";
import { isLocationStocktakeItemType } from "@/lib/stocktake-consolidate";
import { EXPLANATION_LOCKED } from "@/lib/stocktake-explanation";
import { refreshDraftExplanation, resyncStocktake, resyncStocktakeBatch } from "@/lib/stocktake-resync";

export const EDIT_STOCKTAKE_COUNT = "EDIT_STOCKTAKE_COUNT";
const EPS = 0.000001;

export type CountSourceType = "BATCH" | "SESSION";

export type CountEdit = {
  at: string;
  by: string | null;
  itemId: string;
  sheetCode: string;
  locationName: string;
  from: number;
  to: number;
  reason: string;
};

function editError(message: string): never {
  throw new Error(`BUSINESS:${message}`);
}

/** Phiếu đếm của nguồn: đợt duyệt gộp = các phiếu theo vị trí của đợt; phiếu cả kho = chính nó. */
async function loadSource(db: TxClient, sourceType: CountSourceType, sourceId: string) {
  if (sourceType === "BATCH") {
    const batch = await db.stocktakeBatch.findUnique({ where: { id: sourceId } });
    if (!batch) editError("Không tìm thấy đợt kiểm kê");
    const sheets = await db.stocktakeSession.findMany({ where: { batchId: batch.id, deletedAt: null }, orderBy: { code: "asc" } });
    return {
      code: batch.code, branchCode: batch.branchCode, warehouseCode: batch.warehouseCode, cutoffAt: batch.cutoffAt,
      approved: batch.status === STOCKTAKE_BATCH_APPROVED, explosionStatus: batch.explosionStatus, sheets,
    };
  }
  const session = await db.stocktakeSession.findUnique({ where: { id: sourceId } });
  if (!session || session.deletedAt) editError("Không tìm thấy phiếu kiểm kê");
  return {
    code: session.code, branchCode: session.branchCode, warehouseCode: session.warehouseCode, cutoffAt: session.stocktakeDate,
    approved: session.status === STOCKTAKE_APPROVED, explosionStatus: session.explosionStatus, sheets: [session],
  };
}

async function locationNames(db: TxClient, warehouseCode: string, codes: string[]) {
  const rows = codes.length === 0 ? [] : await db.stocktakeLocation.findMany({ where: { warehouseCode, code: { in: codes } }, select: { code: true, name: true } });
  return new Map(rows.map((row) => [row.code, row.name]));
}

/** Lý do không sửa được (null = sửa được) — dùng chung cho màn xem và lúc lưu. */
async function blockedReason(db: TxClient, sourceType: CountSourceType, sourceId: string, source: Awaited<ReturnType<typeof loadSource>>) {
  if (!source.approved) return `Đợt ${source.code} không còn ở trạng thái Đã duyệt.`;
  const explanation = await db.stocktakeExplanation.findFirst({ where: { sourceType, sourceId }, select: { status: true } });
  if (explanation?.status === EXPLANATION_LOCKED) return `Giải trình đợt ${source.code} đã chốt — kế toán Mở chốt rồi mới sửa số kiểm được.`;
  if (await isPeriodLocked(source.cutoffAt, source.branchCode)) return "Kỳ kế toán của đợt này đã khoá sổ.";
  return null;
}

async function semiFinishedBlock(db: TxClient, source: Awaited<ReturnType<typeof loadSource>>, item: { code: string; itemType: string }) {
  const run = explodedRunOf(source.explosionStatus);
  if (!run) return null;
  const isExplodable = await semiFinishedWithRecipeChecker(db, source.branchCode, source.cutoffAt);
  if (!isExplodable(item)) return null;
  return `${item.code} là bán thành phẩm có định lượng và phần kiểm dư của đợt ${source.code} đã rã trong lần rã ${run}. Hoàn tác lần rã đó ở tab Chế biến rồi sửa số, sau đó bấm Rã lại.`;
}

/** Lịch sử sửa số kiểm của một đợt, theo mặt hàng. */
export async function countEditsOf(db: TxClient, sourceType: CountSourceType, sourceId: string): Promise<Record<string, CountEdit[]>> {
  const logs = await db.auditLog.findMany({
    where: { action: EDIT_STOCKTAKE_COUNT, entityType: sourceType === "BATCH" ? "StocktakeBatch" : "StocktakeSession", entityId: sourceId },
    orderBy: { occurredAt: "asc" },
  });
  const result: Record<string, CountEdit[]> = {};
  for (const log of logs) {
    let meta: Record<string, unknown> = {};
    try {
      meta = JSON.parse(log.metadataJson || "{}") as Record<string, unknown>;
    } catch {
      continue;
    }
    const itemId = String(meta.itemId || "");
    if (!itemId) continue;
    (result[itemId] ||= []).push({
      at: log.occurredAt.toISOString(),
      by: log.actorName,
      itemId,
      sheetCode: String(meta.sheetCode || ""),
      locationName: String(meta.locationName || ""),
      from: Number(meta.from || 0),
      to: Number(meta.to || 0),
      reason: String(meta.reason || ""),
    });
  }
  return result;
}

/** Số đếm của một mã theo từng dòng phiếu đếm của đợt (để biết phiếu nào sai). */
export async function loadCountDetail(db: TxClient, input: { sourceType: CountSourceType; sourceId: string; itemId: string }) {
  const source = await loadSource(db, input.sourceType, input.sourceId);
  const item = await db.inventoryItem.findUnique({ where: { id: input.itemId }, select: { id: true, code: true, name: true, unit: true, itemType: true } });
  if (!item) editError("Không tìm thấy mặt hàng");
  const sheetIds = source.sheets.map((sheet) => sheet.id);
  const lines = await db.stocktakeLine.findMany({ where: { stocktakeId: { in: sheetIds }, itemId: item.id }, orderBy: { id: "asc" } });
  const names = await locationNames(db, source.warehouseCode, source.sheets.map((sheet) => sheet.locationCode || "").filter(Boolean));
  const sheetById = new Map(source.sheets.map((sheet) => [sheet.id, sheet]));
  const sheetInfo = (sheet: (typeof source.sheets)[number]) => ({
    id: sheet.id,
    code: sheet.code,
    locationCode: sheet.locationCode || "",
    locationName: sheet.locationCode ? names.get(sheet.locationCode) || sheet.locationCode : "Cả kho",
    createdBy: sheet.createdBy,
    stocktakeDate: sheet.stocktakeDate.toISOString(),
  });
  const blocked = (await blockedReason(db, input.sourceType, input.sourceId, source)) || (await semiFinishedBlock(db, source, item));
  // Thêm số đếm vào phiếu chưa có mã này: đợt theo vị trí chỉ nhận nhóm đếm được theo vị trí.
  const canAdd = input.sourceType === "SESSION" || isLocationStocktakeItemType(item.itemType);
  return {
    sourceCode: source.code,
    item: { id: item.id, code: item.code, name: item.name, unit: item.unit },
    blocked,
    lines: lines.map((line) => {
      const sheet = sheetById.get(line.stocktakeId)!;
      return { lineId: line.id, ...sheetInfo(sheet), sheetId: sheet.id, quantity: line.actualQuantity, unitInputs: line.unitInputs, reason: line.reason };
    }),
    sheets: canAdd ? source.sheets.map(sheetInfo) : [],
    edits: (await countEditsOf(db, input.sourceType, input.sourceId))[item.id] || [],
  };
}

/** Toàn bộ dòng một phiếu đếm (nút "Xem cả phiếu"). */
export async function loadSheetLines(db: TxClient, sheetId: string) {
  const sheet = await db.stocktakeSession.findUnique({
    where: { id: sheetId },
    include: { lines: { include: { item: { select: { code: true, name: true, unit: true } } } } },
  });
  if (!sheet || sheet.deletedAt) editError("Không tìm thấy phiếu đếm");
  const names = await locationNames(db, sheet.warehouseCode, sheet.locationCode ? [sheet.locationCode] : []);
  return {
    id: sheet.id, code: sheet.code, branchCode: sheet.branchCode, warehouseCode: sheet.warehouseCode,
    locationName: sheet.locationCode ? names.get(sheet.locationCode) || sheet.locationCode : "Cả kho",
    createdBy: sheet.createdBy, stocktakeDate: sheet.stocktakeDate.toISOString(), note: sheet.note,
    lines: sheet.lines
      .map((line) => ({ itemCode: line.item.code, itemName: line.item.name, unit: line.item.unit, quantity: line.actualQuantity, reason: line.reason }))
      .sort((a, b) => a.itemName.localeCompare(b.itemName, "vi")),
  };
}

export type EditCountInput = {
  sourceType: CountSourceType;
  sourceId: string;
  itemId: string;
  /** Dòng phiếu đếm đang có; trống = thêm số đếm của mã vào phiếu `sheetId`. */
  lineId?: string | null;
  sheetId?: string | null;
  quantity: number;
  reason: string;
  actor: string;
};

/**
 * Sửa số đếm trên một dòng phiếu đếm rồi tính lại đợt + chụp lại giải trình nháp.
 * Trả về thông tin để ghi nhật ký. Ghi nhật ký ở route (cần phiên đăng nhập).
 */
export async function editStocktakeCount(input: EditCountInput) {
  if (!Number.isFinite(input.quantity) || input.quantity < 0) editError("Số kiểm phải là số không âm");
  const reason = input.reason.trim();
  if (!reason) editError("Nhập lý do sửa số kiểm");

  const edited = await prisma.$transaction(async (tx) => {
    const db = tx as unknown as TxClient;
    const source = await loadSource(db, input.sourceType, input.sourceId);
    const blocked = await blockedReason(db, input.sourceType, input.sourceId, source);
    if (blocked) editError(blocked);
    const item = await tx.inventoryItem.findUnique({ where: { id: input.itemId }, select: { id: true, code: true, name: true, unit: true, itemType: true } });
    if (!item) editError("Không tìm thấy mặt hàng");
    const semiBlock = await semiFinishedBlock(db, source, item);
    if (semiBlock) editError(semiBlock);

    const sheetIds = new Set(source.sheets.map((sheet) => sheet.id));
    let from = 0;
    let sheetId: string;
    if (input.lineId) {
      const line = await tx.stocktakeLine.findUnique({ where: { id: input.lineId } });
      if (!line || line.itemId !== item.id || !sheetIds.has(line.stocktakeId)) editError("Dòng phiếu đếm không thuộc đợt này — tải lại giải trình.");
      from = line.actualQuantity;
      sheetId = line.stocktakeId;
      if (Math.abs(from - input.quantity) <= EPS) editError("Số kiểm không đổi.");
      // Số nhập theo nhiều ĐVT (2 thùng + 3 chai) không còn đúng sau khi sửa: ghi thẳng theo ĐVT tồn.
      await tx.stocktakeLine.update({
        where: { id: line.id },
        data: { actualQuantity: input.quantity, varianceQuantity: input.quantity - line.systemQuantity, unitInputs: null },
      });
    } else {
      if (!input.sheetId || !sheetIds.has(input.sheetId)) editError("Chọn phiếu đếm để thêm số kiểm.");
      if (input.sourceType === "BATCH" && !isLocationStocktakeItemType(item.itemType)) editError(`${item.code} không thuộc nhóm đếm theo vị trí.`);
      if (await tx.stocktakeLine.findFirst({ where: { stocktakeId: input.sheetId, itemId: item.id } })) editError("Phiếu này đã có mã — sửa trên dòng đang có.");
      if (!(input.quantity > 0)) editError("Nhập số kiểm lớn hơn 0.");
      sheetId = input.sheetId;
      await tx.stocktakeLine.create({
        data: { stocktakeId: sheetId, itemId: item.id, systemQuantity: 0, actualQuantity: input.quantity, varianceQuantity: input.quantity, reason: null },
      });
    }
    const sheet = source.sheets.find((row) => row.id === sheetId)!;
    const names = await locationNames(db, source.warehouseCode, sheet.locationCode ? [sheet.locationCode] : []);

    if (input.sourceType === "BATCH") {
      // Số đếm của đợt = tổng các phiếu, tách theo vị trí (như lúc duyệt gộp).
      const lines = await tx.stocktakeLine.findMany({ where: { stocktakeId: { in: [...sheetIds] }, itemId: item.id }, select: { stocktakeId: true, actualQuantity: true } });
      const locationOf = new Map(source.sheets.map((row) => [row.id, row.locationCode || ""]));
      const breakdown: Record<string, number> = {};
      for (const line of lines) {
        const location = locationOf.get(line.stocktakeId) || "";
        breakdown[location] = (breakdown[location] || 0) + line.actualQuantity;
      }
      const counted = lines.reduce((sum, line) => sum + line.actualQuantity, 0);
      const batchLine = await tx.stocktakeBatchLine.findFirst({ where: { batchId: input.sourceId, itemId: item.id } });
      const bookQuantity = batchLine?.bookQuantity || 0;
      const varianceQuantity = counted - bookQuantity;
      let unitCost = batchLine?.unitCost || 0;
      if (varianceQuantity > 0 && !(unitCost > 0)) unitCost = await latestKnownUnitCost(db, item.id, source.warehouseCode);
      const data = { countedQuantity: counted, varianceQuantity, unitCost, varianceValue: varianceQuantity * unitCost, breakdownJson: JSON.stringify(breakdown), notCounted: lines.length === 0 };
      if (batchLine) await tx.stocktakeBatchLine.update({ where: { id: batchLine.id }, data });
      else await tx.stocktakeBatchLine.create({ data: { batchId: input.sourceId, itemId: item.id, bookQuantity, ...data } });
      const all = await tx.stocktakeBatchLine.findMany({ where: { batchId: input.sourceId }, select: { varianceValue: true } });
      // Kiểm dư bán thành phẩm có định lượng: vào / ra hàng chờ rã theo số mới (đợt chưa rã — đã rã thì chặn ở trên).
      const isExplodable = await semiFinishedWithRecipeChecker(db, source.branchCode, source.cutoffAt);
      let explosionStatus = source.explosionStatus;
      if (isExplodable(item)) {
        if (varianceQuantity > EPS) explosionStatus = EXPLOSION_PENDING;
        else if (explosionStatus === EXPLOSION_PENDING) {
          const others = await tx.stocktakeBatchLine.findMany({
            where: { batchId: input.sourceId, varianceQuantity: { gt: EPS }, itemId: { not: item.id } },
            include: { item: { select: { code: true, itemType: true } } },
          });
          if (!others.some((line) => isExplodable(line.item))) explosionStatus = null;
        }
      }
      await tx.stocktakeBatch.update({
        where: { id: input.sourceId },
        data: {
          shortageValue: all.filter((line) => line.varianceValue < 0).reduce((sum, line) => sum + line.varianceValue, 0),
          surplusValue: all.filter((line) => line.varianceValue > 0).reduce((sum, line) => sum + line.varianceValue, 0),
          explosionStatus,
        },
      });
    }

    return {
      sourceCode: source.code, branchCode: source.branchCode, warehouseCode: source.warehouseCode,
      itemId: item.id, itemCode: item.code, itemName: item.name, unit: item.unit,
      sheetId, sheetCode: sheet.code, locationCode: sheet.locationCode || "",
      locationName: sheet.locationCode ? names.get(sheet.locationCode) || sheet.locationCode : "Cả kho",
      from, to: input.quantity, reason,
    };
  }, { timeout: 60_000, maxWait: 30_000 });

  // Sổ sách tại giờ chốt theo dữ liệu mới nhất + chụp lại giải trình nháp (giải trình đã gõ giữ theo mã).
  const synced = input.sourceType === "BATCH"
    ? await resyncStocktakeBatch(input.sourceId, input.actor)
    : await resyncStocktake(input.sourceId, input.actor);
  if (input.sourceType === "BATCH") await refreshDraftExplanation(input.sourceId, input.actor, "BATCH");
  return { ...edited, synced };
}
