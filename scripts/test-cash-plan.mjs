import assert from "node:assert/strict";
import test from "node:test";
import { buildCashPlan, classifyCashRow, delayed, netOf } from "../lib/cash-plan.ts";

const months = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`);
const all = (v) => Array(12).fill(v);
const plan = { revenue: all(1000), otherIncome: all(10), cogs: all(300), payroll: all(200), opex: all(150), capex: all(0) };
const settings = { supplierDays: 0, payrollNextMonth: false };
const base = { months, startIndex: 0, opening: 500, plan, prior: null, manual: all(0), actual: all(null), completedThrough: -1, settings };
const act = (opening, lines, closing) => ({ opening, closing, lines: { sales: 0, otherIn: 0, suppliers: 0, payroll: 0, opex: 0, capex: 0, financing: 0, ...lines }, details: [] });

test("đầu kỳ tháng sau bằng cuối kỳ tháng trước, cuối kỳ = đầu kỳ + thu - chi", () => {
  const { rows } = buildCashPlan(base);
  assert.equal(rows[0].plan.closing, 500 + 360);
  rows.slice(1).forEach((row, i) => assert.equal(row.plan.opening, rows[i].plan.closing));
  assert.equal(rows[11].plan.closing, 500 + 360 * 12);
  assert.equal(rows[11].forecastClosing, rows[11].plan.closing, "chưa có thực tế thì dự kiến = kế hoạch");
});

test("tháng đã qua: cuối kỳ thực tế thành đầu kỳ dự kiến của tháng kế", () => {
  const actual = all(null);
  actual[0] = act(500, { sales: 900, suppliers: 300 }, 1100);
  actual[1] = act(1100, { sales: 100 }, 1200);
  const { rows } = buildCashPlan({ ...base, actual, completedThrough: 0 });
  assert.equal(rows[0].forecastClosing, 1100);
  assert.equal(rows[1].forecastClosing, 1460, "tháng đang chạy vẫn dùng kế hoạch");
  assert.equal(rows[1].partial, true);
  assert.equal(rows[11].forecastClosing, 1100 + 360 * 11);
});

test("lương trả tháng sau; tháng đầu lấy tháng 12 năm trước, thiếu thì lấy chính nó", () => {
  const payroll = months.map((_, i) => (i + 1) * 10);
  const input = { ...base, plan: { ...plan, payroll }, settings: { supplierDays: 0, payrollNextMonth: true } };
  const paid = (prior) => buildCashPlan({ ...input, prior }).rows.map((r) => r.plan.lines.payroll);
  assert.deepEqual(paid({ payroll: 7, cogs: 0 }).slice(0, 3), [7, 10, 20]);
  assert.equal(paid(null)[0], 10);
});

test("nhà cung cấp cho nợ 45 ngày: nửa tháng trước, nửa tháng trước nữa", () => {
  assert.deepEqual(delayed([100, 200, 300, 400], 60, 45, 0), [60, 80, 150, 250]);
  assert.deepEqual(delayed([0, 0, 300, 300], null, 30, 2).slice(2), [300, 300], "tháng trước khi lên hệ thống không có số thì lấy tháng đầu");
});

test("bắt đầu giữa năm: tháng trước đó không có kế hoạch", () => {
  const { rows } = buildCashPlan({ ...base, startIndex: 7 });
  assert.equal(rows[6].plan, null);
  assert.equal(rows[7].plan.opening, 500);
});

test("xếp khoản thu chi thực tế vào dòng dòng tiền", () => {
  const cases = [
    ["income", "REV_FOOD", "Đồ ăn", true, "sales"], ["income", "DEPOSIT_IN", "Thu tiền cọc", false, "sales"],
    ["income", "X", "Vay ngân hàng", false, "financing"], ["income", "X", "Nhận vốn góp", false, "financing"], ["income", "X", "Lãi tiền gửi", false, "otherIn"],
    ["expense", "X", "Trả nợ nhà cung cấp", false, "suppliers"], ["expense", "X", "Chi mua nguyên vật liệu", false, "suppliers"],
    ["expense", "X", "Chi lương nhân viên", false, "payroll"], ["expense", "X", "Nộp BHXH", false, "payroll"],
    ["expense", "X", "Trả lãi vay", false, "opex"], ["expense", "X", "Trả gốc vay", false, "financing"], ["expense", "X", "Chia lợi nhuận", false, "financing"],
    ["expense", "X", "Đầu tư ban đầu", false, "capex"], ["expense", "X", "Mua tài sản cố định", false, "capex"],
    ["expense", "X", "Tiền điện", false, "opex"], ["expense", "UNCLASSIFIED", "Chưa phân loại", false, "opex"],
    ["expense", "DEPOSIT_REFUND", "Hoàn cọc cho khách", false, "sales"],
  ];
  for (const [side, key, name, sale, line] of cases) assert.equal(classifyCashRow(side, { key, name }, sale), line, name);
});

test("thuần = thu - chi + vay góp nội bộ", () => {
  assert.equal(netOf({ sales: 10, otherIn: 1, suppliers: 2, payroll: 3, opex: 1, capex: 1, financing: -2 }), 2);
});
