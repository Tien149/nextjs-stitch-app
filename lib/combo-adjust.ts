/**
 * Đưa lần rã CŨ về luật "combo rã theo món con" mà KHÔNG gỡ lần rã (khách 31/12/2026 muốn áp dụng từ
 * 08/2026). Rã lại cả lần làm giá món không phải combo đổi theo (phiếu kiểm kê cũ không còn khớp lượng
 * dùng mới), nên ở đây chỉ cộng / trừ phần CHÊNH giữa định lượng combo cũ và món con thực bán:
 *   1. phiếu chế biến của combo: thành phần = món con thực bán;
 *   2. phần chênh đi xuống từng cấp (món → BTP → nguyên liệu) theo tỉ lệ của chính phiếu đã ghi; món
 *      chưa có phiếu trong lần rã thì tạo theo định lượng;
 *   3. giảm không quá số đã chế biến — phần còn lại trước đây lấy từ tồn nên trả về tồn.
 * Đơn giá để tạm; người gọi phải chạy "Tính giá vốn tháng" ngay sau đó.
 */
import type { TxClient } from "@/lib/prisma";
import { businessError } from "@/lib/phase3";
import { pairComboRows } from "@/lib/combo-children";
import { normalizeComboCode } from "@/lib/import-commit";
import { explosionRunSettings, resolveExplosionWarehouses } from "@/lib/inventory-explosion";
import { postInventoryTransaction } from "@/lib/inventory-stock";
import { lineConversionRate, pickRecipeForDate, type ExplosionRecipe } from "@/lib/production-explosion";
import { buildRevenueDepartmentResolver, REVENUE_DEPARTMENT_CODES } from "@/lib/revenue-department";
import { loadNonInventoryRevenueGroups, tracksInventory, type CategoryLookupClient } from "@/lib/revenue-source";

const EPS = 1e-6;
const up = (value: unknown) => String(value ?? "").trim().toUpperCase();
const day = (date: Date) => date.toISOString().slice(0, 10);
const NOTE = /(?:\s*·\s*)?Món con combo (.*?) — không rã \([^)]*\)/;
export const comboRunOf = (status: string | null | undefined) => (status?.startsWith("POSTED:") ? status.slice(7) : "");

export type ComboTag = {
  id: string; saleDate: Date; branchCode: string; productCode: string; quantity: number;
  /** null = dòng combo từng bị bỏ qua nhưng file không có món con: rã theo định lượng. */
  comboCode: string | null;
  child: boolean;
  /** Dòng combo trước đây chưa từng trừ kho. */
  revived: boolean;
  run: string; note: string | null;
};

/** Đọc mã combo từ ghi chú hệ thống lúc nạp, ghép món con với dòng combo, chọn lần rã. Không ghi gì. */
export async function planComboTags(tx: TxClient, saleFrom: Date): Promise<ComboTag[]> {
  const noted = await tx.revenueImportRow.findMany({
    where: { saleDate: { gte: saleFrom }, deletedAt: null, comboCode: null, note: { contains: "Món con combo " } },
    select: { saleDate: true },
  });
  if (noted.length === 0) return [];
  const rows = await tx.revenueImportRow.findMany({
    where: { deletedAt: null, saleDate: { in: [...new Set(noted.map((row) => row.saleDate.getTime()))].map((time) => new Date(time)) } },
    select: { id: true, saleDate: true, branchCode: true, productCode: true, productQuantity: true, revenueSource: true, inventoryStatus: true, note: true, comboCode: true },
    orderBy: { id: "asc" },
  });
  const groups = await loadNonInventoryRevenueGroups(tx as unknown as CategoryLookupClient);
  const markOf = (note: string | null) => normalizeComboCode(note?.match(NOTE)?.[1] || "");
  const codes = pairComboRows(rows.map((row) => ({
    branchCode: row.branchCode, saleDate: row.saleDate, productCode: row.productCode || "", quantity: row.productQuantity || 0,
    comboCode: row.comboCode || markOf(row.note), tracksInventory: tracksInventory(row.revenueSource, groups),
  })));
  // Lần rã nhiều dòng nhất của cửa hàng trong ngày: chỗ cho dòng combo chưa từng rã.
  const dayRuns = new Map<string, Map<string, number>>();
  const comboRuns = new Map<string, string>();
  rows.forEach((row, index) => {
    const run = comboRunOf(row.inventoryStatus);
    if (!run) return;
    const key = `${row.branchCode}|${day(row.saleDate)}`;
    const counts = dayRuns.get(key) || new Map<string, number>();
    counts.set(run, (counts.get(run) || 0) + 1);
    dayRuns.set(key, counts);
    if (codes[index] && codes[index] === up(row.productCode)) comboRuns.set(`${key}|${codes[index]}`, run);
  });
  const tags: ComboTag[] = [];
  rows.forEach((row, index) => {
    const productCode = up(row.productCode);
    const revived = Boolean(markOf(row.note)) && markOf(row.note) === productCode;
    if ((!codes[index] && !revived) || row.comboCode) return;
    const key = `${row.branchCode}|${day(row.saleDate)}`;
    const child = Boolean(codes[index]) && codes[index] !== productCode;
    tags.push({
      id: row.id, saleDate: row.saleDate, branchCode: row.branchCode, productCode, quantity: row.productQuantity || 0,
      comboCode: codes[index], child, revived,
      // Combo không có món con: để hàng chờ, nút Rã xử lý theo định lượng như bình thường.
      run: !codes[index] ? "" : comboRuns.get(`${key}|${codes[index]}`) || [...(dayRuns.get(key) || [])].sort((a, b) => b[1] - a[1])[0]?.[0] || "",
      note: child
        ? (row.note || "").replace(/Món con combo .*? — không rã \([^)]*\)/, `Món con combo ${codes[index]} — rã theo món con (cost về combo)`)
        : (row.note || "").replace(NOTE, "").trim() || null,
    });
  });
  return tags;
}

