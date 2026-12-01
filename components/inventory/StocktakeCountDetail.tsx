"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { quantity as qty } from "@/lib/format-number";

/**
 * Bấm ô SL kiểm kê trên Giải trình (khách 01/12/2026): số kiểm của mã đến từ những phiếu đếm nào
 * (vị trí, người đếm, số đếm), sửa thẳng dòng phiếu sai hoặc xem cả phiếu — không mở lại cả đợt.
 * Máy chủ: lib/stocktake-count-edit.ts.
 */

type SheetInfo = { id: string; code: string; locationCode: string; locationName: string; createdBy: string | null; stocktakeDate: string };
type CountLine = SheetInfo & { lineId: string; sheetId: string; quantity: number; unitInputs: string | null; reason: string | null };
export type CountEdit = { at: string; by: string | null; itemId: string; sheetCode: string; locationName: string; from: number; to: number; reason: string };
type Detail = {
  sourceCode: string;
  item: { id: string; code: string; name: string; unit: string };
  blocked: string | null;
  lines: CountLine[];
  sheets: SheetInfo[];
  edits: CountEdit[];
};
type SheetView = { code: string; locationName: string; createdBy: string | null; stocktakeDate: string; note: string | null; lines: Array<{ itemCode: string; itemName: string; unit: string; quantity: number; reason: string | null }> };

const dateTime = (value: string) => new Date(value).toLocaleString("vi-VN", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });

/** "2 THUNG + 3 CHAI" từ unitInputs [{ unitCode, quantity, conversionRate }] của dòng đếm nhiều ĐVT. */
function unitInputsText(raw: string | null) {
  if (!raw) return "";
  try {
    const parts = JSON.parse(raw) as Array<{ unitCode?: string; quantity?: number }>;
    return parts.filter((part) => Number(part.quantity) > 0).map((part) => `${qty(Number(part.quantity))} ${part.unitCode || ""}`).join(" + ");
  } catch {
    return "";
  }
}

export function editSummary(edit: CountEdit, unit: string) {
  return `${qty(edit.from)} → ${qty(edit.to)} ${unit} · ${edit.sheetCode}${edit.locationName ? ` (${edit.locationName})` : ""} · ${edit.by || ""} ${dateTime(edit.at)} · ${edit.reason}`;
}

