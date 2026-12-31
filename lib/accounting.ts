import { documentCodeSeries } from "@/lib/voucher-code-generator";
import { AsyncLocalStorage } from "node:async_hooks";
import { prisma } from "@/lib/prisma";
import { debtTransferJournal } from "@/lib/debt-transfer";
import { addPeriod, businessError, isPeriodLocked, periodFromDate } from "@/lib/phase3";
import type { DemoSession } from "@/lib/auth-demo";
import { advanceReceivableCounterpartJournal, cashAccountFor, payableDebtDebitLine, pnlItemGroupLookup, voucherJournalLines } from "@/lib/voucher-accounting";
import { normalizeCategoryGroup } from "@/lib/voucher-rules";
import { moneySourceAccountCode } from "@/lib/money-sources";
import { effectiveMoneyTransferDate, effectiveMoneyTransferDateFilter } from "@/lib/money-transfer-date";
import { isCrossBranchTransfer, planMoneyTransferJournals } from "@/lib/internal-transfer";
import { internalPartnerCode } from "@/lib/cost-reallocation";
import { ADVANCE_RECEIVABLE_ACTION } from "@/lib/voucher-rules";
import { EMPLOYEE_ADVANCE_ACCOUNT, isAdvanceSettlementDebt } from "@/lib/employee-advance";
import { PROFIT_DISTRIBUTION_SOURCE } from "@/lib/profit-distribution";
import { equityOpeningJournalLines, isEquityOpeningType, OPENING_DIFFERENCE_ACCOUNT } from "@/lib/balance-sheet";
import { REVENUE_CHANNEL_PNL_ITEMS, revenuePosFees, revenuePosJournalLines } from "@/lib/revenue-pos-journal";
import { ensureRevenueCategories, type CategoryLookupClient } from "@/lib/revenue-source";
import { WALLET_FEE_PNL_ITEMS } from "@/lib/wallet-settlement-allocation";
import { roundJournalLines } from "@/lib/money-rounding";
import { splitWalletFeeByDay, walletFeeDayLines, walletFeeSourceId, walletFeeSourcePrefix, WALLET_FEE_SOURCE_TYPE } from "@/lib/wallet-fee-journal";
import { vietnamBusinessDayKey } from "@/lib/revenue-date";
import { branchGoLiveDay } from "@/lib/wallet-go-live";
import {
  COGS_PURCHASE_SOURCE_TYPES,
  INVENTORY_JOURNAL_TYPES,
  INVENTORY_COGS_PNL_ITEMS,
  RETIRED_COGS_PNL_ITEM_CODE,
  INVENTORY_COGS_START_DATE,
  INVENTORY_COGS_START_PERIOD,
  PACKAGING_EXPENSE_PNL_ITEM,
  UNIFORM_EXPENSE_PNL_ITEM,
  cogsPurchaseAccount,
  inventoryCogsActive,
  inventoryCogsParentGroup,
  inventoryCogsRegroupTarget,
  issuePnlItemAccount,
  planInventoryCogsJournal,
  type CogsRepostResult,
} from "@/lib/inventory-cogs";
import type { MoneyTransfer } from "@prisma/custom-client";
import { isFixedCostPnlGroupName } from "@/lib/pnl-ordering";
import { ISSUE_ALLOCATION_SOURCE, syncIssueAllocation } from "@/lib/uniform-allocation";
import { postAssetTransferJournals } from "@/lib/asset-transfer";

export const defaultAccounts = [
  { code: "1111", name: "Tiền mặt", accountType: "ASSET", normalBalance: "DEBIT", reportGroup: "CASH" },
  { code: "1121", name: "Tiền gửi ngân hàng", accountType: "ASSET", normalBalance: "DEBIT", reportGroup: "CASH" },
  { code: "131", name: "Phải thu đối tác", accountType: "ASSET", normalBalance: "DEBIT", reportGroup: "RECEIVABLE" },
  // Tạm ứng nhân viên (khách hỏi 04/10/2026): phiếu chi tạm ứng treo Nợ 141, nhân viên mua hàng
  // về hoàn ứng thì Nợ chi phí / Có 141 — không qua quỹ. Xem lib/employee-advance.ts.
  { code: "141", name: "Tạm ứng nhân viên", accountType: "ASSET", normalBalance: "DEBIT", reportGroup: "RECEIVABLE" },
  { code: "152", name: "Nguyên liệu và hàng tồn kho", accountType: "ASSET", normalBalance: "DEBIT", reportGroup: "INVENTORY" },
  { code: "211", name: "Tài sản cố định", accountType: "ASSET", normalBalance: "DEBIT", reportGroup: "FIXED_ASSET" },
  { code: "214", name: "Khấu hao lũy kế", accountType: "ASSET", normalBalance: "CREDIT", reportGroup: "ACCUMULATED_DEPRECIATION" },
  { code: "242", name: "Chi phí trả trước / CCDC", accountType: "ASSET", normalBalance: "DEBIT", reportGroup: "PREPAID_EXPENSE" },
  // Hai tài khoản nội bộ dùng cho phân bổ chi phí liên nhà hàng: nhà hàng trả hộ ghi 1368,
  // nhà hàng nhận chi phí ghi 3368. Xem toàn công ty thì hai vế triệt tiêu nhau.
  { code: "1368", name: "Phải thu nội bộ giữa các nhà hàng", accountType: "ASSET", normalBalance: "DEBIT", reportGroup: "RECEIVABLE" },
  { code: "331", name: "Phải trả nhà cung cấp", accountType: "LIABILITY", normalBalance: "CREDIT", reportGroup: "PAYABLE" },
  { code: "3368", name: "Phải trả nội bộ giữa các nhà hàng", accountType: "LIABILITY", normalBalance: "CREDIT", reportGroup: "PAYABLE" },
  { code: "334", name: "Phải trả người lao động", accountType: "LIABILITY", normalBalance: "CREDIT", reportGroup: "PAYROLL_PAYABLE" },
  { code: "335", name: "Chi phí phải trả", accountType: "LIABILITY", normalBalance: "CREDIT", reportGroup: "ACCRUAL" },
  { code: "338", name: "Bảo hiểm phải nộp", accountType: "LIABILITY", normalBalance: "CREDIT", reportGroup: "PAYROLL_PAYABLE" },
  { code: "3387", name: "Khách hàng ứng trước (tiền cọc)", accountType: "LIABILITY", normalBalance: "CREDIT", reportGroup: "CUSTOMER_ADVANCE" },
  { code: "3388", name: "Khấu trừ khác phải trả", accountType: "LIABILITY", normalBalance: "CREDIT", reportGroup: "OTHER_PAYABLE" },
  { code: "3335", name: "Thuế TNCN phải nộp", accountType: "LIABILITY", normalBalance: "CREDIT", reportGroup: "TAX_PAYABLE" },
  { code: "341", name: "Vay và nợ khác", accountType: "LIABILITY", normalBalance: "CREDIT", reportGroup: "LOAN" },
  { code: "411", name: "Vốn góp của chủ sở hữu", accountType: "EQUITY", normalBalance: "CREDIT", reportGroup: "EQUITY" },
  // Lợi nhuận chưa phân phối: chỉ mang số dư đầu kỳ khai tay; lợi nhuận phát sinh trên hệ thống
  // được bảng cân đối tự cộng vào dòng 421 (lib/balance-sheet.ts), không kết chuyển bằng bút toán.
  { code: "421", name: "Lợi nhuận sau thuế chưa phân phối", accountType: "EQUITY", normalBalance: "CREDIT", reportGroup: "RETAINED_EARNINGS" },
  // Đối ứng của mọi số dư đầu kỳ: khai đủ nguồn vốn thì về 0 (lib/balance-sheet.ts).
  { code: "4199", name: "Chênh lệch số dư đầu kỳ chưa phân loại", accountType: "EQUITY", normalBalance: "CREDIT", reportGroup: "OPENING_DIFFERENCE" },
  { code: "511", name: "Doanh thu bán hàng", accountType: "REVENUE", normalBalance: "CREDIT", reportGroup: "REVENUE" },
  { code: "632", name: "Giá vốn hàng bán", accountType: "COGS", normalBalance: "DEBIT", reportGroup: "COGS" },
  { code: "6421", name: "Chi phí nhân sự", accountType: "OPEX", normalBalance: "DEBIT", reportGroup: "PAYROLL" },
  { code: "6424", name: "Chi phí khấu hao", accountType: "OPEX", normalBalance: "DEBIT", reportGroup: "DEPRECIATION" },
  { code: "6428", name: "Chi phí vận hành khác", accountType: "OPEX", normalBalance: "DEBIT", reportGroup: "OPEX" },
  { code: "711", name: "Thu nhập khác", accountType: "OTHER_INCOME", normalBalance: "CREDIT", reportGroup: "OTHER_INCOME" },
  // Dòng "8. Chi phí khác" của KQKD vốn không có tài khoản nào đổ vào: phạt, bồi thường, lỗ
  // thanh lý đều bị nhét chung vào 6428 nên tỷ lệ OPEX/doanh thu phồng lên vì những khoản
  // không thuộc vận hành. Phiếu chi chọn hạng mục P&L nhóm Chi phí khác thì đi vào đây.
  { code: "811", name: "Chi phí khác", accountType: "OTHER_EXPENSE", normalBalance: "DEBIT", reportGroup: "OTHER_EXPENSE" },
];

export async function ensureDefaultAccounts() {
  await prisma.accountingAccount.createMany({ data: defaultAccounts, skipDuplicates: true });
  return prisma.accountingAccount.findMany({ where: { status: "ACTIVE" }, orderBy: { code: "asc" } });
}

export function periodBounds(period: string) {
  return { start: new Date(`${period}-01T00:00:00`), end: new Date(`${addPeriod(period, 1)}-01T00:00:00`) };
}

export function getAllowedBranches(session: DemoSession) {
  if (session.allowedBranches?.includes("ALL")) {
    return ["ALL", "TEMP_BYPASS"];
  }
  return session.allowedBranches || [];
}

export function canUseAllBranches(session: DemoSession) {
  if (session.allowedBranches?.includes("ALL")) return true;
  return (session.allowedBranches || []).length > 1;
}

export function requestedBranch(session: DemoSession, value: string) {
  const requested = (value || "ALL").trim().toUpperCase();
  if (session.allowedBranches?.includes("ALL")) {
    return requested;
  }
  const allowed = session.allowedBranches || [];
  if (requested === "ALL") {
    // Không trả "ALL" cho tài khoản bị giới hạn: các API hiểu "ALL" là bỏ lọc chi nhánh,
    // nên người được gán 2 cửa hàng sẽ nhìn thấy luôn cửa hàng thứ ba chưa được gán.
    return allowed[0] || "ALL";
  }
  return allowed.includes(requested) ? requested : (allowed[0] || "ALL");
}

export function assertBranchAccess(session: DemoSession, payloadBranch: string) {
  const requested = (payloadBranch || "").trim().toUpperCase();
  if (session.allowedBranches?.includes("ALL")) return;
  const allowedBranches = session.allowedBranches || [];
  if (!requested || requested === "ALL") return;
  if (!allowedBranches.includes(requested)) {
    // Ném BUSINESS để người dùng nhận đúng câu giải thích. Ném Error thường thì apiError coi là
    // lỗi hệ thống và trả "Internal Server Error" 500 — người bị chặn không hiểu vì sao.
    businessError(`Bạn không có quyền thao tác ngoài cửa hàng được phân công (${allowedBranches.join(", ")}).`);
  }
}

