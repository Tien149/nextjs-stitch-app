"use client";

import { Fragment, useState } from "react";
import { PanelHeader, money, statValueTextClass } from "@/components/reports/report-ui";
import { CASH_LINES, type CashLineKey } from "@/lib/cash-plan";
import type { CashPlanReport } from "@/lib/cash-plan-server";

/** Dòng tiền năm: kế hoạch từ ngân sách đặt cạnh tiền thực tế (họp khách 25/12/2026). */
const ACTUAL = "#257de0";
const PLAN = "#8793a5";
const amount = (value: number | null | undefined) => (value === null || value === undefined ? "" : Math.abs(value) < 0.5 ? "-" : value < 0 ? `(${money(-value)})` : money(value));
const millions = (value: number) => money(Math.round(value / 1_000_000));
const monthNo = (period: string) => Number(period.slice(5));

type Row = CashPlanReport["rows"][number];

function Chart({ rows, completedThrough, year }: { rows: Row[]; completedThrough: number; year: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const width = 900, height = 260, left = 64, right = 16, top = 16, bottom = 28;
  const plan = rows.map((row) => row.plan!.closing);
  const forecast = rows.map((row) => row.forecastClosing!);
  const values = [...plan, ...forecast, 0];
  const low = Math.min(...values), high = Math.max(...values);
  const span = high - low || 1;
  const x = (index: number) => left + (rows.length === 1 ? 0.5 : index / (rows.length - 1)) * (width - left - right);
  const y = (value: number) => top + (1 - (value - low) / span) * (height - top - bottom);
  const path = (series: number[], from = 0) => series.slice(from).map((value, index) => `${index === 0 ? "M" : "L"}${x(from + index)},${y(value)}`).join("");
  const step = rows.length > 1 ? (width - left - right) / (rows.length - 1) : width;
  const picked = hover === null ? null : rows[hover];
  return (
    <div className="relative p-4">
      <div className="mb-2 flex flex-wrap gap-4 text-xs text-slate-600">
        <span className="inline-flex items-center gap-1.5"><svg width="22" height="6" aria-hidden="true"><line x1="0" x2="22" y1="3" y2="3" stroke={ACTUAL} strokeWidth="2" /></svg>Thực tế</span>
        <span className="inline-flex items-center gap-1.5"><svg width="22" height="6" aria-hidden="true"><line x1="0" x2="22" y1="3" y2="3" stroke={ACTUAL} strokeWidth="2" strokeDasharray="5 4" /></svg>Dự kiến, tính lại theo thực tế</span>
        <span className="inline-flex items-center gap-1.5"><svg width="22" height="6" aria-hidden="true"><line x1="0" x2="22" y1="3" y2="3" stroke={PLAN} strokeWidth="2" /></svg>Kế hoạch</span>
      </div>
      <div className="overflow-x-auto">
        <svg viewBox={`0 0 ${width} ${height}`} className="min-w-[560px] w-full" role="img" aria-label={`Tiền cuối kỳ từng tháng năm ${year}, số liệu đầy đủ ở bảng bên dưới`} onMouseLeave={() => setHover(null)}>
          {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
            const value = low + span * ratio;
            return (
              <g key={ratio}>
                <line x1={left} x2={width - right} y1={y(value)} y2={y(value)} stroke="#e2e8f0" />
                <text x={left - 8} y={y(value) + 4} textAnchor="end" fontSize="11" fill="#64748b">{millions(value)}</text>
              </g>
            );
          })}
          {low < 0 && <line x1={left} x2={width - right} y1={y(0)} y2={y(0)} stroke="#94a3b8" />}
          <path d={path(plan)} fill="none" stroke={PLAN} strokeWidth="2" />
          <path d={path(forecast, Math.max(0, completedThrough))} fill="none" stroke={ACTUAL} strokeWidth="2" strokeDasharray="5 4" />
          {completedThrough >= 0 && <path d={path(forecast.slice(0, completedThrough + 1))} fill="none" stroke={ACTUAL} strokeWidth="2" />}
          {rows.map((row, index) => (
            <g key={row.period}>
              {index <= completedThrough && <circle cx={x(index)} cy={y(forecast[index])} r="4" fill={ACTUAL} stroke="#fff" strokeWidth="2" />}
              <text x={x(index)} y={height - 8} textAnchor="middle" fontSize="11" fill="#64748b">T{monthNo(row.period)}</text>
              <rect x={x(index) - step / 2} y={top} width={step} height={height - top - bottom} fill="transparent" onMouseEnter={() => setHover(index)} onClick={() => setHover(index)} />
            </g>
          ))}
          {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={top} y2={height - bottom} stroke="#94a3b8" strokeDasharray="3 3" pointerEvents="none" />}
        </svg>
      </div>
      {picked && hover !== null && (
        <div className="pointer-events-none absolute right-6 top-4 rounded-lg border border-slate-200 bg-white p-3 text-xs shadow-lg">
          <p className="font-bold">Tháng {monthNo(picked.period)}</p>
          <p>Kế hoạch: <b className="tabular-nums">{amount(picked.plan!.closing)} đ</b></p>
          <p>{hover <= completedThrough ? "Thực tế" : "Dự kiến"}: <b className="tabular-nums">{amount(picked.forecastClosing)} đ</b></p>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, note, tone }: { label: string; value: string; note: string; tone?: string }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4">
      <p className="text-xs font-semibold text-slate-500">{label}</p>
      <p className={`mt-1.5 whitespace-nowrap font-bold tabular-nums ${statValueTextClass(value)} ${tone || "text-slate-800"}`}>{value}</p>
      <p className="mt-1 text-xs text-slate-500">{note}</p>
    </div>
  );
}

