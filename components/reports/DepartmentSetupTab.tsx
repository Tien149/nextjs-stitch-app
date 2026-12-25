"use client";

import { useState } from "react";
import { PanelHeader, Table, Cell } from "@/components/reports/report-ui";
import { controlLabel, controlText, DIRECT_CODES, type DirectCode } from "@/lib/department-control";
import { matchesSearch } from "@/lib/search-text";
import type { DepartmentSetup } from "@/lib/department-pnl-server";

/** Khai báo bộ phận: tỷ lệ phân bổ và hạng mục thuộc bộ phận nào (họp khách 25/12/2026). */
type Draft = Record<string, Partial<Record<DirectCode, string>>>;
const GROUP_LABEL: Record<string, string> = { OPEX: "Chi phí hoạt động", COGS: "Giá vốn", CAPEX: "CAPEX" };
const monthLabel = (period: string) => `${period.slice(5)}/${period.slice(0, 4)}`;

export default function DepartmentSetupTab({ data, canConfigure, canEditItems, onSaved }: { data: DepartmentSetup; canConfigure: boolean; canEditItems: boolean; onSaved: () => Promise<void> }) {
  // Chỉ giữ ô đang gõ; chưa gõ thì hiện số đang có hiệu lực, nên lưu xong hay đổi tháng là thấy số mới ngay.
  const [draft, setDraft] = useState<Draft>({});
  const [search, setSearch] = useState("");
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  type RatioRow = DepartmentSetup["ratios"][number];
  const textOf = (row: RatioRow, code: DirectCode) => draft[row.code]?.[code] ?? String(Math.round(row.ratio[code] * 1000000) / 10000);
  const numberOf = (row: RatioRow, code: DirectCode) => Number(textOf(row, code).replace(",", ".")) || 0;
  const totalOf = (row: RatioRow) => Math.round(DIRECT_CODES.reduce((sum, code) => sum + numberOf(row, code), 0) * 1000) / 1000;
  const invalid = data.ratios.some((row) => totalOf(row) !== 100);

  const send = async (body: Record<string, unknown>, done: string) => {
    setSaving(true);
    setMessage(null);
    try {
      const response = await fetch("/api/reports", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ period: data.period, branchCode: data.branchCode, ...body }) });
      const payload = await response.json();
      if (!response.ok) return setMessage({ text: payload.error || "Không lưu được.", ok: false });
      await onSaved();
      if (body.action === "SAVE_ALLOCATION_RATIOS") setDraft({});
      setMessage({ text: done, ok: true });
    } catch {
      setMessage({ text: "Mất kết nối, chưa lưu được. Bấm lưu lại lần nữa.", ok: false });
    } finally {
      setSaving(false);
    }
  };
  const items = data.items.filter((item) => matchesSearch(search, [item.code, item.name, controlText(item.control)]));

  return (
    <div className="space-y-4">
      {message && <p role="status" className={`rounded-lg border p-3 text-sm ${message.ok ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-rose-200 bg-rose-50 text-rose-700"}`}>{message.text}</p>}
      <section className="rounded-lg border border-slate-200 bg-white">
        <PanelHeader title={`Tỷ lệ phân bổ từ tháng ${monthLabel(data.period)}`} subtitle="Đặt một lần, các tháng sau tự dùng lại. Lần khai đầu tiên áp dụng cho cả các tháng trước đó. Mỗi khoản phải đủ 100%." exportable={false} />
        {data.branchCode === "ALL" ? (
          <p className="p-6 text-sm text-slate-500">Chọn một cửa hàng ở ô Phạm vi cửa hàng để khai tỷ lệ.</p>
        ) : data.ratios.length === 0 ? (
          <p className="p-6 text-sm text-slate-500">Chưa có hạng mục nào thuộc nhóm B. Chia theo tỷ lệ. Chọn ở bảng bên dưới.</p>
        ) : (
          <>
            <Table rightFrom={1} headers={["Khoản", "Bếp (%)", "Bar (%)", "FOH (%)", "Tổng", "Đang dùng"]}>
              {data.ratios.map((row) => (
                <tr key={row.code} className="border-t border-slate-100">
                  <Cell>{row.name}</Cell>
                  {DIRECT_CODES.map((code) => (
                    <Cell key={code} right>
                      <input
                        aria-label={`${row.name}, ${controlLabel(code)}`}
                        inputMode="decimal"
                        disabled={!canConfigure}
                        value={textOf(row, code)}
                        onChange={(event) => setDraft((value) => ({ ...value, [row.code]: { ...value[row.code], [code]: event.target.value } }))}
                        className="w-20 rounded-lg border border-slate-300 px-2 py-1.5 text-right text-sm outline-none focus:border-blue-500 disabled:bg-slate-50"
                      />
                    </Cell>
                  ))}
                  <Cell right><b className={totalOf(row) === 100 ? "text-emerald-700" : "text-rose-600"}>{totalOf(row)}%</b></Cell>
                  <Cell right>{row.period ? `Khai từ ${monthLabel(row.period)}` : <span className="font-semibold text-amber-700">Mặc định, chưa khai</span>}</Cell>
                </tr>
              ))}
            </Table>
            {canConfigure && (
              <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 p-4">
                <button type="button" className="primary-button" disabled={saving || invalid} onClick={() => void send({ action: "SAVE_ALLOCATION_RATIOS", rows: data.ratios.map((row) => ({ itemCode: row.code, ...Object.fromEntries(DIRECT_CODES.map((code) => [code, numberOf(row, code)])) })) }, `Đã lưu tỷ lệ phân bổ từ tháng ${monthLabel(data.period)}.`)}>{saving ? "Đang lưu..." : "Lưu tỷ lệ"}</button>
                {invalid && <span className="text-xs font-semibold text-rose-600">Có khoản chưa đủ 100%.</span>}
              </div>
            )}
          </>
        )}
      </section>
      <section className="rounded-lg border border-slate-200 bg-white">
        <PanelHeader title="Hạng mục chi phí thuộc bộ phận nào" subtitle="Dùng chung cho mọi cửa hàng. Phiếu chi, công nợ chọn hạng mục là tự có bộ phận." exportFileName="hang_muc_theo_bo_phan" />
        <div className="p-4 pb-0">
          <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Tìm hạng mục hoặc bộ phận" className="w-full max-w-sm rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-blue-500" />
        </div>
        <Table stickyHeader headers={["Hạng mục", "Loại", "Bộ phận và nhóm"]}>
          {items.map((item) => (
            <tr key={item.code} className="border-t border-slate-100">
              <Cell>{item.name}</Cell>
              <Cell>{GROUP_LABEL[item.group]}</Cell>
              <td className="whitespace-nowrap px-4 py-2" data-export-cells={JSON.stringify([controlText(item.control)])}>
                {canEditItems ? (
                  <select
                    aria-label={`Bộ phận của ${item.name}`}
                    disabled={saving}
                    value={item.control.source === "auto" ? "" : item.control.group === "A" ? item.control.department : item.control.group}
                    onChange={(event) => void send({ action: "SET_ITEM_CONTROL", itemCode: item.code, control: event.target.value }, `Đã đổi bộ phận của "${item.name}".`)}
                    className={`rounded-lg border px-2 py-1.5 text-sm outline-none focus:border-blue-500 ${item.control.source === "auto" ? "border-amber-300 bg-amber-50" : "border-slate-300 bg-white"}`}
                  >
                    <option value="">{item.control.source === "auto" ? `${controlText(item.control)} (tự nhận)` : "Tự nhận theo tên"}</option>
                    <option value="KIT">A. Bếp</option>
                    <option value="BAR">A. Bar</option>
                    <option value="FOH">A. FOH</option>
                    <option value="B">B. Chia theo tỷ lệ</option>
                    <option value="C">C. Chung</option>
                  </select>
                ) : `${controlText(item.control)}${item.control.source === "auto" ? " (tự nhận)" : ""}`}
              </td>
            </tr>
          ))}
        </Table>
        <p className="border-t border-slate-100 p-4 text-xs text-slate-500">A là chi phí trực tiếp của một bộ phận, B là chi phí dùng chung chia theo tỷ lệ, C là chi phí chung không chia. Ô vàng là hệ thống đoán theo tên, nên soát lại.</p>
      </section>
    </div>
  );
}
