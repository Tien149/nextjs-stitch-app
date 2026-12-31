"use client";

import { useEffect, useState } from "react";
import ExportExcelButton from "@/components/ExportExcelButton";
import { useRouter } from "next/navigation";
import { branchAccessLabel, branchScopeOptions, displayRoleName } from "@/lib/branch-labels";
import { reportTabSectionLabel } from "@/lib/report-tab-groups";
import { ALL_APP_ACTIONS, appMenuItems, type AppAction, type DemoSession, SESSION_KEY, moduleTabs, moduleSubTabs, isSubTabEntry, subTabEntry } from "@/lib/auth-demo";
import { logout } from "@/lib/session-client";
import CopyableText from "@/components/CopyableText";
import { NOTIFICATION_TYPES } from "@/lib/notification-types";

type RoleItem = {
  id: string;
  name: string;
  actions: AppAction[];
  menuAccess?: string[];
  notificationTypes?: string[];
  _count?: { users: number };
};

type PermissionUser = {
  id: string;
  name: string;
  email: string;
  phone?: string | null;
  position?: string | null;
  roleId: string | null;
  role: { id: string; name: string } | null;
  branchAccesses: { branchCode: string }[];
  /** Phạm vi phòng ban (kiểm kê theo bộ phận). Rỗng = mọi phòng ban. */
  departmentAccesses?: { departmentCode: string }[];
  /** Phạm vi kho (kiểm kê / nhập xuất nguyên liệu). Rỗng = mọi kho của cửa hàng được gán. */
  warehouseAccesses?: { warehouseCode: string }[];
  /** false = Ngưng hoạt động: không đăng nhập được nhưng vẫn giữ tài khoản & lịch sử. */
  isActive?: boolean;
  deactivatedAt?: string | null;
  deactivatedBy?: string | null;
};

/** Giá trị ô Phạm vi cửa hàng: "ALL", một mã, nhiều mã nối dấu phẩy, hoặc trống = chưa phân (không tự hiểu là tất cả). */
const branchChoiceOf = (branches: string[]) => (branches.includes("ALL") ? "ALL" : branches.join(","));

/**
 * Lựa chọn đang lưu nhưng không có sẵn trong ô chọn (nhiều cửa hàng, hoặc cửa hàng đã ngưng / đổi mã): phải thêm
 * thành một mục riêng, không thì trình duyệt hiện mục đầu tiên là "Tất cả cửa hàng".
 */
const isExtraBranchChoice = (choice: string) => Boolean(choice) && !branchScopeOptions.some((option) => option.code === choice);

type UserStatusFilter = "ACTIVE" | "INACTIVE" | "ALL";

type DepartmentOption = { code: string; name: string; branch?: string | null };

