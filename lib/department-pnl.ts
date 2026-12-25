import type { PnlLineKey } from "@/lib/reports";
import type { PnlMatrixEntry } from "@/lib/report-budget";
import {
  ALLOCATION_METRIC_PREFIX, allocationRatioAt, classifyExpense, CONTROL_DEPARTMENTS, controlLabel, controlOfDepartment, controlOfItem, DIRECT_CODES, splitAmount,
  type ControlCode, type ControlItem, type ExpenseSection, type Ratio, type RatioRow,
} from "@/lib/department-control";

/**
 * Lãi lỗ theo bộ phận và kiểm soát ngân sách (họp khách 25/12/2026). Hàm thuần: nhận từng khoản
 * ĐÃ cộng vào P&L (PnlMatrixEntry) nên bốn cột cộng lại luôn bằng báo cáo P&L, không tính lại.
 */
export type Section = "revenue" | ExpenseSection;

/** Một khoản đã xếp dòng, xếp cột. `department` null = khoản nhóm B, chia theo tỷ lệ lúc lên báo cáo. */
export type Cell = {
  monthIndex: number;
  branchCode: string;
  lineKey: PnlLineKey;
  section: Section;
  department: ControlCode | null;
  itemCode: string;
  itemName: string;
  amount: number;
};

export type DepartmentContext = {
  months: string[];
  branchCode: string;
  items: ControlItem[];
  departments: Array<{ code: string; name: string }>;
  ratioRows: RatioRow[];
};

export type PlanItem = { code: string; name: string; months: number[]; plan: number[] | null };
export type PlanLine = { key: string; plan: number[]; groups: Array<{ code: string; name: string; plan: number[] | null; items: PlanItem[] }> };

const NO_ITEM = "NONE";
const UNSPLIT = "UNSPLIT";
const EPS = 0.5;
const zeros = () => Array.from({ length: 12 }, () => 0);
const add = (values: number[]) => values.reduce((sum, value) => sum + value, 0);

export function actualCells(entries: PnlMatrixEntry[], ctx: DepartmentContext): Cell[] {
  const itemByCode = new Map(ctx.items.map((item) => [item.code, item]));
  const departmentByCode = new Map(ctx.departments.map((department) => [department.code, department]));
  const merged = new Map<string, Cell>();
  for (const entry of entries) {
    const raw = entry.departmentCode?.trim();
    const own = raw ? controlOfDepartment(departmentByCode.get(raw) || { code: raw }) : null;
    let cell: Omit<Cell, "amount">;
    const base = { monthIndex: entry.monthIndex, branchCode: entry.branchCode, lineKey: entry.lineKey };
    if (entry.lineKey === "revenue") {
      // FOH không có doanh thu riêng: phụ thu, SVC, thuế GTGT đứng ở Chung như file của khách.
      cell = { ...base, section: "revenue", department: own === "KIT" || own === "BAR" ? own : "CHUNG", itemCode: NO_ITEM, itemName: "" };
    } else {
      const item = (entry.itemCode && itemByCode.get(entry.itemCode)) || { code: entry.itemCode || NO_ITEM, name: entry.itemName || "Chưa phân loại hạng mục" };
      cell = { ...base, ...classifyExpense(entry.lineKey, own, controlOfItem(item)), itemCode: item.code, itemName: item.name };
    }
    const key = [cell.monthIndex, cell.branchCode, cell.lineKey, cell.section, cell.department, cell.itemCode].join("|");
    const current = merged.get(key);
    if (current) current.amount += entry.amount;
    else merged.set(key, { ...cell, amount: entry.amount });
  }
  return [...merged.values()];
}

/** Dòng nào năm nay chưa có đồng thực tế nào (lập ngân sách năm mới, đầu tháng 1) thì mượn cơ cấu năm trước. */
export const MIX_LINES: readonly PnlLineKey[] = ["revenue", "cogs", "payroll", "otherOpex"];
export function mixSource(current: Cell[], previous: Cell[]): Cell[] {
  const present = new Set(current.filter((cell) => cell.amount > 0).map((cell) => cell.lineKey));
  return [...current, ...previous.filter((cell) => !present.has(cell.lineKey))];
}

