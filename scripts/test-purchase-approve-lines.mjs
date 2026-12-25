/**
 * Thu mua đổi / thêm mặt hàng, sửa ghi chú khi duyệt yêu cầu mua (khách 25/12/2026) —
 * lib/purchase-approve-lines.ts. Chạy: npm run test:purchase-approve-lines
 */
import test from "node:test";
import assert from "node:assert/strict";
import { planApproveLines } from "../lib/purchase-approve-lines.ts";

const open = [
  { id: "l1", itemId: "rau", note: "tươi" },
  { id: "l2", itemId: "thit", note: null },
];

test("không gửi gì thêm: giữ nguyên mọi dòng", () => {
  assert.deepEqual(planApproveLines(open, [{ lineId: "l1", quantity: 2 }, { lineId: "l2" }]), { keep: ["l1", "l2"], swap: [], add: [], notes: [] });
  assert.deepEqual(planApproveLines(open, []).keep, ["l1", "l2"]);
});

test("đổi mã trên một dòng", () => {
  const plan = planApproveLines(open, [{ lineId: "l1", itemId: "cai" }, { lineId: "l2", itemId: "thit" }]);
  assert.deepEqual(plan.swap, [{ lineId: "l1", itemId: "cai" }]);
  assert.deepEqual(plan.keep, ["l2"]);
});

test("dòng không có lineId là dòng thêm", () => {
  const extra = { itemId: "ca", quantity: 3, unitCode: "KG", note: "phi lê" };
  assert.deepEqual(planApproveLines(open, [{ lineId: "l1" }, extra]).add, [extra]);
  assert.throws(() => planApproveLines(open, [{ quantity: 3 }]), /Chọn mặt hàng/);
});

test("ghi chú: chỉ lấy dòng có đổi, xoá trắng thành null", () => {
  assert.deepEqual(planApproveLines(open, [{ lineId: "l1", note: " " }, { lineId: "l2", note: "nạc " }]).notes, [{ lineId: "l1", note: null }, { lineId: "l2", note: "nạc" }]);
  assert.deepEqual(planApproveLines(open, [{ lineId: "l1", note: "tươi" }, { lineId: "l2", note: "" }]).notes, []);
});

test("đổi / thêm làm trùng mặt hàng thì chặn", () => {
  assert.throws(() => planApproveLines(open, [{ lineId: "l1", itemId: "thit" }]), /Mặt hàng bị trùng, hãy cộng số lượng vào một dòng/);
  assert.throws(() => planApproveLines(open, [{ itemId: "rau", quantity: 1 }]), /bị trùng/);
  assert.throws(() => planApproveLines(open, [{ itemId: "ca" }, { itemId: "ca" }]), /bị trùng/);
  // Hoán đổi hai mặt hàng cho nhau thì không trùng.
  assert.equal(planApproveLines(open, [{ lineId: "l1", itemId: "thit" }, { lineId: "l2", itemId: "rau" }]).swap.length, 2);
});

test("phiếu cũ vốn có hai dòng cùng mặt hàng vẫn duyệt được", () => {
  const twice = [{ id: "a", itemId: "rau", note: null }, { id: "b", itemId: "rau", note: null }];
  assert.deepEqual(planApproveLines(twice, [{ lineId: "a" }, { lineId: "b" }]).keep, ["a", "b"]);
});

test("dòng không còn mở (người khác vừa duyệt / sửa) thì báo tải lại", () => {
  assert.throws(() => planApproveLines(open, [{ lineId: "zzz" }]), /vừa được sửa, hãy tải lại/);
});

test("màn duyệt chưa thấy dòng vừa mở lại thì bắt tải lại, không tự đặt dòng đó", () => {
  assert.throws(() => planApproveLines(open, [{ lineId: "l1" }], { requireAll: true }), /vừa được sửa, hãy tải lại/);
  assert.equal(planApproveLines(open, [{ lineId: "l1" }, { lineId: "l2" }], { requireAll: true }).keep.length, 2);
});
