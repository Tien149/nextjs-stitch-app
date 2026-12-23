import { allowedMenuTabs, canPerformMenuAction, type DemoSession } from "@/lib/auth-demo";
import { allowedDepartmentsOf } from "@/lib/department-scope";

/**
 * Ai nhập được thông số kỹ thuật + ảnh của mã Tài sản / CCDC (khách 23/12/2026):
 * - Admin, hoặc vai trò có quyền Sửa và mở được tab Danh mục mã (sửa được cả danh mục) → mọi mã;
 * - vai trò được tick riêng "Nhập thông số & ảnh" (mục "/assets?tab=specs") → chỉ thông số + ảnh,
 *   không đổi tên / nhóm / trạng thái; user bị giới hạn phòng ban chỉ sửa mã của phòng ban mình.
 */
export function canEditAssetCatalog(session: DemoSession | null | undefined) {
  if (!session) return false;
  if (session.role === "Admin") return true;
  // Quyền Sửa là quyền chung của vai trò (bếp có Sửa để làm phiếu kho...), nên sửa cả danh mục còn
  // phải được mở tab Danh mục mã: chỉ tick "Nhập thông số & ảnh" thì chỉ khai thông số + ảnh.
  const tabs = allowedMenuTabs(session, "/assets");
  return canPerformMenuAction(session, "/assets", "edit") && (!tabs || tabs.includes("catalog"));
}

/** Mở được tab Danh mục mã (tạo / sửa / gộp / xoá mã) — vai trò không giới hạn tab thì được. */
export function assetCatalogTabOpen(session: DemoSession | null | undefined) {
  if (!session) return false;
  const tabs = allowedMenuTabs(session, "/assets");
  return !tabs || tabs.includes("catalog");
}

export function hasAssetSpecGrant(session: DemoSession | null | undefined) {
  return Boolean(allowedMenuTabs(session, "/assets")?.includes("specs"));
}

export function canEditAssetSpecs(session: DemoSession | null | undefined) {
  if (!session) return false;
  return session.role === "Admin" || canEditAssetCatalog(session) || hasAssetSpecGrant(session);
}

/**
 * Mã có thuộc phạm vi phòng ban của người chỉ có quyền thông số không: phòng ban mặc định của mã
 * hoặc phòng ban của một đợt hồ sơ đang dùng mã. Người sửa được cả danh mục thì không giới hạn.
 */
export function assetSpecDepartmentAllowed(session: DemoSession | null | undefined, departmentCodes: Array<string | null | undefined>) {
  if (canEditAssetCatalog(session)) return true;
  const allowed = allowedDepartmentsOf(session);
  if (!allowed) return true;
  return departmentCodes.some((code) => code && allowed.includes(code.toUpperCase()));
}

/** Tab của màn Tài sản người dùng mở được; null = cả hai. */
export function allowedAssetViews(session: DemoSession | null | undefined): Array<"records" | "catalog"> {
  const tabs = allowedMenuTabs(session, "/assets");
  if (!tabs) return ["records", "catalog"];
  const views: Array<"records" | "catalog"> = [];
  if (tabs.includes("records")) views.push("records");
  // Chỉ được tick "Nhập thông số & ảnh" thì vẫn phải thấy Danh mục mã để chọn mã mà khai.
  if (tabs.includes("catalog") || tabs.includes("specs")) views.push("catalog");
  return views.length ? views : ["records", "catalog"];
}