/** Chia tròn đồng theo trọng số dương, phần lẻ vào phần lớn nhất. Không có trọng số nào thì trả null. */
function distribute<T>(amount: number, parts: Array<{ value: T; weight: number }>): Array<{ value: T; amount: number }> | null {
  const usable = parts.filter((part) => part.weight > 0);
  const total = add(usable.map((part) => part.weight));
  if (!(total > 0)) return null;
  const result = usable.map((part) => ({ value: part.value, weight: part.weight, amount: Math.trunc((amount * part.weight) / total) }));
  const largest = result.reduce((best, part) => (part.weight > best.weight ? part : best));
  largest.amount += amount - add(result.map((part) => part.amount));
  return result;
}

/**
 * Ngân sách theo bộ phận SUY TỪ ngân sách cửa hàng, khách không phải nhập hai lần:
 *  - hạng mục đã đặt ngân sách thì đứng đúng bộ phận của hạng mục;
 *  - nhóm đặt một số chung: phần chưa có hạng mục chia theo cơ cấu thực tế trong năm;
 *  - giá vốn, lương đặt cả dòng: theo tỷ trọng lương đã khai / cơ cấu thực tế;
 *  - không có căn cứ nào thì đứng ở Chung, ghi rõ "chưa chia".
 * Nhờ vậy cộng các bộ phận luôn bằng ngân sách cửa hàng. `mix` là số thực tế dùng làm căn cứ chia
 * (xem mixSource: đầu năm chưa có số thì mượn năm trước).
 */
