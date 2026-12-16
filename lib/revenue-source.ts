/**
 * Nhóm doanh thu (revenueSource) của từng dòng doanh thu POS.
 *
 * File POS của khách có cột "Nhóm doanh thu" nhưng để trống toàn bộ (ghi "-"), trong khi
 * revenueSource chính là categoryCode của dòng Có 511 khi ghi sổ (lib/accounting.ts) và là
 * căn cứ suy bộ phận Bếp/Bar khi mã hàng chưa gán nhóm (lib/revenue-department.ts).
 * Vì vậy nhóm doanh thu được khai một lần trên DANH MỤC MẶT HÀNG (InventoryItem.revenueGroup,
 * chọn từ danh mục Thu/Chi nhóm NHÓM DOANH THU — không phải mọi loại thu quỹ) rồi import tra
 * theo mã hàng.
 *
 * File của khách còn ghi cột này bằng CHỮ ("ĐỒ ĂN" / "ĐỒ UỐNG") thay vì mã danh mục, mà chữ
 * đó không phải categoryCode nào nên doanh thu rơi vào "Chưa phân loại". Vì vậy giá trị trong
 * file được quy về mã danh mục Thu trước khi dùng (loadRevenueCategoryIndex): khớp mã -> khớp
 * tên -> khớp TỪ KHOÁ người dùng tự khai trên danh mục (MasterDataItem.matchKeywords, sửa ngay
 * trên màn hình Cài đặt > Danh mục Thu/Chi) -> nhận dạng sẵn có (đồ ăn = bếp, đồ uống = bar).
 * Chữ không quy được về mã nào thì coi như chưa khai để danh mục mặt hàng được quyền điền.
 *
 * Thứ tự ưu tiên: mã suy từ giá trị trong file -> danh mục mặt hàng -> chữ thô trong file.
 */

import type { Prisma } from "@prisma/custom-client";
import { isRevenueGroupCategory } from "@/lib/voucher-rules";
import { REVENUE_COMPONENT_CATEGORIES, REVENUE_SVC_CATEGORY_CODE, REVENUE_VAT_CATEGORY_CODE } from "@/lib/revenue-pos-journal";

/**
 * Ô "trống" trên file POS không phải lúc nào cũng là chuỗi rỗng: bản xuất của khách điền "-",
 * chỗ khác điền "n/a". Coi các giá trị này là chưa khai để danh mục mặt hàng được quyền điền.
 */
const blankMarkers = new Set(["", "-", "--", "---", "N/A", "NA", "NULL", "NONE", "KHONG", "KHÔNG"]);

/** Trả về giá trị nhóm doanh thu thật sự có trong file, hoặc "" nếu ô đó coi như bỏ trống. */
export function cleanRevenueSourceInput(value: unknown) {
  const text = String(value ?? "").trim();
  return blankMarkers.has(text.toUpperCase()) ? "" : text;
}

export type RevenueSourceResolver = (productCode?: string | null) => string;

type ItemLookupClient = Pick<Prisma.TransactionClient, "inventoryItem">;

/**
 * Nạp sẵn map mã hàng -> nhóm doanh thu cho một danh sách mã hàng rồi trả về resolver đồng bộ,
 * dùng được cả trong transaction import lẫn script backfill (script chạy PrismaClient thô nên
 * phải lọc deletedAt tường minh, không có extension xoá mềm).
 */
export async function buildRevenueSourceResolver(client: ItemLookupClient, productCodes: string[]): Promise<RevenueSourceResolver> {
  const codes = [...new Set(productCodes.map((code) => (code || "").toUpperCase()).filter(Boolean))];
  const items = codes.length > 0
    ? await client.inventoryItem.findMany({
        where: { code: { in: codes }, deletedAt: null, revenueGroup: { not: null } },
        select: { code: true, revenueGroup: true },
      })
    : [];
  const byProduct = new Map(items.map((item) => [item.code.toUpperCase(), item.revenueGroup || ""]));
  return (productCode) => (productCode ? byProduct.get(productCode.toUpperCase()) || "" : "");
}

