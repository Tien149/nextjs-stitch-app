import assert from "node:assert/strict";
import test from "node:test";
import { actualCells, budgetFigures, buildDepartmentBudget, buildDepartmentPnl, mixSource, planCells } from "../lib/department-pnl.ts";

const Z = () => Array(12).fill(0);
const at = (value, ...indexes) => Z().map((_, i) => (indexes.length === 0 || indexes.includes(i) ? value : 0));
const items = [
  { code: "GV", name: "Giá vốn Bếp" }, { code: "GVB", name: "Giá vốn Bar" },
  { code: "LB", name: "Lương Bếp" }, { code: "LF", name: "Lương FOH" }, { code: "LV", name: "Lương Tổng hợp" },
  { code: "GAS", name: "CP Gas" }, { code: "DIEN", name: "Tiền điện" }, { code: "MKT", name: "Marketing" },
];
const departments = [{ code: "KIT", name: "Team Bếp" }, { code: "BAR", name: "Team Bar" }, { code: "FOH", name: "Team FOH" }, { code: "VP", name: "Tổng hợp" }];
const entry = (lineKey, amount, over = {}) => ({ monthIndex: 0, branchCode: "NME", lineKey, amount, itemCode: null, itemName: null, departmentCode: null, ...over });
const entries = [
  entry("revenue", 600, { departmentCode: "KIT" }), entry("revenue", 200, { departmentCode: "BAR" }), entry("revenue", 90, { departmentCode: "FOH" }), entry("revenue", 110),
  entry("cogs", 150, { itemCode: "GV" }), entry("cogs", 50, { itemCode: "GV", departmentCode: "BAR" }),
  entry("payroll", 80, { itemCode: "LB", departmentCode: "KIT" }), entry("payroll", 40, { itemCode: "LF" }), entry("payroll", 30, { itemCode: "LV", departmentCode: "VP" }),
  entry("otherOpex", 9, { itemCode: "GAS" }), entry("otherOpex", 101, { itemCode: "DIEN" }), entry("otherOpex", 7, { itemCode: "DIEN", departmentCode: "KIT" }),
  entry("otherOpex", 25, { itemCode: "MKT" }), entry("otherExpense", 3, { itemCode: "MKT" }), entry("capex", 20), entry("otherIncome", 5),
];
const months = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`);
const ctx = { months, items, departments, ratioRows: [], branchCode: "NME" };
const sum = (cells) => ["KIT", "BAR", "FOH", "CHUNG"].reduce((t, code) => t + cells[code][0], 0);
const row = (data, key) => data.rows.find((r) => r.key === key);

test("thực tế: từng dòng cộng bốn cột bằng P&L, kết quả cuối bằng lợi nhuận", () => {
  const data = buildDepartmentPnl(actualCells(entries, ctx), [], ctx);
  const cols = (key) => ["KIT", "BAR", "FOH", "CHUNG"].map((code) => row(data, key).actual[code][0]);
  assert.deepEqual(cols("revenue"), [600, 200, 0, 200], "FOH và phụ thu về Chung");
  assert.deepEqual(cols("cogs"), [150, 50, 0, 0]);
  assert.deepEqual(cols("payroll"), [80, 0, 40, 0]);
  assert.deepEqual(cols("direct"), [16, 0, 0, 0], "gas + phần điện ghi thẳng cho Bếp");
  assert.deepEqual(cols("controllable"), [354, 150, -40, 200]);
  assert.deepEqual(cols("allocated"), [51, 20, 30, 0], "101 chia 50/20/30, đồng lẻ về Bếp");
  assert.deepEqual(cols("common"), [0, 0, 0, 58]);
  assert.equal(sum(row(data, "netProfit").actual), 1000 - 200 - 150 - 142 - 3 - 20 + 5);
  assert.deepEqual(row(data, "allocated").items.map((i) => i.code), ["DIEN"]);
});

test("xem tất cả cửa hàng: mỗi cửa hàng chia theo tỷ lệ riêng", () => {
  const ratioRows = ["KIT", "BAR", "FOH"].map((departmentCode, i) => ({ period: "2026-01", branchCode: "ASA", departmentCode, metric: "alloc:DIEN", ratio: i === 2 ? 1 : 0 }));
  const two = [entry("otherOpex", 100, { itemCode: "DIEN" }), entry("otherOpex", 100, { itemCode: "DIEN", branchCode: "ASA" })];
  const all = { ...ctx, ratioRows, branchCode: "ALL" };
  const data = buildDepartmentPnl(actualCells(two, all), [], all);
  assert.deepEqual(["KIT", "BAR", "FOH"].map((c) => row(data, "allocated").actual[c][0]), [50, 20, 130]);
});

const line = (key, plan, groups = []) => ({ key, plan, groups });
const planItem = (code, plan, actual = Z()) => ({ code, name: items.find((i) => i.code === code)?.name || code, plan, months: actual });
const statement = [
  line("revenue", at(1000)),
  line("cogs", at(301)),
  line("payroll", at(150)),
  line("otherOpex", at(500), [
    { code: "G1", name: "Biến đổi", plan: at(300), items: [planItem("GAS", at(10)), planItem("DIEN", null, at(3)), planItem("MKT", null, at(1))] },
    { code: "G2", name: "Cố định", plan: at(100), items: [planItem("DIEN2", at(200))] },
  ]),
  line("capex", at(40)), line("otherIncome", at(6)), line("otherExpense", at(2)),
];
const planOf = (over = {}) => planCells(statement, actualCells(entries, ctx), { ...ctx, ...over });
const total = (cells, lineKey, m = 0) => cells.filter((c) => c.lineKey === lineKey && c.monthIndex === m).reduce((t, c) => t + c.amount, 0);

test("ngân sách bộ phận cộng lại đúng ngân sách cửa hàng ở mọi dòng, mọi tháng", () => {
  const cells = planOf();
  for (const l of statement) for (const m of [0, 7]) assert.ok(Math.abs(total(cells, l.key, m) - l.plan[m]) < 1e-6, `${l.key} ${m}`);
  const cogs = cells.filter((c) => c.lineKey === "cogs" && c.monthIndex === 0);
  assert.deepEqual(cogs.map((c) => [c.department, c.amount]).sort(), [["BAR", 75], ["KIT", 226]], "theo cơ cấu giá vốn thực tế 150:50");
  const opex = cells.filter((c) => c.lineKey === "otherOpex" && c.monthIndex === 0);
  assert.equal(opex.find((c) => c.itemCode === "GAS").amount, 10, "hạng mục đã đặt ngân sách riêng thì giữ nguyên");
  assert.equal(opex.find((c) => c.itemCode === "DIEN2").amount, 100, "nhóm đặt thấp hơn tổng hạng mục thì co lại");
  assert.equal(opex.filter((c) => c.itemCode === "DIEN").reduce((t, c) => t + c.amount, 0), 236);
  assert.equal(opex.find((c) => c.itemCode === "UNSPLIT").amount, 100, "phần cửa hàng đặt mà chưa chia hạng mục đứng ở Chung");
});

test("ngân sách lương chia theo tỷ trọng lương đã khai", () => {
  const ratioRows = [["KIT", 0.1], ["BAR", 0.04], ["FOH", 0.04], ["VP", 0.02]].map(([departmentCode, ratio]) => ({ period: "2025-12", branchCode: "NME", departmentCode, metric: "payroll", ratio }));
  const pay = planOf({ ratioRows }).filter((c) => c.lineKey === "payroll" && c.monthIndex === 3);
  const by = (d) => pay.filter((c) => c.department === d).reduce((t, c) => t + c.amount, 0);
  assert.deepEqual([by("KIT"), by("BAR"), by("FOH"), by("CHUNG")], [75, 30, 30, 15]);
});

test("chưa có thực tế nào: doanh thu, giá vốn, lương không chia được thì nằm ở Chung, không mất", () => {
  const cells = planCells(statement, [], ctx);
  for (const l of statement) assert.ok(Math.abs(total(cells, l.key) - l.plan[0]) < 1e-6, l.key);
  assert.ok(cells.filter((c) => ["revenue", "cogs", "payroll"].includes(c.lineKey)).every((c) => c.department === "CHUNG"));
});

test("lập ngân sách năm mới: chưa có thực tế thì chia theo cơ cấu năm trước", () => {
  const previous = actualCells(entries, ctx);
  const fresh = actualCells([entry("revenue", 10, { departmentCode: "BAR" })], ctx);
  const mix = mixSource(fresh, previous);
  assert.deepEqual([...new Set(mix.filter((c) => c.lineKey === "revenue").map((c) => c.department))], ["BAR"], "dòng đã có số năm nay thì không mượn");
  const cogs = planCells(statement, mix, ctx).filter((c) => c.lineKey === "cogs" && c.monthIndex === 0);
  assert.deepEqual(cogs.map((c) => [c.department, c.amount]).sort(), [["BAR", 75], ["KIT", 226]]);
});

test("kiểm soát ngân sách: bốn bộ phận cộng lại đúng chi phí cửa hàng, khoản B đứng ở Chung", () => {
  const actual = actualCells(entries, ctx);
  const data = buildDepartmentBudget({ actual, limit: planOf(), budget: planOf() });
  const spent = data.departments.flatMap((d) => d.items).reduce((t, i) => t + i.actual[0], 0);
  assert.equal(spent, 200 + 150 + 142 + 3 + 20);
  const chung = data.departments.find((d) => d.code === "CHUNG");
  assert.equal(chung.items.find((i) => i.code === "DIEN").allocated, true);
  assert.equal(chung.items.find((i) => i.code === "DIEN").actual[0], 101);
  assert.deepEqual(data.departments.map((d) => d.revenueActual[0]), [600, 200, 0, 200]);
});

test("cột vượt / còn và trần mỗi tháng còn lại", () => {
  const f = budgetFigures({ budget: at(100), limit: at(90), actual: Z().map((_, i) => (i < 4 ? 120 : 0)) }, 3);
  assert.deepEqual(f, { budget: 100, limit: 90, actual: 120, over: 30, usage: 120 / 90, yearBudget: 1200, spent: 480, remaining: 720, monthlyCap: 90 });
  const last = budgetFigures({ budget: at(100), limit: Z(), actual: at(5) }, 11);
  assert.equal(last.monthlyCap, null);
  assert.equal(last.usage, null);
});

test("ngân sách toàn hệ thống năm chưa có thực tế: chia theo tỷ lệ các cửa hàng đã khai, không về mặc định", () => {
  const ratioRows = [["NME", [0.8, 0.1, 0.1]], ["ASA", [0.6, 0.1, 0.3]]].flatMap(([branchCode, r]) => ["KIT", "BAR", "FOH"].map((departmentCode, i) => ({ period: "2026-01", branchCode, departmentCode, metric: "alloc:DIEN", ratio: r[i] })));
  const all = { ...ctx, ratioRows, branchCode: "ALL" };
  const plan = [{ monthIndex: 0, branchCode: "ALL", lineKey: "otherOpex", section: "allocated", department: null, itemCode: "DIEN", itemName: "Tiền điện", amount: 200 }];
  const cols = (data) => ["KIT", "BAR", "FOH"].map((c) => row(data, "allocated").plan[c][0]);
  assert.deepEqual(cols(buildDepartmentPnl([], plan, all)), [140, 20, 40]);
  const lastYear = actualCells([entry("otherOpex", 300, { itemCode: "DIEN" }), entry("otherOpex", 100, { itemCode: "DIEN", branchCode: "ASA" })], all);
  assert.deepEqual(cols(buildDepartmentPnl([], plan, all, lastYear)), [150, 20, 30], "có số năm trước thì theo độ lớn từng cửa hàng");
});
