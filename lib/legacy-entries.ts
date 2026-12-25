import { normalizeSearch, rowSearchText } from "@/lib/legacy-books-search";

/**
 * Dữ liệu thu chi từng dòng trước 08/2026 (họp khách 25/12/2026): khách chép sổ cũ vào file mẫu,
 * hệ thống lưu từng dòng để lọc và tìm. Chỉ tra cứu, không vào báo cáo nào. Hàm thuần.
 */
export const LEGACY_ENTRY_CUTOFF = "2026-08-01";

export const LEGACY_COLUMNS = [
  { key: "entryDate", label: "Ngày", required: true },
  { key: "docNo", label: "Số chứng từ", required: false },
  { key: "entryType", label: "Thu / Chi", required: false },
  { key: "branchCode", label: "Cửa hàng", required: true },
  { key: "partnerName", label: "Đối tác", required: false },
  { key: "description", label: "Diễn giải", required: false },
  { key: "categoryName", label: "Hạng mục", required: false },
  { key: "departmentName", label: "Bộ phận", required: false },
  { key: "moneySource", label: "Nguồn tiền", required: false },
  { key: "amountIn", label: "Tiền thu", required: true },
  { key: "amountOut", label: "Tiền chi", required: true },
  { key: "note", label: "Ghi chú", required: false },
] as const;

export type LegacyColumnKey = (typeof LEGACY_COLUMNS)[number]["key"];
export type LegacyRawRow = { rowNo: number; values: Partial<Record<LegacyColumnKey, unknown>> };
export type LegacyEntryInput = {
  rowNo: number;
  entryDate: string;
  docNo: string;
  entryType: "RECEIPT" | "PAYMENT";
  branchCode: string;
  partnerName: string;
  description: string;
  categoryName: string;
  departmentName: string;
  moneySource: string;
  amountIn: number;
  amountOut: number;
  note: string;
  searchText: string;
};

const headerKey = (value: unknown) => normalizeSearch(String(value ?? "")).replace(/[^a-z0-9]/g, "");
const text = (value: unknown) => String(value ?? "").trim().slice(0, 1000);

/** Dòng đầu là tiêu đề. Giữ đúng số dòng của Excel để báo lỗi. */
export function matrixToRows(matrix: unknown[][]): { rows: LegacyRawRow[]; missing: string[] } {
  const headers = (matrix[0] || []).map(headerKey);
  const indexOf = new Map(LEGACY_COLUMNS.map((column) => [column.key, headers.indexOf(headerKey(column.label))]));
  const missing = LEGACY_COLUMNS.filter((column) => column.required && indexOf.get(column.key)! < 0).map((column) => column.label);
  const rows: LegacyRawRow[] = [];
  matrix.slice(1).forEach((cells, offset) => {
    if (!cells || cells.every((cell) => text(cell) === "")) return;
    const values: LegacyRawRow["values"] = {};
    for (const [key, index] of indexOf) if (index >= 0) values[key] = cells[index];
    rows.push({ rowNo: offset + 2, values });
  });
  return { rows, missing };
}

function isoDate(year: number, month: number, day: number) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return year >= 1990 ? date.toISOString().slice(0, 10) : null;
}

/** Ngày: số ngày của Excel, Date, dd/mm/yyyy hoặc yyyy-mm-dd. */
function parseDate(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : isoDate(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate());
  if (typeof value === "number") {
    const date = new Date(Math.round((Math.floor(value) - 25569) * 86_400_000));
    return Number.isNaN(date.getTime()) ? null : isoDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
  }
  const raw = text(value);
  const local = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(raw);
  if (local) return isoDate(Number(local[3]), Number(local[2]), Number(local[1]));
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw);
  return iso ? isoDate(Number(iso[1]), Number(iso[2]), Number(iso[3])) : null;
}

/** Số tiền; trống = 0, không đọc được = null. "1.500.000" và "1,500,000" là một triệu rưỡi. */
function parseAmount(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  let raw = text(value).replace(/\s|đ|vnd/gi, "");
  if (raw === "" || raw === "-") return 0;
  if (!/^-?\d[\d.,]*$/.test(raw)) return null;
  if (/^-?\d{1,3}([.,]\d{3})+$/.test(raw)) raw = raw.replace(/[.,]/g, "");
  else {
    const last = Math.max(raw.lastIndexOf("."), raw.lastIndexOf(","));
    if (last >= 0) raw = `${raw.slice(0, last).replace(/[.,]/g, "")}.${raw.slice(last + 1)}`;
  }
  const amount = Number(raw);
  return Number.isFinite(amount) ? amount : null;
}

