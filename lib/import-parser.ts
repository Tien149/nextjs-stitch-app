import * as XLSX from "xlsx";
import {
  normalizeHeader,
  type ImportFieldDefinition,
  type ImportTemplateDefinition,
} from "@/lib/import-templates";
import { parseImportDate, parseImportHour, parseImportMinuteSlot, parseImportTime } from "@/lib/import-date";
import { spreadBillGuestCounts } from "@/lib/revenue-guest-count";

export { parseImportDate } from "@/lib/import-date";

export type ImportCellValue = string | number | Date | null;

export type ParsedImportRow = {
  sheetName: string;
  rowNumber: number;
  rawValues: Record<string, ImportCellValue>;
  values: Record<string, ImportCellValue>;
  errors: string[];
  /** Cảnh báo không chặn ghi (vd kiểm thừa ghi 0 đ chờ giá bình quân tháng). */
  warnings?: string[];
};

export type ParsedImportResult = {
  sheetName: string;
  headerRowNumber: number;
  headers: string[];
  mapping: Record<string, string>;
  rows: ParsedImportRow[];
  totalRows: number;
  validRows: number;
  errorRows: number;
};

export type ParseImportOptions = {
  mapping?: Record<string, string>;
  defaultValues?: Record<string, string | number>;
};

type SheetRows = {
  name: string;
  rows: Array<Array<string | number | boolean | Date | null>>;
  /** Sheet gốc + toạ độ ô đầu của vùng dữ liệu — để đọc lại định dạng ô (ngày giờ) khi lưu dòng gốc. */
  sheet?: XLSX.WorkSheet;
  origin?: { r: number; c: number };
};

/**
 * Ô của dòng gốc trong file doanh thu (khách 25/11/2026: "đẩy lên 10.000 dòng thì xuất xuống
 * cũng 10.000 dòng, đúng thứ tự"). Số có định dạng riêng (ngày giờ, %) giữ cả định dạng để xuất
 * lại ra đúng hiển thị như file gốc.
 */
export type SourceCell = string | number | boolean | null | { v: number; z: string };
export type SourceLine = { rowNumber: number; cells: SourceCell[] };

/**
 * Các dòng gốc của file đã dồn vào một dòng (sau khi gộp). Khoá Symbol nên JSON (preview trả về
 * trình duyệt) không mang theo, còn `{ ...row }` (gộp, sửa tay, chia lượt khách) vẫn giữ.
 */
export const SOURCE_LINES: unique symbol = Symbol("sourceLines");
export type WithSourceLines = { [SOURCE_LINES]?: SourceLine[] };

export function sourceLinesOf(row: ParsedImportRow): SourceLine[] {
  return (row as ParsedImportRow & WithSourceLines)[SOURCE_LINES] || [];
}

function readSourceCells(sheet: SheetRows, rowIndex: number, row: Array<unknown>): SourceCell[] {
  const cells: SourceCell[] = row.map((value, columnIndex) => {
    if (value === "" || value === undefined || value === null) return null;
    if (value instanceof Date) return value.toISOString();
    if (typeof value === "number" && sheet.sheet && sheet.origin) {
      const cell = sheet.sheet[XLSX.utils.encode_cell({ r: sheet.origin.r + rowIndex, c: sheet.origin.c + columnIndex })] as XLSX.CellObject | undefined;
      const format = typeof cell?.z === "string" ? cell.z : "";
      if (format && format !== "General") return { v: value, z: format };
    }
    return value as SourceCell;
  });
  while (cells.length > 0 && cells[cells.length - 1] === null) cells.pop();
  return cells;
}

export function parseNumber(value: unknown) {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number") return Number.isFinite(value) ? value : Number.NaN;

  let text = String(value).trim();
  if (!text) return 0;
  const negativeByParentheses = /^\(.*\)$/.test(text);
  text = text.replace(/[()]/g, "").replace(/\s/g, "").replace(/[^0-9,.-]/g, "");
  if (!text || text === "-" || text === "." || text === ",") return Number.NaN;

  const commaIndex = text.lastIndexOf(",");
  const dotIndex = text.lastIndexOf(".");
  if (commaIndex >= 0 && dotIndex >= 0) {
    const decimalSeparator = commaIndex > dotIndex ? "," : ".";
    const thousandsSeparator = decimalSeparator === "," ? "." : ",";
    text = text.split(thousandsSeparator).join("");
    if (decimalSeparator === ",") text = text.replace(",", ".");
  } else if (commaIndex >= 0) {
    text = /^-?\d{1,3}(,\d{3})+$/.test(text) ? text.replace(/,/g, "") : text.replace(",", ".");
  } else if (dotIndex >= 0 && /^-?\d{1,3}(\.\d{3})+$/.test(text)) {
    text = text.replace(/\./g, "");
  }

  const numberValue = Number(text);
  if (!Number.isFinite(numberValue)) return Number.NaN;
  return negativeByParentheses ? -Math.abs(numberValue) : numberValue;
}

