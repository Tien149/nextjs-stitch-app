import { branchAccessLabel } from "@/lib/branch-labels";
import { isCashierRoleName } from "@/lib/money-sources";

export type DemoRole =
  | "Admin"
  | "Kế toán tổng hợp"
  | "Kế toán công nợ"
  | "Quản lý"
  | "Viewer";

export type AppAction = "view" | "view_all" | "create" | "edit" | "edit_past" | "delete" | "approve" | "export" | "config";

export type DemoUser = {
  id: string;
  name: string;
  role: DemoRole;
  branch: string;
  email: string;
  password: string;
};

export type DemoSession = Omit<DemoUser, "password"> & {
  loginAt: string;
  allowedBranches: string[];
  /** Phạm vi phòng ban (kiểm kê CCDC/tài sản theo bộ phận). Rỗng/thiếu = mọi phòng ban. */
  allowedDepartments?: string[];
  /** Phạm vi kho (kiểm kê / nhập xuất nguyên liệu). Rỗng/thiếu = mọi kho của cửa hàng được gán. */
  allowedWarehouses?: string[];
  menuAccess?: string[];
  /** Quyền thao tác của vai trò, lấy từ bảng Role khi đăng nhập. */
  actions?: string[];
};

export type AppMenuItem = {
  name: string;
  icon: string;
  href: string;
  roles: DemoRole[];
};

const standardRoles: DemoRole[] = ["Admin", "Kế toán tổng hợp", "Kế toán công nợ", "Quản lý", "Viewer"];

function isDemoRole(role: string): role is DemoRole {
  return standardRoles.includes(role as DemoRole);
}

export const SESSION_KEY = "user_session";

export const demoUsers: DemoUser[] = [
  {
    id: "admin",
    name: "Admin Kế toán",
    role: "Admin",
    branch: "Admin / Tất cả cửa hàng",
    email: "admin@fin-erp.vn",
    password: "123456",
  },
  {
    id: "ktth",
    name: "Kế toán tổng hợp",
    role: "Kế toán tổng hợp",
    branch: "Admin / Tất cả cửa hàng",
    email: "ktth@fin-erp.vn",
    password: "123456",
  },
  {
    id: "congno",
    name: "Kế toán công nợ",
    role: "Kế toán công nợ",
    branch: "Cửa hàng 1",
    email: "congno@fin-erp.vn",
    password: "123456",
  },
  {
    id: "quanly",
    name: "Chủ cửa hàng",
    role: "Quản lý",
    branch: "Cửa hàng 2",
    email: "quanly@fin-erp.vn",
    password: "123456",
  },
  {
    id: "viewer",
    name: "Viewer",
    role: "Viewer",
    branch: "Admin / Tất cả cửa hàng",
    email: "viewer@fin-erp.vn",
    password: "123456",
  },
];