/**
 * Gộp hai nguồn theo đúng thứ tự ưu tiên — dùng chung cho import và backfill.
 *
 * Nhóm doanh thu khai trên DANH MỤC MẶT HÀNG thắng chữ trong file (chị Bình chốt 15/11/2026: "lấy
 * theo trên mặt hàng, để user có cái nhìn là phải đúng từ bước nào"). POS gắn nhầm "ĐỒ UỐNG" cho
 * 155 phần Mì Ý Bò Đút Lò tháng 8–9 nên Sốt Bolonaise / Heo Xay bị rã ở kho Bar. Mặt hàng chưa
 * khai nhóm thì vẫn lấy theo file như trước. Danh mục khai sai thì báo cáo sai theo — khách tự
 * rà lại danh mục (danh sách món lệch đã gửi khách 15/11).
 */
export function pickRevenueSource(fileValue: unknown, catalogValue: string, index?: RevenueCategoryIndex) {
  if (catalogValue) return catalogValue;
  const fromFile = cleanRevenueSourceInput(fileValue);
  if (!fromFile) return "";
  if (!index) return fromFile;
  // Chữ tự do không tra được về mã danh mục nào ("Set combo", "Khác"...) thì nhường danh mục
  // mặt hàng; hết đường mới giữ lại chữ thô để báo cáo còn thấy dữ liệu gốc mà đối chiếu.
  return index.toCode(fromFile) || catalogValue || fromFile;
}

/**
 * Loại món suy từ chữ tự do — nền của cả nhóm doanh thu lẫn bộ phận Bếp/Bar.
 * SERVICE là dịch vụ / phụ thu (spec 04/09/2026: "Dịch vụ" lên Doanh thu phụ thu) — không có
 * bộ phận Bếp/Bar và không theo dõi tồn kho.
 */
export type RevenueKind = "FOOD" | "DRINK" | "SERVICE";

/** "ĐỒ ĂN" -> "DO AN", "REV_FOOD" -> "REV FOOD": bỏ dấu, hoa hết, mọi ký tự lạ thành khoảng trắng. */
function normalizeKindText(value: unknown) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();
}

/**
 * Nhận dạng "đồ ăn" (bếp) hay "đồ uống" (bar) từ chữ tự do: dùng cho cả giá trị trong file POS
 * lẫn tên/mã danh mục Thu. "AN" và "UONG" phải khớp NGUYÊN TỪ, vì "DOANH thu" có chứa "an".
 * Chữ mang cả hai vế ("ăn uống") là danh mục gộp, không suy bừa về một bên.
 */
export function revenueKindFromText(value: unknown): RevenueKind | null {
  const text = normalizeKindText(value);
  if (!text) return null;
  const food = /\bAN\b/.test(text) || text.includes("FOOD") || text.includes("KITCHEN") || text.includes("BEP") || text.includes("AM THUC");
  const drink = /\bUONG\b/.test(text) || text.includes("DRINK") || text.includes("BEVERAGE") || text.includes("BAR") || text.includes("NUOC");
  if (food && drink) return null;
  if (food) return "FOOD";
  if (drink) return "DRINK";
  // "Dịch vụ", "Phụ thu", "Service charge"... — chỉ khi không dính chữ ăn/uống nào.
  // "REV_PHU" là mã nhóm "DT Phụ Thu" khách setup ở Nhóm hạng mục P&L (23/11/2026).
  if (/\bDICH VU\b|\bPHU THU\b|\bREV PHU\b|SERVICE|SURCHARGE/.test(text)) return "SERVICE";
  return null;
}

/**
 * Nhóm doanh thu GÁN ĐƯỢC CHO MẶT HÀNG (khách báo 03/10/2026 ô chọn "không đúng"): chỉ nhóm món
 * nhận ra loại Bếp / Bar / Phụ thu. Bỏ phần tách của POS (SVC, thuế GTGT, điều chỉnh) và nhóm
 * chung không suy được loại món ("Doanh thu nhà hàng").
 */
export function isItemRevenueGroup(category: { code: string; name: string; group?: string | null }) {
  if (!isRevenueGroupCategory(category.group)) return false;
  if (REVENUE_COMPONENT_CATEGORIES.some((component) => component.code === category.code.toUpperCase())) return false;
  return revenueKindFromText(`${category.code} ${category.name}`) !== null;
}

/** Chữ phụ thu hay gặp trên file của khách mà bộ nhận dạng loại món không bắt ("Khăn lạnh"). */
export function isSurchargeItemText(value: unknown) {
  return /\bKHAN LANH\b|\bKHAN UOT\b/.test(normalizeKindText(value));
}

/** Quy chữ trong file về mã danh mục Thu. Trả "" khi không nhận ra. */
export type RevenueCategoryIndex = { toCode: (value: unknown) => string };

