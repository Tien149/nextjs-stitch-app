import { NextResponse } from "next/server";
import { requireMenuAccess, requireMenuAction } from "@/lib/api-auth";
import { prisma, prismaRaw, type RawTxClient } from "@/lib/prisma";
import { requestedBranch, assertBranchAccess } from "@/lib/accounting";
import { applyVoucherSideEffects, VoucherSideEffectError } from "@/lib/voucher-side-effects";
import { revertVoucherSideEffects, VoucherRevertError } from "@/lib/voucher-revert";
import { closedPeriodMessage, findClosedPeriod, isPeriodLocked } from "@/lib/phase3";
import { buildAuditLogData, writeAuditLog } from "@/lib/audit-log";
import { softDeleteRecord, SoftDeleteError } from "@/lib/soft-delete";
import { canEditPastVoucher, canPerformMenuAction, isCashierSubject, type DemoSession } from "@/lib/auth-demo";
import { moneySourceMatchesBranch, parseMoneySourceCodes } from "@/lib/money-sources";
import { ADVANCE_RECEIVABLE_ACTION, DEBT_COLLECTION_PURPOSE, PARTNER_COLLECTION_ACTION, PARTNER_COLLECTION_PURPOSE, isSameCalendarDay, normalizeAllocationMonths, normalizeCashflowCategoryType, normalizePaymentPurpose, normalizeReceiptPurpose, PREPAID_ALLOCATION_ACTION, isUndeclaredPartnerName, UNDECLARED_PARTNER_NAME, validatePaymentPurpose, validateReceiptPurpose, voucherPartnerRequirement, voucherEditWindowError } from "@/lib/voucher-rules";
import { completePendingReconciliation, ReconciliationSyncError, releasePendingReconciliation, reopenReconciliationForReview, syncReconciledBankStatement, type BankStatementSyncResult } from "@/lib/reconciliation-links";
import { moneySourceMatchesDocumentChannel, normalizeVoucherDocumentChannel } from "@/lib/voucher-channel";
import { depositCategoryDirection } from "@/lib/bank-statement-category";
import { resolvableCategoryCodes } from "@/lib/cashflow-categories";
import { orderByIds, parsePrintIds } from "@/lib/voucher-print-list";
import { controlDepartmentOrNull } from "@/lib/department-control";

/** Trạng thái không cho sửa/xoá vì chứng từ đã ghi sổ. */

class VoucherConflictError extends Error { }

/**
 * Ai được xem chứng từ do người khác lập.
 *
 * Mặc định mỗi người chỉ thấy phiếu của chính mình (thu ngân không xem phiếu của bạn khác);
 * cấp quyền `view_all` trong Phân quyền thì thấy hết. Người có quyền duyệt nghiễm nhiên
 * thấy hết — không thấy phiếu chờ duyệt của người khác thì không duyệt được, và các vai trò
 * kế toán hiện hữu đều mang `approve` nên không bị đổi hành vi khi nâng cấp.
 */
function canViewAllVouchers(session: DemoSession, menuHref: string) {
  if (session.role === "Admin") return true;
  return canPerformMenuAction(session, menuHref, "view_all") || canPerformMenuAction(session, menuHref, "approve");
}

const VOUCHER_CODE_RETRY_LIMIT = 5;
const MAX_BULK_VOUCHERS = 100;

function normalizeBulkVoucherIds(values: unknown[]) {
  return [...new Set(values.map((value) => cleanText(value)).filter(Boolean))];
}

async function voucherIdsBelongToChannel(ids: string[], documentChannel: "CASH" | "BANK") {
  if (ids.length === 0) return true;
  const count = await prisma.financialVoucher.count({
    where: { id: { in: ids }, documentChannel, deletedAt: null },
  });
  return count === ids.length;
}

function isFinancialVoucherCodeUniqueError(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const errObj = error as Record<string, unknown>;
  if (errObj.code !== "P2002") return false;

  const meta = errObj.meta && typeof errObj.meta === "object"
    ? errObj.meta as Record<string, unknown>
    : {};
  const target = Array.isArray(meta.target) ? meta.target.map(String) : [String(meta.target || "")];
  const modelName = String(meta.modelName || "");
  const message = typeof errObj.message === "string" ? errObj.message : "";

  return target.includes("code") && (modelName === "FinancialVoucher" || message.includes("FinancialVoucher"));
}

/** Chuẩn hóa thông báo lỗi thân thiện, rõ nghĩa cho người dùng cuối (loại bỏ mã kỹ thuật Prisma/DB thô). */
function formatApiErrorMessage(error: unknown, fallbackMessage = "Hệ thống gặp sự cố khi xử lý dữ liệu. Vui lòng thử lại."): string {
  if (typeof error === "string" && error.trim()) return error;
  if (!error || typeof error !== "object") return fallbackMessage;

  const errObj = error as Record<string, unknown>;

  // Chỉ gọi đúng tên lỗi sinh mã khi unique constraint thuộc FinancialVoucher.code.
  if (isFinancialVoucherCodeUniqueError(error)) {
    return "Không thể cấp mã chứng từ sau nhiều lần thử. Vui lòng tải lại trang và thử lại.";
  }
  if (errObj.code === "P2002") {
    return "Dữ liệu liên quan đã tồn tại trong hệ thống. Vui lòng kiểm tra lại thông tin vừa nhập.";
  }

  // Lỗi tham chiếu không tồn tại (Prisma P2003)
  if (errObj.code === "P2003") {
    return "Thông tin chi nhánh, nguồn tiền hoặc đối tác được chọn không hợp lệ hoặc đã ngưng sử dụng.";
  }

  // Thông báo lỗi nghiệp vụ từ Error object
  if (typeof errObj.message === "string" && errObj.message.trim()) {
    const rawMsg = errObj.message.trim();
    if (rawMsg.includes("PrismaClient") || rawMsg.includes("Invalid `") || rawMsg.includes("Invocation")) {
      return fallbackMessage;
    }
    return rawMsg;
  }

  return fallbackMessage;
}

