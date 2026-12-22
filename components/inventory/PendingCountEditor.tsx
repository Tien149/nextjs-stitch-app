"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import { quantity as qty } from "@/lib/format-number";

/**
 * Bấm ô số trên bảng XEM TRƯỚC duyệt gộp (phiếu đếm còn Chờ duyệt): số đếm của một mã trên từng
 * phiếu đang tick, sửa ngay tại chỗ. Trước đây bấm ô là nhảy sang form sửa cả phiếu, mất bảng tổng
 * hợp và phải tick lại / Xem tổng hợp lại (khách quay video 22/12/2026).
 *
 * Đợt ĐÃ duyệt dùng StocktakeCountDetail (sửa qua EDIT_STOCKTAKE_COUNT); ở đây phiếu chưa duyệt
 * nên lưu bằng SAVE_SHEET của chính phiếu — cha lo việc đó qua `onSave`.
 */

export type PendingSheetCount = {
  id: string;
  code: string;
  locationName: string;
  createdBy: string | null;
  stocktakeDate: string;
  /** null = phiếu này không đếm mã này. */
  quantity: number | null;
  /** "2 THUNG + 3 CHAI" khi dòng đếm nhiều ĐVT — sửa ở đây sẽ ghi lại theo ĐVT tồn. */
  unitText: string;
};

export default function PendingCountEditor({ item, sheets, focusSheetId, canEdit, onSave, onClose }: {
  item: { id: string; code: string; name: string; unit: string };
  sheets: PendingSheetCount[];
  focusSheetId: string | null;
  canEdit: boolean;
  /** Trả về lỗi (chuỗi) hoặc null khi lưu xong. quantity null = bỏ mã khỏi phiếu. */
  onSave: (sheetId: string, quantity: number | null) => Promise<string | null>;
  onClose: () => void;
}) {
  const [editing, setEditing] = useState<{ sheetId: string; value: string } | null>(() => {
    const focus = sheets.find((sheet) => sheet.id === focusSheetId);
    return canEdit && focus ? { sheetId: focus.id, value: focus.quantity === null ? "" : String(focus.quantity) } : null;
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  const total = sheets.reduce((sum, sheet) => sum + (sheet.quantity || 0), 0);

  const save = async () => {
    if (!editing) return;
    const text = editing.value.trim().replace(",", ".");
    const value = text === "" ? null : Number(text);
    if (value !== null && (!Number.isFinite(value) || value < 0)) {
      setError("Nhập số đếm hợp lệ (không âm). Để trống = bỏ mã này khỏi phiếu.");
      return;
    }
    const sheet = sheets.find((row) => row.id === editing.sheetId);
    setSaving(true);
    setError("");
    setDone("");
    const failure = await onSave(editing.sheetId, value === 0 ? null : value);
    setSaving(false);
    if (failure) {
      setError(failure);
      return;
    }
    setEditing(null);
    setDone(`Đã lưu ${item.code} trên phiếu ${sheet?.code || ""}: ${value ? `${qty(value)} ${item.unit}` : "bỏ khỏi phiếu"}. Bảng tổng hợp đã tính lại.`);
  };

  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-start justify-center overflow-y-auto bg-slate-900/50 p-2 sm:p-6" onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) onClose(); }}>
      <div className="w-full max-w-3xl rounded-xl bg-white shadow-xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-4 py-3">
          <div>
            <h3 className="font-bold text-slate-900">Số đếm theo phiếu — {item.code}</h3>
            <p className="text-xs text-slate-500">{item.name} · ĐVT {item.unit} · phiếu chờ duyệt đang tick</p>
          </div>
          <button type="button" className="icon-button" title="Đóng" disabled={saving} onClick={onClose}>
            <span className="material-symbols-outlined text-lg">close</span>
          </button>
        </div>
        <div className="space-y-3 p-4">
          {error && <p className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>}
          {done && <p className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{done}</p>}
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-xs uppercase text-slate-500">
                <tr>
                  <th className="px-3 py-2 text-left">Vị trí</th>
                  <th className="px-3 py-2 text-left">Phiếu đếm</th>
                  <th className="px-3 py-2 text-left">Người đếm</th>
                  <th className="px-3 py-2 text-right">SL đếm</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {sheets.map((sheet) => {
                  const isEditing = editing?.sheetId === sheet.id;
                  return (
                    <tr key={sheet.id} className={`border-t border-slate-100 ${sheet.id === focusSheetId ? "bg-blue-50/60" : ""}`}>
                      <td className="px-3 py-2">{sheet.locationName}</td>
                      <td className="px-3 py-2 font-bold">{sheet.code}</td>
                      <td className="px-3 py-2 text-xs text-slate-500">{sheet.createdBy || ""}</td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {isEditing ? (
                          <input autoFocus className="control !mt-0 w-28 text-right inline-block" inputMode="decimal" value={editing.value} disabled={saving}
                            placeholder="trống = bỏ"
                            onFocus={(event) => event.currentTarget.select()}
                            onChange={(event) => setEditing({ sheetId: sheet.id, value: event.target.value })}
                            onKeyDown={(event) => { if (event.key === "Enter") void save(); if (event.key === "Escape") setEditing(null); }} />
                        ) : (
                          <>
                            <b>{sheet.quantity === null ? "—" : qty(sheet.quantity)}</b>
                            {sheet.unitText && <small className="block text-slate-400">{sheet.unitText}</small>}
                          </>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        {canEdit && (isEditing ? (
                          <>
                            <button type="button" className="text-xs font-bold text-blue-700 hover:underline mr-3" disabled={saving} onClick={() => void save()}>{saving ? "Đang lưu…" : "Lưu"}</button>
                            <button type="button" className="text-xs text-slate-500 hover:underline" disabled={saving} onClick={() => setEditing(null)}>Huỷ</button>
                          </>
                        ) : (
                          <button type="button" className="text-xs font-bold text-blue-700 hover:underline" disabled={saving}
                            onClick={() => { setDone(""); setError(""); setEditing({ sheetId: sheet.id, value: sheet.quantity === null ? "" : String(sheet.quantity) }); }}>
                            {sheet.quantity === null ? "Thêm" : "Sửa"}
                          </button>
                        ))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-slate-200 font-bold">
                  <td className="px-3 py-2" colSpan={3}>Cộng số đếm</td>
                  <td className="px-3 py-2 text-right tabular-nums">{qty(total)}</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="text-xs text-slate-500">
            Nhập theo ĐVT tồn ({item.unit}), Enter để lưu. Để trống hoặc 0 = bỏ mã khỏi phiếu đó. Dòng đếm nhiều ĐVT sẽ ghi lại thành một số theo {item.unit}.
            {!canEdit && " Tài khoản của bạn chỉ xem — cần quyền lập phiếu kiểm kê để sửa."}
          </p>
        </div>
      </div>
    </div>,
    document.body,
  );
}
