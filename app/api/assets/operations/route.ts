import { NextResponse } from "next/server";
import { prismaDateRange } from "@/lib/date-range";
import { assetMonthlyDepreciation } from "@/lib/opening-asset";
import { requireMenuAccess, requireMenuAction } from "@/lib/api-auth";
import { prisma, type TxClient } from "@/lib/prisma";
import { apiError, assertPeriodOpen, buildAllocationSchedules, businessError, cleanText, isPeriodLocked, normalizePeriod, roundPeriodCount, toDate, toNumber } from "@/lib/phase3";
import { assertBranchAccess, requestedBranch } from "@/lib/accounting";
import { scopePayloadByTab } from "@/lib/tab-scope";
import { normalizeMoneySourceGroup } from "@/lib/money-sources";
import { writeAuditLog } from "@/lib/audit-log";
import { documentCodeSeries, nextSeqFromCodes, nextYearlyCode, voucherCodePrefix } from "@/lib/voucher-code-generator";
import { allowedDepartmentsOf, assertDepartmentAccess } from "@/lib/department-scope";
import { AssetCodeError, nextAssetCode } from "@/lib/asset-code-generator";
import { softDeleteRecord } from "@/lib/soft-delete";
import { STOCKTAKE_APPROVED, STOCKTAKE_PENDING, STOCKTAKE_RETURNED, isStocktakeEditable, stocktakeStatusLabel } from "@/lib/stocktake-status";
import { ASSET_TRANSFERRED, cancelAssetTransfer, createAssetTransfer, postAssetTransferJournals } from "@/lib/asset-transfer";
import { postJournalEntry } from "@/lib/accounting";

/** Module ghi audit vẫn là Tài sản. */
const menuHref = "/assets";
/**
 * Kiểm quyền theo màn CON "/assets/operations": ai có menu "Tài sản & Khấu hao" (/assets) mở được
 * (luật màn cha ở lib/auth-demo.ts canOpenPath), và ai chỉ được gán mục "Kiểm kê CCDC & Tài sản"
 * (/assets/operations?tab=stocktake) cũng gọi được API này. Trước đây kiểm bằng "/assets" nên vai
 * trò kiểm kê bộ phận bị từ chối ngay ở API dù đã tick menu.
 */
const operationsHref = "/assets/operations";

/**
 * Mã phiếu chi theo ĐÚNG định dạng chuẩn của hệ thống (PCHI/UNC-YYMM-CH-#####) và cấp số
 * max + 1 trong chuỗi. Bản cũ tự chế "PC-YYYYMM-###" lệch chuẩn, lại đếm COUNT toàn thời gian
 * nên vừa sai format vừa dễ trùng sau khi có phiếu bị xoá.
 */
async function nextPaymentVoucherCode(tx: TxClient, voucherDate: Date, branchCode: string, documentChannel: string) {
  const prefix = voucherCodePrefix({ voucherType: "PAYMENT", documentChannel, voucherDate, branchCode });
  // Đọc bằng SQL thô để thấy CẢ phiếu đã xoá mềm. Client thường lọc deletedAt nên mã của
  // phiếu nằm trong thùng rác trở nên vô hình, trong khi ràng buộc unique vẫn giữ chỗ — cấp
  // lại đúng mã đó là vỡ "Unique constraint failed on the fields: (code)" giữa transaction.
  const issued = await tx.$queryRaw<Array<{ code: string }>>`SELECT "code" FROM "FinancialVoucher" WHERE "code" LIKE ${prefix + "%"}`;
  return prefix + String(nextSeqFromCodes(issued.map((row) => row.code), prefix)).padStart(5, "0");
}

async function defaultMoneySource(tx: TxClient, branchCode: string) {
  const source = await tx.masterDataItem.findFirst({
    where: { type: "MONEY_SOURCE", status: "ACTIVE", branch: { in: [branchCode, "ALL"] } },
    orderBy: { code: "asc" },
  });
  return source?.code || (branchCode === "HN" ? "POS_HN" : "TM_HCM");
}

async function documentChannelForSource(tx: TxClient, moneySourceCode: string) {
  const source = await tx.masterDataItem.findFirst({
    where: { type: "MONEY_SOURCE", code: moneySourceCode },
    select: { group: true },
  });
  return normalizeMoneySourceGroup(source?.group) === "BANK" ? "BANK" : "CASH";
}

async function nextWorkItemCode(tx: TxClient) {
  return nextYearlyCode(tx.workItem, "CV");
}

function addMonths(date: Date, months: number) {
  const next = new Date(date);
  const targetDay = next.getDate();
  next.setMonth(next.getMonth() + months);
  if (next.getDate() < targetDay) next.setDate(0);
  return next;
}

function maintenanceDates(startDate: Date, rule: string, interval: number, endDate: Date | null) {
  const normalizedRule = rule === "QUARTERLY" || rule === "YEARLY" || rule === "MONTHLY" ? rule : "NONE";
  if (normalizedRule === "NONE") return [startDate];
  const stepMonths = normalizedRule === "YEARLY" ? 12 * interval : normalizedRule === "QUARTERLY" ? 3 * interval : interval;
  const finalDate = endDate || addMonths(startDate, stepMonths * 11);
  const dates: Date[] = [];
  let current = startDate;
  while (current <= finalDate && dates.length < 24) {
    dates.push(new Date(current));
    current = addMonths(current, stepMonths);
  }
  return dates;
}