export function planCells(statement: PlanLine[], mix: Cell[], ctx: DepartmentContext): Cell[] {
  const itemByCode = new Map(ctx.items.map((item) => [item.code, item]));
  const departmentByCode = new Map(ctx.departments.map((department) => [department.code, department]));
  const cells: Cell[] = [];
  const push = (cell: Omit<Cell, "branchCode">) => {
    if (cell.amount !== 0) cells.push({ ...cell, branchCode: ctx.branchCode });
  };

  /** Cơ cấu thực tế cả năm của một dòng P&L, theo bộ phận × hạng mục. */
  const mixOf = (lineKey: PnlLineKey) => {
    const parts = new Map<string, { value: Pick<Cell, "section" | "department" | "itemCode" | "itemName">; weight: number }>();
    for (const cell of mix) {
      if (cell.lineKey !== lineKey) continue;
      const key = `${cell.section}|${cell.department}|${cell.itemCode}`;
      const current = parts.get(key) || { value: { section: cell.section, department: cell.department, itemCode: cell.itemCode, itemName: cell.itemName }, weight: 0 };
      current.weight += cell.amount;
      parts.set(key, current);
    }
    return [...parts.values()];
  };
  const spentOf = (lineKey: PnlLineKey, itemCode: string) => add(mix.filter((cell) => cell.lineKey === lineKey && cell.itemCode === itemCode).map((cell) => cell.amount));
  const revenueMix = mixOf("revenue");
  const cogsMix = mixOf("cogs");
  const payrollMix = mixOf("payroll");

  /** Tỷ trọng lương chuẩn đã khai ở Ngân sách nhân sự, quy về bốn bộ phận. */
  const payrollRatioAt = (period: string) => {
    const latest = new Map<string, RatioRow>();
    for (const row of ctx.ratioRows) {
      if (row.metric !== "payroll" || row.branchCode !== ctx.branchCode || row.period > period) continue;
      const current = latest.get(row.departmentCode);
      if (!current || row.period > current.period) latest.set(row.departmentCode, row);
    }
    const weights = new Map<ControlCode, number>();
    for (const row of latest.values()) {
      const code = controlOfDepartment(departmentByCode.get(row.departmentCode) || { code: row.departmentCode });
      weights.set(code, (weights.get(code) || 0) + row.ratio);
    }
    return [...weights].map(([value, weight]) => ({ value, weight }));
  };

  for (const line of statement) {
    const lineKey = line.key as PnlLineKey;
    if (!["revenue", "cogs", "payroll", "otherOpex", "otherExpense", "otherIncome", "capex"].includes(lineKey)) continue;
    for (let monthIndex = 0; monthIndex < 12; monthIndex += 1) {
      const target = line.plan[monthIndex] || 0;
      if (Math.abs(target) < EPS) continue;

      if (lineKey === "revenue") {
        const parts = distribute(target, revenueMix) || [{ value: { section: "revenue" as const, department: "CHUNG" as const, itemCode: NO_ITEM, itemName: "" }, amount: target }];
        for (const part of parts) push({ monthIndex, lineKey, ...part.value, amount: part.amount });
        continue;
      }

      const pushItem = (item: { code: string; name: string }, amount: number) => {
        const known = itemByCode.get(item.code) || item;
        push({ monthIndex, lineKey, ...classifyExpense(lineKey, null, controlOfItem(known)), itemCode: item.code, itemName: known.name, amount });
      };
      const pushUnsplit = (amount: number, name: string) =>
        push({ monthIndex, lineKey, section: ["cogs", "capex", "otherIncome"].includes(lineKey) ? (lineKey as ExpenseSection) : "common", department: "CHUNG", itemCode: UNSPLIT, itemName: name, amount });
      const planned = line.groups.flatMap((group) => group.items).filter((item) => (item.plan?.[monthIndex] || 0) > 0);

      if (lineKey === "cogs" || lineKey === "payroll") {
        const byItem = distribute(target, planned.map((item) => ({ value: item, weight: item.plan![monthIndex] })));
        if (byItem) {
          for (const part of byItem) pushItem(part.value, part.amount);
          continue;
        }
        const label = lineKey === "cogs" ? "Giá vốn" : "Lương";
        const own = lineKey === "cogs" ? cogsMix : payrollMix;
        // Bộ phận trước, rồi tới hạng mục trong bộ phận đó, để ngân sách và thực tế nằm cùng một dòng.
        const byDepartment = distribute(target, lineKey === "payroll" ? payrollRatioAt(ctx.months[monthIndex]) : []);
        const fallback = lineKey === "cogs" ? revenueMix.filter((part) => part.value.department !== "CHUNG").map((part) => ({ value: part.value.department as ControlCode, weight: part.weight })) : [];
        const spread = byDepartment || (distribute(target, own) ? null : distribute(target, fallback));
        if (spread) {
          for (const part of spread) {
            const inside = distribute(part.amount, own.filter((row) => row.value.department === part.value));
            if (inside) for (const row of inside) push({ monthIndex, lineKey, ...row.value, amount: row.amount });
            else {
              const section: Section = lineKey === "cogs" ? "cogs" : part.value === "CHUNG" ? "common" : "payroll";
              push({ monthIndex, lineKey, section, department: part.value, itemCode: `${lineKey}:${part.value}`, itemName: `${label} ${controlLabel(part.value)}`, amount: part.amount });
            }
          }
          continue;
        }
        const byMix = distribute(target, own);
        if (byMix) for (const part of byMix) push({ monthIndex, lineKey, ...part.value, amount: part.amount });
        else pushUnsplit(target, `${label} chưa chia bộ phận`);
        continue;
      }

      let assigned = 0;
      for (const group of line.groups) {
        const own = group.items.filter((item) => (item.plan?.[monthIndex] || 0) > 0);
        const itemsSum = add(own.map((item) => item.plan![monthIndex]));
        const groupTarget = group.plan && group.plan[monthIndex] > 0 ? group.plan[monthIndex] : itemsSum;
        if (groupTarget <= 0) continue;
        assigned += groupTarget;
        if (groupTarget < itemsSum) {
          for (const part of distribute(groupTarget, own.map((item) => ({ value: item, weight: item.plan![monthIndex] }))) || []) pushItem(part.value, part.amount);
          continue;
        }
        for (const item of own) pushItem(item, item.plan![monthIndex]);
        const rest = groupTarget - itemsSum;
        if (rest < EPS) continue;
        const byActual = distribute(rest, group.items.filter((item) => !own.includes(item)).map((item) => ({ value: item, weight: spentOf(lineKey, item.code) })));
        if (byActual) for (const part of byActual) pushItem(part.value, part.amount);
        else push({ monthIndex, lineKey, ...classifyExpense(lineKey, null, { department: "CHUNG", group: "C", source: "auto" }), itemCode: `${UNSPLIT}:${group.code}`, itemName: `${group.name} (chưa chia hạng mục)`, amount: rest });
      }
      // Ngân sách đặt ở cấp dòng (dữ liệu cũ) hoặc cấp toàn hệ thống lớn hơn tổng các nhóm.
      if (Math.abs(target - assigned) > 1e-6) pushUnsplit(target - assigned, "Ngân sách chưa chia hạng mục");
    }
  }
  return cells;
}

