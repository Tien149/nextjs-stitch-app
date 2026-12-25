import assert from "node:assert/strict";
import test from "node:test";
import { LEGACY_COLUMNS, matrixToRows, parseLegacyRows, usedEnd } from "../lib/legacy-entries.ts";

const branches = [{ code: "NME", name: "Nam Mê" }, { code: "ASA", name: "Asahi" }];
const row = (over = {}) => ({ rowNo: 2, values: { entryDate: "15/07/2025", docNo: "PC01", entryType: "Chi", branchCode: "NME", partnerName: "NCC A", description: "Mua rau", categoryName: "Nguyên liệu", departmentName: "Bếp", moneySource: "Tiền mặt", amountIn: "", amountOut: "1.500.000", note: "", ...over } });
const parse = (...rows) => parseLegacyRows(rows, branches);

test("đọc đúng một dòng chi và dòng thu", () => {
  const { entries, errors } = parse(row(), row({ entryType: "", amountIn: 200000, amountOut: 0, branchCode: "nam mê" }));
  assert.deepEqual(errors, []);
  assert.equal(entries[0].entryDate, "2025-07-15");
  assert.equal(entries[0].entryType, "PAYMENT");
  assert.equal(entries[0].amountOut, 1500000);
  assert.equal(entries[1].entryType, "RECEIPT");
  assert.equal(entries[1].branchCode, "NME");
  assert.ok(entries[0].searchText.includes("mua rau") && entries[0].searchText.includes("1500000"));
});

test("nhận ngày kiểu Excel, Date, dd/mm/yyyy và yyyy-mm-dd", () => {
  for (const value of [45853, new Date(Date.UTC(2025, 6, 15)), "15/7/2025", "2025-07-15", "15-07-2025"]) {
    assert.equal(parse(row({ entryDate: value })).entries[0]?.entryDate, "2025-07-15", String(value));
  }
  for (const value of ["31/02/2025", "", "abc", "7/2025"]) assert.equal(parse(row({ entryDate: value })).errors.length, 1, String(value));
});

test("từ 01/08/2026 trở đi bị chặn, báo đúng số dòng", () => {
  assert.equal(parse(row({ entryDate: "31/07/2026" })).errors.length, 0);
  const { errors } = parse({ ...row({ entryDate: "01/08/2026" }), rowNo: 9 });
  assert.equal(errors[0].row, 9);
  assert.match(errors[0].message, /08\/2026/);
});

test("thu chi cùng một dòng, không có tiền, sai loại, số âm, cửa hàng lạ đều báo lỗi", () => {
  for (const over of [{ amountIn: 5000 }, { amountOut: "" }, { entryType: "Thu" }, { amountOut: -5 }, { branchCode: "XYZ" }, { branchCode: "" }, { amountOut: "abc" }]) {
    assert.equal(parse(row(over)).errors.length, 1, JSON.stringify(over));
  }
});

test("đọc số tiền có dấu chấm, dấu phẩy, đuôi đ và số lẻ", () => {
  const amount = (value) => parse(row({ amountOut: value })).entries[0]?.amountOut;
  assert.equal(amount("1,500,000"), 1500000);
  assert.equal(amount("1.500.000 đ"), 1500000);
  assert.equal(amount("1.500.000,5"), 1500000.5);
  assert.equal(amount("1500000.25"), 1500000.25);
  assert.equal(amount("1.500"), 1500);
});

test("bảng Excel: nhận tiêu đề không phân biệt hoa thường, bỏ dòng trống, thiếu cột thì báo", () => {
  const headers = LEGACY_COLUMNS.map((column) => column.label.toUpperCase());
  const { rows, missing } = matrixToRows([headers, [], ["15/07/2025", "PC1"]]);
  assert.deepEqual(missing, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].rowNo, 3);
  assert.equal(rows[0].values.docNo, "PC1");
  assert.deepEqual(matrixToRows([["Ngày", "Diễn giải"]]).missing, ["Cửa hàng", "Tiền thu", "Tiền chi"]);
});

test("vùng dữ liệu của file: bỏ ô trống ở cuối và cột thừa để không ngốn bộ nhớ", () => {
  const sheet = { "!ref": "A1:XFD1048576", A1: { v: "Ngày" }, B3: { v: 5 }, C900000: { v: "  " }, D1048576: { t: "z" } };
  assert.deepEqual(usedEnd(sheet), { r: 2, c: 1 });
  assert.deepEqual(usedEnd({ A1: { v: 1 }, XFD2: { v: 1 } }), { r: 1, c: 49 });
  assert.equal(usedEnd({}), null);
});
