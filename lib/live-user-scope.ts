import type { DemoSession } from "@/lib/auth-demo";
import { prisma } from "@/lib/prisma";

/**
 * Phạm vi cửa hàng / kho / phòng ban HIỆN TẠI của từng tài khoản, giữ trong bộ nhớ (cùng cách với
 * lib/inactive-users). Cookie phiên chụp phạm vi lúc đăng nhập và sống nhiều ngày, nên thu hẹp quyền ở
 * Phân quyền xong người dùng vẫn xem được cửa hàng cũ tới lần đăng nhập sau.
 * - Lưu ở Phân quyền → áp dụng ngay trong tiến trình hiện tại.
 * - Tiến trình khác / sửa thẳng database → tự nạp lại sau tối đa REFRESH_MS.
 */
const REFRESH_MS = 60_000;

export type UserScope = Pick<DemoSession, "allowedBranches" | "allowedDepartments" | "allowedWarehouses">;

let scopes = new Map<string, UserScope>();
let loadedAt = 0;
let loading: Promise<void> | null = null;

const scopeSelect = {
  id: true,
  branchAccesses: { select: { branchCode: true } },
  departmentAccesses: { select: { departmentCode: true } },
  warehouseAccesses: { select: { warehouseCode: true } },
} as const;

type ScopeRow = {
  branchAccesses: { branchCode: string }[];
  departmentAccesses: { departmentCode: string }[];
  warehouseAccesses: { warehouseCode: string }[];
};

const toScope = (row: ScopeRow): UserScope => ({
  allowedBranches: row.branchAccesses.map((access) => access.branchCode),
  allowedDepartments: row.departmentAccesses.map((access) => access.departmentCode),
  allowedWarehouses: row.warehouseAccesses.map((access) => access.warehouseCode),
});

async function reload() {
  try {
    const rows = await prisma.user.findMany({ select: scopeSelect });
    scopes = new Map(rows.map((row) => [row.id, toScope(row)]));
    loadedAt = Date.now();
  } catch (error) {
    console.error("Không nạp được phạm vi cửa hàng của tài khoản:", error);
    loadedAt = Date.now() - REFRESH_MS + 5_000; // thử lại sau ~5 giây
  } finally {
    loading = null;
  }
}

function refreshIfStale() {
  if (!loading && Date.now() - loadedAt > REFRESH_MS) loading = reload();
}

/** Phiên với phạm vi mới nhất; chưa nạp xong hoặc không có trong database thì giữ phạm vi trong cookie. */
export function withLiveScope(session: DemoSession): DemoSession {
  refreshIfStale();
  const scope = scopes.get(session.id);
  return scope ? { ...session, ...scope } : session;
}

export function rememberUserScope(userId: string, scope: UserScope) {
  scopes.set(userId, scope);
}

/** Gọi sau khi lưu phạm vi của một tài khoản ở Phân quyền. */
export async function refreshUserScope(userId: string) {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: scopeSelect });
  if (row) rememberUserScope(userId, toScope(row));
}

refreshIfStale();