export type DepartmentSeries = Record<ControlCode, number[]>;
export type DepartmentPnlItem = { code: string; name: string; actual: DepartmentSeries; plan: DepartmentSeries };
export type DepartmentPnlRow = { key: string; label: string; subtotal: boolean; actual: DepartmentSeries; plan: DepartmentSeries; items: DepartmentPnlItem[] };

const emptySeries = (): DepartmentSeries => ({ KIT: zeros(), BAR: zeros(), FOH: zeros(), CHUNG: zeros() });
const SECTION_LABELS: ReadonlyArray<{ key: Section; label: string }> = [
  { key: "revenue", label: "Doanh thu" },
  { key: "cogs", label: "A. Giá vốn" },
  { key: "payroll", label: "A. Lương bộ phận" },
  { key: "direct", label: "A. Chi phí trực tiếp khác" },
  { key: "allocated", label: "B. Phân bổ (thuê, điện, nước, cơm)" },
  { key: "common", label: "C. Chi phí chung" },
  { key: "capex", label: "CAPEX" },
  { key: "otherIncome", label: "Thu nhập khác" },
];

/**
 * Chia khoản nhóm B: theo tỷ lệ của chính cửa hàng phát sinh. Ngân sách toàn hệ thống theo cơ cấu đã
 * chia thực tế (năm nay, chưa có thì năm trước); chưa từng phát sinh thì lấy trung bình các cửa hàng đã khai.
 */
function ratioResolver(mix: Cell[], ctx: DepartmentContext) {
  const itemByCode = new Map(ctx.items.map((item) => [item.code, item]));
  const itemOf = (cell: Cell) => itemByCode.get(cell.itemCode) || { code: cell.itemCode, name: cell.itemName };
  const direct = (cell: Cell) => allocationRatioAt(ctx.ratioRows, { period: ctx.months[cell.monthIndex], branchCode: cell.branchCode, item: itemOf(cell) }).ratio;
  const shared = new Map<string, Ratio>();
  for (const cell of mix) {
    if (cell.department || cell.amount <= 0) continue;
    const parts = splitAmount(cell.amount, direct(cell));
    const current = shared.get(cell.itemCode) || { KIT: 0, BAR: 0, FOH: 0 };
    for (const code of DIRECT_CODES) current[code] += parts[code];
    shared.set(cell.itemCode, current);
  }
  const declared = (cell: Cell): Ratio | null => {
    const metric = `${ALLOCATION_METRIC_PREFIX}${cell.itemCode}`;
    const branches = [...new Set(ctx.ratioRows.filter((row) => row.metric === metric).map((row) => row.branchCode))];
    if (branches.length === 0) return null;
    const ratios = branches.map((branchCode) => direct({ ...cell, branchCode }));
    return Object.fromEntries(DIRECT_CODES.map((code) => [code, add(ratios.map((ratio) => ratio[code])) / ratios.length])) as Ratio;
  };
  return (cell: Cell) => (cell.branchCode === "ALL" ? shared.get(cell.itemCode) || declared(cell) : null) || direct(cell);
}

export function buildDepartmentPnl(actual: Cell[], plan: Cell[], ctx: DepartmentContext, mix: Cell[] = actual) {
  const ratioOf = ratioResolver(mix, ctx);
  const sections = new Map(SECTION_LABELS.map(({ key, label }) => [key, { key: key as string, label, subtotal: false, actual: emptySeries(), plan: emptySeries(), items: new Map<string, DepartmentPnlItem>() }]));
  const place = (cell: Cell, side: "actual" | "plan") => {
    const row = sections.get(cell.section)!;
    const item = row.items.get(cell.itemCode) || { code: cell.itemCode, name: cell.itemName, actual: emptySeries(), plan: emptySeries() };
    row.items.set(cell.itemCode, item);
    const parts: Array<[ControlCode, number]> = cell.department
      ? [[cell.department, cell.amount]]
      : (Object.entries(splitAmount(cell.amount, ratioOf(cell))) as Array<[ControlCode, number]>);
    for (const [code, amount] of parts) {
      row[side][code][cell.monthIndex] += amount;
      item[side][code][cell.monthIndex] += amount;
    }
  };
  for (const cell of actual) place(cell, "actual");
  for (const cell of plan) place(cell, "plan");

  const subtotal = (key: string, label: string, terms: Array<[Section, number]>): DepartmentPnlRow => {
    const row: DepartmentPnlRow = { key, label, subtotal: true, actual: emptySeries(), plan: emptySeries(), items: [] };
    for (const side of ["actual", "plan"] as const) {
      for (const { code } of CONTROL_DEPARTMENTS) {
        row[side][code] = zeros().map((_, monthIndex) => add(terms.map(([section, sign]) => sign * sections.get(section)![side][code][monthIndex])));
      }
    }
    return row;
  };
  const controllable: Array<[Section, number]> = [["revenue", 1], ["cogs", -1], ["payroll", -1], ["direct", -1]];
  const rows: DepartmentPnlRow[] = SECTION_LABELS.map(({ key }) => {
    const row = sections.get(key)!;
    const items = key === "revenue" ? [] : [...row.items.values()].sort((a, b) => a.name.localeCompare(b.name, "vi"));
    return { ...row, items };
  });
  rows.splice(4, 0, subtotal("controllable", "Lãi bộ phận kiểm soát được", controllable));
  rows.push(subtotal("netProfit", "Lợi nhuận vận hành", [...controllable, ["allocated", -1], ["common", -1], ["capex", -1], ["otherIncome", 1]]));
  return { rows };
}

