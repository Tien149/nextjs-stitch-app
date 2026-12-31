import { controlDepartmentOrNull } from "@/lib/department-control";
import { NextResponse } from "next/server";
import { requireMenuAccess, requireMenuAction } from "@/lib/api-auth";
import { prisma, prismaRaw } from "@/lib/prisma";
import { assertBranchAccess, requestedBranch } from "@/lib/accounting";
import { buildAllocationSchedules, cleanText, isPeriodLocked, normalizePeriod, toDate, toNumber } from "@/lib/phase3";
import { writeAuditLog } from "@/lib/audit-log";
import { softDeleteRecord, SoftDeleteError } from "@/lib/soft-delete";
import { documentCodeSeries, nextSeqFromCodes } from "@/lib/voucher-code-generator";
import { stripDebtLineSuffix } from "@/lib/debt-group";
import { ADVANCE_SETTLEMENT_CODE_PREFIX, ADVANCE_SETTLEMENT_DEBT_TYPE, ADVANCE_SETTLEMENT_SOURCE, isAdvanceSettlementDebt } from "@/lib/employee-advance";
import { PROFIT_DISTRIBUTION_CODE_PREFIX, PROFIT_DISTRIBUTION_DEBT_TYPE, PROFIT_DISTRIBUTION_SOURCE, isProfitDistributionDebt } from "@/lib/profit-distribution";
import { normalizeAllocationMonths } from "@/lib/voucher-rules";
import { loadDebtOverview, parseDateRange } from "@/lib/debt-overview";
import { createDebtTransfer, deleteDebtTransfer, isDebtTransferDebt } from "@/lib/debt-transfer";
import { resolveDebtLineTax } from "@/lib/debt-vat";

const debtTypes = ["RECEIVABLE", "PAYABLE"];
const partnerGroups = ["EXTERNAL", "INTERNAL"];

