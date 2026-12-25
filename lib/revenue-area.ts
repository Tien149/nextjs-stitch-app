import { parseNumber, type SourceCell } from "@/lib/import-parser";
import { normalizeHeader } from "@/lib/import-templates";

/**
 * Doanh thu theo khu vực và bàn (họp khách 25/12/2026).
 *
 * Khu vực / bàn KHÔNG tham gia khoá gộp dòng POS: thêm vào đó thì mã tham chiếu, số dòng rã nguyên
 * liệu và giá vốn đều đổi. Thay vào đó mỗi dòng doanh thu có một bảng con `RevenueAreaSplit` ghi
 * tiền của từng khu/bàn đúng như file, báo cáo cộng bảng con đó rồi đối chiếu với chính dòng doanh
 * thu — lệch bao nhiêu (sửa tay sau khi nạp, file cũ chưa có dòng gốc) dồn vào "Chưa rõ khu vực",
 * nên tổng báo cáo luôn bằng Sổ doanh thu.
 */

export const UNKNOWN_AREA_LABEL = "Chưa rõ khu vực";
export const UNKNOWN_TABLE_LABEL = "Chưa rõ bàn";
const UNKNOWN_KEY = "?";

export type AreaSplit = { areaName: string; tableName: string; netAmount: number };

/** Chữ viết hoa, gọn khoảng trắng — "khu  a" và "KHU A" là một. */
function cleanName(value: unknown) {
  const raw = value && typeof value === "object" && "v" in value ? (value as { v: number }).v : value;
  const text = String(raw ?? "").normalize("NFC").replace(/\s+/g, " ").trim().toUpperCase();
  return /^[-–—.]+$/.test(text) ? "" : text;
}

/** Khoá so khớp khu: bỏ chữ "Khu" / "Khu vực" đứng đầu, "KHU A" và "A" là một khu. */
function areaKeyOf(name: string) {
  const text = cleanName(name);
  return text.replace(/^KHU( VỰC)? (?=\S)/, "");
}

export function areaColumnsOf(headers: string[], netHeader?: string) {
  const normalized = headers.map((header) => normalizeHeader(String(header || "")));
  const find = (names: string[]) => {
    for (const name of names) {
      const index = normalized.indexOf(name);
      if (index >= 0) return index;
    }
    return -1;
  };
  // Trùng tên cột thì bộ đọc file lấy cột SAU CÙNG, ở đây phải lấy cùng cột đó.
  const picked = netHeader ? headers.lastIndexOf(netHeader) : -1;
  return {
    area: find(["khu vuc", "khu", "ten khu vuc"]),
    table: find(["ban", "ten ban", "so ban"]),
    net: picked >= 0 ? picked : find(["tong tien", "tong doanh thu", "doanh thu net"]),
  };
}

/** Tiền của từng khu/bàn trong các dòng file đã gộp vào một dòng doanh thu. */
export function areaSplitsOf(headers: string[], lines: Array<{ cells: SourceCell[] }>, netHeader?: string): AreaSplit[] {
  const columns = areaColumnsOf(headers, netHeader);
  if (columns.net < 0 || (columns.area < 0 && columns.table < 0)) return [];
  const splits = new Map<string, AreaSplit>();
  for (const { cells } of lines) {
    const areaName = columns.area < 0 ? "" : cleanName(cells[columns.area]);
    const tableName = columns.table < 0 ? "" : cleanName(cells[columns.table]);
    const cell = cells[columns.net];
    const amount = parseNumber(cell && typeof cell === "object" ? cell.v : cell);
    const key = `${areaName}|${tableName}`;
    const current = splits.get(key) || { areaName, tableName, netAmount: 0 };
    current.netAmount += Number.isFinite(amount) ? amount : 0;
    splits.set(key, current);
  }
  return [...splits.values()];
}

/** Phần tiền của dòng doanh thu không giải thích được bằng các khu (0 nếu chỉ lệch số lẻ). */
export function reconcileArea(rowNet: number, splits: Array<{ netAmount: number }>) {
  const rest = rowNet - splits.reduce((sum, split) => sum + split.netAmount, 0);
  return Math.abs(rest) < 0.5 ? 0 : rest;
}

/** month = "2026-01" theo ngày bán giờ Việt Nam. */
export type AreaSplitTotal = { month: string; branchCode: string; areaName: string; tableName: string; amount: number };
export type AreaRowTotal = { month: string; branchCode: string; amount: number };
export type AreaMaster = { code: string; name: string; branch: string | null; status?: string };
export type TableMaster = AreaMaster & { subGroup: string | null };

export type RevenueAreaYear = {
  year: number;
  months: Array<{ month: number; values: Record<string, number>; total: number }>;
  totals: Record<string, number>;
  total: number;
};
export type RevenueAreaTableRow = { name: string; months: number[]; total: number; previousTotal: number };
export type RevenueAreaData = {
  year: number;
  columns: Array<{ key: string; label: string }>;
  /** [năm đang xem, năm trước] */
  years: [RevenueAreaYear, RevenueAreaYear];
  /** Theo khoá cột: từng bàn của khu, 12 tháng của năm đang xem. */
  tables: Record<string, RevenueAreaTableRow[]>;
};

