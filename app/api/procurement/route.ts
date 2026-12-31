import { branchInScopeOrShared, masterBranchWhere } from "@/lib/branch-scope";
import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/custom-client";
import { randomBytes, randomUUID } from "crypto";
import { requireMenuAccess, requireMenuAction } from "@/lib/api-auth";
import { prisma } from "@/lib/prisma";
import { apiError, businessError, cleanText, toDate, toNumber } from "@/lib/phase3";
import { assertBranchAccess, branchFilterForSession, requestedBranch } from "@/lib/accounting";
import { canPerformMenuAction, type DemoSession } from "@/lib/auth-demo";
import { writeAuditLog } from "@/lib/audit-log";
import {
  duplicatedInTrashMessage,
  findDeletedByUnique,
  softDeleteRecord,
  SoftDeleteError,
} from "@/lib/soft-delete";
import { scopePayloadByTab } from "@/lib/tab-scope";
import { conversionRateForUnit, defaultPurchaseUnit, purchaseLineRate, purchaseLineUnit, purchaseUnitOptions, toPurchasePrice, toPurchaseQuantity } from "@/lib/unit-conversion";
import { documentCodeSeries, nextSeqFromCodes } from "@/lib/voucher-code-generator";
import { parseVatRate } from "@/lib/inventory-vat";
import { planApproveLines, type ApproveLineInput } from "@/lib/purchase-approve-lines";
import { cancelPurchaseReceipt } from "@/lib/purchase-receipt-cancel";
import { liveOrdersWhere, openRequestLines, syncRequestCompletion } from "@/lib/purchase-request-open-lines";
import { postOrdersReceive, prepareOrderReceive, type ReceivePlan } from "@/lib/purchase-receive";
import { buildPriceImport, type PriceImportItem } from "@/lib/supplier-price-list";
import { findPriceDeviations, loadActivePrices, loadPriceLists, savePriceList } from "@/lib/supplier-price-list-db";
import { buildTemplateImport, templateDayToDate, templateWindow, templateWindowStatus, type TemplateImportItem } from "@/lib/purchase-template";
import { vnDay } from "@/lib/recipe-validity";
import { allowedWarehousesOf, assertWarehouseAccess, scopeWarehouses } from "@/lib/warehouse-scope";
import { notifyPurchaseRequestPending, resolveEntityNotifications } from "@/lib/notifications";

const menuHref = "/procurement";

/**
 * Yêu cầu mua KHÔNG còn bước duyệt (chốt với khách 26/08): bộ phận gửi phiếu là mua hàng
 * báo giá được ngay. Vì vậy phiếu chỉ khoá khi đã đi tiếp trong luồng — đã sinh PO, đã
 * hoàn tất hoặc đã bị từ chối; còn "đang chờ mua hàng xử lý" thì vẫn sửa/xoá được.
 * Bước duyệt vẫn giữ ở PO, vì đó mới là lúc chốt tiền với nhà cung cấp.
 */
const lockedRequestStatuses = ["ORDERED", "COMPLETED", "CANCELLED", "REJECTED"];
/**
 * Trạng thái yêu cầu mua mà mua hàng được phép báo giá / lập PO.
 *
 * Bỏ bước duyệt nhưng vẫn GIỮ NGUYÊN mã trạng thái "APPROVED" cho phiếu mới: mọi báo cáo,
 * màn kho và tài liệu sẵn có đều đang lọc theo mã này, đặt thêm mã mới là phải sửa hết và
 * chỉ cần sót một chỗ là phiếu biến mất khỏi báo cáo. Nay "APPROVED" đọc là "đã gửi, chờ
 * mua hàng xử lý" (approvedBy để trống vì không còn ai duyệt) — giao diện hiển thị đúng
 * nghĩa đó. PENDING_APPROVAL là phiếu cũ còn treo từ thời có bước duyệt, vẫn xử lý bình thường.
 */
const quotableRequestStatuses = ["APPROVED", "PENDING_APPROVAL", "ORDERED"];
/** PO chỉ còn sửa/xoá được khi đang ở trạng thái nháp. */
const lockedOrderStatuses = ["APPROVED", "PARTIALLY_RECEIVED", "COMPLETED", "CANCELLED"];

type InputLine = {
  itemId?: unknown;
  quantity?: unknown;
  unitCost?: unknown;
  estimatedUnitCost?: unknown;
  imageUrl?: unknown;
  note?: unknown;
  /** ĐVT đặt hàng: có thì quantity / unitCost gửi lên tính THEO ĐVT NÀY (xem withPurchaseUnits). */
  unitCode?: unknown;
  /** NCC đề xuất của dòng (khách 23/10/2026); trống = theo NCC của phiếu. */
  supplierCode?: unknown;
};

/**
 * Mã chứng từ mua hàng: max + 1 trong chuỗi `PREFIX-YYYY-`, KHÔNG đếm COUNT — xoá mềm làm
 * COUNT tụt và mã cấp lại đâm chứng từ đang sống. Tra bằng SQL thô để thấy cả bản ghi đã xoá.
 */
/**
 * Bảng giá riêng một cửa hàng: người lập phải có quyền cửa hàng đó. Bảng giá chung (để trống
 * cửa hàng) áp cho mọi nơi nên chỉ người có quyền tất cả cửa hàng mới lập được.
 */
function assertPriceListBranch(session: DemoSession, branchCode: string | null) {
  if (branchCode) {
    assertBranchAccess(session, branchCode);
    return;
  }
  if (!session.allowedBranches?.includes("ALL")) {
    businessError("Bảng giá chung (mọi cửa hàng) cần quyền tất cả cửa hàng — hãy chọn cửa hàng cụ thể.");
  }
}

/** `db`: truyền transaction khi sinh nhiều mã trong một lần (duyệt PR tách nhiều PO) để thấy mã vừa tạo. */
async function generatedCode(prefix: "PR" | "PO", table: "PurchaseRequest" | "PurchaseOrder", branchCode: string, db: Pick<typeof prisma, "$queryRaw"> = prisma) {
  const now = new Date();
  const { head, format } = documentCodeSeries({ prefix, date: now, branchCode, legacyHead: `${prefix}-${now.getFullYear()}-` });
  const rows = table === "PurchaseRequest"
    ? await db.$queryRaw<Array<{ code: string }>>`SELECT "code" FROM "PurchaseRequest" WHERE "code" LIKE ${head + "%"}`
    : await db.$queryRaw<Array<{ code: string }>>`SELECT "code" FROM "PurchaseOrder" WHERE "code" LIKE ${head + "%"}`;
  return format(nextSeqFromCodes(rows.map((row) => row.code), head));
}

function validLines(value: unknown) {
  if (!Array.isArray(value)) return [];
  return (value as InputLine[])
    .map((line) => ({
      itemId: cleanText(line.itemId),
      quantity: toNumber(line.quantity),
      unitCost: toNumber(line.unitCost ?? line.estimatedUnitCost),
      imageUrl: cleanText(line.imageUrl),
      note: cleanText(line.note),
      unitCode: cleanText(line.unitCode),
      supplierCode: cleanText(line.supplierCode),
    }))
    .filter((line) => line.itemId && line.quantity > 0);
}

/**
 * PR / báo giá / PO giữ ĐVT đặt hàng (khách 21/10/2026: "đừng quy đổi, tới bước nhập mới quy đổi").
 * Dòng gửi lên kèm `unitCode` thì số lượng + đơn giá là theo ĐVT đó; DB vẫn lưu theo ĐVT tồn kho
 * (mọi phép cộng tiền, so sánh giá, nhận hàng giữ nguyên) kèm unitCode + hệ số để hiển thị lại.
 * Không có unitCode (client cũ) = đã là ĐVT tồn kho. ĐVT không khai ở danh mục → báo lỗi.
 */
async function withPurchaseUnits<T extends { itemId: string; quantity: number; unitCost: number; unitCode: string }>(lines: T[]) {
  const ids = [...new Set(lines.filter((line) => line.unitCode).map((line) => line.itemId))];
  const items = ids.length === 0 ? [] : await prisma.inventoryItem.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, unit: true, unitConversions: { where: { deletedAt: null }, select: { unitCode: true, unitName: true, conversionRate: true } } },
  });
  const byId = new Map(items.map((item) => [item.id, item]));
  return lines.map((line) => {
    const item = byId.get(line.itemId);
    if (!line.unitCode || !item) return { ...line, unitCode: null as string | null, conversionRate: 1 };
    const rate = conversionRateForUnit(item.unit, item.unitConversions, line.unitCode);
    if (rate === null) businessError(`Mặt hàng ${item.name} chưa khai ĐVT ${line.unitCode} ở danh mục mặt hàng.`);
    return { ...line, quantity: line.quantity * rate, unitCost: line.unitCost / rate, unitCode: line.unitCode, conversionRate: rate };
  });
}

/**
 * Thuế suất từng dòng báo giá (khách yêu cầu 03/10/2026), khoá itemId. Ô trống = KKKNT (null);
 * gõ sai thì báo lỗi thay vì lặng lẽ coi là không thuế.
 */
function quoteVatRates(value: unknown) {
  const rates = new Map<string, number | null>();
  if (!Array.isArray(value)) return rates;
  for (const line of value as Array<Record<string, unknown>>) {
    const itemId = cleanText(line.itemId);
    if (!itemId) continue;
    const vat = parseVatRate(line.vatRate);
    if (!vat.ok) businessError(`Thuế suất "${String(line.vatRate)}" không hợp lệ (KKKNT, 0%, 5%, 8%, 10%)`);
    rates.set(itemId, vat.rate);
  }
  return rates;
}

/**
 * Chuẩn hoá dòng hàng khi SỬA: báo lỗi rõ ràng thay vì lặng lẽ bỏ dòng sai như `validLines`.
 */
function editableLines(value: unknown) {
  if (!Array.isArray(value)) businessError("Danh sách mặt hàng không hợp lệ");
  const lines = (value as InputLine[]).map((line) => ({
    itemId: cleanText(line.itemId),
    quantity: toNumber(line.quantity),
    unitCost: toNumber(line.unitCost ?? line.estimatedUnitCost),
    imageUrl: cleanText(line.imageUrl),
    note: cleanText(line.note),
    unitCode: cleanText(line.unitCode),
    supplierCode: cleanText(line.supplierCode),
  }));
  if (lines.length === 0) businessError("Cần ít nhất một mặt hàng");
  for (const line of lines) {
    if (!line.itemId) businessError("Mặt hàng là bắt buộc trên từng dòng");
    if (!(line.quantity > 0)) businessError("Số lượng trên từng dòng phải lớn hơn 0");
    if (line.unitCost < 0) businessError("Đơn giá không được âm");
  }
  return lines;
}

async function assertImageRequirement(lines: { itemId: string; imageUrl: string }[]) {
  for (const line of lines) {
    const item = await prisma.inventoryItem.findUnique({ where: { id: line.itemId } });
    if (!item) businessError("Mặt hàng trên chứng từ không tồn tại");
    if (item.requiresImage && !line.imageUrl) {
      businessError(`Mặt hàng ${item.name} yêu cầu phải có hình ảnh khi mua.`);
    }
  }
}

/**
 * Quyền trên mẫu yêu cầu mua hàng. Mẫu có `branchCode = null` là mẫu DÙNG CHUNG mọi cửa hàng
 * nên sửa/xoá nó ảnh hưởng toàn hệ thống — chỉ người có quyền toàn bộ cửa hàng được đụng vào.
 */
function assertTemplateBranchAccess(session: DemoSession, branchCode: string | null) {
  if (branchCode) {
    assertBranchAccess(session, branchCode);
    return;
  }
  if (!session.allowedBranches?.includes("ALL")) {
    businessError("Mẫu dùng chung cho mọi cửa hàng chỉ người quản trị toàn hệ thống mới được tạo/sửa/xoá.");
  }
}

/**
 * Phạm vi KHO trên màn mua hàng (khách 21/10/2026): user được phân kho chỉ thấy mẫu, yêu cầu mua và
 * PO của kho mình; không phân kho (quyền all) thấy hết. Mẫu / PR cũ chưa gắn kho vẫn hiện cho mọi người.
 */
/** Dùng làm `AND: warehouseScope(...)` — không đè OR của bộ lọc cửa hàng. Mảng rỗng = không giới hạn. */
function warehouseScope(session: DemoSession): Array<{ OR: Array<{ warehouseCode: { in: string[] } } | { warehouseCode: null }> }> {
  const allowed = allowedWarehousesOf(session);
  return allowed ? [{ OR: [{ warehouseCode: { in: allowed } }, { warehouseCode: null }] }] : [];
}
/** PO luôn có kho nhận. */
function orderWarehouseScope(session: DemoSession): Array<{ warehouseCode: { in: string[] } }> {
  const allowed = allowedWarehousesOf(session);
  return allowed ? [{ warehouseCode: { in: allowed } }] : [];
}

/**
 * NCC mặc định của mẫu / NCC đề xuất của PR (khách 21/10/2026). Trống = chưa chọn; tên lấy theo danh
 * mục đối tác để không tin tên client gửi. Trả undefined khi body không có trường này (giữ nguyên).
 */
async function resolveSupplier(value: unknown) {
  if (value === undefined) return undefined;
  const supplierCode = cleanText(value);
  if (!supplierCode) return { supplierCode: null, supplierName: null };
  const partner = await prisma.masterDataItem.findFirst({ where: { type: "PARTNER", code: supplierCode }, select: { code: true, name: true } });
  if (!partner) businessError(`Không tìm thấy nhà cung cấp ${supplierCode}.`);
  return { supplierCode: partner.code, supplierName: partner.name };
}

/**
 * NCC theo từng dòng mẫu / PR (khách 23/10/2026: một mẫu lấy hàng nhiều NCC). Trả hàm tra
 * mã → { supplierCode, supplierName } theo danh mục đối tác; mã trống = null (theo NCC của phiếu).
 */
async function lineSupplierResolver(codes: Array<string | null | undefined>) {
  const wanted = [...new Set(codes.map((code) => cleanText(code)).filter(Boolean))];
  const partners = wanted.length === 0 ? [] : await prisma.masterDataItem.findMany({ where: { type: "PARTNER", code: { in: wanted } }, select: { code: true, name: true } });
  const byCode = new Map(partners.map((partner) => [partner.code, partner.name]));
  const missing = wanted.find((code) => !byCode.has(code));
  if (missing) businessError(`Không tìm thấy nhà cung cấp ${missing}.`);
  return (code: string | null | undefined) => {
    const value = cleanText(code);
    return value ? { supplierCode: value, supplierName: byCode.get(value) || value } : { supplierCode: null, supplierName: null };
  };
}

/** Kho của mẫu (trống = mọi kho): thuộc cửa hàng của mẫu và trong phạm vi kho của người lập. */
async function resolveTemplateWarehouse(session: DemoSession, branchCode: string | null, value: unknown) {
  const warehouseCode = cleanText(value);
  if (!warehouseCode) return null;
  const warehouse = await prisma.masterDataItem.findFirst({ where: { type: "WAREHOUSE", code: warehouseCode } });
  if (!warehouse) businessError(`Không tìm thấy kho ${warehouseCode}.`);
  if (branchCode && warehouse.branch && warehouse.branch !== "ALL" && warehouse.branch !== branchCode) businessError(`Kho ${warehouseCode} không thuộc cửa hàng ${branchCode}.`);
  assertWarehouseAccess(session, warehouseCode);
  return warehouseCode;
}

/** Kho của PR: gửi lên → mẫu → kho duy nhất user được phân. Phải thuộc cửa hàng và trong phạm vi của user. */
async function resolveRequestWarehouse(session: DemoSession, branchCode: string, ...candidates: Array<string | null | undefined>) {
  const allowed = allowedWarehousesOf(session);
  const warehouseCode = candidates.map((value) => cleanText(value)).find(Boolean) || (allowed?.length === 1 ? allowed[0] : "");
  if (!warehouseCode) return null;
  const warehouse = await prisma.masterDataItem.findFirst({ where: { type: "WAREHOUSE", code: warehouseCode } });
  if (!warehouse) businessError(`Không tìm thấy kho ${warehouseCode}.`);
  if (warehouse.branch && warehouse.branch !== "ALL" && warehouse.branch !== branchCode) businessError(`Kho ${warehouseCode} không thuộc cửa hàng ${branchCode}.`);
  assertWarehouseAccess(session, warehouseCode);
  return warehouseCode;
}