function parseType(value: unknown): "RECEIPT" | "PAYMENT" | "" | null {
  const raw = headerKey(value);
  if (!raw) return "";
  if (["thu", "phieuthu", "receipt"].includes(raw)) return "RECEIPT";
  if (["chi", "phieuchi", "payment"].includes(raw)) return "PAYMENT";
  return null;
}

export function parseLegacyRows(rows: LegacyRawRow[], branches: Array<{ code: string; name: string }>) {
  const branchOf = new Map(branches.flatMap((branch) => [[headerKey(branch.name), branch.code], [headerKey(branch.code), branch.code]] as Array<[string, string]>));
  const entries: LegacyEntryInput[] = [];
  const errors: Array<{ row: number; message: string }> = [];
  for (const { rowNo, values } of rows) {
    const problems: string[] = [];
    const entryDate = parseDate(values.entryDate);
    if (!entryDate) problems.push(`ngày "${text(values.entryDate)}" không đọc được (ghi dạng 15/07/2025)`);
    else if (entryDate >= LEGACY_ENTRY_CUTOFF) problems.push("ngày từ 08/2026 trở đi đã có trên hệ thống, không nạp ở đây");
    const branchCode = branchOf.get(headerKey(values.branchCode));
    if (!branchCode) problems.push(text(values.branchCode) ? `cửa hàng "${text(values.branchCode)}" không có trong danh mục` : "thiếu cửa hàng");
    const amountIn = parseAmount(values.amountIn);
    const amountOut = parseAmount(values.amountOut);
    const type = parseType(values.entryType);
    if (type === null) problems.push(`cột Thu / Chi ghi "${text(values.entryType)}", chỉ nhận Thu hoặc Chi`);
    if (amountIn === null || amountOut === null) problems.push("số tiền không đọc được");
    else if (amountIn < 0 || amountOut < 0) problems.push("số tiền không được âm");
    else if (amountIn > 0 && amountOut > 0) problems.push("một dòng vừa có tiền thu vừa có tiền chi, tách thành hai dòng");
    else if (amountIn === 0 && amountOut === 0) problems.push("chưa có số tiền");
    else if ((type === "RECEIPT" && amountIn === 0) || (type === "PAYMENT" && amountOut === 0)) problems.push("cột Thu / Chi không khớp với cột tiền");
    if (problems.length > 0) {
      errors.push({ row: rowNo, message: problems.join("; ") });
      continue;
    }
    const entry = {
      rowNo, entryDate: entryDate!, docNo: text(values.docNo), entryType: amountIn! > 0 ? "RECEIPT" as const : "PAYMENT" as const, branchCode: branchCode!,
      partnerName: text(values.partnerName), description: text(values.description), categoryName: text(values.categoryName),
      departmentName: text(values.departmentName), moneySource: text(values.moneySource), amountIn: amountIn!, amountOut: amountOut!, note: text(values.note),
    };
    entries.push({
      ...entry,
      searchText: rowSearchText([entry.docNo, entry.partnerName, entry.description, entry.categoryName, entry.departmentName, entry.moneySource, entry.note, String(Math.round(entry.amountIn || entry.amountOut))]),
    });
  }
  return { entries, errors };
}

const MAX_COLUMNS = 50;
/** Ô cuối cùng thật sự có chữ. Vùng khai trong file có thể tới dòng 1.048.576 chỉ vì một ô được định dạng. */
export function usedEnd(sheet: Record<string, unknown>): { r: number; c: number } | null {
  let r = -1;
  let c = 0;
  for (const [address, cell] of Object.entries(sheet)) {
    const match = /^([A-Z]+)(\d+)$/.exec(address);
    if (!match || String((cell as { v?: unknown }).v ?? "").trim() === "") continue;
    r = Math.max(r, Number(match[2]) - 1);
    c = Math.max(c, [...match[1]].reduce((sum, char) => sum * 26 + char.charCodeAt(0) - 64, 0) - 1);
  }
  return r < 0 ? null : { r, c: Math.min(MAX_COLUMNS - 1, c) };
}
