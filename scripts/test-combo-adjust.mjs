/**
 * Sửa lần rã cũ sang "combo rã theo món con" (lib/combo-adjust.ts) phải ra ĐÚNG số lượng từng mặt hàng,
 * từng kho như gỡ ra rã lại theo luật mới — mà không gỡ lần rã, không đụng món ngoài combo.
 *
 * Chạy: node --experimental-strip-types --no-warnings --import ./scripts/register-alias.mjs --test scripts/test-combo-adjust.mjs
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { adjustComboRun, planComboTags } from "../lib/combo-adjust.ts";
import { executeExplosion, rerunExplosions } from "../lib/inventory-explosion.ts";
import { prisma, prismaRaw } from "../lib/prisma.ts";

const B = "CBJ", KIT = "KBEP_CBJ", BAR = "KBAR_CBJ";
const DAY = new Date("2031-05-10T00:00:00.000Z");
const KEYS = { set: "FINISHED", kid: "FINISHED", nobom: "FINISHED", a: "FINISHED", b: "FINISHED", c: "FINISHED", solo: "FINISHED", drink: "GOODS", btp: "SEMI_FINISHED", raw: "RAW_MATERIAL", raw2: "RAW_MATERIAL", other: "RAW_MATERIAL" };
const code = (key) => `CBJ_${key.toUpperCase()}`;
const CODES = Object.keys(KEYS).map(code);

async function clean() {
  await prismaRaw.inventoryTransaction.deleteMany({ where: { branchCode: B } });
  await prismaRaw.revenueImportRow.deleteMany({ where: { branchCode: B } });
  await prismaRaw.importBatch.deleteMany({ where: { fileName: "cbj.xlsx" } });
  await prismaRaw.recipe.deleteMany({ where: { productCode: { in: CODES } } });
  await prismaRaw.inventoryBalance.deleteMany({ where: { item: { code: { in: CODES } } } });
  await prismaRaw.inventoryItem.deleteMany({ where: { code: { in: CODES } } });
  await prismaRaw.masterDataItem.deleteMany({ where: { code: { in: [B, KIT, BAR] } } });
}

/** Số lượng theo (loại phiếu, mặt hàng, kho) của các phiếu còn sống + tồn từng kho. */
async function snapshot() {
  const docs = await prisma.inventoryTransaction.findMany({ where: { branchCode: B, deletedAt: null }, include: { lines: { include: { item: true } } } });
  const moved = {};
  for (const doc of docs) for (const line of doc.lines) {
    const key = `${doc.transactionType} ${line.item.code} ${doc.warehouseCode}`;
    moved[key] = Math.round(((moved[key] || 0) + line.quantity) * 1000) / 1000;
  }
  const stock = {};
  for (const row of await prisma.inventoryBalance.findMany({ where: { item: { code: { in: CODES } } }, include: { item: true } })) {
    if (Math.abs(row.quantity) > 1e-6) stock[`${row.item.code} ${row.warehouseCode}`] = Math.round(row.quantity * 1000) / 1000;
  }
  const sort = (value) => Object.fromEntries(Object.entries(value).sort());
  return { moved: sort(moved), stock: sort(stock), docs };
}

async function seed({ btpStock = 0 } = {}) {
  await clean();
  await prisma.masterDataItem.create({ data: { type: "BRANCH", code: B, name: "Test sửa combo", status: "ACTIVE" } });
  await prisma.masterDataItem.create({ data: { type: "WAREHOUSE", code: KIT, name: "Bếp CBJ", branch: B, group: "BEP", status: "ACTIVE" } });
  await prisma.masterDataItem.create({ data: { type: "WAREHOUSE", code: BAR, name: "Bar CBJ", branch: B, group: "BAR", status: "ACTIVE" } });
  const id = {};
  for (const [key, itemType] of Object.entries(KEYS)) {
    id[key] = (await prisma.inventoryItem.create({ data: { code: code(key), name: code(key), itemType, unit: "PHAN", revenueGroup: itemType === "GOODS" ? "REV_BAR" : itemType === "FINISHED" ? "REV_FOOD" : null } })).id;
  }
  const recipe = (key, lines) => prisma.recipe.create({ data: {
    code: `BOM-${code(key)}`, productCode: code(key), productName: code(key), unit: "PHAN", outputConversionRate: 1, version: 1, effectiveFrom: new Date("2026-01-01T00:00:00Z"), status: "ACTIVE",
    lines: { create: lines.map(([line, quantity]) => ({ itemId: id[line], quantity, conversionRate: 1, wasteRate: 0 })) },
  } });
  await recipe("btp", [["raw", 2]]);
  await recipe("a", [["btp", 1], ["raw2", 1]]);
  await recipe("b", [["btp", 3]]);
  await recipe("c", [["raw2", 5]]);
  await recipe("solo", [["other", 1]]);
  // Định lượng cố định: đủ A + B + nước cho mỗi suất; món C không có trong đó.
  await recipe("set", [["a", 1], ["b", 1], ["drink", 1]]);
  await recipe("kid", [["a", 1]]);
  for (const [key, warehouseCode] of [["raw", KIT], ["raw2", KIT], ["other", KIT], ["drink", BAR]]) await prisma.inventoryBalance.create({ data: { itemId: id[key], warehouseCode, quantity: 1000, averageCost: 100 } });
  if (btpStock) await prisma.inventoryBalance.create({ data: { itemId: id.btp, warehouseCode: KIT, quantity: btpStock, averageCost: 200 } });
  const batch = await prisma.importBatch.create({ data: { importType: "REVENUE_POS", templateCode: "REVENUE_POS_RAW_V1", fileName: "cbj.xlsx", status: "COMMITTED" } });
  let ref = 0;
  const skipped = (combo) => ({ inventoryStatus: "NOT_REQUIRED", note: `HD1 · Món con combo ${combo}*99887766 — không rã (rã theo dòng combo)` });
  const row = (key, productQuantity, extra = {}) => ({
    importBatchId: batch.id, saleDate: DAY, branchCode: B, revenueSource: KEYS[key] === "GOODS" ? "REV_BAR" : "REV_FOOD", paymentMethod: "CASH", grossAmount: 0, netAmount: 0,
    externalRef: `CBJ-${ref += 1}`, productCode: code(key), productQuantity, inventoryStatus: "PENDING", ...extra,
  });
  await prisma.revenueImportRow.createMany({ data: [
    // SET: 10 suất đã rã theo định lượng; khách thực chọn 4 A, 6 C, 10 nước, không ai chọn B.
    row("set", 10), row("a", 4, skipped(code("set"))), row("c", 6, skipped(code("set"))), row("drink", 10, skipped(code("set"))),
    // KID: dòng combo bị nhận nhầm là món con nên chưa từng trừ kho.
    row("kid", 2, skipped(code("kid"))), row("b", 2, skipped(code("kid"))),
    // NOBOM: combo không có định lượng, trước đây xuất bán thẳng giá 0.
    row("nobom", 1), row("c", 1, skipped(code("nobom"))),
    // Bán lẻ ngoài combo.
    row("solo", 7), row("a", 3), row("b", 1),
  ] });
  const settings = { branchCode: B, warehouseCode: KIT, toWarehouseCode: KIT, kitchenWarehouseCode: KIT, barWarehouseCode: BAR, dateFrom: DAY, dateTo: DAY, note: "theo doanh thu", createdBy: "test" };
  return prisma.$transaction((tx) => executeExplosion(tx, settings), { timeout: 60000 });
}

