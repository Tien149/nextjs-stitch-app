import assert from "node:assert/strict";
import test from "node:test";
import { parseVietnameseNumber } from "../lib/export-table-excel.ts";

test("số âm trong ngoặc và số có dấu + xuất ra Excel là số", () => {
  assert.equal(parseVietnameseNumber("(1.234.567)"), -1234567);
  assert.equal(parseVietnameseNumber("(500)"), -500);
  assert.equal(parseVietnameseNumber("+1.234.567"), 1234567);
  assert.equal(parseVietnameseNumber("+500"), 500);
  assert.equal(parseVietnameseNumber("-1.234"), -1234);
});

test("số điện thoại và mã chứng từ vẫn là chữ", () => {
  for (const text of ["+84901234567", "0901234567", "00012", "(-5)", "(abc)", "(1.234", ""]) assert.equal(parseVietnameseNumber(text), null, text);
});