export type CategoryLookupClient = Pick<Prisma.TransactionClient, "masterDataItem">;

/** Mã ưu tiên khi danh mục có nhiều nhóm cùng loại món, để kết quả không phụ thuộc thứ tự alphabet. */
const preferredCodes: Record<RevenueKind, string[]> = {
  FOOD: ["REV_FOOD", "REV_KITCHEN", "REV_BEP"],
  DRINK: ["REV_DRINK", "REV_BAR"],
  SERVICE: ["REV_SERVICE", "REV_PHU", "REV_PHUTHU", "REV_SURCHARGE", "REV_DICHVU"],
};

/**
 * Nạp danh mục Thu đang hoạt động rồi trả về bộ quy đổi chữ -> mã.
 * deletedAt lọc tường minh vì script backfill chạy PrismaClient thô, không có extension xoá mềm.
 */
export async function loadRevenueCategoryIndex(client: CategoryLookupClient): Promise<RevenueCategoryIndex> {
  const categories = await client.masterDataItem.findMany({
    where: { type: "REVENUE_EXPENSE_CATEGORY", status: "ACTIVE", deletedAt: null },
    select: { code: true, name: true, group: true, matchKeywords: true },
    orderBy: { code: "asc" },
  });
  // Chỉ danh mục khai là NHÓM DOANH THU mới được nhận: danh mục Chi thì chữ "bar" dính vào phí
  // bar, còn loại thu quỹ (thu tiền thừa, thu đặt cọc...) tuy là tiền vào nhưng không phải
  // doanh thu, quy chữ trong file POS về đó là sai ngay từ gốc.
  const revenueCategories = categories.filter((category) => isRevenueGroupCategory(category.group));
  const byCode = new Map(revenueCategories.map((category) => [category.code.toUpperCase(), category.code] as const));
  const byName = new Map(revenueCategories.map((category) => [normalizeKindText(category.name), category.code] as const).filter(([name]) => name));
  // Từ khoá khai tay thắng cả nhận dạng sẵn có: khách tự dạy hệ thống đọc file của mình.
  // Hai danh mục khai trùng một từ khoá thì danh mục có mã đứng trước giữ từ khoá đó.
  const byKeyword = new Map<string, string>();
  for (const category of revenueCategories) {
    for (const keyword of splitMatchKeywords(category.matchKeywords)) {
      if (!byKeyword.has(keyword)) byKeyword.set(keyword, category.code);
    }
  }
  const byKind = new Map<RevenueKind, string>();
  for (const kind of ["FOOD", "DRINK", "SERVICE"] as RevenueKind[]) {
    const matched = revenueCategories.filter((category) => revenueKindFromText(`${category.code} ${category.name}`) === kind);
    const picked = preferredCodes[kind].map((code) => matched.find((category) => category.code.toUpperCase() === code)).find(Boolean) || matched[0];
    if (picked) byKind.set(kind, picked.code);
  }
  return {
    toCode(value) {
      const text = cleanRevenueSourceInput(value);
      if (!text) return "";
      const normalized = normalizeKindText(text);
      const exact = byCode.get(text.toUpperCase()) || byName.get(normalized) || byKeyword.get(normalized);
      if (exact) return exact;
      const kind = revenueKindFromText(text);
      return (kind && byKind.get(kind)) || "";
    },
  };
}

export type ItemRevenueOption = { code: string; name: string; kind: RevenueKind };

/**
 * Các nhóm doanh thu chọn được cho MẶT HÀNG: danh mục nhóm món đang hoạt động, loại món nào chưa
 * có danh mục thì lấy nhóm dự phòng y như P&L (REVENUE_PNL_GROUP_FALLBACKS). VPS của khách đã xoá
 * REV_FOOD / REV_DRINK (06/08/2026) nên trước đây ô chọn chỉ còn SVC / thuế / phụ thu — 03/10/2026.
 */