export const appMenuItems: AppMenuItem[] = [
  {
    name: "Dashboard",
    icon: "dashboard",
    href: "/",
    roles: ["Admin", "Kế toán tổng hợp", "Quản lý"],
  },
  {
    name: "Sổ quỹ",
    icon: "account_balance_wallet",
    href: "/finance-operations",
    roles: ["Admin", "Kế toán tổng hợp", "Kế toán công nợ", "Quản lý", "Viewer"],
  },
  {
    name: "Số dư đầu kỳ",
    icon: "database",
    href: "/opening-balances",
    roles: ["Admin", "Kế toán tổng hợp", "Kế toán công nợ", "Quản lý", "Viewer"],
  },
  {
    name: "Dòng tiền",
    icon: "timeline",
    href: "/reports?tab=cashflow",
    roles: ["Admin", "Kế toán tổng hợp", "Quản lý"],
  },
  // Từ 23/11/2026 (đợt 2) không còn hiện ở menu: chỉ là QUYỀN dùng nút "Import Excel" trên các màn
  // nghiệp vụ (components/ImportLauncher, lib/menu-layout.ts PERMISSION_ONLY_HREFS). Giữ href để
  // vai trò đã tick không phải tick lại và /api/imports vẫn gác theo mục này.
  {
    name: "Import dữ liệu (nút Import trên các màn)",
    icon: "upload_file",
    href: "/imports",
    roles: ["Admin", "Kế toán tổng hợp", "Kế toán công nợ"],
  },
  {
    name: "Sổ sao kê ngân hàng",
    icon: "account_balance",
    href: "/reconciliations",
    roles: ["Admin", "Kế toán tổng hợp", "Kế toán công nợ"],
  },
  {
    name: "Phiếu tiền mặt",
    icon: "receipt_long",
    href: "/vouchers",
    roles: ["Admin", "Kế toán tổng hợp"],
  },
  {
    name: "Chứng từ ngân hàng",
    icon: "account_balance",
    href: "/bank-vouchers",
    roles: ["Admin", "Kế toán tổng hợp"],
  },
  {
    name: "Sổ cái Kế toán",
    icon: "menu_book",
    href: "/accounting",
    roles: ["Admin", "Kế toán tổng hợp"],
  },
  {
    name: "Tiền cọc",
    icon: "savings",
    href: "/deposits",
    roles: ["Admin", "Kế toán tổng hợp", "Kế toán công nợ", "Quản lý", "Viewer"],
  },
  {
    name: "Công nợ Đối tác",
    icon: "handshake",
    href: "/debts",
    roles: ["Admin", "Kế toán tổng hợp", "Kế toán công nợ", "Quản lý"],
  },
  {
    // Đổi tên 03/10/2026 theo khách (trước: "Phân bổ chi phí"). Quyền menu lưu theo href nên
    // vai trò cũ không mất quyền.
    name: "Chia sẻ chi phí nội bộ",
    icon: "call_split",
    href: "/cost-reallocations",
    roles: ["Admin", "Kế toán tổng hợp", "Kế toán công nợ", "Quản lý"],
  },
  {
    name: "Mua hàng",
    icon: "shopping_cart",
    href: "/procurement",
    roles: ["Admin", "Kế toán tổng hợp", "Kế toán công nợ", "Quản lý"],
  },
  {
    name: "Kho & Định lượng",
    icon: "inventory_2",
    href: "/inventory",
    roles: ["Admin", "Kế toán tổng hợp", "Quản lý", "Viewer"],
  },
  {
    name: "Tài sản & Khấu hao",
    icon: "precision_manufacturing",
    href: "/assets",
    roles: ["Admin", "Kế toán tổng hợp", "Quản lý"],
  },
  // Mục riêng để gán cho nhân viên bộ phận chỉ đi kiểm kê CCDC/tài sản (khách yêu cầu
  // 26/09/2026): tick được trong ma trận quyền mà không phải mở cả màn Tài sản.
  {
    name: "Kiểm kê CCDC & Tài sản",
    icon: "fact_check",
    href: "/assets/operations?tab=stocktake",
    roles: ["Admin", "Kế toán tổng hợp", "Quản lý"],
  },
  // "Công việc" (/work-management) gỡ khỏi menu 23/11/2026: khách đã chuyển việc này sang phần
  // mềm khác. Trang, API và dữ liệu cũ vẫn giữ (báo cáo Vận hành, phiếu bảo trì tài sản còn đọc).
  {
    name: "Thu chi ngày",
    icon: "receipt",
    href: "/reports?tab=daily-cash",
    roles: ["Admin", "Kế toán tổng hợp", "Quản lý"],
  },
  {
    name: "Báo cáo nguồn tiền",
    icon: "savings",
    href: "/reports?tab=cash-source",
    roles: ["Admin", "Kế toán tổng hợp", "Quản lý"],
  },
  {
    name: "Báo cáo & BI",
    icon: "monitoring",
    href: "/reports",
    roles: ["Admin", "Kế toán tổng hợp", "Quản lý"],
  },
  {
    name: "Cấu hình Danh mục",
    icon: "settings",
    href: "/settings",
    roles: ["Admin", "Kế toán tổng hợp", "Kế toán công nợ", "Quản lý", "Viewer"],
  },
  {
    name: "Phân quyền & Người dùng",
    icon: "admin_panel_settings",
    href: "/permissions",
    roles: ["Admin"],
  },
  {
    name: "Nhật ký Hệ thống",
    icon: "history",
    href: "/audit-logs",
    roles: ["Admin"],
  },
  {
    name: "Thùng rác",
    icon: "delete",
    href: "/trash",
    roles: ["Admin", "Kế toán tổng hợp", "Kế toán công nợ", "Quản lý"],
  },
];