export async function GET(request: Request) {
  try {
    const auth = requireMenuAccess(request, "/debts");
    if (!auth.ok) return auth.response;

    const { searchParams } = new URL(request.url);
    // In chứng từ công nợ (khách 13/11/2026): ?print=<mã phiếu> trả mọi dòng của phiếu.
    const printCode = searchParams.get("print")?.trim().toUpperCase();
    if (printCode) {
      try {
        return NextResponse.json(await loadDebtPrintDocument(printCode, auth.session));
      } catch (error) {
        return NextResponse.json({ error: error instanceof Error ? error.message : "Không tải được chứng từ" }, { status: 404 });
      }
    }
    const partnerCode = searchParams.get("partnerCode")?.trim();
    const branchCode = requestedBranch(auth.session, searchParams.get("branchCode")?.trim() || "ALL");
    const range = parseDateRange(searchParams.get("fromDate"), searchParams.get("toDate"));

    const overview = await loadDebtOverview({ branchCode, range, partnerCode });
    if (overview.kind === "ledger") {
      const { kind: _kind, ...ledger } = overview;
      void _kind;
      return NextResponse.json(ledger);
    }
    return NextResponse.json(overview.rows);
  } catch (error) {
    console.error("Error fetching debts:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

/**
 * Chứng từ công nợ để in: mọi dòng cùng mã phiếu (CNPT-202611-0007 và /1, /2...) + tên hạng mục
 * P&L. Dòng thuộc cửa hàng không được xem thì chặn cả phiếu.
 */
async function loadDebtPrintDocument(code: string, session: Parameters<typeof assertBranchAccess>[0]) {
  const groupCode = stripDebtLineSuffix(code);
  const records = await prisma.debtRecord.findMany({
    where: { OR: [{ code: groupCode }, { code: { startsWith: `${groupCode}/` } }] },
    orderBy: { code: "asc" },
  });
  if (records.length === 0) throw new Error(`Không tìm thấy công nợ ${code}`);
  for (const record of records) assertBranchAccess(session, record.branchCode);
  const pnlCodes = [...new Set(records.flatMap((row) => [row.pnlItemCode, row.pnlGroupCode]).filter((value): value is string => Boolean(value)))];
  const pnlNames = pnlCodes.length
    ? Object.fromEntries((await prisma.masterDataItem.findMany({
        where: { type: { in: ["PNL_ITEM", "PNL_GROUP"] }, code: { in: pnlCodes } },
        select: { code: true, name: true },
      })).map((row) => [row.code, row.name]))
    : {};
  return { groupCode, records, pnlNames };
}

/**
 * Một dòng chi tiết của phiếu công nợ: một số tiền + một mã phân loại P&L.
 * Phải trả khai tới HẠNG MỤC chi phí (`pnlItemCode`); phải thu chỉ khai tới NHÓM hạng mục
 * (`pnlGroupCode`) vì khoản thu về không thuộc một hạng mục chi phí nào.
 */
type DebtLineInput = {
  pnlItemCode: string | null; pnlGroupCode: string | null; departmentCode: string | null; amount: number; note: string;
  /** Tách thuế GTGT (lib/debt-vat): `amount` = sau thuế; null = khai thẳng số sau thuế. */
  amountBeforeTax: number | null; vatRate: number | null; vatAmount: number | null; taxError?: string;
};

/**
 * Nhận `lines` (nhiều dòng) hoặc bộ `originalAmount` + `pnlItemCode` cũ (một dòng) — client cũ
 * và import vẫn gọi theo kiểu một dòng nên giữ tương thích.
 */
function parseDebtLines(body: Record<string, unknown>): DebtLineInput[] {
  if (Array.isArray(body.lines)) {
    return body.lines.map((line) => {
      const raw = (typeof line === "object" && line !== null ? line : {}) as Record<string, unknown>;
      const tax = resolveDebtLineTax({ amount: raw.amount, amountBeforeTax: raw.amountBeforeTax, vatRate: raw.vatRate, vatAmount: raw.vatAmount });
      return {
        pnlItemCode: cleanText(raw.pnlItemCode).toUpperCase() || null,
        pnlGroupCode: cleanText(raw.pnlGroupCode).toUpperCase() || null,
        departmentCode: controlDepartmentOrNull(raw.departmentCode),
        amount: tax.ok ? tax.amount : toNumber(raw.amount),
        note: cleanText(raw.note),
        amountBeforeTax: tax.ok ? tax.amountBeforeTax : null,
        vatRate: tax.ok ? tax.vatRate : null,
        vatAmount: tax.ok ? tax.vatAmount : null,
        ...(tax.ok ? {} : { taxError: tax.reason }),
      };
    });
  }
  return [{
    pnlItemCode: cleanText(body.pnlItemCode).toUpperCase() || null,
    pnlGroupCode: cleanText(body.pnlGroupCode).toUpperCase() || null,
    departmentCode: controlDepartmentOrNull(body.departmentCode),
    amount: toNumber(body.originalAmount),
    note: "",
    amountBeforeTax: null,
    vatRate: null,
    vatAmount: null,
  }];
}

/**
 * Tạo tay công nợ ngay trên màn Công nợ — khách khai các khoản phải trả NCC đã phát sinh
 * chi phí nhưng chưa thanh toán, kèm hạng mục P&L để biết chi phí thuộc đâu. Khoản PHẢI THU
 * khai tới nhóm hạng mục P&L thay vì hạng mục (khoản thu về không thuộc hạng mục chi phí nào).
 * Cũng dùng cho công nợ nội bộ (nhà hàng B phải trả nhà hàng A khoản chi hộ).
 *
 * Một phiếu có thể nhiều dòng (trích trước cuối tháng: cùng NCC, nhiều hạng mục P&L). Mỗi dòng
 * là một DebtRecord riêng để sổ nợ gạch và báo cáo P&L tách đúng hạng mục; các dòng dùng chung
 * mã phiếu cha `CNPT-YYYYMM-0007` và mang mã `CNPT-YYYYMM-0007/1`, `/2`... Phiếu một dòng giữ
 * mã phẳng như trước.
 */
export async function POST(request: Request) {
  try {
    const auth = requireMenuAction(request, "/debts", "create");
    if (!auth.ok) return auth.response;
    const body = await request.json();

    // Chuyển công nợ phải trả A → B, không qua thu chi (khách 23/10/2026, lib/debt-transfer.ts).
    if (cleanText(body.action) === "TRANSFER_PAYABLE") {
      const branchCode = cleanText(body.branchCode).toUpperCase();
      if (!branchCode || branchCode === "ALL") return NextResponse.json({ error: "Chọn cửa hàng của khoản công nợ." }, { status: 400 });
      try {
        assertBranchAccess(auth.session, branchCode);
      } catch (e) {
        return NextResponse.json({ error: e instanceof Error ? e.message : "Không có quyền chi nhánh" }, { status: 403 });
      }
      try {
        const result = await createDebtTransfer({
          branchCode,
          documentDate: toDate(body.documentDate, new Date()),
          fromPartnerCode: cleanText(body.fromPartnerCode).toUpperCase(),
          toPartnerCode: cleanText(body.toPartnerCode).toUpperCase(),
          amount: toNumber(body.amount),
          description: cleanText(body.description),
          dueDate: cleanText(body.dueDate) ? toDate(body.dueDate) : null,
        }, auth.session.name);
        await writeAuditLog({
          session: auth.session, module: "DEBTS", action: "TRANSFER_PAYABLE", entityType: "DebtTransfer", entityId: result.transfer.id, entityCode: result.transfer.code, branchCode,
          metadata: { from: result.transfer.fromPartnerCode, to: result.transfer.toPartnerCode, amount: result.transfer.amount, settled: result.settled, unmatched: result.unmatched },
        });
        return NextResponse.json({ code: result.transfer.code, settled: result.settled, unmatched: result.unmatched });
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (message.startsWith("BUSINESS:")) return NextResponse.json({ error: message.slice(9) }, { status: 400 });
        throw error;
      }
    }

    // Hoàn ứng nhân viên: khoản PHẢI TRẢ đặc biệt — chi phí cấn thẳng vào tạm ứng (Có 141), không
    // hạn trả, không phân bổ, không ai trả tiền cho nó (lib/employee-advance.ts).
    const isAdvanceSettlement = cleanText(body.debtType).toUpperCase() === ADVANCE_SETTLEMENT_DEBT_TYPE;
    // Chia lợi nhuận cho BOD: phải trả đối ứng Nợ 421, không phải chi phí (lib/profit-distribution.ts).
    const isProfitDistribution = cleanText(body.debtType).toUpperCase() === PROFIT_DISTRIBUTION_DEBT_TYPE;
    const debtType = isAdvanceSettlement || isProfitDistribution ? "PAYABLE" : cleanText(body.debtType).toUpperCase() || "PAYABLE";
    const partnerGroup = isAdvanceSettlement ? "EXTERNAL" : cleanText(body.partnerGroup).toUpperCase() || "EXTERNAL";
    const partnerCode = cleanText(body.partnerCode).toUpperCase();
    const branchCode = cleanText(body.branchCode).toUpperCase();
    const description = cleanText(body.description);
    const documentDate = toDate(body.documentDate, new Date());
    const dueDate = !isAdvanceSettlement && cleanText(body.dueDate) ? toDate(body.dueDate) : null;
    const categoryCode = cleanText(body.categoryCode).toUpperCase() || null;
    const lines = parseDebtLines(body);
    // Phân bổ theo kỳ: khoản phải trả là chi phí dùng cho nhiều kỳ (thuê mặt bằng trả sau cả
    // năm, bảo trì theo hợp đồng...). Chi phí không vào P&L một lần ở ngày chứng từ mà chia đều
    // theo lịch PB-<mã công nợ>, cùng cơ chế với phiếu chi trả trước.
    const allocationMonths = debtType === "PAYABLE" && !isAdvanceSettlement && !isProfitDistribution ? normalizeAllocationMonths(body.allocationMonths) : 0;
    const allocationStartPeriod = allocationMonths > 0 ? normalizePeriod(body.allocationStartPeriod) : "";

    if (!debtTypes.includes(debtType)) return NextResponse.json({ error: "Loại công nợ chỉ nhận RECEIVABLE hoặc PAYABLE" }, { status: 400 });
    if (!partnerGroups.includes(partnerGroup)) return NextResponse.json({ error: "Nhóm đối tác chỉ nhận EXTERNAL hoặc INTERNAL" }, { status: 400 });
    if (!partnerCode || !branchCode || !description) {
      return NextResponse.json({ error: "Thiếu đối tác, cửa hàng hoặc diễn giải" }, { status: 400 });
    }
    if (lines.length === 0) return NextResponse.json({ error: "Phiếu công nợ cần ít nhất một dòng hạng mục" }, { status: 400 });
    if (lines.length > 50) return NextResponse.json({ error: "Một phiếu công nợ tối đa 50 dòng" }, { status: 400 });
    const taxLine = lines.findIndex((line) => line.taxError);
    if (taxLine >= 0) {
      return NextResponse.json({ error: lines.length === 1 ? lines[taxLine].taxError : `Dòng ${taxLine + 1}: ${lines[taxLine].taxError}` }, { status: 400 });
    }
    const badLine = lines.findIndex((line) => !(line.amount > 0));
    if (badLine >= 0) {
      return NextResponse.json({ error: lines.length === 1 ? "Số tiền công nợ phải lớn hơn 0" : `Dòng ${badLine + 1}: số tiền phải lớn hơn 0` }, { status: 400 });
    }
    if (dueDate && dueDate < documentDate) return NextResponse.json({ error: "Hạn thanh toán không được trước ngày chứng từ" }, { status: 400 });
    if (allocationMonths > 0 && !allocationStartPeriod) {
      return NextResponse.json({ error: "Công nợ phân bổ theo kỳ phải khai kỳ bắt đầu phân bổ (YYYY-MM)" }, { status: 400 });
    }
    if (allocationMonths > 120) return NextResponse.json({ error: "Số kỳ phân bổ tối đa 120" }, { status: 400 });

    try {
      assertBranchAccess(auth.session, branchCode);
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : "Không có quyền chi nhánh" }, { status: 403 });
    }
    if (await isPeriodLocked(documentDate, branchCode)) {
      return NextResponse.json({ error: "Kỳ kế toán đã khóa, không thể ghi công nợ vào kỳ này" }, { status: 400 });
    }

    const partner = await prisma.masterDataItem.findFirst({
      where: { type: "PARTNER", code: partnerCode, status: "ACTIVE", deletedAt: null },
      select: { code: true, name: true },
    });
    if (!partner) return NextResponse.json({ error: `Đối tác [${partnerCode}] không tồn tại hoặc đã ngừng hoạt động` }, { status: 400 });
    // Phải thu chỉ khai tới nhóm hạng mục, phải trả chỉ khai tới hạng mục: bỏ mã của tầng
    // không dùng để đổi loại công nợ trên popup không để lại mã cũ của tầng kia.
    const isReceivable = debtType === "RECEIVABLE";
    const classifiedLines = lines.map((line) => ({
      ...line,
      pnlItemCode: isReceivable || isProfitDistribution ? null : line.pnlItemCode,
      pnlGroupCode: isReceivable ? line.pnlGroupCode : null,
      departmentCode: isReceivable || isProfitDistribution || !line.pnlItemCode ? null : line.departmentCode,
    }));
    const pnlCodes = Array.from(new Set(
      classifiedLines
        .map((line) => (isReceivable ? line.pnlGroupCode : line.pnlItemCode))
        .filter((code): code is string => Boolean(code)),
    ));
    if (pnlCodes.length > 0) {
      const pnlType = isReceivable ? "PNL_GROUP" : "PNL_ITEM";
      const pnlLabel = isReceivable ? "Nhóm hạng mục P&L" : "Hạng mục P&L";
      const pnlRecords = await prisma.masterDataItem.findMany({
        where: { type: pnlType, code: { in: pnlCodes }, status: "ACTIVE", deletedAt: null },
        select: { code: true, group: true },
      });
      const known = new Set(pnlRecords.map((item) => item.code));
      const missing = pnlCodes.find((code) => !known.has(code));
      if (missing) return NextResponse.json({ error: `${pnlLabel} [${missing}] không tồn tại hoặc đã ngừng hoạt động` }, { status: 400 });
      // Tiền mua tài sản đi đường khấu hao ở màn Tài sản, không phân bổ qua 242.
      const capex = allocationMonths > 0 && pnlRecords.find((item) => (item.group || "").toUpperCase() === "CAPEX");
      if (capex) return NextResponse.json({ error: `Hạng mục [${capex.code}] thuộc CAPEX — tài sản khấu hao ở màn Tài sản, không phân bổ trên công nợ.` }, { status: 400 });
    }

    // Mã tuần tự theo loại + tháng chứng từ, lấy MAX + 1 chứ không COUNT: công nợ bị xoá cứng
    // ở vài luồng (xoá phiếu phân bổ, rollback import) nên COUNT tụt và cấp trúng mã đang sống.
    // Vẫn giữ retry cho trường hợp hai người tạo cùng lúc lấy trúng một số. Phiếu nhiều dòng
    // cấp MỘT số phiếu rồi gắn "/1", "/2"... và ghi cả cụm trong một transaction.
    const debtPrefix = isAdvanceSettlement ? ADVANCE_SETTLEMENT_CODE_PREFIX : isProfitDistribution ? PROFIT_DISTRIBUTION_CODE_PREFIX : debtType === "PAYABLE" ? "CNPT" : "CNTHU";
    const { head: prefix, format: formatDebtCode } = documentCodeSeries({
      prefix: debtPrefix, date: documentDate, branchCode, legacyHead: `${debtPrefix}-${documentDate.toISOString().slice(0, 7).replace("-", "")}-`,
    });
    const multiLine = lines.length > 1;
    let created: Awaited<ReturnType<typeof prisma.debtRecord.create>>[] | null = null;
    let groupCode = "";
    for (let attempt = 0; attempt < 5 && !created; attempt += 1) {
      // `deletedAt: undefined` tắt bộ lọc "còn sống" của client (lib/prisma.ts) để MAX tính cả mã
      // đang nằm trong Thùng rác: mã unique vẫn bị chiếm, cấp lại sẽ đâm P2002 và phục hồi từ
      // Thùng rác cũng không được.
      const issuedCodes = await prisma.debtRecord.findMany({
        where: { code: { startsWith: prefix }, deletedAt: undefined },
        select: { code: true },
      });
      const issued = issuedCodes.map((row) => stripDebtLineSuffix(row.code));
      groupCode = formatDebtCode(nextSeqFromCodes(issued, prefix) + attempt);
      try {
        created = await prisma.$transaction(async (tx) => {
          const records = [];
          for (const [index, line] of classifiedLines.entries()) {
            const record = await tx.debtRecord.create({
              data: {
                code: multiLine ? `${groupCode}/${index + 1}` : groupCode,
                debtType,
                partnerGroup,
                partnerCode: partner.code,
                partnerName: partner.name,
                branchCode,
                documentDate,
                dueDate,
                categoryCode,
                pnlItemCode: line.pnlItemCode,
                departmentCode: line.departmentCode,
                pnlGroupCode: line.pnlGroupCode,
                originalAmount: line.amount,
                outstandingAmount: line.amount,
                amountBeforeTax: line.amountBeforeTax,
                vatRate: line.vatRate,
                vatAmount: line.vatAmount,
                // Diễn giải dòng = diễn giải chung + hạng mục/ghi chú riêng để nhìn trên sổ nợ
                // và trên phiếu chi vẫn biết dòng này là khoản gì.
                description: multiLine ? [description, [line.pnlItemCode || line.pnlGroupCode, line.note].filter(Boolean).join(" ")].filter(Boolean).join(" · ") : description,
                sourceType: isAdvanceSettlement ? ADVANCE_SETTLEMENT_SOURCE : isProfitDistribution ? PROFIT_DISTRIBUTION_SOURCE : "MANUAL",
                allocationMonths: allocationMonths || null,
                allocationStartPeriod: allocationStartPeriod || null,
                // Khai tay = chi phí phát sinh trong kỳ, ghi sổ ngay (số dư đầu kỳ đi đường
                // import và mặc định không ghi chi phí — xem lib/accounting.ts). Khoản có lịch
                // phân bổ thì chi phí đi theo lịch; bật cờ nữa là tính chi phí hai lần.
                // Chia lợi nhuận không phải chi phí: bút toán riêng Nợ 421 / Có 331 (lib/accounting.ts).
                recognizeExpense: debtType === "PAYABLE" && allocationMonths === 0 && !isProfitDistribution,
                status: "OPEN",
              },
            });
            records.push(record);
            if (allocationMonths > 0) {
              // Mỗi dòng hạng mục một lịch riêng để từng kỳ phân bổ đứng đúng dòng P&L.
              await tx.accrual.create({
                data: {
                  code: `PB-${record.code}`,
                  name: record.description,
                  branchCode,
                  categoryCode: categoryCode || "OPEX",
                  pnlItemCode: record.pnlItemCode,
                  departmentCode: record.departmentCode,
                  totalAmount: record.originalAmount,
                  actualAmount: record.originalAmount,
                  startPeriod: allocationStartPeriod,
                  numberOfPeriods: allocationMonths,
                  note: `Tạo từ công nợ ${record.code}`,
                  // Vế Có của bút toán phân bổ hàng kỳ là 242: lúc ghi sổ công nợ đã treo
                  // Nợ 242 / Có 331 (lib/accounting.ts), mỗi kỳ rút dần 242 vào chi phí.
                  sourceType: "DEBT",
                  sourceId: record.id,
                  createdBy: auth.session.name,
                  schedules: { create: buildAllocationSchedules(allocationStartPeriod, record.originalAmount, allocationMonths) },
                },
              });
            }
          }
          return records;
        });
      } catch (error) {
        const isUnique = typeof error === "object" && error !== null && (error as { code?: string }).code === "P2002";
        if (!isUnique) throw error;
      }
    }
    if (!created) return NextResponse.json({ error: "Không cấp được mã công nợ, vui lòng thử lại" }, { status: 409 });

    const totalAmount = lines.reduce((sum, line) => sum + line.amount, 0);
    for (const record of created) {
      await writeAuditLog({
        session: auth.session,
        module: "DEBTS",
        action: "CREATE",
        entityType: "DebtRecord",
        entityId: record.id,
        entityCode: record.code,
        branchCode,
        metadata: {
          debtType,
          ...(isAdvanceSettlement ? { advanceSettlement: true } : {}),
          partnerCode: partner.code,
          originalAmount: record.originalAmount,
          pnlItemCode: record.pnlItemCode,
          pnlGroupCode: record.pnlGroupCode,
          ...(multiLine ? { groupCode, lineCount: created.length, groupTotal: totalAmount } : {}),
        },
      });
    }
    // Client cũ đọc `code` của bản ghi trả về; phiếu nhiều dòng trả mã phiếu cha kèm các dòng.
    return NextResponse.json({ ...created[0], code: groupCode, lineCount: created.length, totalAmount, lines: created }, { status: 201 });
  } catch (error) {
    console.error("Error creating debt record:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    const body = await request.json();
    const action = cleanText(body.action) || "UPDATE";
    const auth = requireMenuAction(request, "/debts", "edit");
    if (!auth.ok) return auth.response;

    const id = cleanText(body.id);
    if (!id) return NextResponse.json({ error: "Thiếu ID công nợ" }, { status: 400 });
    if (action !== "UPDATE") {
      return NextResponse.json({ error: "Thao tác không hỗ trợ" }, { status: 400 });
    }

    const current = await prisma.debtRecord.findUnique({ where: { id } });
    if (!current) return NextResponse.json({ error: "Không tìm thấy khoản công nợ" }, { status: 404 });

    try {
      assertBranchAccess(auth.session, current.branchCode);
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : "Không có quyền chi nhánh" }, { status: 403 });
    }

    // Công nợ do phiếu phân bổ chi phí sinh ra đi kèm bút toán P&L ở hai nhà hàng. Sửa riêng
    // khoản này sẽ làm công nợ lệch bút toán — phải sửa/xoá chính phiếu phân bổ.
    if (current.sourceType === "COST_REALLOCATION") {
      return NextResponse.json(
        { error: "Công nợ nội bộ này do phiếu phân bổ chi phí sinh ra. Hãy xoá phiếu ở màn Chia sẻ chi phí nội bộ để hoàn tác đồng bộ cả bút toán." },
        { status: 400 },
      );
    }
    // Tương tự với phiếu điều tiền liên nhà hàng: công nợ nội bộ là mặt sau của chính phiếu.
    if (current.sourceType === "MONEY_TRANSFER") {
      return NextResponse.json(
        { error: "Công nợ nội bộ này do phiếu điều tiền liên nhà hàng sinh ra. Hãy xử lý ở màn Vận hành tài chính để bút toán và công nợ đi cùng nhau." },
        { status: 400 },
      );
    }
    if (isDebtTransferDebt(current.sourceType)) {
      return NextResponse.json({ error: `Khoản ${current.code} do phiếu chuyển công nợ sinh ra. Muốn sửa thì xoá phiếu chuyển rồi lập lại.` }, { status: 400 });
    }

    // Đã thanh toán một phần hay tất toán thì số liệu do phiếu thu/chi quyết định.
    const settlementCount = await prisma.debtSettlement.count({ where: { debtId: id } });
    if (settlementCount > 0 || current.outstandingAmount !== current.originalAmount) {
      return NextResponse.json(
        { error: "Khoản công nợ đã có phát sinh thanh toán, không thể sửa. Hãy điều chỉnh bằng phiếu thu/chi." },
        { status: 400 },
      );
    }
    if (current.status !== "OPEN") {
      return NextResponse.json({ error: "Khoản công nợ đã tất toán/đóng, không thể sửa" }, { status: 400 });
    }

    // Hoàn ứng luôn là vế phải trả cấn vào tạm ứng; đổi sang phải thu là đổi hẳn nghiệp vụ.
    const debtType = body.debtType === undefined || isAdvanceSettlementDebt(current.sourceType) || isProfitDistributionDebt(current.sourceType) ? current.debtType : cleanText(body.debtType);
    const partnerGroup = body.partnerGroup === undefined ? current.partnerGroup : cleanText(body.partnerGroup);
    const partnerCode = body.partnerCode === undefined ? current.partnerCode : cleanText(body.partnerCode);
    const partnerName = body.partnerName === undefined ? current.partnerName : cleanText(body.partnerName);
    const branchCode = body.branchCode === undefined ? current.branchCode : cleanText(body.branchCode);
    const description = body.description === undefined ? current.description : cleanText(body.description);
    const categoryCode = body.categoryCode === undefined ? current.categoryCode : cleanText(body.categoryCode) || null;
    // Hai tầng phân loại đi theo loại công nợ: phải trả khai HẠNG MỤC chi phí, phải thu khai
    // NHÓM hạng mục. Chuẩn hoá ngay ở đây để đổi loại công nợ không để sót mã của tầng cũ.
    const isReceivableDebt = debtType === "RECEIVABLE";
    const rawPnlItemCode = body.pnlItemCode === undefined ? current.pnlItemCode : cleanText(body.pnlItemCode).toUpperCase() || null;
    const rawPnlGroupCode = body.pnlGroupCode === undefined ? current.pnlGroupCode : cleanText(body.pnlGroupCode).toUpperCase() || null;
    const pnlItemCode = isReceivableDebt || isProfitDistributionDebt(current.sourceType) ? null : rawPnlItemCode;
    const pnlGroupCode = isReceivableDebt ? rawPnlGroupCode : null;
    const departmentCode = pnlItemCode ? controlDepartmentOrNull(body.departmentCode === undefined ? current.departmentCode : body.departmentCode) : null;
    // Khai trước thuế thì số sau thuế tính lại từ thuế (lib/debt-vat); sửa thẳng số tiền mà
    // không gửi phần thuế thì bỏ phần tách thuế cũ — nó không còn khớp số mới.
    const taxProvided = body.amountBeforeTax !== undefined;
    const tax = taxProvided
      ? resolveDebtLineTax({ amount: body.originalAmount, amountBeforeTax: body.amountBeforeTax, vatRate: body.vatRate, vatAmount: body.vatAmount })
      : null;
    if (tax && !tax.ok) return NextResponse.json({ error: tax.reason }, { status: 400 });
    const originalAmount = tax?.ok ? tax.amount : body.originalAmount === undefined ? current.originalAmount : toNumber(body.originalAmount);
    const taxFields = tax?.ok
      ? { amountBeforeTax: tax.amountBeforeTax, vatRate: tax.vatRate, vatAmount: tax.vatAmount }
      : originalAmount !== current.originalAmount ? { amountBeforeTax: null, vatRate: null, vatAmount: null } : {};
    const documentDate = body.documentDate === undefined ? current.documentDate : toDate(body.documentDate, current.documentDate);
    const dueDate = body.dueDate === undefined ? current.dueDate : body.dueDate ? toDate(body.dueDate, current.documentDate) : null;

    if (!debtTypes.includes(debtType)) {
      return NextResponse.json({ error: "Loại công nợ không hợp lệ" }, { status: 400 });
    }
    if (!partnerGroups.includes(partnerGroup)) {
      return NextResponse.json({ error: "Nhóm đối tượng công nợ không hợp lệ" }, { status: 400 });
    }
    if (!partnerCode || !partnerName || !branchCode || !description || originalAmount <= 0) {
      return NextResponse.json({ error: "Thiếu đối tác, chi nhánh, diễn giải hoặc số tiền không hợp lệ" }, { status: 400 });
    }
    if (dueDate && dueDate < documentDate) {
      return NextResponse.json({ error: "Hạn thanh toán không được trước ngày chứng từ" }, { status: 400 });
    }
    // Cùng luật với lúc tạo phiếu: không cho sửa sang một mã đã ngừng hoạt động, vì hạng mục
    // Ngừng không lên bảng P&L nữa và khoản công nợ sẽ rơi khỏi báo cáo mà không ai biết.
    const pnlCode = isReceivableDebt ? pnlGroupCode : pnlItemCode;
    if (pnlCode && pnlCode !== (isReceivableDebt ? current.pnlGroupCode : current.pnlItemCode)) {
      const pnlLabel = isReceivableDebt ? "Nhóm hạng mục P&L" : "Hạng mục P&L";
      const pnlRecord = await prisma.masterDataItem.findFirst({
        where: { type: isReceivableDebt ? "PNL_GROUP" : "PNL_ITEM", code: pnlCode, status: "ACTIVE", deletedAt: null },
        select: { code: true },
      });
      if (!pnlRecord) return NextResponse.json({ error: `${pnlLabel} [${pnlCode}] không tồn tại hoặc đã ngừng hoạt động` }, { status: 400 });
    }

    try {
      assertBranchAccess(auth.session, branchCode);
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : "Không có quyền chi nhánh" }, { status: 403 });
    }

    const [currentPeriodLocked, nextPeriodLocked] = await Promise.all([
      isPeriodLocked(current.documentDate, current.branchCode),
      isPeriodLocked(documentDate, branchCode),
    ]);
    if (currentPeriodLocked || nextPeriodLocked) {
      return NextResponse.json({ error: "Kỳ kế toán đã khóa, không thể sửa công nợ" }, { status: 400 });
    }

    // Khoản có lịch phân bổ: lịch đi theo số tiền, cửa hàng và hạng mục của khoản nợ. Chưa
    // ghi nhận kỳ nào thì dựng lại lịch; đã ghi nhận thì chỉ cho sửa những trường không đụng
    // tới số phân bổ.
    // Khoản import có lịch riêng sinh lúc nhập file (không mang sourceType DEBT) — không đụng.
    const isPayable = debtType === "PAYABLE";
    const manageAllocation = current.sourceType === "MANUAL";
    const allocationMonths = !manageAllocation ? current.allocationMonths || 0 : !isPayable ? 0 : body.allocationMonths === undefined
      ? (current.allocationMonths || 0) > 1 ? current.allocationMonths || 0 : 0
      : normalizeAllocationMonths(body.allocationMonths);
    const allocationStartPeriod = !manageAllocation ? current.allocationStartPeriod || "" : allocationMonths > 0
      ? normalizePeriod(body.allocationStartPeriod === undefined ? current.allocationStartPeriod : body.allocationStartPeriod)
      : "";
    if (manageAllocation && allocationMonths > 0 && !allocationStartPeriod) {
      return NextResponse.json({ error: "Công nợ phân bổ theo kỳ phải khai kỳ bắt đầu phân bổ (YYYY-MM)" }, { status: 400 });
    }
    if (manageAllocation && allocationMonths > 120) return NextResponse.json({ error: "Số kỳ phân bổ tối đa 120" }, { status: 400 });
    if (manageAllocation && allocationMonths > 0 && pnlItemCode) {
      const item = await prisma.masterDataItem.findFirst({ where: { type: "PNL_ITEM", code: pnlItemCode }, select: { group: true } });
      if ((item?.group || "").toUpperCase() === "CAPEX") {
        return NextResponse.json({ error: `Hạng mục [${pnlItemCode}] thuộc CAPEX — tài sản khấu hao ở màn Tài sản, không phân bổ trên công nợ.` }, { status: 400 });
      }
    }
    const existingAccrual = manageAllocation ? await findDebtAccrual(current) : null;
    const allocationChanged = manageAllocation && Boolean(existingAccrual) !== (allocationMonths > 0) || (existingAccrual && (
      existingAccrual.numberOfPeriods !== allocationMonths
      || existingAccrual.startPeriod !== allocationStartPeriod
      || existingAccrual.totalAmount !== originalAmount
      || existingAccrual.branchCode !== branchCode
      || (existingAccrual.pnlItemCode || null) !== (pnlItemCode || null)
      || (existingAccrual.categoryCode || null) !== (categoryCode || "OPEX")
    ));
    const postedPeriods = existingAccrual?.schedules.filter((row) => row.status !== "PLANNED").length || 0;
    if (allocationChanged && postedPeriods > 0) {
      return NextResponse.json(
        { error: `Lịch phân bổ ${existingAccrual?.code} đã ghi nhận ${postedPeriods} kỳ, không đổi được số tiền, cửa hàng, hạng mục hay số kỳ. Hãy bỏ ghi nhận các kỳ đó ở tab Trích trước & Phân bổ trước.` },
        { status: 400 },
      );
    }

    const debt = await prisma.$transaction(async (tx) => {
      const updated = await tx.debtRecord.update({
        where: { id },
        data: {
          debtType,
          partnerGroup,
          partnerCode,
          partnerName,
          branchCode,
          documentDate,
          dueDate,
          categoryCode,
          pnlItemCode,
          pnlGroupCode,
          departmentCode,
          originalAmount,
          // Chưa phát sinh thanh toán nên dư nợ luôn bằng số tiền gốc.
          outstandingAmount: originalAmount,
          ...taxFields,
          description,
          allocationMonths: allocationMonths || null,
          allocationStartPeriod: allocationStartPeriod || null,
          // Khai tay: ghi chi phí ngay, trừ khi đi theo lịch phân bổ. Khoản import giữ cờ cũ.
          ...(manageAllocation ? { recognizeExpense: isPayable && allocationMonths === 0 } : {}),
        },
      });
      if (allocationChanged) {
        // Lịch chưa ghi nhận kỳ nào (đã chặn ở trên): bỏ các kỳ cũ rồi dựng lại. `delete` trên
        // client này là xoá mềm và mã PB- vẫn bị giữ, nên dựng lại bằng upsert theo mã — upsert
        // cũng tự khôi phục lịch đã xoá mềm khi bật phân bổ lại.
        const code = `PB-${updated.code}`;
        const stale = await tx.accrual.findFirst({ where: { code, deletedAt: undefined }, select: { id: true } });
        if (stale) await tx.accrualSchedule.deleteMany({ where: { accrualId: stale.id } });
        if (allocationMonths > 0) {
          const fields = {
            name: updated.description,
            branchCode: updated.branchCode,
            categoryCode: updated.categoryCode || "OPEX",
            pnlItemCode: updated.pnlItemCode,
            departmentCode: updated.departmentCode,
            totalAmount: updated.originalAmount,
            actualAmount: updated.originalAmount,
            startPeriod: allocationStartPeriod,
            numberOfPeriods: allocationMonths,
            status: "ACTIVE",
            sourceType: "DEBT",
            sourceId: updated.id,
          };
          const accrual = await tx.accrual.upsert({
            where: { code },
            create: { code, ...fields, note: `Tạo từ công nợ ${updated.code}`, createdBy: auth.session.name },
            update: fields,
          });
          await tx.accrualSchedule.createMany({
            data: buildAllocationSchedules(allocationStartPeriod, updated.originalAmount, allocationMonths).map((row) => ({ ...row, accrualId: accrual.id })),
          });
        } else if (stale) {
          await tx.accrual.delete({ where: { id: stale.id } });
        }
      } else if (existingAccrual && existingAccrual.name !== updated.description) {
        await tx.accrual.update({ where: { id: existingAccrual.id }, data: { name: updated.description } });
      }
      // Chỉ chạy khi chính công nợ đổi bộ phận, để không ghi đè bộ phận đã chọn riêng ở tab Trích trước.
      // Đổi bộ phận không đụng số tiền từng kỳ nên lịch đã ghi nhận vẫn đổi được.
      if (!allocationChanged && existingAccrual && (current.departmentCode || null) !== departmentCode) {
        await tx.accrual.update({ where: { id: existingAccrual.id }, data: { departmentCode } });
      }
      return updated;
    });

    // Đổi loại công nợ hoặc nhóm P&L của khoản phải thu thì bút toán thu nhập khác cũ (131/711)
    // có thể không còn đúng — gỡ đi, lần Đồng bộ ghi sổ kế tiếp ghi lại theo phân loại mới.
    // Xoá CỨNG (prismaRaw): bút toán xoá mềm vẫn giữ khoá unique sourceType + sourceId, lần ghi
    // sổ sau không thấy nó (bị lọc) nên tạo mới và vỡ ràng buộc.
    if (current.debtType !== debtType || (current.pnlGroupCode || null) !== (pnlGroupCode || null)) {
      await prismaRaw.journalEntry.deleteMany({ where: { sourceType: "DEBT_RECEIVABLE", sourceId: debt.id } });
    }

    await writeAuditLog({
      session: auth.session,
      module: "DEBTS",
      action: "UPDATE",
      entityType: "DebtRecord",
      entityId: debt.id,
      entityCode: debt.code,
      branchCode: debt.branchCode,
      metadata: {
        before: { debtType: current.debtType, partnerGroup: current.partnerGroup, partnerCode: current.partnerCode, partnerName: current.partnerName, branchCode: current.branchCode, documentDate: current.documentDate, dueDate: current.dueDate, categoryCode: current.categoryCode, pnlItemCode: current.pnlItemCode, departmentCode: current.departmentCode, pnlGroupCode: current.pnlGroupCode, originalAmount: current.originalAmount, description: current.description },
        after: { debtType, partnerGroup, partnerCode, partnerName, branchCode, documentDate, dueDate, categoryCode, pnlItemCode, departmentCode, pnlGroupCode, originalAmount, description, allocationMonths: allocationMonths || null, allocationStartPeriod: allocationStartPeriod || null },
      },
    });

    return NextResponse.json(debt);
  } catch (error) {
    console.error("Error updating debt record:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

/** Lịch phân bổ PB-<mã công nợ> sinh kèm khoản phải trả khai tay có phân bổ theo kỳ. */
async function findDebtAccrual(debt: { id: string; code: string }) {
  return prisma.accrual.findFirst({
    where: { code: `PB-${debt.code}`, sourceType: "DEBT", sourceId: debt.id },
    include: { schedules: { select: { status: true } } },
  });
}

/** Lý do không xoá được một khoản công nợ tại màn Công nợ, hoặc null nếu xoá được. */
async function debtDeleteBlocker(current: { id: string; code: string; sourceType: string; status: string; originalAmount: number; outstandingAmount: number; documentDate: Date; branchCode: string }) {
  // Xoá riêng công nợ của phiếu phân bổ sẽ để lại bút toán P&L mồ côi ở hai nhà hàng.
  if (current.sourceType === "COST_REALLOCATION") {
    return "Công nợ nội bộ này do phiếu phân bổ chi phí sinh ra. Hãy xoá phiếu ở màn Chia sẻ chi phí nội bộ để hoàn tác đồng bộ cả bút toán.";
  }
  if (current.sourceType === "MONEY_TRANSFER") {
    return "Công nợ nội bộ này do phiếu điều tiền liên nhà hàng sinh ra. Hãy xử lý ở màn Vận hành tài chính để bút toán và công nợ đi cùng nhau.";
  }
  // Xoá riêng khoản nợ thì bút toán Nợ 211/242 – Có 331 của tài sản vẫn nằm trên sổ.
  if (current.sourceType === "ASSET") {
    return "Công nợ này do tài sản/CCDC sinh ra. Hãy xoá tài sản ở màn Tài sản, hoặc sửa tài sản sang \"Đã thanh toán\", để công nợ và bút toán đi cùng nhau.";
  }
  // Còn phiếu thu/chi đã đối trừ vào khoản này thì phải giữ lại để không mất dấu thanh toán.
  const settlementCount = await prisma.debtSettlement.count({ where: { debtId: current.id } });
  if (settlementCount > 0) return "Khoản công nợ đã được thanh toán bằng phiếu thu/chi, không thể xóa.";
  if (current.outstandingAmount !== current.originalAmount || current.status !== "OPEN") {
    return "Khoản công nợ đã phát sinh thanh toán hoặc đã tất toán, không thể xóa.";
  }
  if (await isPeriodLocked(current.documentDate, current.branchCode)) return "Kỳ kế toán đã khóa, không thể xóa công nợ";
  const accrual = await findDebtAccrual(current);
  const posted = accrual?.schedules.filter((row) => row.status !== "PLANNED").length || 0;
  if (posted > 0) return `Lịch phân bổ ${accrual?.code} đã ghi nhận ${posted} kỳ. Hãy bỏ ghi nhận các kỳ đó ở tab Trích trước & Phân bổ trước khi xoá công nợ.`;
  return null;
}

export async function DELETE(request: Request) {
  try {
    const auth = requireMenuAction(request, "/debts", "delete");
    if (!auth.ok) return auth.response;

    const { searchParams } = new URL(request.url);
    const id = cleanText(searchParams.get("id"));
    const groupCode = cleanText(searchParams.get("groupCode")).toUpperCase();
    const reason = cleanText(searchParams.get("reason")) || null;
    if (!id && !groupCode) return NextResponse.json({ error: "Thiếu ID công nợ" }, { status: 400 });

    // Xoá cả phiếu nhiều hạng mục = xoá mọi dòng `<mã phiếu>/n`; một dòng vướng thì không xoá dòng nào.
    const targets = id
      ? [await prisma.debtRecord.findUnique({ where: { id } })].filter((row): row is NonNullable<typeof row> => Boolean(row))
      : await prisma.debtRecord.findMany({ where: { code: { startsWith: `${groupCode}/` } }, orderBy: { code: "asc" } });
    if (targets.length === 0) return NextResponse.json({ error: id ? "Không tìm thấy khoản công nợ" : `Không tìm thấy dòng nào của phiếu ${groupCode}` }, { status: 404 });

    // Xoá khoản do phiếu chuyển công nợ sinh ra = xoá cả phiếu chuyển (trả lại nợ đối tác cũ).
    if (targets.length === 1 && isDebtTransferDebt(targets[0].sourceType) && targets[0].sourceId) {
      try {
        assertBranchAccess(auth.session, targets[0].branchCode);
        const transfer = await deleteDebtTransfer(targets[0].sourceId);
        await writeAuditLog({ session: auth.session, module: "DEBTS", action: "DELETE_DEBT_TRANSFER", entityType: "DebtTransfer", entityId: transfer.id, entityCode: transfer.code, branchCode: transfer.branchCode, metadata: { from: transfer.fromPartnerCode, to: transfer.toPartnerCode, amount: transfer.amount, reason } });
        return NextResponse.json({ ok: true, deleted: [transfer.code] });
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        return NextResponse.json({ error: message.replace(/^BUSINESS:/, "") || "Không xoá được phiếu chuyển công nợ" }, { status: 400 });
      }
    }

    for (const current of targets) {
      try {
        assertBranchAccess(auth.session, current.branchCode);
      } catch (e) {
        return NextResponse.json({ error: e instanceof Error ? e.message : "Không có quyền chi nhánh" }, { status: 403 });
      }
      const blocker = await debtDeleteBlocker(current);
      if (blocker) return NextResponse.json({ error: targets.length > 1 ? `${current.code}: ${blocker}` : blocker }, { status: 400 });
    }

    for (const current of targets) {
      await softDeleteRecord({ model: "DebtRecord", id: current.id, session: auth.session, reason });
      // Khoản phải trả khai tay đã ghi nhận chi phí (Nợ hạng mục / Có 331) khi đồng bộ ghi sổ.
      // Xoá khoản nợ mà để bút toán lại thì chi phí vẫn nằm trên P&L, không cách nào gỡ.
      // Phải thu nhóm Thu nhập khác cũng đã ghi Nợ 131 / Có 711 — gỡ theo, nếu không thu nhập
      // còn nằm trên P&L sau khi khoản nợ đã xoá.
      await prisma.journalEntry.deleteMany({ where: { sourceType: { in: ["DEBT_PAYABLE", "DEBT_RECEIVABLE", PROFIT_DISTRIBUTION_SOURCE] }, sourceId: current.id } });
      // Lịch phân bổ PB-<mã> (chưa ghi nhận kỳ nào — đã chặn ở trên) xoá mềm theo khoản nợ qua
      // cascade của Thùng rác (lib/soft-delete.ts), khôi phục cũng đi cùng nhau.
    }
    return NextResponse.json({ ok: true, deleted: targets.map((row) => row.code) });
  } catch (error) {
    if (error instanceof SoftDeleteError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Error deleting debt record:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