export async function loadItemRevenueOptions(client: CategoryLookupClient): Promise<ItemRevenueOption[]> {
  const categories = await client.masterDataItem.findMany({
    where: { type: "REVENUE_EXPENSE_CATEGORY", status: "ACTIVE", deletedAt: null },
    select: { code: true, name: true, group: true },
    orderBy: { code: "asc" },
  });
  const options: ItemRevenueOption[] = categories
    .filter((category) => isItemRevenueGroup(category))
    .map((category) => ({ code: category.code, name: category.name, kind: revenueKindFromText(`${category.code} ${category.name}`) as RevenueKind }));
  const order: RevenueKind[] = ["FOOD", "DRINK", "SERVICE"];
  for (const kind of order) {
    const fallback = REVENUE_PNL_GROUP_FALLBACKS[kind];
    if (!options.some((option) => option.kind === kind) && !options.some((option) => option.code === fallback.code)) {
      options.push({ ...fallback, kind });
    }
  }
  return options.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.code.localeCompare(b.code));
}

/**
 * Quy cột "Nhóm doanh thu" của file danh mục mặt hàng về mã nhóm — dùng chung bước xem trước và
 * bước ghi. Nhận mã, tên, từ khoá khai tay, chữ "Đồ ăn / Đồ uống / Phụ thu" và "Khăn lạnh"; chỉ
 * ra nhóm trong loadItemRevenueOptions (03/10/2026).
 */
export async function loadItemRevenueGroupResolver(client: CategoryLookupClient) {
  const [index, options] = await Promise.all([loadRevenueCategoryIndex(client), loadItemRevenueOptions(client)]);
  const byCode = new Map(options.map((option) => [option.code.toUpperCase(), option]));
  return (value: unknown): { code: string | null; error?: string } => {
    const text = cleanRevenueSourceInput(value);
    if (!text) return { code: null };
    const direct = byCode.get(text.toUpperCase()) || byCode.get(index.toCode(text).toUpperCase());
    if (direct) return { code: direct.code };
    const kind = revenueKindFromText(text) || (isSurchargeItemText(text) ? "SERVICE" : null);
    const byKind = kind ? options.find((option) => option.kind === kind) : null;
    if (byKind) return { code: byKind.code };
    return { code: null, error: `Nhóm doanh thu [${text}] không phải nhóm món — ghi Đồ ăn / Đồ uống / Phụ thu hoặc mã ${options.map((option) => option.code).join(", ")}` };
  };
}

/**
 * Nhóm doanh thu hiển thị dưới dòng "Doanh thu" của P&L.
 *
 * Spec khách 06/09/2026: dòng Doanh thu chỉ được có 5 nhóm — Doanh thu bếp / bar / phụ thu
 * (cột "Doanh thu − Giảm giá" cắt theo nhóm doanh thu Đồ ăn / Đồ uống / Dịch vụ), cộng
 * "Doanh thu SVC" (cột SVC) và "Doanh thu thuế GTGT" (cột Thuế). Doanh thu KHÁC với loại thu:
 * phiếu thu quỹ không bao giờ được đứng ở đây.
 *
 * Cột nhóm doanh thu trong file POS là chữ tự do ("ĐỒ ĂN", "Set combo", "REV_FOOD"...), nên
 * P&L quy về LOẠI MÓN chứ không lấy thẳng chữ đó làm nhóm — nếu không, mỗi cách gõ lại đẻ ra
 * một nhóm mới và bảng có 9 dòng doanh thu như bản trước.
 */
export const REVENUE_PNL_GROUP_FALLBACKS: Record<RevenueKind, { code: string; name: string }> = {
  FOOD: { code: "REV_FOOD", name: "Doanh thu bếp" },
  DRINK: { code: "REV_BAR", name: "Doanh thu bar" },
  SERVICE: { code: "REV_SERVICE", name: "Doanh thu phụ thu" },
};

/** Rổ cho dòng import mà chữ nhóm doanh thu không quy được về món nào — để tiền không rơi mất. */
export const REVENUE_PNL_UNCLASSIFIED = { code: "REV_UNCLASSIFIED", name: "Chưa phân loại nhóm doanh thu" } as const;

export type RevenuePnlGroup = { code: string; name: string };
export type RevenuePnlGroupResolver = {
  /** Nhóm P&L của một dòng import: luôn là một trong ba nhóm món, hoặc rổ chưa phân loại. */
  groupOf: (revenueSource: unknown) => RevenuePnlGroup;
  /**
   * Năm nhóm cố định của dòng Doanh thu (bếp / bar / phụ thu / SVC / thuế GTGT) — nạp sẵn vào
   * cây P&L để tháng chưa có doanh thu vẫn thấy đủ nhóm, và để treo kênh bán bên dưới.
   */
  seedGroups: RevenuePnlGroup[];
  /** Danh mục cần nạp thêm vào cây P&L để nhóm hiện đúng tên thay vì mã trơ. */
  categories: RevenuePnlGroup[];
};