type Line = { id: string | null; docId: string | null; warehouse: string; itemId: string; code: string; before: number; after: number };
type Step = { code: string; itemId: string; warehouse: string; stem: string | null; receiptId: string | null; receiptLineId: string | null; before: number; after: number; lines: Line[] };

export type ComboAdjustment = { itemCode: string; warehouseCode: string; kind: "MADE" | "USED"; before: number; after: number };

/** Sửa một lần rã. Các dòng doanh thu của nó phải đã mang comboCode và POSTED:<runCode>. */
export async function adjustComboRun(tx: TxClient, input: { runCode: string; branchCode: string; actor: string }): Promise<ComboAdjustment[]> {
  const { runCode, branchCode } = input;
  const docs = await tx.inventoryTransaction.findMany({
    where: { referenceType: "PRODUCTION", referenceCode: runCode, deletedAt: null },
    include: { lines: { include: { item: true } } },
    orderBy: { code: "asc" },
  });
  const sales = docs.filter((doc) => doc.transactionType === "XUAT_BAN");
  if (sales.length === 0) businessError(`Lần rã ${runCode} không có phiếu xuất bán`);
  const postedAt = sales[0].transactionDate;
  const settings = await explosionRunSettings(tx, { runCode, branchCode, date: postedAt, productCodes: [] }, docs);
  const warehouses = await resolveExplosionWarehouses(tx, { branchCode, ...settings });
  const kitchen = warehouses.kitchenWarehouseCode || warehouses.toWarehouseCode;

  // Bước chế biến của phần DOANH THU (phiếu rã cho điều chuyển / kiểm kê không liên quan combo).
  const steps = new Map<string, Step>();
  const keyOf = (code: string, warehouse: string) => `${code}|${warehouse}`;
  for (const doc of docs) {
    if (doc.transactionType !== "NHAP_CHE_BIEN" || !doc.note?.endsWith("từ rã nguyên liệu")) continue;
    const stem = doc.code.replace(/N$/, "");
    const [made] = doc.lines;
    steps.set(keyOf(up(made.item.code), doc.warehouseCode), {
      code: up(made.item.code), itemId: made.itemId, warehouse: doc.warehouseCode, stem, receiptId: doc.id, receiptLineId: made.id, before: made.quantity, after: made.quantity,
      lines: docs.filter((issue) => issue.transactionType === "XUAT_CHE_BIEN" && issue.code.replace(/X\d*$/, "") === stem)
        .flatMap((issue) => issue.lines.map((line) => ({ id: line.id, docId: issue.id, warehouse: issue.warehouseCode, itemId: line.itemId, code: up(line.item.code), before: line.quantity, after: line.quantity }))),
    });
  }

  const recipeRows = await tx.recipe.findMany({ where: { deletedAt: null }, include: { lines: { include: { item: true } } } }) as unknown as ExplosionRecipe[];
  const recipesByCode = new Map<string, ExplosionRecipe[]>();
  for (const recipe of recipeRows) recipesByCode.set(up(recipe.productCode), [...(recipesByCode.get(up(recipe.productCode)) || []), recipe]);
  const recipeFor = (code: string) => pickRecipeForDate(recipesByCode.get(code) || [], postedAt, branchCode);

  const rows = await tx.revenueImportRow.findMany({
    where: { inventoryStatus: `POSTED:${runCode}`, deletedAt: null, productQuantity: { gt: 0 } },
    select: { productCode: true, productQuantity: true, comboCode: true, revenueSource: true },
  });
  const comboCodes = [...new Set(rows.map((row) => up(row.comboCode)).filter(Boolean))];
  const childRows = rows.filter((row) => up(row.comboCode) && up(row.comboCode) !== up(row.productCode));
  const childCodes = [...new Set(childRows.map((row) => up(row.productCode)))];
  const items = new Map((await tx.inventoryItem.findMany({ where: { code: { in: [...childCodes, ...comboCodes] } } })).map((item) => [up(item.code), item]));
  const resolveDepartment = await buildRevenueDepartmentResolver(tx as unknown as Parameters<typeof buildRevenueDepartmentResolver>[0], childCodes);
  const childWarehouse = (code: string, revenueSource: string | null) => {
    const department = resolveDepartment({ revenueSource: items.get(code)?.revenueGroup || revenueSource }) || resolveDepartment({ productCode: code });
    return department === REVENUE_DEPARTMENT_CODES.BAR && warehouses.barWarehouseCode ? warehouses.barWarehouseCode : kitchen;
  };

  const needs = new Map<string, Map<string, number>>();
  const need = (code: string, warehouse: string, quantity: number) => {
    const byWarehouse = needs.get(code) || new Map<string, number>();
    byWarehouse.set(warehouse, (byWarehouse.get(warehouse) || 0) + quantity);
    needs.set(code, byWarehouse);
  };
  const saleChanges: Array<{ docId: string; lineId: string | null; itemId: string; warehouse: string; before: number; after: number }> = [];

  // 1) Combo: thành phần = món con thực bán, số nhập = số combo bán.
  for (const code of comboCodes) {
    const item = items.get(code);
    if (!item) businessError(`Không tìm thấy mặt hàng combo ${code}`);
    const parents = rows.filter((row) => up(row.productCode) === code && (!up(row.comboCode) || up(row.comboCode) === code));
    const sold = parents.reduce((sum, row) => sum + (row.productQuantity || 0), 0);
    const fixed = parents.filter((row) => !up(row.comboCode)).reduce((sum, row) => sum + (row.productQuantity || 0), 0);
    const saleLines = sales.flatMap((doc) => doc.lines.filter((line) => line.itemId === item!.id).map((line) => ({ doc, line })));
    const warehouse = saleLines[0]?.doc.warehouseCode || kitchen;
    const soldBefore = saleLines.reduce((sum, entry) => sum + entry.line.quantity, 0);
    if (Math.abs(sold - soldBefore) > EPS) {
      const doc = saleLines[0]?.doc || sales.find((entry) => entry.warehouseCode === warehouse && entry.note?.endsWith("(chế biến)"));
      if (!doc) businessError(`Lần rã ${runCode} không có phiếu xuất bán ở kho ${warehouse} cho combo ${code}`);
      const before = saleLines[0]?.line.quantity || 0;
      saleChanges.push({ docId: doc!.id, lineId: saleLines[0]?.line.id || null, itemId: item!.id, warehouse, before, after: before + sold - soldBefore });
    }
    let step = steps.get(keyOf(code, warehouse));
    if (!step) {
      if (fixed > 0) businessError(`Combo ${code} trong ${runCode} có phần rã theo định lượng nhưng chưa có phiếu chế biến — xử lý tay.`);
      step = { code, itemId: item!.id, warehouse, stem: null, receiptId: null, receiptLineId: null, before: 0, after: 0, lines: [] };
      steps.set(keyOf(code, warehouse), step);
    }
    const keep = step.before > 0 ? fixed / step.before : 0;
    const target = new Map<string, { code: string; warehouse: string; itemId: string; quantity: number }>();
    for (const line of step.lines) {
      const key = keyOf(line.code, line.warehouse);
      target.set(key, { code: line.code, warehouse: line.warehouse, itemId: line.itemId, quantity: (target.get(key)?.quantity || 0) + line.before * keep });
    }
    for (const row of childRows.filter((entry) => up(entry.comboCode) === code)) {
      const childCode = up(row.productCode);
      const child = items.get(childCode);
      if (!child) businessError(`Không tìm thấy mặt hàng ${childCode} (món con của combo ${code})`);
      const at = childWarehouse(childCode, row.revenueSource);
      const key = keyOf(childCode, at);
      target.set(key, { code: childCode, warehouse: at, itemId: child!.id, quantity: (target.get(key)?.quantity || 0) + (row.productQuantity || 0) });
    }
    for (const line of step.lines) {
      const key = keyOf(line.code, line.warehouse);
      line.after = target.get(key)?.quantity || 0;
      target.delete(key);
      need(line.code, line.warehouse, line.after - line.before);
    }
    for (const entry of target.values()) {
      step.lines.push({ id: null, docId: null, warehouse: entry.warehouse, itemId: entry.itemId, code: entry.code, before: 0, after: entry.quantity });
      need(entry.code, entry.warehouse, entry.quantity);
    }
    step.after = sold;
  }

  // 2) Phần chênh đi xuống từng cấp, cấp trên chốt xong mới tới cấp dưới.
  const order: string[] = [];
  const state = new Map<string, 1 | 2>();
  const visit = (code: string) => {
    if (state.get(code) === 2) return;
    if (state.get(code) === 1) businessError(`Định lượng khai vòng ở ${code}`);
    state.set(code, 1);
    const below = new Set([...[...steps.values()].filter((step) => step.code === code).flatMap((step) => step.lines.map((line) => line.code)), ...(recipeFor(code)?.lines || []).map((line) => up(line.item.code))]);
    for (const next of below) visit(next);
    state.set(code, 2);
    order.push(code);
  };
  for (const code of comboCodes) visit(code);
  for (const code of order.reverse()) {
    if (comboCodes.includes(code)) continue;
    for (const [warehouse, delta] of needs.get(code) || []) {
      if (Math.abs(delta) <= EPS) continue;
      const step = steps.get(keyOf(code, warehouse));
      if (step) {
        step.after = Math.max(0, step.before + delta);
        if (step.after <= EPS) step.after = 0;
        for (const line of step.lines) {
          line.after = line.before * (step.after / step.before);
          need(line.code, line.warehouse, line.after - line.before);
        }
        continue;
      }
      const recipe = recipeFor(code);
      if (!recipe || delta <= 0) continue;
      const batches = delta / (recipe.outputConversionRate > 0 ? recipe.outputConversionRate : 1);
      const product = await tx.inventoryItem.findUnique({ where: { code } });
      const created: Step = { code, itemId: product!.id, warehouse, stem: null, receiptId: null, receiptLineId: null, before: 0, after: delta, lines: [] };
      for (const line of recipe.lines) {
        const quantity = line.quantity * lineConversionRate(line) * (1 + line.wasteRate / 100) * batches;
        if (quantity <= 0) continue;
        const same = created.lines.find((entry) => entry.itemId === line.item.id);
        if (same) same.after += quantity;
        else created.lines.push({ id: null, docId: null, warehouse, itemId: line.item.id, code: up(line.item.code), before: 0, after: quantity });
        need(up(line.item.code), warehouse, quantity);
      }
      steps.set(keyOf(code, warehouse), created);
    }
  }

  // 3) Ghi: chỉ các dòng đổi số. Phiếu mới xếp tiếp số thứ tự của lần rã.
  let sequence = Math.max(...docs.map((doc) => Number(doc.code.slice(runCode.length + 1).match(/^\d+/)?.[0] || 0)));
  const moveStock = async (itemId: string, warehouseCode: string, quantity: number) => {
    await tx.inventoryBalance.upsert({
      where: { itemId_warehouseCode: { itemId, warehouseCode } },
      create: { itemId, warehouseCode, quantity, averageCost: 0 },
      update: { quantity: { increment: quantity } },
    });
  };
  const setLine = async (id: string, quantity: number) => {
    const line = await tx.inventoryTransactionLine.findUniqueOrThrow({ where: { id } });
    await tx.inventoryTransactionLine.update({ where: { id }, data: { quantity, inputQuantity: quantity / (line.conversionRate || 1), totalCost: line.unitCost * quantity } });
  };
  const addLine = async (transactionId: string, itemId: string, warehouseCode: string, quantity: number) => {
    const balance = await tx.inventoryBalance.findUnique({ where: { itemId_warehouseCode: { itemId, warehouseCode } } });
    const unitCost = balance?.averageCost || 0;
    await tx.inventoryTransactionLine.create({ data: { transactionId, itemId, quantity, inputQuantity: quantity, inputUnitCode: "", conversionRate: 1, inputUnitCost: 0, unitCost, totalCost: unitCost * quantity } });
  };
  const dropDoc = (id: string) => tx.inventoryTransaction.update({ where: { id }, data: { deletedAt: new Date(), deletedBy: input.actor } });
  const head = { transactionDate: postedAt, branchCode, referenceType: "PRODUCTION", referenceCode: runCode, createdBy: input.actor };
  const changes: ComboAdjustment[] = [];

  for (const code of [...order].reverse()) {
    for (const step of [...steps.values()].filter((entry) => entry.code === code)) {
      const changed = Math.abs(step.after - step.before) > EPS || step.lines.some((line) => Math.abs(line.after - line.before) > EPS);
      if (!changed) continue;
      changes.push({ itemCode: code, warehouseCode: step.warehouse, kind: "MADE", before: step.before, after: step.after });
      for (const line of step.lines) if (Math.abs(line.after - line.before) > EPS) changes.push({ itemCode: line.code, warehouseCode: line.warehouse, kind: "USED", before: line.before, after: line.after });
      if (step.receiptId && step.after === 0) {
        // Không còn chế biến món này trong lần rã: bỏ cả cặp phiếu, giữ nguyên dòng để tra lại được.
        await moveStock(step.itemId, step.warehouse, -step.before);
        for (const line of step.lines) await moveStock(line.itemId, line.warehouse, line.before);
        for (const id of new Set([step.receiptId, ...step.lines.map((line) => line.docId!)])) await dropDoc(id);
        continue;
      }
      if (!step.stem) { sequence += 1; step.stem = `${runCode}-${sequence}`; }
      const docOf = new Map(step.lines.filter((line) => line.docId).map((line) => [line.warehouse, line.docId!]));
      const fresh = new Map<string, Line[]>();
      for (const line of step.lines) {
        if (Math.abs(line.after - line.before) <= EPS) continue;
        if (!line.id && !docOf.has(line.warehouse)) { fresh.set(line.warehouse, [...(fresh.get(line.warehouse) || []), line]); continue; }
        if (!line.id) await addLine(docOf.get(line.warehouse)!, line.itemId, line.warehouse, line.after);
        else if (line.after <= EPS) await tx.inventoryTransactionLine.delete({ where: { id: line.id } });
        else await setLine(line.id, line.after);
        await moveStock(line.itemId, line.warehouse, line.before - line.after);
      }
      for (const docId of new Set(docOf.values())) {
        if (await tx.inventoryTransactionLine.count({ where: { transactionId: docId } }) === 0) await dropDoc(docId);
      }
      const used = new Set((await tx.inventoryTransaction.findMany({ where: { code: { startsWith: `${step.stem}X` } }, select: { code: true } })).map((doc) => doc.code));
      let index = 1;
      for (const [warehouseCode, lines] of fresh) {
        while (used.has(`${step.stem}X${index > 1 ? index : ""}`)) index += 1;
        const issueCode = `${step.stem}X${index > 1 ? index : ""}`;
        used.add(issueCode);
        await postInventoryTransaction(tx, { ...head, code: issueCode, transactionType: "XUAT_CHE_BIEN", warehouseCode, note: `Rã nguyên liệu ${code} (combo rã theo món con)`, lines: lines.map((line) => ({ itemId: line.itemId, inputQuantity: line.after, inputUnitCode: "", inputUnitCost: 0 })) });
      }
      if (step.receiptLineId) {
        if (Math.abs(step.after - step.before) > EPS) {
          await setLine(step.receiptLineId, step.after);
          await moveStock(step.itemId, step.warehouse, step.after - step.before);
        }
      } else {
        await postInventoryTransaction(tx, { ...head, code: `${step.stem}N`, transactionType: "NHAP_CHE_BIEN", warehouseCode: step.warehouse, note: `Nhập chế biến ${code} từ rã nguyên liệu`, lines: [{ itemId: step.itemId, inputQuantity: step.after, inputUnitCode: "", inputUnitCost: 0 }] });
      }
    }
  }
  for (const sale of saleChanges) {
    if (sale.lineId) await setLine(sale.lineId, sale.after);
    else await addLine(sale.docId, sale.itemId, sale.warehouse, sale.after);
    await moveStock(sale.itemId, sale.warehouse, sale.before - sale.after);
  }
  return changes;
}
