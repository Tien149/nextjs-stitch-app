import type { DemoSession } from "@/lib/auth-demo";

/**
 * Phạm vi CỬA HÀNG của người dùng (khách 30/12/2026: "khi nào chọn all thì mới được all, còn không
 * là phân quyền tới đâu là chỉ xem được tới đó").
 *
 * Chỉ tài khoản được gán đúng mục "Tất cả cửa hàng" (mã ALL) mới thấy hết. Tài khoản chưa gán cửa
 * hàng nào thì KHÔNG thấy gì — trước đây danh sách trống bị hiểu là "không giới hạn".
 */
type BranchSession = Pick<DemoSession, "allowedBranches"> | null | undefined;

/** Mã không trùng cửa hàng nào: dùng làm điều kiện lọc cho tài khoản chưa được gán cửa hàng. */
export const NO_BRANCH = "__NONE__";

const up = (code: string | null | undefined) => (code || "").trim().toUpperCase();

/** null = tất cả cửa hàng; mảng = đúng các cửa hàng được gán (mảng rỗng = không cửa hàng nào). */
export function branchScopeOf(session: BranchSession): string[] | null {
  const codes = (session?.allowedBranches || []).map(up).filter(Boolean);
  return codes.includes("ALL") ? null : codes;
}

export function hasAllBranches(session: BranchSession) {
  return branchScopeOf(session) === null;
}

/** Bản ghi của MỘT hoặc nhiều cửa hàng (vd bên chuyển + bên nhận): thuộc phạm vi khi có một mã khớp. */
export function branchInScope(session: BranchSession, ...codes: Array<string | null | undefined>) {
  const scope = branchScopeOf(session);
  return !scope || codes.some((code) => scope.includes(up(code)));
}

/** Dữ liệu có thể DÙNG CHUNG (cửa hàng trống / ALL: định lượng chung, bảng giá chung): chung hoặc của mình. */
export function branchInScopeOrShared(session: BranchSession, code: string | null | undefined) {
  const value = up(code);
  return !value || value === "ALL" || branchInScope(session, value);
}

/** Điều kiện Prisma cho danh mục có cột `branch`: của cửa hàng mình hoặc dùng chung. */
export function masterBranchWhere(session: BranchSession) {
  const scope = branchScopeOf(session);
  return scope ? { OR: [{ branch: { in: scope } }, { branch: "ALL" }, { branch: null }, { branch: "" }] } : {};
}

/** Chuẩn hoá danh sách cửa hàng gửi lên từ màn Phân quyền; mảng rỗng = chưa chọn gì (phải báo lỗi). */
export function normalizeBranchCodes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const codes = [...new Set(value.map((code) => up(typeof code === "string" ? code : "")).filter(Boolean))];
  return codes.includes("ALL") ? ["ALL"] : codes;
}