export const ALL_APP_ACTIONS: { key: AppAction; label: string; desc: string }[] = [
  { key: "view", label: "view", desc: "Xem dữ liệu" },
  // Áp cho màn Phiếu tiền mặt / Chứng từ ngân hàng: không có quyền này thì mỗi người chỉ
  // thấy phiếu do chính mình lập (thu ngân không xem được phiếu của bạn khác). Người có
  // quyền duyệt (approve) nghiễm nhiên thấy hết, vì không thấy thì không duyệt được.
  { key: "view_all", label: "view_all", desc: "Xem chứng từ do người khác lập (bỏ chọn = chỉ thấy phiếu của chính mình)" },
  { key: "create", label: "create", desc: "Tạo mới" },
  { key: "edit", label: "edit", desc: "Chỉnh sửa" },
  { key: "edit_past", label: "edit_past", desc: "Sửa và tự duyệt lại phiếu Thu/Chi ngày trước" },
  { key: "delete", label: "delete", desc: "Xóa dữ liệu" },
  { key: "approve", label: "approve", desc: "Phê duyệt" },
  { key: "export", label: "export", desc: "Xuất Excel / Báo cáo" },
  { key: "config", label: "config", desc: "Cấu hình hệ thống" },
];

export const roleActions: Record<DemoRole, AppAction[]> = {
  // edit_past: chỉ Admin và Kế toán tổng hợp được sửa chứng từ đã qua ngày.
  // view_all: các vai trò chuẩn giữ nguyên hành vi cũ là thấy phiếu của mọi người;
  // chỉ vai trò tuỳ chỉnh (thu ngân...) không được cấp mới bị giới hạn phiếu của mình.
  Admin: ["view", "view_all", "create", "edit", "edit_past", "delete", "approve", "export", "config"],
  "Kế toán tổng hợp": ["view", "view_all", "create", "edit", "edit_past", "export", "config"],
  "Kế toán công nợ": ["view", "view_all", "create", "edit", "export"],
  "Quản lý": ["view", "view_all", "approve", "export"],
  Viewer: ["view", "view_all"],
};

const menuActionOverrides: Partial<Record<string, Partial<Record<DemoRole, AppAction[]>>>> = {
  "/vouchers": {
    Admin: roleActions.Admin,
    "Kế toán tổng hợp": ["view", "view_all", "create", "edit", "edit_past", "approve", "export", "config"],
  },
  "/bank-vouchers": {
    Admin: roleActions.Admin,
    "Kế toán tổng hợp": ["view", "view_all", "create", "edit", "edit_past", "approve", "export", "config"],
  },
  "/procurement": {
    Admin: roleActions.Admin,
    "Kế toán tổng hợp": ["view", "create", "edit", "export"],
    "Kế toán công nợ": ["view", "export"],
    "Quản lý": ["view", "create", "approve", "export"],
  },
  "/inventory": {
    Admin: roleActions.Admin,
    "Kế toán tổng hợp": ["view", "create", "edit", "export"],
    "Quản lý": ["view", "create", "edit", "export"],
    Viewer: ["view"],
  },
  "/assets": {
    Admin: roleActions.Admin,
    "Kế toán tổng hợp": ["view", "create", "edit", "export"],
    "Quản lý": ["view", "create", "edit", "export"],
  },
  "/finance-operations": {
    Admin: roleActions.Admin,
    "Kế toán tổng hợp": ["view", "create", "edit", "export", "config"],
    "Kế toán công nợ": ["view", "export"],
    "Quản lý": ["view", "export"],
    Viewer: ["view"],
  },
  "/imports": {
    Admin: roleActions.Admin,
    "Kế toán tổng hợp": ["view", "create", "edit", "export"],
    "Kế toán công nợ": ["view", "create", "export"],
  },
  "/accounting": {
    Admin: roleActions.Admin,
    "Kế toán tổng hợp": ["view", "create", "edit", "export", "config"],
  },
  "/work-management": {
    Admin: roleActions.Admin,
    "Kế toán tổng hợp": ["view", "create", "edit", "export"],
    "Quản lý": ["view", "create", "edit", "approve", "export"],
    Viewer: ["view"],
  },
  "/reports": {
    Admin: roleActions.Admin,
    "Kế toán tổng hợp": ["view", "create", "edit", "export", "config"],
    "Quản lý": ["view", "export"],
  },
};

const financialDashboardRoles: DemoRole[] = ["Admin", "Kế toán tổng hợp", "Quản lý"];
const standardRolesList = ["Admin", "Kế toán tổng hợp", "Kế toán công nợ", "Quản lý", "Viewer"];

export function canViewFinancialDashboard(role: DemoRole | string) {
  if (financialDashboardRoles.includes(role as DemoRole)) return true;
  if (!standardRolesList.includes(role)) return true;
  return false;
}