/** Mặt hàng đưa vào mẫu phải mua được: đang hoạt động và không phải thành phẩm bán tại POS. */
async function assertTemplateItems(itemIds: string[]) {
  for (const itemId of itemIds) {
    const item = await prisma.inventoryItem.findUnique({ where: { id: itemId } });
    if (!item) businessError("Mặt hàng trên mẫu không tồn tại");
    if (item.status !== "ACTIVE") businessError(`Mặt hàng ${item.code} đang ngưng hoạt động, không đưa vào mẫu mua hàng.`);
    if (item.itemType === "FINISHED") businessError(`Mặt hàng ${item.name} là Thành phẩm (FINISHED), không đưa vào mẫu mua hàng.`);
  }
}

/** Ngày áp dụng / kết thúc của mẫu từ body ("" = để trống); kiểm kết thúc không trước áp dụng. */
function templateEffectiveDates(body: Record<string, unknown>) {
  const effectiveFrom = templateDayToDate(cleanText(body.effectiveFrom));
  const effectiveTo = templateDayToDate(cleanText(body.effectiveTo));
  if (cleanText(body.effectiveFrom) && !effectiveFrom) businessError("Ngày áp dụng không hợp lệ");
  if (cleanText(body.effectiveTo) && !effectiveTo) businessError("Ngày kết thúc không hợp lệ");
  if (effectiveFrom && effectiveTo && effectiveTo < effectiveFrom) businessError("Ngày kết thúc phải sau Ngày áp dụng");
  return { effectiveFrom, effectiveTo };
}

/** Mã mẫu yêu cầu mua hàng: MAU-0001, max + 1 (đếm cả bản ghi trong thùng rác). */
async function generatedTemplateCode() {
  const head = "MAU-";
  const rows = await prisma.$queryRaw<Array<{ code: string }>>`SELECT "code" FROM "PurchaseRequestTemplate" WHERE "code" LIKE ${head + "%"}`;
  return head + String(nextSeqFromCodes(rows.map((row) => row.code), head)).padStart(4, "0");
}

type PriceSuggestion = { price: number; source: string; supplierName?: string };

/**
 * Giá đề xuất theo thứ tự ưu tiên: báo giá đang chọn -> báo giá mới nhất -> PO gần nhất
 * -> giá vốn bình quân. Dùng cho cả màn hình (GET) lẫn tạo PR từ mẫu (giá dự kiến tự điền).
 */
async function buildPriceSuggestions(itemIds?: string[]) {
  const itemFilter = itemIds && itemIds.length > 0 ? { itemId: { in: itemIds } } : {};
  const [quoteLines, orderLines, balances] = await Promise.all([
    // Quan hệ lồng không được lọc xoá mềm tự động nên lọc tay qua quote/order.
    prisma.supplierQuoteLine.findMany({
      where: { ...itemFilter, quote: { deletedAt: null } },
      select: { itemId: true, unitCost: true, quote: { select: { isSelected: true, supplierName: true } } },
      orderBy: { quote: { createdAt: "desc" } },
      take: 500,
    }),
    prisma.purchaseOrderLine.findMany({
      where: { ...itemFilter, order: { deletedAt: null } },
      select: { itemId: true, unitCost: true, order: { select: { supplierName: true } } },
      orderBy: { order: { createdAt: "desc" } },
      take: 500,
    }),
    prisma.inventoryBalance.findMany({ where: { ...itemFilter }, select: { itemId: true, averageCost: true } }),
  ]);

  const priceSuggestions: Record<string, PriceSuggestion> = {};
  for (const line of quoteLines) {
    if (line.quote.isSelected && line.unitCost > 0 && !priceSuggestions[line.itemId]) {
      priceSuggestions[line.itemId] = { price: line.unitCost, source: "SELECTED_QUOTE", supplierName: line.quote.supplierName };
    }
  }
  for (const line of quoteLines) {
    if (line.unitCost > 0 && !priceSuggestions[line.itemId]) {
      priceSuggestions[line.itemId] = { price: line.unitCost, source: "QUOTE", supplierName: line.quote.supplierName };
    }
  }
  for (const line of orderLines) {
    if (line.unitCost > 0 && !priceSuggestions[line.itemId]) {
      priceSuggestions[line.itemId] = { price: line.unitCost, source: "ORDER", supplierName: line.order.supplierName };
    }
  }
  for (const balance of balances) {
    if (balance.averageCost > 0 && !priceSuggestions[balance.itemId]) {
      priceSuggestions[balance.itemId] = { price: Math.round(balance.averageCost), source: "AVG_COST" };
    }
  }
  return priceSuggestions;
}

