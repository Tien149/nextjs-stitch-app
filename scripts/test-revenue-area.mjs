import assert from "node:assert/strict";
import test from "node:test";
import { safeSheetName } from "../lib/export-table-excel.ts";
import { UNKNOWN_AREA_LABEL, areaColumnsOf, areaSplitsOf, buildRevenueAreaReport, reconcileArea } from "../lib/revenue-area.ts";

const headers = ["Cửa hàng", "Mã hàng", "Khu vực", "Bàn", "Tổng tiền (không bao gồm VAT)", "Tổng tiền"];
const line = (area, table, net, beforeTax = 1) => ({ cells: ["NME", "BBQ010", area, table, beforeTax, net] });

test("nhận đúng cột Khu vực, Bàn và Tổng tiền (không phải Tổng tiền chưa VAT)", () => {
  assert.deepEqual(areaColumnsOf(headers), { area: 2, table: 3, net: 5 });
  assert.deepEqual(areaColumnsOf(["Ngày", "Tổng doanh thu"]), { area: -1, table: -1, net: 1 });
  // Người dùng chọn cột tiền khác lúc import thì theo đúng cột đã chọn.
  assert.equal(areaColumnsOf(headers, "Tổng tiền (không bao gồm VAT)").net, 4);
});

test("một món bán ở hai khu: tách hai phần, cộng lại đúng tổng", () => {
  const splits = areaSplitsOf(headers, [line("KHU A", "BÀN 1", 100), line("KHU B", "BÀN 5", 50)]);
  assert.deepEqual(splits, [
    { areaName: "KHU A", tableName: "BÀN 1", netAmount: 100 },
    { areaName: "KHU B", tableName: "BÀN 5", netAmount: 50 },
  ]);
});

test("viết hoa, khoảng trắng khác nhau vẫn là một khu; số dạng chữ và { v, z } đọc được", () => {
  const splits = areaSplitsOf(headers, [line("khu  a ", "bàn 1", "1.100"), line("KHU A", "BÀN 1", { v: 50, z: "#,##0" })]);
  assert.deepEqual(splits, [{ areaName: "KHU A", tableName: "BÀN 1", netAmount: 1150 }]);
});

test("file không có cột Khu vực lẫn Bàn thì không tách gì", () => {
  assert.deepEqual(areaSplitsOf(["Ngày", "Tổng doanh thu"], [{ cells: ["01/08/2026", 100] }]), []);
});

test("dòng doanh thu sửa tay: phần lệch là phần chưa rõ khu vực", () => {
  assert.equal(reconcileArea(140, [{ netAmount: 100 }, { netAmount: 50 }]), -10);
  assert.equal(reconcileArea(150, [{ netAmount: 100 }, { netAmount: 50 }]), 0);
  assert.equal(reconcileArea(0.1 + 0.2, [{ netAmount: 0.3 }]), 0);
});

const split = (month, areaName, tableName, amount, branchCode = "NME") => ({ month, branchCode, areaName, tableName, amount });
const total = (month, amount, branchCode = "NME") => ({ month, branchCode, amount });
const report = (over) => buildRevenueAreaReport({ year: 2026, splits: [], totals: [], areas: [], tables: [], ...over });
const byLabel = (data, label) => data.columns.find((column) => column.label === label);

test("tháng × khu vực, hai năm cạnh nhau, tổng bằng sổ doanh thu", () => {
  const data = report({
    splits: [split("2026-01", "KHU B", "B1", 40), split("2026-01", "A", "A1", 60), split("2026-02", "KHU A", "A2", 10), split("2025-01", "A", "A1", 30)],
    totals: [total("2026-01", 100), total("2026-02", 10), total("2025-01", 30)],
  });
  assert.deepEqual(data.columns.map((column) => column.label), ["A", "B"], "'KHU A' và 'A' là một khu, xếp theo tên");
  const [current, previous] = data.years;
  const a = byLabel(data, "A").key;
  assert.equal(current.year, 2026);
  assert.equal(current.months[0].values[a], 60);
  assert.equal(current.totals[a], 70);
  assert.equal(current.total, 110);
  assert.equal(previous.total, 30);
  assert.equal(previous.months.length, 12);
  assert.deepEqual(data.tables[a].map((row) => [row.name, row.total, row.previousTotal]), [["A1", 60, 30], ["A2", 10, 0]]);
});

