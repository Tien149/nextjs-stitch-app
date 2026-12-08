import { prisma } from "@/lib/prisma";

/**
 * Danh sách user đã NGƯNG HOẠT ĐỘNG (User.isActive = false), giữ trong bộ nhớ để lớp xác thực
 * đồng bộ (getRequestSession) chặn được phiên đang mở mà không phải truy vấn DB mỗi request.
 * - Bấm Ngưng/Kích hoạt ở Phân quyền → cập nhật ngay trong tiến trình hiện tại.
 * - Tiến trình khác (nếu chạy nhiều instance) tự nạp lại sau tối đa REFRESH_MS.
 */
const REFRESH_MS = 60_000;

let inactiveIds = new Set<string>();
let loadedAt = 0;
let loading: Promise<void> | null = null;

async function reload() {
  try {
    const rows = await prisma.user.findMany({ where: { isActive: false }, select: { id: true } });
    inactiveIds = new Set(rows.map((row) => row.id));
    loadedAt = Date.now();
  } catch (error) {
    console.error("Không nạp được danh sách tài khoản ngưng hoạt động:", error);
    loadedAt = Date.now() - REFRESH_MS + 5_000; // thử lại sau ~5 giây
  } finally {
    loading = null;
  }
}

function refreshIfStale() {
  if (!loading && Date.now() - loadedAt > REFRESH_MS) loading = reload();
}

export function isUserDeactivated(userId: string) {
  refreshIfStale();
  return inactiveIds.has(userId);
}

export function markUserActiveState(userId: string, active: boolean) {
  if (active) inactiveIds.delete(userId);
  else inactiveIds.add(userId);
}

export const INACTIVE_ACCOUNT_MESSAGE = "Tài khoản đã ngưng hoạt động. Vui lòng liên hệ quản trị viên.";

// Nạp ngay khi module được dùng lần đầu.
refreshIfStale();
