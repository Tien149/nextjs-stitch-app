import { NextResponse } from "next/server";
import { requireMenuAccess } from "@/lib/api-auth";
import type { DemoSession } from "@/lib/auth-demo";
import { assetSpecDepartmentAllowed, canEditAssetSpecs } from "@/lib/asset-spec-permission";
import { prisma } from "@/lib/prisma";
import { apiError, businessError, cleanText } from "@/lib/phase3";
import { writeAuditLog } from "@/lib/audit-log";
import { MAX_DOC_IMAGES, parseDocImages, saveDocImages } from "@/lib/document-images";
import { ASSET_CATALOG_IMAGE_ENTITY } from "@/lib/asset-catalog-specs";

/**
 * Ảnh của mã Tài sản / CCDC ở Danh mục mã (khách 23/12/2026) — ảnh sản phẩm, bảng thông số…
 * Dùng chung bảng DocumentImage (entityType "AssetCatalogItem", entityId = id dòng danh mục).
 * GET  ?entityId=          danh sách ảnh của mã
 * GET  ?id=                nội dung ảnh
 * POST { entityId, images } thêm ảnh  } quyền Sửa tài sản hoặc tick "Nhập thông số & ảnh"
 * DELETE ?id=              xoá ảnh    } (lib/asset-spec-permission, giới hạn phòng ban)
 */
const menuHref = "/assets";

function errorResponse(error: unknown) {
  const { message, status } = apiError(error);
  return NextResponse.json({ error: message }, { status });
}

async function catalogItem(id: string) {
  const item = await prisma.assetCatalogItem.findUnique({ where: { id }, select: { id: true, code: true, name: true, departmentCode: true, deletedAt: true } });
  if (!item || item.deletedAt) businessError("Không tìm thấy mã trong danh mục.");
  return item;
}

/** Thêm / xoá ảnh: quyền Sửa tài sản, hoặc quyền riêng "Nhập thông số & ảnh" trong phạm vi phòng ban. */
async function assertCanEditImages(session: DemoSession, item: { code: string; departmentCode: string | null }) {
  if (!canEditAssetSpecs(session)) businessError("Bạn không có quyền thêm / xoá ảnh của mã tài sản.");
  const records = await prisma.assetRecord.findMany({ where: { code: item.code }, select: { departmentCode: true }, distinct: ["departmentCode"] });
  if (!assetSpecDepartmentAllowed(session, [item.departmentCode, ...records.map((record) => record.departmentCode)])) {
    businessError(`Mã ${item.code} không thuộc phòng ban được phân công.`);
  }
}

export async function GET(request: Request) {
  const auth = requireMenuAccess(request, menuHref);
  if (!auth.ok) return auth.response;
  try {
    const params = new URL(request.url).searchParams;
    const imageId = cleanText(params.get("id"));
    if (imageId) {
      const image = await prisma.documentImage.findUnique({ where: { id: imageId } });
      if (!image || image.entityType !== ASSET_CATALOG_IMAGE_ENTITY) businessError("Không tìm thấy ảnh.");
      return new Response(Buffer.from(image.content), {
        headers: { "Content-Type": image.mimeType, "Cache-Control": "private, max-age=86400, immutable" },
      });
    }
    const item = await catalogItem(cleanText(params.get("entityId")));
    const images = await prisma.documentImage.findMany({
      where: { entityType: ASSET_CATALOG_IMAGE_ENTITY, entityId: item.id },
      orderBy: { createdAt: "asc" },
      select: { id: true, entityType: true, entityId: true, fileName: true, width: true, height: true, fileSize: true, uploadedBy: true, createdAt: true },
    });
    return NextResponse.json({ code: item.code, images });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  const auth = requireMenuAccess(request, menuHref);
  if (!auth.ok) return auth.response;
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const item = await catalogItem(cleanText(body.entityId));
    await assertCanEditImages(auth.session, item);
    const images = parseDocImages(body.images);
    if (images.length === 0) businessError("Chưa chọn ảnh.");
    const existing = await prisma.documentImage.count({ where: { entityType: ASSET_CATALOG_IMAGE_ENTITY, entityId: item.id } });
    if (existing + images.length > MAX_DOC_IMAGES) businessError(`Mỗi mã tối đa ${MAX_DOC_IMAGES} ảnh (đang có ${existing}).`);
    await saveDocImages(prisma, ASSET_CATALOG_IMAGE_ENTITY, item.id, images, auth.session.name);
    await writeAuditLog({ session: auth.session, module: menuHref, action: "ADD_ASSET_CATALOG_IMAGE", entityType: "AssetCatalogItem", entityId: item.id, entityCode: item.code, metadata: { added: images.length } });
    return NextResponse.json({ added: images.length }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request) {
  const auth = requireMenuAccess(request, menuHref);
  if (!auth.ok) return auth.response;
  try {
    const id = cleanText(new URL(request.url).searchParams.get("id"));
    const image = await prisma.documentImage.findUnique({ where: { id }, select: { id: true, entityType: true, entityId: true, fileName: true } });
    if (!image || image.entityType !== ASSET_CATALOG_IMAGE_ENTITY) businessError("Không tìm thấy ảnh.");
    const item = await catalogItem(image.entityId);
    await assertCanEditImages(auth.session, item);
    await prisma.documentImage.delete({ where: { id } });
    await writeAuditLog({ session: auth.session, module: menuHref, action: "DELETE_ASSET_CATALOG_IMAGE", entityType: "AssetCatalogItem", entityId: image.entityId, entityCode: item?.code, metadata: { fileName: image.fileName } });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}