test("lệch và dòng không có khu vào 'Chưa rõ khu vực', đứng cuối, tổng vẫn khớp sổ", () => {
  const data = report({
    splits: [split("2026-01", "KHU Z", "Z1", 100), split("2026-01", "", "", 5)],
    totals: [total("2026-01", 95), total("2026-02", 20)],
  });
  assert.deepEqual(data.columns.map((column) => column.label), ["Z", UNKNOWN_AREA_LABEL]);
  const unknown = data.columns[1].key;
  assert.equal(data.years[0].months[0].values[unknown], -5);
  assert.equal(data.years[0].months[1].values[unknown], 20);
  assert.equal(data.years[0].total, 115);
  const sum = data.columns.reduce((value, column) => value + data.years[0].totals[column.key], 0);
  assert.equal(sum, data.years[0].total);
  assert.equal(data.tables[unknown].reduce((value, row) => value + row.total, 0), 15);
});

test("bàn không ghi khu trong file: lấy khu đã khai trong danh mục, đúng cửa hàng", () => {
  const data = report({
    areas: [{ code: "NME_C", name: "Khu C", branch: "NME" }],
    tables: [{ code: "NME_C01", name: "Bàn 12", branch: "NME", subGroup: "NME_C" }],
    splits: [split("2026-01", "", "BÀN 12", 70), split("2026-01", "", "BÀN 12", 9, "ASA")],
    totals: [total("2026-01", 70), total("2026-01", 9, "ASA")],
  });
  const c = data.columns.find((column) => column.label.startsWith("Khu C"));
  assert.equal(data.years[0].totals[c.key], 70);
  assert.equal(data.years[0].totals[data.columns.at(-1).key], 9, "bàn trùng tên ở cửa hàng khác không ăn theo");
});

test("nhiều cửa hàng cùng có khu A thì là hai cột riêng, có tên cửa hàng", () => {
  const data = report({
    splits: [split("2026-01", "A", "1", 10), split("2026-01", "A", "1", 20, "ASA")],
    totals: [total("2026-01", 10), total("2026-01", 20, "ASA")],
  });
  assert.deepEqual(data.columns.map((column) => column.label), ["A · ASA", "A · NME"]);
});

test("khu / bàn đã Ngừng dùng vẫn giữ số cũ; khai lại bàn ở khu khác thì theo khai báo đang dùng", () => {
  const areas = [{ code: "C", name: "Khu C", branch: "NME", status: "INACTIVE" }, { code: "D", name: "Khu D", branch: "NME", status: "ACTIVE" }];
  const stopped = { code: "C1", name: "Bàn 1", branch: "NME", subGroup: "C", status: "INACTIVE" };
  const input = { areas, splits: [split("2026-01", "", "BÀN 1", 70)], totals: [total("2026-01", 70)] };
  assert.deepEqual(report({ ...input, tables: [stopped] }).columns.map((column) => column.label), ["Khu C"]);
  const moved = { code: "D1", name: "Bàn 1", branch: "NME", subGroup: "D", status: "ACTIVE" };
  for (const tables of [[stopped, moved], [moved, stopped]]) {
    assert.deepEqual(report({ ...input, tables }).columns.map((column) => column.label), ["Khu D"]);
  }
});

test("một tên bàn khai ở hai khu: không đoán, để Chưa rõ khu vực", () => {
  const data = report({
    areas: [{ code: "A", name: "Khu A", branch: "NME" }, { code: "B", name: "Khu B", branch: "NME" }],
    tables: [{ code: "A1", name: "Bàn 1", branch: "NME", subGroup: "A" }, { code: "B1", name: "Bàn 1", branch: "NME", subGroup: "B" }],
    splits: [split("2026-01", "", "BÀN 1", 70)],
    totals: [total("2026-01", 70)],
  });
  assert.deepEqual(data.columns.map((column) => column.label), [UNKNOWN_AREA_LABEL]);
});

test("bàn trùng tên của hai cửa hàng trong Chưa rõ khu vực là hai dòng", () => {
  const data = report({
    splits: [split("2026-01", "", "BÀN 1", 10), split("2026-01", "", "BÀN 1", 20, "ASA")],
    totals: [total("2026-01", 10), total("2026-01", 20, "ASA")],
  });
  assert.deepEqual(data.tables[data.columns[0].key].map((row) => [row.name, row.total]), [["BÀN 1 · ASA", 20], ["BÀN 1 · NME", 10]]);
});

test("tên sheet Excel bỏ ký tự cấm và không quá 31 ký tự", () => {
  assert.equal(safeSheetName("Khu A/B: doanh thu từng bàn 2026"), "Khu A B doanh thu từng bàn 2026");
  assert.equal(safeSheetName("[]:"), "Du lieu");
  assert.ok(safeSheetName("x".repeat(50)).length <= 31);
});