export default function StocktakeCountDetail({ sourceType, sourceId, itemId, headers, canEdit, onClose, onSaved }: {
  sourceType: string;
  sourceId: string;
  itemId: string;
  headers: () => Record<string, string>;
  /** Kế toán (quyền Duyệt kiểm kê) và giải trình chưa chốt. */
  canEdit: boolean;
  onClose: () => void;
  /** Đã sửa — tải lại giải trình. */
  onSaved: (message: string) => Promise<void> | void;
}) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<{ lineId: string | null; sheetId: string; quantity: string; reason: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [sheet, setSheet] = useState<SheetView | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const query = new URLSearchParams({ view: "stocktake-count-detail", sourceType, sourceId, itemId });
    void fetch(`/api/inventory?${query.toString()}`, { headers: headers() }).then(async (response) => {
      const payload = await response.json().catch(() => ({})) as Detail & { error?: string };
      if (cancelled) return;
      if (!response.ok) setError(payload.error || "Không tải được chi tiết số kiểm");
      else setDetail(payload);
    }).catch(() => !cancelled && setError("Mất kết nối tới máy chủ."));
    return () => {
      cancelled = true;
    };
  }, [sourceType, sourceId, itemId, headers, version]);

  const openSheet = async (id: string) => {
    const response = await fetch(`/api/inventory?view=stocktake-sheet-lines&id=${encodeURIComponent(id)}`, { headers: headers() });
    const payload = await response.json().catch(() => ({})) as SheetView & { error?: string };
    if (!response.ok) setError(payload.error || "Không mở được phiếu đếm");
    else setSheet(payload);
  };

  const save = async () => {
    if (!editing || !detail) return;
    const quantity = Number(editing.quantity.replace(",", "."));
    if (editing.quantity.trim() === "" || !Number.isFinite(quantity) || quantity < 0) {
      setError("Nhập số kiểm hợp lệ (không âm).");
      return;
    }
    if (!editing.reason.trim()) {
      setError("Nhập lý do sửa số kiểm.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/inventory", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers() },
        body: JSON.stringify({ action: "EDIT_STOCKTAKE_COUNT", sourceType, sourceId, itemId, lineId: editing.lineId, sheetId: editing.sheetId, quantity, reason: editing.reason }),
      });
      const payload = await response.json().catch(() => ({})) as { error?: string; sheetCode?: string; from?: number; to?: number };
      if (!response.ok) {
        setError(payload.error || "Không lưu được số kiểm");
        return;
      }
      setEditing(null);
      setVersion((value) => value + 1);
      await onSaved(`Đã sửa số kiểm ${detail.item.code} trên phiếu ${payload.sheetCode}: ${qty(payload.from || 0)} → ${qty(payload.to || 0)} ${detail.item.unit}. Giải trình đã tính lại.`);
    } catch {
      setError("Mất kết nối tới máy chủ. Vui lòng thử lại.");
    } finally {
      setSaving(false);
    }
  };

  const total = (detail?.lines || []).reduce((sum, line) => sum + line.quantity, 0);
  const editable = canEdit && detail && !detail.blocked;
  const addableSheets = (detail?.sheets || []).filter((row) => !detail?.lines.some((line) => line.sheetId === row.id));

  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-start justify-center overflow-y-auto bg-slate-900/50 p-2 sm:p-6" onMouseDown={(event) => { if (event.target === event.currentTarget && !saving) onClose(); }}>
      <div className="w-full max-w-3xl rounded-xl bg-white shadow-xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-4 py-3">
          <div>
            <h3 className="font-bold text-slate-900">Số kiểm theo phiếu đếm{detail ? ` — ${detail.item.code}` : ""}</h3>
            {detail && <p className="text-xs text-slate-500">{detail.item.name} · đợt {detail.sourceCode} · ĐVT {detail.item.unit}</p>}
          </div>
          <button type="button" className="icon-button" title="Đóng" disabled={saving} onClick={onClose}>
            <span className="material-symbols-outlined text-lg">close</span>
          </button>
        </div>
        <div className="space-y-3 p-4">
          {error && <p className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>}
          {!detail && !error && <p className="py-6 text-center text-sm text-slate-500">Đang tải…</p>}
          {detail && (
            <>
              {detail.blocked && canEdit && <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">{detail.blocked}</p>}
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-50 text-xs uppercase text-slate-500">
                    <tr>
                      <th className="px-3 py-2 text-left">Vị trí</th>
                      <th className="px-3 py-2 text-left">Phiếu đếm</th>
                      <th className="px-3 py-2 text-left">Người đếm · ngày</th>
                      <th className="px-3 py-2 text-right">SL đếm</th>
                      <th className="px-3 py-2" />
                    </tr>
                  </thead>
                  <tbody>
                    {detail.lines.length === 0 && (
                      <tr><td colSpan={5} className="px-3 py-3 text-center text-slate-500">Mã này không có trên phiếu đếm nào của đợt (không kiểm = 0).</td></tr>
                    )}
                    {detail.lines.map((line) => {
                      const isEditing = editing?.lineId === line.lineId;
                      const inputs = unitInputsText(line.unitInputs);
                      return (
                        <tr key={line.lineId} className="border-t border-slate-100 align-top">
                          <td className="px-3 py-2">{line.locationName}</td>
                          <td className="px-3 py-2 whitespace-nowrap"><b>{line.code}</b></td>
                          <td className="px-3 py-2 text-xs text-slate-600">{line.createdBy || ""}<span className="block text-slate-400">{dateTime(line.stocktakeDate)}</span></td>
                          <td className="px-3 py-2 text-right tabular-nums">
                            {isEditing ? (
                              <input
                                autoFocus
                                inputMode="decimal"
                                className="control !mt-0 w-28 text-right"
                                value={editing.quantity}
                                onChange={(event) => setEditing({ ...editing, quantity: event.target.value })}
                              />
                            ) : (
                              <>
                                <b>{qty(line.quantity)}</b>
                                {inputs && <small className="block text-[11px] text-slate-400">{inputs}</small>}
                              </>
                            )}
                          </td>
                          <td className="px-3 py-2 text-right whitespace-nowrap">
                            {editable && !isEditing && (
                              <button type="button" className="text-xs font-bold text-blue-700 hover:underline" onClick={() => { setError(""); setEditing({ lineId: line.lineId, sheetId: line.sheetId, quantity: String(line.quantity), reason: "" }); }}>Sửa</button>
                            )}
                            <button type="button" className="ml-3 text-xs font-bold text-slate-600 hover:underline" onClick={() => void openSheet(line.sheetId)}>Xem cả phiếu</button>
                          </td>
                        </tr>
                      );
                    })}
                    {editing && !editing.lineId && (
                      <tr className="border-t border-slate-100 bg-blue-50/40">
                        <td className="px-3 py-2" colSpan={2}>
                          <select className="control !mt-0" value={editing.sheetId} onChange={(event) => setEditing({ ...editing, sheetId: event.target.value })}>
                            {addableSheets.map((row) => <option key={row.id} value={row.id}>{row.locationName} — {row.code}</option>)}
                          </select>
                        </td>
                        <td className="px-3 py-2 text-xs text-slate-500">Thêm số đếm vào phiếu này</td>
                        <td className="px-3 py-2 text-right">
                          <input autoFocus inputMode="decimal" className="control !mt-0 w-28 text-right" value={editing.quantity} onChange={(event) => setEditing({ ...editing, quantity: event.target.value })} />
                        </td>
                        <td />
                      </tr>
                    )}
                  </tbody>
                  <tfoot>
                    <tr className="border-t border-slate-200 font-bold">
                      <td className="px-3 py-2" colSpan={3}>Cộng số kiểm</td>
                      <td className="px-3 py-2 text-right tabular-nums">{qty(total)}</td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>

              {editing && (
                <div className="space-y-2 rounded-lg border border-blue-200 bg-blue-50/50 p-3">
                  <label className="block text-xs font-bold text-slate-600">Lý do sửa <span className="text-rose-600">*</span>
                    <input className="control" value={editing.reason} maxLength={500} placeholder="VD: đếm nhầm thùng 12 chai thành 24 chai" onChange={(event) => setEditing({ ...editing, reason: event.target.value })} />
                  </label>
                  <p className="text-[11px] text-slate-500">Nhập theo ĐVT tồn kho ({detail.item.unit}). Sửa xong hệ thống tính lại chênh lệch của đợt và tải lại giải trình; phần giải trình đã gõ giữ nguyên.</p>
                  <div className="flex gap-2">
                    <button type="button" className="primary-button" disabled={saving} onClick={() => void save()}>
                      <span className={`material-symbols-outlined text-lg ${saving ? "animate-spin" : ""}`}>{saving ? "progress_activity" : "save"}</span>
                      {saving ? "Đang lưu…" : "Lưu số kiểm"}
                    </button>
                    <button type="button" className="secondary-button" disabled={saving} onClick={() => { setEditing(null); setError(""); }}>Huỷ</button>
                  </div>
                </div>
              )}

              {editable && !editing && addableSheets.length > 0 && (
                <button type="button" className="text-xs font-bold text-blue-700 hover:underline" onClick={() => { setError(""); setEditing({ lineId: null, sheetId: addableSheets[0].id, quantity: "", reason: "" }); }}>
                  + Thêm số đếm ở vị trí / phiếu khác
                </button>
              )}

              {detail.edits.length > 0 && (
                <div className="rounded-lg border border-slate-200 p-3">
                  <p className="mb-1 text-xs font-bold text-slate-600">Lịch sử sửa số kiểm</p>
                  <ul className="space-y-1 text-xs text-slate-600">
                    {[...detail.edits].reverse().map((edit) => <li key={edit.at + edit.sheetCode}>{editSummary(edit, detail.item.unit)}</li>)}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {sheet && (
        <div className="fixed inset-0 z-[70] flex items-start justify-center overflow-y-auto bg-slate-900/50 p-2 sm:p-6" onMouseDown={(event) => { if (event.target === event.currentTarget) setSheet(null); }}>
          <div className="w-full max-w-2xl rounded-xl bg-white shadow-xl">
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-4 py-3">
              <div>
                <h3 className="font-bold text-slate-900">Phiếu đếm {sheet.code}</h3>
                <p className="text-xs text-slate-500">{sheet.locationName} · {sheet.createdBy || ""} · {dateTime(sheet.stocktakeDate)} · {sheet.lines.length} mã{sheet.note ? ` · ${sheet.note}` : ""}</p>
              </div>
              <button type="button" className="icon-button" title="Đóng" onClick={() => setSheet(null)}>
                <span className="material-symbols-outlined text-lg">close</span>
              </button>
            </div>
            <div className="max-h-[70vh] overflow-y-auto p-4">
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-slate-50 text-xs uppercase text-slate-500">
                  <tr><th className="px-3 py-2 text-left">Mã</th><th className="px-3 py-2 text-left">Tên hàng</th><th className="px-3 py-2 text-right">SL đếm</th><th className="px-3 py-2 text-left">ĐVT</th></tr>
                </thead>
                <tbody>
                  {sheet.lines.map((line, index) => (
                    <tr key={`${line.itemCode}-${index}`} className={`border-t border-slate-100 ${line.itemCode === detail?.item.code ? "bg-amber-50 font-bold" : ""}`}>
                      <td className="px-3 py-1.5 whitespace-nowrap">{line.itemCode}</td>
                      <td className="px-3 py-1.5">{line.itemName}{line.reason ? <small className="block text-slate-400">{line.reason}</small> : null}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">{qty(line.quantity)}</td>
                      <td className="px-3 py-1.5">{line.unit}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