function parseInteger(value: unknown) {
  const numberValue = parseNumber(value);
  return Number.isFinite(numberValue) && Number.isInteger(numberValue) ? numberValue : Number.NaN;
}

function coerceValue(field: ImportFieldDefinition, value: unknown) {
  if (value === null || value === undefined || value === "") {
    return field.required ? { value: null, error: `${field.label} là bắt buộc` } : { value: null };
  }

  if (field.type === "text") return { value: String(value).trim() };

  if (field.type === "number") {
    const parsed = parseNumber(value);
    return Number.isFinite(parsed)
      ? { value: parsed }
      : { value: null, error: `${field.label} phải là số` };
  }

  if (field.type === "integer") {
    const parsed = parseInteger(value);
    return Number.isFinite(parsed)
      ? { value: parsed }
      : { value: null, error: `${field.label} phải là số nguyên` };
  }

  if (field.type === "time") {
    if (value === null || value === undefined || String(value).trim() === "") return { value: null };
    const time = parseImportTime(value);
    return time === null ? { value: null, error: `${field.label} không đọc được giờ (ví dụ 15:30)` } : { value: time };
  }

  if (field.type === "hour") {
    if (value === null || value === undefined || String(value).trim() === "") return { value: null };
    const hour = parseImportHour(value);
    return hour === null ? { value: null, error: `${field.label} không đọc được giờ (ví dụ 10:23)` } : { value: hour };
  }

  const parsed = parseImportDate(value);
  return parsed ? { value: parsed } : { value: null, error: `${field.label} không đúng định dạng ngày hợp lệ` };
}

function headerMatchesCandidate(header: string, candidate: string) {
  const normalizedHeader = normalizeHeader(header);
  const normalizedCandidate = normalizeHeader(candidate);
  if (!normalizedHeader || !normalizedCandidate) return false;
  return normalizedHeader === normalizedCandidate || normalizedHeader.startsWith(`${normalizedCandidate} `);
}

export function autoMapHeaders(headers: string[], template: ImportTemplateDefinition) {
  const mapping: Record<string, string> = {};
  const fields = template.fields.filter((field) => !field.hiddenFromMapping);
  // Duyệt theo thứ tự tên trong template chứ không theo thứ tự cột trong file, và xét trùng
  // khít trước khi xét trùng phần đầu. File POS có cả "Thành tiền", "Tổng tiền" lẫn
  // "Tổng tiền (không bao gồm VAT)", nếu để thứ tự cột quyết định thì lấy nhầm cột.
  //
  // Vòng 1 xét trùng khít cho MỌI trường trước; vòng 2 (trùng phần đầu) chỉ còn được lấy cột
  // chưa có trường nào nhận khít. Trước đây mỗi trường tự chạy cả hai vòng nên "Mã mặt hàng"
  // (alias "ma hang") vớ luôn cột "Mã hàng thuế" đứng trước cột "Mã hàng hóa" -> hai trường
  // cùng một cột, ô mã thuế trống thành lỗi "Mã mặt hàng là bắt buộc" (khách 23/11/2026).
  const exactClaimed = new Set<string>();
  for (const field of fields) {
    const exactCandidates = [field.label, field.field, ...field.aliases, ...(field.exactAliases || [])];
    const matched = exactCandidates.reduce<string | undefined>(
      (found, candidate) => found || headers.find((header) => normalizeHeader(header) === normalizeHeader(candidate)),
      undefined,
    );
    if (matched) {
      mapping[field.field] = matched;
      exactClaimed.add(matched);
    }
  }
  for (const field of fields) {
    if (mapping[field.field]) continue;
    const candidates = [field.label, field.field, ...field.aliases];
    const matched = candidates.reduce<string | undefined>(
      (found, candidate) => found || headers.find((header) => !exactClaimed.has(header) && headerMatchesCandidate(header, candidate)),
      undefined,
    );
    if (matched) mapping[field.field] = matched;
  }
  return mapping;
}

/**
 * Gộp các dòng chi tiết thành một dòng cho mỗi tổ hợp chiều nghiệp vụ, cộng dồn các cột số.
 *
 * File xuất từ máy bán hàng để mỗi món một dòng, trong khi kế toán chỉ cần doanh thu theo ngày
 * và theo phương thức thanh toán. Gộp ngay lúc đọc file giúp khách không phải sửa file tay.
 */
