/**
 * Dòng tiền năm: kế hoạch 12 tháng suy từ ngân sách, đặt cạnh tiền thực tế của báo cáo Nguồn tiền
 * (họp khách 25/12/2026). Cách chia hoạt động theo mẫu Báo cáo lưu chuyển tiền tệ B03-DN: lãi vay
 * thuộc hoạt động kinh doanh; vay, trả gốc, góp vốn, chia lợi nhuận là hoạt động tài chính.
 */
export type CashLineKey = "sales" | "otherIn" | "suppliers" | "payroll" | "opex" | "capex" | "financing";
export type CashLines = Record<CashLineKey, number>;

/** sign: chiều cộng vào tiền. `financing` là số thuần, có thể âm. */
export const CASH_LINES: ReadonlyArray<{ key: CashLineKey; label: string; sign: 1 | -1 }> = [
  { key: "sales", label: "Thu bán hàng", sign: 1 },
  { key: "otherIn", label: "Thu khác", sign: 1 },
  { key: "suppliers", label: "Trả nhà cung cấp", sign: -1 },
  { key: "payroll", label: "Lương", sign: -1 },
  { key: "opex", label: "Chi phí hoạt động", sign: -1 },
  { key: "capex", label: "Đầu tư", sign: -1 },
  { key: "financing", label: "Vay, góp vốn, chia lợi nhuận, nội bộ", sign: 1 },
];
export const emptyCashLines = (): CashLines => ({ sales: 0, otherIn: 0, suppliers: 0, payroll: 0, opex: 0, capex: 0, financing: 0 });
export const netOf = (lines: CashLines) => CASH_LINES.reduce((sum, { key, sign }) => sum + sign * lines[key], 0);

/** Khoản mục thu/chi khách tự đặt tên nên xếp dòng theo tên; màn hình cho xoè từng dòng để soát. */
export function classifyCashRow(side: "income" | "expense", row: { key: string; name: string }, isSales: boolean): CashLineKey {
  if (row.key === "DEPOSIT_IN" || row.key === "DEPOSIT_REFUND") return "sales";
  const text = ` ${row.name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/đ/gi, "d").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  const has = (...phrases: string[]) => phrases.some((phrase) => text.includes(` ${phrase} `));
  if (side === "income") {
    if (isSales) return "sales";
    return has("vay", "gop von", "von gop", "noi bo") ? "financing" : "otherIn";
  }
  if (has("lai vay")) return "opex";
  if (has("vay", "chia loi nhuan", "co tuc", "rut von", "hoan von", "noi bo")) return "financing";
  if (has("luong", "bhxh", "bao hiem xa hoi", "thuong nhan vien")) return "payroll";
  if (has("dau tu", "tai san", "tscd", "capex")) return "capex";
  if (has("nha cung cap", "ncc", "nguyen vat lieu", "nguyen lieu", "nvl", "hang hoa", "gia von", "cogs", "thuc pham", "mua hang")) return "suppliers";
  return "opex";
}

export type CashSettings = { supplierDays: number; payrollNextMonth: boolean };
export const DEFAULT_CASH_SETTINGS: CashSettings = { supplierDays: 0, payrollNextMonth: true };

export type CashActual = { opening: number; closing: number; lines: CashLines; details: Array<{ line: CashLineKey; name: string; amount: number }> };
export type CashPlanInput = {
  months: string[];
  /** Tháng đầu có số trên hệ thống (0 = tháng 1). */
  startIndex: number;
  opening: number;
  plan: { revenue: number[]; otherIncome: number[]; cogs: number[]; payroll: number[]; opex: number[]; capex: number[] };
  /** Kế hoạch tháng 12 năm trước, cho khoản trả chậm sang tháng 1. */
  prior: { cogs: number; payroll: number } | null;
  /** Khoản ngoài ngân sách nhập tay, đã trừ chi (vay, góp vốn, thuế phải nộp...). */
  manual: number[];
  actual: Array<CashActual | null>;
  /** Tháng cuối cùng đã trọn; -1 = chưa có. */
  completedThrough: number;
  settings: CashSettings;
};
export type CashPlanRow = {
  period: string;
  plan: { opening: number; lines: CashLines; closing: number } | null;
  actual: CashActual | null;
  /** Tháng đang chạy: thực tế mới tới hôm nay. */
  partial: boolean;
  /** Đã qua thì là số thực tế, còn lại = dự kiến tháng trước + kế hoạch tháng này. */
  forecastClosing: number | null;
};

/** Dời khoản chi đi `days` ngày (tháng 30 ngày). Tháng nằm trước số liệu thì dùng tháng 12 năm trước, không có thì dùng tháng đầu. */
export function delayed(values: number[], prior: number | null, days: number, startIndex: number) {
  const whole = Math.floor(days / 30);
  const part = (days % 30) / 30;
  const at = (index: number) => {
    if (index < 0) return prior || values[startIndex] || 0;
    return index < startIndex ? values[index] || values[startIndex] || 0 : values[index];
  };
  return values.map((_, index) => Math.round(at(index - whole) * (1 - part) + (part ? at(index - whole - 1) * part : 0)));
}

export function buildCashPlan(input: CashPlanInput): { rows: CashPlanRow[] } {
  const { plan, prior, settings, startIndex } = input;
  const suppliers = delayed(plan.cogs, prior?.cogs ?? null, settings.supplierDays, startIndex);
  const payroll = delayed(plan.payroll, prior?.payroll ?? null, settings.payrollNextMonth ? 30 : 0, startIndex);
  let planned = input.opening;
  let forecast = input.opening;
  const rows = input.months.map((period, index): CashPlanRow => {
    const actual = input.actual[index] || null;
    if (index < startIndex) return { period, plan: null, actual, partial: false, forecastClosing: null };
    const lines: CashLines = {
      sales: plan.revenue[index], otherIn: plan.otherIncome[index], suppliers: suppliers[index], payroll: payroll[index],
      opex: plan.opex[index], capex: plan.capex[index], financing: input.manual[index],
    };
    const opening = planned;
    planned += netOf(lines);
    const done = index <= input.completedThrough && actual;
    forecast = done ? actual.closing : forecast + netOf(lines);
    return { period, plan: { opening, lines, closing: planned }, actual, partial: Boolean(actual) && !done, forecastClosing: forecast };
  });
  return { rows };
}