/**
 * Bộ quy nhóm doanh thu cho P&L. Ưu tiên mã danh mục của chính khách (tra "Đồ ăn"/"Đồ uống"/
 * "Dịch vụ" qua loadRevenueCategoryIndex nên nhận cả từ khoá họ tự khai); khách chưa có danh
 * mục nào cho loại món đó thì dùng mã dự phòng để bảng vẫn đủ 5 dòng.
 */
export async function loadRevenuePnlGroups(client: CategoryLookupClient): Promise<RevenuePnlGroupResolver> {
  const [index, categories] = await Promise.all([
    loadRevenueCategoryIndex(client),
    client.masterDataItem.findMany({
      where: { type: "REVENUE_EXPENSE_CATEGORY", deletedAt: null },
      select: { code: true, name: true },
    }),
  ]);
  const nameByCode = new Map(categories.map((category) => [category.code.toUpperCase(), category.name]));
  const samples: Array<[RevenueKind, string]> = [["FOOD", "Đồ ăn"], ["DRINK", "Đồ uống"], ["SERVICE", "Dịch vụ"]];
  const groupByKind = new Map<RevenueKind, RevenuePnlGroup>();
  for (const [kind, sample] of samples) {
    const fallback = REVENUE_PNL_GROUP_FALLBACKS[kind];
    const code = index.toCode(sample) || fallback.code;
    groupByKind.set(kind, { code, name: nameByCode.get(code.toUpperCase()) || fallback.name });
  }
  // Chữ trong file quy thẳng ra loại món; là mã danh mục thì đọc tiếp TÊN của danh mục đó
  // ("REV_KITCHEN" một mình không có chữ ăn/bếp nào, nhưng tên "Doanh thu bếp" thì có).
  const kindOf = (revenueSource: unknown): RevenueKind | null => {
    const direct = revenueKindFromText(revenueSource);
    if (direct) return direct;
    const code = String(revenueSource ?? "").trim().toUpperCase();
    const name = code ? nameByCode.get(code) : undefined;
    return name ? revenueKindFromText(`${code} ${name}`) : null;
  };
  // Hai dòng doanh thu đứng riêng: SVC và thuế GTGT. Lấy tên trên danh mục nếu khách đã có,
  // không thì tên mặc định — bảng vẫn đủ 5 nhóm thay vì hiện mã trơ.
  const componentGroups = REVENUE_COMPONENT_CATEGORIES
    .filter((category) => category.code === REVENUE_SVC_CATEGORY_CODE || category.code === REVENUE_VAT_CATEGORY_CODE)
    .map((category) => ({ code: category.code, name: nameByCode.get(category.code.toUpperCase()) || category.name }));
  const seedGroups = [...groupByKind.values(), ...componentGroups];
  return {
    groupOf(revenueSource) {
      const kind = kindOf(revenueSource);
      return (kind && groupByKind.get(kind)) || { ...REVENUE_PNL_UNCLASSIFIED };
    },
    seedGroups,
    categories: [...seedGroups, { ...REVENUE_PNL_UNCLASSIFIED }],
  };
}

/**
 * Mã các nhóm doanh thu khai "không theo dõi tồn kho" trên danh mục Thu/Chi (viết hoa).
 *
 * Phụ thu / dịch vụ / thuê không gian bán ra không rút thứ gì khỏi kho, nhưng file POS vẫn ghi
 * chúng thành dòng có mã hàng + số lượng nên trước đây bị đẩy vào hàng chờ "Rã nguyên liệu":
 * nút Rã hoặc báo lỗi không tìm thấy mặt hàng, hoặc xuất bán thẳng làm tồn âm. Khai cờ trên
 * danh mục là đủ cho cả cụm mã cùng nhóm, không phải khai lại từng mã hàng.
 * deletedAt lọc tường minh vì script backfill chạy PrismaClient thô, không có extension xoá mềm.
 */
export async function loadNonInventoryRevenueGroups(client: CategoryLookupClient): Promise<Set<string>> {
  const categories = await client.masterDataItem.findMany({
    where: { type: "REVENUE_EXPENSE_CATEGORY", skipInventory: true, deletedAt: null },
    select: { code: true, group: true },
  });
  // Cờ chỉ có nghĩa với nhóm doanh thu: loại thu quỹ và danh mục Chi không bao giờ đi kèm mã hàng.
  return new Set(categories.filter((category) => isRevenueGroupCategory(category.group)).map((category) => category.code.toUpperCase()));
}

