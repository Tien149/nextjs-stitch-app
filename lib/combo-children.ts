/**
 * COMBO RÃ THEO MÓN CON, COST VỀ COMBO (khách chốt 31/12/2026).
 *
 * Combo cho khách chọn món (Main chọn 3 trong 14...) nên định lượng cố định của combo không khớp
 * món thực bán. File POS đã có các dòng món con ghi mã combo, nên:
 *   - lúc nạp: ghép món con với dòng combo cùng cửa hàng + cùng ngày trong file, lưu mã combo vào
 *     RevenueImportRow.comboCode ở CẢ hai bên (dòng combo mang chính mã của nó);
 *   - lúc rã: món con thực bán thay cho định lượng cố định của combo. Món con đi vào chế biến
 *     combo chứ không xuất bán riêng, nên giá vốn nằm ở phiếu xuất bán của mã combo.
 * Không ghép được (file không có dòng combo, ô ghi "-") thì giữ luật cũ: món con không rã, combo rã
 * theo định lượng — rã cả hai là trừ kho hai lần.
 *
 * Chỉ áp dụng cho ngày bán từ COMBO_CHILDREN_START; dòng đã nạp trước đó không có comboCode nên rã
 * lại vẫn ra đúng như cũ.
 */
import type { Prisma } from "@prisma/client";
import { pickRecipeForDate, lineConversionRate, type ExplosionItem, type ExplosionRecipe } from "@/lib/production-explosion";

/**
 * Ngày bán đầu tiên áp dụng (saleDate lưu 00:00 UTC của ngày bán). Khách 31/12/2026 muốn cả năm 2026
 * theo luật này; dữ liệu trên app bắt đầu từ 08/2026.
 */
export const COMBO_CHILDREN_START = new Date("2026-08-01T00:00:00.000Z");

const up = (value: unknown) => String(value ?? "").trim().toUpperCase();
const dayKey = (date: Date) => date.toISOString().slice(0, 10);

export type ComboPairInput = {
  branchCode: string;
  saleDate: Date;
  productCode: string;
  quantity: number;
  comboCode: string;
  tracksInventory: boolean;
};

/** Mã combo ghi vào từng dòng của file; null = dòng theo luật cũ. */
export function pairComboRows(rows: ComboPairInput[]): Array<string | null> {
  const keyOf = (row: ComboPairInput, combo: string) => `${up(row.branchCode)}|${dayKey(row.saleDate)}|${combo}`;
  const eligible = (row: ComboPairInput) => row.saleDate >= COMBO_CHILDREN_START && row.tracksInventory && row.quantity > 0 && Boolean(up(row.productCode));
  const isChild = (row: ComboPairInput) => Boolean(up(row.comboCode)) && up(row.comboCode) !== up(row.productCode);
  const parents = new Set<string>();
  const children = new Set<string>();
  for (const row of rows) {
    if (!eligible(row)) continue;
    if (isChild(row)) children.add(keyOf(row, up(row.comboCode)));
    else parents.add(keyOf(row, up(row.productCode)));
  }
  return rows.map((row) => {
    if (!eligible(row)) return null;
    const combo = isChild(row) ? up(row.comboCode) : up(row.productCode);
    const key = keyOf(row, combo);
    return parents.has(key) && children.has(key) ? combo : null;
  });
}

export type ComboSaleRow = {
  id: string;
  saleDate: Date;
  productCode: string | null;
  productQuantity: number | null;
  comboCode: string | null;
};

export type ComboDemand<Row> = {
  /** Dòng được rã lần này (đã bỏ các dòng giữ lại). */
  rows: Row[];
  /** Dòng combo / món con thiếu vế còn lại: để nguyên hàng chờ. */
  heldRows: Row[];
  /** Nhu cầu xuất bán: không có món con (đã nằm trong combo). */
  demands: Array<{ productCode: string; quantity: number }>;
  /** Định lượng dùng để rã: combo có món con được thay bằng món con thực bán. */
  recipes: ExplosionRecipe[];
  /** Combo rã theo món con — không lấy tồn combo để bù, nếu không món con bị trừ thiếu. */
  comboCodes: Set<string>;
  warnings: string[];
};