export function buildRevenueAreaReport(input: {
  year: number;
  splits: AreaSplitTotal[];
  totals: AreaRowTotal[];
  areas: AreaMaster[];
  tables: TableMaster[];
}): RevenueAreaData {
  const scoped = (branch: string | null, name: string) => `${(branch || "").trim().toUpperCase()}|${name}`;
  const areaLabel = new Map<string, string>();
  const areaByCode = new Map<string, AreaMaster>();
  for (const area of input.areas) {
    areaByCode.set(area.code.toUpperCase(), area);
    areaLabel.set(scoped(area.branch, areaKeyOf(area.name)), area.name);
  }
  // Bàn đã "Ngừng dùng" vẫn giữ khu cho số liệu cũ, trừ khi tên bàn đó được khai lại. Một tên bàn
  // đang khai ở hai khu thì không đoán ("" = để ở Chưa rõ khu vực).
  const areaOfTable = new Map<string, string>();
  for (const active of [true, false]) {
    const found = new Map<string, string>();
    for (const table of input.tables) {
      if ((table.status !== "INACTIVE") !== active) continue;
      const area = areaByCode.get((table.subGroup || "").toUpperCase());
      if (!area) continue;
      const key = scoped(table.branch, cleanName(table.name));
      const areaKey = areaKeyOf(area.name);
      found.set(key, found.has(key) && found.get(key) !== areaKey ? "" : areaKey);
    }
    for (const [key, areaKey] of found) if (!areaOfTable.has(key)) areaOfTable.set(key, areaKey);
  }

  const emptyYear = (year: number): RevenueAreaYear => ({
    year,
    months: Array.from({ length: 12 }, (_, index) => ({ month: index + 1, values: {}, total: 0 })),
    totals: {},
    total: 0,
  });
  const years: [RevenueAreaYear, RevenueAreaYear] = [emptyYear(input.year), emptyYear(input.year - 1)];
  const columns = new Map<string, { area: string; branch: string }>();
  const tables = new Map<string, Map<string, RevenueAreaTableRow>>();

  const add = (month: string, key: string, tableName: string, amount: number) => {
    const yearIndex = input.year - Number(month.slice(0, 4));
    const target = years[yearIndex];
    if (!target) return;
    const monthIndex = Number(month.slice(5, 7)) - 1;
    const values = target.months[monthIndex].values;
    values[key] = (values[key] || 0) + amount;
    target.totals[key] = (target.totals[key] || 0) + amount;
    const rows = tables.get(key) || new Map<string, RevenueAreaTableRow>();
    tables.set(key, rows);
    const row = rows.get(tableName) || { name: tableName, months: Array(12).fill(0) as number[], total: 0, previousTotal: 0 };
    rows.set(tableName, row);
    if (yearIndex === 0) {
      row.months[monthIndex] += amount;
      row.total += amount;
    } else {
      row.previousTotal += amount;
    }
  };

  const manyStores = new Set(input.totals.map((row) => row.branchCode)).size > 1;
  const explained = new Map<string, Array<{ netAmount: number }>>();
  for (const split of input.splits) {
    const scope = `${split.month}|${split.branchCode}`;
    const list = explained.get(scope) || [];
    list.push({ netAmount: split.amount });
    explained.set(scope, list);

    const area = areaKeyOf(split.areaName) || areaOfTable.get(scoped(split.branchCode, cleanName(split.tableName))) || "";
    const key = area ? scoped(split.branchCode, area) : UNKNOWN_KEY;
    if (area) columns.set(key, { area, branch: split.branchCode });
    // Cột "Chưa rõ khu vực" chung cho mọi cửa hàng nên bàn trùng tên phải kèm mã cửa hàng.
    const tableName = split.tableName && !area && manyStores ? `${split.tableName} · ${split.branchCode}` : split.tableName;
    add(split.month, key, tableName || UNKNOWN_TABLE_LABEL, split.amount);
  }
  for (const row of input.totals) {
    const target = years[input.year - Number(row.month.slice(0, 4))];
    if (!target) continue;
    target.months[Number(row.month.slice(5, 7)) - 1].total += row.amount;
    target.total += row.amount;
    const rest = reconcileArea(row.amount, explained.get(`${row.month}|${row.branchCode}`) || []);
    if (rest) add(row.month, UNKNOWN_KEY, UNKNOWN_TABLE_LABEL, rest);
  }

  const manyBranches = new Set([...columns.values()].map((column) => column.branch)).size > 1;
  const byName = (left: string, right: string) => left.localeCompare(right, "vi", { numeric: true });
  const columnList = [...columns.entries()]
    .map(([key, { area, branch }]) => ({ key, label: `${areaLabel.get(key) || area}${manyBranches ? ` · ${branch}` : ""}` }))
    .sort((left, right) => byName(left.label, right.label));
  if (years.some((year) => year.months.some((month) => Math.abs(month.values[UNKNOWN_KEY] || 0) >= 0.5))) {
    columnList.push({ key: UNKNOWN_KEY, label: UNKNOWN_AREA_LABEL });
  }

  return {
    year: input.year,
    columns: columnList,
    years,
    tables: Object.fromEntries([...tables.entries()].map(([key, rows]) => [
      key,
      [...rows.values()].sort((left, right) => right.total - left.total || right.previousTotal - left.previousTotal || byName(left.name, right.name)),
    ])),
  };
}
