import { prisma } from "@/lib/prisma";
import { vnToday } from "@/lib/date-range";
import { isRevenueGroupCategory } from "@/lib/voucher-rules";
import { cashSourceAnchorPeriod, getCashSourceReport } from "@/lib/reports";
import { getPnlMatrix } from "@/lib/report-budget";
import { loadDepartmentFigures } from "@/lib/department-pnl-server";
import { buildCashPlan, CASH_LINES, classifyCashRow, DEFAULT_CASH_SETTINGS, emptyCashLines, netOf, type CashActual, type CashLineKey, type CashSettings } from "@/lib/cash-plan";

/** Cài đặt trả chậm nằm chung bảng giả định dòng tiền, dưới một kịch bản riêng, kỳ = tháng 1 của năm. */
export const CASH_SETTING_SCENARIO = "CASH_SETTING";

export async function getCashSettings(year: string, branchCode: string): Promise<CashSettings> {
  const rows = await prisma.forecastAssumption.findMany({ where: { period: `${year}-01`, branchCode, scenario: CASH_SETTING_SCENARIO } });
  const value = (type: string) => rows.find((row) => row.assumptionType === type)?.amount;
  return {
    supplierDays: value("SUPPLIER_DAYS") ?? DEFAULT_CASH_SETTINGS.supplierDays,
    payrollNextMonth: (value("PAYROLL_NEXT_MONTH") ?? (DEFAULT_CASH_SETTINGS.payrollNextMonth ? 1 : 0)) > 0,
  };
}

export async function saveCashSettings(year: string, branchCode: string, settings: CashSettings, actor: string) {
  const values = { SUPPLIER_DAYS: settings.supplierDays, PAYROLL_NEXT_MONTH: settings.payrollNextMonth ? 1 : 0 };
  await prisma.$transaction(Object.entries(values).map(([assumptionType, amount]) => {
    const key = { period: `${year}-01`, branchCode, scenario: CASH_SETTING_SCENARIO, assumptionType };
    return prisma.forecastAssumption.upsert({ where: { period_branchCode_scenario_assumptionType: key }, create: { ...key, amount, createdBy: actor }, update: { amount, createdBy: actor } });
  }));
}

export async function getCashPlan(period: string, branchCode: string, scenario: string) {
  const year = period.slice(0, 4);
  const today = vnToday().slice(0, 7);
  const [figures, anchor, settings, categories] = await Promise.all([
    loadDepartmentFigures(year, branchCode),
    cashSourceAnchorPeriod(branchCode),
    getCashSettings(year, branchCode),
    prisma.masterDataItem.findMany({ where: { type: "REVENUE_EXPENSE_CATEGORY" }, select: { code: true, group: true } }),
  ]);
  const { months } = figures.matrix;
  // Trước tháng khai số dư đầu kỳ, báo cáo Nguồn tiền chưa có số nên kế hoạch cũng bắt đầu từ đó.
  const startIndex = anchor ? Math.max(0, months.filter((month) => month < anchor).length) : 0;
  const base = { kind: "cash-plan" as const, period, year, branchCode, scenario, settings, hasPlan: figures.matrix.hasPlan };
  if (startIndex >= 12) return { ...base, rows: [], completedThrough: -1, manual: [] };

  const active = months.slice(startIndex);
  const actualMonths = active.filter((month) => month <= today);
  const report = await getCashSourceReport(actualMonths.length > 0 ? actualMonths : [active[0]], branchCode);
  const opening = report.sources.reduce((sum, source) => sum + source.opening, 0);
  const closings = report.months.map((_, index) => report.sources.reduce((sum, source) => sum + (source.closingByMonth[index] || 0), 0));
  const salesCategories = new Set(categories.filter((row) => isRevenueGroupCategory(row.group)).map((row) => row.code));
  const signOf = new Map(CASH_LINES.map((line) => [line.key, line.sign]));

  const actual: Array<CashActual | null> = months.map((month) => {
    const index = actualMonths.indexOf(month);
    if (index < 0) return null;
    const lines = emptyCashLines();
    const details: CashActual["details"] = [];
    const place = (line: CashLineKey, name: string, cashIn: number) => {
      if (Math.abs(cashIn) < 0.5) return;
      const amount = cashIn * signOf.get(line)!;
      lines[line] += amount;
      details.push({ line, name, amount });
    };
    for (const row of report.income) place(classifyCashRow("income", row, salesCategories.has(row.key)), row.name, row.months[index]);
    for (const row of report.expense) place(classifyCashRow("expense", row, false), row.name, -row.months[index]);
    const start = index === 0 ? opening : closings[index - 1];
    // Điều tiền giữa các cửa hàng và chênh lệch không nằm trên bảng thu/chi: để riêng cho cộng khớp.
    place("financing", "Điều tiền nội bộ, chênh lệch nguồn tiền", closings[index] - start - netOf(lines));
    return { opening: start, closing: closings[index], lines, details };
  });

  const assumptions = await prisma.forecastAssumption.findMany({
    where: { period: { in: months }, scenario, assumptionType: { in: ["INFLOW", "OUTFLOW"] }, amount: { not: 0 }, ...(branchCode === "ALL" ? {} : { branchCode }) },
    orderBy: [{ period: "asc" }, { assumptionType: "asc" }],
    select: { id: true, period: true, branchCode: true, assumptionType: true, amount: true, note: true },
  });
  const manual = months.map((month) => assumptions.filter((row) => row.period === month).reduce((sum, row) => sum + (row.assumptionType === "INFLOW" ? row.amount : -row.amount), 0));

  // Khấu hao là chi phí nhưng không phải tiền ra.
  const depreciation = months.map((_, index) => figures.budget
    .filter((cell) => cell.monthIndex === index && cell.itemCode === figures.matrix.depreciationItemCode)
    .reduce((sum, cell) => sum + cell.amount, 0));
  const plans = figures.lockedPlans;
  const needsPrior = startIndex === 0 && (settings.payrollNextMonth || settings.supplierDays > 0);
  const prior = needsPrior ? (await getPnlMatrix(String(Number(year) - 1), branchCode, { percentBase: "target" })).plans[11] : null;
  const { rows } = buildCashPlan({
    months, startIndex, opening, manual, actual, settings,
    plan: {
      revenue: plans.map((row) => row.revenue),
      otherIncome: plans.map((row) => row.otherIncome),
      cogs: plans.map((row) => row.cogs),
      payroll: plans.map((row) => row.payroll),
      opex: plans.map((row, index) => row.otherOpex + row.otherExpense - depreciation[index]),
      capex: plans.map((row) => row.capex),
    },
    prior: prior && { cogs: prior.cogs, payroll: prior.payroll },
    completedThrough: months.filter((month) => month < today).length - 1,
  });
  return { ...base, rows: rows.slice(startIndex), completedThrough: months.filter((month) => month < today).length - 1 - startIndex, manual: assumptions };
}
export type CashPlanReport = Awaited<ReturnType<typeof getCashPlan>>;