export function branchFilterForSession(session: DemoSession, value?: string) {
  const requested = (value || "ALL").trim().toUpperCase();
  if (session.allowedBranches?.includes("ALL")) {
    return requested === "ALL" ? {} : { branchCode: requested };
  }
  const allowed = session.allowedBranches || [];
  if (requested === "ALL") {
    return allowed.length > 1 ? { branchCode: { in: allowed } } : { branchCode: allowed[0] || "ALL" };
  }
  return allowed.includes(requested) ? { branchCode: requested } : { branchCode: allowed[0] || "ALL" };
}


type EntryLine = {
  accountCode: string;
  debit?: number;
  credit?: number;
  departmentCode?: string | null;
  partnerCode?: string | null;
  categoryCode?: string | null;
  pnlItemCode?: string | null;
  description?: string | null;
};

type EntryInput = {
  entryDate: Date;
  branchCode: string;
  sourceType: string;
  sourceId: string;
  sourceCode?: string | null;
  description: string;
  createdBy: string;
  lines: EntryLine[];
};

/**
 * Ngày ghi sổ của bút toán CUỐI KỲ (khấu hao, phân bổ trả trước): ngày 28 của chính kỳ đó.
 *
 * Những bút toán này không có chứng từ mang ngày riêng — chúng thuộc về cả kỳ. Lấy ngày bấm
 * nút thay cho ngày kỳ là bấm trễ sang tháng sau thì chi phí nhảy hẳn sang tháng đó.
 * Ngày 28 luôn tồn tại ở mọi tháng và không bao giờ tràn sang tháng khác khi đổi múi giờ.
 */
export function periodClosingEntryDate(period: string) {
  return new Date(`${period}-28T00:00:00`);
}

type AccrualScheduleWithAccrual = { id: string; period: string; amount: number; accrual: { code: string; name: string; branchCode: string; categoryCode: string; pnlItemCode: string | null; departmentCode?: string | null; sourceType: string | null } };

/**
 * Bút toán phân bổ của các kỳ đã "Ghi nhận". Dùng chung cho Đồng bộ ghi sổ và cho chính nút Ghi
 * nhận chi phí (từng kỳ / cả tháng): trước 03/11/2026 nút Ghi nhận chỉ đổi trạng thái, phải chờ
 * Đồng bộ ghi sổ mới có bút toán — khách Bỏ ghi nhận (xoá bút toán) rồi Ghi nhận lại kỳ 08, 09
 * là chi phí phân bổ biến mất khỏi Tổng hợp chi phí và P&L cho tới khi đồng bộ đúng kỳ đó.
 */
export async function postAccrualScheduleJournals(rows: AccrualScheduleWithAccrual[], actor: string) {
  // Vế Có phụ thuộc khoản này ĐÃ TRẢ TIỀN hay chưa:
  // - Sinh từ phiếu chi trả trước (sourceType VOUCHER): tiền đã ra quỹ và đang treo Nợ 242,
  //   nên mỗi kỳ phân bổ là rút dần 242 xuống. Ghi Có 335 ở đây sẽ đẻ ra một khoản phải trả
  //   ảo không ai trả, đồng thời 242 nằm treo mãi trên bảng cân đối.
  // - Sinh từ số dư đầu kỳ (sourceType OPENING_BALANCE, mã PB-DK-*): tiền cũng đã chi từ
  //   trước khi lên hệ thống và số dư đầu kỳ đã treo Nợ 242, nên vế Có cũng là 242. Khoản
  //   cũ tạo trước 10/09/2026 chưa có sourceType nên vẫn nhận diện thêm theo tiền tố mã.
  // - Sinh từ công nợ phải trả khai tay có phân bổ (sourceType DEBT): lúc ghi sổ công nợ đã
  //   treo Nợ 242 / Có 331, nên vế Có cũng là 242. Ghi 335 là nợ nhà cung cấp hai lần.
  // - Khai tay ở tab Trích trước (chưa chi tiền): vẫn là Có 335 — chi phí phải trả.
  const results: Awaited<ReturnType<typeof postJournalEntry>>[] = [];
  for (const row of rows) {
    // Phiếu xuất khác có phân bổ (INVENTORY_ISSUE): ghi sổ giá vốn đã treo Nợ 242 / Có 152.
    const alreadyPaid = row.accrual.sourceType === "VOUCHER"
      || row.accrual.sourceType === "DEBT"
      || row.accrual.sourceType === ISSUE_ALLOCATION_SOURCE
      || row.accrual.sourceType === "OPENING_BALANCE"
      || row.accrual.code.startsWith("PB-DK-");
    /**
     * Ngày bút toán = KỲ PHÂN BỔ của dòng lịch, KHÔNG phải `postedAt`.
     *
     * `postedAt` là lúc kế toán bấm "Ghi nhận phân bổ" — một dấu thời gian kiểm soát, không
     * phải ngày nghiệp vụ. Bấm trễ sang tháng sau là cả khoản phân bổ nhảy sang tháng đó:
     * kỳ phân bổ ghi 2026-08 mà chi phí lên Tổng hợp chi phí và P&L của tháng 9 (khách báo
     * 21/09/2026 — tiền thuê mặt bằng GS25 47.021.700 đ của kỳ 08 hiện ở tháng 9).
     * Dùng ngày 28 của chính kỳ đó, cùng quy ước với bút toán khấu hao lúc Đồng bộ ghi sổ.
     */
    results.push(await postJournalEntry({ entryDate: periodClosingEntryDate(row.period), branchCode: row.accrual.branchCode, sourceType: "ACCRUAL", sourceId: row.id, sourceCode: row.accrual.code, description: `Phân bổ ${row.accrual.name}`, createdBy: actor, lines: [{ accountCode: "6428", debit: row.amount, categoryCode: row.accrual.categoryCode, pnlItemCode: row.accrual.pnlItemCode, departmentCode: row.accrual.departmentCode }, { accountCode: alreadyPaid ? "242" : "335", credit: row.amount }] }));
  }
  return results;
}

/**
 * Bộ nhớ đệm cho MỘT lượt Đồng bộ ghi sổ (khách 03/11/2026: đồng bộ kỳ 09 ASA ~8.200 bút toán mất
 * 5 phút rưỡi). Mỗi bút toán trước đây tự đọc lại danh mục tài khoản (2 câu), trạng thái khoá kỳ và
 * bút toán cũ cùng nguồn — dù gần hết là "không đổi". Trong lượt đồng bộ: tài khoản nạp một lần,
 * khoá kỳ nhớ theo kỳ × cửa hàng, bút toán cũ của kỳ nạp sẵn một câu. Ngoài lượt đồng bộ (ghi từng
 * phiếu) không có store nên vẫn đọc thẳng như cũ.
 */
type ExistingJournal = Awaited<ReturnType<typeof findExistingJournal>>;
type PostingCache = { accounts: Map<string, string> | null; locks: Map<string, boolean>; entries: Map<string, NonNullable<ExistingJournal>> };
const postingCache = new AsyncLocalStorage<PostingCache>();

function findExistingJournal(sourceType: string, sourceId: string) {
  return prisma.journalEntry.findFirst({
    where: { sourceType, sourceId, deletedAt: undefined },
    include: { lines: true },
  });
}

async function accountIdsFor(codes: string[]) {
  const cache = postingCache.getStore();
  if (cache?.accounts && codes.every((code) => cache.accounts!.has(code))) return cache.accounts;
  const accounts = await ensureDefaultAccounts();
  const map = new Map(accounts.map((account) => [account.code, account.id]));
  if (cache) cache.accounts = map;
  return map;
}

async function periodLockedForPosting(date: Date, branchCode: string) {
  const cache = postingCache.getStore();
  if (!cache) return isPeriodLocked(date, branchCode);
  const key = `${periodFromDate(date)}|${branchCode}`;
  const known = cache.locks.get(key);
  if (known !== undefined) return known;
  const locked = await isPeriodLocked(date, branchCode);
  cache.locks.set(key, locked);
  return locked;
}

/**
 * Mã JE kế tiếp = số lớn nhất trong chuỗi "JE-YYMM-CH-<số>" (trước 2027: "JE-<số>") + 1, tính ngay trong Postgres. Trước đây kéo
 * TOÀN BỘ mã JE (46 nghìn dòng, 11/2026) về Node cho mỗi bút toán mới. Vẫn tính cả bút toán đã xoá
 * mềm (mã còn dính unique) và bỏ qua mã không theo dạng số (JE-PBCP-…) như nextSeqFromCodes.
 */
async function nextJournalEntryCode(entryDate: Date, branchCode: string) {
  const { head, format } = documentCodeSeries({ prefix: "JE", date: entryDate, branchCode, legacyHead: "JE-", legacyPad: 6 });
  const rows = await prisma.$queryRaw<Array<{ seq: number | bigint | null }>>`
    SELECT MAX(CAST(SUBSTRING("code" FROM ${head.length + 1}::int) AS BIGINT)) AS seq FROM "JournalEntry" WHERE "code" ~ ${`^${head}[0-9]+$`}`;
  return format(Number(rows[0]?.seq ?? 0) + 1);
}