export default function CashPlanTab({ data, canConfigure, onSaved }: { data: CashPlanReport; canConfigure: boolean; onSaved: () => Promise<void> }) {
  const [quarter, setQuarter] = useState(Math.floor((Number(data.period.slice(5)) - 1) / 3) + 1);
  const [open, setOpen] = useState<Partial<Record<CashLineKey, boolean>>>({});
  const [days, setDays] = useState(String(data.settings.supplierDays));
  const [nextMonth, setNextMonth] = useState(data.settings.payrollNextMonth);
  const [entry, setEntry] = useState({ period: data.rows.some((row) => row.period === data.period) ? data.period : data.rows[0]?.period || data.period, assumptionType: "OUTFLOW", amount: "", note: "" });
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
  const [saving, setSaving] = useState(false);

  const send = async (body: Record<string, unknown>, done: string) => {
    setSaving(true);
    setMessage(null);
    try {
      const response = await fetch("/api/reports", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ period: data.period, branchCode: data.branchCode, ...body }) });
      const payload = await response.json();
      if (!response.ok) return setMessage({ text: payload.error || "Không lưu được.", ok: false });
      await onSaved();
      setMessage({ text: done, ok: true });
    } catch {
      setMessage({ text: "Mất kết nối, chưa lưu được. Bấm lưu lại lần nữa.", ok: false });
    } finally {
      setSaving(false);
    }
  };

  const { rows, completedThrough } = data;
  if (rows.length === 0) return <p className="rounded-lg border border-slate-200 bg-white p-6 text-sm text-slate-500">Năm {data.year} nằm trước tháng khai số dư đầu kỳ nên chưa có dòng tiền để xem.</p>;
  const done = completedThrough >= 0 ? rows[Math.min(completedThrough, rows.length - 1)] : null;
  const last = rows[rows.length - 1];
  const gap = done ? done.actual!.closing - done.plan!.closing : 0;
  const shown = rows.filter((row) => Math.ceil(monthNo(row.period) / 3) === quarter);
  const cell = "whitespace-nowrap px-3 py-2 text-right tabular-nums";

  const line = (label: React.ReactNode, exportLabel: string, key: string, pick: (row: Row) => { plan: number | null; actual: number | null; favourable: 1 | -1 }, strong?: boolean) => (
    <tr key={key} className={`border-t border-slate-100 ${strong ? "bg-blue-50 font-bold" : ""}`}>
      <td className={`sticky left-0 z-10 px-4 py-2 ${strong ? "bg-blue-50" : "bg-white"}`} data-export-cells={JSON.stringify([exportLabel])}>{label}</td>
      {shown.map((row) => {
        const value = pick(row);
        const diff = value.actual === null || value.plan === null || row.partial ? null : value.actual - value.plan;
        const good = diff !== null && diff * value.favourable > 0;
        return (
          <Fragment key={row.period}>
            <td className={`${cell} border-l border-slate-200`}>{amount(value.plan)}</td>
            <td className={cell}>{amount(value.actual)}</td>
            <td className={`${cell} ${diff === null || Math.abs(diff) < 0.5 ? "" : good ? "text-emerald-700" : "text-rose-600"}`}>{diff === null ? "" : Math.abs(diff) < 0.5 ? "-" : `${diff > 0 ? "+" : "-"}${money(Math.abs(diff))}`}</td>
          </Fragment>
        );
      })}
    </tr>
  );

  return (
    <div className="space-y-4">
      {message && <p role="status" className={`rounded-lg border p-3 text-sm ${message.ok ? "border-emerald-200 bg-emerald-50 text-emerald-800" : "border-rose-200 bg-rose-50 text-rose-700"}`}>{message.text}</p>}
      {!data.hasPlan && <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">Năm này chưa có ngân sách nên cột Kế hoạch đang trống. Nhập ở tab Ngân sách.</p>}
      <div className="grid gap-3 md:grid-cols-3">
        <Stat label={done ? `Tiền cuối T${monthNo(done.period)} thực tế` : "Tiền đầu năm"} value={`${amount(done ? done.actual!.closing : rows[0].plan!.opening)} đ`} note="Bằng báo cáo Nguồn tiền" />
        <Stat label="So với kế hoạch" value={done ? `${gap >= 0 ? "+" : "-"}${money(Math.abs(gap))} đ` : "-"} note={done ? (gap >= 0 ? "Nhiều tiền hơn kế hoạch" : "Ít tiền hơn kế hoạch") : "Chưa có tháng nào trọn"} tone={!done ? undefined : gap >= 0 ? "text-emerald-700" : "text-rose-600"} />
        <Stat label="Dự kiến cuối năm, tính lại theo thực tế" value={`${amount(last.forecastClosing)} đ`} note={`Kế hoạch: ${amount(last.plan!.closing)} đ`} tone={last.forecastClosing! < 0 ? "text-rose-600" : undefined} />
      </div>
      <section className="rounded-lg border border-slate-200 bg-white">
        <PanelHeader title={`Tiền cuối kỳ từng tháng ${data.year} (triệu đồng)`} subtitle="Rê chuột hoặc chạm vào tháng để xem số" exportable={false} />
        <Chart rows={rows} completedThrough={Math.min(completedThrough, rows.length - 1)} year={data.year} />
      </section>
      <section className="rounded-lg border border-slate-200 bg-white">
        <PanelHeader title={`Dòng tiền quý ${quarter}/${data.year}`} subtitle="Xanh là có lợi cho tiền, đỏ là bất lợi" exportFileName={`dong_tien_quy_${quarter}_${data.year}_${data.branchCode}`} />
        <div className="p-4 pb-2">
          <div className="inline-flex overflow-hidden rounded-lg border border-slate-300">
            {[1, 2, 3, 4].map((value) => <button key={value} type="button" aria-pressed={quarter === value} onClick={() => setQuarter(value)} className={`px-3 py-1.5 text-xs font-bold ${quarter === value ? "bg-blue-600 text-white" : "bg-white text-slate-600 hover:bg-slate-50"}`}>Quý {value}</button>)}
          </div>
        </div>
        {shown.length === 0 ? <p className="p-6 text-sm text-slate-500">Quý này nằm trước tháng khai số dư đầu kỳ.</p> : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-slate-500">
                <tr>
                  <th rowSpan={2} className="sticky left-0 z-10 bg-white px-4 py-2 font-semibold">Chỉ tiêu</th>
                  {shown.map((row) => <th key={row.period} colSpan={3} className="border-l border-slate-200 px-3 py-2 text-center font-bold text-slate-700">Tháng {monthNo(row.period)}{row.partial ? " (thực tế tới hôm nay)" : ""}</th>)}
                </tr>
                <tr>{shown.map((row) => <Fragment key={row.period}><th className="border-l border-slate-200 px-3 py-2 text-right font-semibold">Kế hoạch</th><th className="px-3 py-2 text-right font-semibold">Thực tế</th><th className="px-3 py-2 text-right font-semibold">Chênh lệch</th></Fragment>)}</tr>
              </thead>
              <tbody>
                {line("Tiền đầu kỳ", "Tiền đầu kỳ", "opening", (row) => ({ plan: row.plan!.opening, actual: row.actual?.opening ?? null, favourable: 1 }))}
                {CASH_LINES.map(({ key, label, sign }) => {
                  const names = [...new Set(shown.flatMap((row) => row.actual?.details.filter((item) => item.line === key).map((item) => item.name) || []))];
                  const expanded = Boolean(open[key]);
                  return (
                    <Fragment key={key}>
                      {line(names.length > 0 ? (
                        <button type="button" aria-expanded={expanded} onClick={() => setOpen((value) => ({ ...value, [key]: !expanded }))} className="inline-flex items-center gap-1 text-left hover:text-blue-700">
                          <span className={`material-symbols-outlined text-[18px] text-slate-400 transition-transform ${expanded ? "rotate-90" : ""}`}>chevron_right</span>{label}
                        </button>
                      ) : <span className="block min-w-[150px] pl-[22px]">{label}</span>, label, key, (row) => ({ plan: row.plan!.lines[key], actual: row.actual?.lines[key] ?? null, favourable: sign }))}
                      {expanded && names.map((name) => (
                        <tr key={name} className="border-t border-slate-50 text-slate-500">
                          <td className="sticky left-0 z-10 bg-white py-1.5 pl-12 pr-4">{name}</td>
                          {shown.map((row) => (
                            <Fragment key={row.period}>
                              <td className={`${cell} border-l border-slate-200`} />
                              <td className={cell}>{amount(row.actual ? row.actual.details.filter((item) => item.line === key && item.name === name).reduce((sum, item) => sum + item.amount, 0) : null)}</td>
                              <td className={cell} />
                            </Fragment>
                          ))}
                        </tr>
                      ))}
                    </Fragment>
                  );
                })}
                {line("Tiền cuối kỳ", "Tiền cuối kỳ", "closing", (row) => ({ plan: row.plan!.closing, actual: row.actual?.closing ?? null, favourable: 1 }), true)}
                <tr className="border-t border-slate-200 text-slate-600">
                  <td className="sticky left-0 z-10 bg-white px-4 py-2">Tiền cuối kỳ dự kiến, tính lại</td>
                  {shown.map((row) => <Fragment key={row.period}><td className={`${cell} border-l border-slate-200 font-bold ${row.forecastClosing! < 0 ? "text-rose-600" : ""}`}>{amount(row.forecastClosing)}</td><td /><td /></Fragment>)}
                </tr>
              </tbody>
            </table>
          </div>
        )}
        <div className="space-y-1 border-t border-slate-100 p-4 text-xs text-slate-500">
          <p>Kế hoạch lấy từ tab Ngân sách: doanh thu đã gồm SVC và thuế GTGT, chi phí đã bỏ khấu hao vì không phải tiền ra. Tiền thực tế và tiền cuối kỳ bằng báo cáo Nguồn tiền.</p>
          <p>Ngân sách không có khoản vay, góp vốn, chia lợi nhuận hay thuế GTGT phải nộp. Có thì nhập ở ô bên dưới. Thuế GTGT khai theo tháng nộp chậm nhất ngày 20 tháng sau.</p>
        </div>
      </section>
      <div className="grid gap-4 xl:grid-cols-2">
        <section className="rounded-lg border border-slate-200 bg-white">
          <PanelHeader title="Khoản thu chi ngoài ngân sách" subtitle="Vay, trả gốc, góp vốn, chia lợi nhuận, thuế phải nộp" exportable={false} />
          <div className="space-y-3 p-4 text-sm">
            {data.manual.length === 0 ? <p className="text-slate-500">Chưa có khoản nào.</p> : (
              <ul className="divide-y divide-slate-100">
                {data.manual.map((row) => (
                  <li key={row.id} className="flex items-baseline justify-between gap-3 py-1.5">
                    <span>T{monthNo(row.period)} · {row.assumptionType === "INFLOW" ? "Tiền vào" : "Tiền ra"}{data.branchCode === "ALL" ? ` · ${row.branchCode}` : ""}{row.note ? ` · ${row.note}` : ""}</span>
                    <b className="whitespace-nowrap tabular-nums">{money(row.amount)} đ</b>
                  </li>
                ))}
              </ul>
            )}
            {canConfigure && (data.branchCode === "ALL" ? <p className="text-xs text-slate-500">Chọn một cửa hàng để nhập thêm.</p> : (
              <form
                className="grid gap-3 border-t border-slate-100 pt-3 sm:grid-cols-2"
                onSubmit={(event) => { event.preventDefault(); void send({ action: "UPSERT_FORECAST", scenario: data.scenario, ...entry, amount: Number(entry.amount.replace(/\D/g, "")) }, `Đã lưu cho tháng ${monthNo(entry.period)}.`); }}
              >
                <label className="text-xs font-bold text-slate-600">Tháng
                  <select className="control mt-1" value={entry.period} onChange={(event) => setEntry({ ...entry, period: event.target.value })}>{rows.map((row) => <option key={row.period} value={row.period}>Tháng {monthNo(row.period)}</option>)}</select>
                </label>
                <label className="text-xs font-bold text-slate-600">Loại
                  <select className="control mt-1" value={entry.assumptionType} onChange={(event) => setEntry({ ...entry, assumptionType: event.target.value })}><option value="INFLOW">Tiền vào</option><option value="OUTFLOW">Tiền ra</option></select>
                </label>
                <label className="text-xs font-bold text-slate-600">Tổng số tiền trong tháng (đ)
                  <input className="control mt-1 text-right" inputMode="numeric" required value={entry.amount} onChange={(event) => { const digits = event.target.value.replace(/\D/g, ""); setEntry({ ...entry, amount: digits ? money(Number(digits)) : "" }); }} />
                </label>
                <label className="text-xs font-bold text-slate-600">Ghi chú
                  <input className="control mt-1" value={entry.note} onChange={(event) => setEntry({ ...entry, note: event.target.value })} placeholder="VD: Trả gốc vay" />
                </label>
                <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
                  <button className="primary-button" disabled={saving}>Lưu</button>
                  <span className="text-xs text-slate-500">Mỗi tháng một số tiền vào và một số tiền ra, lưu lại là thay số cũ. Nhập 0 để bỏ.</span>
                </div>
              </form>
            ))}
          </div>
        </section>
        <section className="rounded-lg border border-slate-200 bg-white">
          <PanelHeader title="Khi nào tiền thật sự ra" subtitle={`Áp dụng cho ${data.branchCode === "ALL" ? "bảng Tất cả cửa hàng" : data.branchCode} năm ${data.year}`} exportable={false} />
          <form className="space-y-3 p-4" onSubmit={(event) => { event.preventDefault(); void send({ action: "SAVE_CASH_SETTINGS", supplierDays: Number(days), payrollNextMonth: nextMonth }, "Đã lưu. Kế hoạch đã tính lại."); }}>
            <label className="block text-xs font-bold text-slate-600">Nhà cung cấp cho nợ bao nhiêu ngày
              <input className="control mt-1 max-w-[140px] text-right" type="number" min={0} max={180} step={1} required disabled={!canConfigure} value={days} onChange={(event) => setDays(event.target.value)} />
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" disabled={!canConfigure} checked={nextMonth} onChange={(event) => setNextMonth(event.target.checked)} />
              Lương tháng này trả vào tháng sau
            </label>
            {canConfigure && <button className="primary-button" disabled={saving}>Lưu</button>}
          </form>
        </section>
      </div>
    </div>
  );
}
