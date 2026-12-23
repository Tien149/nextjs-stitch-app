/**
 * Thông số kỹ thuật của mã Tài sản / CCDC (khách 23/12/2026) — dùng chung máy chủ và trình duyệt.
 * Lưu ở AssetCatalogItem.specifications dạng [{ label, value }], giữ thứ tự khai.
 */
export type AssetSpec = { label: string; value: string };

export const MAX_ASSET_SPECS = 50;
export const ASSET_CATALOG_IMAGE_ENTITY = "AssetCatalogItem";

const clean = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : value === null || value === undefined ? "" : String(value).trim().slice(0, max));

/** Đọc mảng thông số; bỏ dòng trống cả hai ô. Dòng có giá trị mà thiếu tên thì báo lỗi. */
export function parseAssetSpecs(value: unknown): { specs: AssetSpec[]; error: string | null } {
  if (value === undefined || value === null || value === "") return { specs: [], error: null };
  if (!Array.isArray(value)) return { specs: [], error: "Thông số kỹ thuật không hợp lệ" };
  const specs: AssetSpec[] = [];
  for (const [index, raw] of value.entries()) {
    const row = (raw || {}) as Record<string, unknown>;
    const label = clean(row.label, 120);
    const specValue = clean(row.value, 500);
    if (!label && !specValue) continue;
    if (!label) return { specs: [], error: `Thông số dòng ${index + 1}: thiếu tên thông số` };
    specs.push({ label, value: specValue });
  }
  if (specs.length > MAX_ASSET_SPECS) return { specs: [], error: `Tối đa ${MAX_ASSET_SPECS} dòng thông số` };
  return { specs, error: null };
}

/** Đọc thông số đã lưu (Json) — dữ liệu lạ thì coi như chưa có. */
export function storedAssetSpecs(value: unknown): AssetSpec[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((row) => ({ label: clean((row as AssetSpec)?.label, 120), value: clean((row as AssetSpec)?.value, 500) }))
    .filter((row) => row.label);
}

/**
 * Dán nhiều dòng từ Excel / trang web: mỗi dòng "Tên<TAB>Giá trị", hoặc "Tên: Giá trị".
 * Dòng không tách được thì cả dòng là tên, giá trị để trống.
 */
export function parseSpecPaste(text: string): AssetSpec[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const tab = line.split("\t").map((part) => part.trim()).filter(Boolean);
      if (tab.length >= 2) return { label: tab[0], value: tab.slice(1).join(" ") };
      const colon = line.indexOf(":");
      if (colon > 0) return { label: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() };
      return { label: line, value: "" };
    });
}