/**
 * Trang mở ngay sau khi đăng nhập (và là chỗ trả về khi bị chặn ở trang khác).
 *
 * Truyền cả PHIÊN vào đây, đừng chỉ truyền tên vai trò: vai trò tuỳ chỉnh không có Dashboard
 * mà vẫn trả "/" thì trang Dashboard lại đẩy về "/" một lần nữa — người dùng đứng trước bảng
 * điều hành trắng trơn toàn số 0, đúng lỗi vai trò Thu ngân gặp phải.
 */
export function getDefaultRouteForRole(subject: DemoRole | DemoSession | string) {
  const session = typeof subject === "object" && subject ? subject : null;
  const role = session ? session.role : (subject as string);
  const dashboard = appMenuItems.find((item) => item.href === "/" && item.name === "Dashboard");
  if (dashboard && canAccessMenu(session || role, dashboard) && canViewFinancialDashboard(role)) return "/";
  if (role === "Kế toán công nợ") return "/debts";
  // "/imports" chỉ còn là quyền (không có màn) — không lấy làm trang mở đầu.
  const firstAllowed = appMenuItems.find((item) => item.href !== "/" && item.href !== "/imports" && canAccessMenu(session || role, item));
  // Không còn mục nào: trang Dashboard tự coi là phiên không hợp lệ và đưa về đăng nhập.
  return firstAllowed?.href || "/login";
}

export function findDemoUser(userIdOrEmail: string) {
  const normalized = userIdOrEmail.trim().toLowerCase();
  return demoUsers.find(
    (user) => user.id === normalized || user.email.toLowerCase() === normalized,
  );
}

export function createDemoSession(user: DemoUser): DemoSession {
  const allowedBranches = user.id === "congno" ? ["HCM"] : user.id === "quanly" ? ["HN"] : ["ALL"];

  return {
    id: user.id,
    name: user.name,
    role: user.role,
    branch: branchAccessLabel(allowedBranches),
    email: user.email,
    allowedBranches,
    loginAt: new Date().toISOString(),
  };
}

/**
 * Các tab của từng module, khai báo tập trung để màn Phân quyền dựng được checkbox
 * và các trang lọc được tab theo đúng quyền đã gán.
 */