export async function postJournalEntry(input: EntryInput) {
  /**
   * Tròn tới đồng NGAY TỪ ĐÂY, không để lớp ghi tự tròn từng dòng: tròn rời rạc làm hai vế
   * lệch nhau 1 đồng rồi bút toán rớt ngay ở câu kiểm tra Nợ/Có bên dưới. `roundJournalLines`
   * dồn phần dôi vào dòng lớn nhất của vế thiếu nên sổ luôn cân.
   */
  input = { ...input, lines: roundJournalLines(input.lines) };
  const debit = input.lines.reduce((sum, line) => sum + (line.debit || 0), 0);
  const credit = input.lines.reduce((sum, line) => sum + (line.credit || 0), 0);
  /**
   * Chứng từ 0 đ (tồn kho đầu kỳ có số lượng mà chưa có giá, CCDC nguyên giá 0, …) không có gì để
   * ghi sổ — bỏ qua. Trước 03/11/2026 rơi xuống câu "không cân" bên dưới rồi ném lỗi, cả lần Đồng
   * bộ ghi sổ dừng ngay ở số dư đầu kỳ: kỳ 08 ASA (38 dòng tồn kho đầu kỳ 0 đ import 27/10) không
   * ghi được phân bổ, khấu hao, lương… phía sau.
   */
  if (debit === 0 && credit === 0) return "SKIPPED_ZERO";
  if (Math.abs(debit - credit) > 0.5 || debit <= 0) businessError(`Bút toán ${input.sourceCode || input.sourceId} không cân Nợ/Có`);
  if (await periodLockedForPosting(input.entryDate, input.branchCode)) return "SKIPPED_LOCKED";
  const accountMap = await accountIdsFor(input.lines.map((line) => line.accountCode));
  const period = periodFromDate(input.entryDate);
  /**
   * Tìm CẢ bút toán đã xoá mềm (`deletedAt: undefined` bỏ lớp lọc): (sourceType, sourceId) là
   * unique tính cả bản đã xoá, bỏ sót là create đâm P2002 và cả lần Đồng bộ ghi sổ dừng giữa
   * chừng. Ca 20/10/2026: phí ví 31/07 NAM MÊ bị dọn mềm 24/09 rồi ghi lại -> đồng bộ kỳ 08 chết
   * trước khấu hao + phân bổ, P&L 08 mất toàn bộ phân bổ (CAPEX = 0). Bản đã xoá thì khôi phục.
   */
  // Bút toán nạp sẵn của lượt đồng bộ chỉ dùng một lần (lấy ra là bỏ khỏi đệm) — gọi lại cùng
  // nguồn trong lượt thì đọc thẳng, không bao giờ so với bản đã cũ.
  const cache = postingCache.getStore();
  const sourceKey = `${input.sourceType}:${input.sourceId}`;
  const prefetched = cache?.entries.get(sourceKey);
  if (prefetched) cache!.entries.delete(sourceKey);
  const existing = prefetched ?? await findExistingJournal(input.sourceType, input.sourceId);
  const lineData = input.lines.map((line) => {
    const accountId = accountMap.get(line.accountCode);
    if (!accountId) businessError(`Thiếu tài khoản ${line.accountCode}`);
    return { accountId, debit: line.debit || 0, credit: line.credit || 0, departmentCode: line.departmentCode || null, partnerCode: line.partnerCode || null, categoryCode: line.categoryCode || null, pnlItemCode: line.pnlItemCode || null, description: line.description || null };
  });
  if (existing) {
    const existingDebit = existing.lines.reduce((sum, line) => sum + line.debit, 0);
    const isSameLines = existing.lines.length === input.lines.length &&
      existing.lines.every((el) => {
        const matchingInput = input.lines.find((il) => {
          const accountId = accountMap.get(il.accountCode);
          return accountId === el.accountId
            && (il.debit || 0) === el.debit
            && (il.credit || 0) === el.credit
            && (il.departmentCode || null) === el.departmentCode
            && (il.partnerCode || null) === el.partnerCode
            && (il.categoryCode || null) === el.categoryCode
            && (il.pnlItemCode || null) === el.pnlItemCode;
        });
        return !!matchingInput;
      });
    if (!existing.deletedAt && Math.abs(existingDebit - debit) <= 0.5 && existing.period === period && isSameLines) return "SKIPPED_EXISTS";
    try {
      await prisma.$transaction(async (tx) => {
        await tx.journalLine.deleteMany({ where: { entryId: existing.id } });
        await tx.journalEntry.update({
          where: { id: existing.id },
          data: {
            entryDate: input.entryDate, period, branchCode: input.branchCode, sourceCode: input.sourceCode, description: input.description,
            deletedAt: null, deletedBy: null, lines: { create: lineData },
          },
        });
      });
    } catch (error) {
      // Bản nạp sẵn đã bị xoá giữa lượt đồng bộ (có người gỡ phiếu cùng lúc) -> đọc lại rồi ghi như mới.
      if (prefetched && (error as { code?: string })?.code === "P2025") return postJournalEntry(input);
      throw error;
    }
    return existing.deletedAt ? "CREATED" : "UPDATED";
  }
  // Bút toán bị xoá cứng ở nhiều luồng (bỏ duyệt phiếu, xoá phiếu phân bổ, rollback import)
  // nên COUNT tụt xuống sau mỗi lần xoá và cấp lại mã đang còn sống. Lấy max + 1 trong đúng
  // chuỗi "JE-": mã đã xoá để lại lỗ trống, nhưng không bao giờ đâm trúng mã đang tồn tại.
  // `deletedAt: undefined` để client không tự lọc mất bút toán đã xoá mềm: mã của chúng vẫn
  // nằm trong bảng và vẫn dính ràng buộc unique, bỏ qua là cấp lại đúng mã đó rồi vỡ ghi sổ.
  // MAX + 1 không giữ chỗ: hai luồng ghi cùng lúc (hai lượt đồng bộ, hoặc đồng bộ + người khác
  // lưu phiếu) lấy trùng một mã → P2002 trên `code`. Lấy lại mã mới và thử lại thay vì làm hỏng
  // cả lượt đồng bộ (khách 17/12/2026: kỳ 11 báo lỗi mỗi lần bấm lại).
  for (let attempt = 0; ; attempt++) {
    try {
      await prisma.journalEntry.create({
        data: {
          code: await nextJournalEntryCode(input.entryDate, input.branchCode),
          entryDate: input.entryDate,
          period,
          branchCode: input.branchCode,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          sourceCode: input.sourceCode,
          description: input.description,
          createdBy: input.createdBy,
          lines: { create: lineData },
        },
      });
      return "CREATED";
    } catch (error) {
      const err = error as { code?: string; meta?: { target?: unknown } };
      const target = Array.isArray(err.meta?.target) ? err.meta.target : [err.meta?.target];
      if (err.code !== "P2002" || !target.includes("code") || attempt >= 8) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 80));
    }
  }
}

/**
 * Danh mục Thu cho các dòng doanh thu tách riêng khi ghi sổ (Doanh thu SVC, Doanh thu thuế
 * GTGT, Điều chỉnh). Là nhóm doanh thu để lên dòng 1 của P&L, nhưng không theo dõi tồn kho.
 * Chỉ tạo khi thiếu; người dùng đã đổi tên trên màn Danh mục thì giữ nguyên tên của họ.
 */
/**
 * Ghi sổ MỘT phiếu điều tiền. Dùng chung cho Đồng bộ ghi sổ và các nút sửa phí quyết toán ví.
 *
 * Phiếu quyết toán ví có phí (cùng cửa hàng): vế tiền ghi ngày tiền về, vế phí tách ra ghi theo
 * TỪNG NGÀY DOANH THU (lib/wallet-fee-journal.ts). Mọi phiếu khác giữ một bút toán như cũ.
 *
 * Kỳ khoá: nếu BẤT KỲ ngày nào phiếu chạm tới (ngày tiền về, các ngày phí mới, các bút toán phí
 * cũ cần dọn) nằm trong kỳ đã khoá thì không đụng gì cả — ghi một nửa sẽ làm ví lệch hoặc phí
 * bị tính hai lần (vế phí cũ còn nằm trong bút toán tiền đã khoá).
 */
export async function postMoneyTransferJournals(
  row: MoneyTransfer,
  sourceByCode: Map<string, Parameters<typeof moneySourceAccountCode>[0]>,
  actor: string,
) {
  const transferDate = effectiveMoneyTransferDate(row);
  const input = {
    branchCode: row.branchCode,
    fromBranchCode: row.fromBranchCode,
    toBranchCode: row.toBranchCode,
    amount: row.amount,
    feeAmount: row.feeAmount,
    grabExpenseAmount: row.grabExpenseAmount,
    feeCategoryCode: row.feeCategoryCode,
    grabExpenseCategoryCode: row.grabExpenseCategoryCode,
    transferPurpose: row.transferPurpose,
    fromAccountCode: moneySourceAccountCode(sourceByCode.get(row.fromMoneySourceCode)),
    toAccountCode: moneySourceAccountCode(sourceByCode.get(row.toMoneySourceCode)),
    description: row.description,
  };
  const isWallet = row.transferPurpose === "WALLET_SETTLEMENT";
  const staleFeeEntries = isWallet
    ? await prisma.journalEntry.findMany({
        where: { sourceType: WALLET_FEE_SOURCE_TYPE, sourceId: { startsWith: walletFeeSourcePrefix(row.id) } },
        select: { id: true, sourceId: true, entryDate: true, branchCode: true },
      })
    : [];
  // Quyết toán ví luôn trong một cửa hàng; phiếu liên nhà hàng giữ nguyên một bút toán.
  const splitFee = isWallet && row.feeAmount > 0 && !isCrossBranchTransfer(row);

  if (!splitFee && staleFeeEntries.length === 0) {
    const results: string[] = [];
    for (const journal of planMoneyTransferJournals(input)) {
      results.push(await postJournalEntry({
        entryDate: transferDate,
        branchCode: journal.branchCode,
        sourceType: journal.sourceType,
        sourceId: row.id,
        sourceCode: row.code,
        description: journal.description || row.description,
        createdBy: actor,
        lines: journal.lines as EntryLine[],
      }));
    }
    return results;
  }

  let feeDays: ReturnType<typeof splitWalletFeeByDay> = [];
  if (splitFee) {
    const matches = await prisma.reconciliationMatch.findMany({
      where: { targetType: "WALLET_SETTLEMENT", targetId: row.id, deletedAt: null, bankTransaction: { deletedAt: null } },
      select: { bankTransaction: { select: { allocations: { select: { revenueDate: true, creditAmount: true, grossAmount: true, operationType: true, decreaseMoneySourceCode: true } } } } },
    });
    const lines = matches.flatMap((match) => match.bankTransaction.allocations)
      .filter((line) => line.revenueDate && line.creditAmount > 0 && line.operationType !== "OTHER_RECEIPT"
        && (!line.decreaseMoneySourceCode || line.decreaseMoneySourceCode === row.fromMoneySourceCode))
      .map((line) => ({ day: vietnamBusinessDayKey(line.revenueDate as Date), netAmount: line.creditAmount, grossAmount: line.grossAmount }));
    feeDays = splitWalletFeeByDay({
      feeAmount: row.feeAmount,
      grabExpenseAmount: row.grabExpenseAmount,
      lines,
      fallbackDay: vietnamBusinessDayKey(row.sourceReportDate || transferDate),
      goLiveDay: await branchGoLiveDay(row.branchCode),
    });
  }
  const dayDate = (day: string) => new Date(`${day}T00:00:00.000Z`);
  const keepIds = new Set(feeDays.map((day) => walletFeeSourceId(row.id, day.day)));
  const staleToRemove = staleFeeEntries.filter((entry) => !keepIds.has(entry.sourceId));
  const touched = [
    { date: transferDate, branchCode: row.branchCode },
    ...feeDays.map((day) => ({ date: dayDate(day.day), branchCode: row.branchCode })),
    ...staleToRemove.map((entry) => ({ date: entry.entryDate, branchCode: entry.branchCode })),
  ];
  for (const item of touched) {
    if (await isPeriodLocked(item.date, item.branchCode)) return ["SKIPPED_LOCKED"];
  }

  const results: string[] = [];
  // Vế tiền: cùng bút toán MONEY_TRANSFER như trước, chỉ bỏ phần phí ra.
  for (const journal of planMoneyTransferJournals({ ...input, feeAmount: splitFee ? 0 : input.feeAmount, grabExpenseAmount: splitFee ? 0 : input.grabExpenseAmount })) {
    results.push(await postJournalEntry({
      entryDate: transferDate,
      branchCode: journal.branchCode,
      sourceType: journal.sourceType,
      sourceId: row.id,
      sourceCode: row.code,
      description: journal.description || row.description,
      createdBy: actor,
      lines: journal.lines as EntryLine[],
    }));
  }
  for (const day of feeDays) {
    results.push(await postJournalEntry({
      entryDate: dayDate(day.day),
      branchCode: row.branchCode,
      sourceType: WALLET_FEE_SOURCE_TYPE,
      sourceId: walletFeeSourceId(row.id, day.day),
      sourceCode: row.code,
      description: `Phí quyết toán ví ${row.code} — doanh thu ngày ${day.day.split("-").reverse().join("/")}`,
      createdBy: actor,
      lines: walletFeeDayLines(day, input) as EntryLine[],
    }));
  }
  if (staleToRemove.length > 0) {
    await prisma.journalEntry.deleteMany({ where: { id: { in: staleToRemove.map((entry) => entry.id) } } });
    // Dọn bút toán phí cũ cũng là sổ thay đổi — đếm vào "cập nhật" trên màn Đồng bộ ghi sổ.
    results.push(...staleToRemove.map(() => "UPDATED"));
  }
  return results;
}