export async function GET(request: Request) {
  try {
    const auth = requireMenuAccess(request, operationsHref);
    if (!auth.ok) return auth.response;
    const { searchParams } = new URL(request.url);
    // Ảnh của một dòng kiểm kê (xem GET danh sách bên dưới: danh sách không kèm ảnh cho nhẹ).
    const stocktakeLineImageId = cleanText(searchParams.get("stocktakeLineImage"));
    if (stocktakeLineImageId) {
      const line = await prisma.assetStocktakeLine.findUnique({
        where: { id: stocktakeLineImageId },
        select: { imageUrl: true, asset: { select: { branchCode: true, departmentCode: true, code: true } } },
      });
      if (!line) return NextResponse.json({ error: "Không tìm thấy dòng kiểm kê" }, { status: 404 });
      assertBranchAccess(auth.session, line.asset.branchCode);
      assertDepartmentAccess(auth.session, line.asset.departmentCode, `Tài sản ${line.asset.code}`);
      return NextResponse.json({ imageUrl: line.imageUrl });
    }
    const branchCode = requestedBranch(auth.session, cleanText(searchParams.get("branchCode")) || "ALL");
    // Phạm vi phòng ban (kiểm kê theo bộ phận): user bị giới hạn chỉ nhận tài sản của phòng ban mình,
    // ở MỌI tab — không chỉ ẩn trên giao diện.
    const allowedDepartments = allowedDepartmentsOf(auth.session);
    const assetWhere = {
      ...(branchCode === "ALL" ? {} : { branchCode }),
      ...(allowedDepartments ? { departmentCode: { in: allowedDepartments } } : {}),
    };
    const relatedWhere = Object.keys(assetWhere).length > 0 ? { asset: assetWhere } : {};
    // Khoảng thời gian của các tab danh sách (khách yêu cầu 03/10/2026). Có khoảng thì lấy đủ trong
    // khoảng, không thì giữ giới hạn bản ghi mới nhất như cũ.
    const range = prismaDateRange({ from: searchParams.get("from"), to: searchParams.get("to") });
    const listTake = range ? 5000 : 200;
    const transferWhere = branchCode === "ALL" ? {} : { OR: [{ fromBranchCode: branchCode }, { toBranchCode: branchCode }] };
    const [assets, depreciations, maintenances, damageReports, stocktakeSessions, assetTransfers] = await Promise.all([
      prisma.assetRecord.findMany({ where: assetWhere, orderBy: { createdAt: "desc" } }),
      // Ma trận khấu hao 12 tháng × mọi tài sản: 200 dòng cũ cắt mất số (20 tài sản × 12 kỳ = 240).
      prisma.assetDepreciation.findMany({ where: relatedWhere, include: { asset: true }, orderBy: [{ period: "desc" }, { createdAt: "desc" }], take: 20000 }),
      prisma.assetMaintenance.findMany({ where: { ...relatedWhere, ...(range ? { scheduledDate: range } : {}) }, include: { asset: true }, orderBy: { scheduledDate: "desc" }, take: listTake }),
      prisma.assetDamageReport.findMany({ where: { ...relatedWhere, ...(range ? { reportedDate: range } : {}) }, include: { asset: true }, orderBy: { reportedDate: "desc" }, take: listTake }),
      prisma.assetStocktakeSession.findMany({
        where: {
          ...(branchCode === "ALL" ? {} : { branchCode }),
          ...(range ? { stocktakeDate: range } : {}),
          ...(allowedDepartments ? { OR: [{ departmentCode: { in: allowedDepartments } }, { lines: { some: { asset: { departmentCode: { in: allowedDepartments } } } } }] } : {}),
        },
        include: { lines: { where: allowedDepartments ? { asset: { departmentCode: { in: allowedDepartments } } } : {}, include: { asset: true } } },
        orderBy: { createdAt: "desc" },
        take: range ? 500 : 20,
      }),
      // Phiếu điều chuyển liên nhà hàng (khách 27/11/2026) — thấy ở cả nhà hàng chuyển lẫn nhà hàng nhận.
      prisma.assetTransfer.findMany({ where: { ...transferWhere, ...(range ? { transferDate: range } : {}) }, orderBy: { createdAt: "desc" }, take: range ? 2000 : 200 }),
    ]);
    // Ảnh kiểm kê là data URL nặng; danh sách phiên chỉ cần biết dòng CÓ ảnh, ảnh thật tải riêng
    // qua ?stocktakeLineImage=<id> khi người dùng bấm xem.
    const assetStocktakes = stocktakeSessions.map((session) => ({
      ...session,
      lines: session.lines.map(({ imageUrl, ...line }) => ({ ...line, hasImage: Boolean(imageUrl) })),
    }));
    return NextResponse.json(scopePayloadByTab(auth.session, "/assets/operations", { assets, depreciations, maintenances, damageReports, assetStocktakes, assetTransfers }));
  } catch (error) {
    const result = apiError(error);
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const action = cleanText(body.action);
    // Duyệt / trả lại / mở lại phiên kiểm kê là việc của kế toán -> quyền "approve" (khách yêu cầu
    // 28/09/2026); nhà hàng chỉ cần "create" để Gửi duyệt và sửa phiên chưa duyệt.
    const requiredAction = ["APPROVE_ASSET_STOCKTAKE", "RETURN_ASSET_STOCKTAKE", "REOPEN_ASSET_STOCKTAKE"].includes(action)
      ? "approve"
      : action === "DELETE_ASSET_STOCKTAKE"
        ? "delete"
        : ["RUN_DEPRECIATION", "REOPEN_DEPRECIATION", "REOPEN_MAINTENANCE", "REOPEN_DAMAGE", "REOPEN_DISPOSAL", "COMPLETE_MAINTENANCE", "RESOLVE_DAMAGE", "CONFIGURE_DEPRECIATION", "TRANSFER_ASSET", "CANCEL_ASSET_TRANSFER"].includes(action) ? "edit" : "create";
    const auth = requireMenuAction(request, operationsHref, requiredAction);
    if (!auth.ok) return auth.response;

    /**
     * Tạo hồ sơ cho tài sản/CCDC PHÁT HIỆN LÚC KIỂM KÊ mà chưa có mã (khách yêu cầu 26/09/2026).
     * Chỉ cần tên, nhóm, phòng ban, cửa hàng và số đếm; nguyên giá 0 (theo dõi quản trị, kế toán
     * bổ sung giá sau ở màn Tài sản). Không sinh công nợ hay bút toán vì không có tiền.
     * Dòng kiểm kê của tài sản này sẽ có sổ sách 0, số đếm = số thực tế, để phiên ghi rõ "phát hiện thừa".
     */
    if (action === "CREATE_STOCKTAKE_ASSET") {
      const name = cleanText(body.name);
      const branchCode = cleanText(body.branchCode);
      const departmentCode = cleanText(body.departmentCode);
      const assetGroup = cleanText(body.assetGroup);
      const warehouseCode = cleanText(body.warehouseCode);
      const quantity = toNumber(body.quantity);
      if (!name || !branchCode || !departmentCode || !assetGroup) businessError("Tài sản phát hiện khi kiểm kê cần Tên, Cửa hàng, Phòng ban và Nhóm tài sản");
      if (!(quantity > 0)) businessError("Số đếm của tài sản mới phải lớn hơn 0");
      assertBranchAccess(auth.session, branchCode);
      assertDepartmentAccess(auth.session, departmentCode, "Tài sản mới");
      const [group, department] = await Promise.all([
        prisma.masterDataItem.findFirst({ where: { type: "ASSET_GROUP", status: "ACTIVE", code: assetGroup } }),
        prisma.masterDataItem.findFirst({ where: { type: "DEPARTMENT", status: "ACTIVE", code: departmentCode, OR: [{ branch: branchCode }, { branch: "ALL" }, { branch: null }] } }),
      ]);
      if (!group) businessError(`Nhóm tài sản ${assetGroup} không tồn tại hoặc đã ngưng dùng`);
      if (!department) businessError(`Phòng ban ${departmentCode} không hợp lệ hoặc không thuộc cửa hàng ${branchCode}`);
      if (warehouseCode) {
        const warehouse = await prisma.masterDataItem.findFirst({ where: { type: "WAREHOUSE", status: "ACTIVE", code: warehouseCode, OR: [{ branch: branchCode }, { branch: "ALL" }, { branch: null }] } });
        if (!warehouse) businessError(`Vị trí/Kho ${warehouseCode} không hợp lệ hoặc không thuộc cửa hàng ${branchCode}`);
      }
      const purchaseDate = toDate(body.stocktakeDate || new Date().toISOString().slice(0, 10));
      await assertPeriodOpen({ date: purchaseDate, branchCode }, "ghi nhận tài sản phát hiện khi kiểm kê");
      const created = await prisma.$transaction(async (tx) => tx.assetRecord.create({
        data: {
          code: await nextAssetCode(tx, assetGroup, departmentCode),
          name,
          branchCode,
          departmentCode,
          assetGroup,
          imageUrl: cleanText(body.imageUrl) || null,
          location: warehouseCode || null,
          warehouseCode: warehouseCode || null,
          // Số lượng lên sổ khi kế toán DUYỆT phiên kiểm kê (cộng phần chênh 0 -> số đếm), không phải
          // lúc cấp mã — phiên bị trả lại / xoá thì tài sản không tự có số lượng.
          quantity: 0,
          purchaseDate,
          originalCost: 0,
          currentValue: 0,
          paymentStatus: "PAID",
          status: "IN_USE",
          note: cleanText(body.note) || `Phát hiện khi kiểm kê ngày ${purchaseDate.toLocaleDateString("vi-VN", { timeZone: "UTC" })} — chưa có nguyên giá, kế toán bổ sung sau`,
        },
      }));
      await writeAuditLog({ session: auth.session, module: menuHref, action: "CREATE_STOCKTAKE_ASSET", entityType: "AssetRecord", entityId: created.id, entityCode: created.code, branchCode, metadata: { quantity, departmentCode, assetGroup } });
      return NextResponse.json(created, { status: 201 });
    }

    /**
     * XOÁ MÃ TẠO NHẦM LÚC KIỂM KÊ (khách 14/11/2026): nhà hàng bấm "Tạo mã mới" cho món không cần
     * theo dõi, tới bước duyệt kế toán muốn bỏ dòng VÀ xoá luôn mã khỏi danh mục. Trước đây không
     * làm được: form không có nút bỏ dòng, danh mục chặn xoá mã còn hồ sơ, còn xoá hồ sơ ở màn Tài
     * sản thì phiên kiểm vẫn trỏ tới hồ sơ đã xoá -> Lưu/Duyệt báo "Không tìm thấy tài sản".
     *
     * Chỉ nhận mã RỖNG: mọi đợt còn sống đều 0 cái, 0 đ, chưa khấu hao, không công nợ, chưa thanh lý
     * và chưa nằm trong phiên kiểm kê đã duyệt. Gỡ dòng khỏi mọi phiên chưa duyệt, đưa hồ sơ + dòng
     * danh mục vào Thùng rác. Mã đã có số lượng / tiền thì vẫn xoá ở màn Tài sản như cũ.
     */
    if (action === "DELETE_STOCKTAKE_ASSET") {
      const assetId = cleanText(body.assetId);
      if (!assetId) businessError("Thiếu mã tài sản cần xoá");
      const picked = await prisma.assetRecord.findUnique({ where: { id: assetId } });
      if (!picked) businessError("Không tìm thấy tài sản cần xoá (có thể đã bị xoá trước đó)");
      const lots = await prisma.assetRecord.findMany({ where: { code: picked.code } });
      const lotIds = lots.map((lot) => lot.id);
      for (const lot of lots) {
        assertBranchAccess(auth.session, lot.branchCode);
        assertDepartmentAccess(auth.session, lot.departmentCode, `Tài sản ${lot.code}`);
        if (Math.abs(lot.quantity || 0) > 0.000001 || Math.abs(lot.originalCost || 0) > 0.5) {
          businessError(`Mã ${lot.code} (đợt ${lot.lotNo}, ${lot.branchCode}) đang có ${lot.quantity} cái / ${Math.round(lot.originalCost || 0).toLocaleString("vi-VN")} đ trên sổ — chỉ xoá được ở màn Tài sản.`);
        }
        if (lot.status === "DISPOSED") businessError(`Mã ${lot.code} đã thanh lý, không xoá ở đây được.`);
        await assertPeriodOpen({ date: lot.purchaseDate, branchCode: lot.branchCode }, "xoá mã tài sản");
      }
      const [depreciations, debts, approvedLines] = await Promise.all([
        prisma.assetDepreciation.count({ where: { assetId: { in: lotIds } } }),
        prisma.debtRecord.count({ where: { sourceType: "ASSET", sourceId: { in: lotIds } } }),
        prisma.assetStocktakeLine.findMany({
          where: { assetId: { in: lotIds }, session: { deletedAt: null, status: STOCKTAKE_APPROVED } },
          select: { session: { select: { code: true } } },
        }),
      ]);
      if (depreciations > 0) businessError(`Mã ${picked.code} đã trích khấu hao/phân bổ, chỉ xoá được ở màn Tài sản.`);
      if (debts > 0) businessError(`Mã ${picked.code} có công nợ NCC, chỉ xoá được ở màn Tài sản.`);
      if (approvedLines.length > 0) {
        const codes = [...new Set(approvedLines.map((line) => line.session.code))].join(", ");
        businessError(`Mã ${picked.code} nằm trong phiên kiểm kê đã duyệt ${codes}. Mở lại phiên đó trước rồi mới xoá mã.`);
      }

      const deletedAt = new Date();
      const deletedBy = auth.session.name || auth.session.email || null;
      const result = await prisma.$transaction(async (tx) => {
        // Phiên chưa duyệt (kể cả phiên đã xoá mềm) đang có dòng của mã: gỡ dòng — không thì khôi
        // phục / lưu lại phiên sẽ vấp hồ sơ đã xoá.
        const lines = await tx.assetStocktakeLine.findMany({
          where: { assetId: { in: lotIds }, session: { status: { not: STOCKTAKE_APPROVED } } },
          select: { id: true, session: { select: { code: true } } },
        });
        await tx.assetStocktakeLine.deleteMany({ where: { id: { in: lines.map((line) => line.id) } } });
        await tx.assetMaintenance.updateMany({ where: { assetId: { in: lotIds }, deletedAt: null }, data: { deletedAt, deletedBy } });
        await tx.assetDamageReport.updateMany({ where: { assetId: { in: lotIds }, deletedAt: null }, data: { deletedAt, deletedBy } });
        await tx.assetRecord.updateMany({ where: { id: { in: lotIds }, deletedAt: null }, data: { deletedAt, deletedBy } });
        // Mã không cấp lại cho tài sản khác (nextAssetCode quét cả bản đã xoá) — khôi phục ở Thùng rác được.
        await tx.assetCatalogItem.updateMany({ where: { code: picked.code, deletedAt: null }, data: { deletedAt, deletedBy } });
        return { sessions: [...new Set(lines.map((line) => line.session.code))] };
      });
      await writeAuditLog({
        session: auth.session,
        module: menuHref,
        action: "DELETE_STOCKTAKE_ASSET",
        entityType: "AssetRecord",
        entityId: picked.id,
        entityCode: picked.code,
        branchCode: picked.branchCode,
        message: cleanText(body.reason) || null,
        metadata: { name: picked.name, lots: lotIds.length, removedFromSessions: result.sessions },
      });
      return NextResponse.json({ ok: true, code: picked.code, name: picked.name, sessions: result.sessions });
    }

    /**
     * Kiểm kê CCDC & tài sản HAI BƯỚC (khách yêu cầu 28/09/2026): nhà hàng đếm xong bấm "Gửi duyệt"
     * — phiên nằm ở Chờ duyệt, CHƯA đổi số lượng tài sản; nhà hàng mở lại sửa / bổ sung được tới khi
     * kế toán duyệt (bị trả lại cũng sửa rồi gửi lại). Kế toán (quyền "Duyệt") bấm Duyệt mới cập
     * nhật số lượng — lib/stocktake-status.ts.
     *
     * Số sổ sách của từng dòng chốt lúc ĐẾM (lần đầu dòng đó được lưu); duyệt cộng đúng phần chênh
     * vào số hiện tại, nên thay đổi số lượng trong lúc chờ duyệt không bị đè.
     */
    if (action === "SAVE_ASSET_STOCKTAKE") {
      const sessionId = cleanText(body.sessionId);
      const branchCode = cleanText(body.branchCode);
      const stocktakeDate = toDate(body.stocktakeDate);
      const rawLines = Array.isArray(body.lines) ? body.lines as Array<{ assetId?: unknown; systemQuantity?: unknown; actualQuantity?: unknown; condition?: unknown; note?: unknown; imageUrl?: unknown; keepImage?: unknown; discovered?: unknown }> : [];
      const lines = rawLines
        .map((line) => ({
          assetId: cleanText(line.assetId),
          systemQuantity: line.systemQuantity === undefined || line.systemQuantity === null || line.systemQuantity === "" ? null : toNumber(line.systemQuantity),
          actualQuantity: toNumber(line.actualQuantity),
          condition: cleanText(line.condition),
          note: cleanText(line.note),
          imageUrl: cleanText(line.imageUrl),
          // Sửa phiên đã gửi: danh sách không tải lại ảnh cũ (data URL nặng), dòng chưa chụp lại
          // gửi keepImage để giữ ảnh đã lưu.
          keepImage: line.keepImage === true,
          // Tài sản vừa tạo mã ngay trong phiên (CREATE_STOCKTAKE_ASSET): sổ sách trước kiểm là 0.
          discovered: line.discovered === true,
        }))
        .filter((line) => line.assetId && Number.isFinite(line.actualQuantity) && line.actualQuantity >= 0);
      if (!branchCode || lines.length === 0) businessError("Kiểm kê tài sản cần cửa hàng và ít nhất một dòng");
      assertBranchAccess(auth.session, branchCode);
      const existing = sessionId
        ? await prisma.assetStocktakeSession.findUnique({ where: { id: sessionId }, include: { lines: true } })
        : null;
      if (sessionId) {
        if (!existing) businessError("Không tìm thấy phiên kiểm kê cần sửa");
        assertBranchAccess(auth.session, existing.branchCode);
        if (!isStocktakeEditable(existing.status)) {
          businessError(`Phiên kiểm kê ${existing.code} đã được kế toán duyệt nên không sửa được nữa. Nhờ kế toán Mở lại phiên trước.`);
        }
      }
      // Kiểm kê theo bộ phận: phiên ghi rõ phòng ban. User bị giới hạn bộ phận BẮT BUỘC chọn (và chỉ
      // được chọn trong phạm vi); Admin/người không giới hạn để trống = kiểm cả cửa hàng như cũ.
      const departmentCode = cleanText(body.departmentCode).toUpperCase();
      const scoped = allowedDepartmentsOf(auth.session);
      if (scoped && !departmentCode) businessError("Bạn kiểm kê theo bộ phận — chọn Phòng ban của phiên kiểm kê trước khi gửi.");
      if (departmentCode) {
        assertDepartmentAccess(auth.session, departmentCode, "Phiên kiểm kê");
        const department = await prisma.masterDataItem.findFirst({
          where: { type: "DEPARTMENT", status: "ACTIVE", code: departmentCode, OR: [{ branch: branchCode }, { branch: "ALL" }, { branch: null }] },
          select: { code: true },
        });
        if (!department) businessError(`Phòng ban ${departmentCode} không hợp lệ hoặc không thuộc cửa hàng ${branchCode}`);
      }
      const oversizedImage = lines.find((line) => line.imageUrl.length > 2_000_000);
      if (oversizedImage) businessError("Ảnh kiểm kê quá lớn (trên 2 MB sau nén). Chụp lại ở độ phân giải thấp hơn.");

      const result = await prisma.$transaction(async (tx) => {
        // Dòng đã có của phiên đang sửa: giữ số sổ sách chốt lúc đếm lần đầu và ảnh đã lưu.
        const savedLines = new Map((existing?.lines || []).map((line) => [line.assetId, line] as const));
        const lineData = [];
        for (const line of lines) {
          const asset = await tx.assetRecord.findUnique({ where: { id: line.assetId } });
          if (!asset) businessError("Không tìm thấy tài sản trong danh sách kiểm kê");
          if (asset.branchCode !== branchCode) businessError(`Tài sản ${asset.code} thuộc cửa hàng ${asset.branchCode}, không thuộc phiên kiểm kê này`);
          // Phiên của một phòng ban thì mọi dòng phải là tài sản của phòng ban đó — dòng lạc bộ phận
          // sẽ làm lịch sử kiểm kê theo bộ phận sai và số đếm đè lên tài sản của bộ phận khác.
          if (departmentCode && (asset.departmentCode || "").toUpperCase() !== departmentCode) {
            businessError(`Tài sản ${asset.code} thuộc phòng ban ${asset.departmentCode || "(chưa gán)"}, không thuộc phiên kiểm kê của ${departmentCode}`);
          }
          // User bị giới hạn phòng ban không gửi được dòng của phòng ban khác, kể cả khi tự ghép assetId.
          assertDepartmentAccess(auth.session, asset.departmentCode, `Tài sản ${asset.code}`);
          const saved = savedLines.get(asset.id);
          let systemQuantity = saved?.systemQuantity;
          if (systemQuantity === undefined) {
            // Khoá lạc quan — cùng luật với kiểm kê kho: số sổ sách đổi từ lúc tải danh sách thì
            // bắt tải lại, không âm thầm đè số đếm cũ lên biến động mới.
            if (!line.discovered && line.systemQuantity !== null && Math.abs(line.systemQuantity - asset.quantity) > 0.000001) {
              businessError(`Số sổ sách của ${asset.code} đã thay đổi từ lúc tải danh sách (${line.systemQuantity} → ${asset.quantity}). Tải lại danh sách rồi kiểm lại dòng này.`);
            }
            systemQuantity = line.discovered ? 0 : asset.quantity;
          }
          lineData.push({
            assetId: asset.id,
            systemQuantity,
            actualQuantity: line.actualQuantity,
            varianceQuantity: line.actualQuantity - systemQuantity,
            condition: line.condition || null,
            note: line.note || null,
            imageUrl: line.imageUrl || (line.keepImage ? saved?.imageUrl || null : null),
          });
        }
        // Gửi (lại) là về Chờ duyệt; lý do trả lại lần trước giữ nguyên để kế toán đối chiếu.
        const header = {
          stocktakeDate,
          branchCode,
          departmentCode: departmentCode || null,
          status: STOCKTAKE_PENDING,
          note: cleanText(body.note) || null,
          approvedBy: null,
          approvedAt: null,
        };
        let session;
        if (existing) {
          session = await tx.assetStocktakeSession.update({ where: { id: existing.id }, data: header });
        } else {
          const { head, format } = documentCodeSeries({ prefix: "KKTS", date: stocktakeDate, branchCode, legacyHead: `KKTS-${stocktakeDate.getFullYear()}-` });
          const issued = await tx.$queryRaw<Array<{ code: string }>>`SELECT "code" FROM "AssetStocktakeSession" WHERE "code" LIKE ${head + "%"}`;
          session = await tx.assetStocktakeSession.create({
            data: {
              ...header,
              code: format(nextSeqFromCodes(issued.map((row) => row.code), head)),
              createdBy: auth.session.name,
            },
          });
        }
        await tx.assetStocktakeLine.deleteMany({ where: { sessionId: session.id } });
        await tx.assetStocktakeLine.createMany({ data: lineData.map((line) => ({ ...line, sessionId: session.id })) });
        return tx.assetStocktakeSession.findUnique({ where: { id: session.id }, include: { lines: { include: { asset: true } } } });
      });

      await writeAuditLog({ session: auth.session, module: "/assets", action: existing ? "RESUBMIT_ASSET_STOCKTAKE" : "SUBMIT_ASSET_STOCKTAKE", entityType: "AssetStocktakeSession", entityId: result?.id || null, entityCode: result?.code || null, branchCode, metadata: { lines: lines.length, departmentCode: departmentCode || null } });
      return NextResponse.json(result, { status: existing ? 200 : 201 });
    }

    /** Kế toán trả lại phiên đang Chờ duyệt kèm lý do; không đụng số lượng tài sản. */
    if (action === "RETURN_ASSET_STOCKTAKE") {
      const sessionId = cleanText(body.sessionId) || cleanText(body.id);
      const reason = cleanText(body.reason);
      if (!sessionId) businessError("Thiếu phiên kiểm kê cần trả lại");
      if (!reason) businessError("Nhập lý do trả lại để nhà hàng biết cần sửa gì");
      const stocktake = await prisma.assetStocktakeSession.findUnique({ where: { id: sessionId } });
      if (!stocktake) businessError("Không tìm thấy phiên kiểm kê tài sản");
      assertBranchAccess(auth.session, stocktake.branchCode);
      if (stocktake.status !== STOCKTAKE_PENDING) {
        businessError(`Phiên kiểm kê ${stocktake.code} đang ở trạng thái ${stocktakeStatusLabel(stocktake.status)}, chỉ trả lại được phiên Chờ duyệt.`);
      }
      const result = await prisma.assetStocktakeSession.update({
        where: { id: sessionId },
        data: { status: STOCKTAKE_RETURNED, returnedReason: reason, returnedBy: auth.session.name, returnedAt: new Date() },
      });
      await writeAuditLog({ session: auth.session, module: "/assets", action: "RETURN_ASSET_STOCKTAKE", entityType: "AssetStocktakeSession", entityId: sessionId, entityCode: stocktake.code, branchCode: stocktake.branchCode, metadata: { reason } });
      return NextResponse.json(result);
    }

    /** Kế toán duyệt phiên đang Chờ duyệt: cộng phần chênh (đếm − sổ sách lúc đếm) vào số lượng tài sản. */
    if (action === "APPROVE_ASSET_STOCKTAKE") {
      const sessionId = cleanText(body.sessionId) || cleanText(body.id);
      if (!sessionId) businessError("Chọn phiên kiểm kê cần duyệt ở danh sách phiên (nhà hàng bấm Gửi duyệt trước).");
      const stocktake = await prisma.assetStocktakeSession.findUnique({ where: { id: sessionId }, include: { lines: { include: { asset: true } } } });
      if (!stocktake) businessError("Không tìm thấy phiên kiểm kê tài sản");
      assertBranchAccess(auth.session, stocktake.branchCode);
      if (stocktake.status !== STOCKTAKE_PENDING) {
        businessError(`Phiên kiểm kê ${stocktake.code} đang ở trạng thái ${stocktakeStatusLabel(stocktake.status)}, chỉ duyệt được phiên Chờ duyệt.`);
      }
      const result = await prisma.$transaction(async (tx) => {
        for (const line of stocktake.lines) {
          const variance = line.actualQuantity - line.systemQuantity;
          if (Math.abs(variance) <= 0.000001) continue;
          // Duyệt kiểm kê = số đếm là số chốt; cộng theo phần chênh để giữ thay đổi phát sinh sau lúc đếm.
          await tx.assetRecord.update({ where: { id: line.assetId }, data: { quantity: { increment: variance } } });
        }
        await tx.assetStocktakeSession.update({
          where: { id: sessionId },
          data: { status: STOCKTAKE_APPROVED, approvedBy: auth.session.name, approvedAt: new Date() },
        });
        return tx.assetStocktakeSession.findUnique({ where: { id: sessionId }, include: { lines: { include: { asset: true } } } });
      });
      await writeAuditLog({ session: auth.session, module: "/assets", action: "APPROVE_ASSET_STOCKTAKE", entityType: "AssetStocktakeSession", entityId: sessionId, entityCode: stocktake.code, branchCode: stocktake.branchCode, metadata: { lines: stocktake.lines.length, departmentCode: stocktake.departmentCode } });
      return NextResponse.json(result);
    }

    /** Xoá phiên chưa duyệt (đếm nhầm cả phiên): vào Thùng rác, không đụng số lượng tài sản. */
    if (action === "DELETE_ASSET_STOCKTAKE") {
      const sessionId = cleanText(body.sessionId) || cleanText(body.id);
      if (!sessionId) businessError("Thiếu phiên kiểm kê cần xoá");
      const stocktake = await prisma.assetStocktakeSession.findUnique({ where: { id: sessionId } });
      if (!stocktake) businessError("Không tìm thấy phiên kiểm kê tài sản");
      assertBranchAccess(auth.session, stocktake.branchCode);
      if (stocktake.status === STOCKTAKE_APPROVED) businessError(`Phiên kiểm kê ${stocktake.code} đã duyệt nên không xoá được. Nhờ kế toán Mở lại trước.`);
      return NextResponse.json(await softDeleteRecord({ model: "AssetStocktakeSession", id: sessionId, session: auth.session, reason: cleanText(body.reason) || null }));
    }

    /**
     * Mở lại phiên kiểm kê tài sản đã duyệt (quyền "Duyệt"): trừ lại đúng phần chênh đã cộng lúc
     * duyệt và đưa phiên về Chờ duyệt để nhà hàng sửa, kế toán duyệt lại.
     */
    if (action === "REOPEN_ASSET_STOCKTAKE") {
      const sessionId = cleanText(body.sessionId) || cleanText(body.id);
      if (!sessionId) businessError("Thiếu phiên kiểm kê cần mở lại");
      const stocktake = await prisma.assetStocktakeSession.findUnique({ where: { id: sessionId }, include: { lines: { include: { asset: true } } } });
      if (!stocktake) businessError("Không tìm thấy phiên kiểm kê tài sản");
      assertBranchAccess(auth.session, stocktake.branchCode);
      if (stocktake.status !== STOCKTAKE_APPROVED) businessError(`Phiên kiểm kê ${stocktake.code} đang ở trạng thái ${stocktakeStatusLabel(stocktake.status)}, chưa duyệt nên không có gì để mở lại.`);
      await assertPeriodOpen({ date: stocktake.stocktakeDate, branchCode: stocktake.branchCode }, "mở lại phiên kiểm kê tài sản");

      const result = await prisma.$transaction(async (tx) => {
        for (const line of stocktake.lines) {
          const variance = line.actualQuantity - line.systemQuantity;
          if (Math.abs(variance) <= 0.000001) continue;
          await tx.assetRecord.update({ where: { id: line.assetId }, data: { quantity: { decrement: variance } } });
        }
        await tx.assetStocktakeSession.update({ where: { id: sessionId }, data: { status: STOCKTAKE_PENDING, approvedBy: null, approvedAt: null } });
        return tx.assetStocktakeSession.findUnique({ where: { id: sessionId }, include: { lines: { include: { asset: true } } } });
      });

      await writeAuditLog({ session: auth.session, module: "/assets", action: "REOPEN_ASSET_STOCKTAKE", entityType: "AssetStocktakeSession", entityId: sessionId, entityCode: stocktake.code, branchCode: stocktake.branchCode, metadata: { reversed: stocktake.lines.map((line) => ({ code: line.asset.code, variance: line.actualQuantity - line.systemQuantity })) } });
      return NextResponse.json(result);
    }

    if (action === "CONFIGURE_DEPRECIATION") {
      const assetId = cleanText(body.assetId);
      const usefulLifeMonths = roundPeriodCount(body.usefulLifeMonths);
      if (!assetId || usefulLifeMonths <= 0) businessError("Tài sản và số tháng sử dụng là bắt buộc");
      const asset = await prisma.assetRecord.findUnique({ where: { id: assetId } });
      if (!asset) businessError("Không tìm thấy tài sản");
      assertBranchAccess(auth.session, asset.branchCode);
      const result = await prisma.assetRecord.update({
        where: { id: assetId },
        data: {
          usefulLifeMonths,
          depreciationStartDate: toDate(body.depreciationStartDate),
          residualValue: toNumber(body.residualValue),
        },
      });
      return NextResponse.json(result);
    }

    if (action === "RUN_DEPRECIATION") {
      const period = normalizePeriod(body.period);
      const branchCode = requestedBranch(auth.session, cleanText(body.branchCode) || "ALL");
      if (!period) businessError("Kỳ khấu hao phải có dạng YYYY-MM");
      const periodDate = new Date(`${period}-01T00:00:00`);
      if (await isPeriodLocked(periodDate, branchCode)) businessError("Kỳ kế toán đã khóa");
      const assets = await prisma.assetRecord.findMany({
        where: {
          status: "IN_USE",
          usefulLifeMonths: { gt: 0 },
          depreciationStartDate: { lte: new Date(`${period}-28T23:59:59`) },
          ...(branchCode !== "ALL" ? { branchCode } : {}),
        },
      });
      let created = 0;
      let totalAmount = 0;
      for (const asset of assets) {
        const exists = await prisma.assetDepreciation.findUnique({ where: { assetId_period: { assetId: asset.id, period } } });
        if (exists) continue;
        const previous = await prisma.assetDepreciation.aggregate({ where: { assetId: asset.id }, _sum: { depreciationAmount: true }, _count: { _all: true } });
        // Số khấu hao tháng làm tròn tới đồng; phần còn lại có thể trích nốt = giá trị còn lại −
        // giá trị thanh lý. Cùng luật với chi phí phân bổ (`splitAmountByPeriods`): các kỳ đầu
        // lấy số tròn, KỲ CUỐI lấy đúng phần còn lại — nếu không thì làm tròn dồn qua 60 tháng
        // để lại vài đồng lẻ treo mãi trên giá trị tài sản, hoặc đẻ thêm một kỳ khấu hao 1 đồng.
        const remaining = Math.max(0, Math.round(asset.currentValue - asset.residualValue));
        // Tài sản/CCDC khai ở số dư đầu kỳ đang phân bổ dở: số kỳ đã trích trước khi lên hệ
        // thống tính vào tiến độ, số khấu hao mỗi kỳ = phần còn lại chia đều số kỳ còn lại.
        const monthlyAmount = assetMonthlyDepreciation(asset);
        const isFinalPeriod = (asset.openingDepreciatedPeriods || 0) + previous._count._all + 1 >= (asset.usefulLifeMonths || 1);
        const amount = isFinalPeriod ? remaining : Math.min(monthlyAmount, remaining);
        if (amount <= 0) continue;
        await prisma.$transaction([
          prisma.assetDepreciation.create({
            data: {
              assetId: asset.id,
              period,
              depreciationAmount: amount,
              accumulatedDepreciation: (asset.accumulatedDepreciation || 0) + (previous._sum.depreciationAmount || 0) + amount,
              remainingValue: asset.currentValue - amount,
              runBy: auth.session.name,
            },
          }),
          prisma.assetRecord.update({ where: { id: asset.id }, data: { currentValue: { decrement: amount } } }),
        ]);
        created += 1;
        totalAmount += amount;
      }
      return NextResponse.json({ created, totalAmount });
    }

    /**
     * Mở lại kỳ khấu hao đã chạy để chạy lại.
     *
     * Chạy khấu hao là thao tác một chiều: RUN_DEPRECIATION bỏ qua tài sản đã có dòng của kỳ,
     * nên khai sai số tháng / giá trị còn lại xong mới phát hiện thì không có đường sửa. Mở lại
     * = xoá dòng khấu hao của kỳ, cộng trả giá trị còn lại của tài sản và xoá luôn bút toán
     * 6424/214 đã đẩy sang sổ cái, đưa tài sản về đúng trạng thái trước khi chạy.
     *
     * Chỉ mở được kỳ SAU CÙNG của mỗi tài sản: lũy kế và giá trị còn lại của các kỳ sau được
     * tính chồng lên kỳ này, xoá kỳ giữa sẽ để lại dãy lũy kế sai mà không ai nhìn ra. Kỳ sau
     * còn số thì trả về đúng danh sách kỳ để người dùng lùi dần từ kỳ mới nhất.
     */
    if (action === "REOPEN_DEPRECIATION") {
      const period = normalizePeriod(body.period);
      const branchCode = requestedBranch(auth.session, cleanText(body.branchCode) || "ALL");
      const assetId = cleanText(body.assetId);
      if (!period) businessError("Kỳ khấu hao phải có dạng YYYY-MM");
      const rows = await prisma.assetDepreciation.findMany({
        where: {
          period,
          ...(assetId ? { assetId } : {}),
          ...(branchCode !== "ALL" ? { asset: { branchCode } } : {}),
        },
        include: { asset: true },
      });
      if (rows.length === 0) businessError(`Kỳ ${period} chưa chạy khấu hao cho tài sản nào, không có gì để mở lại`);
      for (const row of rows) assertBranchAccess(auth.session, row.asset.branchCode);

      // Kỳ khóa sổ chặn theo đúng cửa hàng của từng tài sản, không chỉ cửa hàng đang lọc.
      await assertPeriodOpen(
        [...new Set(rows.map((row) => row.asset.branchCode))].map((branch) => ({ period, branchCode: branch })),
        "mở lại khấu hao",
      );

      const laterPeriods = await prisma.assetDepreciation.findMany({
        where: { assetId: { in: rows.map((row) => row.assetId) }, period: { gt: period } },
        select: { period: true },
        distinct: ["period"],
        orderBy: { period: "desc" },
      });
      if (laterPeriods.length > 0) {
        businessError(`Các kỳ sau đã chạy khấu hao (${laterPeriods.map((row) => row.period).join(", ")}). Mở lại từ kỳ mới nhất rồi lùi dần về ${period}.`);
      }

      const transferredRow = rows.find((row) => row.asset.status === ASSET_TRANSFERRED);
      if (transferredRow) {
        businessError(`${transferredRow.asset.code} (đợt ${transferredRow.asset.lotNo}) đã điều chuyển sang nhà hàng khác — huỷ phiếu điều chuyển trước rồi mới mở lại khấu hao các kỳ trước khi chuyển.`);
      }
      const restorable = rows.filter((row) => row.asset.status !== "DISPOSED");
      const totalAmount = rows.reduce((sum, row) => sum + row.depreciationAmount, 0);
      await prisma.$transaction(async (tx) => {
        await tx.journalEntry.deleteMany({ where: { sourceType: "DEPRECIATION", sourceId: { in: rows.map((row) => row.id) } } });
        await tx.assetDepreciation.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } });
        // Tài sản đã thanh lý bị ép giá trị còn lại về 0 lúc thanh lý; cộng trả vào đó là dựng
        // lại giá trị cho một tài sản không còn dùng, nên chỉ hoàn cho tài sản đang sử dụng.
        for (const row of restorable) {
          await tx.assetRecord.update({ where: { id: row.assetId }, data: { currentValue: { increment: row.depreciationAmount } } });
        }
      });

      await writeAuditLog({
        session: auth.session,
        module: "/assets",
        action: "REOPEN_DEPRECIATION",
        entityType: "AssetDepreciation",
        entityId: assetId || null,
        entityCode: period,
        branchCode,
        metadata: { period, reopened: rows.length, totalAmount, skippedDisposed: rows.length - restorable.length },
      });
      return NextResponse.json({ reopened: rows.length, totalAmount, restored: restorable.length, period });
    }

    if (action === "SCHEDULE_MAINTENANCE") {
      const assetId = cleanText(body.assetId);
      if (!assetId) businessError("Thiếu tài sản cần bảo trì");
      const asset = await prisma.assetRecord.findUnique({ where: { id: assetId } });
      if (!asset) businessError("Không tìm thấy tài sản");
      assertBranchAccess(auth.session, asset.branchCode);
      const scheduledDate = toDate(body.scheduledDate);
      const recurrenceRule = cleanText(body.recurrenceRule) || "NONE";
      const recurrenceInterval = Math.max(1, Math.floor(toNumber(body.recurrenceInterval) || 1));
      const recurrenceEndDate = body.recurrenceEndDate ? toDate(body.recurrenceEndDate) : null;
      const dates = maintenanceDates(scheduledDate, recurrenceRule, recurrenceInterval, recurrenceEndDate);
      const shouldCreateWorkTask = body.createWorkTask !== false;
      const result = await prisma.$transaction(async (tx) => {
        const created = [];
        for (const date of dates) {
          const maintenance = await tx.assetMaintenance.create({
            data: {
              assetId,
              maintenanceType: cleanText(body.maintenanceType) || "Định kỳ",
              scheduledDate: date,
              supplierName: cleanText(body.supplierName) || null,
              cost: toNumber(body.cost),
              recurrenceRule: recurrenceRule === "NONE" ? null : recurrenceRule,
              recurrenceInterval,
              recurrenceEndDate,
              note: cleanText(body.note) || null,
              createdBy: auth.session.name,
            },
          });
          if (!shouldCreateWorkTask) {
            created.push(maintenance);
            continue;
          }
          const workItem = await tx.workItem.create({
            data: {
              code: await nextWorkItemCode(tx),
              title: `Bảo trì ${asset.code} - ${asset.name}`,
              description: `${cleanText(body.maintenanceType) || "Bảo trì định kỳ"}${maintenance.supplierName ? ` - ${maintenance.supplierName}` : ""}`,
              branchCode: asset.branchCode,
              departmentCode: asset.departmentCode || "OPS",
              assigneeName: cleanText(body.assigneeName) || auth.session.name,
              linkedModule: "ASSET_MAINTENANCE",
              linkedId: maintenance.id,
              linkedCode: asset.code,
              checklistJson: JSON.stringify(["Kiểm tra tình trạng thiết bị", "Ghi nhận chi phí/phát sinh", "Cập nhật kết quả bảo trì"]),
              priority: "MEDIUM",
              dueDate: date,
              createdBy: auth.session.name,
              histories: { create: { action: "CREATED_FROM_ASSET_MAINTENANCE", toStatus: "TODO", actor: auth.session.name, note: cleanText(body.note) || null } },
            },
          });
          created.push(await tx.assetMaintenance.update({ where: { id: maintenance.id }, data: { linkedWorkItemId: workItem.id } }));
        }
        return created.length === 1 ? created[0] : { created: created.length, items: created };
      });
      return NextResponse.json(result, { status: 201 });
    }

    if (action === "COMPLETE_MAINTENANCE") {
      const id = cleanText(body.id);
      if (!id) businessError("Thiếu lịch bảo trì");
      const maintenance = await prisma.assetMaintenance.findUnique({ where: { id }, include: { asset: true } });
      if (!maintenance) businessError("Không tìm thấy lịch bảo trì");
      assertBranchAccess(auth.session, maintenance.asset.branchCode);
      const result = await prisma.assetMaintenance.update({
        where: { id },
        data: { status: "COMPLETED", completedDate: toDate(body.completedDate), cost: toNumber(body.cost), note: cleanText(body.note) || undefined },
      });
      if (maintenance.linkedWorkItemId) {
        await prisma.workItem.update({
          where: { id: maintenance.linkedWorkItemId },
          data: {
            status: "COMPLETED",
            completedAt: new Date(),
            histories: { create: { action: "COMPLETED_FROM_ASSET_MAINTENANCE", fromStatus: "TODO", toStatus: "COMPLETED", actor: auth.session.name, note: cleanText(body.note) || null } },
          },
        });
      }
      return NextResponse.json(result);
    }

    /**
     * Mở lại lịch bảo trì đã hoàn tất: đưa về Đang chờ, xoá ngày hoàn thành và mở lại công
     * việc liên quan. Chi phí ghi nhầm chỉ sửa được bằng cách bấm Hoàn tất lại với số đúng.
     */
    if (action === "REOPEN_MAINTENANCE") {
      const id = cleanText(body.id);
      if (!id) businessError("Thiếu lịch bảo trì cần mở lại");
      const maintenance = await prisma.assetMaintenance.findUnique({ where: { id }, include: { asset: true } });
      if (!maintenance) businessError("Không tìm thấy lịch bảo trì");
      assertBranchAccess(auth.session, maintenance.asset.branchCode);
      if (maintenance.status !== "COMPLETED") businessError("Lịch bảo trì này chưa hoàn tất nên không có gì để mở lại.");
      await assertPeriodOpen({ date: maintenance.completedDate || maintenance.scheduledDate, branchCode: maintenance.asset.branchCode }, "mở lại lịch bảo trì");

      const result = await prisma.assetMaintenance.update({ where: { id }, data: { status: "SCHEDULED", completedDate: null } });
      if (maintenance.linkedWorkItemId) {
        await prisma.workItem.update({
          where: { id: maintenance.linkedWorkItemId },
          data: {
            status: "TODO",
            completedAt: null,
            histories: { create: { action: "REOPENED_FROM_ASSET_MAINTENANCE", fromStatus: "COMPLETED", toStatus: "TODO", actor: auth.session.name, note: cleanText(body.note) || null } },
          },
        });
      }
      await writeAuditLog({ session: auth.session, module: "/assets", action: "REOPEN_MAINTENANCE", entityType: "AssetMaintenance", entityId: id, entityCode: maintenance.asset.code, branchCode: maintenance.asset.branchCode, metadata: { cost: maintenance.cost, completedDate: maintenance.completedDate } });
      return NextResponse.json(result);
    }

    /**
     * Mở lại báo hỏng đã xử lý.
     *
     * RESOLVE_DAMAGE rẽ bốn nhánh và nhánh nào cũng để lại dấu vết ngoài bản ghi báo hỏng:
     * tăng nguyên giá, sinh phiếu phân bổ, sinh công nợ NCC, hoặc lập phiếu chi. Chọn nhầm
     * cách xử lý mà không mở lại được thì mỗi lần nhầm là một chứng từ rác nằm lại trong sổ.
     * Mở lại gỡ đúng thứ mà lần xử lý đó đã tạo ra rồi đưa báo hỏng về Chờ xử lý.
     */
    if (action === "REOPEN_DAMAGE") {
      const id = cleanText(body.id);
      if (!id) businessError("Thiếu báo hỏng cần mở lại");
      const report = await prisma.assetDamageReport.findUnique({ where: { id }, include: { asset: true } });
      if (!report) businessError("Không tìm thấy báo hỏng");
      assertBranchAccess(auth.session, report.asset.branchCode);
      if (report.status !== "COMPLETED") businessError(`Báo hỏng ${report.code} chưa xử lý xong nên không có gì để mở lại.`);
      const resolvedAt = report.resolvedAt || new Date();
      await assertPeriodOpen({ date: resolvedAt, branchCode: report.asset.branchCode }, "mở lại báo hỏng");

      const undone: string[] = [];
      if (report.repairTreatment === "CAPITALIZE" && report.repairCost > 0) {
        await prisma.assetRecord.update({ where: { id: report.assetId }, data: { originalCost: { decrement: report.repairCost }, currentValue: { decrement: report.repairCost } } });
        undone.push(`giảm lại nguyên giá ${report.repairCost}`);
      }
      if (report.repairTreatment === "ALLOCATE") {
        const accrual = await prisma.accrual.findFirst({ where: { sourceType: "ASSET_REPAIR", sourceId: report.id }, include: { schedules: true } });
        if (accrual) {
          // Kỳ nào đã ghi nhận chi phí thì số đã nằm trên P&L — bắt bỏ ghi nhận ở màn Sổ quỹ
          // trước, chứ xoá thẳng phiếu phân bổ sẽ để lại bút toán 6428 không còn gốc.
          const posted = accrual.schedules.filter((schedule) => schedule.status === "POSTED");
          if (posted.length > 0) {
            businessError(`Phiếu phân bổ ${accrual.code} đã ghi nhận ${posted.length} kỳ (${posted.map((schedule) => schedule.period).join(", ")}). Bỏ ghi nhận các kỳ đó ở tab Trích trước rồi mới mở lại báo hỏng.`);
          }
          await prisma.accrual.delete({ where: { id: accrual.id } });
          undone.push(`xoá phiếu phân bổ ${accrual.code}`);
        }
      }
      if (report.repairTreatment === "DEBT") {
        const debt = await prisma.debtRecord.findFirst({ where: { sourceType: "ASSET_REPAIR", sourceId: report.id }, include: { settlements: true } });
        if (debt) {
          if (debt.settlements.length > 0) {
            businessError(`Công nợ ${debt.code} của báo hỏng này đã được gạch nợ. Hoàn tác các phiếu thu/chi gạch nợ trước rồi mới mở lại.`);
          }
          await prisma.debtRecord.delete({ where: { id: debt.id } });
          await prisma.journalEntry.deleteMany({ where: { sourceType: "DEBT_PAYABLE", sourceId: debt.id } });
          undone.push(`xoá công nợ ${debt.code}`);
        }
      }
      if (report.repairTreatment === "EXPENSE") {
        const voucher = await prisma.financialVoucher.findFirst({ where: { sourceDocumentCode: report.code, voucherType: "PAYMENT" } });
        if (voucher) {
          await prisma.financialVoucher.delete({ where: { id: voucher.id } });
          await prisma.journalEntry.deleteMany({ where: { sourceType: "VOUCHER", sourceId: voucher.id } });
          undone.push(`xoá phiếu chi ${voucher.code}`);
        }
      }

      const result = await prisma.assetDamageReport.update({
        where: { id },
        data: { status: "NEW", repairCost: 0, repairTreatment: null, resolvedAt: null, resolvedBy: null },
      });
      if (report.linkedWorkItemId) {
        await prisma.workItem.update({
          where: { id: report.linkedWorkItemId },
          data: {
            status: "TODO",
            completedAt: null,
            histories: { create: { action: "REOPENED_FROM_ASSET_REPAIR", fromStatus: "COMPLETED", toStatus: "TODO", actor: auth.session.name, note: cleanText(body.note) || null } },
          },
        });
      }
      await writeAuditLog({ session: auth.session, module: "/assets", action: "REOPEN_DAMAGE", entityType: "AssetDamageReport", entityId: id, entityCode: report.code, branchCode: report.asset.branchCode, metadata: { treatment: report.repairTreatment, repairCost: report.repairCost, undone } });
      return NextResponse.json({ ...result, undone });
    }

    /**
     * Mở lại tài sản đã thanh lý.
     *
     * Thanh lý ép giá trị còn lại về 0 và không lưu lại giá trị trước đó, nên khôi phục bằng
     * cách dựng lại theo đúng công thức mà mọi luồng khác vẫn giữ: nguyên giá trừ tổng khấu
     * hao đã chạy. Ghi tăng đặt giá trị còn lại = nguyên giá, khấu hao trừ dần, sửa chữa ghi
     * tăng cộng vào cả hai vế — nên đẳng thức này luôn đúng ngoài lúc đã thanh lý.
     */
    if (action === "REOPEN_DISPOSAL") {
      const assetId = cleanText(body.assetId) || cleanText(body.id);
      if (!assetId) businessError("Thiếu tài sản cần mở lại");
      const asset = await prisma.assetRecord.findUnique({ where: { id: assetId } });
      if (!asset) businessError("Không tìm thấy tài sản");
      assertBranchAccess(auth.session, asset.branchCode);
      if (asset.status !== "DISPOSED") businessError(`Tài sản ${asset.code} chưa thanh lý nên không có gì để mở lại.`);
      const disposalDate = asset.disposalDate || new Date();
      await assertPeriodOpen({ date: disposalDate, branchCode: asset.branchCode }, "mở lại thanh lý tài sản");

      const depreciated = await prisma.assetDepreciation.aggregate({ where: { assetId }, _sum: { depreciationAmount: true } });
      const restoredValue = Math.max(0, asset.originalCost - (depreciated._sum.depreciationAmount || 0));

      const receipt = await prisma.financialVoucher.findFirst({ where: { sourceDocumentCode: asset.code, voucherType: "RECEIPT", categoryCode: "ASSET_DISPOSAL" } });
      if (receipt) {
        await prisma.financialVoucher.delete({ where: { id: receipt.id } });
        await prisma.journalEntry.deleteMany({ where: { sourceType: "VOUCHER", sourceId: receipt.id } });
      }

      const result = await prisma.assetRecord.update({
        where: { id: assetId },
        data: {
          status: "IN_USE",
          disposalStatus: null,
          disposalDate: null,
          disposalAmount: 0,
          disposalNote: null,
          currentValue: restoredValue,
        },
      });
      await writeAuditLog({ session: auth.session, module: "/assets", action: "REOPEN_DISPOSAL", entityType: "AssetRecord", entityId: assetId, entityCode: asset.code, branchCode: asset.branchCode, metadata: { disposalAmount: asset.disposalAmount, restoredValue, removedVoucher: receipt?.code || null } });
      return NextResponse.json(result);
    }

    if (action === "REPORT_DAMAGE") {
      const assetId = cleanText(body.assetId);
      const description = cleanText(body.description);
      if (!assetId || !description) businessError("Tài sản và mô tả hư hỏng là bắt buộc");
      const asset = await prisma.assetRecord.findUnique({ where: { id: assetId } });
      if (!asset) businessError("Không tìm thấy tài sản");
      assertBranchAccess(auth.session, asset.branchCode);
      const reportedAt = new Date();
      const { head, format } = documentCodeSeries({ prefix: "BH", date: reportedAt, branchCode: asset.branchCode, legacyHead: `BH-${reportedAt.getFullYear()}-` });
      const issuedReports = await prisma.assetDamageReport.findMany({ where: { code: { startsWith: head }, deletedAt: undefined }, select: { code: true } });
      const code = format(nextSeqFromCodes(issuedReports.map((row) => row.code), head));
      const result = await prisma.$transaction(async (tx) => {
        const report = await tx.assetDamageReport.create({
          data: {
            code,
            assetId,
            severity: cleanText(body.severity) || "MEDIUM",
            description,
            reportedBy: auth.session.name,
            note: cleanText(body.note) || null,
          },
        });
        const workItem = await tx.workItem.create({
          data: {
            code: await nextWorkItemCode(tx),
            title: `Xử lý sửa chữa ${asset.code} - ${asset.name}`,
            description,
            branchCode: asset.branchCode,
            departmentCode: asset.departmentCode || "OPS",
            assigneeName: cleanText(body.assigneeName) || auth.session.name,
            linkedModule: "ASSET_DAMAGE_REPORT",
            linkedId: report.id,
            linkedCode: code,
            checklistJson: JSON.stringify(["Kiểm tra hiện trạng", "Đề xuất xử lý/nhà cung cấp", "Cập nhật chi phí thực tế", "Hoàn tất sửa chữa"]),
            priority: cleanText(body.severity) === "HIGH" ? "HIGH" : "MEDIUM",
            dueDate: body.dueDate ? toDate(body.dueDate) : new Date(Date.now() + 24 * 60 * 60 * 1000),
            createdBy: auth.session.name,
            histories: { create: { action: "CREATED_FROM_ASSET_DAMAGE", toStatus: "TODO", actor: auth.session.name, note: cleanText(body.note) || null } },
          },
        });
        return tx.assetDamageReport.update({ where: { id: report.id }, data: { linkedWorkItemId: workItem.id } });
      });
      return NextResponse.json(result, { status: 201 });
    }

    if (action === "RESOLVE_DAMAGE") {
      const id = cleanText(body.id);
      const treatment = cleanText(body.repairTreatment) || "EXPENSE";
      const repairCost = toNumber(body.repairCost);
      const report = await prisma.assetDamageReport.findUnique({ where: { id }, include: { asset: true } });
      if (!report) businessError("Không tìm thấy báo hỏng");
      assertBranchAccess(auth.session, report.asset.branchCode);
      const resolvedAt = toDate(body.resolvedAt);
      if (await isPeriodLocked(resolvedAt, report.asset.branchCode)) businessError("Kỳ kế toán đã khóa");
      const result = await prisma.$transaction(async (tx) => {
        if (treatment === "CAPITALIZE" && repairCost > 0) {
          await tx.assetRecord.update({ where: { id: report.assetId }, data: { originalCost: { increment: repairCost }, currentValue: { increment: repairCost } } });
        }
        if (treatment === "ALLOCATE" && repairCost > 0) {
          const periods = Math.max(1, roundPeriodCount(body.numberOfPeriods || body.allocationMonths) || 6);
          const startPeriod = `${resolvedAt.getFullYear()}-${String(resolvedAt.getMonth() + 1).padStart(2, "0")}`;
          const categoryCode = cleanText(body.categoryCode) || "REPAIR";
          await tx.accrual.create({
            data: {
              code: `PBSC-${report.code}`,
              name: `Phân bổ sửa chữa ${report.asset.name}`,
              branchCode: report.asset.branchCode,
              categoryCode,
              totalAmount: repairCost,
              startPeriod,
              numberOfPeriods: periods,
              sourceType: "ASSET_REPAIR",
              sourceId: report.id,
              createdBy: auth.session.name,
              schedules: { create: buildAllocationSchedules(startPeriod, repairCost, periods) },
            },
          });
        }
        if (treatment === "DEBT" && repairCost > 0) {
          const partnerName = cleanText(body.supplierName) || report.asset.supplierName || "Nhà cung cấp sửa chữa";
          const partnerCode = cleanText(body.supplierCode) || report.asset.supplierCode || "NCC_REPAIR";
          const debtCode = `CN-${report.code}`;
          await tx.debtRecord.create({
            data: {
              code: debtCode,
              debtType: "PAYABLE",
              partnerGroup: "EXTERNAL",
              partnerCode,
              partnerName,
              branchCode: report.asset.branchCode,
              documentDate: resolvedAt,
              dueDate: body.dueDate ? toDate(body.dueDate) : null,
              categoryCode: cleanText(body.categoryCode) || "REPAIR",
              originalAmount: repairCost,
              outstandingAmount: repairCost,
              description: `Công nợ sửa chữa ${report.asset.code} - ${report.asset.name}: ${report.description}`,
              sourceType: "ASSET_REPAIR",
              sourceId: report.id,
              status: "OPEN",
            },
          });
        }
        if (treatment === "EXPENSE" && repairCost > 0) {
          const moneySourceCode = cleanText(body.moneySourceCode) || await defaultMoneySource(tx, report.asset.branchCode);
          const documentChannel = await documentChannelForSource(tx, moneySourceCode);
          await tx.financialVoucher.create({
            data: {
              code: await nextPaymentVoucherCode(tx, resolvedAt, report.asset.branchCode, documentChannel),
              sourceDocumentCode: report.code,
              voucherType: "PAYMENT",
              voucherDate: resolvedAt,
              partnerCode: cleanText(body.supplierCode) || report.asset.supplierCode || null,
              partnerName: cleanText(body.supplierName) || report.asset.supplierName || "Nhà cung cấp sửa chữa",
              branchCode: report.asset.branchCode,
              documentChannel,
              moneySourceCode,
              categoryCode: cleanText(body.categoryCode) || "REPAIR",
              amount: repairCost,
              description: `Chi phí sửa chữa ${report.asset.code} - ${report.asset.name}: ${report.description}`,
              status: "PENDING_REVIEW",
              createdBy: auth.session.name,
            },
          });
        }
        const updatedReport = await tx.assetDamageReport.update({
          where: { id },
          data: { status: "COMPLETED", repairCost, repairTreatment: treatment, resolvedAt, resolvedBy: auth.session.name, note: cleanText(body.note) || undefined },
        });
        if (updatedReport.linkedWorkItemId) {
          await tx.workItem.update({
            where: { id: updatedReport.linkedWorkItemId },
            data: {
              status: "COMPLETED",
              completedAt: new Date(),
              histories: { create: { action: "COMPLETED_FROM_ASSET_REPAIR", fromStatus: "TODO", toStatus: "COMPLETED", actor: auth.session.name, note: cleanText(body.note) || null } },
            },
          });
        }
        return updatedReport;
      });
      return NextResponse.json(result);
    }

    /**
     * Điều chuyển tài sản/CCDC sang nhà hàng khác (khách 27/11/2026) — lib/asset-transfer.ts.
     * Người lập phải có quyền nhà hàng đang giữ tài sản; bút toán ghi ngay sau khi lưu phiếu.
     */
    if (action === "TRANSFER_ASSET") {
      const assetId = cleanText(body.assetId);
      const source = await prisma.assetRecord.findUnique({ where: { id: assetId } });
      if (!source) businessError("Không tìm thấy tài sản / CCDC");
      assertBranchAccess(auth.session, source.branchCode);
      assertDepartmentAccess(auth.session, source.departmentCode, `Tài sản ${source.code}`);
      const transfer = await prisma.$transaction((tx) => createAssetTransfer(tx, {
        assetId,
        toBranchCode: cleanText(body.toBranchCode),
        toWarehouseCode: cleanText(body.toWarehouseCode) || null,
        toDepartmentCode: cleanText(body.toDepartmentCode) || null,
        transferDate: body.transferDate ? toDate(body.transferDate) : new Date(),
        quantity: body.quantity === undefined || body.quantity === "" ? source.quantity : toNumber(body.quantity),
        note: cleanText(body.note) || null,
        actor: auth.session.name,
      }), { timeout: 60_000 });
      await postAssetTransferJournals(transfer, postJournalEntry, auth.session.name);
      await writeAuditLog({ session: auth.session, module: "ASSET", action: "TRANSFER_ASSET", entityType: "AssetTransfer", entityId: transfer.id, entityCode: transfer.code, branchCode: transfer.fromBranchCode, metadata: { assetCode: transfer.assetCode, toBranchCode: transfer.toBranchCode, quantity: transfer.quantity, remainingValue: transfer.remainingValue, remainingPeriods: transfer.remainingPeriods } });
      return NextResponse.json(transfer);
    }

    if (action === "CANCEL_ASSET_TRANSFER") {
      const transferId = cleanText(body.transferId);
      const existing = await prisma.assetTransfer.findUnique({ where: { id: transferId } });
      if (!existing) businessError("Không tìm thấy phiếu điều chuyển");
      assertBranchAccess(auth.session, existing.fromBranchCode);
      const result = await prisma.$transaction((tx) => cancelAssetTransfer(tx, transferId, auth.session.name), { timeout: 60_000 });
      await writeAuditLog({ session: auth.session, module: "ASSET", action: "CANCEL_ASSET_TRANSFER", entityType: "AssetTransfer", entityId: result.id, entityCode: result.code, branchCode: result.fromBranchCode, metadata: { assetCode: result.assetCode, toBranchCode: result.toBranchCode } });
      return NextResponse.json(result);
    }

    if (action === "DISPOSE_ASSET") {
      const assetId = cleanText(body.assetId) || cleanText(body.id);
      const asset = await prisma.assetRecord.findUnique({ where: { id: assetId } });
      if (!asset) businessError("Không tìm thấy tài sản");
      assertBranchAccess(auth.session, asset.branchCode);
      if (asset.status === ASSET_TRANSFERRED) businessError(`${asset.code} (đợt ${asset.lotNo}) đã điều chuyển sang nhà hàng khác — thanh lý ở đợt bên nhà hàng nhận.`);

      const disposalDate = body.disposalDate ? toDate(body.disposalDate) : new Date();
      if (await isPeriodLocked(disposalDate, asset.branchCode)) businessError("Kỳ kế toán đã khóa");

      const disposalAmount = toNumber(body.disposalAmount);
      const disposalNote = cleanText(body.disposalNote) || cleanText(body.note);

      const result = await prisma.$transaction(async (tx) => {
        if (disposalAmount > 0) {
          const moneySourceCode = cleanText(body.moneySourceCode) || await defaultMoneySource(tx, asset.branchCode);
          const documentChannel = await documentChannelForSource(tx, moneySourceCode);
          // Cùng lý do: COUNT mọi phiếu thu (kể cả đã xoá mềm) sẽ cấp trúng mã đang sống. Và
          // cũng phải đọc thô để thấy phiếu trong thùng rác, nếu không lại đâm trúng mã của nó.
          const { head: disposalPrefix, format } = documentCodeSeries({ prefix: "PTTL", date: disposalDate, branchCode: asset.branchCode, legacyHead: "PTTL-" });
          const issuedDisposal = await tx.$queryRaw<Array<{ code: string }>>`SELECT "code" FROM "FinancialVoucher" WHERE "code" LIKE ${disposalPrefix + "%"}`;
          const voucherCode = format(nextSeqFromCodes(issuedDisposal.map((row) => row.code), disposalPrefix));
          await tx.financialVoucher.create({
            data: {
              code: voucherCode,
              sourceDocumentCode: asset.code,
              voucherType: "RECEIPT",
              voucherDate: disposalDate,
              partnerCode: asset.supplierCode || null,
              partnerName: asset.supplierName || "Thanh lý tài sản",
              branchCode: asset.branchCode,
              documentChannel,
              moneySourceCode,
              categoryCode: "ASSET_DISPOSAL",
              amount: disposalAmount,
              description: `Thu tiền thanh lý tài sản ${asset.code} - ${asset.name}`,
              status: "PENDING_REVIEW",
              createdBy: auth.session.name,
            },
          });
        }

        return tx.assetRecord.update({
          where: { id: assetId },
          data: {
            status: "DISPOSED",
            disposalStatus: "DISPOSED",
            disposalDate,
            disposalAmount,
            disposalNote: disposalNote || null,
            currentValue: 0,
          },
        });
      });

      return NextResponse.json(result);
    }

    businessError("Thao tác tài sản không hợp lệ");
  } catch (error) {
    // Lỗi cấp mã (thiếu tiền tố nhóm/phòng ban, hết dải mã) là lỗi nghiệp vụ, không phải lỗi hệ thống.
    if (error instanceof AssetCodeError) return NextResponse.json({ error: error.message }, { status: 409 });
    const result = apiError(error);
    return NextResponse.json({ error: result.message }, { status: result.status });
  }
}