export type BudgetItem = { code: string; name: string; allocated: boolean; budget: number[]; limit: number[]; actual: number[] };
export type DepartmentBudget = { code: ControlCode; label: string; items: BudgetItem[]; revenuePlan: number[]; revenueActual: number[] };

/**
 * Kiểm soát ngân sách từng bộ phận. Khoản nhóm B (thuê, điện...) bộ phận không tự quyết nên đứng
 * nguyên ở Chung, đánh dấu "phân bổ"; bốn bộ phận cộng lại đúng chi phí cửa hàng.
 *  - `budget`: ngân sách chốt (khoản % tính trên doanh thu kế hoạch);
 *  - `limit`: hạn mức (khoản % co giãn theo doanh thu thực tế), đúng số tab Ngân sách.
 */
export function buildDepartmentBudget(input: { actual: Cell[]; limit: Cell[]; budget: Cell[] }): { departments: DepartmentBudget[] } {
  const departments = CONTROL_DEPARTMENTS.map(({ code, label }) => ({ code, label, items: new Map<string, BudgetItem>(), revenuePlan: zeros(), revenueActual: zeros() }));
  const byCode = new Map(departments.map((department) => [department.code, department]));
  for (const side of ["budget", "limit", "actual"] as const) {
    for (const cell of input[side]) {
      const department = byCode.get(cell.department || "CHUNG")!;
      if (cell.section === "revenue") {
        if (side === "budget") department.revenuePlan[cell.monthIndex] += cell.amount;
        if (side === "actual") department.revenueActual[cell.monthIndex] += cell.amount;
        continue;
      }
      if (cell.section === "otherIncome") continue;
      const key = `${cell.itemCode}|${cell.itemCode === UNSPLIT ? cell.lineKey : ""}`;
      const item = department.items.get(key) || { code: cell.itemCode, name: cell.itemName, allocated: cell.section === "allocated", budget: zeros(), limit: zeros(), actual: zeros() };
      item[side][cell.monthIndex] += cell.amount;
      department.items.set(key, item);
    }
  }
  const rank = (item: BudgetItem) => (item.allocated ? 1 : 0);
  return {
    departments: departments.map((department) => ({
      ...department,
      items: [...department.items.values()].sort((a, b) => rank(a) - rank(b) || add(b.budget) + add(b.actual) - add(a.budget) - add(a.actual)),
    })),
  };
}

/** Các cột của bảng kiểm soát ở một tháng. Tháng 12 không còn tháng nào nên không có trần. */
export function budgetFigures(item: Pick<BudgetItem, "budget" | "limit" | "actual">, monthIndex: number) {
  const limit = item.limit[monthIndex];
  const actual = item.actual[monthIndex];
  const yearBudget = add(item.budget);
  const spent = add(item.actual.slice(0, monthIndex + 1));
  const monthsLeft = 11 - monthIndex;
  return {
    budget: item.budget[monthIndex], limit, actual,
    over: actual - limit,
    usage: limit > 0 ? actual / limit : null,
    yearBudget, spent,
    remaining: yearBudget - spent,
    monthlyCap: monthsLeft > 0 ? (yearBudget - spent) / monthsLeft : null,
  };
}