export default function PermissionsPage() {
  const router = useRouter();
  const [user, setUser] = useState<DemoSession | null>(null);
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);

  // Data states
  const [rolesList, setRolesList] = useState<RoleItem[]>([]);
  const [usersList, setUsersList] = useState<PermissionUser[]>([]);
  const [userStatusFilter, setUserStatusFilter] = useState<UserStatusFilter>("ACTIVE");
  const [togglingUserId, setTogglingUserId] = useState<string | null>(null);
  const [loadingData, setLoadingData] = useState(true);
  const [departments, setDepartments] = useState<DepartmentOption[]>([]);
  const [warehouses, setWarehouses] = useState<DepartmentOption[]>([]);

  // Modal State for Role Creation / Editing
  const [isRoleModalOpen, setIsRoleModalOpen] = useState(false);
  const [editingRole, setEditingRole] = useState<RoleItem | null>(null);
  const [roleForm, setRoleForm] = useState<{ name: string; actions: AppAction[]; notificationTypes: string[] }>({
    name: "",
    actions: ["view"],
    notificationTypes: [],
  });
  const [savingRole, setSavingRole] = useState(false);
  const [roleFormError, setRoleFormError] = useState("");

  // Modal State for User Creation / Editing
  const [isUserModalOpen, setIsUserModalOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<PermissionUser | null>(null);
  const [userForm, setUserForm] = useState({
    email: "",
    password: "",
    name: "",
    phone: "",
    position: "",
    roleId: "",
    branchCode: "",
    departmentCodes: [] as string[],
    warehouseCodes: [] as string[],
  });
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [savingUser, setSavingUser] = useState(false);
  const [userFormError, setUserFormError] = useState("");

  const getPasswordStrength = (pass: string) => {
    if (!pass) return { label: "", color: "", score: 0 };
    if (pass.length < 6) return { label: "Quá ngắn (Cần ≥ 6 ký tự)", color: "text-rose-600 bg-rose-50 border-rose-200", score: 1 };
    const hasLetters = /[a-zA-Z]/.test(pass);
    const hasNumbers = /[0-9]/.test(pass);
    const hasSpecial = /[^a-zA-Z0-9]/.test(pass);
    if (pass.length >= 8 && hasLetters && hasNumbers && hasSpecial) {
      return { label: "Mạnh (An toàn cao)", color: "text-emerald-700 bg-emerald-50 border-emerald-200", score: 3 };
    }
    if (pass.length >= 6 && ((hasLetters && hasNumbers) || pass.length >= 8)) {
      return { label: "Trung bình", color: "text-blue-700 bg-blue-50 border-blue-200", score: 2 };
    }
    return { label: "Yếu", color: "text-amber-700 bg-amber-50 border-amber-200", score: 1 };
  };

  const loadData = async () => {
    try {
      setLoadingData(true);
      const [res, departmentRes, warehouseRes] = await Promise.all([
        fetch("/api/permissions"),
        fetch("/api/master-data?type=DEPARTMENT&status=ACTIVE"),
        fetch("/api/master-data?type=WAREHOUSE&status=ACTIVE"),
      ]);
      if (res.ok) {
        const payload = await res.json();
        setUsersList(payload.users || []);
        setRolesList(payload.roles || []);
      }
      if (departmentRes.ok) {
        const rows = await departmentRes.json();
        if (Array.isArray(rows)) {
          setDepartments(rows.map((row) => ({ code: String(row.code), name: String(row.name || row.code), branch: row.branch ?? null })));
        }
      }
      if (warehouseRes.ok) {
        const rows = await warehouseRes.json();
        if (Array.isArray(rows)) {
          setWarehouses(rows.map((row) => ({ code: String(row.code), name: String(row.name || row.code), branch: row.branch ?? null })));
        }
      }
    } catch (e) {
      console.error("Error loading permissions data:", e);
    } finally {
      setLoadingData(false);
    }
  };

  useEffect(() => {
    const session = localStorage.getItem(SESSION_KEY);
    if (!session) {
      router.push("/login?next=/permissions");
      return;
    }

    try {
      const parsedSession = JSON.parse(session) as DemoSession;
      if (parsedSession.role !== "Admin") {
        router.push("/");
        return;
      }
      window.setTimeout(() => {
        setUser(parsedSession);
        setIsCheckingAuth(false);
        void loadData();
      }, 0);
    } catch {
      localStorage.removeItem(SESSION_KEY);
      router.push("/login?next=/permissions");
    }
  }, [router]);

  // Role Modal Handlers
  const handleOpenCreateRoleModal = () => {
    setEditingRole(null);
    setRoleForm({ name: "", actions: ["view", "create"], notificationTypes: [] });
    setRoleFormError("");
    setIsRoleModalOpen(true);
  };

  const handleOpenEditRoleModal = (role: RoleItem) => {
    setEditingRole(role);
    setRoleForm({ name: role.name, actions: role.actions || ["view"], notificationTypes: role.notificationTypes || [] });
    setRoleFormError("");
    setIsRoleModalOpen(true);
  };

  const handleToggleAction = (actionKey: AppAction) => {
    if (actionKey === "edit_past" && !["Admin", "Kế toán tổng hợp"].includes(roleForm.name.trim())) return;
    setRoleForm((prev) => {
      const exists = prev.actions.includes(actionKey);
      if (exists) {
        return { ...prev, actions: prev.actions.filter((a) => a !== actionKey) };
      } else {
        return { ...prev, actions: [...prev.actions, actionKey] };
      }
    });
  };

  const handleSelectAllActions = () => {
    setRoleForm((prev) => ({
      ...prev,
      actions: ALL_APP_ACTIONS
        .filter((action) => action.key !== "edit_past" || ["Admin", "Kế toán tổng hợp"].includes(prev.name.trim()))
        .map((action) => action.key),
    }));
  };

  const handleDeselectAllActions = () => {
    setRoleForm((prev) => ({ ...prev, actions: ["view"] }));
  };

  const handleSaveRole = async (e: React.FormEvent) => {
    e.preventDefault();
    setRoleFormError("");
    if (!roleForm.name.trim()) {
      setRoleFormError("Vui lòng nhập tên vai trò.");
      return;
    }
    if (roleForm.actions.length === 0) {
      setRoleFormError("Vui lòng tích chọn ít nhất 1 quyền trong ma trận.");
      return;
    }

    setSavingRole(true);
    try {
      const isEdit = !!editingRole;
      const res = await fetch("/api/permissions", {
        method: isEdit ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          isEdit
            ? { roleId: editingRole.id, name: roleForm.name, actions: roleForm.actions, notificationTypes: roleForm.notificationTypes }
            : { action: "CREATE_ROLE", name: roleForm.name, actions: roleForm.actions, notificationTypes: roleForm.notificationTypes }
        ),
      });

      const payload = await res.json();
      if (res.ok) {
        setIsRoleModalOpen(false);
        await loadData();
      } else {
        setRoleFormError(payload.error || "Không thể lưu vai trò.");
      }
    } catch {
      setRoleFormError("Đã xảy ra lỗi kết nối.");
    } finally {
      setSavingRole(false);
    }
  };

  const handleDeleteRole = async (role: RoleItem) => {
    if (role._count?.users && role._count.users > 0) {
      alert(`Không thể xóa vai trò "${role.name}" vì đang có ${role._count.users} người dùng được gán.`);
      return;
    }
    if (!confirm(`Bạn có chắc chắn muốn xóa vai trò "${role.name}" không?`)) return;

    try {
      const res = await fetch(`/api/permissions?roleId=${role.id}`, {
        method: "DELETE",
      });
      const payload = await res.json();
      if (res.ok) {
        await loadData();
      } else {
        alert(payload.error || "Không xóa được vai trò.");
      }
    } catch {
      alert("Lỗi kết nối máy chủ.");
    }
  };

  // User Modal Handlers
  // Kho gán được cho user: kho của cửa hàng đang chọn (kho chưa khai cửa hàng thì cửa hàng nào cũng dùng).
  const warehousesOfBranch = (branchCode: string) => warehouses.filter((warehouse) =>
    branchCode === "ALL" || !warehouse.branch || branchCode.toUpperCase().split(",").includes(warehouse.branch.toUpperCase()));

  const handleOpenCreateUserModal = () => {
    setEditingUser(null);
    setUserForm({
      email: "",
      password: "",
      name: "",
      phone: "",
      position: "",
      roleId: rolesList[0]?.id || "",
      branchCode: "",
      departmentCodes: [],
      warehouseCodes: [],
    });
    setConfirmPassword("");
    setShowPassword(false);
    setShowConfirmPassword(false);
    setUserFormError("");
    setIsUserModalOpen(true);
  };

  const handleOpenEditUserModal = (dbUser: PermissionUser) => {
    const branches = dbUser.branchAccesses.map((branchAccess) => branchAccess.branchCode);
    setEditingUser(dbUser);
    setUserForm({
      email: dbUser.email,
      password: "",
      name: dbUser.name,
      phone: dbUser.phone || "",
      position: dbUser.position || "",
      roleId: dbUser.roleId || dbUser.role?.id || "",
      branchCode: branchChoiceOf(branches),
      departmentCodes: (dbUser.departmentAccesses || []).map((access) => access.departmentCode),
      warehouseCodes: (dbUser.warehouseAccesses || []).map((access) => access.warehouseCode),
    });
    setConfirmPassword("");
    setShowPassword(false);
    setShowConfirmPassword(false);
    setUserFormError("");
    setIsUserModalOpen(true);
  };

  const handleSaveUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setUserFormError("");
    const isEditing = !!editingUser;

    if (!userForm.email.trim()) {
      setUserFormError("Vui lòng nhập Email / Tên đăng nhập.");
      return;
    }
    if (!isEditing && !userForm.password.trim()) {
      setUserFormError("Vui lòng nhập mật khẩu.");
      return;
    }
    // Khi sửa, chỉ kiểm tra mật khẩu nếu người dùng thực sự nhập mật khẩu mới
    if (userForm.password.trim()) {
      if (userForm.password.length < 6) {
        setUserFormError("Mật khẩu phải có độ dài tối thiểu 6 ký tự.");
        return;
      }
      if (userForm.password !== confirmPassword) {
        setUserFormError("Mật khẩu xác nhận không trùng khớp với mật khẩu đã nhập.");
        return;
      }
    }
    if (!userForm.name.trim()) {
      setUserFormError("Vui lòng nhập Họ và tên.");
      return;
    }
    if (!userForm.roleId) {
      setUserFormError("Vui lòng chọn vai trò cho người dùng.");
      return;
    }

    if (!userForm.branchCode) {
      setUserFormError("Vui lòng chọn phạm vi cửa hàng (muốn xem hết thì chọn Tất cả cửa hàng).");
      return;
    }

    setSavingUser(true);
    try {
      const branchCodes = userForm.branchCode.split(",");
      const res = await fetch("/api/permissions", {
        method: isEditing ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: isEditing ? "UPDATE_USER" : "CREATE_USER",
          ...(isEditing ? { userId: editingUser.id } : {}),
          email: userForm.email,
          password: userForm.password,
          name: userForm.name,
          phone: userForm.phone,
          position: userForm.position,
          roleId: userForm.roleId,
          branchCodes,
          departmentCodes: userForm.departmentCodes,
          // Đổi cửa hàng sau khi đã tick kho thì bỏ những kho không còn thuộc cửa hàng mới.
          warehouseCodes: userForm.warehouseCodes.filter((code) => warehousesOfBranch(userForm.branchCode).some((warehouse) => warehouse.code === code)),
        }),
      });

      const payload = await res.json();
      if (res.ok) {
        setIsUserModalOpen(false);
        setEditingUser(null);
        await loadData();
      } else {
        setUserFormError(payload.error || (isEditing ? "Không thể cập nhật người dùng." : "Không thể tạo người dùng."));
      }
    } catch {
      setUserFormError("Đã xảy ra lỗi kết nối.");
    } finally {
      setSavingUser(false);
    }
  };

  const activeUserCount = usersList.filter((u) => u.isActive !== false).length;
  const inactiveUserCount = usersList.length - activeUserCount;
  const visibleUsers = usersList.filter((u) =>
    userStatusFilter === "ALL" ? true : userStatusFilter === "INACTIVE" ? u.isActive === false : u.isActive !== false,
  );

  const handleToggleUserActive = async (dbUser: PermissionUser) => {
    const activate = dbUser.isActive === false;
    const question = activate
      ? `Kích hoạt lại tài khoản "${dbUser.name}" (${dbUser.email})? Người dùng đăng nhập lại được với mật khẩu cũ.`
      : `Ngưng hoạt động tài khoản "${dbUser.name}" (${dbUser.email})?\n\nNgười dùng bị đăng xuất và không đăng nhập được nữa. Tài khoản, vai trò, phạm vi và tên trên chứng từ vẫn giữ nguyên — bật lại được bất cứ lúc nào.`;
    if (!confirm(question)) return;

    setTogglingUserId(dbUser.id);
    try {
      const res = await fetch("/api/permissions", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "SET_USER_ACTIVE", userId: dbUser.id, isActive: activate }),
      });
      const payload = await res.json();
      if (res.ok) {
        await loadData();
      } else {
        alert(payload.error || "Không đổi được trạng thái tài khoản.");
      }
    } catch {
      alert("Lỗi kết nối máy chủ.");
    } finally {
      setTogglingUserId(null);
    }
  };

  const handleDeleteUser = async (dbUser: PermissionUser) => {
    if (!confirm(`Xóa tài khoản "${dbUser.name}" (${dbUser.email})? Thao tác này không thể hoàn tác.\n\nNếu chỉ muốn khoá đăng nhập (nhân viên nghỉ việc), hãy bấm nút Ngưng hoạt động thay vì xoá.`)) return;

    try {
      const res = await fetch(`/api/permissions?userId=${dbUser.id}`, { method: "DELETE" });
      const payload = await res.json();
      if (res.ok) {
        await loadData();
      } else {
        alert(payload.error || "Không xóa được người dùng.");
      }
    } catch {
      alert("Lỗi kết nối máy chủ.");
    }
  };

  /** "/finance-operations?tab=cashbook" -> "/finance-operations" */
  const menuBasePathOf = (href: string) => href.split("?")[0];

  /**
   * Mục trong menuAccess có thuộc dòng menu này không: chính nó, hoặc một mục "?tab=" của cùng
   * trang mà tab ấy KHÔNG có dòng menu riêng (ví dụ "Sổ quỹ dòng tiền" nằm dưới "Sổ quỹ").
   * Tab đã có dòng menu riêng ("Thu chi ngày" = "/reports?tab=daily-cash") thuộc về dòng riêng
   * đó, không tính cho dòng cha — nếu không, tick một tab là cả "Báo cáo & BI" lẫn "Dòng tiền"
   * cùng hiện "Có" vì chung "/reports". Cùng luật với canAccessMenu ở lib/auth-demo.ts.
   */
  const entryBelongsToMenu = (entry: string, menuHref: string) => {
    if (entry === menuHref) return true;
    if (menuHref.includes("?")) return false;
    return entry.includes("?")
      && menuBasePathOf(entry) === menuHref
      && !appMenuItems.some((menu) => menu.href === entry);
  };

  const handleToggleMenuAccess = async (role: RoleItem, menuHref: string) => {
    if (role.name === "Admin") return;

    const standardRoles = ["Admin", "Kế toán tổng hợp", "Kế toán công nợ", "Quản lý", "Viewer"];

    let currentMenuAccess: string[];
    if (Array.isArray(role.menuAccess) && role.menuAccess.length > 0) {
      currentMenuAccess = [...role.menuAccess];
    } else {
      currentMenuAccess = appMenuItems
        .filter((item) => (item.roles as string[]).includes(role.name) || (!standardRoles.includes(role.name) && (role.actions || []).includes("view")))
        .map((item) => item.href);
    }

    // Dòng cha đại diện cho cả trang: bỏ tick phải gỡ luôn các mục "?tab=..." của trang đó.
    // Trước đây chỉ gỡ mỗi href trần, để lại mục tab mồ côi -> ma trận hiện dòng con "Có"
    // nhưng người dùng không thấy menu đâu cả.
    const isCurrentlyChecked = currentMenuAccess.some((href) => entryBelongsToMenu(href, menuHref));
    const newMenuAccess = isCurrentlyChecked
      ? currentMenuAccess.filter((href) => !entryBelongsToMenu(href, menuHref))
      : [...currentMenuAccess, menuHref];

    setRolesList((prev) =>
      prev.map((r) => (r.id === role.id ? { ...r, menuAccess: newMenuAccess } : r))
    );

    try {
      const res = await fetch("/api/permissions", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "UPDATE_ROLE_MENU",
          roleId: role.id,
          menuAccess: newMenuAccess,
        }),
      });
      if (!res.ok) {
        void loadData();
      }
    } catch {
      void loadData();
    }
  };

  /** Danh sách menu hiện tại của vai trò, suy ra mặc định nếu vai trò chưa từng được chỉnh. */
  const currentMenuAccessOf = (role: RoleItem) => {
    const standardRoles = ["Admin", "Kế toán tổng hợp", "Kế toán công nợ", "Quản lý", "Viewer"];
    if (Array.isArray(role.menuAccess) && role.menuAccess.length > 0) return [...role.menuAccess];
    return appMenuItems
      .filter((item) => (item.roles as string[]).includes(role.name) || (!standardRoles.includes(role.name) && (role.actions || []).includes("view")))
      .map((item) => item.href);
  };

  const saveMenuAccess = async (role: RoleItem, newMenuAccess: string[]) => {
    setRolesList((prev) => prev.map((r) => (r.id === role.id ? { ...r, menuAccess: newMenuAccess } : r)));
    try {
      const res = await fetch("/api/permissions", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "UPDATE_ROLE_MENU", roleId: role.id, menuAccess: newMenuAccess }),
      });
      if (!res.ok) void loadData();
    } catch {
      void loadData();
    }
  };

  /**
   * Tập tab thực sự mở được của một trang, đúng luật allowedMenuTabs bên lib/auth-demo:
   * có mục "?tab=" thì phạm vi đúng bằng những tab đó, không có mục nào thì mục "trần"
   * ("/reports") mở toàn bộ tab. Ma trận phải đọc theo luật này, nếu không tick một tab
   * mà vẫn còn mục trần sẽ hiện cả 12 tab đều "Có" trong khi thực tế chỉ mở được vài tab.
   */
  const effectiveTabIdsOf = (role: RoleItem, menuHref: string) => {
    const access = currentMenuAccessOf(role);
    const all = moduleTabs[menuHref] || [];
    const picked = access
      .filter((entry) => menuBasePathOf(entry) === menuHref && entry.includes("?") && !isSubTabEntry(entry))
      .map((entry) => new URLSearchParams(entry.split("?")[1] || "").get("tab"))
      .filter((tab): tab is string => Boolean(tab));
    if (picked.length > 0) return new Set(picked);
    return new Set(access.includes(menuHref) ? all.map((tab) => tab.id) : []);
  };

  /**
   * Bật/tắt một tab con: dựng lại toàn bộ mục của trang theo tập tab sau khi tick, thay vì
   * chắp thêm mục. Đủ tab thì chỉ giữ mục trần; còn thiếu tab thì chỉ liệt kê "?tab=" —
   * không kèm mục trần, vì mục trần đồng nghĩa "mở mọi tab". Mục cha vẫn hiện ngoài menu
   * nhờ luật trong canAccessMenu (một mục "?tab=" không phải menu riêng là đủ).
   */
  const handleToggleTabAccess = async (role: RoleItem, menuHref: string, tabId: string) => {
    if (role.name === "Admin") return;
    const current = currentMenuAccessOf(role);
    const picked = effectiveTabIdsOf(role, menuHref);
    if (picked.has(tabId)) picked.delete(tabId);
    else picked.add(tabId);

    await saveMenuAccess(role, buildPageAccess(current, menuHref, picked));
  };

  /**
   * Dựng lại mọi mục menuAccess của một trang từ tập tab được mở. Mục thu hẹp màn con ("&sub=")
   * của tab còn mở được giữ nguyên; tab bị gỡ thì gỡ luôn mục màn con của nó.
   */
  const buildPageAccess = (current: string[], menuHref: string, picked: Set<string>) => {
    const all = moduleTabs[menuHref] || [];
    const rest = current.filter((entry) => menuBasePathOf(entry) !== menuHref);
    const keptSubs = current.filter((entry) => menuBasePathOf(entry) === menuHref && isSubTabEntry(entry)
      && picked.has(new URLSearchParams(entry.split("?")[1] || "").get("tab") || ""));
    let next: string[];
    if (picked.size === 0) next = rest; // bỏ tick tab cuối cùng thì gỡ luôn trang khỏi vai trò
    else if (picked.size >= all.length) next = [...rest, menuHref, ...keptSubs];
    else next = [...rest, ...all.filter((tab) => picked.has(tab.id)).map((tab) => `${menuHref}?tab=${tab.id}`), ...keptSubs];
    return [...new Set(next)];
  };

  /** Màn con đang mở của một tab: tab không mở thì rỗng; không có mục "&sub=" nào thì mở đủ. */
  const effectiveSubIdsOf = (role: RoleItem, menuHref: string, tabId: string) => {
    if (!effectiveTabIdsOf(role, menuHref).has(tabId)) return new Set<string>();
    const subs = currentMenuAccessOf(role)
      .filter((entry) => menuBasePathOf(entry) === menuHref && isSubTabEntry(entry))
      .map((entry) => new URLSearchParams(entry.split("?")[1] || ""))
      .filter((params) => params.get("tab") === tabId)
      .map((params) => params.get("sub") as string);
    return new Set(subs.length > 0 ? subs : (moduleSubTabs[menuHref]?.[tabId] || []).map((sub) => sub.id));
  };

  /**
   * Bật/tắt một màn con (vd. "Điểm hòa vốn" trong Hoạch định P&L). Tab chưa mở thì tick màn con
   * sẽ mở tab với đúng màn con đó; bỏ tick màn con cuối cùng thì gỡ luôn tab.
   */
  const handleToggleSubTabAccess = async (role: RoleItem, menuHref: string, tabId: string, subId: string) => {
    if (role.name === "Admin") return;
    const allSubs = moduleSubTabs[menuHref]?.[tabId] || [];
    const tabs = effectiveTabIdsOf(role, menuHref);
    const subs = effectiveSubIdsOf(role, menuHref, tabId);
    if (subs.has(subId)) subs.delete(subId);
    else subs.add(subId);
    if (subs.size === 0) tabs.delete(tabId);
    else tabs.add(tabId);
    const withoutSubs = currentMenuAccessOf(role).filter((entry) => !(menuBasePathOf(entry) === menuHref && isSubTabEntry(entry)
      && new URLSearchParams(entry.split("?")[1] || "").get("tab") === tabId));
    const subEntries = subs.size > 0 && subs.size < allSubs.length
      ? allSubs.filter((sub) => subs.has(sub.id)).map((sub) => subTabEntry(menuHref, tabId, sub.id))
      : [];
    await saveMenuAccess(role, [...buildPageAccess(withoutSubs, menuHref, tabs), ...subEntries]);
  };

  const updateUserRole = async (userId: string, roleId: string) => {
    try {
      const res = await fetch("/api/permissions", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, roleId }),
      });
      if (res.ok) {
        void loadData();
      } else {
        alert("Lỗi cập nhật vai trò người dùng");
      }
    } catch {
      alert("Lỗi kết nối");
    }
  };

  const updateBranchAccess = async (userId: string, val: string) => {
    try {
      if (!val) return;
      const branchCodes = val.split(",");
      const res = await fetch("/api/permissions", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, branchCodes }),
      });
      if (res.ok) {
        void loadData();
      } else {
        alert("Lỗi cập nhật chi nhánh");
      }
    } catch (e) {
      console.error(e);
      alert("Lỗi kết nối");
    }
  };

  const handleLogout = async () => {
    await logout();
    router.push("/login");
  };

  if (isCheckingAuth) {
    return (
      <div className="flex h-screen w-full items-center justify-center bg-slate-100">
        <div className="h-10 w-10 animate-spin rounded-full border-4 border-blue-600 border-t-transparent" />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-100 text-slate-800 pb-12">
      {/* Header */}
      <header className="sticky top-0 z-20 bg-white border-b border-slate-200 px-6 py-4 flex items-center justify-between shadow-sm">
        <div className="flex items-center gap-3">
          <div>
            <h1 className="text-xl font-bold text-slate-900">Phân quyền & Người dùng</h1>
            <p className="text-xs text-slate-500">Quản lý người dùng, vai trò động, ma trận phân quyền và phạm vi cửa hàng</p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <div className="text-right hidden sm:block">
            <p className="text-xs font-bold text-slate-900">{user?.name}</p>
            <p className="text-[11px] text-slate-500">{displayRoleName(user?.role)}</p>
          </div>
          <button
            onClick={handleLogout}
            className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold hover:bg-slate-50 transition"
          >
            Đăng xuất
          </button>
        </div>
      </header>

      <main className="max-w-7xl mx-auto p-6 space-y-6">
        {/* Dynamic Roles Cards Section */}
        <section className="space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-lg font-bold text-slate-900">Ma trận vai trò & Quyền hệ thống</h2>
              <p className="text-xs text-slate-500">Các vai trò có thể chỉnh sửa ma trận quyền linh hoạt theo nhu cầu</p>
            </div>
            <button
              onClick={handleOpenCreateRoleModal}
              className="bg-blue-600 hover:bg-blue-700 active:scale-95 text-white px-4 py-2 rounded-lg text-xs font-bold flex items-center gap-2 shadow-sm transition"
            >
              <span className="material-symbols-outlined text-base">add_moderator</span>
              Tạo vai trò mới
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {loadingData ? (
              <div className="col-span-full bg-white p-6 rounded-xl text-center text-slate-400 text-xs font-bold">
                Đang tải danh sách vai trò...
              </div>
            ) : (
              rolesList.map((role) => (
                <div key={role.id} className="bg-white border border-slate-200 rounded-xl p-5 shadow-sm flex flex-col justify-between hover:shadow-md transition relative group">
                  <div>
                    <div className="flex items-start justify-between">
                      <div>
                        <span className="text-[10px] text-slate-400 uppercase tracking-wider font-bold">VAI TRÒ</span>
                        <h3 className="font-bold text-slate-900 text-base">{displayRoleName(role.name)}</h3>
                      </div>
                      <span className="text-[11px] bg-slate-100 text-slate-600 font-bold px-2 py-0.5 rounded-full border border-slate-200">
                        {role._count?.users || 0} user
                      </span>
                    </div>

                    {/* Action tags matrix */}
                    <div className="mt-4 flex flex-wrap gap-1.5">
                      {(role.actions || []).map((act) => (
                        <span key={act} className="text-[11px] rounded bg-slate-100 px-2 py-1 font-semibold text-slate-700 border border-slate-200/60">
                          {act}
                        </span>
                      ))}
                      {NOTIFICATION_TYPES.filter((type) => (role.notificationTypes || []).includes(type.key)).map((type) => (
                        <span key={type.key} className="text-[11px] rounded bg-amber-50 px-2 py-1 font-semibold text-amber-800 border border-amber-200 inline-flex items-center gap-1">
                          <span className="material-symbols-outlined text-[13px]">notifications</span>
                          {type.label}
                        </span>
                      ))}
                    </div>
                  </div>

                  {/* Role Card Actions */}
                  <div className="mt-5 pt-3 border-t border-slate-100 flex items-center justify-between">
                    <button
                      onClick={() => handleOpenEditRoleModal(role)}
                      className="text-xs font-bold text-blue-600 hover:text-blue-800 flex items-center gap-1 transition"
                    >
                      <span className="material-symbols-outlined text-sm">edit</span> Chỉnh sửa quyền
                    </button>
                    {(!role._count?.users || role._count.users === 0) && !["Admin"].includes(role.name) && (
                      <button
                        onClick={() => handleDeleteRole(role)}
                        className="text-xs font-bold text-rose-500 hover:text-rose-700 flex items-center gap-1 transition"
                      >
                        <span className="material-symbols-outlined text-sm">delete</span> Xóa
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        {/* User Account Assignment Table */}
        <section className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
          <div className="p-5 border-b border-slate-200 flex items-center justify-between">
            <div>
              <h2 className="font-bold text-slate-900">Danh sách người dùng & Gán vai trò</h2>
              <p className="text-xs text-slate-500 mt-1">Phân vai trò động và giới hạn chi nhánh cho từng tài khoản</p>
            </div>
            <div className="flex items-center gap-3">
              <span className="text-xs bg-emerald-50 text-emerald-700 px-2.5 py-1 rounded-full font-bold border border-emerald-100">
                {activeUserCount} đang hoạt động
              </span>
              {inactiveUserCount > 0 && (
                <span className="text-xs bg-slate-100 text-slate-600 px-2.5 py-1 rounded-full font-bold border border-slate-200">
                  {inactiveUserCount} ngưng
                </span>
              )}
              <select
                value={userStatusFilter}
                onChange={(e) => setUserStatusFilter(e.target.value as UserStatusFilter)}
                title="Lọc theo trạng thái tài khoản"
                className="bg-white border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs font-semibold text-slate-700 outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 cursor-pointer"
              >
                <option value="ACTIVE">Đang hoạt động</option>
                <option value="INACTIVE">Ngưng hoạt động</option>
                <option value="ALL">Tất cả</option>
              </select>
              <ExportExcelButton fileName="danh_sach_tai_khoan" sheetName="Tai khoan" targetId="user-list-table" />
              <button
                onClick={handleOpenCreateUserModal}
                className="bg-blue-600 hover:bg-blue-700 active:scale-95 text-white px-3.5 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 shadow-sm transition"
              >
                <span className="material-symbols-outlined text-base">person_add</span>
                Tạo người dùng mới
              </button>
            </div>
          </div>
          {/* Khung cuộn riêng (khách 22/10/2026): bảng dài không đẩy cả trang, tiêu đề cột đứng yên khi cuộn. */}
          <div id="user-list-table" className="overflow-auto max-h-[60vh] overscroll-contain">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-50 text-slate-500 text-xs uppercase font-bold [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-slate-50 [&_th]:shadow-[0_1px_0_#e2e8f0]">
                <tr>
                  <th className="px-4 py-3">Người dùng (Họ & tên)</th>
                  <th className="px-4 py-3">Chức vụ & SĐT</th>
                  <th className="px-4 py-3">Vai trò phân công</th>
                  <th className="px-4 py-3">Phạm vi cửa hàng</th>
                  <th className="px-4 py-3">Trạng thái</th>
                  <th className="px-4 py-3 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loadingData ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                      Đang tải danh sách người dùng...
                    </td>
                  </tr>
                ) : visibleUsers.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                      {userStatusFilter === "INACTIVE" ? "Không có tài khoản nào đang ngưng hoạt động." : "Không có tài khoản nào."}
                    </td>
                  </tr>
                ) : (
                  visibleUsers.map((dbUser) => {
                    const branches = dbUser.branchAccesses.map((branchAccess) => branchAccess.branchCode);
                    const inactive = dbUser.isActive === false;
                    return (
                      <tr key={dbUser.id} className={`hover:bg-slate-50 transition ${inactive ? "bg-slate-50/70 [&>td:not(:nth-last-child(-n+2))]:opacity-60" : ""}`}>
                        <td className="px-4 py-3">
                          <p className="font-bold text-slate-900">{dbUser.name}</p>
                          <p className="text-xs text-slate-500"><CopyableText value={dbUser.email} /></p>
                        </td>
                        <td className="px-4 py-3">
                          <p className="text-xs font-bold text-slate-800">{dbUser.position || "-"}</p>
                          <p className="text-xs text-slate-500">{dbUser.phone || "-"}</p>
                        </td>
                        <td className="px-4 py-3">
                          <select
                            value={dbUser.roleId || dbUser.role?.id || ""}
                            onChange={(e) => updateUserRole(dbUser.id, e.target.value)}
                            className="bg-white border border-slate-300 rounded px-2.5 py-1.5 text-xs font-semibold text-slate-800 outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 cursor-pointer"
                          >
                            <option value="">Chưa gán vai trò</option>
                            {rolesList.map((r) => (
                              <option key={r.id} value={r.id}>
                                {displayRoleName(r.name)}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="px-4 py-3">
                          <select
                            value={branchChoiceOf(branches)}
                            onChange={(e) => updateBranchAccess(dbUser.id, e.target.value)}
                            className="bg-white border border-slate-300 rounded px-2.5 py-1.5 text-xs font-semibold text-slate-800 outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 cursor-pointer"
                          >
                            {branches.length === 0 && <option value="">Chưa phân cửa hàng</option>}
                            {isExtraBranchChoice(branchChoiceOf(branches)) && <option value={branchChoiceOf(branches)}>{branchAccessLabel(branches)}</option>}
                            {branchScopeOptions.map((option) => (
                              <option key={option.code} value={option.code}>
                                {option.label}
                              </option>
                            ))}
                          </select>
                          {(dbUser.warehouseAccesses || []).length > 0 && (
                            <p className="mt-1 text-[11px] text-slate-500" title="Phạm vi kho khi kiểm kê / nhập xuất nguyên liệu">
                              Kho: {(dbUser.warehouseAccesses || []).map((access) => access.warehouseCode).join(", ")}
                            </p>
                          )}
                          {(dbUser.departmentAccesses || []).length > 0 && (
                            <p className="mt-1 text-[11px] text-slate-500" title="Phạm vi phòng ban khi kiểm kê CCDC/tài sản">
                              Bộ phận: {(dbUser.departmentAccesses || []).map((access) => access.departmentCode).join(", ")}
                            </p>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          {inactive ? (
                            <div>
                              <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-slate-200 text-slate-600">
                                <span className="h-1.5 w-1.5 rounded-full bg-slate-500" />
                                Ngưng hoạt động
                              </span>
                              {dbUser.deactivatedAt && (
                                <p className="mt-1 text-[11px] text-slate-500">
                                  Từ {new Date(dbUser.deactivatedAt).toLocaleDateString("vi-VN")}
                                  {dbUser.deactivatedBy ? ` · ${dbUser.deactivatedBy}` : ""}
                                </p>
                              )}
                            </div>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-100">
                              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                              Đang hoạt động
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              title={inactive ? "Kích hoạt lại tài khoản" : "Ngưng hoạt động (khoá đăng nhập, không xoá)"}
                              disabled={togglingUserId === dbUser.id}
                              onClick={() => handleToggleUserActive(dbUser)}
                              className={`h-8 w-8 rounded-lg border grid place-items-center transition disabled:opacity-50 ${inactive
                                ? "border-emerald-200 text-emerald-700 bg-emerald-50 hover:bg-emerald-100"
                                : "border-slate-200 text-slate-600 hover:bg-amber-50 hover:text-amber-700 hover:border-amber-200"}`}
                            >
                              <span className="material-symbols-outlined text-lg">{inactive ? "person_check" : "person_off"}</span>
                            </button>
                            <button
                              type="button"
                              title="Chỉnh sửa thông tin tài khoản"
                              onClick={() => handleOpenEditUserModal(dbUser)}
                              className="h-8 w-8 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-100 hover:text-blue-700 grid place-items-center transition"
                            >
                              <span className="material-symbols-outlined text-lg">edit</span>
                            </button>
                            <button
                              type="button"
                              title="Xóa tài khoản"
                              onClick={() => handleDeleteUser(dbUser)}
                              className="h-8 w-8 rounded-lg border border-slate-200 text-slate-600 hover:bg-rose-50 hover:text-rose-600 hover:border-rose-200 grid place-items-center transition"
                            >
                              <span className="material-symbols-outlined text-lg">delete</span>
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* Menu Access Matrix Grid */}
        <section className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
          <div className="p-5 border-b border-slate-200 flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="font-bold text-slate-900">Ma trận truy cập Menu chức năng</h2>
              <p className="text-xs text-slate-500 mt-1">Tổng quan quyền mở các trang chức năng trên thanh Sidebar</p>
            </div>
            <ExportExcelButton fileName="ma_tran_quyen_menu" sheetName="Quyen menu" />
          </div>
          <div className="overflow-auto max-h-[60vh] overscroll-contain">
            {/* Cột tên menu đứng yên khi kéo ngang (khách 22/10/2026); ô góc nằm trên cả tiêu đề lẫn cột. */}
            <table className="w-full text-left text-sm [&_tr>:first-child]:sticky [&_tr>:first-child]:left-0 [&_tr>:first-child]:min-w-[220px] [&_tbody_tr>:first-child]:z-[5] [&_tbody_tr>:first-child]:bg-white [&_tbody_tr>:first-child]:shadow-[1px_0_0_#e2e8f0] [&_thead_th:first-child]:z-20">
              <thead className="bg-slate-50 text-slate-500 text-xs uppercase font-bold [&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-slate-50 [&_th]:shadow-[0_1px_0_#e2e8f0]">
                <tr>
                  <th className="px-4 py-3">Menu</th>
                  {rolesList.map((r) => (
                    <th key={r.id} className="px-4 py-3">
                      {displayRoleName(r.name)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {appMenuItems.flatMap((item) => [
                  <tr key={item.name} className="hover:bg-slate-50">
                    <td className="px-4 py-3 font-bold text-slate-900">
                      <span className="material-symbols-outlined text-base mr-2 align-middle text-slate-400">{item.icon}</span>
                      {item.name}
                    </td>
                    {rolesList.map((r) => {
                      const standardRoles = ["Admin", "Kế toán tổng hợp", "Kế toán công nợ", "Quản lý", "Viewer"];
                      const isAdmin = r.name === "Admin";
                      const isMenuChecked = isAdmin
                        ? true
                        : Array.isArray(r.menuAccess) && r.menuAccess.length > 0
                        ? r.menuAccess.includes(item.name)
                          || r.menuAccess.some((entry) => entryBelongsToMenu(entry, item.href))
                        : (item.roles as string[]).includes(r.name) || (!standardRoles.includes(r.name) && (r.actions || []).includes("view"));

                      return (
                        <td key={r.id} className="px-4 py-3">
                          <label
                            title={isAdmin ? "Tài khoản Admin có toàn quyền mở tất cả Menu" : "Tích để bật/tắt quyền mở Menu này"}
                            className={`inline-flex items-center gap-2 select-none ${isAdmin ? "cursor-not-allowed opacity-80" : "cursor-pointer group"}`}
                          >
                            <input
                              type="checkbox"
                              disabled={isAdmin}
                              checked={isMenuChecked}
                              onChange={() => handleToggleMenuAccess(r, item.href)}
                              className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 cursor-pointer disabled:cursor-not-allowed transition"
                            />
                            <span className={`text-xs font-bold transition ${isMenuChecked ? "text-emerald-600" : "text-slate-400 group-hover:text-slate-600"}`}>
                              {isMenuChecked ? "Có" : "-"}
                            </span>
                          </label>
                        </td>
                      );
                    })}
                  </tr>,
                  ...(moduleTabs[item.href] || []).flatMap((tab, tabIndex, tabs) => [
                    // Báo cáo & BI: dòng tiêu đề nhóm trước tab đầu của mỗi nhóm (khách 25/11/2026).
                    ...(item.href === "/reports" && (tabIndex === 0 || reportTabSectionLabel(tabs[tabIndex - 1].id) !== reportTabSectionLabel(tab.id))
                      ? [
                          <tr key={`${item.name}-group-${tab.id}`} className="bg-slate-100/70">
                            <td colSpan={rolesList.length + 1} className="px-4 py-1.5 pl-10 text-[11px] font-bold uppercase tracking-wide text-slate-500">
                              {reportTabSectionLabel(tab.id)}
                            </td>
                          </tr>,
                        ]
                      : []),
                    <tr key={`${item.name}-${tab.id}`} className="bg-slate-50/60 hover:bg-slate-100/60">
                      <td className="px-4 py-2 pl-12 text-xs font-medium text-slate-600">
                        <span className="material-symbols-outlined text-sm mr-2 align-middle text-slate-300">subdirectory_arrow_right</span>
                        {tab.label}
                      </td>
                      {rolesList.map((r) => {
                        const isAdmin = r.name === "Admin";
                        const isTabChecked = isAdmin || effectiveTabIdsOf(r, item.href).has(tab.id);
                        return (
                          <td key={r.id} className="px-4 py-2">
                            <label
                              title={isAdmin ? "Tài khoản Admin có toàn quyền" : `Tích để bật/tắt riêng tab "${tab.label}"`}
                              className={`inline-flex items-center gap-2 select-none ${isAdmin ? "cursor-not-allowed opacity-80" : "cursor-pointer group"}`}
                            >
                              <input
                                type="checkbox"
                                disabled={isAdmin}
                                checked={isTabChecked}
                                onChange={() => handleToggleTabAccess(r, item.href, tab.id)}
                                className="w-3.5 h-3.5 rounded text-blue-600 focus:ring-blue-500 cursor-pointer disabled:cursor-not-allowed transition"
                              />
                              <span className={`text-[11px] font-bold transition ${isTabChecked ? "text-emerald-600" : "text-slate-400 group-hover:text-slate-600"}`}>
                                {isTabChecked ? "Có" : "-"}
                              </span>
                            </label>
                          </td>
                        );
                      })}
                    </tr>,
                    ...(moduleSubTabs[item.href]?.[tab.id] || []).map((sub) => (
                      <tr key={`${item.name}-${tab.id}-${sub.id}`} className="bg-slate-50/30 hover:bg-slate-100/60">
                        <td className="px-4 py-1.5 pl-20 text-[11px] text-slate-500">
                          <span className="material-symbols-outlined text-xs mr-1.5 align-middle text-slate-300">subdirectory_arrow_right</span>
                          {sub.label}
                        </td>
                        {rolesList.map((r) => {
                          const isAdmin = r.name === "Admin";
                          const isSubChecked = isAdmin || effectiveSubIdsOf(r, item.href, tab.id).has(sub.id);
                          return (
                            <td key={r.id} className="px-4 py-1.5">
                              <label
                                title={isAdmin ? "Tài khoản Admin có toàn quyền" : `Tích để bật/tắt riêng màn "${sub.label}" trong tab "${tab.label}"`}
                                className={`inline-flex items-center gap-2 select-none ${isAdmin ? "cursor-not-allowed opacity-80" : "cursor-pointer group"}`}
                              >
                                <input
                                  type="checkbox"
                                  disabled={isAdmin}
                                  checked={isSubChecked}
                                  onChange={() => handleToggleSubTabAccess(r, item.href, tab.id, sub.id)}
                                  className="w-3 h-3 rounded text-blue-600 focus:ring-blue-500 cursor-pointer disabled:cursor-not-allowed transition"
                                />
                                <span className={`text-[10px] font-bold transition ${isSubChecked ? "text-emerald-600" : "text-slate-400 group-hover:text-slate-600"}`}>
                                  {isSubChecked ? "Có" : "-"}
                                </span>
                              </label>
                            </td>
                          );
                        })}
                      </tr>
                    )),
                  ]),
                ])}
              </tbody>
            </table>
          </div>
        </section>
      </main>

      {/* Role Permission Matrix Modal */}
      {isRoleModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-start justify-center p-4 overflow-y-auto overscroll-contain">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-xl my-auto overflow-hidden animate-in fade-in zoom-in duration-150">
            <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/50">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-blue-50 text-blue-600">
                  <span className="material-symbols-outlined text-xl">admin_panel_settings</span>
                </div>
                <div>
                  <h3 className="font-bold text-slate-900 text-base">
                    {editingRole ? `Sửa vai trò: ${editingRole.name}` : "Tạo vai trò mới"}
                  </h3>
                  <p className="text-xs text-slate-500">Thiết lập ma trận quyền được phép thao tác</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsRoleModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 p-1.5 rounded-lg hover:bg-slate-100 transition"
              >
                <span className="material-symbols-outlined text-xl">close</span>
              </button>
            </div>

            <form onSubmit={handleSaveRole} className="p-6 space-y-5">
              {roleFormError && (
                <div className="p-3 bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold rounded-lg flex items-center gap-2">
                  <span className="material-symbols-outlined text-base">error</span>
                  {roleFormError}
                </div>
              )}

              <div className="space-y-1.5">
                <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                  Tên vai trò <span className="text-rose-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  value={roleForm.name}
                  onChange={(e) => {
                    const name = e.target.value;
                    setRoleForm((current) => ({
                      ...current,
                      name,
                      actions: ["Admin", "Kế toán tổng hợp"].includes(name.trim())
                        ? current.actions
                        : current.actions.filter((action) => action !== "edit_past"),
                    }));
                  }}
                  placeholder="Ví dụ: Kế toán kho, Thu ngân, Giám sát..."
                  className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-xl focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 outline-none transition font-semibold"
                />
              </div>

              {/* Actions Permission Matrix Grid */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                    Ma trận phân quyền (Hành động cấp phép)
                  </label>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleSelectAllActions}
                      className="text-[11px] font-bold text-blue-600 hover:underline"
                    >
                      Tích tất cả
                    </button>
                    <span className="text-slate-300">|</span>
                    <button
                      type="button"
                      onClick={handleDeselectAllActions}
                      className="text-[11px] font-bold text-slate-500 hover:underline"
                    >
                      Bỏ chọn
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 max-h-60 overflow-y-auto pr-1">
                  {ALL_APP_ACTIONS.map((action) => {
                    const isChecked = roleForm.actions.includes(action.key);
                    const isDisabled = action.key === "edit_past" && !["Admin", "Kế toán tổng hợp"].includes(roleForm.name.trim());
                    return (
                      <label
                        key={action.key}
                        onClick={() => !isDisabled && handleToggleAction(action.key)}
                        className={`flex items-start gap-3 p-3 rounded-xl border select-none transition ${
                          isDisabled
                            ? "cursor-not-allowed border-slate-200 bg-slate-100 text-slate-400 opacity-70"
                            : "cursor-pointer"
                        } ${
                          isChecked
                            ? "bg-blue-50/70 border-blue-200 text-blue-950 shadow-xs"
                            : "bg-slate-50/50 border-slate-200 text-slate-600 hover:bg-slate-100/60"
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={isChecked}
                          disabled={isDisabled}
                          onChange={() => {}} // Handled by label click
                          className="mt-0.5 rounded text-blue-600 focus:ring-blue-500"
                        />
                        <div>
                          <p className="text-xs font-bold flex items-center gap-1.5">
                            <span className="font-mono bg-white px-1.5 py-0.5 rounded border border-slate-200 text-[11px] text-slate-700">
                              {action.label}
                            </span>
                          </p>
                          <p className="text-[11px] text-slate-500 mt-0.5">{action.desc}</p>
                          {isDisabled && <p className="mt-1 text-[10px] font-semibold text-amber-600">Chỉ áp dụng cho Admin/Kế toán tổng hợp</p>}
                        </div>
                      </label>
                    );
                  })}
                </div>
              </div>

              {/* Nhận thông báo (khách 27/11/2026): vai trò tick loại nào thì người thuộc vai trò đó nhận ở chuông + điện thoại. */}
              <div className="space-y-2">
                <label className="text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5">
                  <span className="material-symbols-outlined text-[16px]">notifications</span>
                  Nhận thông báo
                </label>
                {NOTIFICATION_TYPES.map((type) => {
                  const isChecked = roleForm.notificationTypes.includes(type.key);
                  return (
                    <label
                      key={type.key}
                      className={`flex items-start gap-3 p-3 rounded-xl border cursor-pointer select-none transition ${
                        isChecked ? "bg-amber-50/70 border-amber-200 text-amber-950" : "bg-slate-50/50 border-slate-200 text-slate-600 hover:bg-slate-100/60"
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() =>
                          setRoleForm((prev) => ({
                            ...prev,
                            notificationTypes: isChecked
                              ? prev.notificationTypes.filter((key) => key !== type.key)
                              : [...prev.notificationTypes, type.key],
                          }))
                        }
                        className="mt-0.5 rounded text-amber-600 focus:ring-amber-500"
                      />
                      <div>
                        <p className="text-xs font-bold">{type.label}</p>
                        <p className="text-[11px] text-slate-500 mt-0.5">{type.desc}</p>
                      </div>
                    </label>
                  );
                })}
              </div>

              <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setIsRoleModalOpen(false)}
                  className="px-4 py-2 text-xs font-bold text-slate-600 hover:bg-slate-100 rounded-xl transition"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={savingRole}
                  className="px-5 py-2 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 active:scale-95 rounded-xl shadow-md transition flex items-center gap-2 disabled:opacity-50"
                >
                  {savingRole && <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin"></div>}
                  {editingRole ? "Cập nhật vai trò" : "Tạo vai trò"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Create User Modal — form dài hơn màn điện thoại: khung nền tự cuộn, my-auto giữ hộp ở giữa khi đủ chỗ (khách 25/10/2026). */}
      {isUserModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-start justify-center p-4 overflow-y-auto overscroll-contain">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-lg my-auto overflow-hidden animate-in fade-in zoom-in duration-150">
            <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/50">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-blue-50 text-blue-600">
                  <span className="material-symbols-outlined text-xl">
                    {editingUser ? "manage_accounts" : "person_add"}
                  </span>
                </div>
                <div>
                  <h3 className="font-bold text-slate-900 text-base">
                    {editingUser ? "Chỉnh sửa người dùng" : "Tạo người dùng mới"}
                  </h3>
                  <p className="text-xs text-slate-500">
                    {editingUser
                      ? "Cập nhật thông tin tài khoản, vai trò và phạm vi cửa hàng"
                      : "Khai báo thông tin tài khoản & gán vai trò"}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsUserModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 p-1.5 rounded-lg hover:bg-slate-100 transition"
              >
                <span className="material-symbols-outlined text-xl">close</span>
              </button>
            </div>

            <form onSubmit={handleSaveUser} className="p-6 space-y-4">
              {userFormError && (
                <div className="p-3 bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold rounded-lg flex items-center gap-2">
                  <span className="material-symbols-outlined text-base">error</span>
                  {userFormError}
                </div>
              )}

              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                  User / Email đăng nhập <span className="text-rose-500">*</span>
                </label>
                <input
                  type="email"
                  required
                  value={userForm.email}
                  onChange={(e) => setUserForm({ ...userForm, email: e.target.value })}
                  placeholder="VD: namtv@fin-erp.vn"
                  className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 outline-none transition font-semibold"
                />
              </div>

              {/* Password Inputs Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {/* Password Field */}
                <div className="space-y-1">
                  <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                    {editingUser ? "Mật khẩu mới" : "Mật khẩu"}
                    {!editingUser && <span className="text-rose-500"> *</span>}
                  </label>
                  <div className="relative">
                    <input
                      type={showPassword ? "text" : "password"}
                      required={!editingUser}
                      autoComplete="new-password"
                      value={userForm.password}
                      onChange={(e) => setUserForm({ ...userForm, password: e.target.value })}
                      onPaste={(e) => {
                        const pasted = e.clipboardData.getData("text");
                        if (pasted) {
                          setUserForm((prev) => ({ ...prev, password: pasted }));
                        }
                      }}
                      placeholder={editingUser ? "Để trống nếu không đổi" : "Nhập mật khẩu (≥ 6 ký tự)"}
                      className="w-full px-3 py-2 pr-9 text-xs bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 outline-none transition font-semibold"
                    />
                    <button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setShowPassword(!showPassword);
                      }}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 transition flex items-center justify-center p-1"
                      title={showPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
                    >
                      <span className="material-symbols-outlined text-base pointer-events-none">
                        {showPassword ? "visibility_off" : "visibility"}
                      </span>
                    </button>
                  </div>
                  {/* Password Strength Indicator */}
                  {userForm.password && (
                    <div className="mt-1 flex items-center justify-between text-[10px]">
                      <span className={`px-1.5 py-0.5 rounded border font-bold ${getPasswordStrength(userForm.password).color}`}>
                        Độ mạnh: {getPasswordStrength(userForm.password).label}
                      </span>
                    </div>
                  )}
                </div>

                {/* Confirm Password Field */}
                <div className="space-y-1">
                  <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                    Xác nhận mật khẩu
                    {!editingUser && <span className="text-rose-500"> *</span>}
                  </label>
                  <div className="relative">
                    <input
                      type={showConfirmPassword ? "text" : "password"}
                      required={!editingUser || !!userForm.password}
                      disabled={!!editingUser && !userForm.password}
                      autoComplete="new-password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      onPaste={(e) => {
                        const pasted = e.clipboardData.getData("text");
                        if (pasted) {
                          setConfirmPassword(pasted);
                        }
                      }}
                      placeholder="Nhập lại mật khẩu..."
                      className={`w-full px-3 py-2 pr-9 text-xs bg-white border rounded-lg focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 outline-none transition font-semibold disabled:bg-slate-50 disabled:text-slate-400 ${
                        confirmPassword && confirmPassword !== userForm.password
                          ? "border-rose-300 bg-rose-50/40"
                          : confirmPassword && confirmPassword === userForm.password
                          ? "border-emerald-300 bg-emerald-50/40"
                          : "border-slate-300"
                      }`}
                    />
                    <button
                      type="button"
                      onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        setShowConfirmPassword(!showConfirmPassword);
                      }}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 transition flex items-center justify-center p-1"
                      title={showConfirmPassword ? "Ẩn mật khẩu" : "Hiện mật khẩu"}
                    >
                      <span className="material-symbols-outlined text-base pointer-events-none">
                        {showConfirmPassword ? "visibility_off" : "visibility"}
                      </span>
                    </button>
                  </div>
                  {/* Match Indicator */}
                  {confirmPassword && (
                    <p className={`text-[10px] font-bold mt-0.5 flex items-center gap-1 ${
                      confirmPassword === userForm.password ? "text-emerald-600" : "text-rose-600"
                    }`}>
                      <span className="material-symbols-outlined text-[12px]">
                        {confirmPassword === userForm.password ? "check_circle" : "cancel"}
                      </span>
                      {confirmPassword === userForm.password ? "Trùng khớp" : "Mật khẩu không khớp"}
                    </p>
                  )}
                </div>
              </div>

              <div className="space-y-1">
                <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                  Họ và tên <span className="text-rose-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  value={userForm.name}
                  onChange={(e) => setUserForm({ ...userForm, name: e.target.value })}
                  placeholder="VD: Trần Văn Nam"
                  className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 outline-none transition font-semibold"
                />
                <p className="text-[10px] text-blue-600 italic">
                  * Tên này sẽ thể hiện trên Quản lý công việc để gán phân công công việc.
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1">
                  <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">Số điện thoại</label>
                  <input
                    type="text"
                    value={userForm.phone}
                    onChange={(e) => setUserForm({ ...userForm, phone: e.target.value })}
                    placeholder="VD: 0901234567"
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 outline-none transition font-semibold"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">Chức vụ</label>
                  <input
                    type="text"
                    value={userForm.position}
                    onChange={(e) => setUserForm({ ...userForm, position: e.target.value })}
                    placeholder="VD: Kế toán viên, Quản lý kho"
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 outline-none transition font-semibold"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className="space-y-1">
                  <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                    Vai trò <span className="text-rose-500">*</span>
                  </label>
                  <select
                    required
                    value={userForm.roleId}
                    onChange={(e) => setUserForm({ ...userForm, roleId: e.target.value })}
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 outline-none transition font-semibold cursor-pointer"
                  >
                    <option value="">-- Chọn vai trò --</option>
                    {rolesList.map((r) => (
                      <option key={r.id} value={r.id}>
                        {displayRoleName(r.name)}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                    Phạm vi Cửa hàng <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={userForm.branchCode}
                    onChange={(e) => setUserForm({ ...userForm, branchCode: e.target.value })}
                    className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 outline-none transition font-semibold cursor-pointer"
                  >
                    <option value="" disabled>-- Chọn cửa hàng --</option>
                    {isExtraBranchChoice(userForm.branchCode) && <option value={userForm.branchCode}>{branchAccessLabel(userForm.branchCode.split(","))}</option>}
                    {branchScopeOptions.map((opt) => (
                      <option key={opt.code} value={opt.code}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1 sm:col-span-2">
                  <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                    Phạm vi kho (kiểm kê / nhập xuất nguyên liệu)
                  </label>
                  <p className="text-[11px] text-slate-500">
                    Không tick = thấy mọi kho của cửa hàng được gán. Tick kho nào thì ở màn Kho &amp; Định lượng chỉ chọn, kiểm kê và nhập / xuất được kho đó.
                  </p>
                  <div className="flex flex-wrap gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2 max-h-36 overflow-y-auto">
                    {warehousesOfBranch(userForm.branchCode).length === 0 && <span className="text-xs text-slate-400">Cửa hàng này chưa khai kho nào trong danh mục.</span>}
                    {warehousesOfBranch(userForm.branchCode).map((warehouse) => {
                      const checked = userForm.warehouseCodes.includes(warehouse.code);
                      return (
                        <label key={warehouse.code} className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-semibold ${checked ? "border-blue-300 bg-blue-50 text-blue-800" : "border-slate-200 bg-white text-slate-600"}`}>
                          <input
                            type="checkbox"
                            className="accent-blue-600"
                            checked={checked}
                            onChange={(e) => setUserForm((current) => ({
                              ...current,
                              warehouseCodes: e.target.checked
                                ? [...current.warehouseCodes, warehouse.code]
                                : current.warehouseCodes.filter((code) => code !== warehouse.code),
                            }))}
                          />
                          {warehouse.name} <span className="text-slate-400">({warehouse.code}{warehouse.branch ? ` · ${warehouse.branch}` : ""})</span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-1 sm:col-span-2">
                  <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                    Phạm vi phòng ban (kiểm kê CCDC/tài sản)
                  </label>
                  <p className="text-[11px] text-slate-500">
                    Không tick = thấy mọi phòng ban. Tick phòng ban nào thì ở màn Kiểm kê CCDC &amp; Tài sản chỉ thấy và duyệt được tài sản của phòng ban đó.
                  </p>
                  <div className="flex flex-wrap gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2 max-h-36 overflow-y-auto">
                    {departments.length === 0 && <span className="text-xs text-slate-400">Chưa có phòng ban trong danh mục.</span>}
                    {departments
                      .filter((department) => userForm.branchCode === "ALL" || !department.branch || department.branch === "ALL" || userForm.branchCode.split(",").includes(department.branch))
                      .map((department) => {
                        const checked = userForm.departmentCodes.includes(department.code);
                        return (
                          <label key={department.code} className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-semibold ${checked ? "border-blue-300 bg-blue-50 text-blue-800" : "border-slate-200 bg-white text-slate-600"}`}>
                            <input
                              type="checkbox"
                              className="accent-blue-600"
                              checked={checked}
                              onChange={(e) => setUserForm((current) => ({
                                ...current,
                                departmentCodes: e.target.checked
                                  ? [...current.departmentCodes, department.code]
                                  : current.departmentCodes.filter((code) => code !== department.code),
                              }))}
                            />
                            {department.name} <span className="text-slate-400">({department.code}{department.branch && department.branch !== "ALL" ? ` · ${department.branch}` : ""})</span>
                          </label>
                        );
                      })}
                  </div>
                </div>
              </div>

              <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setIsUserModalOpen(false)}
                  className="px-4 py-2 text-xs font-bold text-slate-600 hover:bg-slate-100 rounded-xl transition"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={savingUser}
                  className="px-5 py-2 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 active:scale-95 rounded-xl shadow-md transition flex items-center gap-2 disabled:opacity-50"
                >
                  {savingUser && <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin"></div>}
                  {editingUser ? "Lưu thay đổi" : "Tạo người dùng"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