export const moduleTabs: Record<string, Array<{ id: string; label: string }>> = {
  "/reports": [
    // Xếp theo 5 nhóm Báo cáo & BI (lib/report-tab-groups, khách 25/11/2026), rồi tới các tab
    // hiện ở chỗ khác của menu. Thứ tự này là thứ tự trên màn Phân quyền và tab mặc định.
    { id: "dashboard", label: "Điều hành" },
    { id: "operations", label: "Vận hành" },
    { id: "budget", label: "Ngân sách" },
    { id: "payroll-budget", label: "Ngân sách nhân sự" },
    { id: "department-budget", label: "Kiểm soát ngân sách" },
    { id: "revenue-ledger", label: "Sổ doanh thu" },
    { id: "sales-analysis", label: "DT theo ca & món" },
    { id: "revenue-area", label: "Theo khu vực" },
    { id: "pnl", label: "Hoạch định P&L" },
    { id: "daily-pnl", label: "Báo cáo theo ngày" },
    { id: "department-pnl", label: "Lãi lỗ theo bộ phận" },
    { id: "department-setup", label: "Khai báo bộ phận" },
    { id: "yoy", label: "Biến động YoY" },
    { id: "balance", label: "Bảng cân đối" },
    { id: "legacy-books", label: "Sổ sách kế toán trước 08/2026" },
    { id: "legacy-entries", label: "Dữ liệu trước 08/2026" },
    { id: "daily-cash", label: "Thu chi ngày" },
    { id: "cash-source", label: "Nguồn tiền" },
    { id: "cashflow", label: "Dòng tiền năm" },
    { id: "revenue-settlement", label: "Tiền về đủ chưa" },
    { id: "activity", label: "Kỳ & Log" },
  ],
  "/finance-operations": [
    { id: "cashbook", label: "Sổ quỹ dòng tiền" },
    { id: "accruals", label: "Trích trước & Phân bổ" },
    { id: "expenses", label: "Tổng hợp chi phí" },
    { id: "closing", label: "Khóa sổ kỳ kế toán" },
  ],
  "/procurement": [
    { id: "quotes", label: "So sánh giá" },
    // Bảng giá theo NCC × khoảng hiệu lực, không cần yêu cầu mua (khách yêu cầu 03/10/2026).
    { id: "price-lists", label: "Bảng giá NCC" },
    // "Đặt theo mẫu" là màn nhân viên nhà hàng dùng trên điện thoại: mở mẫu set sẵn,
    // điền số lượng là ra PR — gán riêng tab này cho vai trò cửa hàng là đủ.
    { id: "templates", label: "Đặt theo mẫu" },
    { id: "requests", label: "Yêu cầu mua" },
    { id: "orders", label: "Đơn mua hàng" },
  ],
  "/inventory": [
    { id: "stock", label: "Tồn kho" },
    { id: "inbound", label: "Nhập kho" },
    { id: "outbound", label: "Xuất kho" },
    { id: "transfer", label: "Điều chuyển" },
    { id: "items", label: "Mặt hàng" },
    { id: "recipes", label: "Định lượng" },
    { id: "production", label: "Chế biến" },
    { id: "waste", label: "Hủy hàng" },
    { id: "stocktake", label: "Kiểm kê" },
    // Hai màn tách riêng khỏi Kiểm kê (khách yêu cầu 03/10/2026) — từ 24/10/2026 phân quyền riêng,
    // không còn đi theo tab Kiểm kê.
    { id: "stocktake-explanation", label: "Giải trình kiểm kê" },
    { id: "stocktake-result", label: "Kết quả kiểm kê" },
  ],
  // Khách 23/12/2026: các bộ phận nhập thông số kỹ thuật + ảnh cho mã tài sản/CCDC mà không cần
  // quyền Sửa tài sản (đổi tên, nhóm, nguyên giá) — tick riêng "Nhập thông số & ảnh". Vai trò chỉ
  // mục trần "/assets" thì như cũ: mở đủ hai tab, thông số theo quyền Sửa (lib/asset-spec-permission).
  "/assets": [
    { id: "records", label: "Hồ sơ tài sản & CCDC" },
    { id: "catalog", label: "Danh mục mã" },
    { id: "specs", label: "Nhập thông số & ảnh" },
  ],
  "/assets/operations": [
    { id: "depreciation", label: "Khấu hao" },
    { id: "maintenance", label: "Bảo trì" },
    { id: "damage", label: "Sửa chữa" },
    { id: "disposal", label: "Thanh lý" },
    // Kiểm kê CCDC & Tài sản nằm ở đây theo yêu cầu khách — kiểm kê bên Kho chỉ nhận hàng tồn kho.
    { id: "stocktake", label: "Kiểm kê" },
    // Điều chuyển tài sản/CCDC giữa các nhà hàng (khách 27/11/2026).
    { id: "transfer", label: "Điều chuyển" },
  ],
};

/**
 * Màn con BÊN TRONG một tab, phân quyền riêng từng màn (khách yêu cầu 04/10/2026: "phân quyền
 * theo từng tab" của Hoạch định P&L). Lưu trong menuAccess dạng "/reports?tab=pnl&sub=forecast".
 * Không có mục "&sub=" nào của tab = xem được mọi màn con (vai trò cũ không đổi gì); quyền vào
 * chính tab vẫn do mục "?tab=pnl" / mục trần quyết định — mục "&sub=" chỉ thu hẹp bên trong.
 */
export const moduleSubTabs: Record<string, Record<string, Array<{ id: string; label: string }>>> = {
  "/reports": {
    pnl: [
      { id: "period", label: "Kỳ tháng" },
      { id: "forecast", label: "Dự báo P&L" },
      { id: "dashboard", label: "Dashboard P&L" },
      { id: "control", label: "Định mức" },
      { id: "breakeven", label: "Điểm hòa vốn" },
      { id: "scenario", label: "Giả định tài chính" },
      { id: "history", label: "Số liệu trước 08/2026" },
    ],
  },
};

/** Mục menuAccess là mục thu hẹp màn con ("...&sub=...") chứ không phải mục tab. */
export function isSubTabEntry(entry: string) {
  return Boolean(new URLSearchParams(entry.split("?")[1] || "").get("sub"));
}

export function subTabEntry(path: string, tab: string, sub: string) {
  return `${menuBasePath(path)}?tab=${tab}&sub=${sub}`;
}

/** Các màn con của `tab` mà người dùng được xem; null = không giới hạn. */
export function allowedSubTabs(session: DemoSession | null | undefined, path: string, tab: string) {
  if (!session || session.role === "Admin") return null;
  const list = session.menuAccess;
  if (!Array.isArray(list) || list.length === 0) return null;
  const base = menuBasePath(path);
  const subs = list
    .filter((entry) => menuBasePath(entry) === base)
    .map((entry) => new URLSearchParams(entry.split("?")[1] || ""))
    .filter((params) => params.get("tab") === tab && params.get("sub"))
    .map((params) => params.get("sub") as string);
  return subs.length > 0 ? [...new Set(subs)] : null;
}

