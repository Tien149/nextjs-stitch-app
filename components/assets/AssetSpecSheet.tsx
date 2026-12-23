"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { PhotoGallery } from "@/components/DocumentPhotos";
import type { AssetSpec } from "@/lib/asset-catalog-specs";

/**
 * Thông số kỹ thuật + ảnh của một mã Tài sản / CCDC (khai ở Danh mục mã — khách 23/12/2026).
 * Dùng ở hồ sơ (mọi đợt của mã đều thấy chung) và ở dòng danh mục.
 */
type CatalogDetail = { id: string; code: string; name: string; unit: string | null; note: string | null; specifications: AssetSpec[]; imageCount: number };
type ImageMeta = { id: string; fileName: string };

const IMAGE_API = "/api/assets/catalog/images";

/** Bảng thông số + dải ảnh của một mã, tự tải theo mã. */
export function AssetSpecDetails({ code, headers, canEditImages = false, compact = false }: {
  code: string;
  headers: () => Record<string, string>;
  canEditImages?: boolean;
  compact?: boolean;
}) {
  const [detail, setDetail] = useState<CatalogDetail | null>(null);
  const [images, setImages] = useState<ImageMeta[]>([]);
  const [error, setError] = useState("");
  const [gallery, setGallery] = useState(false);
  const [zoom, setZoom] = useState<ImageMeta | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const response = await fetch(`/api/assets/catalog?code=${encodeURIComponent(code)}`, { headers: headers() });
      const payload = await response.json().catch(() => ({}));
      if (cancelled) return;
      if (!response.ok) {
        setError(payload.error || "Không tải được thông số");
        return;
      }
      const item = payload.item as CatalogDetail;
      setDetail(item);
      if (item.imageCount > 0) {
        const imageResponse = await fetch(`${IMAGE_API}?entityId=${encodeURIComponent(item.id)}`, { headers: headers() });
        const imagePayload = await imageResponse.json().catch(() => ({}));
        if (!cancelled) setImages(imageResponse.ok ? imagePayload.images || [] : []);
      } else {
        setImages([]);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, version]);

  if (error) return <p className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">{error}</p>;
  if (!detail) return <p className="py-4 text-center text-xs text-slate-400">Đang tải thông số…</p>;

  const specs = detail.specifications || [];
  return (
    <div className="space-y-3">
      {images.length > 0 && (
        <div className={`grid gap-2 ${compact ? "grid-cols-4" : "grid-cols-2 sm:grid-cols-3"}`}>
          {images.map((image) => (
            <button key={image.id} type="button" onClick={() => setZoom(image)} className="group aspect-square overflow-hidden rounded-lg border border-slate-200 bg-slate-50">
              {/* eslint-disable-next-line @next/next/no-img-element -- ảnh lấy từ API có kiểm quyền */}
              <img src={`${IMAGE_API}?id=${image.id}`} alt={image.fileName} loading="lazy" className="h-full w-full object-contain transition-transform group-hover:scale-105" />
            </button>
          ))}
        </div>
      )}
      {specs.length > 0 ? (
        <table className="w-full overflow-hidden rounded-lg border border-slate-200 text-xs">
          <tbody>
            {specs.map((spec, index) => (
              <tr key={index} className={index % 2 ? "bg-white" : "bg-slate-50"}>
                <td className="w-2/5 px-3 py-2 text-slate-500">{spec.label}</td>
                <td className="px-3 py-2 font-semibold text-slate-800 whitespace-pre-wrap">{spec.value}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="rounded-lg border border-dashed border-slate-200 px-3 py-3 text-center text-xs text-slate-400">
          Mã {detail.code} chưa khai thông số kỹ thuật — khai ở tab Danh mục mã, bấm Sửa dòng của mã.
        </p>
      )}
      {detail.note && <p className="whitespace-pre-wrap text-xs text-slate-600"><span className="font-bold text-slate-500">Ghi chú: </span>{detail.note}</p>}
      {canEditImages && (
        <button type="button" onClick={() => setGallery(true)} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-bold text-slate-700 hover:bg-slate-50">
          <span className="material-symbols-outlined text-sm">add_photo_alternate</span>
          {images.length ? `Thêm / xoá ảnh (${images.length})` : "Thêm ảnh"}
        </button>
      )}
      {gallery && (
        <PhotoGallery
          entityType="AssetCatalogItem"
          entityId={detail.id}
          code={detail.code}
          apiBase={IMAGE_API}
          title={`Ảnh mã ${detail.code} - ${detail.name}`}
          emptyText="Mã chưa có ảnh"
          canAdd={canEditImages}
          canDelete={canEditImages}
          onClose={() => setGallery(false)}
          onChanged={() => setVersion((value) => value + 1)}
        />
      )}
      {zoom && typeof document !== "undefined" && createPortal(
        <div className="fixed inset-0 z-[80] flex flex-col bg-slate-950/95" onMouseDown={(event) => { if (event.target === event.currentTarget) setZoom(null); }}>
          <div className="flex items-center justify-between gap-2 px-3 py-2 text-white">
            <span className="truncate text-sm">{zoom.fileName}</span>
            <button type="button" className="grid h-9 w-9 place-items-center rounded-lg bg-white/10 hover:bg-white/20" title="Đóng" onClick={() => setZoom(null)}>
              <span className="material-symbols-outlined text-lg">close</span>
            </button>
          </div>
          <div className="flex min-h-0 flex-1 items-center justify-center p-2" onMouseDown={(event) => { if (event.target === event.currentTarget) setZoom(null); }}>
            {/* eslint-disable-next-line @next/next/no-img-element -- ảnh lấy từ API có kiểm quyền */}
            <img src={`${IMAGE_API}?id=${zoom.id}`} alt={zoom.fileName} className="max-h-full max-w-full object-contain" />
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

/** Khung "Thông số kỹ thuật" mở từ dòng hồ sơ / dòng danh mục. */
export default function AssetSpecSheet({ code, name, headers, canEditImages, onClose }: {
  code: string;
  name: string;
  headers: () => Record<string, string>;
  canEditImages?: boolean;
  onClose: () => void;
}) {
  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-start justify-center overflow-y-auto bg-slate-900/50 p-2 sm:p-6" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="w-full max-w-2xl rounded-xl bg-white shadow-xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-4 py-3">
          <div className="min-w-0">
            <p className="text-[11px] font-bold uppercase text-blue-600">Thông số kỹ thuật</p>
            <h3 className="font-bold text-slate-900">{code} - {name}</h3>
          </div>
          <button type="button" className="icon-button" title="Đóng" onClick={onClose}>
            <span className="material-symbols-outlined text-lg">close</span>
          </button>
        </div>
        <div className="p-4">
          <AssetSpecDetails code={code} headers={headers} canEditImages={canEditImages} />
        </div>
      </div>
    </div>,
    document.body,
  );
}