export async function ensureRevenueComponentCategories() {
  // Cùng một bộ với import doanh thu (lib/revenue-source.ts) để hai chỗ không lệch danh mục.
  await ensureRevenueCategories(prisma as unknown as CategoryLookupClient);
}

/**
 * Hạng mục P&L cho hai khoản phí quyết toán ví ("Chi phí quẹt thẻ", "Chi phí bán hàng qua app").
 * Bút toán phí đã mang sẵn mã hạng mục (lib/internal-transfer.ts); thiếu bản ghi danh mục thì
 * bảng P&L chỉ in được mã trơ "Hạng mục P&L [PNL_CP_QUETTHE]". Chỉ tạo khi thiếu — người dùng
 * đã đổi tên hoặc gắn nhóm khác trên màn Danh mục thì giữ nguyên khai báo của họ.
 */
export async function ensureWalletFeePnlItems() {
  // Danh mục Thu/Chi của hai khoản phí cũng phải có bản ghi: dòng phí mang sẵn categoryCode nên
  // thiếu danh mục thì các màn đọc theo khoản mục chỉ in được mã trơ "CHI_PHI_BAN_HANG_GRAB".
  for (const item of WALLET_FEE_PNL_ITEMS) {
    const existingCategory = await prisma.masterDataItem.findFirst({
      // deletedAt: undefined — mã đã xoá mềm vẫn giữ khoá unique (type, code): người dùng xoá thì
      // tôn trọng, không tạo lại (tạo lại sẽ lỗi trùng mã và làm hỏng cả lượt Đồng bộ ghi sổ).
      where: { type: "REVENUE_EXPENSE_CATEGORY", code: item.categoryCode, deletedAt: undefined },
      select: { id: true },
    });
    if (existingCategory) continue;
    await prisma.masterDataItem.create({
      data: {
        type: "REVENUE_EXPENSE_CATEGORY",
        code: item.categoryCode,
        name: item.name,
        group: "PAYMENT",
        status: "ACTIVE",
        note: "Tự tạo khi ghi sổ phí bán hàng (file doanh thu POS hoặc quyết toán ví)",
      },
    });
  }
  const codes = WALLET_FEE_PNL_ITEMS.map((item) => item.code);
  const existing = await prisma.masterDataItem.findMany({
    where: { type: "PNL_ITEM", code: { in: codes }, deletedAt: undefined },
    select: { code: true },
  });
  const present = new Set(existing.map((item) => item.code.toUpperCase()));
  const missing = WALLET_FEE_PNL_ITEMS.filter((item) => !present.has(item.code));
  if (missing.length === 0) return;
  // Nhóm cha: nhóm P&L loại OPEX đang có sẵn (Chi phí vận hành nhà hàng...). Chưa khai nhóm nào
  // thì để trống — hạng mục vẫn đứng đúng tên, chỉ nằm ở "Chưa gắn nhóm hạng mục P&L".
  const opexGroup = await prisma.masterDataItem.findFirst({
    where: { type: "PNL_GROUP", group: "OPEX", status: "ACTIVE" },
    orderBy: { code: "asc" },
    select: { code: true },
  });
  for (const item of missing) {
    await prisma.masterDataItem.create({
      data: {
        type: "PNL_ITEM",
        code: item.code,
        name: item.name,
        group: "OPEX",
        subGroup: opexGroup?.code || null,
        status: "ACTIVE",
        note: "Tự tạo khi ghi sổ phí quyết toán ví/sao kê ngân hàng",
      },
    });
  }
}

/**
 * Hạng mục P&L của kênh bán ("Doanh thu tại chỗ / mang về / giao hàng qua app"). Dòng Có 511 mang
 * sẵn mã này (lib/revenue-pos-journal.ts); thiếu bản ghi danh mục thì P&L chỉ in được mã trơ.
 * Nhóm cha là nhóm P&L loại REVENUE_SOURCE đang có sẵn. Chỉ tạo khi thiếu — người dùng đã đổi
 * tên trên màn Danh mục thì giữ nguyên khai báo của họ.
 */
export async function ensureRevenueChannelPnlItems() {
  const codes = REVENUE_CHANNEL_PNL_ITEMS.map((item) => item.code);
  // Tính cả mã đã xoá mềm (khách xoá PNL_DT_MANGVE 23/11/2026 → mọi lượt ghi sổ có doanh thu
  // lỗi P2002 "Internal Server Error", 16/12/2026).
  const existing = await prisma.masterDataItem.findMany({
    where: { type: "PNL_ITEM", code: { in: codes }, deletedAt: undefined },
    select: { code: true },
  });
  const present = new Set(existing.map((item) => item.code.toUpperCase()));
  const missing = REVENUE_CHANNEL_PNL_ITEMS.filter((item) => !present.has(item.code));
  if (missing.length === 0) return;
  const revenueGroup = await prisma.masterDataItem.findFirst({
    where: { type: "PNL_GROUP", group: "REVENUE_SOURCE", status: "ACTIVE" },
    orderBy: { code: "asc" },
    select: { code: true },
  });
  for (const item of missing) {
    await prisma.masterDataItem.create({
      data: {
        type: "PNL_ITEM",
        code: item.code,
        name: item.name,
        group: "REVENUE_SOURCE",
        subGroup: revenueGroup?.code || null,
        status: "ACTIVE",
        note: "Tự tạo khi ghi sổ doanh thu POS theo kênh bán",
      },
    });
  }
}

/**
 * Lượt Đồng bộ ghi sổ đang chạy trong tiến trình này. Một kỳ ~28 nghìn dòng doanh thu chạy
 * 40–45 phút: điện thoại ngắt kết nối giữa chừng nhưng máy chủ vẫn chạy tiếp, người dùng bấm lại
 * là hai lượt chồng nhau (khách 17/12/2026). Chặn lượt thứ hai cùng kỳ, báo lượt cũ vẫn đang chạy.
 */
const runningSyncs = new Map<string, { period: string; branchCode: string; actor: string; startedAt: Date }>();

function overlappingSync(period: string, branchCode: string) {
  for (const run of runningSyncs.values()) {
    if (run.period !== period) continue;
    if (run.branchCode === "ALL" || branchCode === "ALL" || run.branchCode === branchCode) return run;
  }
  return null;
}

export async function syncAccountingPeriod(period: string, branchCode: string, actor: string) {
  const running = overlappingSync(period, branchCode);
  if (running) {
    const [year, month] = period.split("-");
    const startedAt = running.startedAt.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Ho_Chi_Minh" });
    const minutes = Math.max(1, Math.round((Date.now() - running.startedAt.getTime()) / 60000));
    businessError(
      `Kỳ ${month}/${year} đang được đồng bộ ghi sổ (${running.actor} bấm lúc ${startedAt}, đã chạy ${minutes} phút). ` +
      "Lượt đó vẫn chạy tiếp trên máy chủ kể cả khi đã đóng trang — vui lòng chờ xong (kỳ nhiều doanh thu có thể mất 30–45 phút) rồi tải lại trang, không cần bấm lại.",
    );
  }
  const key = `${period}:${branchCode}:${Date.now()}:${Math.random()}`;
  runningSyncs.set(key, { period, branchCode, actor, startedAt: new Date() });
  try {
    return await runSyncAccountingPeriodLocked(period, branchCode, actor);
  } finally {
    runningSyncs.delete(key);
  }
}

async function runSyncAccountingPeriodLocked(period: string, branchCode: string, actor: string) {
  // Phí ví tính lại theo một công thức (doanh thu − tiền về từng ngày × ví) TRƯỚC khi ghi sổ, để
  // không ai phải bấm "Chạy lại" từng phiếu QTVI nữa (lib/wallet-fee-recalc.ts, khách 15/11/2026).
  // Nạp động: lib/wallet-fee-recalc → lib/reports → lib/accounting là vòng import.
  let walletFees: { updated: number; skipped: number } | null = null;
  try {
    const { recalcWalletFees } = await import("@/lib/wallet-fee-recalc");
    const recalc = await recalcWalletFees({ period, branchCode, actor });
    walletFees = { updated: recalc.updated, skipped: recalc.skipped.length };
  } catch (error) {
    console.error("Tính lại phí ví khi đồng bộ ghi sổ lỗi:", error);
  }
  const summary = await syncAccountingPeriodJournals(period, branchCode, actor);
  return { ...summary, walletFees };
}

async function syncAccountingPeriodJournals(period: string, branchCode: string, actor: string) {
  const { start, end } = periodBounds(period);
  // Nạp sẵn bút toán của kỳ (cả bản đã xoá mềm — cùng luật findExistingJournal). Bút toán nằm
  // ngoài kỳ mà nguồn thuộc kỳ này (hiếm) không có trong đệm thì postJournalEntry tự đọc thẳng.
  const entries = await prisma.journalEntry.findMany({
    where: { entryDate: { gte: start, lt: end }, ...(branchCode === "ALL" ? {} : { branchCode }), deletedAt: undefined },
    include: { lines: true },
  });
  const cache: PostingCache = { accounts: null, locks: new Map(), entries: new Map(entries.map((entry) => [`${entry.sourceType}:${entry.sourceId}`, entry])) };
  return postingCache.run(cache, () => runSyncAccountingPeriod(period, branchCode, actor));
}

