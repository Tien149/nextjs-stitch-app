/**
 * In nhiều phiếu thu/chi trên một bảng (khách 25/12/2026) — lib/voucher-print-list.ts.
 * Chạy: npm run test:voucher-print-list
 */
import test from "node:test";
import assert from "node:assert/strict";
import { orderByIds, parsePrintIds, voucherPrintTotals } from "../lib/voucher-print-list.ts";

test("bỏ mã trống và mã trùng, giữ thứ tự gửi lên", () => {
  assert.deepEqual(parsePrintIds("a,b,a,"), ["a", "b"]);
  assert.deepEqual(parsePrintIds(" b , a "), ["b", "a"]);
  assert.deepEqual(parsePrintIds(""), []);
});

test("tối đa 150 phiếu mỗi lần in", () => {
  const ids = (count) => Array.from({ length: count }, (_, index) => `v${index}`).join(",");
  assert.equal(parsePrintIds(ids(150)).length, 150);
  assert.throws(() => parsePrintIds(ids(151)), /Chọn tối đa 150 phiếu mỗi lần in/);
});

test("cộng riêng thu và chi", () => {
  assert.deepEqual(voucherPrintTotals([
    { voucherType: "RECEIPT", amount: 100 },
    { voucherType: "PAYMENT", amount: 30 },
    { voucherType: "PAYMENT", amount: 20 },
  ]), { receipt: 100, payment: 50 });
});

test("trả phiếu theo đúng thứ tự đã chọn, thiếu phiếu thì báo", () => {
  const rows = [{ id: "a" }, { id: "b" }];
  assert.deepEqual(orderByIds(rows, ["b", "a"]).map((row) => row.id), ["b", "a"]);
  assert.throws(() => orderByIds(rows, ["a", "x"]), /1 phiếu không còn/);
});
