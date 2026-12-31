/**
 * Phiếu chi gạch công nợ nhập hàng theo PO bằng mã phiếu nhập NM-… (khách 31/12/2026).
 * Chạy trên DB local với cửa hàng ZSR, mọi thứ nằm trong một transaction rồi rollback.
 * Chạy: npm run test:voucher-settle-receipt
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { applyVoucherSideEffects, VoucherSideEffectError } from "../lib/voucher-side-effects.ts";

const { PrismaClient } = createRequire(import.meta.url)("@prisma/custom-client");
const prisma = new PrismaClient();
test.after(() => prisma.$disconnect());

const BRANCH = "ZSR";
const NCC = "ZSR_NCC";
const NM = "NM-ZSR-1";
const PO = "PO-ZSR-1";
const date = new Date("2033-05-01T03:00:00Z");

async function inRollback(run) {
  const done = new Error("rollback");
  await assert.rejects(prisma.$transaction(async (tx) => {
    const order = await tx.purchaseOrder.create({ data: { code: PO, supplierCode: NCC, supplierName: "NCC test", branchCode: BRANCH, warehouseCode: "ZSR_KHO", status: "COMPLETED", totalAmount: 736772 } });
    const doc = await tx.inventoryTransaction.create({ data: { code: NM, transactionType: "NHAP_MUA", transactionDate: date, branchCode: BRANCH, warehouseCode: "ZSR_KHO", partnerCode: NCC, referenceType: "PURCHASE_ORDER", referenceId: order.id, referenceCode: PO } });
    await tx.purchaseOrderReceipt.create({ data: { orderId: order.id, stockTransactionId: doc.id, receivedDate: date, payableAmount: 736772, status: "ACTIVE", lines: [] } });
    // 100.000 còn lại là tài sản nhận theo PO, không có phiếu kho → dòng mang mã PO.
    await tx.supplierPayable.create({ data: { purchaseOrderId: order.id, supplierCode: NCC, supplierName: "NCC test", originalAmount: 836772, outstandingAmount: 836772, recognizedDate: date } });
    await run(tx, doc);
    throw done;
  }, { timeout: 60000 }), (error) => { if (error !== done) throw error; return true; });
}

let seq = 0;
async function pay(tx, lines, { branchCode = BRANCH, status = "APPROVED" } = {}) {
  seq += 1;
  const voucher = await tx.financialVoucher.create({ data: {
    code: `PCHI-ZSR-${seq}`, voucherType: "PAYMENT", voucherDate: date, partnerName: "Anh A", branchCode, moneySourceCode: "CASH", description: "test", status,
    amount: lines.reduce((sum, line) => sum + line.amount, 0),
    partnerAllocations: { create: lines.map((line) => ({ partnerCode: NCC, partnerName: "NCC test", debtReference: NM, ...line })) },
  } });
  await applyVoucherSideEffects(tx, voucher, "kt");
  return voucher;
}
const refused = (promise, pattern) => assert.rejects(promise, (error) => {
  assert.ok(error instanceof VoucherSideEffectError, String(error));
  assert.match(error.message, pattern);
  return true;
});

test("mã NM-… trên sổ công nợ gạch được, trả nhiều lần tới khi đủ", () => inRollback(async (tx) => {
  const first = await pay(tx, [{ amount: 700000 }]);
  await applyVoucherSideEffects(tx, first, "kt"); // duyệt lại chính phiếu đó không tự tính trùng
  await refused(pay(tx, [{ amount: 50000 }], { status: "PENDING" }), /chỉ còn 36\.772 đ/);
  await pay(tx, [{ amount: 36772 }]);
  await refused(pay(tx, [{ amount: 1 }], { status: "PENDING" }), /đã được trả đủ/);
  // Bỏ duyệt phiếu đầu thì phần đó gạch lại được.
  await tx.financialVoucher.update({ where: { id: first.id }, data: { status: "DRAFT" } });
  await pay(tx, [{ amount: 700000 }]);
}));

test("hai dòng cùng mã trên một phiếu kiểm bằng tổng; mã PO của phần tài sản cũng gạch được", () => inRollback(async (tx) => {
  await refused(pay(tx, [{ amount: 400000 }, { amount: 400000 }], { status: "PENDING" }), /chỉ còn 736\.772 đ/);
  await pay(tx, [{ amount: 400000 }, { amount: 336772 }, { amount: 100000, debtReference: PO }]);
}));

test("sai cửa hàng, sai đối tác, phiếu nhập đã huỷ, mã không có → báo đúng chỗ sửa", () => inRollback(async (tx, doc) => {
  await refused(pay(tx, [{ amount: 1000 }], { branchCode: "ZSR2", status: "PENDING" }), /sổ cửa hàng ZSR/);
  await refused(pay(tx, [{ amount: 1000, partnerCode: "ZSR_KHAC" }], { status: "PENDING" }), /đứng tên ZSR_NCC/);
  await assert.rejects(pay(tx, [{ amount: 1000, debtReference: "NM-ZSR-KHONGCO" }], { status: "PENDING" }), (error) => {
    assert.match(error.message, /NM-…/);
    assert.doesNotMatch(error.message, /CNTHU/);
    return true;
  });
  await tx.inventoryTransaction.update({ where: { id: doc.id }, data: { deletedAt: new Date() } });
  await refused(pay(tx, [{ amount: 1000 }], { status: "PENDING" }), /Không có khoản nợ nào/);
}));