async function runSyncAccountingPeriod(period: string, branchCode: string, actor: string) {
  const { start, end } = periodBounds(period);
  const branchFilter = branchCode === "ALL" ? {} : { branchCode };
  const results: string[] = [];
  const openingBalances = await prisma.openingBalance.findMany({ where: { period, status: { in: ["POSTED", "CONFIRMED"] }, ...(branchCode === "ALL" ? {} : { branchCode }) } });
  const openingSourceCodes = [...new Set(openingBalances.map((row) => row.moneySourceCode).filter((code): code is string => Boolean(code)))];
  const openingSources = openingSourceCodes.length > 0
    ? await prisma.masterDataItem.findMany({ where: { type: "MONEY_SOURCE", code: { in: openingSourceCodes } }, select: { code: true, group: true } })
    : [];
  const openingSourceGroups = new Map(openingSources.map((source) => [source.code, (source.group || "").toUpperCase()]));
  const assetGroups = await prisma.masterDataItem.findMany({ where: { type: "ASSET_GROUP" }, select: { code: true, group: true } });
  const assetGroupType = new Map(assetGroups.map((item) => [item.code, (item.group || "").toUpperCase()]));
  const isToolGroup = (code: string | null | undefined) => ["CCDC", "TOOL"].includes(assetGroupType.get(code || "") || "");
  for (const row of openingBalances) {
    // Nguồn vốn đầu kỳ (vốn góp, lợi nhuận chưa phân phối, vay): Nợ 4199 / Có tài khoản nguồn vốn.
    if (isEquityOpeningType(row.balanceType)) {
      const lines = equityOpeningJournalLines(row);
      if (lines.length === 0) continue;
      results.push(await postJournalEntry({
        entryDate: start,
        branchCode: row.branchCode,
        sourceType: "OPENING_BALANCE",
        sourceId: row.id,
        sourceCode: `${row.period}-${row.balanceType}`,
        description: row.note || `Số dư đầu kỳ ${row.balanceType}`,
        createdBy: actor,
        lines,
      }));
      continue;
    }
    /**
     * Tài sản/CCDC đầu kỳ: số dư là GIÁ TRỊ CÒN LẠI (`amount`). CCDC treo Nợ 242 đúng phần còn
     * lại chưa phân bổ — cùng tài khoản với CCDC mua mới. TSCĐ ghi Nợ 211 theo nguyên giá, Có 214
     * phần khấu hao đã trích trước khi lên hệ thống, để bảng cân đối có đủ nguyên giá lẫn hao mòn.
     * Nhóm tài sản khai ở cột Nguồn tiền (`moneySourceCode`) như từ trước tới nay.
     */
    if (row.balanceType === "ASSET") {
      const depreciated = row.depreciatedAmount || 0;
      const cost = row.originalCost ?? row.amount + depreciated;
      const lines: EntryLine[] = isToolGroup(row.moneySourceCode)
        ? [{ accountCode: "242", debit: row.amount, partnerCode: row.objectCode }, { accountCode: OPENING_DIFFERENCE_ACCOUNT, credit: row.amount }]
        : [
          { accountCode: "211", debit: cost, partnerCode: row.objectCode },
          ...(depreciated > 0 ? [{ accountCode: "214", credit: depreciated }] : []),
          { accountCode: OPENING_DIFFERENCE_ACCOUNT, credit: row.amount },
        ];
      // Tài sản đã phân bổ hết (còn 0 đ) thì CCDC không còn gì để treo — chỉ theo dõi hiện vật.
      if (lines.reduce((sum, line) => sum + (line.debit || 0), 0) <= 0) continue;
      results.push(await postJournalEntry({
        entryDate: start,
        branchCode: row.branchCode,
        sourceType: "OPENING_BALANCE",
        sourceId: row.id,
        sourceCode: `${row.period}-${row.balanceType}`,
        description: row.note || `Số dư đầu kỳ ${row.balanceType}`,
        createdBy: actor,
        lines,
      }));
      continue;
    }
    const sourceAccount = openingSourceGroups.get(row.moneySourceCode || "") === "BANK" ? "1121" : "1111";
    // PREPAID_EXPENSE là phần chi phí trả trước còn lại chưa phân bổ: tiền đã chi từ trước
    // khi lên hệ thống, nên phải treo Nợ 242 rồi rút dần qua các kỳ phân bổ. Rơi vào nhánh
    // mặc định (tài khoản tiền) thì số dư quỹ/ngân hàng đầu kỳ bị thổi lên đúng bằng khoản này.
    const assetAccount = row.balanceType === "AR" ? "131"
      : row.balanceType === "INVENTORY" ? "152"
      : row.balanceType === "ASSET" ? "211"
      : row.balanceType === "PREPAID_EXPENSE" ? "242"
      : sourceAccount;
    const isLiability = row.balanceType === "AP";
    const isCustomerDeposit = row.balanceType === "DEPOSIT";
    results.push(await postJournalEntry({
      entryDate: start,
      branchCode: row.branchCode,
      sourceType: "OPENING_BALANCE",
      sourceId: row.id,
      sourceCode: `${row.period}-${row.balanceType}`,
      description: row.note || `Số dư đầu kỳ ${row.balanceType}`,
      createdBy: actor,
      lines: isLiability
        ? [{ accountCode: OPENING_DIFFERENCE_ACCOUNT, debit: row.amount }, { accountCode: "331", credit: row.amount, partnerCode: row.objectCode }]
        : isCustomerDeposit
          // Cọc đầu kỳ là số nợ khách còn treo từ trước; tiền thực tế đã nằm trong số dư quỹ/ngân hàng nhập riêng.
          // Chỉ tái phân loại nguồn vốn, không ghi tăng tiền lần thứ hai.
          ? [{ accountCode: OPENING_DIFFERENCE_ACCOUNT, debit: row.amount }, { accountCode: "3387", credit: row.amount, partnerCode: row.objectCode }]
        : [{ accountCode: assetAccount, debit: row.amount, partnerCode: row.objectCode }, { accountCode: OPENING_DIFFERENCE_ACCOUNT, credit: row.amount }],
    }));
  }

  const assets = await prisma.assetRecord.findMany({ where: { ...branchFilter, purchaseDate: { gte: start, lt: end } } });
  const openingAssetCodes = new Set((await prisma.openingBalance.findMany({
    where: { balanceType: "ASSET", status: { in: ["POSTED", "CONFIRMED"] }, objectCode: { not: null } },
    select: { objectCode: true },
  })).map((row) => (row.objectCode || "").toUpperCase()));
  for (const row of assets) {
    // Đợt sinh ra từ phiếu điều chuyển nhà hàng: không phải lần mua mới, bút toán nằm ở phiếu
    // điều chuyển (ASSET_TRANSFER_OUT/_IN) — ghi tăng thêm là nhân đôi tài sản ở nhà hàng nhận.
    if (row.transferredFromId) {
      await prisma.journalEntry.deleteMany({ where: { sourceType: "ASSET_ACQUISITION", sourceId: row.id } });
      continue;
    }
    // Tài sản sinh từ số dư đầu kỳ đã có bút toán OPENING_BALANCE (Nợ 211/242) ngay bên trên —
    // ghi tăng thêm lần nữa là nhân đôi tài sản. Bản cũ chưa có openingBalanceId thì nhận theo
    // mã tài sản trùng một dòng số dư đầu kỳ loại ASSET.
    if (row.openingBalanceId || openingAssetCodes.has(row.code.toUpperCase())) {
      // Bút toán ghi tăng trùng do các lần đồng bộ trước sinh ra thì gỡ luôn.
      await prisma.journalEntry.deleteMany({ where: { sourceType: "ASSET_ACQUISITION", sourceId: row.id } });
      continue;
    }
    const isTool = ["CCDC", "TOOL"].includes(assetGroupType.get(row.assetGroup) || "");
    const payable = row.paymentStatus === "PAYABLE" || (row.paymentStatus === "UNSPECIFIED" && Boolean(row.supplierCode));
    results.push(await postJournalEntry({ entryDate: row.purchaseDate, branchCode: row.branchCode, sourceType: "ASSET_ACQUISITION", sourceId: row.id, sourceCode: row.code, description: `Ghi tăng tài sản ${row.name}`, createdBy: actor, lines: [{ accountCode: isTool ? "242" : "211", debit: row.originalCost, partnerCode: row.supplierCode }, { accountCode: payable ? "331" : "411", credit: row.originalCost, partnerCode: payable ? row.supplierCode : null }] }));
  }

  const revenues = await prisma.revenueImportRow.findMany({ where: { ...branchFilter, saleDate: { gte: start, lt: end } } });
  // Dòng doanh thu mang bộ phận (Bếp/Bar/FOH) sang bút toán 511 để P&L cắt được doanh thu
  // theo phòng ban — nền của báo cáo ngân sách nhân sự (feedback chị Bình 26/08/2026).
  // Có 511 tách ba phần: nhóm doanh thu của món = Doanh thu − Giảm giá, "Doanh thu SVC" = cột
  // SVC, "Doanh thu thuế GTGT" = cột Thuế (lib/revenue-pos-journal.ts). Danh mục cho hai dòng
  // tách riêng phải có sẵn, nếu không P&L hiện mã trơ "Nguồn thu [REV_SVC]".
  if (revenues.length > 0) {
    await ensureRevenueComponentCategories();
    await ensureRevenueChannelPnlItems();
    // File doanh thu khai phí sàn thì phí đi thẳng vào chi phí ngay từ bút toán doanh thu,
    // dùng chung hạng mục P&L với phí quyết toán ví để hai nguồn cộng vào cùng một dòng.
    if (revenues.some((row) => revenuePosFees(row).total > 0)) await ensureWalletFeePnlItems();
  }
  for (const row of revenues) {
    const lines = revenuePosJournalLines(row);
    // Dòng 0 đồng (đá, cà phê free, món tặng kèm...) có số lượng để rã kho nhưng không có tiền
    // để ghi sổ: bút toán Nợ 0 / Có 0 bị postJournalEntry chặn là "không cân" và làm hỏng cả
    // kỳ, nên bỏ qua thay vì đổ lỗi cho file POS.
    if (!lines.some((line) => (line.debit || 0) > 0)) {
      results.push("SKIPPED_ZERO");
      continue;
    }
    results.push(await postJournalEntry({ entryDate: row.saleDate, branchCode: row.branchCode, sourceType: "REVENUE_POS", sourceId: row.id, sourceCode: row.externalRef, description: `Doanh thu ${row.externalRef}`, createdBy: actor, lines }));
  }

  // Phiếu chi hộ nhà hàng khác ghi sổ ở CẢ hai cửa hàng (bên ứng tiền và bên được chi hộ),
  // nên khi ghi sổ một cửa hàng phải lấy thêm phiếu do cửa hàng bên kia lập.
  const voucherBranchFilter = branchCode === "ALL"
    ? {}
    : { OR: [{ branchCode }, { debtAction: ADVANCE_RECEIVABLE_ACTION, receivablePartnerCode: internalPartnerCode(branchCode) }] };
  const vouchers = await prisma.financialVoucher.findMany({ where: { ...voucherBranchFilter, voucherDate: { gte: start, lt: end }, status: "APPROVED" } });
  // Nhóm khoản mục quyết định phiếu chi vào chi phí, giá vốn hay tài sản.
  const [voucherCategories, pnlItems, pnlGroups, branchItems] = await Promise.all([
    prisma.masterDataItem.findMany({ where: { type: "REVENUE_EXPENSE_CATEGORY" } }),
    prisma.masterDataItem.findMany({ where: { type: "PNL_ITEM" } }),
    prisma.masterDataItem.findMany({ where: { type: "PNL_GROUP" }, select: { code: true, group: true } }),
    // Chỉ mã có trong danh mục Cửa hàng mới được coi là nhà hàng trong nhà; đối tác đặt mã
    // NB-<tên người> không được kéo bút toán sang một cửa hàng không tồn tại.
    prisma.masterDataItem.findMany({ where: { type: "BRANCH" }, select: { code: true } }),
  ]);
  const knownBranchCodes = branchItems.map((item) => item.code);
  const categoryGroupByCode = new Map(voucherCategories.map((item) => [item.code, normalizeCategoryGroup(item.group)]));
  // Nhóm THẬT trong danh mục, chưa qua normalizeCategoryGroup — định khoản phiếu thu cần phân
  // biệt "Nguồn doanh thu" với "Thu khác", hai thứ mà hàm chuẩn hoá gộp làm một.
  const revenueSourceCategoryCodes = new Set(
    voucherCategories.filter((item) => (item.group || "").toUpperCase() === "REVENUE_SOURCE").map((item) => item.code),
  );
  /**
   * Nhóm lớn (OPEX / COGS / OTHER_INCOME...) của một hạng mục P&L — đọc cả nhóm cha, vì hạng mục
   * thường chỉ chọn nhóm cha: đọc mỗi `item.group` thì hạng mục "Thu nhập khác" ra null, phiếu
   * rơi về 511/131 (khách báo 20/09/2026). Phiếu thu mang thẳng mã NHÓM cũng tra được.
   */
  const pnlItemGroupByCode = pnlItemGroupLookup(pnlItems, pnlGroups);
  for (const row of vouchers) {
    // Sao kê khớp doanh thu POS chỉ xác nhận dòng tiền; doanh thu và bút toán đối ứng
    // đã được ghi từ RevenueImportRow nên không được tạo thêm bút toán voucher.
    if (row.businessEffect === "SETTLEMENT") continue;
    const { lines } = voucherJournalLines(
      row,
      row.categoryCode ? categoryGroupByCode.get(row.categoryCode) ?? null : null,
      row.pnlItemCode ? pnlItemGroupByCode.get(row.pnlItemCode) ?? null : null,
      knownBranchCodes,
      { isRevenueSourceCategory: Boolean(row.categoryCode && revenueSourceCategoryCodes.has(row.categoryCode)) },
    );
    results.push(await postJournalEntry({ entryDate: row.voucherDate, branchCode: row.branchCode, sourceType: "VOUCHER", sourceId: row.id, sourceCode: row.code, description: row.description, createdBy: actor, lines }));
    // Vế đối ứng ở sổ nhà hàng được chi hộ: giảm phải trả NCC, tăng phải trả nội bộ.
    const counterpart = advanceReceivableCounterpartJournal(row, knownBranchCodes);
    if (counterpart) {
      results.push(await postJournalEntry({
        entryDate: row.voucherDate,
        branchCode: counterpart.branchCode,
        sourceType: "VOUCHER_COUNTERPART",
        sourceId: row.id,
        sourceCode: row.code,
        description: `${row.branchCode} chi hộ: ${row.description}`,
        createdBy: actor,
        lines: counterpart.lines as EntryLine[],
      }));
    } else {
      // Phiếu đổi đối tác thu lại khỏi nhà hàng (NB-NME -> NB-THOA, UNC-2608-ASA-00119): vế đối ứng
      // cũ ở sổ nhà hàng kia phải gỡ, nếu không Nợ 331 / Có 3368 210 triệu treo mãi (20/10/2026).
      const stale = await prisma.journalEntry.findMany({ where: { sourceType: "VOUCHER_COUNTERPART", sourceId: row.id }, select: { id: true, entryDate: true, branchCode: true } });
      const removable = [];
      for (const entry of stale) if (!(await isPeriodLocked(entry.entryDate, entry.branchCode))) removable.push(entry.id);
      if (removable.length > 0) await prisma.journalEntry.deleteMany({ where: { id: { in: removable } } });
    }
  }

  /**
   * Công nợ phải trả khai tay ở màn Công nợ Đối tác: chi phí ĐÃ phát sinh nhưng chưa trả tiền.
   * Không ghi sổ ở đây thì khoản đó không có mặt ở bất kỳ báo cáo nào — phiếu chi trả nợ sau
   * này chỉ ghi Nợ 331 ("trả nợ, không phải chi phí mới") nên chi phí biến mất luôn, còn Hạng
   * mục P&L khai trên khoản nợ thì chỉ nằm để nhìn.
   *
   * Lấy theo cờ `recognizeExpense` chứ không theo nguồn tạo nữa (19/09/2026). Công nợ sinh tự
   * động (lương, tài sản, nhập mua, điều chuyển chi phí, điều chuyển kho) chỉ là VẾ PHẢI TRẢ của
   * một nghiệp vụ đã có bút toán chi phí riêng, còn số dư đầu kỳ là khoản đã phát sinh từ kỳ
   * trước — cả hai để cờ false, ghi thêm ở đây là tính chi phí hai lần. Khoản khai tay và khoản
   * import khai rõ "phát sinh trong kỳ" thì bật cờ, và chỉ chúng mới vào P&L.
   *
   * Số tiền lấy `originalAmount`: chi phí ghi nhận một lần theo số gốc, các lần trả tiền sau đó
   * chỉ rút dần 331 xuống.
   */
  /**
   * Phiếu ĐIỀU CHỈNH QUỸ có khai khoản mục: khoản chênh vặt được ghi thẳng vào chi phí / thu
   * nhập khác thay vì chỉ nằm ở số dư quỹ.
   *
   * Dùng cho những khoản mà tiền đã lệch thật nhưng không có chứng từ nào đứng tên: khách
   * chuyển thiếu vài đồng, chênh lệch làm tròn khi nộp tiền, kiểm kê quỹ lệch (khách hỏi
   * 21/09/2026). Phiếu KHÔNG khai khoản mục thì vẫn không sinh bút toán — giữ nguyên cách hiểu
   * của những phiếu đã ghi từ trước.
   */
  const classifiedAdjustments = await prisma.cashbookAdjustment.findMany({
    where: {
      ...branchFilter,
      entryDate: { gte: start, lt: end },
      OR: [{ categoryCode: { not: null } }, { pnlItemCode: { not: null } }],
    },
  });
  for (const row of classifiedAdjustments) {
    const group = row.pnlItemCode
      ? pnlItemGroupByCode.get(row.pnlItemCode) ?? null
      : (row.categoryCode ? categoryGroupByCode.get(row.categoryCode) ?? null : null);
    const cashAccount = cashAccountFor(row.moneySourceCode);
    // Chi (Giảm): tiền ra khỏi quỹ mà không có phiếu chi -> ghi chi phí. Thu (Tăng): tiền vào
    // quỹ không có phiếu thu -> thu nhập khác. Cùng luật chọn tài khoản với phiếu thu/chi.
    const counterAccount = row.entryType === "PAYMENT"
      ? (group === "COGS" ? cogsPurchaseAccount(row.entryDate) : group === "OTHER_EXPENSE" ? "811" : "6428")
      : "711";
    // 152 là tồn kho (kỳ giá vốn theo kho), không mang hạng mục P&L.
    const adjustmentPnlItem = counterAccount === "152" ? null : row.pnlItemCode;
    const lines = row.entryType === "PAYMENT"
      ? [
        { accountCode: counterAccount, debit: row.amount, categoryCode: row.categoryCode, pnlItemCode: adjustmentPnlItem },
        { accountCode: cashAccount, credit: row.amount },
      ]
      : [
        { accountCode: cashAccount, debit: row.amount },
        { accountCode: counterAccount, credit: row.amount, categoryCode: row.categoryCode, pnlItemCode: row.pnlItemCode },
      ];
    results.push(await postJournalEntry({
      entryDate: row.entryDate,
      branchCode: row.branchCode,
      sourceType: "CASHBOOK_ADJUSTMENT",
      sourceId: row.id,
      sourceCode: row.code,
      description: row.description,
      createdBy: actor,
      lines,
    }));
  }

  const manualPayables = await prisma.debtRecord.findMany({
    where: {
      ...branchFilter,
      debtType: "PAYABLE",
      documentDate: { gte: start, lt: end },
      // Khoản khai tay có phân bổ theo kỳ vẫn phải ghi vế 331 (nếu không, trả tiền sau này rút
      // 331 xuống âm), chỉ là bên Nợ treo 242 thay vì vào chi phí — xem bên dưới.
      OR: [{ recognizeExpense: true }, { sourceType: "MANUAL", allocationMonths: { gt: 1 } }],
    },
  });
  for (const row of manualPayables) {
    const debtGroup = row.pnlItemCode
      ? pnlItemGroupByCode.get(row.pnlItemCode) ?? null
      : (row.categoryCode ? categoryGroupByCode.get(row.categoryCode) ?? null : null);
    // Cùng luật với phiếu chi: nhóm của hạng mục quyết định khoản nợ này là giá vốn, chi phí
    // vận hành hay tiền mua tài sản (không vào P&L). Khoản phân bổ theo kỳ treo 242, lịch
    // PB-<mã công nợ> rút dần vào chi phí từng kỳ.
    results.push(await postJournalEntry({
      entryDate: row.documentDate,
      branchCode: row.branchCode,
      sourceType: "DEBT_PAYABLE",
      sourceId: row.id,
      sourceCode: row.code,
      description: row.description,
      createdBy: actor,
      lines: [
        payableDebtDebitLine(row, debtGroup),
        // Hoàn ứng: chi phí cấn thẳng vào khoản tạm ứng nhân viên đang treo 141, không phải nợ NCC.
        { accountCode: isAdvanceSettlementDebt(row.sourceType) ? EMPLOYEE_ADVANCE_ACCOUNT : "331", credit: row.originalAmount, partnerCode: row.partnerCode },
      ],
    }));
  }

  // Chia lợi nhuận cho BOD (lib/profit-distribution.ts, khách 14/11/2026): giảm lợi nhuận chưa
  // phân phối, tăng phải trả đối tác — Nợ 421 / Có 331. Không qua P&L.
  const profitDistributions = await prisma.debtRecord.findMany({
    where: { ...branchFilter, debtType: "PAYABLE", sourceType: PROFIT_DISTRIBUTION_SOURCE, documentDate: { gte: start, lt: end } },
  });
  for (const row of profitDistributions) {
    results.push(await postJournalEntry({
      entryDate: row.documentDate,
      branchCode: row.branchCode,
      sourceType: PROFIT_DISTRIBUTION_SOURCE,
      sourceId: row.id,
      sourceCode: row.code,
      description: row.description,
      createdBy: actor,
      lines: [
        { accountCode: "421", debit: row.originalAmount, partnerCode: row.partnerCode },
        { accountCode: "331", credit: row.originalAmount, partnerCode: row.partnerCode },
      ],
    }));
  }

  // Phiếu chuyển công nợ phải trả A → B (lib/debt-transfer.ts): Nợ 331 (A) / Có 331 (B).
  const debtTransfers = await prisma.debtTransfer.findMany({ where: { ...branchFilter, documentDate: { gte: start, lt: end } } });
  for (const row of debtTransfers) results.push(await postJournalEntry(debtTransferJournal(row, actor)));

  /**
   * Công nợ PHẢI THU khai tay có nhóm hạng mục P&L thuộc Thu nhập khác (vd. OTHER_IN_VAT "Thu
   * nhập từ xuất VAT", khách chốt 26/09/2026): khoản thu đã phát sinh, đối tác chưa trả tiền.
   * Mặt gương của DEBT_PAYABLE bên trên — ghi Nợ 131 / Có 711 theo ngày chứng từ, dòng 711
   * mang mã nhóm để P&L cộng thẳng vào dòng nhóm đó (lib/reports.ts). Lúc thu tiền, phiếu thu
   * gạch nợ chỉ rút 131 nên không thành thu nhập hai lần.
   *
   * Chỉ nhóm OTHER_INCOME: phải thu gắn nhóm khác (doanh thu bán hàng...) đã có nguồn ghi sổ
   * riêng, ghi thêm ở đây là tính trùng.
   */
  const otherIncomeGroupCodes = pnlGroups
    .filter((group) => normalizeCategoryGroup(group.group) === "OTHER_INCOME")
    .map((group) => group.code);
  const incomeReceivables = otherIncomeGroupCodes.length === 0 ? [] : await prisma.debtRecord.findMany({
    where: {
      ...branchFilter,
      debtType: "RECEIVABLE",
      sourceType: "MANUAL",
      pnlGroupCode: { in: otherIncomeGroupCodes },
      documentDate: { gte: start, lt: end },
    },
  });
  for (const row of incomeReceivables) {
    results.push(await postJournalEntry({
      entryDate: row.documentDate,
      branchCode: row.branchCode,
      sourceType: "DEBT_RECEIVABLE",
      sourceId: row.id,
      sourceCode: row.code,
      description: row.description,
      createdBy: actor,
      lines: [
        { accountCode: "131", debit: row.originalAmount, partnerCode: row.partnerCode },
        { accountCode: "711", credit: row.originalAmount, partnerCode: row.partnerCode, categoryCode: row.categoryCode, pnlItemCode: row.pnlGroupCode },
      ],
    }));
  }

  // Điều chuyển có chênh lệch phải giảm đủ nguồn đi, tăng nguồn nhận theo số thực chuyển
  // và đưa phần chênh vào chi phí. Cùng một logic áp dụng cho phí ví và làm tròn tiền nộp.
  //
  // Phiếu liên nhà hàng ghi sổ ở CẢ hai cửa hàng nên phải lấy cả phiếu do cửa hàng bên kia
  // lập; mỗi bút toán tự kiểm kỳ khóa theo cửa hàng của chính nó trong postJournalEntry.
  const transferBranchFilter = branchCode === "ALL"
    ? {}
    : { OR: [{ branchCode }, { fromBranchCode: branchCode }, { toBranchCode: branchCode }] };
  const [moneyTransfers, transferMoneySources] = await Promise.all([
    prisma.moneyTransfer.findMany({ where: { ...transferBranchFilter, ...effectiveMoneyTransferDateFilter(start, end), status: "APPROVED" } }),
    prisma.masterDataItem.findMany({ where: { type: "MONEY_SOURCE" } }),
  ]);
  const transferSourceByCode = new Map(transferMoneySources.map((source) => [source.code, source]));
  // Phí cà thẻ / phí bán hàng qua app phải có hạng mục P&L trước khi ghi sổ, nếu không bảng P&L
  // chỉ in được mã trơ thay vì tên khoản chi.
  if (moneyTransfers.some((row) => row.feeAmount !== 0)) await ensureWalletFeePnlItems();
  for (const row of moneyTransfers) {
    if (row.amount + row.feeAmount <= 0) continue;
    results.push(...await postMoneyTransferJournals(row, transferSourceByCode, actor));
  }

  const payables = await prisma.supplierPayable.findMany({ where: { recognizedDate: { gte: start, lt: end }, ...(branchCode === "ALL" ? {} : { purchaseOrder: { branchCode } }) }, include: { purchaseOrder: true } });
  for (const row of payables) results.push(await postJournalEntry({ entryDate: row.recognizedDate, branchCode: row.purchaseOrder.branchCode, sourceType: "SUPPLIER_PAYABLE", sourceId: row.id, sourceCode: row.purchaseOrder.code, description: `Nhập hàng ${row.purchaseOrder.code}`, createdBy: actor, lines: [{ accountCode: "152", debit: row.originalAmount, partnerCode: row.supplierCode }, { accountCode: "331", credit: row.originalAmount, partnerCode: row.supplierCode }] }));

  results.push(...await postInventoryCogs(start, end, branchCode, actor));

  // Phiếu điều chuyển tài sản liên nhà hàng của kỳ (ghi ngay lúc lập; đồng bộ ghi lại cho chắc).
  const assetTransfers = await prisma.assetTransfer.findMany({
    where: { period, status: "ACTIVE", ...(branchCode === "ALL" ? {} : { OR: [{ fromBranchCode: branchCode }, { toBranchCode: branchCode }] }) },
  });
  for (const row of assetTransfers) results.push(...await postAssetTransferJournals(row, postJournalEntry, actor));

  const depreciation = await prisma.assetDepreciation.findMany({ where: { period, ...(branchCode === "ALL" ? {} : { asset: { branchCode } }) }, include: { asset: true } });
  // CCDC nằm ở 242 (ghi tăng và số dư đầu kỳ đều treo 242) nên phân bổ phải rút 242 xuống; ghi
  // Có 214 thì 242 treo nguyên mãi trên bảng cân đối còn 214 phình lên. TSCĐ vẫn là Có 214.
  for (const row of depreciation) results.push(await postJournalEntry({ entryDate: periodClosingEntryDate(period), branchCode: row.asset.branchCode, sourceType: "DEPRECIATION", sourceId: row.id, sourceCode: row.asset.code, description: `Khấu hao ${row.asset.name}`, createdBy: actor, lines: [{ accountCode: "6424", debit: row.depreciationAmount }, { accountCode: isToolGroup(row.asset.assetGroup) ? "242" : "214", credit: row.depreciationAmount }] }));

  const accruals = await prisma.accrualSchedule.findMany({ where: { period, status: "POSTED", ...(branchCode === "ALL" ? {} : { accrual: { branchCode } }) }, include: { accrual: true } });
  results.push(...await postAccrualScheduleJournals(accruals, actor));

  const payroll = await prisma.payrollImportRow.findMany({ where: { period, ...(branchCode === "ALL" ? {} : { branchCode }) } });
  for (const row of payroll) {
    const gross = row.baseSalary + row.allowanceAmount + row.bonusAmount;
    results.push(await postJournalEntry({ entryDate: new Date(`${period}-28T00:00:00`), branchCode: row.branchCode, sourceType: "PAYROLL", sourceId: row.id, sourceCode: row.externalRef || row.employeeCode, description: `Lương ${row.employeeName} ${period}`, createdBy: actor, lines: [{ accountCode: "6421", debit: gross, departmentCode: row.departmentCode }, { accountCode: "334", credit: row.netAmount, departmentCode: row.departmentCode }, { accountCode: "338", credit: row.insuranceAmount, departmentCode: row.departmentCode }, { accountCode: "3335", credit: row.taxAmount, departmentCode: row.departmentCode }, { accountCode: "3388", credit: row.deductionAmount, departmentCode: row.departmentCode }] }));
  }

  // Bảng lương theo bộ phận: chi phí nhân sự là TỔNG CHI PHÍ CÔNG TY, còn phải trả người lao
  // động chỉ là phần thực nhận. Phần chênh giữa hai số là các khoản trừ khỏi lương và khoản
  // công ty chịu hộ — không được nhét vào 334 vì không nợ nhân viên. Trong phần chênh đó, hai
  // cột bảo hiểm (công ty chịu + bắt buộc) nộp cơ quan BHXH nên treo 338; phần còn lại là thuế
  // và khấu trừ khác, treo 3388. Bảo hiểm bị chặn trên tổng phần chênh để bút toán luôn cân
  // ngay cả khi file khai thực nhận cao bất thường.
  const departmentPayroll = await prisma.payrollDepartmentRow.findMany({ where: { period, ...(branchCode === "ALL" ? {} : { branchCode }) } });
  for (const row of departmentPayroll) {
    const companyBorne = Math.max(0, row.totalCompanyCost - row.netAmount);
    const insuranceCredit = Math.min(companyBorne, row.companyInsurance + row.mandatoryInsurance);
    const otherCredit = companyBorne - insuranceCredit;
    const lines = [
      { accountCode: "6421", debit: row.totalCompanyCost, departmentCode: row.departmentCode },
      { accountCode: "334", credit: row.netAmount, departmentCode: row.departmentCode },
      { accountCode: "338", credit: insuranceCredit, departmentCode: row.departmentCode },
      { accountCode: "3388", credit: otherCredit, departmentCode: row.departmentCode },
    ];
    results.push(await postJournalEntry({
      entryDate: new Date(`${period}-28T00:00:00`),
      branchCode: row.branchCode,
      sourceType: "PAYROLL_DEPARTMENT",
      sourceId: row.id,
      sourceCode: row.externalRef || `${row.branchCode}-${row.departmentCode}`,
      description: `Lương ${period} - bộ phận ${row.departmentCode}${row.headcount > 0 ? ` (${row.headcount} nhân sự)` : ""}`,
      createdBy: actor,
      lines,
    }));
  }

  return {
    total: results.length,
    created: results.filter((value) => value === "CREATED").length,
    updated: results.filter((value) => value === "UPDATED").length,
    skipped: results.filter((value) => value.startsWith("SKIPPED")).length,
  };
}

