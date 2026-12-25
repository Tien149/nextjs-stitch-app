import { prisma } from "@/lib/prisma";
import type { DemoSession } from "@/lib/auth-demo";
import { allowedDepartmentsOf } from "@/lib/department-scope";
import { businessError } from "@/lib/phase3";
import { getPnlMatrix, loadPnlMatrixInput, type PnlMatrixEntry } from "@/lib/report-budget";
import {
  ALLOCATION_METRIC_PREFIX, allocationRatioAt, CONTROL_DEPARTMENTS, controlOfDepartment, controlOfItem, DIRECT_CODES,
  type ControlCode, type Ratio, type RatioRow,
} from "@/lib/department-control";
import { actualCells, buildDepartmentBudget, buildDepartmentPnl, MIX_LINES, mixSource, planCells, type DepartmentContext } from "@/lib/department-pnl";

/** Số liệu cho ba tab bộ phận và cho kế hoạch dòng tiền: đọc CSDL một lần, dựng nhiều góc nhìn. */
async function loadContext(branchCode: string) {
  const [items, departments, ratioRows] = await Promise.all([
    prisma.masterDataItem.findMany({ where: { type: "PNL_ITEM" }, select: { code: true, name: true, group: true, status: true, controlDepartment: true, controlGroup: true } }),
    prisma.masterDataItem.findMany({ where: { type: "DEPARTMENT" }, select: { code: true, name: true } }),
    prisma.departmentCostRatio.findMany({
      where: branchCode === "ALL" ? {} : { branchCode },
      select: { period: true, branchCode: true, departmentCode: true, metric: true, ratio: true },
    }),
  ]);
  return { items, departments, ratioRows: ratioRows as RatioRow[] };
}

export async function loadDepartmentFigures(year: string, branchCode: string) {
  const [input, context] = await Promise.all([loadPnlMatrixInput(year, branchCode), loadContext(branchCode)]);
  const entries: PnlMatrixEntry[] = [];
  const matrix = await getPnlMatrix(year, branchCode, { input, onEntry: (entry) => entries.push(entry) });
  const locked = await getPnlMatrix(year, branchCode, { input, percentBase: "target" });
  const ctx: DepartmentContext = { ...context, months: matrix.months, branchCode };
  const actual = actualCells(entries, ctx);
  let mix = actual;
  if (MIX_LINES.some((line) => !actual.some((cell) => cell.lineKey === line && cell.amount > 0))) {
    const previous: PnlMatrixEntry[] = [];
    const last = await getPnlMatrix(String(Number(year) - 1), branchCode, { onEntry: (entry) => previous.push(entry) });
    mix = mixSource(actual, actualCells(previous, { ...ctx, months: last.months }));
  }
  return {
    ctx, matrix, actual, mix,
    /** Hạn mức: khoản % tính trên doanh thu thực tế, đúng số tab Ngân sách. */
    limit: planCells(matrix.statement, mix, ctx),
    /** Ngân sách chốt: khoản % tính trên doanh thu kế hoạch. */
    budget: planCells(locked.statement, mix, ctx),
    lockedPlans: locked.plans,
  };
}

/**
 * Người bị giới hạn phòng ban chỉ thấy Bếp / Bar / FOH của mình. Cột Chung có lương văn phòng và
 * số cả nhà hàng nên không mở cho họ. null = thấy hết.
 */
async function visibleDepartments(session: DemoSession): Promise<ControlCode[] | null> {
  const allowed = allowedDepartmentsOf(session);
  if (!allowed) return null;
  const rows = await prisma.masterDataItem.findMany({ where: { type: "DEPARTMENT", code: { in: allowed } }, select: { code: true, name: true } });
  const nameOf = new Map(rows.map((row) => [row.code.toUpperCase(), row.name]));
  return [...new Set(allowed.map((code) => controlOfDepartment({ code, name: nameOf.get(code) })))].filter((code) => code !== "CHUNG");
}

const columnsOf = (visible: ControlCode[] | null) => CONTROL_DEPARTMENTS.filter((row) => !visible || visible.includes(row.code));

export async function getDepartmentPnlReport(period: string, branchCode: string, session: DemoSession) {
  const visible = await visibleDepartments(session);
  const figures = await loadDepartmentFigures(period.slice(0, 4), branchCode);
  const { rows } = buildDepartmentPnl(figures.actual, figures.limit, figures.ctx, figures.mix);
  const columns = columnsOf(visible);
  const pick = <T,>(series: Record<ControlCode, T>) => Object.fromEntries(columns.map(({ code }) => [code, series[code]])) as Partial<Record<ControlCode, T>>;
  const itemByCode = new Map(figures.ctx.items.map((item) => [item.code, item]));
  const ratioLabel = (code: string, name: string) => {
    // Người chỉ thấy bộ phận mình mà biết cả tỷ lệ thì suy ra được tiền thuê của cả nhà hàng.
    if (branchCode === "ALL" || visible) return null;
    return allocationRatioAt(figures.ctx.ratioRows, { period, branchCode, item: itemByCode.get(code) || { code, name } }).ratio;
  };
  return {
    kind: "department-pnl" as const,
    period, branchCode, months: figures.matrix.months,
    columns, scoped: visible !== null, hasPlan: figures.matrix.hasPlan, unpostedMonths: figures.matrix.unpostedMonths,
    rows: rows.map((row) => ({
      ...row, actual: pick(row.actual), plan: pick(row.plan),
      items: row.items.map((item) => ({ ...item, ratio: row.key === "allocated" ? ratioLabel(item.code, item.name) : null, actual: pick(item.actual), plan: pick(item.plan) })),
    })),
  };
}
export type DepartmentPnlReport = Awaited<ReturnType<typeof getDepartmentPnlReport>>;

