import { controlFields } from "@/lib/department-control";
import type { DemoSession } from "@/lib/auth-demo";
import { branchInScopeOrShared, hasAllBranches, masterBranchWhere } from "@/lib/branch-scope";
import { NextResponse } from "next/server";
import { getRequestSession, requireMenuAction } from "@/lib/api-auth";
import { assertBranchAccess, getAllowedBranches } from "@/lib/accounting";
import { prisma, prismaRaw } from "@/lib/prisma";
import { duplicatedInTrashMessage, findDeletedByUnique, softDeleteRecord } from "@/lib/soft-delete";
import { isRevenueGroupCategory, normalizeRevenueExpenseGroup } from "@/lib/voucher-rules";
import { cleanMoneySourceName, normalizeMoneySourceGroup } from "@/lib/money-sources";
import { sortPnlCatalogRows } from "@/lib/pnl-ordering";

const defaultMasterData = [
  {
    type: "BRANCH",
    code: "TC",
    name: "Van phong quan ly",
    group: "Head Office",
    status: "ACTIVE",
    note: "Don vi quan ly tai chinh va van hanh",
  },
  {
    type: "BRANCH",
    code: "HCM",
    name: "Cua hang 1",
    group: "Branch",
    status: "ACTIVE",
  },
  {
    type: "BRANCH",
    code: "HN",
    name: "Cua hang 2",
    group: "Branch",
    status: "ACTIVE",
  },
  {
    type: "DEPARTMENT",
    code: "KT",
    name: "Phong Ke toan",
    branch: "TC",
    status: "ACTIVE",
  },
  {
    type: "DEPARTMENT",
    code: "VH",
    name: "Phong Van hanh",
    branch: "TC",
    status: "ACTIVE",
  },
  {
    type: "WAREHOUSE",
    code: "KHO_HCM",
    name: "Kho nguyen vat lieu Cua hang 1",
    group: "Nguyen vat lieu/Bao bi",
    branch: "HCM",
    status: "ACTIVE",
  },
  {
    type: "WAREHOUSE",
    code: "KHO_HN",
    name: "Kho nguyen vat lieu Cua hang 2",
    group: "Nguyen vat lieu/Bao bi",
    branch: "HN",
    status: "ACTIVE",
  },
  {
    type: "MONEY_SOURCE",
    code: "TM_HCM",
    name: "Quy tien mat Cua hang 1",
    group: "CASH",
    branch: "HCM",
    status: "ACTIVE",
  },
  {
    type: "MONEY_SOURCE",
    code: "VCB_HCM",
    name: "Vietcombank Cua hang 1",
    group: "BANK",
    branch: "HCM",
    accountNo: "0071000012345",
    status: "ACTIVE",
  },
  {
    type: "MONEY_SOURCE",
    code: "POS_HN",
    name: "POS/Vi dien tu Cua hang 2",
    group: "WALLET",
    branch: "HN",
    status: "ACTIVE",
  },
  {
    type: "PARTNER",
    code: "KH_ABC",
    name: "Cong ty TNHH ABC",
    group: "CUSTOMER",
    partnerType: "CUSTOMER",
    partnerGroup: "EXTERNAL",
    taxCode: "0312345678",
    contactName: "Nguyen Van A",
    phone: "0900000001",
    email: "abc@example.com",
    status: "ACTIVE",
  },
  {
    type: "PARTNER",
    code: "KH_LE",
    name: "Khách hàng mua lẻ",
    group: "CUSTOMER",
    partnerType: "CUSTOMER",
    partnerGroup: "EXTERNAL",
    status: "ACTIVE",
    // Khách lẻ thì không có công nợ: tiền bán hàng gắn tên đối tác này chỉ để dễ nhìn.
    skipDebtTracking: true,
    note: "Đối tượng mặc định cho tiền cọc khách lẻ",
  },
  {
    type: "PARTNER",
    code: "NCC_FOOD",
    name: "NCC Nguyen lieu",
    group: "SUPPLIER",
    partnerType: "SUPPLIER",
    partnerGroup: "EXTERNAL",
    taxCode: "0109876543",
    contactName: "Tran Thi B",
    phone: "0900000002",
    email: "coffee-supplier@example.com",
    status: "ACTIVE",
  },
  {
    type: "REVENUE_EXPENSE_CATEGORY",
    code: "REV_FOOD",
    name: "Doanh thu do uong va banh",
    group: "REVENUE_SOURCE",
    note: "Dung phan loai doanh thu import tu POS",
    status: "ACTIVE",
  },
  // Hai dòng doanh thu tách riêng trên P&L khi ghi sổ doanh thu POS (lib/revenue-pos-journal.ts):
  // là nhóm doanh thu nhưng không có mã hàng nào thuộc về, nên không theo dõi tồn kho.
  {
    type: "REVENUE_EXPENSE_CATEGORY",
    code: "REV_SVC",
    name: "Doanh thu SVC",
    group: "REVENUE_SOURCE",
    skipInventory: true,
    note: "Phí dịch vụ (cột SVC file POS) — tự tách khi ghi sổ doanh thu",
    status: "ACTIVE",
  },
  {
    type: "REVENUE_EXPENSE_CATEGORY",
    code: "REV_VAT",
    name: "Doanh thu thuế GTGT",
    group: "REVENUE_SOURCE",
    skipInventory: true,
    note: "Thuế GTGT (cột Thuế file POS) — tự tách khi ghi sổ doanh thu",
    status: "ACTIVE",
  },
  // Nhóm "Dịch vụ" của file POS lên P&L thành Doanh thu phụ thu (spec 04/09/2026); bán ra không
  // rút gì khỏi kho nên không theo dõi tồn kho.
  {
    type: "REVENUE_EXPENSE_CATEGORY",
    code: "REV_SERVICE",
    name: "Doanh thu phụ thu",
    group: "REVENUE_SOURCE",
    skipInventory: true,
    note: "Nhóm doanh thu Dịch vụ trên file POS (phụ thu, không theo dõi tồn kho)",
    status: "ACTIVE",
  },
  // Tiền thu hộ đi chung một lần khách quẹt/chuyển khoản: tiền về tài khoản nhưng là của người
  // khác. Phải có khoản mục riêng thì bảng "Tiền về đủ chưa" mới không đếm nó là doanh thu về,
  // và ghi sổ mới treo được công nợ thay vì ghi Có 511 (lib/voucher-accounting.ts).
  {
    type: "REVENUE_EXPENSE_CATEGORY",
    code: "THU_HO",
    name: "Thu hộ",
    group: "RECEIPT",
    note: "Tiền thu hộ người khác — không phải doanh thu, treo công nợ đối tác",
    status: "ACTIVE",
  },
  {
    type: "REVENUE_EXPENSE_CATEGORY",
    code: "COGS_FOOD",
    name: "Gia von nguyen vat lieu va bao bi",
    group: "PAYMENT",
    note: "Dung cho COGS nguyen vat lieu",
    status: "ACTIVE",
  },
  {
    type: "REVENUE_EXPENSE_CATEGORY",
    code: "OPEX_RENT",
    name: "Chi phi thue mat bang",
    group: "PAYMENT",
    note: "Chi phi van hanh",
    status: "ACTIVE",
  },
  {
    type: "REVENUE_EXPENSE_CATEGORY",
    code: "CAPEX_EQUIPMENT",
    name: "Mua sam thiet bi quay",
    group: "PAYMENT",
    note: "Chi phi dau tu tai san",
    status: "ACTIVE",
  },
  {
    type: "ASSET_GROUP",
    code: "EQUIPMENT",
    name: "May moc thiet bi",
    group: "FIXED_ASSET",
    codePrefix: "TSCD-",
    status: "ACTIVE",
  },
  {
    type: "ASSET_GROUP",
    code: "TOOL",
    name: "Cong cu dung cu",
    group: "CCDC",
    codePrefix: "CCDC-",
    status: "ACTIVE",
  },
  {
    type: "ASSET_GROUP",
    code: "FURNITURE",
    name: "Noi that va decor",
    group: "FIXED_ASSET",
    codePrefix: "NT-",
    status: "ACTIVE",
  },
  {
    type: "INVENTORY_ITEM_GROUP",
    code: "NVL",
    name: "Nguyen vat lieu",
    group: "RAW_MATERIAL",
    status: "ACTIVE",
  },
  {
    type: "INVENTORY_ITEM_GROUP",
    code: "BTP",
    name: "Ban thanh pham",
    group: "SEMI_FINISHED",
    status: "ACTIVE",
  },
  {
    type: "INVENTORY_ITEM_GROUP",
    code: "TP",
    name: "Thanh pham",
    group: "FINISHED",
    status: "ACTIVE",
  },
  {
    type: "INVENTORY_ITEM_GROUP",
    code: "BAOBI",
    name: "Bao bi va vat tu phu",
    group: "PACKAGING",
    status: "ACTIVE",
  },
  {
    type: "ACCOUNTING_PERIOD",
    code: "2026-07",
    name: "Ky ke toan 07/2026",
    group: "OPEN",
    note: "Trang thai mo so",
    status: "ACTIVE",
  },
  {
    type: "DOCUMENT_TYPE",
    code: "PT",
    name: "Phieu thu",
    group: "Thu",
    note: "Chung tu thu tien",
    status: "ACTIVE",
  },
  {
    type: "DOCUMENT_TYPE",
    code: "PC",
    name: "Phieu chi",
    group: "Chi",
    note: "Chung tu chi tien",
    status: "ACTIVE",
  },
  {
    type: "DOCUMENT_TYPE",
    code: "COC",
    name: "Phieu tien coc",
    group: "Tien coc",
    note: "Chung tu ghi nhan tien coc",
    status: "ACTIVE",
  },
  {
    type: "DOCUMENT_NUMBER_RULE",
    code: "RULE_PT",
    name: "Quy tac ma phieu thu",
    group: "PT",
    note: "PT-{YYYYMM}-{SEQ3}",
    status: "ACTIVE",
  },
  {
    type: "DOCUMENT_NUMBER_RULE",
    code: "RULE_PC",
    name: "Quy tac ma phieu chi",
    group: "PC",
    note: "PC-{YYYYMM}-{SEQ3}",
    status: "ACTIVE",
  },
  {
    type: "DOCUMENT_NUMBER_RULE",
    code: "RULE_COC",
    name: "Quy tac ma phieu coc",
    group: "COC",
    note: "COC-{YYYYMM}-{SEQ3}",
    status: "ACTIVE",
  },
  {
    type: "SYSTEM_PARAM",
    code: "VAT_DEFAULT",
    name: "Thue suat GTGT mac dinh",
    group: "Thue",
    note: "8%",
    status: "ACTIVE",
  },
  {
    type: "SYSTEM_PARAM",
    code: "BIZ_STATUS_OPEN",
    name: "Trang thai nghiep vu mo",
    group: "Trang thai nghiep vu",
    note: "OPEN",
    status: "ACTIVE",
  },
  {
    type: "WAREHOUSE",
    code: "KHO_HCM",
    name: "Kho hang trung tam Cua hang 1",
    group: "Kho chinh",
    branch: "HCM",
    status: "ACTIVE",
    note: "Kho luu tru thuc pham va nguyen vat lieu",
  },
  {
    type: "WAREHOUSE",
    code: "KHO_HN",
    name: "Kho hang Cua hang 2",
    group: "Kho phu",
    branch: "HN",
    status: "ACTIVE",
    note: "Kho hang phu tro",
  },
];

