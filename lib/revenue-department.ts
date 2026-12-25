/**
 * Gắn doanh thu về bộ phận (DEPARTMENT: KIT/BAR/FOH...) — nền cho báo cáo ngân sách
 * nhân sự theo tỷ trọng từng bộ phận (feedback chị Bình 26/08/2026, report_Feedback.pdf).
 *
 * Thứ tự suy luận, dừng ở bước đầu tiên ra kết quả:
 *  1. Mã hàng -> InventoryItem.category (mã nhóm mặt hàng) -> MasterDataItem
 *     INVENTORY_ITEM_GROUP.subGroup (nhóm kho: "KHO BẾP"/"KHO BAR"/"KHO FOH") -> bộ phận.
 *  2. Nguồn doanh thu: REV_FOOD/bếp/"đồ ăn" -> KIT, REV_DRINK/bar/"đồ uống" -> BAR (file tổng
 *     hợp không có mã hàng — toàn bộ dữ liệu đang chạy thuộc dạng này).
 * Không suy được thì để null, báo cáo dồn vào "Chưa gán bộ phận" thay vì đoán bừa.
 */

import type { Prisma } from "@prisma/custom-client";
// Script backfill nạp thẳng file này bằng node nên phải chạy kèm ./scripts/register-alias.mjs
// để alias "@/" resolve được (xem package.json).
import { revenueKindFromText } from "@/lib/revenue-source";

/** Mã DEPARTMENT trong danh mục hiện hành (Team Bếp = KIT, không phải BEP). */
export const REVENUE_DEPARTMENT_CODES = { KITCHEN: "KIT", BAR: "BAR", FOH: "FOH" } as const;

function stripDiacritics(value: string) {
  return value.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "D");
}

/** "KHO BẾP" / "Kho bep" / "BEP" -> KIT; "KHO BAR" -> BAR; "KHO FOH"/"FOH" -> FOH. */
export function departmentFromWarehouseGroup(group: unknown): string | null {
  const normalized = stripDiacritics(String(group || "")).toUpperCase();
  if (!normalized) return null;
  if (normalized.includes("BEP") || normalized.includes("KITCHEN")) return REVENUE_DEPARTMENT_CODES.KITCHEN;
  if (normalized.includes("BAR")) return REVENUE_DEPARTMENT_CODES.BAR;
  if (normalized.includes("FOH")) return REVENUE_DEPARTMENT_CODES.FOH;
  return null;
}

/**
 * Tên bộ phận theo mã, nhận cả mã nội bộ KIT / BAR / FOH (doanh thu POS, giá vốn theo kho) khi
 * danh mục Bộ phận đặt mã khác — VD danh mục khai "BEP · Bộ phận Bếp" thì KIT cũng ra "Bộ phận
 * Bếp", không hiện trơ "KIT" trên chart COGS / doanh thu theo bộ phận.
 */
/**
 * Tên bộ phận gọn cho DÒNG DOANH THU (khách 20/10/2026): phòng ban đánh số "01. Team Bếp" thì
 * dòng doanh thu chỉ ghi "Bếp" — bỏ số thứ tự và tiền tố Team / Phòng / Bộ phận / Nhóm.
 */
export function shortDepartmentName(name: string) {
  const short = name.trim()
    .replace(/^\d+\s*[.)\-:]?\s*/, "")
    .replace(/^(team|bộ phận|bo phan|phòng ban|phong ban|phòng|phong|nhóm|nhom|tổ|to|khối|khoi)\s+/i, "")
    .trim();
  return short || name.trim();
}

export function departmentNameMap(departments: Array<{ code: string; name: string }>) {
  const names = new Map(departments.map((item) => [item.code, item.name]));
  for (const item of departments) {
    const alias = departmentFromWarehouseGroup(item.code) || departmentFromWarehouseGroup(item.name);
    if (alias && !names.has(alias)) names.set(alias, item.name);
  }
  // Bộ phận quản trị "Chung" ghi trên phiếu chi (lib/department-control) không phải phòng ban.
  if (!names.has("CHUNG")) names.set("CHUNG", "Chung");
  return names;
}

/**
 * REV_FOOD / "Doanh thu bếp" / "ĐỒ ĂN" -> KIT; REV_DRINK / "Doanh thu bar" / "ĐỒ UỐNG" -> BAR.
 * Dùng chung bộ nhận dạng loại món với nhóm doanh thu để hai chỗ không lệch luật nhau: dòng cũ
 * còn ghi chữ thô trong file vẫn suy được bộ phận.
 */