/**
 * Dòng doanh thu này có phải theo dõi tồn kho (vào hàng chờ rã nguyên liệu) không.
 * Chưa quy được về mã danh mục nào thì vẫn coi là có, để không bỏ sót hàng thật.
 */
export function tracksInventory(revenueSource: unknown, nonInventoryGroups: Set<string>) {
  const code = String(revenueSource ?? "").trim().toUpperCase();
  if (!code) return true;
  if (nonInventoryGroups.has(code)) return false;
  // Nhóm "Dịch vụ" (spec 04/09/2026) không theo dõi tồn kho kể cả khi chưa ai khai cờ hay chưa
  // có danh mục: file ghi chữ "DỊCH VỤ" hoặc mã REV_SERVICE đều nhận ra bằng loại món.
  return revenueKindFromText(code) !== "SERVICE";
}

/**
 * Danh mục Thu cho nhóm "Dịch vụ" của file POS (spec 04/09/2026: Dịch vụ -> Doanh thu phụ thu).
 * Là nhóm doanh thu lên dòng 1 của P&L nhưng không theo dõi tồn kho.
 */
export const REVENUE_SERVICE_CATEGORY = {
  code: "REV_SERVICE",
  name: "Doanh thu phụ thu",
  note: "Nhóm doanh thu Dịch vụ trên file POS (phụ thu, không theo dõi tồn kho) — tự tạo khi import doanh thu",
} as const;

/**
 * Bảo đảm có đủ danh mục Thu mà import / ghi sổ doanh thu POS cần: ba dòng tách riêng khi ghi
 * sổ (Doanh thu SVC, Doanh thu thuế GTGT, Điều chỉnh) tra theo MÃ; nhóm "Dịch vụ" tra theo LOẠI
 * MÓN — khách đã có danh mục phụ thu mang mã riêng (REV_PHU, "Doanh Thu Phụ Thu"...) thì dùng
 * của họ, không đẻ thêm REV_SERVICE trùng nghĩa. Chỉ tạo khi thiếu; tên người dùng đã sửa trên
 * màn Danh mục giữ nguyên. Không có bước này, chữ "DỊCH VỤ" trong file không quy được về mã nào,
 * doanh thu dịch vụ rơi vào "Chưa phân loại" trên P&L.
 */
export async function ensureRevenueCategories(client: CategoryLookupClient) {
  const codes = [...REVENUE_COMPONENT_CATEGORIES.map((category) => category.code), REVENUE_SERVICE_CATEGORY.code];
  // deletedAt: undefined: mã đã xoá mềm vẫn giữ khoá unique — không tạo lại kẻo lỗi trùng mã.
  const existing = await client.masterDataItem.findMany({ where: { type: "REVENUE_EXPENSE_CATEGORY", code: { in: codes }, deletedAt: undefined }, select: { code: true } });
  const present = new Set(existing.map((item) => item.code.toUpperCase()));
  for (const category of REVENUE_COMPONENT_CATEGORIES) {
    if (present.has(category.code)) continue;
    await client.masterDataItem.create({
      data: { type: "REVENUE_EXPENSE_CATEGORY", code: category.code, name: category.name, group: "REVENUE_SOURCE", skipInventory: true, note: category.note, status: "ACTIVE" },
    });
  }
  if (present.has(REVENUE_SERVICE_CATEGORY.code)) return;
  const index = await loadRevenueCategoryIndex(client);
  if (index.toCode("Dịch vụ")) return;
  await client.masterDataItem.create({
    data: { type: "REVENUE_EXPENSE_CATEGORY", code: REVENUE_SERVICE_CATEGORY.code, name: REVENUE_SERVICE_CATEGORY.name, group: "REVENUE_SOURCE", skipInventory: true, note: REVENUE_SERVICE_CATEGORY.note, status: "ACTIVE" },
  });
}

/** Ô từ khoá là chữ tự do: tách theo dấu phẩy, chấm phẩy, gạch đứng hoặc xuống dòng. */
export function splitMatchKeywords(value: unknown) {
  return String(value ?? "")
    .split(/[,;|\n\r]+/)
    .map((keyword) => normalizeKindText(keyword))
    .filter(Boolean);
}
