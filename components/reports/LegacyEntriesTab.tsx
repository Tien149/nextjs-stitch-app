"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { DemoSession } from "@/lib/auth-demo";
import { visibleBranchScopeOptions } from "@/lib/branch-labels";
import { PanelHeader, Table, Cell, money } from "@/components/reports/report-ui";

/** Dữ liệu thu chi từng dòng trước 08/2026 (họp khách 25/12/2026): nạp từ Excel, chỉ để tra cứu. */
type Entry = { id: string; entryDate: string; docNo: string; entryType: string; branchCode: string; partnerName: string; description: string; categoryName: string; departmentName: string; moneySource: string; amountIn: number; amountOut: number; note: string };
type Result = { rows: Entry[]; count: number; amountIn: number; amountOut: number; hasMore: boolean };
type Batch = { id: string; fileName: string; rowCount: number; totalIn: number; totalOut: number; uploadedBy: string | null; createdAt: string };
const empty: Result = { rows: [], count: 0, amountIn: 0, amountOut: 0, hasMore: false };
const emptyFilters = { q: "", from: "", to: "", branchCode: "ALL", entryType: "" };
const dayLabel = (value: string) => value.split("-").reverse().join("/");
const amount = (value: number) => (value ? money(value) : "");

export default function LegacyEntriesTab({ user, canCreate, canDelete }: { user: DemoSession | null; canCreate: boolean; canDelete: boolean }) {
  const [filters, setFilters] = useState(emptyFilters);
  const [result, setResult] = useState<Result>(empty);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
  const [errors, setErrors] = useState<Array<{ row: number; message: string }>>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const seqRef = useRef(0);

  const search = useCallback(async (offset: number) => {
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const response = await fetch(`/api/legacy-entries?${new URLSearchParams({ ...filters, offset: String(offset) }).toString()}`);
      const payload = await response.json();
      if (seq !== seqRef.current) return;
      if (!response.ok) return setMessage({ text: payload.error || "Không tải được dữ liệu.", ok: false });
      setResult((current) => (offset > 0 ? { ...payload, rows: [...current.rows, ...payload.rows] } : payload));
    } catch {
      if (seq === seqRef.current) setMessage({ text: "Mất kết nối, chưa tải được dữ liệu.", ok: false });
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [filters]);
  const loadBatches = useCallback(async () => {
    const response = await fetch("/api/legacy-entries?view=batches").catch(() => null);
    if (response?.ok) setBatches((await response.json()).batches);
  }, []);
  // Gõ xong mới tìm, khỏi gọi máy chủ theo từng chữ.
  useEffect(() => {
    const timer = window.setTimeout(() => void search(0), 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  useEffect(() => {
    const timer = window.setTimeout(() => void loadBatches(), 0);
    return () => window.clearTimeout(timer);
  }, [loadBatches]);

  const upload = async (file: File) => {
    setUploading(true);
    setMessage(null);
    setErrors([]);
    try {
      const form = new FormData();
      form.append("file", file);
      const response = await fetch("/api/legacy-entries", { method: "POST", body: form });
      const payload = await response.json();
      if (!response.ok) {
        setErrors(payload.errors || []);
        return setMessage({ text: payload.error || "Không nạp được file.", ok: false });
      }
      setMessage({ text: `Đã nạp ${money(payload.rowCount)} dòng từ "${payload.fileName}". Tổng thu ${money(payload.totalIn)} đ, tổng chi ${money(payload.totalOut)} đ.`, ok: true });
      await Promise.all([search(0), loadBatches()]);
    } catch {
      setMessage({ text: "Mất kết nối khi nạp file. Xem danh sách lần nạp bên dưới trước khi nạp lại.", ok: false });
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  };
  const remove = async (batch: Batch) => {
    if (!window.confirm(`Xoá lần nạp "${batch.fileName}" gồm ${money(batch.rowCount)} dòng? Không khôi phục được, muốn có lại phải nạp file lần nữa.`)) return;
    const response = await fetch(`/api/legacy-entries?id=${encodeURIComponent(batch.id)}`, { method: "DELETE" });
    const payload = await response.json();
    setMessage(response.ok ? { text: `Đã xoá lần nạp "${batch.fileName}".`, ok: true } : { text: payload.error || "Không xoá được.", ok: false });
    if (response.ok) await Promise.all([search(0), loadBatches()]);
  };
  const set = (patch: Partial<typeof emptyFilters>) => setFilters((value) => ({ ...value, ...patch }));

  return (
    <div className="space-y-4">
      {message && <p role="status" className={`rounded-lg border p-3 text-sm ${message.ok ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-rose-200 bg-rose-50 text-rose-700"}`}>{message.text}</p>}
      {errors.length > 0 && (
        <ul className="max-h-64 space-y-1 overflow-auto rounded-lg border border-rose-200 bg-white p-3 text-sm">
          {errors.map((error) => <li key={error.row}><b>Dòng {error.row}:</b> {error.message}</li>)}
        </ul>
      )}
      <section className="rounded-lg border border-slate-200 bg-white p-4">
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-[2fr_1fr_1fr_1fr_1fr]">
          <label className="text-xs font-bold text-slate-600 sm:col-span-2 xl:col-span-1">Tìm
            <input type="search" className="control mt-1" value={filters.q} onChange={(event) => set({ q: event.target.value })} placeholder="Đối tác, diễn giải, số chứng từ, số tiền" />
          </label>
          <label className="text-xs font-bold text-slate-600">Từ ngày<input type="date" className="control mt-1" value={filters.from} max="2026-07-31" onChange={(event) => set({ from: event.target.value })} /></label>
          <label className="text-xs font-bold text-slate-600">Tới ngày<input type="date" className="control mt-1" value={filters.to} max="2026-07-31" onChange={(event) => set({ to: event.target.value })} /></label>
          <label className="text-xs font-bold text-slate-600">Cửa hàng
            <select className="control mt-1" value={filters.branchCode} onChange={(event) => set({ branchCode: event.target.value })}>{visibleBranchScopeOptions(user).map((option) => <option key={option.code} value={option.code}>{option.label}</option>)}</select>
          </label>
          <label className="text-xs font-bold text-slate-600">Thu / Chi
            <select className="control mt-1" value={filters.entryType} onChange={(event) => set({ entryType: event.target.value })}><option value="">Tất cả</option><option value="RECEIPT">Thu</option><option value="PAYMENT">Chi</option></select>
          </label>
        </div>
        {canCreate && (
          <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-slate-100 pt-4">
            <a className="secondary-button" href="/api/legacy-entries?view=template">Tải file mẫu</a>
            <button type="button" className="primary-button" disabled={uploading} onClick={() => inputRef.current?.click()}>{uploading ? "Đang nạp..." : "Nạp file Excel"}</button>
            <input ref={inputRef} type="file" accept=".xlsx,.xls,.xlsm" className="hidden" onChange={(event) => { const file = event.target.files?.[0]; if (file) void upload(file); }} />
            <span className="text-xs text-slate-500">Chỉ nhận dữ liệu trước 01/08/2026. Có dòng lỗi thì chưa lưu dòng nào.</span>
          </div>
        )}
      </section>
      <section className="rounded-lg border border-slate-200 bg-white">
        <PanelHeader title={`${money(result.count)} dòng`} subtitle={loading ? "Đang tìm..." : `Đang hiện ${money(result.rows.length)} dòng · chỉ để tra cứu, không cộng vào báo cáo nào`} exportFileName="du_lieu_truoc_08_2026" />
        {result.rows.length === 0 ? <p className="p-6 text-sm text-slate-500">{loading ? "Đang tải..." : batches.length === 0 ? "Chưa nạp dữ liệu nào." : "Không có dòng nào khớp."}</p> : (
          <Table stickyHeader headers={["Ngày", "Số chứng từ", "Thu / Chi", "Cửa hàng", "Đối tác", "Diễn giải", "Hạng mục", "Bộ phận", "Nguồn tiền", "Tiền thu", "Tiền chi", "Ghi chú"]}>
            <tr className="border-t border-slate-200 bg-slate-50 font-bold">
              <Cell>Tổng</Cell>{Array.from({ length: 8 }, (_, index) => <Cell key={index}>{""}</Cell>)}<Cell right>{money(result.amountIn)}</Cell><Cell right>{money(result.amountOut)}</Cell><Cell>{""}</Cell>
            </tr>
            {result.rows.map((row) => (
              <tr key={row.id} className="border-t border-slate-100">
                <Cell>{dayLabel(row.entryDate)}</Cell><Cell>{row.docNo}</Cell><Cell>{row.entryType === "RECEIPT" ? "Thu" : "Chi"}</Cell><Cell>{row.branchCode}</Cell><Cell>{row.partnerName}</Cell>
                <td className="min-w-[220px] px-4 py-3">{row.description}</td>
                <Cell>{row.categoryName}</Cell><Cell>{row.departmentName}</Cell><Cell>{row.moneySource}</Cell><Cell right>{amount(row.amountIn)}</Cell><Cell right>{amount(row.amountOut)}</Cell><Cell>{row.note}</Cell>
              </tr>
            ))}
          </Table>
        )}
        {result.hasMore && <div className="border-t border-slate-100 p-4 text-center"><button type="button" className="secondary-button" disabled={loading} onClick={() => void search(result.rows.length)}>Xem thêm</button></div>}
      </section>
      {batches.length > 0 && (
        <section className="rounded-lg border border-slate-200 bg-white">
          <PanelHeader title="Các lần nạp" subtitle="Nạp nhầm thì xoá cả lần nạp rồi nạp lại" exportable={false} />
          <Table headers={["File", "Số dòng", "Tổng thu", "Tổng chi", "Người nạp", ...(canDelete ? [""] : [])]}>
            {batches.map((batch) => (
              <tr key={batch.id} className="border-t border-slate-100">
                <Cell>{batch.fileName}</Cell><Cell>{money(batch.rowCount)}</Cell><Cell>{money(batch.totalIn)}</Cell><Cell>{money(batch.totalOut)}</Cell>
                <Cell>{batch.uploadedBy || ""} · {new Date(batch.createdAt).toLocaleDateString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })}</Cell>
                {canDelete && <Cell><button type="button" className="text-sm font-bold text-rose-600 hover:underline" onClick={() => void remove(batch)}>Xoá</button></Cell>}
              </tr>
            ))}
          </Table>
        </section>
      )}
    </div>
  );
}