function aggregateParsedRows(rows: ParsedImportRow[], config: { by: string[]; sum: string[] }) {
  const groups = new Map<string, ParsedImportRow>();
  for (const row of rows) {
    const lines = sourceLinesOf(row);
    const key = config.by
      .map((field) => {
        const value = row.values[field];
        return value instanceof Date ? value.toISOString() : String(value ?? "").trim().toUpperCase();
      })
      .join("|");
    const current = groups.get(key);
    if (!current) {
      const merged: ParsedImportRow & WithSourceLines = { ...row, values: { ...row.values }, rawValues: { ...row.rawValues }, errors: [...row.errors] };
      if (lines.length > 0) merged[SOURCE_LINES] = [...lines];
      groups.set(key, merged);
      continue;
    }
    if (lines.length > 0) {
      const target = current as ParsedImportRow & WithSourceLines;
      target[SOURCE_LINES] = [...(target[SOURCE_LINES] || []), ...lines];
    }
    for (const field of config.sum) {
      current.values[field] = Number(current.values[field] || 0) + Number(row.values[field] || 0);
    }
    for (const message of row.errors) {
      if (!current.errors.includes(message)) current.errors.push(message);
    }
  }
  return [...groups.values()];
}

function readWorkbook(buffer: ArrayBuffer): SheetRows[] {
  // Giữ ngày Excel ở dạng serial để SSF.parse_date_code xử lý theo lịch Excel.
  // cellDates=true có thể dịch lùi một ngày theo timezone máy chủ (UTC vs Asia/Saigon).
  // cellNF: giữ mã định dạng ô (z) để lưu dòng gốc file doanh thu đúng hiển thị ngày giờ.
  const workbook = XLSX.read(buffer, { type: "array", cellDates: false, cellNF: true });
  return workbook.SheetNames.map((name) => ({
    name,
    sheet: workbook.Sheets[name],
    origin: (() => {
      const ref = workbook.Sheets[name]["!ref"];
      return ref ? XLSX.utils.decode_range(ref).s : { r: 0, c: 0 };
    })(),
    rows: XLSX.utils.sheet_to_json<Array<string | number | boolean | Date | null>>(workbook.Sheets[name], {
      header: 1,
      raw: true,
      defval: "",
    }),
  }));
}

function rowContainsMarker(row: Array<unknown>, markers: string[]) {
  const normalizedMarkers = markers.map(normalizeHeader);
  return row.some((cell) => {
    const value = normalizeHeader(String(cell || ""));
    return normalizedMarkers.some((marker) => value === marker || value.startsWith(`${marker} `));
  });
}

function orderedSheets(sheets: SheetRows[], template: ImportTemplateDefinition) {
  const preferred = (template.preferredSheetNames || []).map(normalizeHeader);
  return [...sheets].sort((left, right) => {
    const leftIndex = preferred.indexOf(normalizeHeader(left.name));
    const rightIndex = preferred.indexOf(normalizeHeader(right.name));
    if (leftIndex >= 0 && rightIndex < 0) return -1;
    if (rightIndex >= 0 && leftIndex < 0) return 1;
    if (leftIndex >= 0 && rightIndex >= 0) return leftIndex - rightIndex;
    return 0;
  });
}

function findHeaderCandidate(sheets: SheetRows[], template: ImportTemplateDefinition) {
  const candidates: Array<{
    sheet: SheetRows;
    headerIndex: number;
    stopIndex: number;
    mapping: Record<string, string>;
    requiredMatches: number;
    totalMatches: number;
  }> = [];
  const preferredNames = (template.preferredSheetNames || []).map(normalizeHeader);

  for (const sheet of orderedSheets(sheets, template)) {
    const preferredSheet = preferredNames.includes(normalizeHeader(sheet.name));
    let startIndex = 0;
    let stopIndex = sheet.rows.length;
    if (template.sectionMarkers?.length) {
      const markerIndex = sheet.rows.findIndex((row) => rowContainsMarker(row, template.sectionMarkers || []));
      if (markerIndex >= 0) startIndex = markerIndex + 1;
      else if (!preferredSheet) continue;
    }
    if (template.stopSectionMarkers?.length) {
      const relativeStop = sheet.rows
        .slice(startIndex)
        .findIndex((row) => rowContainsMarker(row, template.stopSectionMarkers || []));
      if (relativeStop >= 0) stopIndex = startIndex + relativeStop;
    }

    const searchEnd = Math.min(stopIndex, startIndex + 40);
    for (let index = startIndex; index < searchEnd; index += 1) {
      const headers = sheet.rows[index].map((cell) => String(cell || "").trim());
      const mapping = autoMapHeaders(headers, template);
      const requiredMatches = template.fields.filter(
        (field) => field.required && (mapping[field.field] || template.defaultValues?.[field.field] !== undefined),
      ).length;
      candidates.push({
        sheet,
        headerIndex: index,
        stopIndex,
        mapping,
        requiredMatches,
        totalMatches: Object.keys(mapping).length,
      });
    }
  }

  return candidates.sort((left, right) => {
    if (right.requiredMatches !== left.requiredMatches) return right.requiredMatches - left.requiredMatches;
    return right.totalMatches - left.totalMatches;
  })[0];
}