export function departmentFromRevenueSource(revenueSource: unknown): string | null {
  const kind = revenueKindFromText(revenueSource);
  if (kind === "FOOD") return REVENUE_DEPARTMENT_CODES.KITCHEN;
  if (kind === "DRINK") return REVENUE_DEPARTMENT_CODES.BAR;
  return null;
}

export type RevenueDepartmentResolver = (input: { productCode?: string | null; revenueSource?: string | null }) => string | null;

type ItemLookupClient = Pick<Prisma.TransactionClient, "inventoryItem" | "masterDataItem">;

/**
 * Nạp sẵn map mã hàng -> bộ phận cho một danh sách mã hàng rồi trả về resolver đồng bộ,
 * dùng được cả trong transaction import lẫn script backfill.
 *
 * LUẬT CHUNG (khách chốt 27/09/2026): chỉ suy bộ phận cho MÓN BÁN RA (dòng doanh thu POS, món
 * trong đơn bán). Bán thành phẩm / nguyên liệu KHÔNG tự suy bộ phận theo chính nó — chúng đi theo
 * bộ phận của món bán dùng tới chúng (xem explodeSalesDemandByDepartment ở lib/production-
 * explosion.ts). BTP không bán ra nên không có nhóm doanh thu, lại hay chưa gán phân nhóm: tự suy
 * theo chính nó là rơi về kho mặc định (khách để Kho văn phòng) — lỗi đã gặp ở rã BOM. Tính năng
 * mới nào cần "BTP / nguyên liệu này thuộc bếp hay bar" (giá vốn Bếp/Bar, báo cáo theo bộ phận...)
 * phải lấy theo món bán hoặc theo KHO đã trừ, không gọi resolver này với mã BTP.
 */
export async function buildRevenueDepartmentResolver(client: ItemLookupClient, productCodes: string[]): Promise<RevenueDepartmentResolver> {
  const codes = [...new Set(productCodes.map((code) => (code || "").toUpperCase()).filter(Boolean))];
  // deletedAt lọc tường minh vì script backfill chạy PrismaClient thô, không qua extension xoá mềm.
  const [items, groups, categories] = await Promise.all([
    codes.length > 0
      ? client.inventoryItem.findMany({ where: { code: { in: codes }, deletedAt: null }, select: { code: true, category: true } })
      : Promise.resolve([]),
    client.masterDataItem.findMany({ where: { type: "INVENTORY_ITEM_GROUP", deletedAt: null }, select: { code: true, subGroup: true } }),
    // Nhóm doanh thu lưu bằng MÃ danh mục, mà mã do khách tự đặt nên có thể chẳng nói lên
    // bếp hay bar ("DT01"). Suy bộ phận theo cả tên và từ khoá khai tay của danh mục đó.
    client.masterDataItem.findMany({ where: { type: "REVENUE_EXPENSE_CATEGORY", deletedAt: null }, select: { code: true, name: true, matchKeywords: true } }),
  ]);
  const categoryDepartment = new Map<string, string | null>();
  for (const category of categories) {
    const kind = revenueKindFromText(`${category.code} ${category.name} ${category.matchKeywords || ""}`);
    categoryDepartment.set(
      category.code.toUpperCase(),
      kind === "FOOD" ? REVENUE_DEPARTMENT_CODES.KITCHEN : kind === "DRINK" ? REVENUE_DEPARTMENT_CODES.BAR : null,
    );
  }
  const groupDepartment = new Map(groups.map((group) => [group.code, departmentFromWarehouseGroup(group.subGroup)]));
  const productDepartment = new Map<string, string | null>();
  for (const item of items) {
    productDepartment.set(item.code, item.category ? groupDepartment.get(item.category.toUpperCase()) ?? departmentFromWarehouseGroup(item.category) : null);
  }
  return ({ productCode, revenueSource }) => {
    const byProduct = productCode ? productDepartment.get(productCode.toUpperCase()) : null;
    const byCategory = revenueSource ? categoryDepartment.get(revenueSource.toUpperCase()) : null;
    return byProduct || byCategory || departmentFromRevenueSource(revenueSource) || null;
  };
}
