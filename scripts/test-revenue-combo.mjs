/**
 * Combo trong file doanh thu POS. Từ 01/08/2026: món con ghép được với dòng combo cùng ngày thì rã
 * theo món con thực bán, cost về combo. Không ghép được / ngày trước đó: luật 12/10/2026 — món con
 * không rã, combo rã theo định lượng. Luôn chỉ trừ kho một lần.
 *
 * Phần DB dùng cửa hàng HCM, ngày năm 2031 và mã hàng riêng, tự dọn.
 * Chạy: node --experimental-strip-types --no-warnings --import ./scripts/register-alias.mjs --test scripts/test-revenue-combo.mjs
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { parseImportFile } from "../lib/import-parser.ts";
import { getImportTemplate } from "../lib/import-templates.ts";
import { validateImportResult } from "../lib/import-validation.ts";
import { commitImport, normalizeComboCode } from "../lib/import-commit.ts";
import { generatedRevenuePosReference } from "../lib/revenue-pos-reference.ts";
import { executeExplosion, rerunExplosions } from "../lib/inventory-explosion.ts";
import { pairComboRows, planComboDemand } from "../lib/combo-children.ts";
import { prisma, prismaRaw } from "../lib/prisma.ts";

const require = createRequire(import.meta.url);
const XLSX = require("xlsx");
const session = { name: "test", role: "Admin", allowedBranches: ["ALL"] };
const template = getImportTemplate("REVENUE_POS", "REVENUE_POS_RAW_V1");
const CODES = ["CBTEST_COMBO", "CBTEST_CON1", "CBTEST_CON2"];

const BRANCH = "CBI";
const SOURCE = "TM_CBI";
function posFile(rows) {
  // Từ 23/11/2026 file phải đủ mọi cột (trừ Mã combo).
  const header = ["Thời gian", "Giờ bán", "Cửa hàng", "Mã hàng", "Tên hàng", "Mã combo", "Số lượng", "Đơn vị tính", "Số khách", "Hình thức bán", "Nhóm doanh thu", "Nguồn tiền", "Doanh thu", "Giảm giá", "SVC", "Phí cà thẻ", "Phí bán hàng qua app", "Thuế", "Tổng tiền", "Ghi chú"];
  const sheet = XLSX.utils.aoa_to_sheet([header, ...rows.map(([code, name, combo, quantity, amount]) => (
    ["15/03/2031", "", BRANCH, code, name, combo, quantity, "Phần", "", "PNL_DT_TAICHO", "REV_FOOD", SOURCE, amount, "", "", "", "", "", amount, ""]))]);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, "Import doanh thu");
  return new File([XLSX.write(book, { type: "buffer", bookType: "xlsx" })], "pos-combo.xlsx");
}

// Cột Mã combo đúng như POS xuất: "mã combo*số đơn", dòng combo thì trống.
const fileRows = [
  ["CBTEST_COMBO", "Combo test", "", 2, 400000],
  ["CBTEST_CON1", "Món con 1", "CBTEST_COMBO*112118610", 2, 0],
  ["CBTEST_CON2", "Món con 2", "CBTEST_COMBO*888445632", 2, 0],
  // Cùng món con nhưng bán lẻ: vẫn phải rã.
  ["CBTEST_CON1", "Món con 1", "", 1, 90000],
  // Ô Mã combo có ký tự bất kỳ, kể cả "-" (khách chốt 29/10/2026) = không rã.
  ["CBTEST_CON2", "Món con 2", "-", 3, 120000],
];

test("mã combo POS kèm số đơn: lấy phần trước dấu *, ô chỉ có ký tự lạ vẫn là món con", () => {
  assert.equal(normalizeComboCode("COMBO-3KMQ*112118610"), "COMBO-3KMQ");
  assert.equal(normalizeComboCode(" cb0998 * 888445632 "), "CB0998");
  assert.equal(normalizeComboCode("*888445632"), "*888445632");
  assert.equal(normalizeComboCode(""), "");
});

test("mã tham chiếu: món con combo tách khỏi món bán lẻ; file không có cột combo giữ mã cũ", () => {
  const base = { sale_date: new Date("2031-03-15T00:00:00Z"), branch_code: "HCM", channel: "", revenue_source: "REV_FOOD", payment_method: "TM_HCM", product_code: "CBTEST_CON1" };
  assert.equal(generatedRevenuePosReference({ ...base, combo_code: "" }), generatedRevenuePosReference(base));
  assert.notEqual(generatedRevenuePosReference({ ...base, combo_code: "CBTEST_COMBO" }), generatedRevenuePosReference(base));
});

test("import: dòng combo và món con ghép được đều chờ rã, Mã combo ghi \"-\" cũng không rã, món bán lẻ vẫn rã", async () => {
  await prisma.masterDataItem.create({ data: { type: "BRANCH", code: BRANCH, name: "Test import combo", status: "ACTIVE" } });
  await prisma.masterDataItem.create({ data: { type: "MONEY_SOURCE", code: SOURCE, name: "Tiền mặt CBI", branch: BRANCH, group: "CASH", status: "ACTIVE" } });
  const parsed = await parseImportFile(posFile(fileRows), template);
  assert.equal(parsed.mapping.combo_code, "Mã combo");
  assert.equal(parsed.rows.length, 5, "món con trong combo không gộp với cùng món bán lẻ");
  await validateImportResult(parsed, "REVENUE_POS", session, {});
  assert.deepEqual(parsed.rows.flatMap((row) => row.errors), []);
  const batch = await commitImport({ importType: "REVENUE_POS", templateCode: template.code, fileName: "pos-combo.xlsx", uploadedBy: "test", mapping: parsed.mapping, rows: parsed.rows });
  const rows = await prisma.revenueImportRow.findMany({ where: { importBatchId: batch.id } });
  const status = rows.map((row) => `${row.productCode}|${row.productQuantity}|${row.inventoryStatus}`).sort();
  assert.deepEqual(status, [
    "CBTEST_COMBO|2|PENDING",
    "CBTEST_CON1|1|PENDING",
    "CBTEST_CON1|2|PENDING",
    "CBTEST_CON2|2|PENDING",
    "CBTEST_CON2|3|NOT_REQUIRED",
  ]);
  const combo = rows.map((row) => `${row.productCode}|${row.productQuantity}|${row.comboCode}`).sort();
  assert.deepEqual(combo, [
    "CBTEST_COMBO|2|CBTEST_COMBO",
    "CBTEST_CON1|1|null",
    "CBTEST_CON1|2|CBTEST_COMBO",
    "CBTEST_CON2|2|CBTEST_COMBO",
    "CBTEST_CON2|3|null",
  ]);
});

const pairRow = (productCode, comboCode = "", over = {}) => ({ branchCode: "HCM", saleDate: new Date("2027-01-05T00:00:00Z"), productCode, comboCode, quantity: 1, tracksInventory: true, ...over });

test("ghép combo: chỉ cùng ngày + cùng cửa hàng, từ 01/08/2026, có dòng combo", () => {
  assert.deepEqual(pairComboRows([pairRow("SET"), pairRow("A", "set")]), ["SET", "SET"]);
  assert.deepEqual(pairComboRows([pairRow("A", "SET")]), [null], "thiếu dòng combo");
  assert.deepEqual(pairComboRows([pairRow("SET"), pairRow("A", "-")]), [null, null]);
  assert.deepEqual(pairComboRows([pairRow("SET"), pairRow("A", "SET", { branchCode: "HN" })]), [null, null]);
  const old = { saleDate: new Date("2026-07-31T00:00:00Z") };
  assert.deepEqual(pairComboRows([pairRow("SET", "", old), pairRow("A", "SET", old)]), [null, null], "ngày cũ giữ luật cũ");
  const first = { saleDate: new Date("2026-08-01T00:00:00Z") };
  assert.deepEqual(pairComboRows([pairRow("SET", "", first), pairRow("A", "SET", first)]), ["SET", "SET"]);
});

test("combo mất một vế: giữ lại chứ không trừ kho hai lần; món con đã xoá hẳn thì rã theo định lượng", () => {
  const saleDate = new Date("2027-01-05T00:00:00Z");
  const parent = { id: "p", saleDate, productCode: "SET", productQuantity: 2, comboCode: "SET" };
  const child = { id: "c", saleDate, productCode: "A", productQuantity: 2, comboCode: "SET" };
  const plan = (rows, outside) => planComboDemand({ rows, recipes: [], items: new Map([["A", { id: "a", code: "A", name: "A", unit: "PHAN", itemType: "FINISHED" }]]), date: saleDate, hasCounterpart: () => outside });
  assert.deepEqual(plan([child], false).heldRows.map((row) => row.id), ["c"]);
  assert.deepEqual(plan([parent], true).heldRows.map((row) => row.id), ["p"]);
  assert.deepEqual(plan([parent], false).demands, [{ productCode: "SET", quantity: 2 }]);
  assert.deepEqual(plan([parent, child], false).demands, [{ productCode: "SET", quantity: 2 }]);
});

// ─────────────── Rã trên DB thật ───────────────
const B = "CBX";
const KIT = "KBEP_CBX";
const BAR = "KBAR_CBX";
const DAY = new Date("2031-04-10T00:00:00.000Z");
const X = { set: "CBX_SET", a: "CBX_A", b: "CBX_B", drink: "CBX_DRINK", raw: "CBX_RAW" };

async function cleanDb() {
  await prismaRaw.inventoryTransaction.deleteMany({ where: { branchCode: B } });
  await prismaRaw.revenueImportRow.deleteMany({ where: { branchCode: B } });
  await prismaRaw.importBatch.deleteMany({ where: { fileName: "cbx.xlsx" } });
  await prismaRaw.recipe.deleteMany({ where: { productCode: { in: Object.values(X) } } });
  await prismaRaw.inventoryBalance.deleteMany({ where: { item: { code: { in: Object.values(X) } } } });
  await prismaRaw.inventoryItem.deleteMany({ where: { code: { in: Object.values(X) } } });
  await prismaRaw.masterDataItem.deleteMany({ where: { code: { in: [B, KIT, BAR] } } });
}

test("rã combo: trừ đúng món con thực bán ở kho của món, cost về combo, món con không xuất bán riêng", async (t) => {
  await cleanDb();
  t.after(cleanDb);
  await prisma.masterDataItem.create({ data: { type: "BRANCH", code: B, name: "Test combo", status: "ACTIVE" } });
  await prisma.masterDataItem.create({ data: { type: "WAREHOUSE", code: KIT, name: "Bếp CBX", branch: B, group: "BEP", status: "ACTIVE" } });
  await prisma.masterDataItem.create({ data: { type: "WAREHOUSE", code: BAR, name: "Bar CBX", branch: B, group: "BAR", status: "ACTIVE" } });
  const item = {};
  for (const [key, itemType, revenueGroup] of [["set", "FINISHED", "REV_FOOD"], ["a", "FINISHED", "REV_FOOD"], ["b", "FINISHED", "REV_FOOD"], ["drink", "GOODS", "REV_BAR"], ["raw", "RAW_MATERIAL", null]]) {
    item[key] = await prisma.inventoryItem.create({ data: { code: X[key], name: X[key], itemType, unit: "PHAN", revenueGroup } });
  }
  const recipe = (productCode, lines) => prisma.recipe.create({ data: {
    code: `BOM-${productCode}`, productCode, productName: productCode, unit: "PHAN", outputConversionRate: 1, version: 1, effectiveFrom: new Date("2026-01-01T00:00:00Z"), status: "ACTIVE",
    lines: { create: lines.map(([itemId, quantity]) => ({ itemId, quantity, conversionRate: 1, wasteRate: 0 })) },
  } });
  await recipe(X.a, [[item.raw.id, 1]]);
  await recipe(X.b, [[item.raw.id, 3]]);
  // Định lượng cố định cũ của combo: 1 món A + 1 raw khai thêm. Có món con thì không dùng tới.
  await recipe(X.set, [[item.a.id, 1], [item.raw.id, 1]]);
  for (const [key, warehouseCode, averageCost] of [["raw", KIT, 1000], ["drink", BAR, 5000]]) {
    await prisma.inventoryBalance.create({ data: { itemId: item[key].id, warehouseCode, quantity: 100, averageCost } });
  }
  const batch = await prisma.importBatch.create({ data: { importType: "REVENUE_POS", templateCode: "REVENUE_POS_RAW_V1", fileName: "cbx.xlsx", status: "COMMITTED" } });
  let ref = 0;
  const row = (productCode, productQuantity, comboCode, revenueSource = "REV_FOOD") => ({
    importBatchId: batch.id, saleDate: DAY, branchCode: B, revenueSource, paymentMethod: "CASH", grossAmount: 0, netAmount: 0,
    externalRef: `CBX-${ref += 1}`, productCode, productQuantity, comboCode, inventoryStatus: "PENDING",
  });
  // 10 set: 6 A, 4 B, 10 nước; thêm 1 A bán lẻ. Raw = 6 + 12 + 1 = 19.
  await prisma.revenueImportRow.createMany({ data: [row(X.set, 10, X.set), row(X.a, 6, X.set), row(X.b, 4, X.set), row(X.drink, 10, X.set, "REV_BAR"), row(X.a, 1, null)] });

  const settings = { branchCode: B, warehouseCode: KIT, toWarehouseCode: KIT, kitchenWarehouseCode: KIT, barWarehouseCode: BAR, dateFrom: DAY, dateTo: DAY, note: "", createdBy: "test" };
  const check = async (documents) => {
    const sales = documents.filter((doc) => doc.transactionType === "XUAT_BAN").flatMap((doc) => doc.lines);
    const sold = Object.fromEntries(sales.map((line) => [line.item.code, [line.quantity, Math.round(line.totalCost)]]));
    // Cost combo = 18 raw × 1.000 + 10 nước × 5.000 = 68.000; A bán lẻ 1.000.
    assert.deepEqual(sold, { [X.set]: [10, 68000], [X.a]: [1, 1000] });
    const left = async (key, warehouseCode) => (await prisma.inventoryBalance.findFirst({ where: { itemId: item[key].id, warehouseCode } }))?.quantity ?? 0;
    assert.equal(await left("raw", KIT), 81);
    assert.equal(await left("drink", BAR), 90);
    for (const key of ["set", "a", "b"]) assert.equal(await left(key, KIT), 0, key);
    assert.equal(await prisma.revenueImportRow.count({ where: { branchCode: B, inventoryStatus: "PENDING" } }), 0);
  };
  const run = await prisma.$transaction((tx) => executeExplosion(tx, settings), { timeout: 60000 });
  assert.equal(run.kind, "POSTED");
  await check(run.documents);
  assert.equal(run.comboWarnings.length, 1);
  assert.match(run.comboWarnings[0], /CBX_RAW/);

  // Rã lại: ra đúng số cũ, không trừ thêm.
  const [again] = await prisma.$transaction((tx) => rerunExplosions(tx, [{ runCode: run.runCode, branchCode: B, date: run.postedAt, productCodes: [] }], "test"), { timeout: 60000 });
  await check(await prisma.inventoryTransaction.findMany({ where: { referenceCode: again.newRunCode, deletedAt: null }, include: { lines: { include: { item: true } } } }));

  // Dòng nạp theo luật cũ (không có comboCode): combo vẫn rã theo định lượng cố định (1 A + 1 raw = 2 raw).
  await prisma.revenueImportRow.createMany({ data: [{ ...row(X.set, 5, null), saleDate: new Date("2031-04-11T00:00:00Z") }] });
  const next = new Date("2031-04-11T00:00:00Z");
  const old = await prisma.$transaction((tx) => executeExplosion(tx, { ...settings, dateFrom: next, dateTo: next }), { timeout: 60000 });
  const oldSale = old.documents.find((doc) => doc.transactionType === "XUAT_BAN").lines[0];
  assert.deepEqual([oldSale.item.code, oldSale.quantity, Math.round(oldSale.totalCost)], [X.set, 5, 10000]);
});

after(async () => {
  const rows = await prismaRaw.revenueImportRow.findMany({ where: { productCode: { in: CODES } }, select: { importBatchId: true } });
  const batchIds = [...new Set(rows.map((row) => row.importBatchId))];
  await prismaRaw.journalLine.deleteMany({ where: { entry: { sourceId: { in: (await prismaRaw.revenueImportRow.findMany({ where: { importBatchId: { in: batchIds } }, select: { id: true } })).map((row) => row.id) } } } });
  await prismaRaw.journalEntry.deleteMany({ where: { sourceId: { in: (await prismaRaw.revenueImportRow.findMany({ where: { importBatchId: { in: batchIds } }, select: { id: true } })).map((row) => row.id) } } });
  await prismaRaw.revenueImportRow.deleteMany({ where: { importBatchId: { in: batchIds } } });
  await prismaRaw.importRow.deleteMany({ where: { importBatchId: { in: batchIds } } });
  await prismaRaw.importBatch.deleteMany({ where: { id: { in: batchIds } } });
  await prismaRaw.itemUnitConversion.deleteMany({ where: { item: { code: { in: CODES } } } });
  await prismaRaw.inventoryItem.deleteMany({ where: { code: { in: CODES } } });
  await prismaRaw.masterDataItem.deleteMany({ where: { code: { in: [BRANCH, SOURCE] } } });
  await prisma.$disconnect();
  await prismaRaw.$disconnect();
});