function cleanText(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function toAmount(value: unknown) {
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : 0;
}

function categoryAllowedForVoucher(voucherType: string, group: string | null | undefined) {
  return normalizeCashflowCategoryType(group) === voucherType;
}

async function validateVoucherCategory(voucherType: string, categoryCode: string) {
  const category = await prisma.masterDataItem.findFirst({
    where: { type: "REVENUE_EXPENSE_CATEGORY", code: categoryCode, status: "ACTIVE" },
  });
  if (!category) return { error: `Khoản mục thu/chi [${categoryCode}] không tồn tại hoặc đã ngưng hoạt động`, category: null };
  if (!categoryAllowedForVoucher(voucherType, category.group)) {
    return {
      error: voucherType === "RECEIPT"
        ? "Phiếu thu chỉ được chọn danh mục loại Thu"
        : "Phiếu chi chỉ được chọn danh mục loại Chi",
      category: null,
    };
  }
  return { error: null, category };
}

/**
 * Danh mục đặt cọc mà không chọn nội dung "Thu tiền đặt cọc" thì phiếu không sinh sổ theo dõi
 * cọc — khoản cọc biến mất khỏi màn Tiền cọc và bảng tổng. Tự gán COLLECT giống luồng import,
 * để chỉ cần chọn đúng danh mục là cọc được theo dõi.
 */
function deriveReceiptDepositAction(
  voucherType: string,
  explicitAction: string,
  category: { code: string; name: string } | null,
) {
  if (explicitAction || voucherType !== "RECEIPT" || !category) return explicitAction;
  return depositCategoryDirection(category) === "RECEIPT" ? "COLLECT" : explicitAction;
}

/**
 * Hạng mục P&L nào hợp lệ cho từng loại phiếu.
 *
 * Phiếu THU mở cho nhóm Thu nhập khác: khoản lãi ngân hàng / thanh lý tài sản / bồi thường
 * trước đây chỉ vào được TK 711 gom một cục, không tách được hạng mục trên dòng "7. Thu nhập
 * khác". Phiếu CHI thêm nhóm Chi phí khác (811) vì phạt / bồi thường / lỗ thanh lý không phải
 * chi phí vận hành, nhét vào 6428 làm phồng tỷ lệ OPEX trên doanh thu.
 */
const VOUCHER_PNL_GROUPS: Record<string, { groups: string[]; label: string }> = {
  PAYMENT: { groups: ["OPEX", "COGS", "OTHER_EXPENSE"], label: "OPEX, Giá vốn hoặc Chi phí khác" },
  RECEIPT: { groups: ["OTHER_INCOME"], label: "Thu nhập khác" },
};

async function validateVoucherPnlItem(voucherType: string, pnlItemCode: string, requireActive = true) {
  const allowed = VOUCHER_PNL_GROUPS[voucherType];
  if (!allowed) return "Loại phiếu này không chọn được hạng mục P&L";
  const pnlItem = await prisma.masterDataItem.findFirst({
    where: {
      type: "PNL_ITEM",
      code: pnlItemCode,
      ...(requireActive ? { status: "ACTIVE" } : {}),
    },
  });
  // Phiếu thu được chọn thẳng NHÓM Thu nhập khác khi nhóm đó chưa có hạng mục con (vd.
  // OTHER_IN_VAT "Thu nhập từ xuất VAT", 25/09/2026) — không có đường này thì nhóm mãi bằng 0.
  if (!pnlItem && voucherType === "RECEIPT") {
    const group = await prisma.masterDataItem.findFirst({
      where: { type: "PNL_GROUP", code: pnlItemCode, ...(requireActive ? { status: "ACTIVE" } : {}) },
      select: { group: true },
    });
    if (group) {
      return allowed.groups.includes((group.group || "").toUpperCase())
        ? null
        : `Phiếu thu chỉ được chọn nhóm hạng mục P&L thuộc nhóm ${allowed.label}`;
    }
  }
  if (!pnlItem) return `Hạng mục P&L [${pnlItemCode}] không tồn tại hoặc đã ngừng hoạt động`;
  // Hạng mục khai trên màn Danh mục thường chỉ chọn NHÓM CHA (subGroup), ô nhóm của chính nó để
  // trống. Đọc mỗi `pnlItem.group` thì hạng mục "Thu nhập khác" nằm trong nhóm Thu nhập khác bị
  // chặn ngay lúc lưu phiếu — kế toán không có cách nào chọn đúng (khách báo 20/09/2026).
  const parentGroup = pnlItem.subGroup
    ? (await prisma.masterDataItem.findFirst({ where: { type: "PNL_GROUP", code: pnlItem.subGroup }, select: { group: true } }))?.group || ""
    : "";
  const group = (pnlItem.group || parentGroup || "").toUpperCase();
  if (!allowed.groups.includes(group)) {
    return `${voucherType === "RECEIPT" ? "Phiếu thu" : "Phiếu chi"} chỉ được chọn hạng mục P&L thuộc nhóm ${allowed.label}`;
  }
  return null;
}

import { formatBranchCode3, formatVoucherPrefix, formatYearMonth, generateFormattedVoucherCode } from "@/lib/voucher-code-generator";
import { isWorkShift } from "@/lib/shifts";

function voucherCodePrefix(voucherType: string, voucherDate: Date, branchCode: string, documentChannel: string) {
  return `${formatVoucherPrefix(voucherType, documentChannel)}-${formatYearMonth(voucherDate)}-${formatBranchCode3(branchCode)}-`;
}

async function nextVoucherCode(
  tx: RawTxClient,
  voucherType: string,
  voucherDate: Date,
  branchCode: string,
  documentChannel: string,
) {
  const d = voucherDate ? new Date(voucherDate) : new Date();
  const validDate = isNaN(d.getTime()) ? new Date() : d;
  const codePrefix = voucherCodePrefix(voucherType, validDate, branchCode, documentChannel);

  // Serialize việc cấp số cho cùng loại/tháng/cửa hàng. Lock chỉ tồn tại trong transaction.
  // pg_advisory_xact_lock() trả kiểu PostgreSQL `void`, Prisma 5 không deserialize
  // trực tiếp được. Bọc trong subquery để kết quả bên ngoài chỉ còn cột integer.
  await tx.$queryRaw<Array<{ locked: number }>>`
    SELECT 1::integer AS "locked"
    FROM (SELECT pg_advisory_xact_lock(hashtext(${codePrefix}))) AS advisory_lock
  `;

  // Dùng client raw để tính cả mã của phiếu đã soft-delete hoặc bản ghi lịch sử bị lệch branch.
  const existingCodes = await tx.financialVoucher.findMany({
    where: { code: { startsWith: codePrefix }, deletedAt: undefined },
    select: { code: true },
  });

  const escapedPrefix = codePrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const codePattern = new RegExp(`^${escapedPrefix}(\\d{5})$`);
  const maxSeq = existingCodes.reduce((currentMax, row) => {
    const match = codePattern.exec(row.code);
    if (!match) return currentMax;
    const sequence = Number(match[1]);
    return Number.isSafeInteger(sequence) ? Math.max(currentMax, sequence) : currentMax;
  }, 0);

  if (maxSeq >= 99999) {
    throw new Error(`Dải số chứng từ ${codePrefix} đã hết. Vui lòng liên hệ quản trị hệ thống.`);
  }

  return generateFormattedVoucherCode({
    voucherType,
    documentChannel,
    voucherDate: validDate,
    branchCode,
    seqNumber: maxSeq + 1,
  });
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id") || undefined;
    if (id) {
      const voucher = await prisma.financialVoucher.findUnique({
        where: { id },
        include: { partnerAllocations: { orderBy: { createdAt: "asc" } } },
      });
      if (!voucher) return NextResponse.json({ error: "Không tìm thấy chứng từ" }, { status: 404 });
      const voucherMenuHref = voucher.documentChannel === "BANK" ? "/bank-vouchers" : "/vouchers";
      const auth = requireMenuAccess(request, voucherMenuHref);
      if (!auth.ok) return auth.response;
      try {
        assertBranchAccess(auth.session, voucher.branchCode);
      } catch (e) {
        return NextResponse.json({ error: e instanceof Error ? e.message : "Lỗi" }, { status: 403 });
      }
      if (!canViewAllVouchers(auth.session, voucherMenuHref) && voucher.createdBy !== auth.session.name) {
        return NextResponse.json({ error: "Bạn chỉ được xem chứng từ do chính mình lập" }, { status: 403 });
      }
      return NextResponse.json(voucher);
    }

    // In nhiều phiếu trên một bảng (khách 25/12/2026): ?ids=a,b — cùng luật xem như mở từng phiếu.
    if (searchParams.has("ids")) {
      const requestedIds = searchParams.get("ids") || "";
      let printed;
      try {
        const ids = parsePrintIds(requestedIds);
        if (ids.length === 0) return NextResponse.json({ error: "Chưa chọn phiếu để in" }, { status: 400 });
        printed = orderByIds(await prisma.financialVoucher.findMany({ where: { id: { in: ids }, deletedAt: null } }), ids);
      } catch (e) {
        return NextResponse.json({ error: e instanceof Error ? e.message : "Lỗi" }, { status: 400 });
      }
      for (const menuHref of new Set(printed.map((voucher) => (voucher.documentChannel === "BANK" ? "/bank-vouchers" : "/vouchers")))) {
        const auth = requireMenuAccess(request, menuHref);
        if (!auth.ok) return auth.response;
        const own = printed.filter((voucher) => (voucher.documentChannel === "BANK" ? "/bank-vouchers" : "/vouchers") === menuHref);
        try {
          for (const voucher of own) assertBranchAccess(auth.session, voucher.branchCode);
        } catch (e) {
          return NextResponse.json({ error: e instanceof Error ? e.message : "Lỗi" }, { status: 403 });
        }
        if (!canViewAllVouchers(auth.session, menuHref) && own.some((voucher) => voucher.createdBy !== auth.session.name)) {
          return NextResponse.json({ error: "Bạn chỉ được xem chứng từ do chính mình lập" }, { status: 403 });
        }
      }
      return NextResponse.json({ vouchers: printed });
    }

    const documentChannel = normalizeVoucherDocumentChannel(searchParams.get("channel"));
    const listMenuHref = documentChannel === "BANK" ? "/bank-vouchers" : "/vouchers";
    const auth = requireMenuAccess(request, listMenuHref);
    if (!auth.ok) return auth.response;
    const restrictedToOwn = !canViewAllVouchers(auth.session, listMenuHref);
    const branchCode = requestedBranch(auth.session, cleanText(searchParams.get("branchCode")) || "ALL");
    const branchFilter = branchCode === "ALL" ? {} : { branchCode };
    const startDateText = cleanText(searchParams.get("startDate"));
    const endDateText = cleanText(searchParams.get("endDate"));
    const voucherTypeText = cleanText(searchParams.get("voucherType")).toUpperCase();
    // Lọc theo nguồn tiền để đối chiếu từng quỹ / tài khoản ngân hàng đã lên đủ chứng từ chưa.
    // Nhận một mã chi tiết hoặc nhiều mã của một "Nguồn tiền tổng" nối bằng dấu phẩy.
    const moneySourceCodes = parseMoneySourceCodes(searchParams.get("moneySourceCode"));
    // Lọc theo Khoản mục thu/chi: "Tổng thu trong kỳ" gộp cả thu bán hàng lẫn thu khác, muốn
    // đối chiếu với báo cáo (chỉ tính doanh thu) thì phải tách được từng khoản mục.
    const categoryText = cleanText(searchParams.get("categoryCode"));
    // Lọc theo đối tác: bảng "Chi theo đối tác" trên báo cáo nguồn tiền link về đây. Phiếu
    // đại diện nhiều đối tác ghi ở bảng phân bổ nên phải khớp cả partnerAllocations.
    const partnerText = cleanText(searchParams.get("partnerCode"));
    // Ô "Đối tác" trên danh sách: gõ một phần tên hoặc mã.
    const partnerSearch = cleanText(searchParams.get("partnerSearch"));
    // Ô "Nội dung" (khách 21/10/2026: phát sinh nhiều, tìm cực): một phần nội dung, số chứng từ,
    // chứng từ gốc, mã tham chiếu hoặc tên người nhận.
    const contentSearch = cleanText(searchParams.get("contentSearch"));
    const requestedPage = Number(searchParams.get("page") || "1");
    const requestedPageSize = Number(searchParams.get("pageSize") || "50");

    const parseFilterDate = (value: string) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
      const parsed = new Date(`${value}T00:00:00.000Z`);
      return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value ? null : parsed;
    };
    const startDate = startDateText ? parseFilterDate(startDateText) : null;
    const endDate = endDateText ? parseFilterDate(endDateText) : null;
    if ((startDateText && !startDate) || (endDateText && !endDate)) {
      return NextResponse.json({ error: "Ngày lọc không hợp lệ" }, { status: 400 });
    }
    if (startDate && endDate && startDate > endDate) {
      return NextResponse.json({ error: "Từ ngày không được lớn hơn đến ngày" }, { status: 400 });
    }
    if (voucherTypeText && !["ALL", "RECEIPT", "PAYMENT"].includes(voucherTypeText)) {
      return NextResponse.json({ error: "Loại chứng từ lọc không hợp lệ" }, { status: 400 });
    }

    const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const pageSize = Number.isSafeInteger(requestedPageSize)
      ? Math.min(Math.max(requestedPageSize, 10), 100)
      : 50;
    const endDateExclusive = endDate ? new Date(endDate.getTime() + 24 * 60 * 60 * 1000) : null;
    // Dòng "Chưa phân loại" trên báo cáo gom cả phiếu bỏ trống mã LẪN phiếu mang mã không còn
    // trong danh mục / sai nhóm. Lọc theo đúng cách hiểu đó, không thì bấm link từ báo cáo
    // sang đây lại ra danh sách rỗng dù báo cáo vẫn báo có tiền chưa phân loại.
    const missingCategoryOnly = searchParams.get("missingCategory") === "1" && !categoryText;
    const knownCategoryCodes = missingCategoryOnly ? await resolvableCategoryCodes() : null;
    const where = {
      ...branchFilter,
      documentChannel,
      deletedAt: null,
      // Không có quyền view_all/approve thì chỉ thấy phiếu do chính mình lập. So theo
      // createdBy (tên người lập lưu trên phiếu); phiếu cũ không có người lập thì ẩn luôn.
      ...(restrictedToOwn ? { createdBy: auth.session.name } : {}),
      ...(voucherTypeText && voucherTypeText !== "ALL" ? { voucherType: voucherTypeText } : {}),
      ...(moneySourceCodes.length ? { moneySourceCode: { in: moneySourceCodes } } : {}),
      ...(categoryText && categoryText.toUpperCase() !== "ALL" ? { categoryCode: categoryText } : {}),
      ...(startDate || endDateExclusive ? {
        voucherDate: {
          ...(startDate ? { gte: startDate } : {}),
          ...(endDateExclusive ? { lt: endDateExclusive } : {}),
        },
      } : {}),
      // Các điều kiện OR gom vào AND để lọc "chưa phân loại" và lọc đối tác dùng chung được.
      ...(() => {
        const conditions: Array<Record<string, unknown>> = [];
        // Lọc phiếu chưa có Khoản mục thu/chi — dòng "Chưa phân loại" trên báo cáo nguồn tiền
        // link thẳng về đây để người dùng bổ sung danh mục từng phiếu.
        if (missingCategoryOnly && knownCategoryCodes) {
          conditions.push({
            OR: [
              { categoryCode: null },
              { categoryCode: "" },
              { voucherType: "RECEIPT", NOT: { categoryCode: { in: knownCategoryCodes.RECEIPT } } },
              { voucherType: "PAYMENT", NOT: { categoryCode: { in: knownCategoryCodes.PAYMENT } } },
            ],
          });
        }
        if (partnerText) {
          conditions.push({
            OR: [
              { partnerCode: { equals: partnerText, mode: "insensitive" as const } },
              { partnerAllocations: { some: { partnerCode: { equals: partnerText, mode: "insensitive" as const } } } },
            ],
          });
        }
        if (partnerSearch) {
          const contains = { contains: partnerSearch, mode: "insensitive" as const };
          conditions.push({
            OR: [
              { partnerName: contains },
              { partnerCode: contains },
              { partnerAllocations: { some: { OR: [{ partnerName: contains }, { partnerCode: contains }] } } },
            ],
          });
        }
        if (contentSearch) {
          const contains = { contains: contentSearch, mode: "insensitive" as const };
          conditions.push({
            OR: [
              { description: contains },
              { code: contains },
              { sourceDocumentCode: contains },
              { externalRef: contains },
              { recipientName: contains },
            ],
          });
        }
        return conditions.length ? { AND: conditions } : {};
      })(),
    };

    const totalCount = await prisma.financialVoucher.count({ where });
    const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
    const currentPage = Math.min(page, totalPages);
    const [vouchers, totals, pendingCount] = await Promise.all([
      prisma.financialVoucher.findMany({
        where,
        include: { partnerAllocations: { orderBy: { createdAt: "asc" } } },
        orderBy: [{ voucherDate: "desc" }, { createdAt: "desc" }],
        skip: (currentPage - 1) * pageSize,
        take: pageSize,
      }),
      prisma.financialVoucher.groupBy({
        by: ["voucherType"],
        where,
        _sum: { amount: true },
      }),
      prisma.financialVoucher.count({
        where: { ...where, status: { in: ["DRAFT", "PENDING_REVIEW"] } },
      }),
    ]);
    const totalForType = (voucherType: "RECEIPT" | "PAYMENT") =>
      totals.find((row) => row.voucherType === voucherType)?._sum.amount || 0;

    return NextResponse.json({
      rows: vouchers,
      summary: {
        totalReceipts: totalForType("RECEIPT"),
        totalPayments: totalForType("PAYMENT"),
        pendingCount,
        totalCount,
      },
      pagination: { page: currentPage, pageSize, totalPages, totalCount },
      // Cho UI hiện dòng giải thích "bạn chỉ đang thấy phiếu của mình" thay vì để người
      // dùng tưởng mất dữ liệu.
      restrictedToOwn,
    });
  } catch (error) {
    console.error("Error fetching vouchers:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const voucherType = cleanText(body.voucherType) || "RECEIPT";
    const partnerName = cleanText(body.partnerName);
    const branchCode = cleanText(body.branchCode);
    const moneySourceCode = cleanText(body.moneySourceCode);
    const documentChannel = normalizeVoucherDocumentChannel(body.documentChannel);
    const auth = requireMenuAction(request, documentChannel === "BANK" ? "/bank-vouchers" : "/vouchers", "create");
    if (!auth.ok) return auth.response;
    const categoryCode = cleanText(body.categoryCode);
    // Phiếu THU cũng khai được hạng mục P&L (nhóm Thu nhập khác) — VOUCHER_PNL_GROUPS đã mở
    // và màn hình đã hiện ô này, nhưng chỗ đọc body trước đây vứt mã đi nên khoản lãi ngân
    // hàng / bồi thường không bao giờ tách được dòng trên P&L.
    const pnlItemCode = VOUCHER_PNL_GROUPS[voucherType] ? cleanText(body.pnlItemCode) : "";
    const departmentCode = voucherType === "PAYMENT" && pnlItemCode ? controlDepartmentOrNull(body.departmentCode) : null;
    const amount = toAmount(body.amount);
    const description = cleanText(body.description);

    if (!["RECEIPT", "PAYMENT"].includes(voucherType)) {
      return NextResponse.json({ error: "Loại chứng từ không hợp lệ" }, { status: 400 });
    }
    // Đối tác KHÔNG nằm trong bộ bắt buộc chung: phí ngân hàng, phí duy trì, lãi tiền gửi...
    // đi thẳng vào P&L và không có ai để theo dõi công nợ — import sao kê vốn đã cho qua.
    // Nghiệp vụ nào thật sự cần đối tác thì chặn riêng ở `voucherPartnerRequirement` bên dưới,
    // sau khi đã tra được danh mục và nội dung thu/chi của phiếu.
    if (!branchCode || !moneySourceCode || amount <= 0 || !description) {
      return NextResponse.json({ error: "Thiếu chi nhánh, nguồn tiền, số tiền hoặc nội dung" }, { status: 400 });
    }

    try {
      assertBranchAccess(auth.session, branchCode);
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : "Lỗi" }, { status: 403 });
    }

    const activeSource = await prisma.masterDataItem.findFirst({
      where: { type: "MONEY_SOURCE", code: moneySourceCode, status: "ACTIVE" },
    });
    if (!activeSource || !moneySourceMatchesBranch(activeSource, branchCode)) {
      return NextResponse.json({ error: `Nguồn tiền [${moneySourceCode}] không tồn tại hoặc không thuộc cửa hàng đã chọn` }, { status: 400 });
    }

    if (!moneySourceMatchesDocumentChannel(activeSource.group, documentChannel)) {
      return NextResponse.json({
        error: documentChannel === "BANK"
          ? "Chứng từ ngân hàng chỉ được chọn nguồn tiền thuộc nhóm Ngân hàng"
          : "Phiếu thu/chi tiền mặt chỉ được chọn nguồn tiền mặt",
      }, { status: 400 });
    }

    let voucherCategory: { code: string; name: string } | null = null;
    // Bắt buộc phân loại ngay từ lúc lập phiếu: phiếu không danh mục là nguồn sinh dòng
    // "Chưa phân loại" trên báo cáo nguồn tiền — khách chốt mọi khoản thu/chi phải có loại cụ thể.
    if (!categoryCode) {
      return NextResponse.json({ error: "Phiếu thu/chi bắt buộc chọn Khoản mục thu/chi" }, { status: 400 });
    }
    {
      const categoryCheck = await validateVoucherCategory(voucherType, categoryCode);
      if (categoryCheck.error) return NextResponse.json({ error: categoryCheck.error }, { status: 400 });
      voucherCategory = categoryCheck.category;
    }
    if (pnlItemCode) {
      const pnlItemError = await validateVoucherPnlItem(voucherType, pnlItemCode);
      if (pnlItemError) return NextResponse.json({ error: pnlItemError }, { status: 400 });
    }

    const voucherDate = body.voucherDate ? new Date(String(body.voucherDate)) : new Date();
    if (Number.isNaN(voucherDate.getTime())) return NextResponse.json({ error: "Ngày chứng từ không hợp lệ" }, { status: 400 });
    // Thu ngân chỉ lập phiếu theo thời gian thực — ngày hôm nay (khách 23/10/2026: thu ngân đang
    // lập được phiếu ngày cũ). Phiếu bổ sung ngày cũ do kế toán lập.
    if (isCashierSubject(auth.session) && !isSameCalendarDay(voucherDate, new Date())) {
      return NextResponse.json({ error: "Thu ngân chỉ lập được phiếu ngày hôm nay. Phiếu ngày cũ cần bổ sung thì nhờ kế toán lập." }, { status: 403 });
    }
    // Phiếu lập ở màn này ra đời với trạng thái APPROVED, tức là đã ghi sổ ngay. Thiếu nhánh
    // chặn này thì lập được phiếu lùi ngày vào tháng đã chốt: phiếu hiện trên sổ quỹ còn bút
    // toán thì `postJournalEntry` bỏ qua vì kỳ khoá, hai bên lệch nhau mà không ai báo.
    const lockedVoucher = await findClosedPeriod({ date: voucherDate, branchCode });
    if (lockedVoucher) {
      return NextResponse.json({ error: closedPeriodMessage(lockedVoucher, "lập chứng từ") }, { status: 400 });
    }
    const shiftValue = cleanText(body.shift).toUpperCase();
    if (shiftValue && !isWorkShift(shiftValue)) {
      return NextResponse.json({ error: "Ca làm việc không hợp lệ" }, { status: 400 });
    }

    // "Thu lại công nợ" là nội dung thu thứ ba: không đụng tới sổ cọc mà gạch thẳng vào một
    // khoản phải thu (ví dụ khoản chi hộ đã treo trước đó).
    const explicitReceiptPurpose = normalizeReceiptPurpose(voucherType, body.depositAction);
    const isDebtCollection = explicitReceiptPurpose === DEBT_COLLECTION_PURPOSE;
    // "Thu lại tiền chi hộ theo đối tác": không có mã khoản nợ, không đụng sổ cọc — hệ quả gạch
    // nợ do applyVoucherSideEffects tự tìm theo đối tác.
    const isPartnerCollection = explicitReceiptPurpose === PARTNER_COLLECTION_PURPOSE;
    const receiptDebtAction = isDebtCollection ? "SETTLE" : isPartnerCollection ? PARTNER_COLLECTION_ACTION : null;
    const debtReference = isDebtCollection ? cleanText(body.debtReference).toUpperCase() : "";
    const explicitDepositAction = isDebtCollection || isPartnerCollection ? "" : explicitReceiptPurpose;
    const depositAction = isDebtCollection || isPartnerCollection ? "" : deriveReceiptDepositAction(voucherType, explicitDepositAction, voucherCategory);
    const purposeError = validateReceiptPurpose(
      voucherType,
      isDebtCollection ? DEBT_COLLECTION_PURPOSE : isPartnerCollection ? PARTNER_COLLECTION_PURPOSE : depositAction,
      cleanText(body.partnerCode),
      debtReference,
    );
    if (purposeError) {
      return NextResponse.json({
        error: depositAction && !explicitDepositAction
          ? `Danh mục [${categoryCode}] là thu tiền cọc nên phiếu sẽ theo dõi cọc: ${purposeError}`
          : purposeError,
      }, { status: 400 });
    }

    // Chi hộ: tiền ra nhưng một đối tác khác sẽ hoàn lại. Phiếu treo phải thu của đối tác đó
    // chứ không vào chi phí, nên hạng mục P&L cũng bị bỏ luôn cho khỏi hiểu nhầm.
    //
    // Chi trả trước thì ngược lại: hạng mục P&L PHẢI giữ, vì lịch phân bổ sinh ra từ phiếu
    // lấy chính hạng mục đó để từng kỳ lên đúng dòng chi phí.
    const paymentPurpose = normalizePaymentPurpose(voucherType, body.debtAction);
    const isPrepaidAllocation = paymentPurpose === PREPAID_ALLOCATION_ACTION;
    const allocationMonths = isPrepaidAllocation ? normalizeAllocationMonths(body.allocationMonths) : 0;
    const allocationStartPeriod = isPrepaidAllocation ? cleanText(body.allocationStartPeriod) : "";
    const requestedReceivablePartner = isPrepaidAllocation ? "" : (paymentPurpose ? cleanText(body.receivablePartnerCode).toUpperCase() : "");
    const paymentPurposeError = validatePaymentPurpose(voucherType, paymentPurpose, requestedReceivablePartner, {
      months: allocationMonths,
      startPeriod: allocationStartPeriod,
      pnlItemCode,
    });
    if (paymentPurposeError) return NextResponse.json({ error: paymentPurposeError }, { status: 400 });

    const hasPartnerAllocations = Array.isArray(body.allocations) && (body.allocations as unknown[]).length > 0;
    const hasPartner = Boolean(cleanText(body.partnerCode)) || (Boolean(partnerName) && !isUndeclaredPartnerName(partnerName));
    if (!hasPartner && !hasPartnerAllocations) {
      const partnerRequirement = voucherPartnerRequirement({
        depositAction,
        debtAction: paymentPurpose || receiptDebtAction,
        category: voucherCategory,
      });
      if (partnerRequirement) return NextResponse.json({ error: partnerRequirement }, { status: 400 });
    }

    let receivablePartner: { code: string; name: string } | null = null;
    if (paymentPurpose && !isPrepaidAllocation) {
      receivablePartner = await prisma.masterDataItem.findFirst({
        where: { type: "PARTNER", code: requestedReceivablePartner, status: "ACTIVE", deletedAt: null },
        select: { code: true, name: true },
      });
      if (!receivablePartner) {
        return NextResponse.json({ error: `Đối tác sẽ trả lại tiền [${requestedReceivablePartner}] không tồn tại hoặc đã ngừng hoạt động` }, { status: 400 });
      }
    }

    // Phiếu đại diện: một người nhận, danh sách nhiều đối tác. Chỉ áp cho phiếu Chi —
    // đúng nghiệp vụ "anh A nhận một cục tiền đi trả 10 NCC" khách mô tả.
    const recipientName = cleanText(body.recipientName);
    const rawAllocations = Array.isArray(body.allocations) ? body.allocations as Array<Record<string, unknown>> : [];
    let partnerAllocations: PartnerAllocationLine[] = [];
    if (rawAllocations.length > 0) {
      if (voucherType !== "PAYMENT") {
        return NextResponse.json({ error: "Danh sách nhiều đối tác chỉ dùng cho phiếu Chi" }, { status: 400 });
      }
      // Mỗi dòng phân bổ là một đối tác riêng nên không suy ra được một khoản phải thu duy nhất,
      // và một lịch phân bổ nhiều kỳ cũng không cắt được theo từng đối tác.
      if (paymentPurpose) {
        return NextResponse.json({
          error: isPrepaidAllocation
            ? "Phiếu chi nhiều đối tác chưa dùng được nội dung Chi trả trước. Hãy lập phiếu riêng cho khoản cần phân bổ."
            : "Phiếu chi nhiều đối tác chưa dùng được nội dung Chi hộ. Hãy lập phiếu chi hộ riêng.",
        }, { status: 400 });
      }
      const parsed = await parsePartnerAllocations(rawAllocations, amount);
      if (parsed.error) return NextResponse.json({ error: parsed.error }, { status: 400 });
      partnerAllocations = parsed.lines;
    }

    // Phiếu tạo thủ công luôn được duyệt ngay. Không tin status do client gửi;
    // quy trình import dùng endpoint riêng nên không bị thay đổi bởi rule này.
    let voucher = null;
    for (let attempt = 1; attempt <= VOUCHER_CODE_RETRY_LIMIT; attempt += 1) {
      try {
        voucher = await prismaRaw.$transaction(async (tx) => {
          const code = await nextVoucherCode(tx, voucherType, voucherDate, branchCode, documentChannel);
          const created = await tx.financialVoucher.create({
            data: {
              code,
              voucherType,
              voucherDate,
              shift: shiftValue || null,
              depositAction: depositAction || null,
              depositCode: depositAction ? (cleanText(body.depositCode) || null) : null,
              partnerCode: partnerAllocations.length > 0 ? null : cleanText(body.partnerCode) || null,
              partnerName: partnerAllocations.length > 0
                ? (recipientName || `${partnerAllocations.length} đối tác`)
                : (partnerName || UNDECLARED_PARTNER_NAME),
              recipientName: recipientName || null,
              branchCode,
              documentChannel,
              businessEffect: "RECOGNITION",
              moneySourceCode,
              categoryCode: categoryCode || null,
              pnlItemCode: paymentPurpose && !isPrepaidAllocation ? null : (pnlItemCode || null),
              departmentCode: paymentPurpose && !isPrepaidAllocation ? null : departmentCode,
              debtAction: paymentPurpose || receiptDebtAction,
              debtReference: debtReference || null,
              receivablePartnerCode: receivablePartner?.code || null,
              receivablePartnerName: receivablePartner?.name || null,
              allocationMonths: allocationMonths || null,
              allocationStartPeriod: allocationStartPeriod || null,
              amount,
              description,
              status: "APPROVED",
              createdBy: auth.session.name,
              approvedBy: auth.session.name,
            },
          });
          if (partnerAllocations.length > 0) {
            // Dòng phân bổ phải nằm trước side effects: gạch nợ đọc từ chính bảng này.
            await tx.voucherAllocation.createMany({
              data: allocationRows(created.id, partnerAllocations),
            });
          }
          await applyVoucherSideEffects(tx, created, auth.session.name);
          await tx.auditLog.create({
            data: buildAuditLogData({
              session: auth.session,
              module: "VOUCHERS",
              action: "CREATE_AUTO_APPROVED",
              entityType: "FinancialVoucher",
              entityId: created.id,
              entityCode: created.code,
              branchCode: created.branchCode,
              metadata: { voucherType: created.voucherType, amount: created.amount, status: created.status },
            }),
          });
          return created;
        });
        break;
      } catch (error) {
        const canRetry = isFinancialVoucherCodeUniqueError(error) && attempt < VOUCHER_CODE_RETRY_LIMIT;
        if (canRetry) continue;
        throw error;
      }
    }

    if (!voucher) throw new Error("Không thể cấp mã chứng từ. Vui lòng thử lại.");

    return NextResponse.json(voucher, { status: 201 });
  } catch (error) {
    console.error("Error creating voucher:", error);
    if (error instanceof VoucherSideEffectError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    const friendlyError = formatApiErrorMessage(error, "Không thể tạo chứng từ do sự cố dữ liệu. Vui lòng thử lại.");
    return NextResponse.json({ error: friendlyError }, { status: isFinancialVoucherCodeUniqueError(error) ? 409 : 500 });
  }
}