export async function parseImportFile(
  file: File,
  template: ImportTemplateDefinition,
  options: ParseImportOptions = {},
): Promise<ParsedImportResult> {
  const sheets = readWorkbook(await file.arrayBuffer());
  if (sheets.length === 0) throw new Error("File không có sheet dữ liệu");

  const candidate = findHeaderCandidate(sheets, template);
  if (!candidate || candidate.totalMatches === 0) {
    throw new Error("Không tìm thấy dòng header phù hợp với profile import đã chọn");
  }

  const headers = candidate.sheet.rows[candidate.headerIndex].map((cell) => String(cell || "").trim());
  const mapping = { ...candidate.mapping };
  for (const [field, header] of Object.entries(options.mapping || {})) {
    if (headers.includes(header)) mapping[field] = header;
    else delete mapping[field];
  }
  const defaults = { ...(template.defaultValues || {}), ...(options.defaultValues || {}) };
  const missingFields = template.fields.filter(
    (field) => (field.required || field.requiredColumn) && !mapping[field.field] && defaults[field.field] === undefined,
  );

  const parsedRows = candidate.sheet.rows
    .slice(candidate.headerIndex + 1, candidate.stopIndex)
    .map((row, relativeIndex) => ({ row, sourceIndex: candidate.headerIndex + 1 + relativeIndex }))
    .filter(({ row }) => row.some((cell) => String(cell || "").trim() !== ""))
    .filter(({ row }) => !rowContainsMarker(row, [
      ...(template.sectionMarkers || []),
      ...(template.stopSectionMarkers || []),
    ]))
    .map(({ row, sourceIndex }) => {
      const source: Record<string, ImportCellValue> = {};
      headers.forEach((header, index) => {
        if (header) source[header] = (row[index] as ImportCellValue) ?? null;
      });

      const values: ParsedImportRow["values"] = {};
      const errors = missingFields.map((field) => `Không tìm thấy cột ${field.label}`);
      for (const field of template.fields) {
        const header = mapping[field.field];
        const sourceValue = header ? source[header] : undefined;
        const rawValue = sourceValue === null || sourceValue === undefined || sourceValue === ""
          ? defaults[field.field]
          : sourceValue;
        const result = coerceValue(field, rawValue);
        values[field.field] = result.value ?? null;
        if (result.error) errors.push(result.error);
      }
      // Không có cột Giờ riêng: đọc giờ ngay trong ô ngày bán ("31/08/2026 10:23" hay serial Excel
      // có phần lẻ). Ô chỉ có ngày thì để trống — doanh thu cả ngày như trước.
      if (values.sale_hour === null && template.fields.some((field) => field.field === "sale_hour") && mapping.sale_date) {
        values.sale_hour = parseImportHour(source[mapping.sale_date]);
      }
      // Phút (khung 15 phút) của giờ bán — chia ca theo mốc phút (ASA Trưa từ 10:30). Đọc ở cột Giờ
      // riêng trước, không có thì ở ô ngày bán. Không có phút thì để trống, gộp theo giờ như cũ.
      if (template.fields.some((field) => field.field === "sale_hour")) {
        const hour = typeof values.sale_hour === "number" ? values.sale_hour : null;
        // Lưu ĐÚNG phút trên file (khách 23/11/2026: "lấy đúng giờ chị up lên, đừng đổi giờ");
        // 20–23/11 từng làm tròn xuống khung 15 phút nên file tải xuống lệch file đã up.
        values.sale_minute = (mapping.sale_hour ? parseImportMinuteSlot(source[mapping.sale_hour], hour, 1) : null)
          ?? (mapping.sale_date ? parseImportMinuteSlot(source[mapping.sale_date], hour, 1) : null);
      }
      // Phiếu kho: không có cột Giờ thì đọc giờ trong ô Ngày ("31/08/2026 15:30").
      if (values.transaction_time === null && template.fields.some((field) => field.field === "transaction_time") && mapping.transaction_date) {
        values.transaction_time = parseImportTime(source[mapping.transaction_date]);
      }

      const parsed: ParsedImportRow & WithSourceLines = {
        sheetName: candidate.sheet.name,
        rowNumber: sourceIndex + 1,
        rawValues: source,
        values,
        errors,
      };
      // Doanh thu POS: giữ nguyên dòng của file (mọi cột, đúng thứ tự) để xuất lại y như lúc nạp.
      if (template.importType === "REVENUE_POS") {
        parsed[SOURCE_LINES] = [{ rowNumber: sourceIndex + 1, cells: readSourceCells(candidate.sheet, sourceIndex, row) }];
      }
      return parsed;
    });

  // Số khách / số hoá đơn tính theo HOÁ ĐƠN: dồn về một dòng mỗi hoá đơn trước khi gộp món,
  // không thì hoá đơn 5 món ghi "4 khách" trên cả 5 dòng thành 20 khách.
  // Số hoá đơn lấy từ cột Số hoá đơn; file không có cột đó nhưng có Số khách thì cột Ghi chú chính là
  // số hoá đơn (file POS của ASA, khách chốt 23/11/2026: đếm theo Ngày + Ghi chú, lấy dòng đầu tiên).
  const billField = mapping.bill_code ? "bill_code" : mapping.guest_count && mapping.note ? "note" : "";
  const billSpread = billField ? spreadBillGuestCounts(parsedRows, billField) : parsedRows;
  const rows = template.aggregate ? aggregateParsedRows(billSpread, template.aggregate) : billSpread;

  return {
    sheetName: candidate.sheet.name,
    headerRowNumber: candidate.headerIndex + 1,
    headers,
    mapping,
    rows,
    totalRows: rows.length,
    validRows: rows.filter((row) => row.errors.length === 0).length,
    errorRows: rows.filter((row) => row.errors.length > 0).length,
  };
}

