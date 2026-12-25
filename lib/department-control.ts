import type { PnlLineKey } from "@/lib/reports";

/**
 * Bốn "bộ phận quản trị" của báo cáo lãi lỗ theo bộ phận và kiểm soát ngân sách (họp khách
 * 25/12/2026, theo file Excel khách đang tự làm): Bếp, Bar, FOH và Chung.
 *
 * Mỗi khoản chi thuộc một trong ba nhóm kiểm soát:
 *  - A: trực tiếp của một bộ phận (gas là của Bếp);
 *  - B: dùng chung nhưng chia được theo tỷ lệ (thuê, điện, nước, cơm nhân viên);
 *  - C: chung cả nhà hàng, không chia (marketing, lương văn phòng).
 * Đây là kế toán quản trị: chỉ là cách ĐỌC số đã có, không sinh hay sửa bút toán.
 */
export type ControlCode = "KIT" | "BAR" | "FOH" | "CHUNG";
export type DirectCode = Exclude<ControlCode, "CHUNG">;
export type ControlGroup = "A" | "B" | "C";
export type Ratio = Record<DirectCode, number>;

export const CONTROL_DEPARTMENTS: ReadonlyArray<{ code: ControlCode; label: string }> = [
  { code: "KIT", label: "Bếp" },
  { code: "BAR", label: "Bar" },
  { code: "FOH", label: "FOH" },
  { code: "CHUNG", label: "Chung" },
];
export const DIRECT_CODES: readonly DirectCode[] = ["KIT", "BAR", "FOH"];

export const isControlCode = (value: unknown): value is ControlCode => CONTROL_DEPARTMENTS.some((row) => row.code === value);
/** Bộ phận gửi lên từ form: chỉ nhận bốn mã, còn lại coi như để theo hạng mục. */
export const controlDepartmentOrNull = (value: unknown): ControlCode | null => {
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  return isControlCode(code) ? code : null;
};
export const controlLabel = (code: string | null | undefined) => CONTROL_DEPARTMENTS.find((row) => row.code === code)?.label || code || "";