/**
 * Giá vốn theo kho (lib/inventory-cogs.ts): mỗi phiếu xuất bán / hủy / test món / xuất khác /
 * kiểm kê của kỳ một bút toán INVENTORY_ISSUE — Nợ 632 COGS Bếp/Bar (bao bì: 6428 CPBD_VTTH) /
 * Có 152, kiểm kê thừa thì ngược lại. Chỉ từ kỳ INVENTORY_COGS_START_PERIOD.
 *
 * Phiếu kho xoá / hoàn tác rã / mở lại kiểm kê sau lần ghi sổ trước thì bút toán của nó thành
 * mồ côi: dọn ở cuối (xoá CỨNG — xoá mềm giữ nguyên khoá unique (sourceType, sourceId), phiếu
 * quay lại kỳ sau đó sẽ không ghi sổ được nữa).
 */
async function postInventoryCogs(start: Date, end: Date, branchCode: string, actor: string) {
  const results: string[] = [];
  const from = start.getTime() < INVENTORY_COGS_START_DATE.getTime() ? INVENTORY_COGS_START_DATE : start;
  if (from.getTime() >= end.getTime()) return results;
  await ensureInventoryCogsPnlItems();
  const branchFilter = branchCode === "ALL" ? {} : { branchCode };
  const [documents, warehouses] = await Promise.all([
    prisma.inventoryTransaction.findMany({
      where: { ...branchFilter, transactionDate: { gte: from, lt: end }, transactionType: { in: [...INVENTORY_JOURNAL_TYPES] } },
      select: {
        id: true, code: true, transactionType: true, transactionDate: true, branchCode: true, warehouseCode: true, note: true, pnlItemCode: true, partnerCode: true,
        lines: { select: { totalCost: true, item: { select: { itemType: true, expensePnlItemCode: true } } } },
      },
    }),
    prisma.masterDataItem.findMany({ where: { type: "WAREHOUSE" }, select: { code: true, group: true } }),
  ]);
  const groupOf = new Map(warehouses.map((warehouse) => [warehouse.code, warehouse.group]));
  // Xuất khác lên hạng mục P&L đã chọn: nhóm của hạng mục quyết định 632 hay 6428.
  const issueItemGroupOf = documents.some((doc) => doc.pnlItemCode)
    ? pnlItemGroupLookup(
      await prisma.masterDataItem.findMany({ where: { type: "PNL_ITEM" }, select: { code: true, group: true, subGroup: true } }),
      await prisma.masterDataItem.findMany({ where: { type: "PNL_GROUP" }, select: { code: true, group: true } }),
    )
    : new Map<string, string | null>();
  // Phiếu xuất khác có lịch phân bổ: cả phiếu treo 242, lịch PB- dựng lại theo trị giá
  // hiện tại của phiếu (sửa phiếu / xuất âm rồi mới có giá) — xem lib/uniform-allocation.
  const allocations = documents.length === 0 ? [] : await prisma.accrual.findMany({
    where: { sourceType: ISSUE_ALLOCATION_SOURCE, sourceId: { in: documents.map((doc) => doc.id) } },
    select: { sourceId: true },
  });
  const allocatedDocs = new Set(allocations.map((row) => row.sourceId));
  // Phiếu trả hàng NCC: số giảm nợ = khoản CN-<mã phiếu> (theo đơn giá + thuế phiếu nhập gốc).
  const returnDocs = documents.filter((doc) => doc.transactionType === "XUAT_TRA_NCC");
  const returnAmountByCode = new Map((returnDocs.length === 0 ? [] : await prisma.debtRecord.findMany({
    where: { code: { in: returnDocs.map((doc) => `CN-${doc.code}`) }, debtType: "RECEIVABLE" },
    select: { code: true, originalAmount: true },
  })).map((row) => [row.code.slice(3), row.originalAmount]));
  const posted: string[] = [];
  for (const doc of documents) {
    const allocated = allocatedDocs.has(doc.id);
    if (allocated && !(await isPeriodLocked(doc.transactionDate, doc.branchCode))) {
      // Lịch đã ghi nhận nhiều hơn trị giá mới thì không dựng lại được — không chặn cả lần ghi
      // sổ kỳ vì một phiếu; màn Phân bổ vẫn hiện số cũ cho kế toán bỏ ghi nhận rồi ghi sổ lại.
      try {
        await prisma.$transaction((tx) => syncIssueAllocation(tx, doc, undefined, actor));
      } catch (error) {
        console.warn(`Không dựng lại được lịch phân bổ của phiếu ${doc.code}:`, error instanceof Error ? error.message : error);
      }
    }
    const lines = planInventoryCogsJournal({
      transactionType: doc.transactionType,
      warehouseGroup: groupOf.get(doc.warehouseCode),
      lines: doc.lines.map((line) => ({ totalCost: line.totalCost, itemType: line.item.itemType, expensePnlItemCode: line.item.expensePnlItemCode })),
      prepaidAll: allocated,
      issuePnlItem: doc.pnlItemCode ? { pnlItemCode: doc.pnlItemCode, accountCode: issuePnlItemAccount(issueItemGroupOf.get(doc.pnlItemCode)) } : null,
      partnerCode: doc.partnerCode,
      supplierReturnAmount: returnAmountByCode.get(doc.code) ?? null,
    });
    if (lines.length === 0) continue;
    posted.push(doc.id);
    results.push(await postJournalEntry({
      entryDate: doc.transactionDate,
      branchCode: doc.branchCode,
      sourceType: "INVENTORY_ISSUE",
      sourceId: doc.id,
      sourceCode: doc.code,
      description: doc.note || `Giá vốn ${doc.code}`,
      createdBy: actor,
      lines,
    }));
  }
  const stale = await prisma.journalEntry.findMany({
    where: { sourceType: "INVENTORY_ISSUE", entryDate: { gte: from, lt: end }, ...branchFilter, sourceId: { notIn: posted } },
    select: { id: true, entryDate: true, branchCode: true },
  });
  const removable = [];
  for (const entry of stale) {
    if (!(await isPeriodLocked(entry.entryDate, entry.branchCode))) removable.push(entry.id);
  }
  if (removable.length > 0) {
    await prisma.$executeRaw`DELETE FROM "JournalLine" WHERE "entryId" = ANY(${removable})`;
    await prisma.$executeRaw`DELETE FROM "JournalEntry" WHERE "id" = ANY(${removable})`;
    results.push(...removable.map(() => "DELETED_STALE"));
  }
  await retireGeneralCogsPnlItem();
  return results;
}