/** Biểu tượng hiển thị của từng tab, tách khỏi khai báo quyền để giữ moduleTabs gọn. */
export const moduleTabIcons: Record<string, string> = {
  dashboard: "dashboard", operations: "fact_check", budget: "price_check", "payroll-budget": "groups", "daily-cash": "receipt", "cash-source": "savings", "revenue-ledger": "point_of_sale", "sales-analysis": "restaurant_menu", "revenue-area": "table_restaurant", "revenue-settlement": "rule",
  activity: "history", pnl: "finance", "daily-pnl": "calendar_view_day", yoy: "query_stats", cashflow: "timeline", balance: "account_balance", "legacy-books": "folder_zip", "legacy-entries": "manage_search", "department-pnl": "groups_2", "department-budget": "speed", "department-setup": "rule_settings",
  cashbook: "account_balance_wallet", accruals: "calendar_month", expenses: "payments", closing: "lock",
  requests: "assignment", quotes: "compare_arrows", "price-lists": "sell", orders: "local_shipping", templates: "playlist_add_check",
  stock: "inventory", transactions: "swap_horiz", inbound: "download", outbound: "upload", transfer: "sync_alt", items: "category", recipes: "menu_book",
  production: "blender", stocktake: "fact_check", waste: "delete_sweep",
  "stocktake-explanation": "rate_review", "stocktake-result": "assignment_turned_in",
  depreciation: "trending_down", maintenance: "build", damage: "report_problem", disposal: "delete_sweep",
};

export function menuBasePath(href: string) {
  return href.split("?")[0];
}

/**
 * Màn con nằm dưới màn cha: "/assets/operations" (Vận hành tài sản) là màn con của "/assets".
 * Ai mở được màn cha thì mở được màn con; ai chỉ được gán màn con (ví dụ mục "Kiểm kê CCDC &
 * Tài sản" = "/assets/operations?tab=stocktake") thì mở được màn con mà KHÔNG mở được màn cha.
 * Trước đây màn con và API của nó kiểm quyền bằng "/assets" nên vai trò chỉ gán tab kiểm kê
 * bị từ chối ngay ở API.
 */
export function menuParentPath(href: string): string | null {
  const base = menuBasePath(href);
  const cut = base.lastIndexOf("/");
  return cut > 0 ? base.slice(0, cut) : null;
}

/** Các đường dẫn menu mà một mục menuAccess/appMenuItems "phủ" được: chính nó và các màn con. */
function pathCoveredBy(entryHref: string, path: string) {
  const base = menuBasePath(path);
  const entryBase = menuBasePath(entryHref);
  return entryBase === base || entryBase === menuParentPath(path);
}

/**
 * Một trang được mở nếu người dùng có BẤT KỲ mục menu nào trỏ tới nó — kể cả mục
 * chỉ trỏ tới một tab (ví dụ "/reports?tab=daily-cash" mở được trang "/reports"),
 * hoặc trỏ tới màn cha của nó (xem menuParentPath).
 * Thanh menu bên trái vẫn chỉ hiện đúng những mục được gán.
 */
export function canOpenPath(session: DemoSession | string | null | undefined, path: string) {
  if (typeof session === "object" && session) {
    if (session.role === "Admin") return true;
    const list = session.menuAccess;
    if (Array.isArray(list) && list.length > 0) {
      const namedHrefs = appMenuItems.filter((item) => list.includes(item.name)).map((item) => item.href);
      return [...list, ...namedHrefs].some((entry) => pathCoveredBy(entry, path));
    }
  }
  return appMenuItems.some((item) => pathCoveredBy(item.href, path) && canAccessMenu(session, item));
}

/**
 * Các tab của một trang mà người dùng được xem. Trả về null nghĩa là không giới hạn.
 * Chỉ giới hạn khi vai trò được gán menu riêng lẻ theo tab.
 */