/**
 * Một dòng người dùng sửa tay trên popup xem trước: định danh theo sheet + số dòng của file,
 * giá trị gửi lên là chuỗi đúng như ô nhập (ngày dạng yyyy-mm-dd, số dạng chữ số).
 */
export type ImportRowEdit = {
  sheetName: string;
  rowNumber: number;
  values: Record<string, string>;
};

const rowEditKey = (sheetName: string, rowNumber: number) => `${sheetName}#${rowNumber}`;

/**
 * Áp các ô đã sửa lên kết quả đọc file. Server luôn đọc lại file gốc mỗi lần preview/commit
 * nên bản sửa phải đi kèm từng lần gọi; đây là chỗ ghép hai thứ lại rồi ép kiểu và chấm lỗi
 * lại cho riêng những dòng bị đụng. Dòng không sửa giữ nguyên, kể cả lỗi cũ.
 *
 * Với dòng bị sửa, lỗi được chấm lại từ đầu qua coerceValue cho toàn bộ cột: lỗi "Không tìm
 * thấy cột X" của file gốc biến mất nếu người dùng đã điền X tay, còn cột bắt buộc bị xoá
 * trắng thì báo "X là bắt buộc". Giá trị sửa cũng ghi vào rawValues để dấu vết import
 * (importRows.rawJson) cho thấy con số cuối cùng là do người nhập quyết định.
 */
export function applyImportRowEdits(
  result: ParsedImportResult,
  template: ImportTemplateDefinition,
  edits: ImportRowEdit[],
): ParsedImportResult {
  if (edits.length === 0) return result;
  const editsByRow = new Map(edits.map((edit) => [rowEditKey(edit.sheetName, edit.rowNumber), edit.values]));

  const rows = result.rows.map((row) => {
    const edited = editsByRow.get(rowEditKey(row.sheetName, row.rowNumber));
    if (!edited) return row;

    const values: ParsedImportRow["values"] = {};
    const rawValues = { ...row.rawValues };
    const errors: string[] = [];
    for (const field of template.fields) {
      const hasEdit = Object.prototype.hasOwnProperty.call(edited, field.field);
      const rawValue = hasEdit ? edited[field.field] : row.values[field.field];
      const coerced = coerceValue(field, rawValue);
      values[field.field] = coerced.value ?? null;
      if (coerced.error) errors.push(coerced.error);
      if (hasEdit) rawValues[result.mapping[field.field] || field.label] = edited[field.field];
    }
    return { ...row, values, rawValues, errors };
  });

  return {
    ...result,
    rows,
    totalRows: rows.length,
    validRows: rows.filter((row) => row.errors.length === 0).length,
    errorRows: rows.filter((row) => row.errors.length > 0).length,
  };
}