/**
 * Bỏ dòng "COGS kho chung" khỏi P&L (khách 14/11/2026): kho ngoài bếp nay ghi COGS Bar. Hạng mục
 * cũ chỉ chuyển sang Ngừng khi KHÔNG còn bút toán nào dùng — kỳ chưa Ghi sổ lại vẫn còn số trên
 * dòng đó, ẩn sớm là mất tiền khỏi báo cáo. Ghi sổ lại hết các kỳ có số thì lần ghi sổ đó tự ẩn.
 */
async function retireGeneralCogsPnlItem() {
  const item = await prisma.masterDataItem.findFirst({ where: { type: "PNL_ITEM", code: RETIRED_COGS_PNL_ITEM_CODE, status: "ACTIVE" }, select: { id: true } });
  if (!item) return;
  const inUse = await prisma.journalLine.count({ where: { pnlItemCode: RETIRED_COGS_PNL_ITEM_CODE, entry: { deletedAt: null } } });
  if (inUse > 0) return;
  await prisma.masterDataItem.update({
    where: { id: item.id },
    data: { status: "INACTIVE", note: "Ngừng 14/11/2026: kho ngoài bếp/bar ghi vào COGS Bar (khách chốt)" },
  });
}

/**
 * Tự ghi sổ lại RIÊNG phần giá vốn theo kho của các kỳ x cửa hàng vừa có phiếu kho đổi — gọi
 * sau khi rã / rã lại / hoàn tác rã (khách chốt 28/09/2026: rã lại xong không phải bấm Ghi sổ
 * kỳ nữa). Chỉ chạy postInventoryCogs, không dựng lại cả kỳ, nên nhanh và không đụng chứng từ khác.
 *
 * Không tự ghi khi kỳ còn bút toán mua hàng nhóm Giá vốn ghi Nợ 632 (kỳ chưa Ghi sổ lại từ khi
 * đổi luật): lúc đó ghi thêm giá vốn theo kho là tính giá vốn hai lần — trả NEEDS_SYNC để màn
 * hình nhắc bấm Ghi sổ kỳ một lần. Lỗi ghi sổ không làm hỏng lần rã: trả ERROR cho màn hình báo.
 */