export async function GET(request: Request) {
  try {
    const auth = requireMenuAccess(request, menuHref);
    if (!auth.ok) return auth.response;

    const { searchParams } = new URL(request.url);
    const branchFilter = branchFilterForSession(auth.session, searchParams.get("branchCode") || "ALL");

    // ---- Bảng giá NCC (khách yêu cầu 03/10/2026) ----
    const view = searchParams.get("view");
    // Danh sách yêu cầu mua có lọc (khách yêu cầu 03/10/2026): cửa hàng, phòng ban, trạng thái,
    // khoảng ngày yêu cầu. Lọc ở máy chủ vì payload chung chỉ mang 100 PR mới nhất.
    // Danh sách đơn mua hàng có lọc (khách yêu cầu 03/10/2026): cửa hàng, phòng ban, trạng thái,
    // khoảng ngày đặt, đã gửi NCC hay chưa (có link chia sẻ = đã gửi).
    /**
     * Ô số liệu đầu màn Mua hàng theo cửa hàng đang lọc (khách 27/10/2026). Đếm ở máy chủ trên toàn bộ
     * phiếu — trước đây đếm từ payload chung chỉ có 100 PR / 100 PO mới nhất của mọi cửa hàng.
     */
    if (view === "stats") {
      const [requestCount, orderGroups, pending] = await Promise.all([
        prisma.purchaseRequest.count({ where: { ...branchFilter, AND: warehouseScope(auth.session), deletedAt: null } }),
        prisma.purchaseOrder.groupBy({ by: ["status"], where: { ...branchFilter, AND: orderWarehouseScope(auth.session), deletedAt: null }, _count: { _all: true } }),
        prisma.purchaseRequest.findMany({
          where: { ...branchFilter, AND: warehouseScope(auth.session), status: { in: ["PENDING_APPROVAL", "APPROVED"] } },
          select: { id: true, lines: { select: { id: true } } },
        }),
      ]);
      // PR chờ mua hàng = còn dòng chưa lên PO (kể cả PR mở lại sau khi huỷ một trong các PO).
      let waitingRequests = 0;
      for (const row of pending) if ((await openRequestLines(prisma, row.id, row.lines)).length > 0) waitingRequests += 1;
      const ordersByStatus = Object.fromEntries(orderGroups.map((group) => [group.status, group._count._all]));
      return NextResponse.json({ requests: requestCount, waitingRequests, ordersByStatus });
    }
    if (view === "orders") {
      const dayStart = (value: string | null) => (value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00+07:00`) : null);
      const from = dayStart(searchParams.get("from"));
      const toStart = dayStart(searchParams.get("to"));
      const toExclusive = toStart ? new Date(toStart.getTime() + 86_400_000) : null;
      const status = cleanText(searchParams.get("status")).toUpperCase();
      const sent = cleanText(searchParams.get("sent")).toUpperCase();
      const departmentCode = cleanText(searchParams.get("departmentCode"));
      const orders = await prisma.purchaseOrder.findMany({
        where: {
          ...branchFilter,
          AND: orderWarehouseScope(auth.session),
          ...(departmentCode && departmentCode !== "ALL" ? (departmentCode === "NONE" ? { departmentCode: null } : { departmentCode }) : {}),
          // "Đã nhận hàng" = Hoàn tất (kể cả đóng thiếu) + Nhận một phần (khách 27/10/2026).
          ...(status === "RECEIVED" ? { status: { in: ["COMPLETED", "PARTIALLY_RECEIVED"] } } : status && status !== "ALL" ? { status } : {}),
          ...(sent === "YES" ? { shareToken: { not: null } } : sent === "NO" ? { shareToken: null } : {}),
          ...(from || toExclusive ? { orderDate: { ...(from ? { gte: from } : {}), ...(toExclusive ? { lt: toExclusive } : {}) } } : {}),
        },
        include: { lines: { include: { item: true } }, payable: true, request: true },
        orderBy: { orderDate: "desc" },
        take: 2000,
      });
      // Phiếu nhập NM của từng PO (lần nhận còn hiệu lực + phiếu cũ trước bảng lần nhận) — thẻ PO hiện
      // mã phiếu bấm được (khách 27/10/2026); phiếu gộp nhiều PO hiện ở mọi PO trên phiếu.
      const orderIds = orders.map((row) => row.id);
      const receipts = await prisma.purchaseOrderReceipt.findMany({ where: { orderId: { in: orderIds }, status: "ACTIVE", stockTransactionId: { not: null } }, select: { orderId: true, stockTransactionId: true } });
      const receiptDocs = await prisma.inventoryTransaction.findMany({
        where: { transactionType: "NHAP_MUA", OR: [{ id: { in: receipts.map((row) => row.stockTransactionId as string) } }, { referenceType: "PURCHASE_ORDER", referenceId: { in: orderIds } }] },
        select: { id: true, code: true, referenceId: true },
        orderBy: { transactionDate: "asc" },
      });
      const codesByOrder = new Map<string, string[]>();
      const addCode = (orderId: string | null, docCode: string) => {
        if (!orderId) return;
        const list = codesByOrder.get(orderId) || [];
        if (!list.includes(docCode)) list.push(docCode);
        codesByOrder.set(orderId, list);
      };
      for (const doc of receiptDocs) {
        addCode(doc.referenceId, doc.code);
        for (const row of receipts) if (row.stockTransactionId === doc.id) addCode(row.orderId, doc.code);
      }
      return NextResponse.json({ orders: orders.map((row) => ({ ...row, receiptCodes: codesByOrder.get(row.id) || [] })), truncated: orders.length >= 2000 });
    }
    if (view === "requests") {
      const parseDay = (value: string | null, endOfDay: boolean) => {
        if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
        const start = new Date(`${value}T00:00:00+07:00`);
        return endOfDay ? new Date(start.getTime() + 86_400_000) : start;
      };
      const from = parseDay(searchParams.get("from"), false);
      const toExclusive = parseDay(searchParams.get("to"), true);
      const statusGroups: Record<string, string[]> = {
        WAITING: ["APPROVED", "PENDING_APPROVAL"],
        PENDING: ["PENDING_APPROVAL", "APPROVED"],
        ORDERED: ["ORDERED"],
        COMPLETED: ["COMPLETED"],
        REJECTED: ["REJECTED"],
        CANCELLED: ["CANCELLED"],
        DRAFT: ["DRAFT"],
      };
      const statuses = statusGroups[cleanText(searchParams.get("status")).toUpperCase()];
      const departmentCode = cleanText(searchParams.get("departmentCode"));
      const requests = await prisma.purchaseRequest.findMany({
        where: {
          ...branchFilter,
          AND: warehouseScope(auth.session),
          ...(departmentCode && departmentCode !== "ALL" ? (departmentCode === "NONE" ? { departmentCode: null } : { departmentCode }) : {}),
          ...(statuses ? { status: { in: statuses } } : {}),
          ...(from || toExclusive ? { requestDate: { ...(from ? { gte: from } : {}), ...(toExclusive ? { lt: toExclusive } : {}) } } : {}),
        },
        include: {
          lines: { include: { item: true } },
          quotes: { where: { deletedAt: null }, include: { lines: { include: { item: true } } }, orderBy: { totalAmount: "asc" } },
          // Cả PO đã huỷ: thẻ PR liệt kê đủ PO đã lên (khách 27/10/2026); khoá sửa chỉ tính PO còn hiệu lực.
          orders: { where: { deletedAt: null }, select: { id: true, code: true, status: true, closedAt: true, lines: { select: { requestLineId: true } } }, orderBy: { code: "asc" } },
        },
        orderBy: { requestDate: "desc" },
        take: 2000,
      });
      return NextResponse.json({ requests, truncated: requests.length >= 2000 });
    }
    if (view === "price-lists") {
      return NextResponse.json({ priceLists: (await loadPriceLists()).filter((list) => branchInScopeOrShared(auth.session, list.branchCode)) });
    }
    // Giá đang hiệu lực của một NCC tại một ngày — form báo giá tự điền đơn giá + thuế suất.
    if (view === "active-prices") {
      const day = cleanText(searchParams.get("day")) || new Date().toISOString().slice(0, 10);
      const prices = await loadActivePrices({ day, branchCode: requestedBranch(auth.session, cleanText(searchParams.get("branchCode"))), supplierCode: cleanText(searchParams.get("supplierCode")) || null });
      return NextResponse.json({ prices: [...prices.values()] });
    }
    /**
     * Giá gợi ý khi nhận hàng từ PO (khách 21/10/2026): dòng PO có giá → giá PO; chưa có → Bảng giá
     * đang hiệu lực của chính NCC trên PO (theo ngày nhận, cửa hàng). Trả theo ĐVT đặt; người nhập
     * kho vẫn sửa được.
     */
    if (view === "receive-prices") {
      const order = await prisma.purchaseOrder.findUnique({ where: { id: cleanText(searchParams.get("orderId")) }, include: { lines: { include: { item: true } } } });
      if (!order) businessError("Không tìm thấy PO");
      assertBranchAccess(auth.session, order.branchCode);
      assertWarehouseAccess(auth.session, order.warehouseCode);
      const day = cleanText(searchParams.get("day")) || vnDay(new Date());
      // Khoá của loadActivePrices là "NCC|itemId" — đổi sang itemId (đã lọc đúng NCC của PO).
      const listed = new Map(order.lines.some((line) => !(line.unitCost > 0))
        ? [...(await loadActivePrices({ day, branchCode: order.branchCode, supplierCode: order.supplierCode })).values()].map((price) => [price.itemId, price] as const)
        : []);
      const prices: Record<string, { price: number; source: string }> = {};
      for (const line of order.lines) {
        if (line.unitCost > 0) {
          prices[line.id] = { price: toPurchasePrice(line.unitCost, line), source: "PO" };
          continue;
        }
        const price = listed.get(line.itemId);
        if (!price) continue;
        prices[line.id] = {
          price: price.unitCode === purchaseLineUnit(line) ? price.unitPrice : Math.round(toPurchasePrice(price.stockUnitPrice, line) * 100) / 100,
          source: `Bảng giá ${price.priceListCode}`,
        };
      }
      return NextResponse.json({ prices });
    }
    // Phiếu nhập mua trong tháng lệch bảng giá.
    if (view === "price-deviations") {
      const month = cleanText(searchParams.get("month"));
      if (!/^\d{4}-\d{2}$/.test(month)) businessError("Chọn tháng cần đối chiếu");
      const scoped = branchFilterForSession(auth.session, cleanText(searchParams.get("branchCode")) || "ALL") as { branchCode?: string | { in: string[] } };
      const branchCodes = !scoped.branchCode ? null : typeof scoped.branchCode === "string" ? [scoped.branchCode] : scoped.branchCode.in;
      return NextResponse.json(await findPriceDeviations({ month, supplierCode: cleanText(searchParams.get("supplierCode")) || null, branchCodes }));
    }

    const [items, requests, orders, departments, itemGroups, warehouses, assetGroups, templates, suppliers, priceSuggestions] = await Promise.all([
      // Thành phẩm (FINISHED) bán tại POS, không mua vào nên không đưa vào danh sách chọn của PR/PO.
      prisma.inventoryItem.findMany({ where: { status: "ACTIVE", itemType: { not: "FINISHED" } }, include: { unitConversions: { where: { deletedAt: null } } }, orderBy: { name: "asc" } }),
      prisma.purchaseRequest.findMany({
        where: { ...branchFilter, AND: warehouseScope(auth.session) },
        include: {
          lines: { include: { item: true } },
          quotes: { where: { deletedAt: null }, include: { lines: { include: { item: true } } }, orderBy: { totalAmount: "asc" } },
        },
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
      prisma.purchaseOrder.findMany({
        where: { ...branchFilter, AND: orderWarehouseScope(auth.session) },
        include: { lines: { include: { item: true } }, payable: true, request: true },
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
      prisma.masterDataItem.findMany({
        where: { type: "DEPARTMENT", status: "ACTIVE", ...masterBranchWhere(auth.session) },
        orderBy: [{ branch: "asc" }, { name: "asc" }],
      }),
      prisma.masterDataItem.findMany({
        where: { type: "INVENTORY_ITEM_GROUP", status: "ACTIVE" },
        orderBy: { name: "asc" },
      }),
      prisma.masterDataItem.findMany({
        where: { type: "WAREHOUSE", status: "ACTIVE", ...masterBranchWhere(auth.session) },
        orderBy: [{ branch: "asc" }, { name: "asc" }],
      }),
      // Nhóm tài sản: form nhận hàng phải cho chọn nhóm cho dòng Tài sản/CCDC.
      prisma.masterDataItem.findMany({
        where: { type: "ASSET_GROUP", status: "ACTIVE" },
        orderBy: { name: "asc" },
      }),
      // Mẫu yêu cầu mua hàng: kèm dòng hàng + ĐVT quy đổi để màn "Đặt theo mẫu" hiển thị đúng ĐVT.
      // Chỉ trả mẫu dùng chung + mẫu của cửa hàng người dùng được phép: mẫu riêng của cửa hàng
      // khác vừa lộ danh mục hàng vừa là ngõ cụt (bấm đặt là bị chặn quyền).
      prisma.purchaseRequestTemplate.findMany({
        where: {
          status: "ACTIVE",
          AND: [
            "branchCode" in branchFilter ? { OR: [{ branchCode: null }, branchFilter] } : {},
            // User phân kho chỉ thấy mẫu của kho mình (mẫu chưa gắn kho vẫn hiện).
            ...warehouseScope(auth.session),
          ],
        },
        include: {
          lines: {
            include: { item: { include: { unitConversions: { where: { deletedAt: null }, orderBy: { conversionRate: "desc" } } } } },
            orderBy: { sortOrder: "asc" },
          },
        },
        orderBy: { name: "asc" },
      }),
      // Nhà cung cấp từ danh mục đối tác — thay cho danh sách NCC hard-code cũ trên form báo giá.
      prisma.masterDataItem.findMany({
        where: {
          type: "PARTNER",
          status: "ACTIVE",
          OR: [
            { partnerType: { in: ["SUPPLIER", "BOTH"] } },
            { partnerGroup: { in: ["SUPPLIER", "BOTH"] } },
            { group: { in: ["SUPPLIER", "BOTH"] } },
          ],
        },
        orderBy: { name: "asc" },
      }),
      buildPriceSuggestions(),
    ]);

    return NextResponse.json(scopePayloadByTab(auth.session, menuHref, { items, requests, orders, departments, itemGroups, warehouses: scopeWarehouses(auth.session, warehouses), assetGroups, templates, suppliers, priceSuggestions }));
  } catch (error) {
    const result = apiError(error);
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}

export async function POST(request: Request) {
  try {
    const auth = requireMenuAction(request, menuHref, "create");
    if (!auth.ok) return auth.response;
    const body = await request.json();
    const action = cleanText(body.action) || "CREATE_REQUEST";

    if (action === "CREATE_REQUEST") {
      const lines = await withPurchaseUnits(validLines(body.lines));
      const branchCode = cleanText(body.branchCode);
      const departmentCode = cleanText(body.departmentCode) || cleanText(body.department) || null;
      const reason = cleanText(body.reason);
      if (!branchCode || !reason || lines.length === 0) businessError("Cần chi nhánh, lý do và ít nhất một mặt hàng");
      assertBranchAccess(auth.session, branchCode);

      // Validate requiresImage cho từng dòng; chặn thành phẩm (FINISHED) vì không thuộc luồng mua hàng.
      for (const line of lines) {
        const item = await prisma.inventoryItem.findUnique({ where: { id: line.itemId } });
        if (item?.itemType === "FINISHED") {
          businessError(`Mặt hàng ${item.name} là Thành phẩm (FINISHED) bán tại POS, không đưa vào yêu cầu mua.`);
        }
        if (item?.requiresImage && !line.imageUrl) {
          businessError(`Mặt hàng ${item.name} yêu cầu phải có hình ảnh khi mua.`);
        }
      }

      // Mã và trạng thái do MÁY CHỦ quyết định. Nhận từ client thì người chỉ có quyền tạo có thể
      // gửi kèm status/code tuỳ ý để nhảy cóc trạng thái hoặc phá dãy mã chứng từ.
      const warehouseCode = await resolveRequestWarehouse(auth.session, branchCode, body.warehouseCode);
      const supplier = await resolveSupplier(body.supplierCode);
      const lineSupplier = await lineSupplierResolver(lines.map((line) => line.supplierCode));
      const code = await generatedCode("PR", "PurchaseRequest", branchCode);
      if (await findDeletedByUnique("PurchaseRequest", { code })) {
        businessError(duplicatedInTrashMessage(code, "Đề nghị mua hàng"));
      }
      const result = await prisma.purchaseRequest.create({
        data: {
          code,
          branchCode,
          departmentCode,
          warehouseCode,
          ...supplier,
          requestedBy: auth.session.name,
          requestDate: toDate(body.requestDate),
          neededDate: body.neededDate ? toDate(body.neededDate) : null,
          reason,
          // Thu mua duyệt PR mới lên PO (khách 21/10/2026, đảo luật bỏ duyệt 26/08).
          status: "PENDING_APPROVAL",
          note: cleanText(body.note) || null,
          lines: {
            create: lines.map((line) => ({
              itemId: line.itemId,
              quantity: line.quantity,
              estimatedUnitCost: line.unitCost,
              unitCode: line.unitCode,
              conversionRate: line.conversionRate,
              ...lineSupplier(line.supplierCode),
              imageUrl: line.imageUrl || null,
              note: line.note || null,
            })),
          },
        },
        include: { lines: { include: { item: true } } },
      });
      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "CREATE_REQUEST", entityType: "PurchaseRequest", entityId: result.id, entityCode: result.code, branchCode, metadata: { departmentCode, lines: result.lines.length } });
      // Báo người duyệt (khách 27/11/2026) — lỗi gửi chỉ ghi log, không chặn tạo PR.
      await notifyPurchaseRequestPending(result, auth.session, request);
      return NextResponse.json(result, { status: 201 });
    }

    if (action === "ADD_QUOTE") {
      const requestId = cleanText(body.requestId);
      const supplierCode = cleanText(body.supplierCode);
      const supplierName = cleanText(body.supplierName);
      const lines = await withPurchaseUnits(validLines(body.lines));
      if (!requestId || !supplierCode || !supplierName || lines.length === 0) businessError("Báo giá thiếu PR, nhà cung cấp hoặc dòng hàng");

      const pr = await prisma.purchaseRequest.findUnique({ where: { id: requestId } });
      if (!pr) businessError("Không tìm thấy yêu cầu mua hàng");
      assertBranchAccess(auth.session, pr.branchCode);
      // Mỗi NCC chỉ một báo giá trên một PR. Không chặn ở đây thì ràng buộc unique của database
      // ném lỗi thô và người dùng nhận "Internal Server Error" không hiểu vì sao.
      const existingQuote = await prisma.supplierQuote.findFirst({ where: { requestId, supplierCode } });
      if (existingQuote) {
        businessError(`${supplierName} đã có báo giá trên ${pr.code}. Hãy sửa báo giá đó thay vì thêm mới.`);
      }
      if (await findDeletedByUnique("SupplierQuote", { requestId, supplierCode })) {
        businessError(duplicatedInTrashMessage(supplierCode, `Báo giá của ${supplierName} trên ${pr.code}`));
      }
      const totalAmount = lines.reduce((sum, line) => sum + line.quantity * line.unitCost, 0);
      const vatRates = quoteVatRates(body.lines);
      const result = await prisma.supplierQuote.create({
        data: {
          requestId,
          supplierCode,
          supplierName,
          deliveryDays: toNumber(body.deliveryDays) || null,
          paymentTerms: cleanText(body.paymentTerms) || null,
          totalAmount,
          note: cleanText(body.note) || null,
          lines: {
            create: lines.map((line) => ({
              itemId: line.itemId,
              quantity: line.quantity,
              unitCost: line.unitCost,
              totalCost: line.quantity * line.unitCost,
              vatRate: vatRates.get(line.itemId) ?? null,
              unitCode: line.unitCode,
              conversionRate: line.conversionRate,
            })),
          },
        },
        include: { lines: { include: { item: true } } },
      });
      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "ADD_QUOTE", entityType: "SupplierQuote", entityId: result.id, entityCode: result.supplierCode, branchCode: pr.branchCode, metadata: { requestId, supplierName, totalAmount } });
      return NextResponse.json(result, { status: 201 });
    }

    if (action === "CREATE_ORDER") {
      const requestId = cleanText(body.requestId) || null;
      const lines = await withPurchaseUnits(validLines(body.lines));
      const supplierCode = cleanText(body.supplierCode);
      const supplierName = cleanText(body.supplierName);
      const branchCode = cleanText(body.branchCode);
      const bodyDepartmentCode = cleanText(body.departmentCode) || cleanText(body.department) || null;
      const warehouseCode = cleanText(body.warehouseCode);
      if (!supplierCode || !supplierName || !branchCode || !warehouseCode || lines.length === 0) {
        businessError("PO thiếu nhà cung cấp, chi nhánh, kho nhận hoặc dòng hàng");
      }
      assertBranchAccess(auth.session, branchCode);

      // Validate that the warehouse belongs to the branch
      const warehouse = await prisma.masterDataItem.findFirst({
        where: { type: "WAREHOUSE", code: warehouseCode, branch: branchCode }
      });
      if (!warehouse) {
        businessError(`Kho ${warehouseCode} không thuộc chi nhánh ${branchCode}.`);
      }

      const sourceLines = requestId
        ? await prisma.purchaseRequestLine.findMany({ where: { requestId }, include: { item: true } })
        : [];
      const normalizedLines = await Promise.all(lines.map(async (line) => {
        const sourceLine = sourceLines.find((item) => item.itemId === line.itemId);
        const item = sourceLine?.item || await prisma.inventoryItem.findUnique({ where: { id: line.itemId } });
        if (!item) businessError("Mặt hàng trên PO không tồn tại");
        if (item.itemType === "FINISHED") {
          businessError(`Mặt hàng ${item.name} là Thành phẩm (FINISHED) bán tại POS, không đưa vào đơn mua hàng.`);
        }
        const imageUrl = line.imageUrl || sourceLine?.imageUrl || "";
        if (item.requiresImage && !imageUrl) {
          businessError(`Mặt hàng ${item.name} yêu cầu phải có hình ảnh khi tạo đơn mua hàng.`);
        }
        return { ...line, imageUrl };
      }));

      if (requestId) {
        // Lên PO từ PR = duyệt PR (khách 21/10/2026) — chỉ người có quyền duyệt (thu mua).
        if (!canPerformMenuAction(auth.session, menuHref, "approve")) businessError("Lên PO từ yêu cầu mua cần quyền duyệt của thu mua.");
        const source = await prisma.purchaseRequest.findUnique({ where: { id: requestId } });
        if (!source) businessError("Không tìm thấy yêu cầu mua hàng nguồn");
        // Phải có quyền trên chính chi nhánh của PR nguồn, và PO không được đặt hộ chi nhánh khác:
        // thiếu hai chốt này thì người ở cửa hàng A lập PO từ PR của cửa hàng B và khoá cứng PR đó.
        assertBranchAccess(auth.session, source.branchCode);
        if (source.branchCode !== branchCode) {
          businessError(`Yêu cầu mua ${source.code} thuộc cửa hàng ${source.branchCode}, không lập được đơn mua hàng cho ${branchCode}.`);
        }
        if (!quotableRequestStatuses.includes(source.status)) {
          businessError(`Yêu cầu mua ${source.code} đang ở trạng thái ${source.status} nên không lập được đơn mua hàng.`);
        }
      }
      const sourceRequest = requestId ? await prisma.purchaseRequest.findUnique({ where: { id: requestId } }) : null;
      const departmentCode = bodyDepartmentCode || sourceRequest?.departmentCode || null;
      // Mã do máy chủ cấp, không nhận từ client (xem chú thích ở CREATE_REQUEST).
      const code = await generatedCode("PO", "PurchaseOrder", branchCode);
      if (await findDeletedByUnique("PurchaseOrder", { code })) {
        businessError(duplicatedInTrashMessage(code, "Đơn mua hàng"));
      }
      const totalAmount = lines.reduce((sum, line) => sum + line.quantity * line.unitCost, 0);
      const result = await prisma.$transaction(async (tx) => {
        const order = await tx.purchaseOrder.create({
          data: {
            code,
            requestId,
            supplierCode,
            supplierName,
            branchCode,
            departmentCode,
            warehouseCode,
            expectedDate: body.expectedDate ? toDate(body.expectedDate) : null,
            totalAmount,
            // Luôn ra bản nháp — duyệt PO là quyền riêng, không cho client tự đặt "APPROVED"
            // rồi gửi thẳng cho nhà cung cấp.
            status: "DRAFT",
            createdBy: auth.session.name,
            note: cleanText(body.note) || null,
            lines: {
              create: normalizedLines.map((line) => ({
                itemId: line.itemId,
                orderedQuantity: line.quantity,
                unitCost: line.unitCost,
                totalCost: line.quantity * line.unitCost,
                unitCode: line.unitCode,
                conversionRate: line.conversionRate,
                imageUrl: line.imageUrl || null,
                requestLineId: sourceLines.find((item) => item.itemId === line.itemId)?.id || null,
              })),
            },
          },
          include: { lines: { include: { item: true } } },
        });
        if (requestId) await tx.purchaseRequest.update({ where: { id: requestId }, data: { status: "ORDERED" } });
        return order;
      });
      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "CREATE_ORDER", entityType: "PurchaseOrder", entityId: result.id, entityCode: result.code, branchCode, metadata: { requestId, supplierCode, supplierName, departmentCode, warehouseCode, totalAmount } });
      if (requestId) await resolveEntityNotifications("PurchaseRequest", requestId);
      return NextResponse.json(result, { status: 201 });
    }

    // ---- Bảng giá NCC ----
    if (action === "SAVE_PRICE_LIST") {
      const supplierCode = cleanText(body.supplierCode).toUpperCase();
      const branchCode = cleanText(body.branchCode).toUpperCase() || null;
      const from = cleanText(body.from);
      const to = cleanText(body.to) || null;
      if (!supplierCode || !/^\d{4}-\d{2}-\d{2}$/.test(from)) businessError("Bảng giá cần nhà cung cấp và ngày bắt đầu áp dụng");
      assertPriceListBranch(auth.session, branchCode);
      const supplier = await prisma.masterDataItem.findFirst({ where: { type: "PARTNER", code: { equals: supplierCode, mode: "insensitive" } }, select: { code: true, name: true } });
      if (!supplier) businessError(`Không tìm thấy nhà cung cấp ${supplierCode}`);
      const rawLines = Array.isArray(body.lines) ? (body.lines as Array<Record<string, unknown>>) : [];
      const items = await prisma.inventoryItem.findMany({
        where: { id: { in: rawLines.map((line) => cleanText(line.itemId)).filter(Boolean) } },
        include: { unitConversions: { where: { deletedAt: null } } },
      });
      const itemById = new Map(items.map((item) => [item.id, item]));
      const lines = rawLines.filter((line) => cleanText(line.itemId)).map((line, index) => {
        const item = itemById.get(cleanText(line.itemId));
        if (!item) businessError(`Dòng ${index + 1}: mặt hàng không tồn tại`);
        const unitCode = (cleanText(line.unitCode) || item.unit).toUpperCase();
        const conversion = unitCode === item.unit.toUpperCase() ? null : item.unitConversions.find((candidate) => candidate.unitCode.toUpperCase() === unitCode);
        if (unitCode !== item.unit.toUpperCase() && !conversion) businessError(`Dòng ${index + 1}: ${item.code} chưa khai ĐVT ${unitCode}`);
        const unitPrice = toNumber(line.unitPrice);
        if (!(unitPrice >= 0)) businessError(`Dòng ${index + 1}: đơn giá không hợp lệ`);
        const vat = parseVatRate(line.vatRate);
        if (!vat.ok) businessError(`Dòng ${index + 1}: thuế suất không hợp lệ`);
        return { itemId: item.id, unitCode, conversionRate: conversion?.conversionRate || 1, unitPrice, vatRate: vat.rate, note: cleanText(line.note) || null };
      });
      const duplicate = lines.find((line, index) => lines.findIndex((other) => other.itemId === line.itemId && other.unitCode === line.unitCode) !== index);
      if (duplicate) businessError(`Mặt hàng ${itemById.get(duplicate.itemId)?.code} (${duplicate.unitCode}) bị lặp trong bảng giá`);
      const saved = await savePriceList({
        id: cleanText(body.id) || null,
        supplierCode: supplier.code,
        supplierName: supplier.name,
        branchCode,
        from,
        to,
        note: cleanText(body.note) || null,
        lines,
      }, auth.session.name);
      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "SAVE_PRICE_LIST", entityType: "SupplierPriceList", entityId: saved.id, entityCode: saved.code, branchCode: branchCode || "ALL", metadata: { supplierCode, from, to, lines: lines.length } });
      return NextResponse.json(saved, { status: 201 });
    }

    // Import Excel: commit=false chỉ kiểm tra (xem trước), commit=true ghi khi không còn lỗi.
    if (action === "IMPORT_PRICE_LISTS") {
      const rows = Array.isArray(body.rows) ? (body.rows as Array<Record<string, unknown>>) : [];
      if (rows.length === 0) businessError("File không có dòng dữ liệu");
      if (rows.length > 20000) businessError("File quá lớn (tối đa 20.000 dòng)");
      const [suppliers, items, branches] = await Promise.all([
        prisma.masterDataItem.findMany({ where: { type: "PARTNER" }, select: { code: true, name: true } }),
        prisma.inventoryItem.findMany({ select: { id: true, code: true, name: true, unit: true, unitConversions: { where: { deletedAt: null }, select: { unitCode: true, conversionRate: true } } } }),
        prisma.masterDataItem.findMany({ where: { type: "BRANCH" }, select: { code: true } }),
      ]);
      const result = buildPriceImport(rows, {
        suppliers: new Map(suppliers.map((row) => [row.code.toUpperCase(), row.name])),
        items: new Map(items.map((item) => [item.code.toUpperCase(), item as PriceImportItem])),
        branches: new Set(branches.map((row) => row.code.toUpperCase())),
      });
      for (const group of result.groups) {
        try {
          assertPriceListBranch(auth.session, group.branchCode);
        } catch (error) {
          result.errors.push({ row: group.lines[0]?.row || 0, message: error instanceof Error ? error.message.replace(/^BUSINESS:/, "") : String(error) });
        }
      }
      const summary = result.groups.map((group) => ({ supplierCode: group.supplierCode, supplierName: group.supplierName, branchCode: group.branchCode, from: group.from, to: group.to, lineCount: group.lines.length }));
      if (!body.commit || result.errors.length > 0) {
        return NextResponse.json({ committed: false, groups: summary, errors: result.errors.sort((a, b) => a.row - b.row).slice(0, 500), errorCount: result.errors.length });
      }
      const saved = [];
      for (const group of result.groups) {
        saved.push(await savePriceList({ ...group, source: "IMPORT", lines: group.lines }, auth.session.name));
      }
      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "IMPORT_PRICE_LISTS", entityType: "SupplierPriceList", entityId: saved[0]?.id || "", entityCode: saved.map((row) => row.code).join(", ").slice(0, 180), branchCode: "ALL", metadata: { groups: saved.length, rows: rows.length } });
      return NextResponse.json({ committed: true, groups: summary, codes: saved.map((row) => row.code), errors: [], errorCount: 0 });
    }

    // Import mẫu đặt hàng từ Excel (khách yêu cầu 03/10/2026): commit=false chỉ xem trước.
    if (action === "IMPORT_TEMPLATES") {
      const rows = Array.isArray(body.rows) ? (body.rows as Array<Record<string, unknown>>) : [];
      if (rows.length === 0) businessError("File không có dòng dữ liệu");
      if (rows.length > 20000) businessError("File quá lớn (tối đa 20.000 dòng)");
      const [items, branches, departments, templates] = await Promise.all([
        prisma.inventoryItem.findMany({ select: { id: true, code: true, name: true, unit: true, status: true, itemType: true, unitConversions: { where: { deletedAt: null }, select: { unitCode: true } } } }),
        prisma.masterDataItem.findMany({ where: { type: "BRANCH" }, select: { code: true } }),
        prisma.masterDataItem.findMany({ where: { type: "DEPARTMENT" }, select: { code: true } }),
        prisma.purchaseRequestTemplate.findMany({ select: { id: true, code: true, name: true, branchCode: true, warehouseCode: true } }),
      ]);
      const result = buildTemplateImport(rows, {
        items: new Map(items.map((item) => [item.code.toUpperCase(), item as TemplateImportItem])),
        branches: new Set(branches.map((row) => row.code.toUpperCase())),
        departments: new Set(departments.map((row) => row.code.toUpperCase())),
        templates: new Map(templates.map((row) => [row.code.toUpperCase(), row.name])),
      });
      const fold = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
      // Mẫu mới trùng tên + cửa hàng với mẫu đang có thì ghi đè mẫu đó, không đẻ mẫu trùng.
      const resolved = result.groups.map((group) => {
        const existing = group.code
          ? templates.find((row) => row.code.toUpperCase() === group.code)
          : templates.find((row) => fold(row.name) === fold(group.name) && (row.branchCode || null) === group.branchCode);
        return { group, existing: existing || null };
      });
      for (const { group, existing } of resolved) {
        try {
          if (existing) assertTemplateBranchAccess(auth.session, existing.branchCode);
          assertTemplateBranchAccess(auth.session, group.branchCode);
        } catch (error) {
          result.errors.push({ row: group.lines[0]?.row || 0, message: error instanceof Error ? error.message.replace(/^BUSINESS:/, "") : String(error) });
        }
      }
      // Kho nhận: mẫu mới bắt buộc ghi cột Kho; kho phải thuộc cửa hàng của mẫu và trong phạm vi kho của người import.
      for (const { group, existing } of resolved) {
        const row = group.lines[0]?.row || 0;
        if (!group.warehouseCode && !existing?.warehouseCode) {
          result.errors.push({ row, message: `Mẫu "${group.name}" chưa ghi cột Kho (mã kho nhận hàng)` });
          continue;
        }
        if (group.warehouseCode) {
          try {
            await resolveTemplateWarehouse(auth.session, group.branchCode, group.warehouseCode);
          } catch (error) {
            result.errors.push({ row, message: error instanceof Error ? error.message.replace(/^BUSINESS:/, "") : String(error) });
          }
        }
      }
      // Mã NCC từng dòng phải có trong danh mục đối tác.
      const importSupplierCodes = [...new Set(result.groups.flatMap((group) => group.lines.map((line) => line.supplierCode)).filter((code): code is string => Boolean(code)))];
      const knownSuppliers = new Map((importSupplierCodes.length === 0 ? [] : await prisma.masterDataItem.findMany({ where: { type: "PARTNER", code: { in: importSupplierCodes } }, select: { code: true, name: true } })).map((row) => [row.code.toUpperCase(), row]));
      for (const group of result.groups) {
        for (const line of group.lines) {
          if (line.supplierCode && !knownSuppliers.has(line.supplierCode)) result.errors.push({ row: line.row, message: `Mã NCC ${line.supplierCode} không có trong danh mục Đối tác` });
        }
      }
      const summary = resolved.map(({ group, existing }) => ({ code: existing?.code || null, name: group.name, branchCode: group.branchCode, departmentCode: group.departmentCode, from: group.from, to: group.to, lineCount: group.lines.length }));
      if (!body.commit || result.errors.length > 0) {
        return NextResponse.json({ committed: false, groups: summary, errors: result.errors.sort((a, b) => a.row - b.row).slice(0, 500), errorCount: result.errors.length });
      }
      const codes: string[] = [];
      for (const { group, existing } of resolved) {
        const data = {
          name: group.name,
          branchCode: group.branchCode,
          departmentCode: group.departmentCode,
          ...(group.warehouseCode ? { warehouseCode: group.warehouseCode } : {}),
          effectiveFrom: templateDayToDate(group.from),
          effectiveTo: templateDayToDate(group.to),
        };
        const lineData = group.lines.map((line, index) => {
          const supplier = line.supplierCode ? knownSuppliers.get(line.supplierCode) : null;
          return { itemId: line.itemId, unitCode: line.unitCode, supplierCode: supplier?.code || null, supplierName: supplier?.name || null, sortOrder: index, note: line.note };
        });
        if (existing) {
          await prisma.$transaction(async (tx) => {
            await tx.purchaseRequestTemplateLine.deleteMany({ where: { templateId: existing.id } });
            await tx.purchaseRequestTemplate.update({ where: { id: existing.id }, data: { ...data, lines: { create: lineData } } });
          });
          codes.push(existing.code);
        } else {
          const created = await prisma.purchaseRequestTemplate.create({
            data: { ...data, code: await generatedTemplateCode(), createdBy: auth.session.name, lines: { create: lineData } },
          });
          codes.push(created.code);
        }
      }
      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "IMPORT_TEMPLATES", entityType: "PurchaseRequestTemplate", entityId: "", entityCode: codes.join(", ").slice(0, 180), branchCode: "ALL", metadata: { templates: codes.length, rows: rows.length } });
      return NextResponse.json({ committed: true, groups: summary, codes, errors: [], errorCount: 0 });
    }

    if (action === "CREATE_TEMPLATE") {
      const name = cleanText(body.name);
      const rawLines = Array.isArray(body.lines) ? (body.lines as Array<{ itemId?: unknown; unitCode?: unknown; note?: unknown; supplierCode?: unknown }>) : [];
      const lines = rawLines
        .map((line) => ({ itemId: cleanText(line.itemId), unitCode: cleanText(line.unitCode) || null, note: cleanText(line.note) || null, supplierCode: cleanText(line.supplierCode) || null }))
        .filter((line) => line.itemId);
      if (!name || lines.length === 0) businessError("Mẫu cần tên và ít nhất một mặt hàng");
      await assertTemplateItems(lines.map((line) => line.itemId));
      const branchCode = cleanText(body.branchCode) || null;
      assertTemplateBranchAccess(auth.session, branchCode);
      const warehouseCode = await resolveTemplateWarehouse(auth.session, branchCode, body.warehouseCode);
      // Mẫu bắt buộc có kho nhận (khách 24/10/2026).
      if (!warehouseCode) businessError("Chọn kho nhận hàng cho mẫu.");
      const supplier = await resolveSupplier(body.supplierCode);
      const lineSupplier = await lineSupplierResolver(lines.map((line) => line.supplierCode));
      const result = await prisma.purchaseRequestTemplate.create({
        data: {
          code: await generatedTemplateCode(),
          name,
          branchCode,
          warehouseCode,
          ...supplier,
          departmentCode: cleanText(body.departmentCode) || null,
          ...templateEffectiveDates(body),
          note: cleanText(body.note) || null,
          createdBy: auth.session.name,
          lines: { create: lines.map((line, index) => ({ itemId: line.itemId, unitCode: line.unitCode, ...lineSupplier(line.supplierCode), sortOrder: index, note: line.note })) },
        },
        include: { lines: { include: { item: true } }, },
      });
      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "CREATE_TEMPLATE", entityType: "PurchaseRequestTemplate", entityId: result.id, entityCode: result.code, branchCode, metadata: { name, lines: result.lines.length } });
      return NextResponse.json(result, { status: 201 });
    }

    if (action === "CREATE_REQUEST_FROM_TEMPLATE") {
      const templateId = cleanText(body.templateId);
      const branchCode = cleanText(body.branchCode);
      if (!templateId || !branchCode) businessError("Thiếu mẫu hoặc cửa hàng đặt hàng");
      assertBranchAccess(auth.session, branchCode);

      const template = await prisma.purchaseRequestTemplate.findUnique({
        where: { id: templateId },
        include: { lines: { include: { item: { include: { unitConversions: { where: { deletedAt: null } } } } }, orderBy: { sortOrder: "asc" } } },
      });
      if (!template) businessError("Không tìm thấy mẫu yêu cầu mua hàng");
      if (template.status !== "ACTIVE") businessError(`Mẫu ${template.name} đang ngưng sử dụng`);
      // Ngày áp dụng / kết thúc của mẫu tính theo ngày đặt (hôm nay, giờ VN).
      const windowStatus = templateWindowStatus(template, vnDay(new Date()));
      if (windowStatus !== "ACTIVE") {
        const window = templateWindow(template);
        businessError(windowStatus === "UPCOMING"
          ? `Mẫu ${template.name} áp dụng từ ${window.from?.split("-").reverse().join("/")} — chưa dùng để đặt hàng được.`
          : `Mẫu ${template.name} đã kết thúc ngày ${window.to?.split("-").reverse().join("/")} — chọn mẫu khác hoặc nhờ quản lý gia hạn.`);
      }
      if (template.branchCode && template.branchCode !== branchCode) {
        businessError(`Mẫu ${template.name} chỉ dùng cho cửa hàng ${template.branchCode}`);
      }

      // Người đặt chỉ gửi (dòng mẫu, số lượng); dòng bỏ trống/0 nghĩa là không đặt.
      const requested = Array.isArray(body.lines) ? (body.lines as Array<{ lineId?: unknown; quantity?: unknown; unitCode?: unknown; note?: unknown }>) : [];
      const quantities = new Map<string, number>();
      /** ĐVT người đặt đổi trên dòng (khách 22/10/2026) — không gửi thì theo ĐVT của mẫu. */
      const chosenUnits = new Map<string, string>();
      /** Ghi chú người đặt gõ trên từng dòng (khách 25/10/2026). */
      const lineNotes = new Map<string, string>();
      for (const row of requested) {
        const lineId = cleanText(row.lineId);
        const quantity = toNumber(row.quantity);
        if (lineId && quantity > 0) quantities.set(lineId, quantity);
        if (lineId && cleanText(row.unitCode)) chosenUnits.set(lineId, cleanText(row.unitCode));
        if (lineId && cleanText(row.note)) lineNotes.set(lineId, cleanText(row.note));
      }
      // Mặt hàng thêm ngoài mẫu ngay lúc lên PR (khách 25/10/2026) — chỉ vào PR này, mẫu không đổi.
      const extraRequested = Array.isArray(body.extraLines) ? (body.extraLines as Array<{ itemId?: unknown; quantity?: unknown; unitCode?: unknown; note?: unknown }>) : [];
      const extraRows = extraRequested
        .map((row) => ({ itemId: cleanText(row.itemId), quantity: toNumber(row.quantity), unitCode: cleanText(row.unitCode), note: cleanText(row.note) }))
        .filter((row) => row.itemId && row.quantity > 0);
      if (quantities.size === 0 && extraRows.length === 0) businessError("Chưa điền số lượng cho dòng nào của mẫu");
      const extraItems = extraRows.length === 0 ? [] : await prisma.inventoryItem.findMany({
        where: { id: { in: extraRows.map((row) => row.itemId) }, deletedAt: null },
        include: { unitConversions: { where: { deletedAt: null } } },
      });
      const extraItemById = new Map(extraItems.map((item) => [item.id, item]));
      if (extraRows.some((row) => !extraItemById.has(row.itemId))) businessError("Có mặt hàng thêm ngoài mẫu không còn trong danh mục — tải lại trang rồi chọn lại.");

      const pickedLines = template.lines.filter((line) => quantities.has(line.id));
      // Số lượng gửi lên nhưng không khớp dòng nào của mẫu (mẫu vừa bị sửa/xoá dòng ở tab khác,
      // hoặc dữ liệu gửi sai) — không được tạo yêu cầu mua rỗng dòng hàng.
      if (quantities.size > 0 && pickedLines.length === 0) {
        businessError(`Các dòng gửi lên không còn thuộc mẫu ${template.name}. Hãy mở lại mẫu và điền số lượng.`);
      }
      // Mất một phần dòng = mẫu vừa bị sửa trong lúc người kia đang điền. Báo rõ thay vì lặng lẽ
      // tạo phiếu thiếu hàng — người đặt tưởng đã gửi đủ, đến lúc nhận mới phát hiện thiếu.
      if (pickedLines.length !== quantities.size) {
        businessError(`Mẫu ${template.name} vừa được cập nhật nên ${quantities.size - pickedLines.length} dòng bạn điền không còn tồn tại. Hãy mở lại mẫu và nhập lại để không gửi thiếu hàng.`);
      }
      const priceSuggestions = await buildPriceSuggestions([...pickedLines.map((line) => line.itemId), ...extraRows.map((row) => row.itemId)]);

      const prLines = pickedLines.map((line) => {
        const orderedQuantity = quantities.get(line.id) || 0;
        // ĐVT trên mẫu (hoặc ĐVT mua mặc định) quy về ĐVT tồn kho của mặt hàng.
        // Tỷ lệ lấy qua defaultPurchaseUnit: danh mục còn nhiều dòng khai sai "1 LIT = 1000 LIT",
        // tin thẳng conversionRate là người đặt gõ 1 lít mà PR ghi 1.000 lít.
        // PR giữ nguyên ĐVT đặt (khách 21/10/2026), DB lưu số theo ĐVT tồn kèm hệ số để hiển thị lại.
        const chosen = chosenUnits.get(line.id);
        const allowed = chosen && purchaseUnitOptions(line.item.unit, line.item.unitConversions).some((option) => option.unitCode.toUpperCase() === chosen.toUpperCase());
        const { unitCode, conversionRate: rate } = defaultPurchaseUnit(line.item.unit, line.item.unitConversions, allowed ? chosen : line.unitCode);
        const suggestion = priceSuggestions[line.itemId];
        return {
          itemId: line.itemId,
          quantity: orderedQuantity * rate,
          estimatedUnitCost: suggestion?.price || 0,
          unitCode,
          conversionRate: rate,
          note: lineNotes.get(line.id) || null,
          // NCC của dòng mẫu (khách 23/10/2026); dòng mẫu chưa có NCC thì theo NCC người đặt chọn / của mẫu.
          templateSupplierCode: line.supplierCode,
          templateSupplierName: line.supplierName,
        };
      });
      for (const row of extraRows) {
        const item = extraItemById.get(row.itemId)!;
        const allowed = row.unitCode && purchaseUnitOptions(item.unit, item.unitConversions).some((option) => option.unitCode.toUpperCase() === row.unitCode.toUpperCase());
        const { unitCode, conversionRate: rate } = defaultPurchaseUnit(item.unit, item.unitConversions, allowed ? row.unitCode : null);
        prLines.push({
          itemId: item.id,
          quantity: row.quantity * rate,
          estimatedUnitCost: priceSuggestions[item.id]?.price || 0,
          unitCode,
          conversionRate: rate,
          note: row.note || null,
          // Dòng ngoài mẫu theo NCC người đặt chọn / NCC của mẫu (như dòng mẫu chưa có NCC).
          templateSupplierCode: null,
          templateSupplierName: null,
        });
      }

      const departmentCode = cleanText(body.departmentCode) || template.departmentCode || null;
      const warehouseCode = await resolveRequestWarehouse(auth.session, branchCode, template.warehouseCode, body.warehouseCode);
      // NCC: người đặt chọn (mẫu chưa có NCC) → NCC mặc định của mẫu.
      const supplier = cleanText(body.supplierCode)
        ? await resolveSupplier(body.supplierCode)
        : { supplierCode: template.supplierCode, supplierName: template.supplierName };
      const code = await generatedCode("PR", "PurchaseRequest", branchCode);
      const result = await prisma.purchaseRequest.create({
        data: {
          code,
          branchCode,
          departmentCode,
          warehouseCode,
          ...supplier,
          requestedBy: auth.session.name,
          requestDate: new Date(),
          neededDate: body.neededDate ? toDate(body.neededDate) : null,
          reason: cleanText(body.reason) || `Đặt hàng theo mẫu ${template.name}`,
          // Thu mua duyệt PR mới lên PO (khách 21/10/2026).
          status: "PENDING_APPROVAL",
          note: cleanText(body.note) || `Theo mẫu ${template.code}`,
          lines: {
            create: prLines.map(({ templateSupplierCode, templateSupplierName, ...line }) => ({
              ...line,
              supplierCode: templateSupplierCode || supplier?.supplierCode || null,
              supplierName: templateSupplierCode ? templateSupplierName : supplier?.supplierName || null,
            })),
          },
        },
        include: { lines: { include: { item: true } } },
      });
      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "CREATE_REQUEST_FROM_TEMPLATE", entityType: "PurchaseRequest", entityId: result.id, entityCode: result.code, branchCode, metadata: { templateId, templateCode: template.code, departmentCode, lines: result.lines.length } });
      await notifyPurchaseRequestPending(result, auth.session, request);
      return NextResponse.json(result, { status: 201 });
    }

    businessError("Thao tác mua hàng không hợp lệ");
  } catch (error) {
    const result = apiError(error);
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}

export async function PATCH(request: Request) {
  try {
    const body = await request.json();
    const action = cleanText(body.action);

    if (["APPROVE_REQUEST", "REJECT_REQUEST", "SELECT_QUOTE", "UNSELECT_QUOTE", "APPROVE_ORDER", "UNAPPROVE_ORDER", "CANCEL_ORDER"].includes(action)) {
      const auth = requireMenuAction(request, menuHref, "approve");
      if (!auth.ok) return auth.response;
      /**
       * Bỏ duyệt đơn mua hàng để sửa lại.
       *
       * Duyệt PO là chốt tiền với nhà cung cấp, và UPDATE_ORDER chặn mọi đơn đã có `approvedAt`
       * — nên duyệt nhầm số lượng hay đơn giá là hết đường sửa, chỉ còn cách lập đơn mới. Bỏ
       * duyệt đưa đơn về Nháp để sửa rồi duyệt lại.
       *
       * Chỉ bỏ được khi đơn chưa đi tiếp: đã nhận hàng hay đã sinh công nợ thì con số đã lan
       * sang kho và sổ công nợ, kéo ngược về nháp sẽ để lại hàng trong kho của một đơn "chưa
       * duyệt". Link đã gửi NCC bị thu hồi vì số sắp đổi, không để họ xem bản cũ.
       */
      if (action === "UNAPPROVE_ORDER") {
        const orderId = cleanText(body.orderId) || cleanText(body.id);
        if (!orderId) businessError("Thiếu PO cần bỏ duyệt");
        const order = await prisma.purchaseOrder.findUnique({ where: { id: orderId }, include: { lines: true, payable: true } });
        if (!order) businessError("Không tìm thấy PO");
        assertBranchAccess(auth.session, order.branchCode);
        assertWarehouseAccess(auth.session, order.warehouseCode);
        if (order.status !== "APPROVED") businessError(`Đơn mua hàng ${order.code} đang ở trạng thái ${order.status}, không phải đơn vừa duyệt nên không bỏ duyệt được.`);
        if (order.lines.some((line) => line.receivedQuantity > 0)) {
          businessError(`Đơn mua hàng ${order.code} đã nhận hàng vào kho nên không bỏ duyệt được. Hãy xoá phiếu nhập kho của đơn này trước, hoặc lập phiếu xuất trả hàng.`);
        }
        if (order.payable) {
          businessError(`Đơn mua hàng ${order.code} đã sinh công nợ phải trả nhà cung cấp nên không bỏ duyệt được. Hãy tất toán hoặc xoá công nợ trước.`);
        }
        const result = await prisma.purchaseOrder.update({
          where: { id: orderId },
          data: { status: "DRAFT", approvedBy: null, approvedAt: null, shareToken: null, note: cleanText(body.note) || undefined },
        });
        await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "UNAPPROVE_ORDER", entityType: "PurchaseOrder", entityId: result.id, entityCode: result.code, branchCode: result.branchCode, metadata: { previousStatus: order.status, approvedBy: order.approvedBy, approvedAt: order.approvedAt, shareLinkRevoked: Boolean(order.shareToken) } });
        return NextResponse.json(result);
      }
      /**
       * Huỷ đơn mua hàng (kể cả đơn đã duyệt, đã gửi NCC) khi hàng chưa về và chưa có công nợ.
       *
       * Khác xoá: đơn đã gửi nhà cung cấp thì phải còn dấu vết "đã huỷ" — link/QR đã gửi vẫn mở
       * được và hiện rõ ĐƠN ĐÃ HUỶ, để NCC không giao hàng theo phiếu cũ. Yêu cầu mua nguồn trả
       * về "chờ mua hàng" để báo giá sửa/xoá được và lập PO khác.
       */
      if (action === "CANCEL_ORDER") {
        const orderId = cleanText(body.orderId) || cleanText(body.id);
        if (!orderId) businessError("Thiếu PO cần huỷ");
        const order = await prisma.purchaseOrder.findUnique({ where: { id: orderId }, include: { lines: true, payable: true } });
        if (!order) businessError("Không tìm thấy PO");
        assertBranchAccess(auth.session, order.branchCode);
        assertWarehouseAccess(auth.session, order.warehouseCode);
        if (!["DRAFT", "APPROVED"].includes(order.status)) {
          businessError(`Đơn mua hàng ${order.code} đang ở trạng thái ${order.status} nên không huỷ được.`);
        }
        if (order.lines.some((line) => line.receivedQuantity > 0)) {
          businessError(`Đơn mua hàng ${order.code} đã nhận hàng vào kho nên không huỷ được. Hãy xoá phiếu nhập kho của đơn này trước, hoặc lập phiếu xuất trả hàng.`);
        }
        if (order.payable) {
          businessError(`Đơn mua hàng ${order.code} đã sinh công nợ phải trả nhà cung cấp nên không huỷ được. Hãy tất toán hoặc xoá công nợ trước.`);
        }
        const reason = cleanText(body.reason);
        const result = await prisma.$transaction(async (tx) => {
          // Lý do huỷ chỉ vào nhật ký, không ghi vào ghi chú đơn: ghi chú in lên phiếu gửi NCC.
          const cancelled = await tx.purchaseOrder.update({ where: { id: orderId }, data: { status: "CANCELLED" } });
          // PR mở lại phần của PO này (chờ thu mua duyệt), kể cả khi PR còn PO khác (khách 27/10/2026).
          if (order.requestId) {
            await tx.purchaseRequest.updateMany({ where: { id: order.requestId, status: "ORDERED" }, data: { status: "APPROVED" } });
          }
          return cancelled;
        });
        await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "CANCEL_ORDER", entityType: "PurchaseOrder", entityId: result.id, entityCode: result.code, branchCode: result.branchCode, metadata: { previousStatus: order.status, reason, sharedWithSupplier: Boolean(order.shareToken) } });
        return NextResponse.json(result);
      }
      if (action === "APPROVE_ORDER") {
        const orderId = cleanText(body.orderId);
        const order = await prisma.purchaseOrder.findUnique({ where: { id: orderId } });
        if (!order) businessError("Không tìm thấy PO");
        assertBranchAccess(auth.session, order.branchCode);
        assertWarehouseAccess(auth.session, order.warehouseCode);
        if (order.status !== "DRAFT") businessError("Chỉ PO nháp mới được duyệt");
        const result = await prisma.purchaseOrder.update({
          where: { id: orderId },
          data: { status: "APPROVED", approvedBy: auth.session.name, approvedAt: new Date(), note: cleanText(body.note) || undefined },
        });
        await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "APPROVE_ORDER", entityType: "PurchaseOrder", entityId: result.id, entityCode: result.code, branchCode: result.branchCode, metadata: { previousStatus: order.status, status: result.status } });
        return NextResponse.json(result);
      }
      if (action === "SELECT_QUOTE") {
        const quoteId = cleanText(body.quoteId);
        const quote = await prisma.supplierQuote.findUnique({ where: { id: quoteId }, include: { request: true } });
        if (!quote) businessError("Không tìm thấy báo giá");
        assertBranchAccess(auth.session, quote.request.branchCode);
        await prisma.$transaction([
          prisma.supplierQuote.updateMany({ where: { requestId: quote.requestId }, data: { isSelected: false } }),
          prisma.supplierQuote.update({ where: { id: quoteId }, data: { isSelected: true } }),
        ]);
        await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "SELECT_QUOTE", entityType: "SupplierQuote", entityId: quote.id, entityCode: quote.supplierCode, branchCode: quote.request.branchCode, metadata: { requestId: quote.requestId, supplierName: quote.supplierName, totalAmount: quote.totalAmount } });
        return NextResponse.json({ ok: true });
      }
      /** Bỏ chốt giá — trước đây chỉ đổi được sang báo giá khác, PR một báo giá thì kẹt luôn. */
      if (action === "UNSELECT_QUOTE") {
        const quoteId = cleanText(body.quoteId);
        const quote = await prisma.supplierQuote.findUnique({ where: { id: quoteId }, include: { request: true } });
        if (!quote) businessError("Không tìm thấy báo giá");
        assertBranchAccess(auth.session, quote.request.branchCode);
        await prisma.supplierQuote.update({ where: { id: quoteId }, data: { isSelected: false } });
        await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "UNSELECT_QUOTE", entityType: "SupplierQuote", entityId: quote.id, entityCode: quote.supplierCode, branchCode: quote.request.branchCode, metadata: { requestId: quote.requestId, supplierName: quote.supplierName } });
        return NextResponse.json({ ok: true });
      }
      const requestId = cleanText(body.requestId);
      if (!requestId) businessError("Thiếu PR cần xử lý");
      const pr = await prisma.purchaseRequest.findUnique({ where: { id: requestId } });
      if (!pr) businessError("Không tìm thấy yêu cầu mua hàng");
      assertBranchAccess(auth.session, pr.branchCode);
      // Không cho từ chối/duyệt ngược phiếu đã đi tiếp: từ chối một PR đã có PO và đã nhận hàng
      // sẽ để lại hàng trong kho + công nợ trong khi phiếu ghi "đã từ chối".
      if (lockedRequestStatuses.includes(pr.status)) {
        businessError(`Yêu cầu mua ${pr.code} đang ở trạng thái ${pr.status} nên không đổi được nữa.`);
      }
      assertWarehouseAccess(auth.session, pr.warehouseCode);
      const liveOrders = await prisma.purchaseOrder.findMany({ where: { requestId, ...liveOrdersWhere }, select: { code: true } });
      if (action === "REJECT_REQUEST") {
        // PR đã có PO thì người đặt không sửa lại được nữa — phần còn lại chỉ duyệt tiếp hoặc bỏ.
        if (liveOrders.length > 0) {
          businessError(`Yêu cầu mua ${pr.code} đã lên ${liveOrders.map((order) => order.code).join(", ")} nên không trả về người đặt được. Duyệt phần còn lại, hoặc bấm "Bỏ phần còn lại".`);
        }
        // Từ chối = trả về người đặt sửa lại / huỷ (khách 21/10/2026), kèm lý do để họ biết sửa gì.
        const result = await prisma.purchaseRequest.update({
          where: { id: requestId },
          data: { status: "REJECTED", approvedBy: auth.session.name, approvedAt: new Date(), rejectReason: cleanText(body.reason) || null },
        });
        await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action, entityType: "PurchaseRequest", entityId: result.id, entityCode: result.code, branchCode: result.branchCode, metadata: { previousStatus: pr.status, reason: result.rejectReason } });
        await resolveEntityNotifications("PurchaseRequest", result.id);
        return NextResponse.json(result);
      }
      /**
       * Thu mua DUYỆT PR = lên PO luôn (khách 21/10/2026): chọn NCC + kho nhận, đơn giá theo ĐVT đặt
       * lấy từ bảng giá / báo giá, CHƯA CÓ GIÁ VẪN DUYỆT ĐƯỢC (đặt hàng 22h, mua chợ) — giá thực nhập
       * lúc nhận hàng. PO ra ở trạng thái Đã duyệt để gửi NCC ngay.
       */
      if (pr.status === "REJECTED") businessError(`Yêu cầu mua ${pr.code} đã bị từ chối — chờ người đặt sửa và gửi lại.`);
      // Màn duyệt mở từ trước mà PR đã bị người khác sửa thì bắt tải lại, không duyệt theo số cũ.
      const staleMessage = `Yêu cầu mua ${pr.code} vừa được sửa, hãy tải lại.`;
      if (body.expectedUpdatedAt && new Date(String(body.expectedUpdatedAt)).getTime() !== pr.updatedAt.getTime()) businessError(staleMessage);
      // NCC mặc định của phiếu; từng dòng chọn NCC riêng được (khách 22/10/2026) → mỗi NCC một PO.
      const supplierCode = cleanText(body.supplierCode);
      const supplierName = cleanText(body.supplierName);
      const warehouseCode = cleanText(body.warehouseCode) || pr.warehouseCode || "";
      if (!warehouseCode) businessError("Chọn kho nhận hàng để lên PO.");
      const warehouse = await prisma.masterDataItem.findFirst({ where: { type: "WAREHOUSE", code: warehouseCode, branch: pr.branchCode } });
      if (!warehouse) businessError(`Kho ${warehouseCode} không thuộc chi nhánh ${pr.branchCode}.`);
      assertWarehouseAccess(auth.session, warehouseCode);
      const allLines = await prisma.purchaseRequestLine.findMany({ where: { requestId }, include: { item: { include: { unitConversions: { where: { deletedAt: null } } } } } });
      if (allLines.length === 0) businessError(`Yêu cầu mua ${pr.code} không có dòng hàng.`);
      // Chỉ lên PO cho dòng chưa nằm trên PO nào (PR mở lại sau khi huỷ một trong các PO của nó).
      const openLines = await openRequestLines(prisma, requestId, allLines);
      /**
       * Thu mua sửa SỐ LƯỢNG / ĐVT MUA / MẶT HÀNG, thêm dòng ngay lúc duyệt (khách 27/11/2026: người đặt chọn nhầm "5 GR"
       * thay vì "5 GÓI"). Số gửi lên theo ĐVT mua; DB vẫn lưu theo ĐVT tồn kho. Dòng PR cũng được sửa
       * theo để PR – PO – nhận hàng khớp nhau; số cũ ghi vào nhật ký.
       */
      const lineEdits: Array<{ item: string; from: string; to: string }> = [];
      type ApproveRow = ApproveLineInput & { id: string; price: number };
      // Dòng thu mua thêm chưa có mã dòng PR — cấp sẵn để PO trỏ về đúng dòng.
      const rows: ApproveRow[] = ((Array.isArray(body.lines) ? body.lines : []) as Array<Record<string, unknown>>).map((row) => {
        const price = toNumber(row.unitCost);
        if (price < 0) businessError("Đơn giá không được âm");
        const lineId = cleanText(row.lineId);
        return {
          id: lineId || randomUUID(),
          lineId: lineId || undefined,
          itemId: cleanText(row.itemId) || undefined,
          quantity: row.quantity === undefined ? undefined : toNumber(row.quantity),
          unitCode: cleanText(row.unitCode),
          supplierCode: cleanText(row.supplierCode),
          supplierName: cleanText(row.supplierName),
          note: row.note === undefined ? undefined : cleanText(row.note),
          price,
        };
      });
      let plan: ReturnType<typeof planApproveLines>;
      try {
        plan = planApproveLines(openLines, rows, { requireAll: Boolean(body.expectedUpdatedAt) });
      } catch (planError) {
        businessError(planError instanceof Error ? planError.message : "Danh sách mặt hàng không hợp lệ");
      }
      const inputById = new Map(rows.map((row) => [row.id, row]));
      const swapByLine = new Map(plan.swap.map((entry) => [entry.lineId, entry.itemId]));
      const noteByLine = new Map(plan.notes.map((entry) => [entry.lineId, entry.note]));
      const addedRows = rows.filter((row) => !row.lineId);
      // Đổi / thêm mặt hàng (khách 25/12/2026): người đặt chọn nhầm mã thì thu mua sửa ngay lúc duyệt.
      const pickedIds = [...swapByLine.values(), ...addedRows.map((row) => row.itemId || "")];
      const pickedItems = new Map((pickedIds.length === 0 ? [] : await prisma.inventoryItem.findMany({
        where: { id: { in: pickedIds }, status: "ACTIVE", itemType: { not: "FINISHED" } },
        include: { unitConversions: { where: { deletedAt: null } } },
      })).map((item) => [item.id, item]));
      const pickedItem = (itemId: string) => pickedItems.get(itemId) || businessError("Mặt hàng vừa chọn không tồn tại, đã ngưng dùng hoặc là thành phẩm.");
      type PrLine = (typeof openLines)[number];
      const applyEdit = (line: PrLine): PrLine => {
        const input = inputById.get(line.id);
        if (!input || (input.quantity === undefined && !input.unitCode)) return line;
        const currentUnit = purchaseLineUnit(line);
        const unitCode = input.unitCode || currentUnit;
        // Giữ ĐVT cũ thì giữ luôn hệ số lúc đặt (danh mục có thể đã đổi hệ số sau đó).
        const rate = unitCode.toUpperCase() === currentUnit.toUpperCase()
          ? purchaseLineRate(line)
          : conversionRateForUnit(line.item.unit, line.item.unitConversions, unitCode);
        if (rate === null) businessError(`Mặt hàng ${line.item.name} chưa khai ĐVT ${unitCode} ở danh mục mặt hàng.`);
        const purchaseQuantity = input.quantity === undefined ? toPurchaseQuantity(line.quantity, line) : input.quantity;
        if (!(purchaseQuantity > 0)) businessError(`Số lượng ${line.item.name} phải lớn hơn 0.`);
        const quantity = Math.round(purchaseQuantity * rate * 1e6) / 1e6;
        const changed = Math.abs(quantity - line.quantity) > 1e-9 || unitCode.toUpperCase() !== currentUnit.toUpperCase();
        return changed ? { ...line, quantity, unitCode, conversionRate: rate } : line;
      };
      const itemText = (line: PrLine) => `${line.item.code} ${line.item.name}`;
      const quantityText = (line: PrLine) => `${toPurchaseQuantity(line.quantity, line)} ${purchaseLineUnit(line)}`;
      /** Giá dự kiến theo ĐVT tồn của dòng đổi / thêm — giá cũ là của mặt hàng khác. */
      const estimateOf = (line: PrLine) => (inputById.get(line.id)?.price || 0) / purchaseLineRate(line);
      const keptLines = openLines.map((line) => {
        const swapTo = swapByLine.get(line.id);
        let next: PrLine;
        if (swapTo) {
          if (!(Number(inputById.get(line.id)?.quantity) > 0)) businessError(`Nhập số lượng cho ${pickedItem(swapTo).name}.`);
          next = applyEdit({ ...line, itemId: swapTo, item: pickedItem(swapTo), unitCode: null, conversionRate: 1 });
          next = { ...next, estimatedUnitCost: estimateOf(next) };
        } else {
          next = applyEdit(line);
        }
        if (next !== line) lineEdits.push({ item: itemText(line), from: quantityText(line), to: `${swapTo ? `${itemText(next)}: ` : ""}${quantityText(next)}` });
        return noteByLine.has(line.id) ? { ...next, note: noteByLine.get(line.id) ?? null } : next;
      });
      const addedLines = addedRows.map((row) => {
        const item = pickedItem(row.itemId || "");
        if (!(Number(row.quantity) > 0)) businessError(`Nhập số lượng cho ${item.name}.`);
        const line = applyEdit({
          id: row.id, requestId, itemId: item.id, item, quantity: 0, estimatedUnitCost: 0, unitCode: null, conversionRate: 1,
          supplierCode: row.supplierCode || null, supplierName: row.supplierName || null, imageUrl: null, note: row.note || null,
        });
        lineEdits.push({ item: itemText(line), from: "(thu mua thêm)", to: quantityText(line) });
        return { ...line, estimatedUnitCost: estimateOf(line) };
      });
      // Dòng đổi mã giữ hình người đặt đã chụp; mặt hàng bắt buộc hình mà chưa có thì báo như lúc tạo PR.
      await assertImageRequirement([...keptLines.filter((line) => swapByLine.has(line.id)), ...addedLines].map((line) => ({ itemId: line.itemId, imageUrl: line.imageUrl || "" })));
      const prLines = [...keptLines, ...addedLines];
      if (prLines.length === 0) businessError(`Yêu cầu mua ${pr.code} đã lên PO hết các dòng (${liveOrders.map((order) => order.code).join(", ")}).`);
      // Giá gửi lên theo ĐVT đặt của dòng PR (đ/KG...) → quy về ĐVT tồn như mọi chỗ khác.
      // Gom dòng theo NCC: dòng không chọn riêng đi theo NCC của phiếu.
      const groups = new Map<string, { supplierCode: string; supplierName: string; lines: Prisma.PurchaseOrderLineUncheckedCreateWithoutOrderInput[] }>();
      for (const line of prLines) {
        const input = inputById.get(line.id);
        const lineSupplier = input?.supplierCode || supplierCode;
        const lineSupplierName = (input?.supplierCode ? input.supplierName : supplierName) || lineSupplier;
        if (!lineSupplier) businessError(`Chọn nhà cung cấp cho ${line.item.name}.`);
        const unitCost = (input?.price || 0) / purchaseLineRate(line);
        const group = groups.get(lineSupplier) || { supplierCode: lineSupplier, supplierName: lineSupplierName, lines: [] };
        group.lines.push({ itemId: line.itemId, orderedQuantity: line.quantity, unitCost, totalCost: line.quantity * unitCost, unitCode: line.unitCode, conversionRate: line.conversionRate, imageUrl: line.imageUrl || null, requestLineId: line.id });
        groups.set(lineSupplier, group);
      }
      const now = new Date();
      const orders = await prisma.$transaction(async (tx) => {
        // Giữ chỗ PR trước: hai người cùng bấm duyệt (hoặc vừa có người sửa) thì chỉ một người qua được.
        const claimed = await tx.purchaseRequest.updateMany({
          where: { id: requestId, status: pr.status, updatedAt: pr.updatedAt },
          data: { status: "ORDERED", approvedBy: auth.session.name, approvedAt: now, rejectReason: null },
        });
        if (claimed.count !== 1) businessError(staleMessage);
        for (const line of keptLines) {
          const original = openLines.find((candidate) => candidate.id === line.id);
          if (original && original !== line) {
            await tx.purchaseRequestLine.update({
              where: { id: line.id },
              data: { itemId: line.itemId, quantity: line.quantity, estimatedUnitCost: line.estimatedUnitCost, unitCode: line.unitCode, conversionRate: line.conversionRate, note: line.note },
            });
          }
        }
        if (addedLines.length > 0) {
          await tx.purchaseRequestLine.createMany({
            data: addedLines.map((line) => ({
              id: line.id, requestId, itemId: line.itemId, quantity: line.quantity, estimatedUnitCost: line.estimatedUnitCost, unitCode: line.unitCode,
              conversionRate: line.conversionRate, supplierCode: line.supplierCode, supplierName: line.supplierName, note: line.note,
            })),
          });
        }
        const created = [];
        for (const group of groups.values()) {
          const code = await generatedCode("PO", "PurchaseOrder", pr.branchCode, tx);
          if (await findDeletedByUnique("PurchaseOrder", { code })) businessError(duplicatedInTrashMessage(code, "Đơn mua hàng"));
          created.push(await tx.purchaseOrder.create({
            data: {
              code, requestId, supplierCode: group.supplierCode, supplierName: group.supplierName, branchCode: pr.branchCode, departmentCode: pr.departmentCode, warehouseCode,
              expectedDate: body.expectedDate ? toDate(body.expectedDate) : pr.neededDate, totalAmount: group.lines.reduce((sum, line) => sum + line.totalCost, 0),
              status: "APPROVED", approvedBy: auth.session.name, approvedAt: now, createdBy: auth.session.name,
              note: cleanText(body.note) || null,
              lines: { create: group.lines },
            },
          }));
        }
        return created;
      });
      await writeAuditLog({
        session: auth.session, module: "PROCUREMENT", action, entityType: "PurchaseRequest", entityId: pr.id, entityCode: pr.code, branchCode: pr.branchCode,
        metadata: { previousStatus: pr.status, reopenedLines: liveOrders.length > 0 ? prLines.length : undefined, editedLines: lineEdits.length > 0 ? lineEdits : undefined, orders: orders.map((order) => ({ code: order.code, supplierCode: order.supplierCode, totalAmount: order.totalAmount })), warehouseCode, unpricedLines: [...groups.values()].flatMap((group) => group.lines).filter((line) => !(line.unitCost > 0)).length },
      });
      await resolveEntityNotifications("PurchaseRequest", pr.id);
      return NextResponse.json({ ...orders[0], codes: orders.map((order) => order.code), requestCode: pr.code });
    }

    if (["CREATE_SHARE_LINK", "REVOKE_SHARE_LINK"].includes(action)) {
      // Gửi PO cho NCC là việc của người đặt hàng (Quản lý/KTTH) nên gác bằng quyền create,
      // không đòi edit — Quản lý không có edit nhưng vẫn phải gửi được phiếu.
      const auth = requireMenuAction(request, menuHref, "create");
      if (!auth.ok) return auth.response;
      const orderId = cleanText(body.orderId);
      const order = await prisma.purchaseOrder.findUnique({ where: { id: orderId } });
      if (!order) businessError("Không tìm thấy PO");
      assertBranchAccess(auth.session, order.branchCode);
      assertWarehouseAccess(auth.session, order.warehouseCode);

      if (action === "REVOKE_SHARE_LINK") {
        const result = await prisma.purchaseOrder.update({ where: { id: orderId }, data: { shareToken: null } });
        await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "REVOKE_SHARE_LINK", entityType: "PurchaseOrder", entityId: order.id, entityCode: order.code, branchCode: order.branchCode });
        return NextResponse.json({ ok: true, shareToken: result.shareToken });
      }

      if (order.status === "DRAFT") businessError("PO còn nháp — duyệt PO trước khi gửi nhà cung cấp");
      if (order.status === "CANCELLED" && !order.shareToken) businessError(`Đơn mua hàng ${order.code} đã huỷ nên không gửi nhà cung cấp được nữa.`);
      // Đã có link thì trả lại link cũ để mã QR/link đã gửi NCC không bị vô hiệu.
      const shareToken = order.shareToken || randomBytes(24).toString("base64url");
      if (!order.shareToken) {
        await prisma.purchaseOrder.update({ where: { id: orderId }, data: { shareToken } });
        await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "CREATE_SHARE_LINK", entityType: "PurchaseOrder", entityId: order.id, entityCode: order.code, branchCode: order.branchCode });
      }
      return NextResponse.json({ ok: true, shareToken });
    }

    /**
     * Tích / bỏ tích "hàng đã về" cho dòng PO (khách 09/12/2026): nhà hàng nhận hàng nhưng phiếu nhập kho lập sau.
     * Người lập được đề nghị mua (quyền tạo) tích được; chỉ là dấu theo dõi, không đụng kho / công nợ. Dòng đã nhập
     * đủ kho thì không cần tích (tự hiện đã về).
     */
    if (action === "MARK_ARRIVED") {
      const markAuth = requireMenuAction(request, menuHref, "create");
      if (!markAuth.ok) return markAuth.response;
      const orderId = cleanText(body.orderId);
      const arrived = body.arrived !== false;
      const lineIds = Array.isArray(body.lineIds) ? (body.lineIds as unknown[]).map((x) => cleanText(x)).filter(Boolean) : [];
      const order = await prisma.purchaseOrder.findUnique({ where: { id: orderId }, include: { lines: { include: { item: true } } } });
      if (!order || order.deletedAt) businessError("Không tìm thấy PO");
      assertBranchAccess(markAuth.session, order.branchCode);
      // Khách 09/12/2026: PO mới lên (chưa duyệt) hàng cũng có thể về trước — tích được mọi PO còn hiệu lực, chưa nhận xong.
      if (["CANCELLED", "RECEIVED", "REJECTED", "COMPLETED"].includes(order.status) || order.closedAt) {
        businessError(`${order.code} đang ở trạng thái ${order.status} — chỉ tích hàng đã về cho PO còn hiệu lực, chưa nhận xong.`);
      }
      const targets = order.lines.filter((line) => (lineIds.length === 0 || lineIds.includes(line.id)) && line.receivedQuantity < line.orderedQuantity - 1e-6);
      if (targets.length === 0) businessError("Không có mặt hàng nào cần tích (đã nhập đủ kho hoặc không thuộc PO này).");
      await prisma.purchaseOrderLine.updateMany({
        where: { id: { in: targets.map((line) => line.id) } },
        data: arrived ? { arrivedAt: new Date(), arrivedBy: markAuth.session.name } : { arrivedAt: null, arrivedBy: null },
      });
      await writeAuditLog({ session: markAuth.session, module: "PROCUREMENT", action: arrived ? "MARK_ARRIVED" : "UNMARK_ARRIVED", entityType: "PurchaseOrder", entityId: order.id, entityCode: order.code, branchCode: order.branchCode, metadata: { items: targets.map((line) => line.item.name) } });
      return NextResponse.json({ ok: true, count: targets.length });
    }

    const auth = requireMenuAction(request, menuHref, "edit");
    if (!auth.ok) return auth.response;
    /**
     * Đóng PO nhận thiếu (khách 27/10/2026): NCC không giao bù phần còn lại → PO Hoàn tất với số đã
     * nhận, PR nguồn tự Hoàn tất khi mọi PO xong. Công nợ / kho không đổi (đã ghi theo từng lần nhận).
     * Mở lại PO = bỏ đóng, nhận tiếp được. Quyền như nhận hàng (edit): người nhận xong bấm Hoàn tất
     * luôn, PO biến khỏi danh sách chờ nhận ở Nhập kho (khách 27/10/2026).
     */
    if (action === "CLOSE_ORDER" || action === "REOPEN_ORDER") {
      const orderId = cleanText(body.orderId);
      const order = await prisma.purchaseOrder.findUnique({ where: { id: orderId }, include: { lines: true } });
      if (!order) businessError("Không tìm thấy PO");
      assertBranchAccess(auth.session, order.branchCode);
      assertWarehouseAccess(auth.session, order.warehouseCode);
      const closing = action === "CLOSE_ORDER";
      if (closing && order.status !== "PARTIALLY_RECEIVED") businessError(`Chỉ đóng được PO đang nhận một phần — ${order.code} đang ở trạng thái ${order.status}.`);
      if (!closing && !order.closedAt) businessError(`${order.code} không phải PO đã đóng.`);
      const reason = cleanText(body.reason);
      const result = await prisma.$transaction(async (tx) => {
        const updated = await tx.purchaseOrder.update({
          where: { id: orderId },
          data: closing
            ? { status: "COMPLETED", closedAt: new Date(), closedBy: auth.session.name, closeReason: reason || null }
            : { status: "PARTIALLY_RECEIVED", closedAt: null, closedBy: null, closeReason: null },
        });
        await syncRequestCompletion(tx, order.requestId);
        return updated;
      });
      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action, entityType: "PurchaseOrder", entityId: result.id, entityCode: result.code, branchCode: result.branchCode, metadata: { reason, shortLines: order.lines.filter((line) => line.receivedQuantity < line.orderedQuantity - 1e-6).length } });
      return NextResponse.json(result);
    }

    if (action === "UPDATE_TEMPLATE") {
      const templateId = cleanText(body.templateId) || cleanText(body.id);
      if (!templateId) businessError("Thiếu mẫu cần sửa");
      const template = await prisma.purchaseRequestTemplate.findUnique({ where: { id: templateId } });
      if (!template) businessError("Không tìm thấy mẫu yêu cầu mua hàng");
      // Phải có quyền trên chi nhánh HIỆN TẠI của mẫu trước đã: chỉ kiểm chi nhánh mới thì gửi
      // branchCode rỗng là sửa được mẫu của cửa hàng khác mà không qua kiểm tra nào.
      assertTemplateBranchAccess(auth.session, template.branchCode);

      const name = body.name !== undefined ? cleanText(body.name) : template.name;
      if (!name) businessError("Tên mẫu không được để trống");
      const branchCode = body.branchCode !== undefined ? (cleanText(body.branchCode) || null) : template.branchCode;
      if (branchCode !== template.branchCode) assertTemplateBranchAccess(auth.session, branchCode);
      assertWarehouseAccess(auth.session, template.warehouseCode);
      const warehouseCode = body.warehouseCode !== undefined ? await resolveTemplateWarehouse(auth.session, branchCode, body.warehouseCode) : template.warehouseCode;
      if (body.warehouseCode !== undefined && !warehouseCode) businessError("Chọn kho nhận hàng cho mẫu.");
      const supplier = await resolveSupplier(body.supplierCode);

      const rawLines = body.lines !== undefined
        ? (Array.isArray(body.lines) ? (body.lines as Array<{ itemId?: unknown; unitCode?: unknown; note?: unknown; supplierCode?: unknown }>) : [])
        : null;
      const nextLines = rawLines
        ? rawLines
            .map((line) => ({ itemId: cleanText(line.itemId), unitCode: cleanText(line.unitCode) || null, note: cleanText(line.note) || null, supplierCode: cleanText(line.supplierCode) || null }))
            .filter((line) => line.itemId)
        : null;
      const templateLineSupplier = await lineSupplierResolver((nextLines || []).map((line) => line.supplierCode));
      if (nextLines && nextLines.length === 0) businessError("Mẫu cần ít nhất một mặt hàng");
      if (nextLines) await assertTemplateItems(nextLines.map((line) => line.itemId));

      const result = await prisma.$transaction(async (tx) => {
        if (nextLines) {
          await tx.purchaseRequestTemplateLine.deleteMany({ where: { templateId } });
          await tx.purchaseRequestTemplateLine.createMany({
            data: nextLines.map((line, index) => ({ templateId, itemId: line.itemId, unitCode: line.unitCode, ...templateLineSupplier(line.supplierCode), sortOrder: index, note: line.note })),
          });
        }
        return tx.purchaseRequestTemplate.update({
          where: { id: templateId },
          data: {
            name,
            branchCode,
            warehouseCode,
            ...supplier,
            ...(body.departmentCode !== undefined ? { departmentCode: cleanText(body.departmentCode) || null } : {}),
            ...(body.effectiveFrom !== undefined || body.effectiveTo !== undefined ? templateEffectiveDates(body) : {}),
            ...(body.status !== undefined ? { status: cleanText(body.status) || "ACTIVE" } : {}),
            ...(body.note !== undefined ? { note: cleanText(body.note) || null } : {}),
          },
          include: { lines: { include: { item: true } } },
        });
      });
      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "UPDATE_TEMPLATE", entityType: "PurchaseRequestTemplate", entityId: result.id, entityCode: result.code, branchCode: result.branchCode, metadata: { changedFields: Object.keys(body).filter((field) => field !== "action" && field !== "templateId"), lines: result.lines.length } });
      return NextResponse.json(result);
    }

    // Người đặt huỷ PR (đang chờ duyệt hoặc bị từ chối) — không xử lý nữa.
    if (action === "CANCEL_REQUEST") {
      const requestId = cleanText(body.requestId);
      const pr = await prisma.purchaseRequest.findUnique({ where: { id: requestId }, include: { orders: { where: liveOrdersWhere } } });
      if (!pr) businessError("Không tìm thấy yêu cầu mua hàng");
      assertBranchAccess(auth.session, pr.branchCode);
      assertWarehouseAccess(auth.session, pr.warehouseCode);
      if (!["PENDING_APPROVAL", "APPROVED", "REJECTED"].includes(pr.status)) {
        businessError(`Yêu cầu mua ${pr.code} đã lên PO hoặc đã đóng nên không huỷ được.`);
      }
      // PR còn PO khác (đã huỷ một PO rồi mở lại): huỷ = BỎ phần còn lại, PR về "Đã lên PO" với các PO đang có.
      const droppedRemainder = pr.orders.length > 0;
      const result = await prisma.$transaction(async (tx) => {
        const updated = await tx.purchaseRequest.update({ where: { id: requestId }, data: { status: droppedRemainder ? "ORDERED" : "CANCELLED" } });
        // Bỏ phần còn lại mà các PO đang có đã nhận đủ thì PR Hoàn tất luôn.
        if (droppedRemainder) await syncRequestCompletion(tx, requestId);
        return updated;
      });
      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action, entityType: "PurchaseRequest", entityId: result.id, entityCode: result.code, branchCode: result.branchCode, metadata: { previousStatus: pr.status, droppedRemainder, orders: droppedRemainder ? pr.orders.map((order) => order.code) : undefined } });
      await resolveEntityNotifications("PurchaseRequest", result.id);
      return NextResponse.json(result);
    }

    if (action === "UPDATE_REQUEST") {
      const requestId = cleanText(body.requestId) || cleanText(body.id);
      if (!requestId) businessError("Thiếu PR cần sửa");
      const pr = await prisma.purchaseRequest.findUnique({
        where: { id: requestId },
        include: { orders: { where: liveOrdersWhere }, quotes: { where: { deletedAt: null } } },
      });
      if (!pr) businessError("Không tìm thấy yêu cầu mua hàng");
      assertBranchAccess(auth.session, pr.branchCode);
      assertWarehouseAccess(auth.session, pr.warehouseCode);
      // Bị thu mua từ chối thì người đặt sửa lại được, lưu là GỬI LẠI (về Chờ duyệt).
      const resubmit = pr.status === "REJECTED";
      if (lockedRequestStatuses.includes(pr.status) && !resubmit) {
        businessError(`Đề nghị mua hàng ${pr.code} đang ở trạng thái ${pr.status} nên không thể sửa.`);
      }
      // PR mở lại sau khi huỷ một trong các PO (khách 27/10/2026): sửa được các dòng CHƯA lên PO;
      // dòng đang nằm trên PO còn hiệu lực giữ nguyên (body.lines chỉ là phần mở).
      const reopened = pr.orders.length > 0 && ["PENDING_APPROVAL", "APPROVED"].includes(pr.status);
      if (pr.orders.length > 0 && !reopened) {
        businessError(`Đề nghị mua hàng ${pr.code} đã sinh đơn mua hàng nên không thể sửa.`);
      }
      if (reopened && body.branchCode !== undefined && cleanText(body.branchCode) !== pr.branchCode) {
        businessError(`Đề nghị mua hàng ${pr.code} đã có ${pr.orders.map((order) => order.code).join(", ")} nên không đổi cửa hàng được.`);
      }
      // Sửa dòng hàng sau khi đã có báo giá sẽ làm báo giá treo theo mặt hàng không còn được
      // yêu cầu nữa (so sánh giá lệch, tạo PO ra sai). Bỏ báo giá trước rồi hãy sửa.
      if (pr.quotes.length > 0) {
        businessError(`Đề nghị mua hàng ${pr.code} đã có ${pr.quotes.length} báo giá nhà cung cấp nên không thể sửa. Hãy xoá báo giá ở tab So sánh giá trước.`);
      }

      const branchCode = body.branchCode !== undefined ? cleanText(body.branchCode) : pr.branchCode;
      if (!branchCode) businessError("Chi nhánh không được để trống");
      if (branchCode !== pr.branchCode) assertBranchAccess(auth.session, branchCode);
      const reason = body.reason !== undefined ? cleanText(body.reason) : pr.reason;
      if (!reason) businessError("Lý do đề nghị không được để trống");

      const nextLines = body.lines !== undefined ? await withPurchaseUnits(editableLines(body.lines)) : null;
      if (nextLines) await assertImageRequirement(nextLines);
      const lineSupplier = await lineSupplierResolver((nextLines || []).map((line) => line.supplierCode));

      const result = await prisma.$transaction(async (tx) => {
        if (nextLines) {
          const oldLines = await tx.purchaseRequestLine.findMany({ where: { requestId }, select: { id: true, itemId: true, note: true } });
          const replacedLines = reopened ? await openRequestLines(tx, requestId, oldLines) : oldLines;
          const replaced = reopened ? replacedLines.map((line) => line.id) : null;
          // Dòng không gửi trường ghi chú (trang mở từ bản cũ) thì giữ ghi chú đang có của mặt hàng đó;
          // chỉ chuỗi trống mới là xoá. Khách 31/12/2026: thu mua sửa PR là mất ghi chú mọi dòng.
          const sentLines = body.lines as InputLine[];
          const keptNote = (index: number, itemId: string) => {
            if (sentLines[index]?.note !== undefined) return null;
            const found = replacedLines.findIndex((line) => line.itemId === itemId);
            return found < 0 ? null : replacedLines.splice(found, 1)[0].note;
          };
          await tx.purchaseRequestLine.deleteMany({ where: replaced ? { id: { in: replaced } } : { requestId } });
          await tx.purchaseRequestLine.createMany({
            data: nextLines.map((line, index) => ({
              requestId,
              itemId: line.itemId,
              quantity: line.quantity,
              estimatedUnitCost: line.unitCost,
              unitCode: line.unitCode,
              conversionRate: line.conversionRate,
              ...lineSupplier(line.supplierCode),
              imageUrl: line.imageUrl || null,
              note: line.note || keptNote(index, line.itemId),
            })),
          });
        }
        return tx.purchaseRequest.update({
          where: { id: requestId },
          data: {
            branchCode,
            reason,
            ...(body.departmentCode !== undefined || body.department !== undefined
              ? { departmentCode: cleanText(body.departmentCode) || cleanText(body.department) || null }
              : {}),
            ...(body.requestDate !== undefined ? { requestDate: toDate(body.requestDate) } : {}),
            ...(body.neededDate !== undefined ? { neededDate: body.neededDate ? toDate(body.neededDate) : null } : {}),
            // Chỉ nhận đúng những trạng thái hợp lệ của luồng, không nhận chuỗi tuỳ ý từ client
            // (gán "XYZ" là phiếu rơi ra ngoài mọi bộ lọc, hiện trên màn hình mà không xử lý được).
            ...(resubmit
              ? { status: "PENDING_APPROVAL" }
              : body.status !== undefined && quotableRequestStatuses.includes(cleanText(body.status))
                ? { status: cleanText(body.status) }
                : {}),
            ...(body.warehouseCode !== undefined ? { warehouseCode: await resolveRequestWarehouse(auth.session, branchCode, body.warehouseCode) } : {}),
            ...(await resolveSupplier(body.supplierCode)),
            ...(body.note !== undefined ? { note: cleanText(body.note) || null } : {}),
          },
          include: { lines: { include: { item: true } } },
        });
      });

      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "UPDATE_REQUEST", entityType: "PurchaseRequest", entityId: result.id, entityCode: result.code, branchCode: result.branchCode, metadata: { changedFields: Object.keys(body).filter((field) => field !== "action" && field !== "requestId"), lines: result.lines.length } });
      if (resubmit) await notifyPurchaseRequestPending(result, auth.session, request, true);
      return NextResponse.json(result);
    }

    if (action === "UPDATE_ORDER") {
      const orderId = cleanText(body.orderId) || cleanText(body.id);
      if (!orderId) businessError("Thiếu PO cần sửa");
      const order = await prisma.purchaseOrder.findUnique({
        where: { id: orderId },
        include: { lines: true, payable: true },
      });
      if (!order) businessError("Không tìm thấy PO");
      assertBranchAccess(auth.session, order.branchCode);
      assertWarehouseAccess(auth.session, order.warehouseCode);
      if (order.approvedAt || lockedOrderStatuses.includes(order.status)) {
        businessError(`Đơn mua hàng ${order.code} đã được duyệt nên không thể sửa. Hãy tạo đơn điều chỉnh mới.`);
      }
      if (order.lines.some((line) => line.receivedQuantity > 0)) {
        businessError(`Đơn mua hàng ${order.code} đã nhận hàng nên không thể sửa.`);
      }
      if (order.payable) {
        businessError(`Đơn mua hàng ${order.code} đã sinh công nợ phải trả nhà cung cấp nên không thể sửa.`);
      }

      const branchCode = body.branchCode !== undefined ? cleanText(body.branchCode) : order.branchCode;
      if (!branchCode) businessError("Chi nhánh không được để trống");
      if (branchCode !== order.branchCode) assertBranchAccess(auth.session, branchCode);
      const supplierCode = body.supplierCode !== undefined ? cleanText(body.supplierCode) : order.supplierCode;
      const supplierName = body.supplierName !== undefined ? cleanText(body.supplierName) : order.supplierName;
      if (!supplierCode || !supplierName) businessError("Nhà cung cấp không được để trống");
      const warehouseCode = body.warehouseCode !== undefined ? cleanText(body.warehouseCode) : order.warehouseCode;
      if (!warehouseCode) businessError("Kho nhận không được để trống");
      if (warehouseCode !== order.warehouseCode || branchCode !== order.branchCode) {
        const warehouse = await prisma.masterDataItem.findFirst({
          where: { type: "WAREHOUSE", code: warehouseCode, branch: branchCode },
        });
        if (!warehouse) businessError(`Kho ${warehouseCode} không thuộc chi nhánh ${branchCode}.`);
      }

      const nextLines = body.lines !== undefined ? await withPurchaseUnits(editableLines(body.lines)) : null;
      if (nextLines) await assertImageRequirement(nextLines);
      const totalAmount = nextLines
        ? nextLines.reduce((sum, line) => sum + line.quantity * line.unitCost, 0)
        : order.totalAmount;

      const result = await prisma.$transaction(async (tx) => {
        if (nextLines) {
          await tx.purchaseOrderLine.deleteMany({ where: { orderId } });
          await tx.purchaseOrderLine.createMany({
            data: nextLines.map((line) => ({
              orderId,
              itemId: line.itemId,
              orderedQuantity: line.quantity,
              unitCost: line.unitCost,
              totalCost: line.quantity * line.unitCost,
              unitCode: line.unitCode,
              conversionRate: line.conversionRate,
              imageUrl: line.imageUrl || null,
            })),
          });
        }
        return tx.purchaseOrder.update({
          where: { id: orderId },
          data: {
            branchCode,
            supplierCode,
            supplierName,
            warehouseCode,
            totalAmount,
            ...(body.departmentCode !== undefined || body.department !== undefined
              ? { departmentCode: cleanText(body.departmentCode) || cleanText(body.department) || null }
              : {}),
            ...(body.orderDate !== undefined ? { orderDate: toDate(body.orderDate) } : {}),
            ...(body.expectedDate !== undefined ? { expectedDate: body.expectedDate ? toDate(body.expectedDate) : null } : {}),
            ...(body.note !== undefined ? { note: cleanText(body.note) || null } : {}),
          },
          include: { lines: { include: { item: true } } },
        });
      });

      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "UPDATE_ORDER", entityType: "PurchaseOrder", entityId: result.id, entityCode: result.code, branchCode: result.branchCode, metadata: { changedFields: Object.keys(body).filter((field) => field !== "action" && field !== "orderId"), totalAmount, lines: result.lines.length } });
      return NextResponse.json(result);
    }

    if (action === "UPDATE_QUOTE") {
      const quoteId = cleanText(body.quoteId) || cleanText(body.id);
      if (!quoteId) businessError("Thiếu báo giá cần sửa");
      const quote = await prisma.supplierQuote.findUnique({
        where: { id: quoteId },
        include: { request: { include: { orders: { where: liveOrdersWhere } } } },
      });
      if (!quote) businessError("Không tìm thấy báo giá");
      assertBranchAccess(auth.session, quote.request.branchCode);
      if (quote.isSelected) {
        businessError(`Báo giá của ${quote.supplierName} đã được chọn nên không thể sửa. Hãy bỏ chọn trước khi cập nhật.`);
      }
      if (quote.request.orders.length > 0 || lockedRequestStatuses.includes(quote.request.status)) {
        businessError(`Đề nghị mua hàng ${quote.request.code} đã chốt nên không thể sửa báo giá.`);
      }

      const supplierName = body.supplierName !== undefined ? cleanText(body.supplierName) : quote.supplierName;
      if (!supplierName) businessError("Tên nhà cung cấp không được để trống");
      const deliveryDays = body.deliveryDays !== undefined ? toNumber(body.deliveryDays) : null;
      if (body.deliveryDays !== undefined && deliveryDays !== null && deliveryDays < 0) {
        businessError("Số ngày giao hàng không được âm");
      }

      const nextLines = body.lines !== undefined ? await withPurchaseUnits(editableLines(body.lines)) : null;
      const vatRates = quoteVatRates(body.lines);
      const totalAmount = nextLines
        ? nextLines.reduce((sum, line) => sum + line.quantity * line.unitCost, 0)
        : quote.totalAmount;

      const result = await prisma.$transaction(async (tx) => {
        if (nextLines) {
          await tx.supplierQuoteLine.deleteMany({ where: { quoteId } });
          await tx.supplierQuoteLine.createMany({
            data: nextLines.map((line) => ({
              quoteId,
              itemId: line.itemId,
              quantity: line.quantity,
              unitCost: line.unitCost,
              totalCost: line.quantity * line.unitCost,
              vatRate: vatRates.get(line.itemId) ?? null,
              unitCode: line.unitCode,
              conversionRate: line.conversionRate,
            })),
          });
        }
        return tx.supplierQuote.update({
          where: { id: quoteId },
          data: {
            supplierName,
            totalAmount,
            ...(body.quotationDate !== undefined ? { quotationDate: toDate(body.quotationDate) } : {}),
            ...(body.deliveryDays !== undefined ? { deliveryDays: deliveryDays || null } : {}),
            ...(body.paymentTerms !== undefined ? { paymentTerms: cleanText(body.paymentTerms) || null } : {}),
            ...(body.note !== undefined ? { note: cleanText(body.note) || null } : {}),
          },
          include: { lines: { include: { item: true } } },
        });
      });

      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "UPDATE_QUOTE", entityType: "SupplierQuote", entityId: result.id, entityCode: result.supplierCode, branchCode: quote.request.branchCode, metadata: { requestId: quote.requestId, totalAmount, lines: result.lines.length } });
      return NextResponse.json(result);
    }

    // Huỷ lần nhận hàng mới nhất của PO (khách 26/10/2026) — gọi từ màn Mua hàng (theo PO) hoặc từ phiếu
    // nhập NM-… ở màn Kho (theo phiếu). Xem lib/purchase-receipt-cancel.ts.
    if (action === "CANCEL_RECEIPT") {
      const orderId = cleanText(body.orderId);
      const stockTransactionId = cleanText(body.stockTransactionId);
      if (!orderId && !stockTransactionId) businessError("Thiếu PO hoặc phiếu nhập cần huỷ lần nhận");
      const target = orderId
        ? await prisma.purchaseOrder.findUnique({ where: { id: orderId }, select: { branchCode: true, warehouseCode: true } })
        : await prisma.inventoryTransaction.findUnique({ where: { id: stockTransactionId }, select: { branchCode: true, warehouseCode: true } });
      if (!target) businessError("Không tìm thấy PO / phiếu nhập");
      assertBranchAccess(auth.session, target.branchCode);
      assertWarehouseAccess(auth.session, target.warehouseCode);
      const result = await prisma.$transaction(
        (tx) => cancelPurchaseReceipt(tx, { orderId: orderId || null, stockTransactionId: stockTransactionId || null, actor: auth.session.name }),
        { timeout: 60000 },
      );
      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "CANCEL_RECEIPT", entityType: "PurchaseOrder", entityCode: result.orderCode, branchCode: result.branchCode, metadata: result });
      return NextResponse.json(result);
    }

    if (action !== "RECEIVE_ORDER" && action !== "RECEIVE_ORDERS") businessError("Thao tác cập nhật không hợp lệ");

    // RECEIVE_ORDER: một PO (màn Mua hàng). RECEIVE_ORDERS: nhiều PO cùng NCC từ form Nhập kho (khách
    // 27/10/2026) — kiểm hết trước, ghi chung một transaction: lỗi ở PO nào thì không PO nào được nhận.
    // Cả lượt ra MỘT phiếu nhập NM (khách chốt lại cùng ngày), nên các PO phải cùng kho nhận.
    const inputs = action === "RECEIVE_ORDERS"
      ? (Array.isArray(body.orders) ? (body.orders as Array<Record<string, unknown>>) : [])
      : [body as Record<string, unknown>];
    if (inputs.length === 0) businessError("Chưa chọn PO cần nhận");
    const receivedDate = toDate(body.receivedDate);
    const plans: ReceivePlan[] = [];
    for (const input of inputs) plans.push(await prepareOrderReceive(auth.session, input, receivedDate));
    if (new Set(plans.map((plan) => plan.order.id)).size !== plans.length) businessError("Có PO được chọn hai lần");
    if (new Set(plans.map((plan) => plan.order.supplierCode || "")).size > 1) businessError("Nhận gộp chỉ cho các PO cùng một nhà cung cấp");
    if (new Set(plans.map((plan) => `${plan.order.branchCode}|${plan.order.warehouseCode}`)).size > 1) {
      businessError(`Nhận gộp một phiếu nhập chỉ cho các PO cùng kho nhận — ${plans.map((plan) => `${plan.order.code}: ${plan.order.warehouseCode}`).join(", ")}. Nhận riêng từng kho.`);
    }

    // Chi phí mua hàng (vận chuyển, bốc xếp...) khai lúc nhận PO (khách 26/10/2026): như phiếu Nhập mua
    // bên Kho — ghi trên phiếu NM, phân bổ vào giá nhập theo tiền hàng từng dòng; phần của dòng PO nào
    // cộng vào công nợ NCC của PO đó.
    const purchaseCost = Math.max(0, toNumber(body.purchaseCost) || 0);
    if (purchaseCost > 0 && plans.every((plan) => plan.stockLines.length === 0)) {
      businessError("Chi phí mua hàng chỉ phân bổ được vào hàng nhập kho — lần nhận này chỉ có Tài sản/CCDC.");
    }

    const note = cleanText(body.note);
    const results = await prisma.$transaction(
      (tx) => postOrdersReceive(tx, auth.session, plans, receivedDate, note, purchaseCost),
      { timeout: 60000 },
    );

    for (const [index, plan] of plans.entries()) {
      const result = results[index];
      await writeAuditLog({ session: auth.session, module: "PROCUREMENT", action: "RECEIVE_ORDER", entityType: "PurchaseOrder", entityId: plan.order.id, entityCode: plan.order.code, branchCode: plan.order.branchCode, metadata: { receiptId: result.stockTransaction?.id || null, receiptCode: result.stockTransaction?.code || null, assetsCreated: result.assetsCreated, lines: plan.receiveLines.length, batchOrders: plans.length > 1 ? plans.map((row) => row.order.code) : undefined } });
    }
    // Trả cả phiếu kho lẫn số tài sản/CCDC đã tạo để màn hình báo đúng "hàng đi đâu".
    const receipts = plans.map((plan, index) => ({
      orderCode: plan.order.code,
      warehouseCode: plan.order.warehouseCode,
      receiptCode: results[index].stockTransaction?.code || null,
      assetsCreated: results[index].assetsCreated,
    }));
    return NextResponse.json({
      stockTransaction: results[0].stockTransaction,
      receiptCode: [...new Set(receipts.map((row) => row.receiptCode).filter(Boolean))].join(", ") || null,
      assetsCreated: receipts.reduce((sum, row) => sum + row.assetsCreated, 0),
      receipts,
    });
  } catch (error) {
    const result = apiError(error);
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}

/**
 * Xoá mềm chứng từ mua hàng.
 * query: ?type=REQUEST|ORDER|QUOTE&id=<id>&reason=<lý do>
 */
export async function DELETE(request: Request) {
  try {
    const auth = requireMenuAction(request, menuHref, "delete");
    if (!auth.ok) return auth.response;

    const { searchParams } = new URL(request.url);
    const type = (cleanText(searchParams.get("type")) || cleanText(searchParams.get("entity"))).toUpperCase();
    const id = cleanText(searchParams.get("id"));
    const reason = cleanText(searchParams.get("reason")) || null;
    if (!id) businessError("Thiếu ID chứng từ cần xoá");

    if (["REQUEST", "PR", "PURCHASE_REQUEST", "PURCHASEREQUEST"].includes(type)) {
      const pr = await prisma.purchaseRequest.findUnique({
        where: { id },
        include: { orders: { where: liveOrdersWhere } },
      });
      if (!pr) businessError("Không tìm thấy đề nghị mua hàng");
      assertBranchAccess(auth.session, pr.branchCode);
      if (lockedRequestStatuses.includes(pr.status)) {
        businessError(`Đề nghị mua hàng ${pr.code} đang ở trạng thái ${pr.status} nên không thể xoá.`);
      }
      if (pr.orders.length > 0) {
        businessError(`Đề nghị mua hàng ${pr.code} đã sinh ${pr.orders.length} đơn mua hàng nên không thể xoá. Hãy xoá đơn mua hàng trước.`);
      }
      const deleted = await softDeleteRecord({ model: "PurchaseRequest", id, session: auth.session, reason });
      await resolveEntityNotifications("PurchaseRequest", id);
      return NextResponse.json(deleted);
    }

    if (["ORDER", "PO", "PURCHASE_ORDER", "PURCHASEORDER"].includes(type)) {
      const order = await prisma.purchaseOrder.findUnique({
        where: { id },
        include: { lines: true, payable: true },
      });
      if (!order) businessError("Không tìm thấy đơn mua hàng");
      assertBranchAccess(auth.session, order.branchCode);
      assertWarehouseAccess(auth.session, order.warehouseCode);
      if (order.approvedAt || lockedOrderStatuses.includes(order.status)) {
        businessError(`Đơn mua hàng ${order.code} đã được duyệt nên không thể xoá.`);
      }
      const receivedQuantity = order.lines.reduce((sum, line) => sum + line.receivedQuantity, 0);
      if (receivedQuantity > 0) {
        businessError(`Đơn mua hàng ${order.code} đã nhận hàng vào kho nên không thể xoá. Hãy lập phiếu xuất trả hàng thay vì xoá.`);
      }
      if (order.payable) {
        businessError(`Đơn mua hàng ${order.code} đã sinh công nợ phải trả nhà cung cấp nên không thể xoá. Hãy tất toán công nợ trước.`);
      }
      const deleted = await softDeleteRecord({ model: "PurchaseOrder", id, session: auth.session, reason });
      // Trả yêu cầu mua nguồn về trạng thái chờ mua hàng: lập PO đã đẩy nó sang ORDERED (khoá
      // sửa/xoá), xoá PO mà không trả lại thì phiếu kẹt vĩnh viễn dù không còn đơn nào.
      // PR còn PO khác thì chỉ phần của PO này mở lại (openRequestLines).
      if (order.requestId) {
        await prisma.purchaseRequest.updateMany({ where: { id: order.requestId, status: "ORDERED" }, data: { status: "APPROVED" } });
      }
      return NextResponse.json(deleted);
    }

    if (["TEMPLATE", "PURCHASE_REQUEST_TEMPLATE", "PURCHASEREQUESTTEMPLATE"].includes(type)) {
      const template = await prisma.purchaseRequestTemplate.findUnique({ where: { id } });
      if (!template) businessError("Không tìm thấy mẫu yêu cầu mua hàng");
      assertTemplateBranchAccess(auth.session, template.branchCode);
      return NextResponse.json(await softDeleteRecord({ model: "PurchaseRequestTemplate", id, session: auth.session, reason }));
    }

    if (["QUOTE", "SUPPLIER_QUOTE", "SUPPLIERQUOTE"].includes(type)) {
      const quote = await prisma.supplierQuote.findUnique({
        where: { id },
        include: { request: { include: { orders: { where: liveOrdersWhere } } } },
      });
      if (!quote) businessError("Không tìm thấy báo giá nhà cung cấp");
      assertBranchAccess(auth.session, quote.request.branchCode);
      if (quote.isSelected) {
        businessError(`Báo giá của ${quote.supplierName} đang được chọn cho ${quote.request.code} nên không thể xoá. Hãy chọn báo giá khác trước.`);
      }
      if (quote.request.orders.length > 0 || lockedRequestStatuses.includes(quote.request.status)) {
        businessError(`Đề nghị mua hàng ${quote.request.code} đã chốt nên không thể xoá báo giá kèm theo.`);
      }
      return NextResponse.json(await softDeleteRecord({ model: "SupplierQuote", id, session: auth.session, reason }));
    }

    if (["PRICE_LIST", "SUPPLIER_PRICE_LIST", "SUPPLIERPRICELIST"].includes(type)) {
      const list = await prisma.supplierPriceList.findUnique({ where: { id } });
      if (!list) businessError("Không tìm thấy bảng giá");
      assertPriceListBranch(auth.session, list.branchCode);
      return NextResponse.json(await softDeleteRecord({ model: "SupplierPriceList", id, session: auth.session, reason }));
    }

    return businessError(`Loại chứng từ "${type || "(trống)"}" không được hỗ trợ. Dùng type=REQUEST, ORDER, QUOTE, TEMPLATE hoặc PRICE_LIST.`);
  } catch (error) {
    if (error instanceof SoftDeleteError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    const result = apiError(error);
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}
