import { NextResponse } from "next/server";
import { Prisma } from "@prisma/custom-client";
import * as XLSX from "xlsx";
import { requireMenuAccess, type ApiAuthResult } from "@/lib/api-auth";
import { allowedMenuTabs, canPerformMenuAction, type AppAction } from "@/lib/auth-demo";
import { prisma } from "@/lib/prisma";
import { apiError, businessError, cleanText } from "@/lib/phase3";
import { writeAuditLog } from "@/lib/audit-log";
import { LEGACY_BOOK_MAX_BYTES, legacyBranchScope } from "@/lib/legacy-books";
import { searchTerms } from "@/lib/legacy-books-search";
import { LEGACY_COLUMNS, matrixToRows, parseLegacyRows, usedEnd } from "@/lib/legacy-entries";

/**
 * API tab "Dữ liệu trước 08/2026" (họp khách 25/12/2026): dữ liệu thu chi cũ theo từng dòng, chỉ tra
 * cứu. Quyền: mở được tab legacy-entries của /reports; nạp file = Tạo mới, xoá lần nạp = Xoá.
 */
const menuHref = "/reports";
const TAB = "legacy-entries";
const PAGE = 200;
const INSERT_CHUNK = 1000;
const MAX_ROWS = 100_000;
const ERROR_PREVIEW = 50;

export const maxDuration = 300;

function errorResponse(error: unknown) {
  const { message, status } = apiError(error);
  return NextResponse.json({ error: message }, { status });
}

function requireTab(request: Request, action?: AppAction): ApiAuthResult {
  const auth = requireMenuAccess(request, menuHref);
  if (!auth.ok) return auth;
  const tabs = allowedMenuTabs(auth.session, menuHref);
  if (tabs && !tabs.includes(TAB)) {
    return { ok: false, response: NextResponse.json({ error: "Bạn không có quyền xem Dữ liệu trước 08/2026" }, { status: 403 }) };
  }
  if (action && !canPerformMenuAction(auth.session, menuHref, action)) {
    return { ok: false, response: NextResponse.json({ error: "Bạn không có quyền thao tác này" }, { status: 403 }) };
  }
  return auth;
}

function templateResponse() {
  const sample = ["15/07/2025", "PC-001", "Chi", "Mã hoặc tên cửa hàng", "NCC mẫu", "Dòng ví dụ, xoá trước khi nạp", "Nguyên liệu", "Bếp", "Tiền mặt", "", 1500000, ""];
  const sheet = XLSX.utils.aoa_to_sheet([LEGACY_COLUMNS.map((column) => column.label), sample]);
  sheet["!cols"] = LEGACY_COLUMNS.map((column) => ({ wch: column.key === "description" ? 40 : 18 }));
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Du lieu cu");
  return new Response(new Uint8Array(XLSX.write(workbook, { type: "buffer", bookType: "xlsx" })), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": 'attachment; filename="mau_du_lieu_truoc_08_2026.xlsx"',
    },
  });
}

const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));