export async function getDepartmentBudgetReport(period: string, branchCode: string, session: DemoSession) {
  const visible = await visibleDepartments(session);
  const figures = await loadDepartmentFigures(period.slice(0, 4), branchCode);
  const { departments } = buildDepartmentBudget(figures);
  return {
    kind: "department-budget" as const,
    period, branchCode, months: figures.matrix.months, scoped: visible !== null, hasPlan: figures.matrix.hasPlan,
    departments: departments
      .filter((row) => !visible || visible.includes(row.code))
      // Khoản tính theo % doanh thu thì gắn nhãn để biết vì sao hạn mức khác ngân sách.
      .map((row) => ({ ...row, items: row.items.map((item) => ({ ...item, floating: item.budget.some((value, index) => Math.abs(value - item.limit[index]) > 1) })) })),
  };
}
export type DepartmentBudgetReport = Awaited<ReturnType<typeof getDepartmentBudgetReport>>;

export async function getDepartmentSetup(period: string, branchCode: string) {
  const { items, ratioRows } = await loadContext(branchCode);
  const expenses = items
    .filter((item) => item.status === "ACTIVE" && ["OPEX", "COGS", "CAPEX"].includes((item.group || "").toUpperCase()))
    .map((item) => ({ code: item.code, name: item.name, group: (item.group || "").toUpperCase(), control: controlOfItem(item) }))
    .sort((a, b) => a.control.group.localeCompare(b.control.group) || a.name.localeCompare(b.name, "vi"));
  return {
    kind: "department-setup" as const,
    period, branchCode, items: expenses,
    ratios: branchCode === "ALL" ? [] : expenses
      .filter((item) => item.control.group === "B" && item.group === "OPEX")
      .map((item) => ({ code: item.code, name: item.name, ...allocationRatioAt(ratioRows, { period, branchCode, item }) })),
  };
}
export type DepartmentSetup = Awaited<ReturnType<typeof getDepartmentSetup>>;

/** Lưu tỷ lệ phân bổ từ tháng `period`; ba bộ phận phải cộng đúng 100%. */
export async function saveAllocationRatios(input: { period: string; branchCode: string; rows: unknown; actor: string }) {
  const rows = Array.isArray(input.rows) ? (input.rows as Array<Record<string, unknown>>) : [];
  if (rows.length === 0) businessError("Chưa có tỷ lệ nào để lưu.");
  const items = await prisma.masterDataItem.findMany({ where: { type: "PNL_ITEM" }, select: { code: true, name: true, controlDepartment: true, controlGroup: true } });
  const itemByCode = new Map(items.map((item) => [item.code, item]));
  const parsed = rows.map((row) => {
    const item = itemByCode.get(String(row.itemCode || ""));
    if (!item || controlOfItem(item).group !== "B") businessError(`Hạng mục ${String(row.itemCode || "")} không thuộc nhóm chia theo tỷ lệ.`);
    const percent = Object.fromEntries(DIRECT_CODES.map((code) => [code, Number(row[code])])) as Ratio;
    if (DIRECT_CODES.some((code) => !Number.isFinite(percent[code]) || percent[code] < 0)) businessError(`Tỷ lệ của "${item!.name}" không hợp lệ.`);
    const total = DIRECT_CODES.reduce((sum, code) => sum + percent[code], 0);
    if (Math.abs(total - 100) > 0.001) businessError(`Tỷ lệ của "${item!.name}" cộng lại là ${Number(total.toFixed(2))}%, phải đúng 100%.`);
    return { itemCode: item!.code, percent };
  });
  await prisma.$transaction(parsed.flatMap(({ itemCode, percent }) => DIRECT_CODES.map((departmentCode) => {
    const key = { period: input.period, branchCode: input.branchCode, departmentCode, metric: `${ALLOCATION_METRIC_PREFIX}${itemCode}` };
    const ratio = percent[departmentCode] / 100;
    return prisma.departmentCostRatio.upsert({
      where: { period_branchCode_departmentCode_metric: key },
      create: { ...key, ratio, createdBy: input.actor },
      update: { ratio },
    });
  })));
  return parsed;
}