async function tagAndAdjust(runCode) {
  return prisma.$transaction(async (tx) => {
    const tags = (await planComboTags(tx, DAY)).filter((tag) => tag.branchCode === B);
    for (const tag of tags) await tx.revenueImportRow.update({ where: { id: tag.id }, data: { comboCode: tag.comboCode, note: tag.note, inventoryStatus: `POSTED:${tag.run}` } });
    return { tags, changes: await adjustComboRun(tx, { runCode, branchCode: B, actor: "test" }) };
  }, { timeout: 60000 });
}

test("sửa phần combo ra đúng số lượng như rã lại theo luật mới, món ngoài combo không đổi", async (t) => {
  t.after(clean);
  const run = await seed();
  const before = await snapshot();
  assert.equal(before.moved[`XUAT_BAN ${code("kid")} ${KIT}`], undefined, "combo KID trước đó chưa trừ kho");
  const { tags, changes } = await tagAndAdjust(run.runCode);
  assert.equal(tags.length, 8);
  assert.equal(tags.every((tag) => tag.run === run.runCode), true);
  assert.ok(changes.length > 0);
  const adjusted = await snapshot();
  const solo = (state) => state.docs.filter((doc) => doc.lines.some((line) => [code("solo"), code("other")].includes(line.item.code)) && doc.transactionType !== "XUAT_BAN").map((doc) => [doc.code, doc.lines.map((line) => [line.id, line.quantity, line.totalCost])]);
  assert.deepEqual(solo(adjusted), solo(before), "phiếu món ngoài combo giữ nguyên");
  assert.equal(adjusted.moved[`XUAT_CHE_BIEN ${code("c")} ${KIT}`], 7);
  assert.equal(adjusted.stock[`${code("drink")} ${BAR}`], 990);

  // Chạy lần nữa: không còn gì để gắn, số không đổi.
  const second = await tagAndAdjust(run.runCode);
  assert.deepEqual([second.tags.length, second.changes.length], [0, 0]);

  // Trọng tài: gỡ hẳn rồi rã lại theo luật mới.
  await prisma.$transaction((tx) => rerunExplosions(tx, [{ runCode: run.runCode, branchCode: B, date: run.postedAt, productCodes: [] }], "test"), { timeout: 60000 });
  const reference = await snapshot();
  assert.deepEqual(adjusted.moved, reference.moved);
  assert.deepEqual(adjusted.stock, reference.stock);
});

test("lần rã từng lấy BTP từ tồn: giảm không quá số đã chế biến, phần thừa trả về tồn", async (t) => {
  t.after(clean);
  const run = await seed({ btpStock: 30 });
  const before = await snapshot();
  await tagAndAdjust(run.runCode);
  const adjusted = await snapshot();
  for (const [key, quantity] of Object.entries(adjusted.moved)) assert.ok(quantity > 0, `${key} = ${quantity}`);
  // Mọi mặt hàng: tồn đổi đúng bằng nhập − xuất đổi.
  const net = (state, item, warehouse) => Object.entries(state.moved).filter(([key]) => key.endsWith(` ${item} ${warehouse}`)).reduce((sum, [key, quantity]) => sum + (key.startsWith("NHAP") ? quantity : -quantity), 0);
  for (const item of CODES) for (const warehouse of [KIT, BAR]) {
    const stock = (state) => state.stock[`${item} ${warehouse}`] || 0;
    assert.ok(Math.abs((stock(adjusted) - stock(before)) - (net(adjusted, item, warehouse) - net(before, item, warehouse))) < 1e-6, `${item} ${warehouse}`);
  }
});

after(async () => {
  await prisma.$disconnect();
  await prismaRaw.$disconnect();
});