let seedPromise: Promise<void> | null = null;

/**
 * Nạp danh mục mẫu, CHỈ khi bảng còn trắng.
 *
 * Trước đây hàm này upsert lại toàn bộ danh sách mẫu ở MỖI lần GET. Lớp xoá mềm đặt
 * `deletedAt: null` cho mọi upsert (xem lib/prisma.ts) nên danh mục mẫu vừa bị xoá sẽ
 * sống lại ngay ở lần tải danh sách sau đó: người dùng thấy "đã xoá thành công" nhưng
 * dòng vẫn còn trên bảng.
 */
async function ensureSeedData() {
  if (!seedPromise) {
    seedPromise = (async () => {
      // prismaRaw: đếm cả bản ghi đã xoá mềm, để danh mục đã xoá không bị nạp lại.
      if ((await prismaRaw.masterDataItem.count()) > 0) return;
      for (const item of defaultMasterData) {
        await prismaRaw.masterDataItem.upsert({
          where: {
            type_code: {
              type: item.type,
              code: item.code,
            },
          },
          update: {},
          create: item,
        });
      }
    })().catch((error) => {
      seedPromise = null;
      throw error;
    });
  }
  return seedPromise;
}

async function ensureSeedDataForType(type?: string) {
  if (!type || !["ASSET_GROUP", "INVENTORY_ITEM_GROUP"].includes(type)) return;
  if ((await prismaRaw.masterDataItem.count({ where: { type } })) > 0) return;
  for (const item of defaultMasterData.filter((entry) => entry.type === type)) {
    await prismaRaw.masterDataItem.upsert({
      where: {
        type_code: {
          type: item.type,
          code: item.code,
        },
      },
      update: {},
      create: item,
    });
  }
}