type PartnerAllocationLine = { partnerCode: string; partnerName: string; amount: number; debtReference: string | null; note: string | null };

/**
 * Đọc và kiểm danh sách nhiều đối tác của phiếu — dùng chung cho lập phiếu và sửa phiếu.
 * `keepPartners`: đối tác phiếu đang có sẵn (mã → tên), giữ được dù nay đã ngừng hoạt động.
 */
async function parsePartnerAllocations(
  raw: Array<Record<string, unknown>>,
  amount: number,
  keepPartners: Map<string, string> = new Map(),
): Promise<{ error: string | null; lines: PartnerAllocationLine[] }> {
  const fail = (error: string) => ({ error, lines: [] });
  const codeOf = (line: Record<string, unknown>) => cleanText(line.partnerCode).toUpperCase();
  if (raw.some((line) => !codeOf(line))) return fail("Mỗi dòng phân bổ phải có Mã đối tác");
  const linePartners = await prisma.masterDataItem.findMany({
    where: { type: "PARTNER", code: { in: [...new Set(raw.map(codeOf))] }, status: "ACTIVE", deletedAt: null },
    select: { code: true, name: true },
  });
  const nameByCode = new Map([...keepPartners, ...linePartners.map((row) => [row.code, row.name] as const)]);
  const lines = raw.map((line) => ({
    partnerCode: codeOf(line),
    partnerName: nameByCode.get(codeOf(line)) || "",
    amount: toAmount(line.amount),
    debtReference: cleanText(line.debtReference) || null,
    note: cleanText(line.note) || null,
  }));
  const badPartner = lines.find((line) => !line.partnerName);
  if (badPartner) return fail(`Đối tác [${badPartner.partnerCode}] không tồn tại hoặc đã ngừng hoạt động`);
  const badAmount = lines.find((line) => line.amount <= 0);
  if (badAmount) return fail(`Số tiền của đối tác [${badAmount.partnerCode}] phải lớn hơn 0`);
  const total = lines.reduce((sum, line) => sum + line.amount, 0);
  if (Math.abs(total - amount) > 1) {
    return fail(`Tổng các dòng phân bổ (${Math.round(total).toLocaleString("vi-VN")} đ) phải bằng số tiền phiếu (${Math.round(amount).toLocaleString("vi-VN")} đ)`);
  }
  return { error: null, lines };
}