/** Tab con đi theo quyền của tab gốc: ai được tab gốc thì được luôn các tab này. */
const MODULE_TAB_FAMILIES: Record<string, Record<string, string[]>> = {
  // Giải trình / Kết quả kiểm kê KHÔNG còn đi theo tab Kiểm kê (khách 24/10/2026: Trưởng ca Bếp
  // không được tick mà vẫn thấy) — vai trò nào cần thì tick riêng hai tab này ở Phân quyền.
  // Ai được tick "So sánh giá" thì cũng làm Bảng giá NCC (tab mới 03/10/2026).
  "/procurement": { quotes: ["price-lists"] },
  // Báo cáo Doanh thu theo ca & món (20/11/2026) đọc cùng dòng import với Sổ doanh thu — ai xem
  // được Sổ doanh thu thì xem được báo cáo này, khỏi phải tick lại cho từng vai trò.
  // Báo cáo theo ngày (23/11/2026) đọc số P&L tháng — ai xem được Hoạch định P&L thì xem được.
  "/reports": { "revenue-ledger": ["sales-analysis", "revenue-area"], pnl: ["daily-pnl", "department-pnl", "department-setup"], budget: ["department-budget"], "legacy-books": ["legacy-entries"] },
};

export function allowedMenuTabs(session: DemoSession | null | undefined, path: string) {
  if (!session || session.role === "Admin") return null;
  const list = session.menuAccess;
  if (!Array.isArray(list) || list.length === 0) return null;
  const base = menuBasePath(path);
  const named = appMenuItems.filter((item) => list.includes(item.name)).map((item) => item.href);
  // Mục "trần" (không kèm ?tab=) chỉ để hiện menu ngoài sidebar; phạm vi tab do các mục
  // "?tab=..." quyết định. Không có mục nào như vậy nghĩa là xem được mọi tab.
  const tabs = [...list, ...named]
    // Mục "&sub=" chỉ thu hẹp màn con trong tab, không phải mục cấp tab (xem moduleSubTabs).
    .filter((entry) => menuBasePath(entry) === base && !isSubTabEntry(entry))
    .map((entry) => new URLSearchParams(entry.split("?")[1] || "").get("tab"))
    .filter((tab): tab is string => Boolean(tab));
  const families = MODULE_TAB_FAMILIES[base] || {};
  const withFamilies = tabs.flatMap((tab) => [tab, ...(families[tab] || [])]);
  return withFamilies.length > 0 ? [...new Set(withFamilies)] : null;
}

export function canAccessMenu(roleOrSession: DemoRole | DemoSession | string | null | undefined, item: AppMenuItem, menuAccessList?: string[] | null) {
  if (!roleOrSession) return false;
  let roleName: string;
  let customList = menuAccessList;

  if (typeof roleOrSession === "object") {
    roleName = roleOrSession.role;
    if (!customList && Array.isArray(roleOrSession.menuAccess)) {
      customList = roleOrSession.menuAccess;
    }
  } else {
    roleName = roleOrSession;
  }

  if (roleName === "Admin") return true;

  if (Array.isArray(customList) && customList.length > 0) {
    if (customList.includes(item.href) || customList.includes(item.name)) return true;
    // Vai trò chỉ được gán một tab ("/finance-operations?tab=cashbook") vẫn phải thấy mục cha
    // ngoài thanh menu, nếu không thì tick "Có" trong ma trận mà người dùng không mở được gì.
    // Chỉ áp cho mục "trần": tab nào đã có mục menu riêng (ví dụ "Thu chi ngày" =
    // "/reports?tab=daily-cash") thì để mục riêng đó lo, tránh một trang hiện hai dòng menu.
    if (item.href.includes("?")) return false;
    return customList.some((entry) => entry.includes("?")
      && menuBasePath(entry) === item.href
      && !appMenuItems.some((menu) => menu.href === entry));
  }

  if (!isDemoRole(roleName)) {
    return item.href !== "/permissions" && item.href !== "/audit-logs";
  }

  return item.roles.includes(roleName);
}

type ActionSubject = DemoRole | DemoSession | string | null | undefined;

function subjectRole(subject: ActionSubject) {
  return typeof subject === "object" && subject ? subject.role : (subject || "");
}

/** Quyền đã cấu hình trong Role và được đưa vào phiên đăng nhập. */
function sessionActions(subject: ActionSubject) {
  if (typeof subject !== "object" || !subject) return null;
  return Array.isArray(subject.actions) && subject.actions.length > 0 ? subject.actions : null;
}

/**
 * Vai trò kế toán: Admin hoặc tên vai trò bắt đầu bằng "Kế toán" (Kế toán tổng hợp, Kế toán công
 * nợ...). Dùng cho phần chỉ kế toán được thấy dù vai trò khác cũng được tick cùng màn — ví dụ khung
 * Tính giá vốn bình quân tháng ở tab Định lượng (khách 23/11/2026: bếp/BD được tick Định lượng
 * nhưng không được thấy, kể cả Head Chef có quyền Duyệt).
 */