/**
 * Phần thuần. `hasCounterpart(row)`: vế còn lại của combo có đang tồn tại NGOÀI các dòng của lần rã
 * này không (đã rã ở lần khác, hoặc bán sau giờ rã tới).
 */
export function planComboDemand<Row extends ComboSaleRow>(input: {
  rows: Row[];
  recipes: ExplosionRecipe[];
  items: Map<string, ExplosionItem>;
  date: Date;
  branchCode?: string | null;
  hasCounterpart: (row: Row) => boolean;
}): ComboDemand<Row> {
  const keyOf = (row: Row) => `${dayKey(row.saleDate)}|${up(row.comboCode)}`;
  const isChild = (row: Row) => Boolean(up(row.comboCode)) && up(row.comboCode) !== up(row.productCode);
  const isParent = (row: Row) => Boolean(up(row.comboCode)) && !isChild(row);
  const parentKeys = new Set(input.rows.filter(isParent).map(keyOf));
  const childKeys = new Set(input.rows.filter(isChild).map(keyOf));

  const rows: Row[] = [];
  const heldRows: Row[] = [];
  for (const row of input.rows) {
    // Món con mất dòng combo thì luôn giữ lại; combo mất món con chỉ giữ khi món con còn ở chỗ khác
    // (món con đã xoá hẳn thì combo rã theo định lượng như cũ).
    const held = isChild(row) ? !parentKeys.has(keyOf(row)) : isParent(row) && !childKeys.has(keyOf(row)) && input.hasCounterpart(row);
    (held ? heldRows : rows).push(row);
  }

  const comboCodes = new Set(rows.filter(isChild).map((row) => up(row.comboCode)));
  const warnings: string[] = [];
  const synthetic: ExplosionRecipe[] = [];
  for (const code of comboCodes) {
    const sold = rows.filter((row) => up(row.productCode) === code && !isChild(row));
    const total = sold.reduce((sum, row) => sum + (row.productQuantity || 0), 0);
    // Cùng mã combo nhưng có ngày không có món con (dòng nạp theo luật cũ): phần đó theo định lượng.
    const fixed = sold.filter((row) => !childKeys.has(keyOf(row))).reduce((sum, row) => sum + (row.productQuantity || 0), 0);
    const parts = new Map<string, { item: ExplosionItem; quantity: number }>();
    const add = (item: ExplosionItem, quantity: number) => {
      const part = parts.get(item.id) || { item, quantity: 0 };
      part.quantity += quantity;
      parts.set(item.id, part);
    };
    const childCodes = new Set<string>();
    for (const row of rows) {
      if (!isChild(row) || up(row.comboCode) !== code) continue;
      const childCode = up(row.productCode);
      const item = input.items.get(childCode);
      if (!item) throw new Error(`BUSINESS:Không tìm thấy mặt hàng ${childCode} (món con của combo ${code})`);
      childCodes.add(childCode);
      add(item, row.productQuantity || 0);
    }
    const recipe = pickRecipeForDate(input.recipes.filter((entry) => up(entry.productCode) === code), input.date, input.branchCode);
    if (recipe && fixed > 0) {
      const outputRate = recipe.outputConversionRate > 0 ? recipe.outputConversionRate : 1;
      for (const line of recipe.lines) add(line.item, (line.quantity * lineConversionRate(line) * (1 + line.wasteRate / 100) * fixed) / outputRate);
    }
    // Khăn, hộp... khai trong định lượng combo không có trong món con nên không được trừ: phải nói ra.
    const extras = (recipe?.lines || []).filter((line) => up(line.item.itemType) !== "FINISHED" && !childCodes.has(up(line.item.code))).map((line) => line.item.code);
    if (extras.length > 0) warnings.push(`Combo ${code} rã theo món con nên không trừ ${extras.join(", ")} trong định lượng combo — cần thì khai vào định lượng món con.`);
    const noRecipe = [...childCodes].filter((childCode) => up(input.items.get(childCode)?.itemType) === "FINISHED"
      && !pickRecipeForDate(input.recipes.filter((entry) => up(entry.productCode) === childCode), input.date, input.branchCode));
    if (noRecipe.length > 0) warnings.push(`Món con của combo ${code} chưa có định lượng: ${noRecipe.join(", ")} — trừ thẳng tồn của món, chưa trừ được nguyên liệu.`);
    synthetic.push({
      id: `combo-children:${code}`,
      productCode: code,
      productName: recipe?.productName || code,
      branchCode: null,
      unit: recipe?.unit || "",
      // Một "mẻ" = toàn bộ số combo của lần rã, nên số món con giữ nguyên, không chia rồi nhân lại.
      outputConversionRate: total,
      version: 1,
      effectiveFrom: new Date(0),
      status: "ACTIVE",
      combo: true,
      lines: [...parts.values()].map(({ item, quantity }) => ({ itemId: item.id, quantity, unitCode: null, conversionRate: 1, wasteRate: 0, item })),
    });
  }

  if (heldRows.length > 0) {
    const labels = [...new Set(heldRows.map((row) => `${up(row.comboCode)} ngày ${dayKey(row.saleDate).split("-").reverse().join("/")}`))];
    warnings.push(`${heldRows.length} dòng combo chưa rã vì dòng combo và món con không nằm cùng lần rã: ${labels.slice(0, 5).join(", ")}${labels.length > 5 ? "…" : ""}. Kiểm tra dòng combo còn trong Sổ doanh thu, rồi hoàn tác lần rã của ngày đó (nếu có) và rã lại cả ngày.`);
  }
  return {
    rows,
    heldRows,
    demands: rows.filter((row) => !isChild(row)).map((row) => ({ productCode: row.productCode || "", quantity: row.productQuantity || 0 })),
    recipes: comboCodes.size === 0 ? input.recipes : [...input.recipes.filter((entry) => !comboCodes.has(up(entry.productCode))), ...synthetic],
    comboCodes,
    warnings,
  };
}