export async function repostInventoryCogs(targets: Array<{ date: Date | string; branchCode: string | null | undefined }>, actor: string): Promise<CogsRepostResult[]> {
  const keys = new Map<string, { period: string; branchCode: string }>();
  for (const target of targets) {
    const date = new Date(target.date);
    if (!target.branchCode || target.branchCode === "ALL" || Number.isNaN(date.getTime()) || !inventoryCogsActive(date)) continue;
    const period = periodFromDate(date);
    keys.set(`${period}|${target.branchCode}`, { period, branchCode: target.branchCode });
  }
  const results: CogsRepostResult[] = [];
  const ordered = [...keys.values()].sort((a, b) => a.period.localeCompare(b.period) || a.branchCode.localeCompare(b.branchCode));
  for (const { period, branchCode } of ordered) {
    try {
      const { start, end } = periodBounds(period);
      if (await isPeriodLocked(start, branchCode)) {
        results.push({ period, branchCode, status: "LOCKED", changed: 0 });
        continue;
      }
      const from = start.getTime() < INVENTORY_COGS_START_DATE.getTime() ? INVENTORY_COGS_START_DATE : start;
      const oldBasis = await prisma.journalLine.count({
        where: {
          account: { code: "632" },
          entry: { branchCode, entryDate: { gte: from, lt: end }, deletedAt: null, sourceType: { in: [...COGS_PURCHASE_SOURCE_TYPES] } },
        },
      });
      if (oldBasis > 0) {
        results.push({ period, branchCode, status: "NEEDS_SYNC", changed: 0 });
        continue;
      }
      const posted = await postInventoryCogs(start, end, branchCode, actor);
      results.push({ period, branchCode, status: "POSTED", changed: posted.filter((value) => value !== "SKIPPED_EXISTS").length });
    } catch (error) {
      results.push({ period, branchCode, status: "ERROR", changed: 0, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return results;
}

/**
 * Hạng mục P&L của giá vốn theo kho: COGS Bếp / COGS Bar nằm dưới nhóm Giá vốn
 * đang có; vật tư tiêu hao CPBD_VTTH (danh mục của khách) chỉ tạo khi chưa có, dưới nhóm OPEX;
 * đồng phục CPBD_DONGPHUC là hạng mục khách có sẵn — chỉ khi thiếu mới tạo, dưới nhóm "Chi phí cố
 * định"; đang có thì để nguyên nhóm khách xếp (khách chốt 09/10/2026).
 */
export async function ensureInventoryCogsPnlItems() {
  const wanted = [
    ...Object.values(INVENTORY_COGS_PNL_ITEMS).map((item) => ({ ...item, group: "COGS" })),
    { ...PACKAGING_EXPENSE_PNL_ITEM, group: "OPEX" },
    { ...UNIFORM_EXPENSE_PNL_ITEM, group: "OPEX", fixedCost: true },
  ];
  const [existing, parents] = await Promise.all([
    prisma.masterDataItem.findMany({
      where: { type: "PNL_ITEM", code: { in: wanted.map((item) => item.code) } },
      select: { id: true, code: true, subGroup: true },
    }),
    prisma.masterDataItem.findMany({
      where: { type: "PNL_GROUP", group: { in: ["COGS", "OPEX"] }, status: "ACTIVE" },
      orderBy: { code: "asc" },
      select: { code: true, name: true, group: true },
    }),
  ]);
  const cogsGroups = parents.filter((parent) => parent.group === "COGS");
  const moved: Array<{ code: string; from: string | null; to: string }> = [];
  // Hạng mục tạo trước 29/09/2026 có thể nằm sai nhóm (COGS Bếp trong nhóm Bar): chuyển về đúng.
  for (const item of existing) {
    if (!Object.values(INVENTORY_COGS_PNL_ITEMS).some((cogs) => cogs.code === item.code)) continue;
    const target = inventoryCogsRegroupTarget(item.code, item.subGroup, cogsGroups);
    if (!target) continue;
    await prisma.masterDataItem.update({ where: { id: item.id }, data: { subGroup: target } });
    moved.push({ code: item.code, from: item.subGroup, to: target });
  }
  // Mã đã xoá mềm vẫn chiếm khoá unique: coi là "đã có" để không tạo lại (lỗi trùng mã).
  const deletedCodes = await prisma.masterDataItem.findMany({
    where: { type: "PNL_ITEM", code: { in: wanted.map((item) => item.code) }, deletedAt: { not: null } },
    select: { code: true },
  });
  const present = new Set([...existing, ...deletedCodes].map((item) => item.code.toUpperCase()));
  const missing = wanted.filter((item) => !present.has(item.code));
  for (const item of missing) {
    await prisma.masterDataItem.create({
      data: {
        type: "PNL_ITEM",
        code: item.code,
        name: item.name,
        group: item.group,
        subGroup: item.group === "COGS"
          ? inventoryCogsParentGroup(item.code, cogsGroups)
          : ("fixedCost" in item && item.fixedCost ? parents.find((parent) => parent.group === "OPEX" && isFixedCostPnlGroupName(parent.name)) : undefined)?.code
            || parents.find((parent) => parent.group === item.group)?.code || null,
        status: "ACTIVE",
        note: `Tự tạo khi ghi sổ giá vốn theo kho (từ kỳ ${INVENTORY_COGS_START_PERIOD})`,
      },
    });
  }
  return { created: missing.map((item) => item.code), moved };
}