/** Giờ tạo lệch nhau 1ms theo thứ tự dòng: danh sách đọc lại xếp theo createdAt, không thì xáo trộn. */
function allocationRows(voucherId: string, lines: PartnerAllocationLine[]) {
  const base = Date.now();
  return lines.map((line, index) => ({ ...line, voucherId, createdAt: new Date(base + index) }));
}

/**
 * Sửa thông tin nghiệp vụ của chứng từ chưa ghi sổ.
 * Trường nào không gửi lên thì giữ nguyên giá trị cũ.
 */
async function updateVoucher(session: DemoSession, id: string, body: Record<string, unknown>) {
  const current = await prisma.financialVoucher.findUnique({ where: { id } });
  if (!current) return NextResponse.json({ error: "Không tìm thấy chứng từ" }, { status: 404 });

  // Phiếu đại diện nhiều đối tác: sửa được từng dòng như lúc lập (khách 31/12/2026), nhưng số tiền
  // phiếu phải luôn bằng tổng các dòng — đổi số tiền mà không gửi danh sách thì chặn.
  const currentAllocations = await prisma.voucherAllocation.findMany({ where: { voucherId: id }, orderBy: { createdAt: "asc" } });
  const allocationCount = currentAllocations.length;
  let nextAllocations: PartnerAllocationLine[] | null = null;
  if (body.allocations !== undefined) {
    if (allocationCount === 0) {
      return NextResponse.json({ error: "Phiếu một đối tác không đổi sang nhiều đối tác được. Hãy hủy phiếu và lập phiếu mới." }, { status: 400 });
    }
    const raw = Array.isArray(body.allocations) ? body.allocations as Array<Record<string, unknown>> : [];
    if (raw.length === 0) return NextResponse.json({ error: "Phiếu nhiều đối tác phải còn ít nhất một dòng" }, { status: 400 });
    const parsed = await parsePartnerAllocations(
      raw,
      body.amount === undefined ? current.amount : toAmount(body.amount),
      new Map(currentAllocations.map((line) => [line.partnerCode, line.partnerName])),
    );
    if (parsed.error) return NextResponse.json({ error: parsed.error }, { status: 400 });
    nextAllocations = parsed.lines;
  } else if (allocationCount > 0) {
    const changesAmount = body.amount !== undefined && Math.abs(toAmount(body.amount) - current.amount) > 1;
    if (changesAmount || body.partnerCode !== undefined) {
      return NextResponse.json({ error: "Trang đang mở là bản cũ, chưa sửa được phiếu nhiều đối tác. Hãy tải lại trang rồi bấm Sửa lại." }, { status: 400 });
    }
  }

  try {
    assertBranchAccess(session, current.branchCode);
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Lỗi" }, { status: 403 });
  }

  if (current.status === "POSTED") {
    return NextResponse.json({ error: "Chứng từ đã ghi sổ, không thể sửa." }, { status: 400 });
  }
  if (current.status === "CANCELLED") {
    return NextResponse.json({ error: "Chứng từ đã hủy, không thể sửa" }, { status: 400 });
  }

  const now = new Date();
  const isOriginalDifferentBusinessDay = !isSameCalendarDay(current.voucherDate, now);
  const requestedVoucherDate = body.voucherDate === undefined ? current.voucherDate : new Date(String(body.voucherDate));
  if (Number.isNaN(requestedVoucherDate.getTime())) {
    return NextResponse.json({ error: "Ngày chứng từ không hợp lệ" }, { status: 400 });
  }
  const requiresPastEditReason = isOriginalDifferentBusinessDay || !isSameCalendarDay(requestedVoucherDate, now);
  const canEditPast = canEditPastVoucher(session);

  // Phiếu duyệt ngay khi tạo, nên sửa trong ngày là chuyện bình thường; qua ngày chỉ
  // Admin/KTTH có edit_past thật trong session mới được sửa.
  const windowError = voucherEditWindowError(
    current.voucherDate,
    canEditPast,
  );
  if (windowError) return NextResponse.json({ error: windowError }, { status: 403 });
  if (!isSameCalendarDay(requestedVoucherDate, now) && !canEditPast) {
    return NextResponse.json(
      { error: "Bạn không có quyền chuyển ngày chứng từ sang ngày khác ngày hiện tại" },
      { status: 403 },
    );
  }

  const editReason = cleanText(body.reason);
  if (requiresPastEditReason && !editReason) {
    return NextResponse.json(
      { error: "Vui lòng nhập lý do chỉnh sửa phiếu ngày cũ" },
      { status: 400 },
    );
  }

  const expectedUpdatedAtText = cleanText(body.expectedUpdatedAt);
  const expectedUpdatedAt = new Date(expectedUpdatedAtText);
  if (!expectedUpdatedAtText || Number.isNaN(expectedUpdatedAt.getTime())) {
    return NextResponse.json({ error: "Thiếu phiên bản chứng từ. Vui lòng tải lại và thử lại." }, { status: 400 });
  }
  if (expectedUpdatedAt.getTime() !== current.updatedAt.getTime()) {
    return NextResponse.json(
      { error: "Phiếu đã được người khác cập nhật. Vui lòng tải lại trước khi tiếp tục." },
      { status: 409 },
    );
  }

  const voucherType = cleanText(body.voucherType);
  if (voucherType && voucherType !== current.voucherType) {
    return NextResponse.json(
      { error: "Không thể đổi loại chứng từ thu/chi vì mã chứng từ đã sinh theo loại. Hãy hủy chứng từ và lập chứng từ mới." },
      { status: 400 },
    );
  }

  const recipientName = nextAllocations && body.recipientName !== undefined ? cleanText(body.recipientName) || null : current.recipientName;
  const partnerName = nextAllocations
    ? (recipientName || (current.recipientName ? `${nextAllocations.length} đối tác` : current.partnerName.replace(/^\d+(?= đối tác)/, String(nextAllocations.length))))
    : body.partnerName === undefined ? current.partnerName : cleanText(body.partnerName);
  const branchCode = body.branchCode === undefined ? current.branchCode : cleanText(body.branchCode);
  const moneySourceCode = body.moneySourceCode === undefined ? current.moneySourceCode : cleanText(body.moneySourceCode);
  const description = body.description === undefined ? current.description : cleanText(body.description);
  const amount = body.amount === undefined ? current.amount : toAmount(body.amount);
  const partnerCode = nextAllocations ? null : body.partnerCode === undefined ? current.partnerCode : cleanText(body.partnerCode) || null;
  const categoryCode = body.categoryCode === undefined ? current.categoryCode || "" : cleanText(body.categoryCode);
  const pnlItemCode = VOUCHER_PNL_GROUPS[current.voucherType]
    ? (body.pnlItemCode === undefined ? current.pnlItemCode || "" : cleanText(body.pnlItemCode))
    : "";
  const departmentCode = current.voucherType === "PAYMENT" && pnlItemCode
    ? controlDepartmentOrNull(body.departmentCode === undefined ? current.departmentCode : body.departmentCode)
    : null;
  const voucherDate = requestedVoucherDate;
  const shiftValue = body.shift === undefined ? current.shift : (cleanText(body.shift).toUpperCase() || null);
  if (shiftValue && !isWorkShift(shiftValue)) {
    return NextResponse.json({ error: "Ca làm việc không hợp lệ" }, { status: 400 });
  }

  // Nội dung thu của phiếu đang sửa. Phiếu gạch nợ (debtAction = SETTLE) hiện lên form dưới
  // dạng "Thu lại công nợ", nên khi client không gửi gì thì phải suy ngược về đúng nội dung đó
  // — gửi rỗng mà hiểu là "thu thường" sẽ âm thầm gỡ liên kết gạch nợ của phiếu.
  const requestedReceiptPurpose = current.voucherType !== "RECEIPT"
    ? ""
    : (body.depositAction === undefined
        ? (current.debtAction === "SETTLE"
            ? DEBT_COLLECTION_PURPOSE
            : current.debtAction === PARTNER_COLLECTION_ACTION
              ? PARTNER_COLLECTION_PURPOSE
              : (current.depositAction || ""))
        : (normalizeReceiptPurpose(current.voucherType, body.depositAction) || ""));
  const isDebtCollection = requestedReceiptPurpose === DEBT_COLLECTION_PURPOSE;
  const isPartnerCollection = requestedReceiptPurpose === PARTNER_COLLECTION_PURPOSE;
  const requestedDebtReference = isDebtCollection
    ? (body.debtReference === undefined ? (current.debtReference || "") : cleanText(body.debtReference).toUpperCase())
    : "";
  const explicitDepositAction = current.voucherType !== "RECEIPT" || isDebtCollection || isPartnerCollection
    ? null
    : (requestedReceiptPurpose || null);
  // Kiểm mục đích thu (và tự suy từ danh mục đặt cọc) nằm dưới, sau khi đã tra được danh mục.

  if (branchCode !== current.branchCode) {
    return NextResponse.json(
      { error: "Không thể đổi cửa hàng của chứng từ đã tạo vì mã chứng từ gắn với cửa hàng. Hãy hủy phiếu và lập phiếu mới." },
      { status: 400 },
    );
  }
  if (formatYearMonth(voucherDate) !== formatYearMonth(current.voucherDate)) {
    return NextResponse.json(
      { error: "Không thể chuyển chứng từ sang tháng khác vì mã chứng từ gắn với tháng lập phiếu. Hãy hủy phiếu và lập phiếu mới." },
      { status: 400 },
    );
  }
  if (!branchCode || !moneySourceCode || amount <= 0 || !description) {
    return NextResponse.json({ error: "Thiếu chi nhánh, nguồn tiền, số tiền hoặc nội dung" }, { status: 400 });
  }

  try {
    assertBranchAccess(session, branchCode);
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Lỗi" }, { status: 403 });
  }

  // Chứng từ đã sinh xử lý cọc/công nợ thì sửa lại sẽ làm lệch số liệu -> chặn hẳn.
  // Phiếu cũ vẫn được giữ nguồn đã ngừng khi chỉ sửa nội dung khác. Chỉ nguồn được chọn mới
  // (hoặc khi chuyển phiếu sang cửa hàng khác) mới bắt buộc phải đang hoạt động.
  const requiresActiveSource = moneySourceCode !== current.moneySourceCode || branchCode !== current.branchCode;
  const selectedSource = await prisma.masterDataItem.findFirst({
    where: {
      type: "MONEY_SOURCE",
      code: moneySourceCode,
      ...(requiresActiveSource ? { status: "ACTIVE" } : {}),
    },
  });
  if (!selectedSource || !moneySourceMatchesBranch(selectedSource, branchCode)) {
    return NextResponse.json({ error: `Nguồn tiền [${moneySourceCode}] không tồn tại, đã ngừng hoặc không thuộc cửa hàng đã chọn` }, { status: 400 });
  }

  const currentChannel = normalizeVoucherDocumentChannel(current.documentChannel);
  if (!moneySourceMatchesDocumentChannel(selectedSource.group, currentChannel)) {
    return NextResponse.json({
      error: currentChannel === "BANK"
        ? "Chứng từ ngân hàng chỉ được chọn nguồn tiền thuộc nhóm Ngân hàng"
        : "Phiếu thu/chi tiền mặt chỉ được chọn nguồn tiền mặt",
    }, { status: 400 });
  }

  // Không cho gỡ danh mục khỏi phiếu: xoá phân loại là tái sinh dòng "Chưa phân loại".
  // Phiếu lịch sử chưa có danh mục vẫn sửa được các trường khác, nhưng đã đụng vào ô
  // danh mục thì phải chọn một loại cụ thể.
  if (body.categoryCode !== undefined && !categoryCode) {
    return NextResponse.json({ error: "Phiếu thu/chi bắt buộc chọn Khoản mục thu/chi" }, { status: 400 });
  }
  let voucherCategory: { code: string; name: string } | null = null;
  if (categoryCode) {
    const categoryCheck = await validateVoucherCategory(current.voucherType, categoryCode);
    if (categoryCheck.error) return NextResponse.json({ error: categoryCheck.error }, { status: 400 });
    voucherCategory = categoryCheck.category;
  }
  if (pnlItemCode) {
    const pnlItemError = await validateVoucherPnlItem(
      current.voucherType,
      pnlItemCode,
      pnlItemCode !== current.pnlItemCode,
    );
    if (pnlItemError) return NextResponse.json({ error: pnlItemError }, { status: 400 });
  }

  // Nội dung chi "Chi hộ". Phiếu đã mang debtAction khác (SETTLE sinh từ import sao kê) giữ
  // nguyên: form thu/chi không phải chỗ đổi cách gạch nợ của phiếu đó.
  const debtAction = current.voucherType === "RECEIPT"
    ? (isDebtCollection ? "SETTLE" : isPartnerCollection ? PARTNER_COLLECTION_ACTION : null)
    // Phiếu chi gạch nợ nhà cung cấp (sinh từ import sao kê) không đổi qua form thu/chi.
    : (current.debtAction === "SETTLE"
        ? "SETTLE"
        : (body.debtAction === undefined
            ? current.debtAction
            : (normalizePaymentPurpose(current.voucherType, body.debtAction) || null)));
  const isAdvanceReceivable = debtAction === ADVANCE_RECEIVABLE_ACTION;
  const isPrepaidAllocation = debtAction === PREPAID_ALLOCATION_ACTION;
  const requestedReceivablePartner = isAdvanceReceivable
    ? (body.receivablePartnerCode === undefined
        ? (current.receivablePartnerCode || "")
        : cleanText(body.receivablePartnerCode).toUpperCase())
    : "";
  // Lịch phân bổ được xoá và dựng lại theo số liệu mới trong cùng transaction sửa phiếu
  // (revert -> update -> apply), nên số kỳ/kỳ bắt đầu sửa được như mọi trường khác.
  const allocationMonths = isPrepaidAllocation
    ? normalizeAllocationMonths(body.allocationMonths === undefined ? current.allocationMonths : body.allocationMonths)
    : 0;
  const allocationStartPeriod = isPrepaidAllocation
    ? (body.allocationStartPeriod === undefined ? (current.allocationStartPeriod || "") : cleanText(body.allocationStartPeriod))
    : "";
  const paymentPurposeError = validatePaymentPurpose(current.voucherType, debtAction, requestedReceivablePartner, {
    months: allocationMonths,
    startPeriod: allocationStartPeriod,
    pnlItemCode,
  });
  if (paymentPurposeError) return NextResponse.json({ error: paymentPurposeError }, { status: 400 });
  if ((isAdvanceReceivable || isPrepaidAllocation) && allocationCount > 0) {
    return NextResponse.json({
      error: isPrepaidAllocation
        ? "Phiếu chi nhiều đối tác chưa dùng được nội dung Chi trả trước. Hãy hủy phiếu và lập phiếu riêng cho khoản cần phân bổ."
        : "Phiếu chi nhiều đối tác chưa dùng được nội dung Chi hộ. Hãy hủy phiếu và lập phiếu chi hộ riêng.",
    }, { status: 400 });
  }
  let receivablePartner: { code: string; name: string } | null = null;
  if (isAdvanceReceivable) {
    receivablePartner = await prisma.masterDataItem.findFirst({
      where: {
        type: "PARTNER",
        code: requestedReceivablePartner,
        // Phiếu cũ vẫn giữ được đối tác đã ngừng khi chỉ sửa nội dung khác.
        ...(requestedReceivablePartner === current.receivablePartnerCode ? {} : { status: "ACTIVE" }),
        deletedAt: null,
      },
      select: { code: true, name: true },
    });
    if (!receivablePartner) {
      return NextResponse.json({ error: `Đối tác sẽ trả lại tiền [${requestedReceivablePartner}] không tồn tại hoặc đã ngừng hoạt động` }, { status: 400 });
    }
  }

  const depositAction = isDebtCollection || isPartnerCollection
    ? null
    : (deriveReceiptDepositAction(current.voucherType, explicitDepositAction || "", voucherCategory) || null);
  const purposeError = validateReceiptPurpose(
    current.voucherType,
    isDebtCollection ? DEBT_COLLECTION_PURPOSE : isPartnerCollection ? PARTNER_COLLECTION_PURPOSE : depositAction,
    partnerCode,
    requestedDebtReference,
  );
  if (purposeError) {
    return NextResponse.json({
      error: depositAction && !explicitDepositAction
        ? `Danh mục [${categoryCode}] là thu tiền cọc nên phiếu sẽ theo dõi cọc: ${purposeError}`
        : purposeError,
    }, { status: 400 });
  }

  const hasPartner = Boolean(partnerCode) || (Boolean(partnerName) && !isUndeclaredPartnerName(partnerName));
  if (!hasPartner && allocationCount === 0) {
    const partnerRequirement = voucherPartnerRequirement({ depositAction, debtAction, category: voucherCategory });
    if (partnerRequirement) return NextResponse.json({ error: partnerRequirement }, { status: 400 });
  }

  const [currentPeriodLocked, nextPeriodLocked] = await Promise.all([
    isPeriodLocked(current.voucherDate, current.branchCode),
    isPeriodLocked(voucherDate, branchCode),
  ]);
  if (currentPeriodLocked || nextPeriodLocked) {
    return NextResponse.json({ error: "Kỳ kế toán đã khóa, không thể sửa chứng từ" }, { status: 400 });
  }

  const data = {
    voucherDate,
    shift: shiftValue,
    depositAction,
    depositCode: depositAction ? (body.depositCode === undefined ? current.depositCode : (cleanText(body.depositCode) || null)) : null,
    partnerCode,
    partnerName: partnerName || UNDECLARED_PARTNER_NAME,
    recipientName,
    branchCode,
    moneySourceCode,
    categoryCode: categoryCode || null,
    pnlItemCode: isAdvanceReceivable ? null : (pnlItemCode || null),
    departmentCode: isAdvanceReceivable ? null : departmentCode,
    debtAction,
    debtReference: current.voucherType === "RECEIPT" ? (requestedDebtReference || null) : current.debtReference,
    receivablePartnerCode: receivablePartner?.code || null,
    receivablePartnerName: receivablePartner?.name || null,
    allocationMonths: allocationMonths || null,
    allocationStartPeriod: allocationStartPeriod || null,
    amount,
    description,
  };

  // Khoá dòng chứng từ rồi hoàn tác - cập nhật - áp dụng lại - audit trong đúng một
  // transaction. Bất kỳ bước nào lỗi đều rollback, không để phiếu treo ở DRAFT.
  let voucher;
  let bankSync: BankStatementSyncResult | null = null;
  try {
    voucher = await prismaRaw.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "FinancialVoucher" WHERE "id" = ${id} FOR UPDATE`;
      const latest = await tx.financialVoucher.findUnique({ where: { id } });
      if (!latest || latest.deletedAt) throw new VoucherConflictError("Không tìm thấy chứng từ hoặc chứng từ đã bị xóa");
      if (latest.updatedAt.getTime() !== expectedUpdatedAt.getTime()) {
        throw new VoucherConflictError("Phiếu đã được người khác cập nhật. Vui lòng tải lại trước khi tiếp tục.");
      }

      // Truyền bản mới sang: sửa phiếu là hoàn tác rồi áp lại ngay, nên khoản phải thu chi hộ
      // đã thu lại một phần vẫn giữ được nếu chủ nợ và cửa hàng không đổi.
      if (latest.status === "APPROVED") {
        await revertVoucherSideEffects(tx, latest, {
          branchCode: data.branchCode,
          debtAction: data.debtAction,
          receivablePartnerCode: data.receivablePartnerCode,
        }, session.name);
      }

      const updated = await tx.financialVoucher.update({
        where: { id },
        data: {
          ...data,
          ...(latest.status === "APPROVED" ? { status: "APPROVED", approvedBy: session.name } : {}),
        },
      });

      // Thay dòng sau khi đã hoàn tác gạch nợ cũ và trước khi áp lại: gạch nợ đọc từ bảng này.
      if (nextAllocations) {
        await tx.voucherAllocation.deleteMany({ where: { voucherId: id } });
        await tx.voucherAllocation.createMany({ data: allocationRows(id, nextAllocations) });
      }

      if (latest.status === "APPROVED") await applyVoucherSideEffects(tx, updated, session.name);

      // Phiếu sinh từ sao kê: số tiền nằm cả ở dòng sổ sao kê, không đồng bộ thì màn
      // Sổ sao kê ngân hàng và vế chuyển khoản của báo cáo thu chi vẫn giữ số cũ.
      bankSync = await syncReconciledBankStatement(tx, updated, session.name);

      await tx.auditLog.create({
        data: buildAuditLogData({
          session,
          module: "VOUCHERS",
          action: latest.status === "APPROVED"
            ? (requiresPastEditReason ? "UPDATE_PAST_AUTO_REAPPROVED" : "UPDATE_SAME_DAY_AUTO_REAPPROVED")
            : "UPDATE_DRAFT",
          entityType: "FinancialVoucher",
          entityId: updated.id,
          entityCode: updated.code,
          branchCode: updated.branchCode,
          message: requiresPastEditReason ? editReason : null,
          metadata: {
            reason: requiresPastEditReason ? editReason : null,
            previousApprovedBy: latest.approvedBy,
            autoReapprovedBy: latest.status === "APPROVED" ? session.name : null,
            bankStatementSync: bankSync,
            ...(nextAllocations ? {
              allocationsBefore: currentAllocations.map((line) => ({ partnerCode: line.partnerCode, amount: line.amount, debtReference: line.debtReference })),
              allocationsAfter: nextAllocations.map((line) => ({ partnerCode: line.partnerCode, amount: line.amount, debtReference: line.debtReference })),
            } : {}),
            before: { voucherDate: latest.voucherDate, shift: latest.shift, partnerCode: latest.partnerCode, partnerName: latest.partnerName, branchCode: latest.branchCode, moneySourceCode: latest.moneySourceCode, categoryCode: latest.categoryCode, pnlItemCode: latest.pnlItemCode, departmentCode: latest.departmentCode, debtAction: latest.debtAction, receivablePartnerCode: latest.receivablePartnerCode, amount: latest.amount, description: latest.description },
            after: { voucherDate, shift: shiftValue, partnerCode, partnerName, branchCode, moneySourceCode, categoryCode, pnlItemCode, departmentCode: data.departmentCode, debtAction, receivablePartnerCode: receivablePartner?.code || null, amount, description },
          },
        }),
      });

      return updated;
    });
  } catch (e) {
    if (e instanceof VoucherRevertError) return NextResponse.json({ error: e.message }, { status: 400 });
    // Sửa phiếu đã duyệt sẽ áp lại hệ quả (gạch nợ, cọc, chi hộ). Hỏng ở bước này là lỗi
    // dữ liệu người dùng nhập — phải nói rõ hỏng ở đâu, không nuốt thành 500.
    if (e instanceof VoucherSideEffectError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof ReconciliationSyncError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof VoucherConflictError) return NextResponse.json({ error: e.message }, { status: 409 });
    throw e;
  }

  return NextResponse.json(voucher);
}

type StatusChangeResult = { ok: boolean; code?: string; error?: string };

async function lockVoucherRow(tx: RawTxClient, id: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id"
    FROM "FinancialVoucher"
    WHERE "id" = ${id}
    FOR UPDATE
  `;
  if (rows.length === 0) throw new VoucherConflictError("Chứng từ không còn tồn tại.");
}

function pastVoucherReasonError(voucherDate: Date, reason: string | null, actionLabel: string) {
  if (isSameCalendarDay(voucherDate, new Date())) return null;
  if ((reason || "").trim()) return null;
  return `Vui lòng nhập lý do để ${actionLabel} chứng từ ngày cũ.`;
}

/**
 * Đổi trạng thái một chứng từ. Tách riêng để nút đơn lẻ và thao tác hàng loạt dùng
 * chung đúng một bộ quy tắc, và để hàng loạt báo được lỗi của từng phiếu.
 */
async function changeVoucherStatus(
  session: DemoSession,
  id: string,
  status: string,
  reason: string | null,
): Promise<StatusChangeResult> {
  const current = await prisma.financialVoucher.findUnique({ where: { id } });
  if (!current) return { ok: false, error: "Không tìm thấy chứng từ" };
  if (current.deletedAt) return { ok: false, code: current.code, error: "Chứng từ đã nằm trong Thùng rác" };

  try {
    assertBranchAccess(session, current.branchCode);
  } catch (e) {
    return { ok: false, code: current.code, error: e instanceof Error ? e.message : "Không có quyền chi nhánh" };
  }

  if (status === "APPROVED" && !["DRAFT", "PENDING_REVIEW"].includes(current.status)) {
    return { ok: false, code: current.code, error: "Chỉ duyệt được chứng từ đang ở trạng thái Bản nháp hoặc Chờ duyệt" };
  }
  if (current.status === "CANCELLED") {
    return { ok: false, code: current.code, error: "Chứng từ đã hủy, không thể đổi trạng thái" };
  }

  // Bỏ duyệt/hủy chứng từ của ngày trước cũng nằm trong cửa sổ sửa như thao tác sửa.
  if (status !== "APPROVED") {
    const windowError = voucherEditWindowError(
      current.voucherDate,
      canEditPastVoucher(session),
      new Date(),
      status === "DRAFT" ? "bỏ duyệt" : "hủy",
    );
    if (windowError) return { ok: false, code: current.code, error: windowError };
    const reasonError = pastVoucherReasonError(
      current.voucherDate,
      reason,
      status === "DRAFT" ? "bỏ duyệt" : "hủy",
    );
    if (reasonError) return { ok: false, code: current.code, error: reasonError };
  }
  if (status === "APPROVED" && await isPeriodLocked(current.voucherDate, current.branchCode)) {
    return { ok: false, code: current.code, error: "Kỳ kế toán đã khóa, không thể duyệt chứng từ" };
  }

  // Bỏ duyệt: đưa chứng từ về bản nháp để sửa lại, đồng thời trả lại mọi hệ quả
  // mà lần duyệt trước đã sinh ra (tiền cọc, công nợ, khoản phân bổ).
  if (status === "DRAFT") {
    if (current.status !== "APPROVED") {
      return { ok: false, code: current.code, error: "Chỉ bỏ duyệt được chứng từ đang ở trạng thái đã duyệt" };
    }
    if (await isPeriodLocked(current.voucherDate, current.branchCode)) {
      return { ok: false, code: current.code, error: "Kỳ kế toán đã khóa, không thể bỏ duyệt chứng từ" };
    }

    try {
      const result = await prismaRaw.$transaction(async (tx) => {
        await lockVoucherRow(tx, id);
        const latest = await tx.financialVoucher.findUnique({ where: { id } });
        if (!latest || latest.deletedAt || latest.status !== "APPROVED") {
          throw new VoucherConflictError("Trạng thái chứng từ vừa thay đổi. Vui lòng tải lại danh sách.");
        }
        await revertVoucherSideEffects(tx, latest, null, session.name);
        const reverted = await tx.financialVoucher.update({ where: { id }, data: { status: "DRAFT", approvedBy: null } });
        await reopenReconciliationForReview(tx, "VOUCHER", id);
        return { reverted, previousApprovedBy: latest.approvedBy };
      });

      await writeAuditLog({
        session,
        module: "VOUCHERS",
        action: "UNAPPROVE_VOUCHER",
        entityType: "FinancialVoucher",
        entityId: result.reverted.id,
        entityCode: result.reverted.code,
        branchCode: result.reverted.branchCode,
        metadata: {
          amount: result.reverted.amount,
          previousApprovedBy: result.previousApprovedBy,
          depositAction: result.reverted.depositAction,
          debtAction: result.reverted.debtAction,
          allocationMonths: result.reverted.allocationMonths,
          reason,
        },
      });
      return { ok: true, code: result.reverted.code };
    } catch (e) {
      if (e instanceof VoucherRevertError) return { ok: false, code: current.code, error: e.message };
      if (e instanceof VoucherSideEffectError) return { ok: false, code: current.code, error: e.message };
      if (e instanceof VoucherConflictError) return { ok: false, code: current.code, error: e.message };
      throw e;
    }
  }

  try {
    const result = await prismaRaw.$transaction(async (tx) => {
      await lockVoucherRow(tx, id);
      const latest = await tx.financialVoucher.findUnique({ where: { id } });
      if (!latest || latest.deletedAt) {
        throw new VoucherConflictError("Chứng từ không còn khả dụng. Vui lòng tải lại danh sách.");
      }
      if (status === "APPROVED" && !["DRAFT", "PENDING_REVIEW"].includes(latest.status)) {
        throw new VoucherConflictError("Chứng từ đã được xử lý bởi một yêu cầu khác. Vui lòng tải lại danh sách.");
      }
      if (status === "APPROVED") await applyVoucherSideEffects(tx, latest, session.name);
      const voucher = await tx.financialVoucher.update({
        where: { id },
        data: { status, approvedBy: status === "APPROVED" ? session.name : null },
      });
      if (status === "APPROVED") await completePendingReconciliation(tx, "VOUCHER", id);
      if (status === "CANCELLED") {
        await releasePendingReconciliation(tx, "VOUCHER", id, `Phiếu ${latest.code} đã bị hủy; chờ đối soát thủ công`);
      }
      return { voucher, previousStatus: latest.status };
    });

    await writeAuditLog({
      session,
      module: "VOUCHERS",
      action: status === "APPROVED" ? "APPROVE_VOUCHER" : "CHANGE_VOUCHER_STATUS",
      entityType: "FinancialVoucher",
      entityId: result.voucher.id,
      entityCode: result.voucher.code,
      branchCode: result.voucher.branchCode,
      metadata: {
        amount: result.voucher.amount,
        previousStatus: result.previousStatus,
        nextStatus: status,
        reason,
      },
    });
    return { ok: true, code: result.voucher.code };
  } catch (e) {
    if (e instanceof VoucherSideEffectError) return { ok: false, code: current.code, error: e.message };
    if (e instanceof VoucherConflictError) return { ok: false, code: current.code, error: e.message };
    throw e;
  }
}

export async function PATCH(request: Request) {
  try {
    const body = await request.json();
    // Không truyền action thì giữ nguyên hành vi cũ: duyệt/hủy chứng từ.
    const action = cleanText(body.action) || "STATUS_CHANGE";
    const documentChannel = normalizeVoucherDocumentChannel(body.documentChannel);
    const auth = requireMenuAction(request, documentChannel === "BANK" ? "/bank-vouchers" : "/vouchers", action === "UPDATE" ? "edit" : "approve");
    if (!auth.ok) return auth.response;

    const id = cleanText(body.id);
    const requestedIds = Array.isArray(body.ids) ? normalizeBulkVoucherIds(body.ids) : [];
    const channelIds = requestedIds.length > 0 ? requestedIds : (id ? [id] : []);
    if (!(await voucherIdsBelongToChannel(channelIds, documentChannel))) {
      return NextResponse.json({ error: "Chứng từ không thuộc màn hình/kênh đang thao tác. Vui lòng tải lại danh sách." }, { status: 400 });
    }
    if (action === "UPDATE") {
      if (!id) return NextResponse.json({ error: "Thiếu ID chứng từ" }, { status: 400 });
      return await updateVoucher(auth.session, id, body);
    }

    const status = cleanText(body.status) || "APPROVED";
    if (!["APPROVED", "CANCELLED", "DRAFT"].includes(status)) {
      return NextResponse.json({ error: "Trạng thái chứng từ không hợp lệ" }, { status: 400 });
    }
    const reason = cleanText(body.reason) || null;

    // Thao tác hàng loạt: chạy từng phiếu và trả về phiếu nào hỏng vì lý do gì,
    // thay vì bỏ dở cả lô khi gặp phiếu đầu tiên không hợp lệ.
    const ids = requestedIds;
    if (ids.length > 0) {
      if (ids.length > MAX_BULK_VOUCHERS) {
        return NextResponse.json({ error: `Chỉ được xử lý tối đa ${MAX_BULK_VOUCHERS} chứng từ mỗi lần.` }, { status: 400 });
      }
      const results: Array<StatusChangeResult & { id: string }> = [];
      for (const itemId of ids) {
        results.push({ id: itemId, ...(await changeVoucherStatus(auth.session, itemId, status, reason)) });
      }
      return NextResponse.json({
        total: results.length,
        succeeded: results.filter((row) => row.ok).length,
        failed: results.filter((row) => !row.ok),
      });
    }

    if (!id) return NextResponse.json({ error: "Thiếu ID chứng từ" }, { status: 400 });
    const result = await changeVoucherStatus(auth.session, id, status, reason);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
    return NextResponse.json(await prisma.financialVoucher.findUnique({ where: { id } }));
  } catch (error) {
    console.error("Error updating voucher:", error);
    if (error instanceof VoucherSideEffectError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    return NextResponse.json(
      { error: formatApiErrorMessage(error, "Không lưu được thay đổi do sự cố dữ liệu. Vui lòng thử lại.") },
      { status: 500 },
    );
  }
}

/** Xoá một chứng từ, dùng chung cho nút xoá đơn lẻ và xoá hàng loạt. */
async function deleteVoucherById(session: DemoSession, id: string, reason: string | null): Promise<StatusChangeResult> {
  const current = await prisma.financialVoucher.findUnique({ where: { id } });
  if (!current) return { ok: false, error: "Không tìm thấy chứng từ" };
  if (current.deletedAt) return { ok: false, code: current.code, error: "Chứng từ đã nằm trong Thùng rác" };

  try {
    assertBranchAccess(session, current.branchCode);
  } catch (e) {
    return { ok: false, code: current.code, error: e instanceof Error ? e.message : "Không có quyền chi nhánh" };
  }

  if (current.status === "POSTED") {
    return { ok: false, code: current.code, error: "Chứng từ đã ghi sổ, không thể xóa." };
  }
  const windowError = voucherEditWindowError(
    current.voucherDate,
    canEditPastVoucher(session),
    new Date(),
    "xoá",
  );
  if (windowError) return { ok: false, code: current.code, error: windowError };
  const reasonError = pastVoucherReasonError(current.voucherDate, reason, "xóa");
  if (reasonError) return { ok: false, code: current.code, error: reasonError };

  if (await isPeriodLocked(current.voucherDate, current.branchCode)) {
    return { ok: false, code: current.code, error: "Kỳ kế toán đã khóa, không thể xóa chứng từ" };
  }

  // Chứng từ duyệt ngay khi tạo nên hầu hết phiếu xoá đều đang ở trạng thái đã duyệt:
  // phải trả lại hệ quả (cọc, công nợ, phân bổ) rồi mới xoá, nếu không số dư sẽ lệch.
  if (current.status === "APPROVED") {
    try {
      await prismaRaw.$transaction(async (tx) => {
        await lockVoucherRow(tx, id);
        const latest = await tx.financialVoucher.findUnique({ where: { id } });
        if (!latest || latest.deletedAt || latest.status !== "APPROVED") {
          throw new VoucherConflictError("Trạng thái chứng từ vừa thay đổi. Vui lòng tải lại danh sách.");
        }
        await revertVoucherSideEffects(tx, latest, null, session.name);
        await tx.financialVoucher.update({ where: { id }, data: { status: "DRAFT", approvedBy: null } });
      });
    } catch (e) {
      if (e instanceof VoucherRevertError) return { ok: false, code: current.code, error: e.message };
      if (e instanceof VoucherConflictError) return { ok: false, code: current.code, error: e.message };
      throw e;
    }
  }

  try {
    await softDeleteRecord({ model: "FinancialVoucher", id, session, reason });
    await prismaRaw.$transaction((tx) =>
      releasePendingReconciliation(tx, "VOUCHER", id, `Phiếu ${current.code} đã bị xóa; chờ đối soát thủ công`),
    );
  } catch (e) {
    if (e instanceof SoftDeleteError) return { ok: false, code: current.code, error: e.message };
    throw e;
  }
  return { ok: true, code: current.code };
}

export async function DELETE(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const body = request.headers.get("content-type")?.includes("application/json")
      ? await request.json().catch(() => ({})) as Record<string, unknown>
      : {};
    const documentChannel = normalizeVoucherDocumentChannel(body.documentChannel || searchParams.get("channel"));
    const auth = requireMenuAction(request, documentChannel === "BANK" ? "/bank-vouchers" : "/vouchers", "delete");
    if (!auth.ok) return auth.response;
    const reason = cleanText(body.reason) || cleanText(searchParams.get("reason")) || null;
    const queryIds = cleanText(searchParams.get("ids")).split(",").filter(Boolean);
    const bodyIds = Array.isArray(body.ids) ? body.ids : [];
    // Ưu tiên payload JSON mới; query string cũ vẫn được giữ để tương thích các client đã triển khai.
    const ids = normalizeBulkVoucherIds(bodyIds.length > 0 ? bodyIds : queryIds);

    if (ids.length > 0) {
      if (!(await voucherIdsBelongToChannel(ids, documentChannel))) {
        return NextResponse.json({ error: "Danh sách có chứng từ không thuộc màn hình/kênh đang thao tác." }, { status: 400 });
      }
      if (ids.length > MAX_BULK_VOUCHERS) {
        return NextResponse.json({ error: `Chỉ được xử lý tối đa ${MAX_BULK_VOUCHERS} chứng từ mỗi lần.` }, { status: 400 });
      }
      const results: Array<StatusChangeResult & { id: string }> = [];
      for (const itemId of ids) {
        results.push({ id: itemId, ...(await deleteVoucherById(auth.session, itemId, reason)) });
      }
      return NextResponse.json({
        total: results.length,
        succeeded: results.filter((row) => row.ok).length,
        failed: results.filter((row) => !row.ok),
      });
    }

    const id = cleanText(body.id) || cleanText(searchParams.get("id"));
    if (!id) return NextResponse.json({ error: "Thiếu ID chứng từ" }, { status: 400 });
    if (!(await voucherIdsBelongToChannel([id], documentChannel))) {
      return NextResponse.json({ error: "Chứng từ không thuộc màn hình/kênh đang thao tác." }, { status: 400 });
    }
    const result = await deleteVoucherById(auth.session, id, reason);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof SoftDeleteError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Error deleting voucher:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
