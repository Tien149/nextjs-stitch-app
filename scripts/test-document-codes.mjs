/**
 * Mã chứng từ từ 01/01/2027: [Mã phiếu]-[YYMM]-[Cửa hàng]-[STT 5 số]; ngày trước đó giữ mẫu + dãy cũ.
 * Phần DB đọc mã kế tiếp trong transaction rồi huỷ, không để lại dữ liệu.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { documentCodeSeries } from "../lib/voucher-code-generator.ts";
import { nextStockDocCode, nextStocktakeCode } from "../lib/inventory-stock.ts";
import { prisma } from "../lib/prisma.ts";

after(() => prisma.$disconnect());
const code = (date, branchCode = "NME") => documentCodeSeries({ prefix: "NM", date, branchCode, legacyHead: "NM-2026-" }).format(7);

test("đổi mẫu đúng nửa đêm 01/01/2027 giờ Việt Nam, theo ngày chứng từ", () => {
  assert.equal(code(new Date("2026-12-31T16:59:59Z")), "NM-2026-0007");
  assert.equal(code(new Date("2026-12-31T17:00:00Z")), "NM-2701-NME-00007");
  assert.equal(code(new Date("2027-01-01T00:00:00Z")), "NM-2701-NME-00007");
  assert.equal(code("2026-12"), "NM-2026-0007");
  assert.equal(code("2027-02"), "NM-2702-NME-00007");
  assert.equal(code("2027-02-15", null), "NM-2702-ALL-00007");
});

test("phiếu kho: mỗi tháng + cửa hàng một dãy riêng, đếm đúng mã rã có hậu tố", async () => {
  const jan = new Date("2027-01-05T03:00:00Z");
  await assert.rejects(prisma.$transaction(async (tx) => {
    const doc = (docCode, branchCode) => tx.inventoryTransaction.create({ data: { code: docCode, transactionType: "XUAT_BAN", transactionDate: jan, branchCode, warehouseCode: "K", createdBy: "test" } });
    await doc("RA-2701-ZQA-00003-2XB", "ZQA");
    await doc("RA-2701-ZQB-00009-1N", "ZQB");
    assert.equal(await nextStockDocCode(tx, "RA", jan, "ZQA"), "RA-2701-ZQA-00004");
    assert.equal(await nextStockDocCode(tx, "RA", jan, "ZQB"), "RA-2701-ZQB-00010");
    assert.equal(await nextStockDocCode(tx, "RA", new Date("2027-02-05T03:00:00Z"), "ZQA"), "RA-2702-ZQA-00001");
    assert.match(await nextStockDocCode(tx, "RA", new Date("2026-12-30T03:00:00Z"), "ZQA"), /^RA-2026-\d{4,}$/);
    assert.equal(await nextStocktakeCode(tx, jan, "ZQA"), "KK-2701-ZQA-00001");
    throw new Error("ROLLBACK");
  }), /ROLLBACK/);
});