function cleanText(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function isUniqueConstraintError(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}

/** Danh mục gắn với một cửa hàng; cửa hàng trống / ALL = dùng chung. */
const BRANCH_OWNED_TYPES = ["WAREHOUSE", "MONEY_SOURCE", "DEPARTMENT", "SALES_AREA", "SALES_TABLE"];

function assertMasterBranch(session: DemoSession, branch: string | null) {
  if (!branchInScopeOrShared(session, branch)) assertBranchAccess(session, branch || "");
}

export async function GET(request: Request) {
  try {
    const auth = getRequestSession(request);
    if (!auth.ok) return auth.response;

    await ensureSeedData();

    const { searchParams } = new URL(request.url);
    const type = searchParams.get("type") || undefined;
    const status = searchParams.get("status") || undefined;
    const usage = cleanText(searchParams.get("usage")).toUpperCase();
    const search = searchParams.get("search")?.trim();
    const requestedMoneySourceBranch = cleanText(searchParams.get("branchCode")).toUpperCase();
    await ensureSeedDataForType(type);
    const sessionBranches = getAllowedBranches(auth.session);
    const canAccessAllBranches = hasAllBranches(auth.session);

    if (
      type === "MONEY_SOURCE"
      && requestedMoneySourceBranch
      && requestedMoneySourceBranch !== "ALL"
      && !canAccessAllBranches
      && !sessionBranches.includes(requestedMoneySourceBranch)
    ) {
      return NextResponse.json({ error: "Không có quyền xem nguồn tiền của cửa hàng đã chọn" }, { status: 403 });
    }

    const branchScopeFilters: Array<Record<string, unknown>> = [];
    if (type === "PARTNER" && usage === "SUPPLIER") {
      branchScopeFilters.push({
        OR: [
          { partnerType: { in: ["SUPPLIER", "BOTH"] } },
          { partnerType: null, group: { in: ["SUPPLIER", "BOTH"] } },
        ],
      });
    }
    if (type === "MONEY_SOURCE") {
      if (requestedMoneySourceBranch && requestedMoneySourceBranch !== "ALL") {
        branchScopeFilters.push({
          OR: [{ branch: requestedMoneySourceBranch }, { branch: "ALL" }, { branch: null }],
        });
      } else if (!canAccessAllBranches) {
        branchScopeFilters.push({
          OR: [{ branch: { in: sessionBranches } }, { branch: "ALL" }, { branch: null }],
        });
      }
    } else if (type === "BRANCH" && !canAccessAllBranches) {
      branchScopeFilters.push({ code: { in: sessionBranches } });
    } else if (type && ["WAREHOUSE", "DEPARTMENT", "SALES_AREA", "SALES_TABLE"].includes(type)) {
      if (!canAccessAllBranches) branchScopeFilters.push(masterBranchWhere(auth.session));
    } else if (!type && !canAccessAllBranches) {
      // Tải mọi loại một lượt (Cài đặt, Tiền cọc, Số dư đầu kỳ): cùng luật với từng loại ở trên.
      branchScopeFilters.push({
        OR: [
          { type: { notIn: ["BRANCH", ...BRANCH_OWNED_TYPES] } },
          { type: "BRANCH", code: { in: sessionBranches } },
          { type: { in: BRANCH_OWNED_TYPES }, ...masterBranchWhere(auth.session) },
        ],
      });
    }

    const items = await prisma.masterDataItem.findMany({
      where: {
        ...(type ? { type } : {}),
        ...(status ? { status } : {}),
        ...(branchScopeFilters.length ? { AND: branchScopeFilters } : {}),
        ...(search
          ? {
              OR: [
                { code: { contains: search, mode: "insensitive" } },
                { name: { contains: search, mode: "insensitive" } },
                { group: { contains: search, mode: "insensitive" } },
                { branch: { contains: search, mode: "insensitive" } },
                { taxCode: { contains: search, mode: "insensitive" } },
                { partnerType: { contains: search, mode: "insensitive" } },
                { partnerGroup: { contains: search, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      orderBy: [{ type: "asc" }, { createdAt: "desc" }],
    });

    // Nhóm/Hạng mục P&L xếp theo cột "Phân loại" cho khớp thứ tự trên bảng P&L (các loại khác giữ mới nhất trước).
    return NextResponse.json(sortPnlCatalogRows(items));
  } catch (error) {
    // Nuốt lỗi im lặng thì màn hình chỉ hiện "Không tải được danh mục" mà log máy chủ trống,
    // không có manh mối nào để tìm nguyên nhân. Luôn in ra log.
    console.error("Lỗi khi đọc danh mục (GET /api/master-data):", error);
    return NextResponse.json(
      { error: error instanceof Error ? `Lỗi máy chủ khi đọc danh mục: ${error.message}` : "Internal Server Error" },
      { status: 500 },
    );
  }
}

/** Các loại danh mục có tầng cha, lưu mã cha ở cột subGroup.
 * Riêng INVENTORY_ITEM_GROUP: subGroup lưu NHÓM KHO tương ứng của phân nhóm
 * (khớp với cột group của kho ở từng cửa hàng, ví dụ BEP / BAR / FOH).
 * Riêng DEPARTMENT: subGroup lưu mã HẠNG MỤC P&L lương của bộ phận — lương của bộ phận lên
 * đúng hạng mục đó trên P&L (createPayrollItemResolver ở lib/reports.ts).
 * Riêng SALES_TABLE (bàn): subGroup lưu mã KHU VỰC của bàn. */
function typeSupportsSubGroup(type: string) {
  return type === "PNL_ITEM" || type === "INVENTORY_ITEM_GROUP" || type === "DEPARTMENT" || type === "SALES_TABLE";
}

/** Bàn phải thuộc một khu vực có thật của cùng cửa hàng — báo cáo Doanh thu theo khu vực dựa vào đó. */
async function validateSalesTable(type: string, subGroup: string | null, branch: string | null) {
  if (type !== "SALES_TABLE") return;
  if (!subGroup) throw new Error("Khu vực của bàn là bắt buộc. Khai khu vực trước, rồi khai bàn.");
  const area = await prisma.masterDataItem.findFirst({ where: { type: "SALES_AREA", code: subGroup } });
  if (!area) throw new Error(`Khu vực "${subGroup}" không tồn tại trong danh mục Khu vực.`);
  if ((area.branch || "").toUpperCase() !== (branch || "").toUpperCase()) {
    throw new Error(`Khu vực "${area.name}" không thuộc cửa hàng đã chọn.`);
  }
}

/** Hạng mục lương gắn cho phòng ban phải là một Hạng mục P&L có thật. */
async function validateDepartmentPayrollItem(type: string, subGroup: string | null) {
  if (type !== "DEPARTMENT" || !subGroup) return;
  const item = await prisma.masterDataItem.findFirst({ where: { type: "PNL_ITEM", code: subGroup } });
  if (!item) throw new Error(`Hạng mục P&L lương "${subGroup}" không tồn tại trong danh mục Hạng mục P&L.`);
}

async function validateMasterData(type: string, group: string | null, branch: string | null, partnerGroup?: string | null) {
  if (type === "PARTNER") {
    if (!group || !["CUSTOMER", "SUPPLIER", "BOTH", "EMPLOYEE", "OTHER_PARTNER"].includes(group.toUpperCase())) {
      throw new Error("Loại đối tác bắt buộc là CUSTOMER, SUPPLIER, BOTH, EMPLOYEE hoặc OTHER_PARTNER.");
    }
    if (partnerGroup && !["EXTERNAL", "INTERNAL"].includes(partnerGroup.toUpperCase())) {
      throw new Error("Nhóm đối tượng bắt buộc là EXTERNAL hoặc INTERNAL.");
    }
  }
  if (type === "WAREHOUSE" || type === "SALES_AREA" || type === "SALES_TABLE") {
    if (!branch) {
      throw new Error(`Cửa hàng của ${type === "WAREHOUSE" ? "kho" : type === "SALES_AREA" ? "khu vực" : "bàn"} là bắt buộc.`);
    }
    const branchExists = await prisma.masterDataItem.findFirst({
      where: { type: "BRANCH", code: branch.toUpperCase() }
    });
    if (!branchExists) {
      throw new Error(`Cửa hàng liên kết "${branch}" không hợp lệ hoặc không tồn tại trên hệ thống.`);
    }
  }
  if (type === "MONEY_SOURCE") {
    if (!group || !["CASH", "BANK", "WALLET"].includes(group.toUpperCase())) {
      throw new Error("Nhóm nguồn tiền bắt buộc là CASH, BANK hoặc WALLET.");
    }
    if (!branch) {
      throw new Error("Cửa hàng của nguồn tiền là bắt buộc.");
    }
    if (branch.toUpperCase() !== "ALL") {
      const branchExists = await prisma.masterDataItem.findFirst({
        where: { type: "BRANCH", code: branch.toUpperCase() }
      });
      if (!branchExists) {
        throw new Error(`Cửa hàng liên kết "${branch}" không hợp lệ hoặc không tồn tại trên hệ thống.`);
      }
    }
  }
  if (type === "REVENUE_EXPENSE_CATEGORY") {
    if (!["REVENUE_SOURCE", "RECEIPT", "PAYMENT"].includes(normalizeRevenueExpenseGroup(group) || "")) {
      throw new Error("Loại Thu/Chi bắt buộc là Nhóm doanh thu, Thu khác hoặc Chi.");
    }
  }
  /** Phân cấp P&L độc lập với danh mục Thu/Chi. */
  // REVENUE_EXPENSE_SUBGROUP là tên cũ của PNL_GROUP, giữ lại để dữ liệu cũ vẫn sửa được.
  if (["PNL_GROUP", "PNL_ITEM", "REVENUE_EXPENSE_SUBGROUP"].includes(type)) {
    if (!group || !["OPEX", "CAPEX", "COGS", "REVENUE_SOURCE", "OTHER_INCOME", "OTHER_EXPENSE"].includes(group.toUpperCase())) {
      throw new Error("Nhóm lớn của hạng mục P&L bắt buộc là OPEX, CAPEX, COGS, REVENUE_SOURCE, OTHER_INCOME hoặc OTHER_EXPENSE.");
    }
  }
  if (type === "ASSET_GROUP") {
    if (!group || !["FIXED_ASSET", "CCDC", "TOOL", "OTHER"].includes(group.toUpperCase())) {
      throw new Error("Nhóm tài sản bắt buộc là FIXED_ASSET, CCDC, TOOL hoặc OTHER.");
    }
  }
  if (type === "INVENTORY_ITEM_GROUP") {
    if (!group || !["RAW_MATERIAL", "SEMI_FINISHED", "FINISHED", "GOODS", "PACKAGING", "UNIFORM", "TOOL", "ASSET", "OTHER"].includes(group.toUpperCase())) {
      throw new Error("Nhóm mặt hàng bắt buộc là RAW_MATERIAL, SEMI_FINISHED, FINISHED, PACKAGING, TOOL, ASSET hoặc OTHER.");
    }
  }
  if (type === "ACCOUNTING_PERIOD" && group && !["OPEN", "LOCKED", "CLOSED"].includes(group.toUpperCase())) {
    throw new Error("Trạng thái kỳ kế toán bắt buộc là OPEN, LOCKED hoặc CLOSED.");
  }
  if (type === "DOCUMENT_TYPE" && group && !["RECEIPT", "PAYMENT", "DEPOSIT", "TRANSFER"].includes(group.toUpperCase())) {
    throw new Error("Nhóm loại chứng từ bắt buộc là RECEIPT, PAYMENT, DEPOSIT hoặc TRANSFER.");
  }
}

const legacyGroupAliases: Record<string, Record<string, string>> = {
  REVENUE_EXPENSE_CATEGORY: {
    THU: "RECEIPT",
    INCOME: "RECEIPT",
    // Nhóm doanh thu là một nhóm RIÊNG của danh mục Thu, không được quy về "Thu" chung:
    // mặt hàng chỉ được gán nhóm doanh thu, còn thu tiền thừa/đặt cọc/lãi ngân hàng thì không.
    "NGUON DOANH THU": "REVENUE_SOURCE",
    "NGUỒN DOANH THU": "REVENUE_SOURCE",
    "DOANH THU": "REVENUE_SOURCE",
    CHI: "PAYMENT",
    EXPENSE: "PAYMENT",
    OPEX: "PAYMENT",
    CAPEX: "PAYMENT",
    COGS: "PAYMENT",
    "GIA VON": "PAYMENT",
    "GIÁ VỐN": "PAYMENT",
  },
  DOCUMENT_TYPE: {
    THU: "RECEIPT",
    CHI: "PAYMENT",
    "TIEN COC": "DEPOSIT",
    "TIỀN CỌC": "DEPOSIT",
    "DIEU TIEN": "TRANSFER",
    "ĐIỀU TIỀN": "TRANSFER",
  },
};

function normalizeMasterGroup(type: string, group: string | null) {
  if (!group) return null;
  if (["PARTNER", "MONEY_SOURCE", "REVENUE_EXPENSE_CATEGORY", "ASSET_GROUP", "INVENTORY_ITEM_GROUP", "ACCOUNTING_PERIOD", "DOCUMENT_TYPE"].includes(type)) {
    const normalized = group.toUpperCase();
    return legacyGroupAliases[type]?.[normalized] || normalized;
  }
  return group;
}

function normalizeAssetCodePrefix(type: string, value: unknown) {
  if (!["ASSET_GROUP", "DEPARTMENT"].includes(type)) return null;
  const prefix = cleanText(value).toUpperCase();
  if (!prefix) return null;
  const compact = prefix.replace(/[-_]/g, "");
  const expectedLength = type === "ASSET_GROUP" ? 4 : 3;
  if (!new RegExp(`^[A-Z0-9]{${expectedLength}}$`).test(compact)) {
    throw new Error(`Tiền tố mã ${type === "ASSET_GROUP" ? "Nhóm tài sản/CCDC" : "Phòng ban"} phải đúng ${expectedLength} ký tự chữ/số.`);
  }
  return compact;
}

/**
 * Ví/POS khai báo sẽ quyết toán về tài khoản ngân hàng nào.
 *
 * Chỉ nguồn thuộc nhóm Ví mới giữ được giá trị này; nhờ đó báo cáo nguồn tiền quy được
 * doanh thu ví chưa có sao kê về đúng ngân hàng đích ở cột Dự thu trong kỳ.
 */
async function normalizeSettlementBankCode(type: string, group: string | null, value: unknown) {
  if (type !== "MONEY_SOURCE" || normalizeMoneySourceGroup(group) !== "WALLET") return null;
  const code = cleanText(value).toUpperCase();
  if (!code) return null;
  const target = await prisma.masterDataItem.findFirst({
    where: { type: "MONEY_SOURCE", code, status: "ACTIVE", deletedAt: null },
    select: { code: true, group: true },
  });
  if (!target || normalizeMoneySourceGroup(target.group) !== "BANK") {
    throw new Error(`Nguồn ngân hàng quyết toán [${code}] không tồn tại hoặc không thuộc nhóm Ngân hàng.`);
  }
  return target.code;
}

export async function POST(request: Request) {
  try {
    const auth = requireMenuAction(request, "/settings", "config");
    if (!auth.ok) return auth.response;

    const body = await request.json();
    const type = cleanText(body.type);
    const code = cleanText(body.code).toUpperCase();
    // Nguồn tiền: bỏ cụm hình thức thanh toán ngay lúc lưu, để danh mục nhập sau này
    // không lại sinh ra "FDS quẹt thẻ Vietinbank" bên cạnh "FDS Vietinbank".
    const name = type === "MONEY_SOURCE" ? cleanMoneySourceName(body.name) : cleanText(body.name);
    const group = normalizeMasterGroup(type, cleanText(body.group) || null);
    const subGroup = typeSupportsSubGroup(type) ? (cleanText(body.subGroup).toUpperCase() || null) : null;
    const branch = cleanText(body.branch) || null;
    const partnerType = type === "PARTNER" ? (cleanText(body.partnerType) || group || "").toUpperCase() : null;
    const partnerGroup = type === "PARTNER" ? (cleanText(body.partnerGroup) || "EXTERNAL").toUpperCase() : null;
    let codePrefix: string | null = null;
    let settlementBankCode: string | null = null;
    // Tên "Nguồn tiền tổng": các nguồn cùng tên sẽ được Báo cáo nguồn tiền gộp một dòng.
    const summarySourceName = type === "MONEY_SOURCE" ? (cleanMoneySourceName(body.summarySourceName) || null) : null;
    // Từ khoá nhận dạng khi import: chỉ danh mục Thu/Chi dùng, để khách tự khai "ĐỒ ĂN" thuộc
    // nhóm doanh thu nào mà không phải nhờ sửa mã nguồn (lib/revenue-source.ts).
    const matchKeywords = type === "REVENUE_EXPENSE_CATEGORY" ? (cleanText(body.matchKeywords) || null) : null;
    // Cờ "không theo dõi tồn kho" chỉ có nghĩa với NHÓM DOANH THU: phụ thu / dịch vụ bán ra không
    // rút gì khỏi kho nên dòng doanh thu của nhóm này không vào hàng chờ rã nguyên liệu
    // (lib/revenue-source.ts). Loại thu quỹ và danh mục Chi không bao giờ đi kèm mã hàng.
    const skipInventory = type === "REVENUE_EXPENSE_CATEGORY" && isRevenueGroupCategory(group) && body.skipInventory === true;
    /**
     * Cờ "không theo dõi công nợ" chỉ có nghĩa với ĐỐI TÁC. Dùng cho khách lẻ / khách vãng lai:
     * tiền bán hàng về tài khoản được gắn tên đối tác cho dễ nhìn, nhưng đó không phải khoản nợ
     * nào cả — bảng Công nợ lại cộng mọi chứng từ có mã đối tác nên số phải trả phình lên ảo.
     */
    const skipDebtTracking = type === "PARTNER" && body.skipDebtTracking === true;
    const control = type === "PNL_ITEM" ? controlFields(body.controlGroup, body.controlDepartment) : { controlGroup: null, controlDepartment: null };

    if (!type || !code || !name) {
      return NextResponse.json({ error: "Loại danh mục, mã và tên là bắt buộc" }, { status: 400 });
    }

    try {
      codePrefix = normalizeAssetCodePrefix(type, body.codePrefix);
      settlementBankCode = await normalizeSettlementBankCode(type, group, body.settlementBankCode);
      await validateMasterData(type, partnerType || group, branch, partnerGroup);
      await validateDepartmentPayrollItem(type, subGroup);
      await validateSalesTable(type, subGroup, branch);
      if (branch && BRANCH_OWNED_TYPES.includes(type)) {
        assertMasterBranch(auth.session, branch);
      }
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : "Dữ liệu không hợp lệ" }, { status: 400 });
    }

    // Mã unique là (type, code): nếu bản ghi cũ đang nằm trong thùng rác thì nói rõ,
    // tránh báo "mã đã tồn tại" trong khi người dùng không thấy dòng nào trên bảng.
    if (await findDeletedByUnique("MasterDataItem", { type, code })) {
      return NextResponse.json({ error: duplicatedInTrashMessage(code, "Danh mục") }, { status: 409 });
    }

    const item = await prisma.masterDataItem.create({
      data: {
        type,
        code,
        name,
        group: type === "PARTNER" ? partnerType : group,
        subGroup,
        partnerType,
        partnerGroup,
        branch,
        taxCode: cleanText(body.taxCode) || null,
        contactName: cleanText(body.contactName) || null,
        phone: cleanText(body.phone) || null,
        email: cleanText(body.email) || null,
        address: cleanText(body.address) || null,
        accountNo: cleanText(body.accountNo) || null,
        codePrefix,
        settlementBankCode,
        summarySourceName,
        matchKeywords,
        skipInventory,
        skipDebtTracking,
        ...control,
        note: cleanText(body.note) || null,
        status: cleanText(body.status) || "ACTIVE",
      },
    });

    return NextResponse.json(item, { status: 201 });
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return NextResponse.json({ error: "Mã danh mục đã tồn tại trong nhóm này" }, { status: 409 });
    }
    console.error("Error creating master data:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    const auth = requireMenuAction(request, "/settings", "config");
    if (!auth.ok) return auth.response;

    const body = await request.json();
    const id = cleanText(body.id);
    if (!id) {
      return NextResponse.json({ error: "Thiếu ID danh mục" }, { status: 400 });
    }

    const current = await prisma.masterDataItem.findUnique({ where: { id } });
    if (!current) {
      return NextResponse.json({ error: "Không tìm thấy danh mục" }, { status: 404 });
    }

    // Chỉ chuyển nhóm cũ sang Thu/Chi khi người dùng thực sự gửi lại trường group.
    // Các thao tác chỉ đổi trạng thái phải giữ nguyên phân loại lịch sử.
    const group = body.group !== undefined
      ? normalizeMasterGroup(current.type, cleanText(body.group) || null)
      : current.group;
    const subGroup = typeSupportsSubGroup(current.type)
      ? (body.subGroup !== undefined ? (cleanText(body.subGroup).toUpperCase() || null) : current.subGroup)
      : null;
    const branch = body.branch !== undefined ? cleanText(body.branch) || null : current.branch;
    const partnerType = current.type === "PARTNER"
      ? normalizeMasterGroup("PARTNER", body.partnerType !== undefined ? cleanText(body.partnerType) || null : current.partnerType || group)
      : null;
    const partnerGroup = current.type === "PARTNER"
      ? (body.partnerGroup !== undefined ? cleanText(body.partnerGroup) || null : current.partnerGroup || "EXTERNAL")
      : null;
    let codePrefix = current.codePrefix;
    let settlementBankCode = current.settlementBankCode;
    const matchKeywords = current.type === "REVENUE_EXPENSE_CATEGORY"
      ? (body.matchKeywords !== undefined ? (cleanText(body.matchKeywords) || null) : current.matchKeywords)
      : null;
    const summarySourceName = current.type === "MONEY_SOURCE"
      ? (body.summarySourceName !== undefined ? (cleanMoneySourceName(body.summarySourceName) || null) : current.summarySourceName)
      : null;
    // Đổi danh mục sang loại thu quỹ / Chi thì cờ tồn kho hết nghĩa, bỏ luôn cho khỏi mồ côi.
    const skipInventory = current.type === "REVENUE_EXPENSE_CATEGORY" && isRevenueGroupCategory(group)
      ? (body.skipInventory !== undefined ? body.skipInventory === true : current.skipInventory)
      : false;
    // Đổi danh mục sang loại khác thì cờ công nợ hết nghĩa, bỏ luôn cho khỏi mồ côi.
    // Nhóm kiểm soát + bộ phận quản trị của hạng mục P&L (khách 25/12/2026), xem lib/department-control.
    const control = current.type === "PNL_ITEM" && body.controlGroup !== undefined ? controlFields(body.controlGroup, body.controlDepartment) : {};
    const skipDebtTracking = current.type === "PARTNER"
      ? (body.skipDebtTracking !== undefined ? body.skipDebtTracking === true : current.skipDebtTracking)
      : false;

    try {
      if (body.codePrefix !== undefined) codePrefix = normalizeAssetCodePrefix(current.type, body.codePrefix);
      // Đổi phân loại khỏi nhóm Ví thì phải bỏ luôn ngân hàng quyết toán để không còn cấu hình mồ côi.
      if (body.settlementBankCode !== undefined || group !== current.group) {
        settlementBankCode = await normalizeSettlementBankCode(
          current.type,
          group,
          body.settlementBankCode !== undefined ? body.settlementBankCode : settlementBankCode,
        );
      }
      await validateMasterData(current.type, partnerType || group, branch, partnerGroup);
      await validateDepartmentPayrollItem(current.type, body.subGroup !== undefined ? subGroup : null);
      await validateSalesTable(current.type, subGroup, branch);
      if (BRANCH_OWNED_TYPES.includes(current.type)) {
        assertMasterBranch(auth.session, current.branch);
        assertMasterBranch(auth.session, branch);
      }
    } catch (e) {
      return NextResponse.json({ error: e instanceof Error ? e.message : "Dữ liệu không hợp lệ" }, { status: 400 });
    }

    // Bản ghi con/giao dịch liên kết bằng MÃ, nên đổi thông tin định danh sẽ làm mất liên kết lịch sử.
    const nextCode = body.code !== undefined ? cleanText(body.code).toUpperCase() : current.code;
    const protectedAction = nextCode !== current.code
      ? "đổi mã"
      : current.type === "MONEY_SOURCE" && branch !== current.branch
        ? "đổi cửa hàng"
        : current.type === "SALES_AREA" && branch !== current.branch
          ? "đổi cửa hàng"
        : current.type === "MONEY_SOURCE" && group !== current.group
          ? "đổi phân loại"
          : current.type === "PNL_ITEM" && group !== current.group
            ? "đổi nhóm P&L"
            : null;
    if (protectedAction) {
      const blocked = await describeDependents(current, protectedAction);
      if (blocked) {
        return NextResponse.json({ error: blocked }, { status: 409 });
      }
    }

    const item = await prisma.masterDataItem.update({
      where: { id },
      data: {
        ...(body.code !== undefined ? { code: cleanText(body.code).toUpperCase() } : {}),
        ...(body.name !== undefined
          ? { name: current.type === "MONEY_SOURCE" ? cleanMoneySourceName(body.name) : cleanText(body.name) }
          : {}),
        group: current.type === "PARTNER" ? partnerType : group,
        subGroup,
        partnerType,
        partnerGroup,
        branch,
        ...(body.taxCode !== undefined ? { taxCode: cleanText(body.taxCode) || null } : {}),
        ...(body.contactName !== undefined ? { contactName: cleanText(body.contactName) || null } : {}),
        ...(body.phone !== undefined ? { phone: cleanText(body.phone) || null } : {}),
        ...(body.email !== undefined ? { email: cleanText(body.email) || null } : {}),
        ...(body.address !== undefined ? { address: cleanText(body.address) || null } : {}),
        ...(body.accountNo !== undefined ? { accountNo: cleanText(body.accountNo) || null } : {}),
        ...(body.codePrefix !== undefined ? { codePrefix } : {}),
        settlementBankCode,
        summarySourceName,
        matchKeywords,
        skipInventory,
        skipDebtTracking,
        ...control,
        ...(body.note !== undefined ? { note: cleanText(body.note) || null } : {}),
        ...(body.status !== undefined ? { status: cleanText(body.status) || "ACTIVE" } : {}),
      },
    });

    return NextResponse.json(item);
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return NextResponse.json({ error: "Mã danh mục đã tồn tại trong nhóm này" }, { status: 409 });
    }
    console.error("Error updating master data:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

const TYPE_LABELS: Record<string, string> = {
  BRANCH: "Cửa hàng",
  DEPARTMENT: "Phòng ban",
  WAREHOUSE: "Kho hàng",
  SALES_AREA: "Khu vực",
  SALES_TABLE: "Bàn",
  PARTNER: "Đối tác",
  MONEY_SOURCE: "Nguồn tiền",
  PNL_GROUP: "Nhóm hạng mục P&L",
  PNL_ITEM: "Hạng mục P&L",
  REVENUE_EXPENSE_CATEGORY: "Thu / Chi",
  ACCOUNTING_PERIOD: "Kỳ kế toán",
  DOCUMENT_TYPE: "Loại chứng từ",
  DOCUMENT_NUMBER_RULE: "Quy tắc mã",
  SYSTEM_PARAM: "Tham số hệ thống",
};

function typeLabel(type: string) {
  return TYPE_LABELS[type] || type;
}

/**
 * Điều kiện tìm các danh mục khác đang trỏ vào bản ghi này.
 *
 * `validateMasterData` chỉ chặn lúc tạo/sửa, nên nếu xoá bản ghi cha thì các bản ghi con
 * (Kho/Nguồn tiền/Phòng ban trỏ vào Cửa hàng, Quy tắc mã trỏ vào Loại chứng từ) trở thành
 * mồ côi: vẫn hiển thị nhưng liên kết đến một mã không còn tồn tại.
 */
function dependentFilter(item: { type: string; code: string }): Record<string, unknown> | null {
  if (item.type === "BRANCH") {
    return { type: { in: ["WAREHOUSE", "MONEY_SOURCE", "DEPARTMENT", "SALES_AREA", "SALES_TABLE"] }, branch: item.code };
  }
  if (item.type === "DOCUMENT_TYPE") {
    return { type: "DOCUMENT_NUMBER_RULE", group: item.code };
  }
  if (item.type === "SALES_AREA") {
    return { type: "SALES_TABLE", subGroup: item.code };
  }
  if (item.type === "PNL_GROUP") {
    return { type: "PNL_ITEM", subGroup: item.code };
  }
  return null;
}

async function describeMoneySourceUsage(code: string, action: string) {
  const [vouchers, deposits, openingBalances, adjustments, transfers] = await Promise.all([
    prismaRaw.financialVoucher.count({ where: { moneySourceCode: code } }),
    prismaRaw.deposit.count({ where: { moneySourceCode: code } }),
    prismaRaw.openingBalance.count({ where: { moneySourceCode: code } }),
    prismaRaw.cashbookAdjustment.count({ where: { moneySourceCode: code } }),
    prismaRaw.moneyTransfer.count({
      where: { OR: [{ fromMoneySourceCode: code }, { toMoneySourceCode: code }] },
    }),
  ]);

  const usages = [
    ["phiếu thu/chi", vouchers],
    ["phiếu tiền cọc", deposits],
    ["số dư đầu kỳ", openingBalances],
    ["điều chỉnh sổ quỹ", adjustments],
    ["điều chuyển tiền", transfers],
  ] as const;
  const used = usages.filter(([, count]) => count > 0);
  const total = used.reduce((sum, [, count]) => sum + count, 0);
  if (total === 0) return null;

  const detail = used.map(([label, count]) => `${count} ${label}`).join(", ");
  return `Không thể ${action} Nguồn tiền "${code}" vì đã phát sinh ${total} giao dịch (${detail}). Hãy dùng chức năng "Ngừng" để không cho chọn nguồn này cho giao dịch mới mà vẫn giữ đúng lịch sử.`;
}

async function describePnlItemUsage(code: string, action: string) {
  const [vouchers, journalLines] = await Promise.all([
    prismaRaw.financialVoucher.count({ where: { pnlItemCode: code } }),
    prismaRaw.journalLine.count({ where: { pnlItemCode: code } }),
  ]);
  if (vouchers === 0 && journalLines === 0) return null;
  const detail = [
    vouchers > 0 ? `${vouchers} phiếu thu/chi` : null,
    journalLines > 0 ? `${journalLines} dòng bút toán` : null,
  ].filter(Boolean).join(", ");
  return `Không thể ${action} Hạng mục P&L "${code}" vì đã được sử dụng (${detail}). Hãy dùng chức năng "Ngừng" để giữ đúng dữ liệu lịch sử.`;
}

/** Mô tả các dữ liệu đang chặn thao tác, hoặc null nếu không có gì chặn. */
async function describeDependents(item: { type: string; code: string }, action: string) {
  if (item.type === "MONEY_SOURCE") {
    const usageMessage = await describeMoneySourceUsage(item.code, action);
    if (usageMessage) return usageMessage;
  }
  if (item.type === "PNL_ITEM") {
    const usageMessage = await describePnlItemUsage(item.code, action);
    if (usageMessage) return usageMessage;
  }

  const filter = dependentFilter(item);
  if (!filter) return null;

  // prisma (không phải prismaRaw): bản ghi con đã nằm trong thùng rác thì không còn chặn.
  const [dependents, total] = await Promise.all([
    prisma.masterDataItem.findMany({
      where: filter,
      select: { type: true, code: true, name: true },
      orderBy: [{ type: "asc" }, { code: "asc" }],
      take: 5,
    }),
    prisma.masterDataItem.count({ where: filter }),
  ]);
  if (total === 0) return null;

  const listed = dependents.map((row) => `${typeLabel(row.type)} ${row.code} - ${row.name}`).join("; ");
  const more = total > dependents.length ? ` và ${total - dependents.length} mục khác` : "";
  return `Không thể ${action} ${typeLabel(item.type)} "${item.code}" vì còn ${total} danh mục đang liên kết: ${listed}${more}. Hãy xoá hoặc chuyển các mục đó sang mã khác trước.`;
}

export async function DELETE(request: Request) {
  try {
    const auth = requireMenuAction(request, "/settings", "config");
    if (!auth.ok) return auth.response;

    const { searchParams } = new URL(request.url);
    const id = searchParams.get("id");
    if (!id) {
      return NextResponse.json({ error: "Thiếu ID danh mục" }, { status: 400 });
    }

    const current = await prisma.masterDataItem.findUnique({ where: { id } });
    if (!current) {
      return NextResponse.json({ error: "Không tìm thấy danh mục" }, { status: 404 });
    }

    if (BRANCH_OWNED_TYPES.includes(current.type) && !branchInScopeOrShared(auth.session, current.branch)) {
      return NextResponse.json({ error: "Danh mục này thuộc cửa hàng ngoài phạm vi được phân công" }, { status: 403 });
    }

    const blocked = await describeDependents(current, "xoá");
    if (blocked) {
      return NextResponse.json({ error: blocked }, { status: 409 });
    }

    await softDeleteRecord({ model: "MasterDataItem", id, session: auth.session });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Error deleting master data:", error);
    return NextResponse.json(
      { error: "Không thể xóa danh mục này do có thể đã có dữ liệu chứng từ liên kết" },
      { status: 400 }
    );
  }
}