export async function GET(request: Request) {
  const auth = requireTab(request);
  if (!auth.ok) return auth.response;
  try {
    const params = new URL(request.url).searchParams;
    const allowed = legacyBranchScope(auth.session.allowedBranches);
    if (params.get("view") === "template") return templateResponse();
    if (params.get("view") === "batches") {
      const batches = await prisma.legacyEntryBatch.findMany({
        where: allowed ? { entries: { some: { branchCode: { in: allowed } } } } : {},
        orderBy: { createdAt: "desc" },
      });
      if (!allowed) return NextResponse.json({ batches });
      // File chung nhiều cửa hàng: người bị giới hạn chỉ thấy số dòng và tổng tiền phần của mình.
      const own = await prisma.legacyEntry.groupBy({ by: ["batchId"], where: { branchCode: { in: allowed } }, _count: true, _sum: { amountIn: true, amountOut: true } });
      const ownOf = new Map(own.map((row) => [row.batchId, row]));
      return NextResponse.json({ batches: batches.map((batch) => ({ ...batch, rowCount: ownOf.get(batch.id)?._count ?? 0, totalIn: ownOf.get(batch.id)?._sum.amountIn ?? 0, totalOut: ownOf.get(batch.id)?._sum.amountOut ?? 0 })) });
    }

    const terms = searchTerms(cleanText(params.get("q")));
    const conditions: Prisma.Sql[] = [Prisma.sql`TRUE`, ...terms.map((term) => Prisma.sql`"searchText" LIKE ${`%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`}`)];
    if (allowed) conditions.push(allowed.length > 0 ? Prisma.sql`"branchCode" IN (${Prisma.join(allowed)})` : Prisma.sql`FALSE`);
    const branchCode = cleanText(params.get("branchCode")).toUpperCase();
    if (branchCode && branchCode !== "ALL") conditions.push(Prisma.sql`"branchCode" = ${branchCode}`);
    const entryType = cleanText(params.get("entryType"));
    if (entryType === "RECEIPT" || entryType === "PAYMENT") conditions.push(Prisma.sql`"entryType" = ${entryType}`);
    const from = cleanText(params.get("from"));
    const to = cleanText(params.get("to"));
    if (isDate(from)) conditions.push(Prisma.sql`"entryDate" >= ${from}::date`);
    if (isDate(to)) conditions.push(Prisma.sql`"entryDate" <= ${to}::date`);
    const where = Prisma.join(conditions, " AND ");
    const offset = Math.max(0, Math.floor(Number(params.get("offset")) || 0));
    const [rows, totals] = await Promise.all([
      prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        SELECT "id", to_char("entryDate", 'YYYY-MM-DD') AS "entryDate", "docNo", "entryType", "branchCode", "partnerName", "description",
               "categoryName", "departmentName", "moneySource", "amountIn", "amountOut", "note"
        FROM "LegacyEntry" WHERE ${where}
        ORDER BY "LegacyEntry"."entryDate" DESC, "batchId", "rowNo" LIMIT ${PAGE} OFFSET ${offset}`),
      prisma.$queryRaw<Array<{ count: number; amountIn: number; amountOut: number }>>(Prisma.sql`
        SELECT COUNT(*)::int AS "count", COALESCE(SUM("amountIn"), 0)::float8 AS "amountIn", COALESCE(SUM("amountOut"), 0)::float8 AS "amountOut"
        FROM "LegacyEntry" WHERE ${where}`),
    ]);
    return NextResponse.json({ rows, ...totals[0], hasMore: offset + rows.length < totals[0].count });
  } catch (error) {
    return errorResponse(error);
  }
}

/** Nạp một file. Có dòng lỗi thì không lưu dòng nào, trả danh sách lỗi theo số dòng Excel. */
export async function POST(request: Request) {
  const auth = requireTab(request, "create");
  if (!auth.ok) return auth.response;
  try {
    const file = (await request.formData()).get("file");
    if (!(file instanceof File)) businessError("Chưa chọn file.");
    if (!/\.(xlsx|xlsm|xls)$/i.test(file.name)) businessError("Chỉ nhận file Excel (.xlsx, .xls, .xlsm).");
    if (file.size > LEGACY_BOOK_MAX_BYTES) businessError("File quá 25 MB, tách nhỏ rồi nạp từng phần.");
    const tooMany = `File có hơn ${MAX_ROWS.toLocaleString("vi-VN")} dòng, tách nhỏ rồi nạp từng phần.`;
    let matrix: unknown[][] = [];
    let lastRow = 0;
    try {
      const workbook = XLSX.read(Buffer.from(await file.arrayBuffer()), { type: "buffer", cellFormula: false, cellHTML: false });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const end = sheet ? usedEnd(sheet) : null;
      lastRow = end?.r ?? 0;
      // Đọc từ A1 để số dòng báo lỗi đúng bằng số dòng trên Excel.
      if (end && end.r <= MAX_ROWS) matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: "", blankrows: true, range: { s: { r: 0, c: 0 }, e: end } });
    } catch {
      businessError("Không đọc được file Excel này.");
    }
    if (lastRow > MAX_ROWS) businessError(tooMany);
    const { rows, missing } = matrixToRows(matrix);
    if (missing.length > 0) businessError(`Dòng đầu của file thiếu cột: ${missing.join(", ")}. Tải file mẫu rồi chép dữ liệu vào.`);
    if (rows.length === 0) businessError("File không có dòng dữ liệu nào.");

    const allowed = legacyBranchScope(auth.session.allowedBranches);
    const branches = (await prisma.masterDataItem.findMany({ where: { type: "BRANCH" }, select: { code: true, name: true } }))
      .filter((branch) => !allowed || allowed.includes(branch.code.toUpperCase()));
    const { entries, errors } = parseLegacyRows(rows, branches);
    if (errors.length > 0) {
      return NextResponse.json({ error: `Có ${errors.length} dòng lỗi nên chưa lưu dòng nào. Sửa trên Excel rồi nạp lại.`, errors: errors.slice(0, ERROR_PREVIEW), errorCount: errors.length }, { status: 400 });
    }
    const totalIn = entries.reduce((sum, row) => sum + row.amountIn, 0);
    const totalOut = entries.reduce((sum, row) => sum + row.amountOut, 0);
    const twin = await prisma.legacyEntryBatch.findFirst({ where: { rowCount: entries.length, totalIn, totalOut }, select: { fileName: true } });
    if (twin) businessError(`Dữ liệu này đã nạp rồi (file "${twin.fileName}", cùng số dòng và cùng tổng tiền). Muốn nạp lại thì xoá lần nạp cũ trước.`);

    const batch = await prisma.$transaction(async (tx) => {
      const created = await tx.legacyEntryBatch.create({ data: { fileName: file.name.slice(0, 255), rowCount: entries.length, totalIn, totalOut, uploadedBy: auth.session.name || null } });
      for (let index = 0; index < entries.length; index += INSERT_CHUNK) {
        await tx.legacyEntry.createMany({ data: entries.slice(index, index + INSERT_CHUNK).map((row) => ({ ...row, entryDate: new Date(`${row.entryDate}T00:00:00Z`), batchId: created.id })) });
      }
      return created;
    }, { timeout: 120_000 });
    await writeAuditLog({ session: auth.session, module: menuHref, action: "IMPORT_LEGACY_ENTRIES", entityType: "LegacyEntryBatch", entityId: batch.id, entityCode: batch.fileName, metadata: { rowCount: batch.rowCount, totalIn, totalOut } });
    return NextResponse.json(batch, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}

/** Xoá trọn một lần nạp. */
export async function DELETE(request: Request) {
  const auth = requireTab(request, "delete");
  if (!auth.ok) return auth.response;
  try {
    const id = cleanText(new URL(request.url).searchParams.get("id"));
    const allowed = legacyBranchScope(auth.session.allowedBranches);
    const batch = await prisma.legacyEntryBatch.findUnique({ where: { id } });
    if (!batch) businessError("Không tìm thấy lần nạp này.");
    if (allowed && (await prisma.legacyEntry.count({ where: { batchId: id, branchCode: { notIn: allowed } } })) > 0) {
      businessError("Lần nạp này có dữ liệu của cửa hàng khác nên bạn không xoá được.");
    }
    await prisma.legacyEntryBatch.delete({ where: { id } });
    await writeAuditLog({ session: auth.session, module: menuHref, action: "DELETE_LEGACY_ENTRIES", entityType: "LegacyEntryBatch", entityId: id, entityCode: batch.fileName, metadata: { rowCount: batch.rowCount, totalIn: batch.totalIn, totalOut: batch.totalOut } });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}