export function isAccountingRole(subject: ActionSubject) {
  const role = subjectRole(subject);
  if (!role) return false;
  if (role === "Admin") return true;
  return role.normalize("NFC").trim().toLocaleLowerCase("vi").startsWith("kế toán");
}

export function canPerformAction(subject: ActionSubject, action: AppAction) {
  const configured = sessionActions(subject);
  if (configured) return configured.includes(action);

  const role = subjectRole(subject);
  if (!isDemoRole(role)) {
    // Vai trò tuỳ chỉnh chưa kèm danh sách quyền (phiên cũ) -> giữ nguyên hành vi trước đây.
    return typeof subject === "object" && subject ? false : false;
  }
  return roleActions[role]?.includes(action) ?? false;
}

/**
 * Màn hình thu ngân chỉ được XEM, không thao tác và không xuất dữ liệu.
 *
 * Vai trò tuỳ chỉnh chỉ có một danh sách quyền dùng chung cho mọi màn hình, mà thu ngân thì
 * vẫn cần create/edit ở "Thu chi ngày" để lập phiếu và nộp tiền. Không chặn riêng theo màn thì
 * quyền đó kéo thẳng sang Sổ quỹ, hiện cả form Điều chỉnh quỹ lẫn Quyết toán ví/POS.
 */
const cashierReadOnlyMenus = ["/finance-operations"];

export function isCashierSubject(subject: ActionSubject) {
  return isCashierRoleName(subjectRole(subject));
}

export function canPerformMenuAction(subject: ActionSubject, href: string, action: AppAction) {
  // Chỉ thu hẹp, không bao giờ cấp thêm: vai trò không có quyền vẫn không có sau bước này.
  if (action !== "view" && cashierReadOnlyMenus.includes(menuBasePath(href)) && isCashierSubject(subject)) {
    return false;
  }

  const configured = sessionActions(subject);
  if (configured) return configured.includes(action);

  const role = subjectRole(subject);
  // Màn con chưa khai luật riêng thì dùng luật của màn cha ("/assets/operations" -> "/assets").
  const overrideHref = menuActionOverrides[menuBasePath(href)] ? menuBasePath(href) : (menuParentPath(href) || menuBasePath(href));
  const configuredActions = isDemoRole(role) ? menuActionOverrides[overrideHref]?.[role] : undefined;
  return configuredActions ? configuredActions.includes(action) : canPerformAction(subject, action);
}

/**
 * Quyền lập phiếu nộp tiền.
 *
 * Nút "Nộp tiền" nằm trên màn "Thu chi ngày" (/reports) chứ không phải Sổ quỹ, nên thu ngân —
 * vốn bị khóa read-only ở /finance-operations để giấu Điều chỉnh quỹ và Quyết toán ví/POS —
 * vẫn phải lập được phiếu. Các vai trò khác giữ nguyên gác cổng cũ theo quyền create của Sổ quỹ.
 */
export function canCreateCashDeposit(subject: ActionSubject) {
  if (canPerformMenuAction(subject, "/finance-operations", "create")) return true;
  return isCashierSubject(subject) && canPerformMenuAction(subject, "/reports", "create");
}

/**
 * Quyền nhạy cảm riêng của phiếu Thu/Chi ngày cũ.
 *
 * Không dùng fallback quyền cứng của vai trò chuẩn: phiên đăng nhập phải thực sự mang
 * `edit_past` từ Role trong database. Nhờ vậy chỉ đúng Admin/KTTH đã được cấu hình mới
 * có quyền; gán `edit_past` nhầm cho vai trò khác vẫn không vượt qua kiểm tra này.
 */
export function canEditPastVoucher(subject: DemoSession | null | undefined) {
  if (!subject || !["Admin", "Kế toán tổng hợp"].includes(subject.role)) return false;
  return Array.isArray(subject.actions) && subject.actions.includes("edit_past");
}

/** Danh sách tab hiển thị của một module sau khi lọc theo quyền, kèm icon để render. */
export function filterModuleTabs(
  session: DemoSession | null | undefined,
  path: string,
  icons: Record<string, string> = moduleTabIcons,
) {
  const all = moduleTabs[menuBasePath(path)] || [];
  const permitted = allowedMenuTabs(session, path);
  return all
    .filter((tab) => !permitted || permitted.includes(tab.id))
    .map((tab) => ({ ...tab, icon: icons[tab.id] || "circle" }));
}