/** Bỏ dấu, chỉ giữ chữ và số, bọc khoảng trắng hai đầu để dò theo TỪ (" than " không dính "tham quan"). */
function words(value: string | null | undefined) {
  return ` ${(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
}
const has = (text: string, ...phrases: string[]) => phrases.some((phrase) => text.includes(` ${phrase} `));

/** Bộ phận nêu thẳng trong tên. Nêu từ hai bộ phận trở lên là dùng chung. */
function namedDepartment(text: string): ControlCode | null {
  const found: ControlCode[] = [];
  if (has(text, "bep", "kitchen", "kit")) found.push("KIT");
  if (has(text, "bar")) found.push("BAR");
  if (has(text, "foh", "phuc vu", "thu ngan")) found.push("FOH");
  return found.length === 0 ? null : found.length === 1 ? found[0] : "CHUNG";
}

export type ControlItem = { code: string; name: string; controlDepartment?: string | null; controlGroup?: string | null };
export type ItemControl = { department: ControlCode; group: ControlGroup; source: "declared" | "auto" };

const isRent = (text: string) => has(text, "mat bang", "thue nha", "thue cua hang");
const isPower = (text: string) => !has(text, "dien thoai", "dien may", "dien lanh") && (has(text, "tien dien", "cp dien", "chi phi dien", "dien nang", "dien sinh hoat", "dien nuoc") || text === " dien ");
const isWater = (text: string) => !has(text, "nuoc uong") && (has(text, "tien nuoc", "cp nuoc", "chi phi nuoc", "nuoc sinh hoat") || text === " nuoc ");
const isMeal = (text: string) => has(text, "com nhan vien", "com nv", "com ca", "com nld", "cp com", "chi phi com", "tien com");

/** Bộ phận + nhóm của một hạng mục P&L: số khách khai, chưa khai thì đoán theo tên. */
export function controlOfItem(item: ControlItem): ItemControl {
  const group = (item.controlGroup || "").toUpperCase();
  if (group === "A" || group === "B" || group === "C") {
    const department = isControlCode(item.controlDepartment) ? item.controlDepartment : "CHUNG";
    if (group !== "A" || department === "CHUNG") return { department: "CHUNG", group: group === "B" ? "B" : "C", source: "declared" };
    return { department, group: "A", source: "declared" };
  }
  const text = words(item.name);
  const named = namedDepartment(text);
  const auto = (department: ControlCode, controlGroup: ControlGroup): ItemControl => ({ department, group: controlGroup, source: "auto" });
  if (named) return named === "CHUNG" ? auto("CHUNG", "C") : auto(named, "A");
  // "than" (đốt) khác "thân": so trên tên còn dấu.
  const charcoal = /(^|[^\p{L}])than(?![\p{L}])/iu.test(item.name.normalize("NFC"));
  if (charcoal || has(text, "gas", "test mon")) return auto("KIT", "A");
  if (has(text, "da lanh", "da vien", "co2")) return auto("BAR", "A");
  if (has(text, "trang tri", "giat ui")) return auto("FOH", "A");
  if (isRent(text) || isPower(text) || isWater(text) || isMeal(text)) return auto("CHUNG", "B");
  return auto("CHUNG", "C");
}

/** Chữ hiển thị: "A. Bếp", "B. Chia theo tỷ lệ", "C. Chung". */
export const controlText = (control: Pick<ItemControl, "department" | "group">) =>
  control.group === "A" ? `A. ${controlLabel(control.department)}` : control.group === "B" ? "B. Chia theo tỷ lệ" : "C. Chung";

/** Hai ô khai trên hạng mục P&L. Nhóm trống = để tự nhận; chỉ nhóm A mới gắn bộ phận riêng. */
export function controlFields(group: unknown, department: unknown): { controlGroup: ControlGroup | null; controlDepartment: ControlCode | null } {
  const value = typeof group === "string" ? group.trim().toUpperCase() : "";
  const code = controlDepartmentOrNull(department);
  if (value === "A") return code && code !== "CHUNG" ? { controlGroup: "A", controlDepartment: code } : { controlGroup: "C", controlDepartment: "CHUNG" };
  if (value === "B" || value === "C") return { controlGroup: value, controlDepartment: "CHUNG" };
  return { controlGroup: null, controlDepartment: null };
}

/** Phòng ban trong danh mục (Team Bếp, BD & Marketing...) quy về bộ phận quản trị. */
export function controlOfDepartment(department: { code: string; name?: string | null }): ControlCode {
  if (isControlCode(department.code)) return department.code;
  return namedDepartment(words(department.code)) || namedDepartment(words(department.name)) || "CHUNG";
}

export type ExpenseSection = "cogs" | "payroll" | "direct" | "allocated" | "common" | "capex" | "otherIncome";

/**
 * Một khoản đứng ở dòng nào, cột nào. `department` null = chia theo tỷ lệ của hạng mục.
 * Bộ phận ghi trên chính dòng (phiếu chi, kho xuất, bảng lương) luôn thắng khai báo của hạng mục.
 */
export function classifyExpense(lineKey: Exclude<PnlLineKey, "revenue">, lineDepartment: ControlCode | null, item: ItemControl): { section: ExpenseSection; department: ControlCode | null } {
  const department = lineDepartment || item.department;
  if (lineKey === "cogs" || lineKey === "capex" || lineKey === "otherIncome") return { section: lineKey, department };
  if (department !== "CHUNG") return { section: lineKey === "payroll" ? "payroll" : "direct", department };
  // Lương bộ phận văn phòng là chi phí chung, không chia về Bếp / Bar / FOH.
  if (lineKey !== "payroll" && item.group === "B") return { section: "allocated", department: null };
  return { section: "common", department: "CHUNG" };
}

/**
 * Tỷ lệ khi cửa hàng chưa khai — đúng số trong bản vẽ khách duyệt 25/12/2026. Khoản lạ chia như
 * tiền thuê (theo diện tích).
 */
export function defaultRatio(itemName: string): Ratio {
  const text = words(itemName);
  if (isPower(text)) return { KIT: 0.5, BAR: 0.2, FOH: 0.3 };
  if (isWater(text)) return { KIT: 0.6, BAR: 0.2, FOH: 0.2 };
  if (isMeal(text)) return { KIT: 0.45, BAR: 0.15, FOH: 0.4 };
  return { KIT: 0.3, BAR: 0.2, FOH: 0.5 };
}

/** Khoá trong DepartmentCostRatio.metric; "payroll" là tỷ trọng lương chuẩn, thứ khác hẳn. */
export const ALLOCATION_METRIC_PREFIX = "alloc:";
export type RatioRow = { period: string; branchCode: string; departmentCode: string; metric: string; ratio: number };

/**
 * Tỷ lệ có hiệu lực ở một tháng: lần khai gần nhất không sau tháng đó; tháng trước lần khai đầu
 * tiên dùng luôn lần khai đầu. `period` null = đang dùng mặc định.
 */
export function allocationRatioAt(rows: RatioRow[], query: { period: string; branchCode: string; item: ControlItem }): { ratio: Ratio; period: string | null } {
  const own = rows.filter((row) => row.metric === `${ALLOCATION_METRIC_PREFIX}${query.item.code}` && row.branchCode === query.branchCode);
  if (own.length === 0) return { ratio: defaultRatio(query.item.name), period: null };
  const periods = [...new Set(own.map((row) => row.period))].sort();
  const period = periods.filter((value) => value <= query.period).pop() || periods[0];
  const ratioOf = (code: DirectCode) => own.find((row) => row.period === period && row.departmentCode === code)?.ratio || 0;
  return { ratio: { KIT: ratioOf("KIT"), BAR: ratioOf("BAR"), FOH: ratioOf("FOH") }, period };
}

/** Chia tròn đồng, phần lẻ dồn vào bộ phận có tỷ lệ lớn nhất nên cộng lại luôn đúng số gốc. */
export function splitAmount(amount: number, ratio: Ratio): Ratio {
  const total = DIRECT_CODES.reduce((sum, code) => sum + ratio[code], 0) || 1;
  const parts = Object.fromEntries(DIRECT_CODES.map((code) => [code, Math.trunc((amount * ratio[code]) / total + Math.sign(amount) * 1e-6)])) as Ratio;
  const largest = DIRECT_CODES.reduce((best, code) => (ratio[code] > ratio[best] ? code : best));
  parts[largest] += amount - DIRECT_CODES.reduce((sum, code) => sum + parts[code], 0);
  return parts;
}