/** Như trên, tự đọc mặt hàng và vế còn lại của combo từ DB. */
export async function loadComboDemand<Row extends ComboSaleRow>(
  tx: Pick<Prisma.TransactionClient, "inventoryItem" | "revenueImportRow">,
  input: { rows: Row[]; recipes: ExplosionRecipe[]; date: Date; branchCode: string },
): Promise<ComboDemand<Row>> {
  const comboRows = input.rows.filter((row) => up(row.comboCode));
  const ids = new Set(comboRows.map((row) => row.id));
  const [items, related] = await Promise.all([
    tx.inventoryItem.findMany({
      where: { code: { in: [...new Set(comboRows.map((row) => up(row.productCode)))] } },
      select: { id: true, code: true, name: true, unit: true, itemType: true },
    }),
    tx.revenueImportRow.findMany({
      where: {
        branchCode: input.branchCode, deletedAt: null,
        // Món con đã thả khỏi hàng chờ (đổi sang nhóm không theo dõi kho) không còn là vế của combo.
        inventoryStatus: { not: "NOT_REQUIRED" },
        comboCode: { in: [...new Set(comboRows.map((row) => up(row.comboCode)))] },
        saleDate: { in: [...new Set(comboRows.map((row) => row.saleDate.getTime()))].map((time) => new Date(time)) },
      },
      select: { id: true, saleDate: true, productCode: true, comboCode: true },
    }),
  ]);
  const outsideChildren = new Set(related
    .filter((row: { id: string; productCode: string | null; comboCode: string | null }) => !ids.has(row.id) && up(row.productCode) !== up(row.comboCode))
    .map((row: { saleDate: Date; comboCode: string | null }) => `${dayKey(row.saleDate)}|${up(row.comboCode)}`));
  return planComboDemand({
    ...input,
    items: new Map(items.map((item: ExplosionItem) => [up(item.code), item])),
    hasCounterpart: (row) => outsideChildren.has(`${dayKey(row.saleDate)}|${up(row.comboCode)}`),
  });
}
