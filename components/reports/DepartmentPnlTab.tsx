"use client";

import { Fragment, useState } from "react";
import { PanelHeader, money } from "@/components/reports/report-ui";
import { DIRECT_CODES, type ControlCode } from "@/lib/department-control";
import type { DepartmentPnlReport } from "@/lib/department-pnl-server";

/** Lãi lỗ theo bộ phận (họp khách 25/12/2026, theo bản vẽ khách đã duyệt). */

function Amount({ value, strong }: { value: number; strong?: boolean }) {
  const rounded = Math.round(value);
  if (rounded === 0) return <span className="text-slate-400">-</span>;
  return <span className={`${rounded < 0 ? "text-rose-600" : ""} ${strong ? "font-bold" : ""}`}>{rounded < 0 ? `(${money(-rounded)})` : money(rounded)}</span>;
}

const percent = (value: number, base: number) => (Math.abs(base) < 0.5 ? "-" : `${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 1 }).format((value / base) * 100)}%`);

export default function DepartmentPnlTab({ data }: { data: DepartmentPnlReport }) {
  const [range, setRange] = useState<"month" | "ytd">("month");
  const [side, setSide] = useState<"actual" | "plan">("actual");
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const monthIndex = data.months.indexOf(data.period);
  const monthLabel = `${data.period.slice(5)}/${data.period.slice(0, 4)}`;

  type Series = Partial<Record<ControlCode, number[]>>;
  const valueOf = (series: Series, code: ControlCode) => {
    const values = series[code] || [];
    return range === "month" ? values[monthIndex] || 0 : values.slice(0, monthIndex + 1).reduce((sum, value) => sum + value, 0);
  };
  const totalOf = (series: Series) => data.columns.reduce((sum, { code }) => sum + valueOf(series, code), 0);
  const rowOf = (key: string) => data.rows.find((row) => row.key === key)![side] as Series;
  const cells = (series: Series, strong?: boolean) => (
    <>
      {data.columns.map(({ code }) => <td key={code} className="whitespace-nowrap px-4 py-2.5 text-right tabular-nums"><Amount value={valueOf(series, code)} strong={strong} /></td>)}
      {!data.scoped && <td className="whitespace-nowrap border-l border-slate-200 px-4 py-2.5 text-right tabular-nums"><Amount value={totalOf(series)} strong /></td>}
    </>
  );
  const seg = (active: boolean) => `px-3 py-1.5 text-xs font-bold ${active ? "bg-blue-600 text-white" : "bg-white text-slate-600 hover:bg-slate-50"}`;

  if (data.columns.length === 0) return <p className="rounded-lg border border-slate-200 bg-white p-6 text-sm text-slate-500">Tài khoản của bạn chưa được gán bộ phận Bếp, Bar hoặc FOH nên chưa có số để xem.</p>;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-3">
        <div className="inline-flex overflow-hidden rounded-lg border border-slate-300">
          <button type="button" aria-pressed={range === "month"} className={seg(range === "month")} onClick={() => setRange("month")}>Một tháng</button>
          <button type="button" aria-pressed={range === "ytd"} className={seg(range === "ytd")} onClick={() => setRange("ytd")}>Lũy kế từ đầu năm</button>
        </div>
        <div className="inline-flex overflow-hidden rounded-lg border border-slate-300">
          <button type="button" aria-pressed={side === "actual"} className={seg(side === "actual")} onClick={() => setSide("actual")}>Thực tế</button>
          <button type="button" aria-pressed={side === "plan"} className={seg(side === "plan")} onClick={() => setSide("plan")}>Ngân sách</button>
        </div>
      </div>
      {side === "plan" && !data.hasPlan && <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">Năm này chưa có ngân sách. Nhập ở tab Ngân sách, báo cáo này tự chia về từng bộ phận.</p>}
      {data.unpostedMonths.length > 0 && <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">Tháng {data.unpostedMonths.map((month) => month.slice(5)).join(", ")} có doanh thu nhưng chưa đồng bộ ghi sổ, nên chi phí có thể còn thiếu.</p>}
      <section className="rounded-lg border border-slate-200 bg-white">
        <PanelHeader
          title={`Lãi lỗ theo bộ phận ${range === "month" ? `tháng ${monthLabel}` : `từ đầu năm tới ${monthLabel}`}`}
          subtitle={`${side === "actual" ? "Thực tế" : "Ngân sách"} · ${data.branchCode === "ALL" ? "Tất cả cửa hàng" : data.branchCode} · Bấm mũi tên để xem từng hạng mục`}
          exportFileName={`lai_lo_bo_phan_${data.period}_${data.branchCode}`}
        />
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="text-xs uppercase tracking-wide text-slate-500">
                <th className="sticky left-0 z-10 bg-white px-4 py-3 font-semibold">Chỉ tiêu</th>
                {data.columns.map((column) => <th key={column.code} className="px-4 py-3 text-right font-semibold">{column.label}</th>)}
                {!data.scoped && <th className="whitespace-nowrap border-l border-slate-200 px-4 py-3 text-right font-semibold">Toàn nhà hàng</th>}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((row) => {
                const items = row.items.filter((item) => data.columns.some(({ code }) => Math.abs(valueOf(item[side], code)) >= 0.5));
                const expanded = Boolean(open[row.key]);
                const background = row.subtotal ? "bg-blue-50" : "bg-white";
                return (
                  <Fragment key={row.key}>
                    <tr className={`border-t border-slate-100 ${row.subtotal ? "bg-blue-50 font-bold" : ""}`}>
                      <td className={`sticky left-0 z-10 px-4 py-2.5 ${background}`} data-export-cells={JSON.stringify([row.label])}>
                        {items.length > 0 ? (
                          <button type="button" aria-expanded={expanded} onClick={() => setOpen((value) => ({ ...value, [row.key]: !expanded }))} className="inline-flex items-center gap-1 text-left hover:text-blue-700">
                            <span className={`material-symbols-outlined text-[18px] text-slate-400 transition-transform ${expanded ? "rotate-90" : ""}`}>chevron_right</span>
                            {row.label}
                          </button>
                        ) : <span className="block min-w-[150px] pl-[22px]">{row.label}</span>}
                      </td>
                      {cells(row[side], row.subtotal)}
                    </tr>
                    {expanded && items.map((item) => (
                      <tr key={item.code} className="border-t border-slate-50 text-slate-600">
                        <td className="sticky left-0 z-10 bg-white py-2 pl-12 pr-4">
                          {item.name}
                          {item.ratio && <span className="text-slate-400"> ({DIRECT_CODES.map((code) => Math.round(item.ratio![code] * 1000) / 10).join(" / ")}%)</span>}
                        </td>
                        {cells(item[side])}
                      </tr>
                    ))}
                  </Fragment>
                );
              })}
              <tr className="border-t-2 border-slate-200 text-slate-600">
                <td className="sticky left-0 z-10 bg-white px-4 py-2.5 pl-[38px]">% giá vốn / doanh thu bộ phận</td>
                {data.columns.map(({ code }) => <td key={code} className="px-4 py-2.5 text-right tabular-nums">{code === "CHUNG" || code === "FOH" ? "-" : percent(valueOf(rowOf("cogs"), code), valueOf(rowOf("revenue"), code))}</td>)}
                {!data.scoped && <td className="border-l border-slate-200 px-4 py-2.5 text-right tabular-nums">{percent(totalOf(rowOf("cogs")), totalOf(rowOf("revenue")))}</td>}
              </tr>
              {!data.scoped && (
                <tr className="border-t border-slate-100 text-slate-600">
                  <td className="sticky left-0 z-10 bg-white px-4 py-2.5 pl-[38px]">% lương bộ phận / tổng doanh thu</td>
                  {data.columns.map(({ code }) => <td key={code} className="px-4 py-2.5 text-right tabular-nums">{percent(valueOf(rowOf("payroll"), code), totalOf(rowOf("revenue")))}</td>)}
                  <td className="border-l border-slate-200 px-4 py-2.5 text-right tabular-nums">{percent(totalOf(rowOf("payroll")), totalOf(rowOf("revenue")))}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <div className="space-y-1 border-t border-slate-100 p-4 text-xs text-slate-500">
          <p>Lãi bộ phận kiểm soát được = doanh thu − giá vốn − lương bộ phận − chi phí trực tiếp. Lợi nhuận vận hành trừ thêm phần phân bổ, chi phí chung và CAPEX.</p>
          {!data.scoped && <p>Doanh thu cột Chung gồm phụ thu, phí phục vụ (SVC) và thuế GTGT. Lương văn phòng nằm ở C. Chi phí chung. Cột Toàn nhà hàng luôn bằng báo cáo P&amp;L.</p>}
        </div>
      </section>
    </div>
  );
}
