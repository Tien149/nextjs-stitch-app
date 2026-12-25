"use client";

import { useState } from "react";
import { PanelHeader, Table, Cell, money } from "@/components/reports/report-ui";
import type { RevenueAreaReport } from "@/lib/revenue-area-server";

/**
 * Doanh thu theo khu vực (họp khách 25/12/2026): dựng lại bảng Excel khách đang tự làm — hàng là
 * tháng, cột là khu, hai năm cạnh nhau, có Tổng và % doanh thu. Bấm tên khu để xem từng bàn.
 */

const percent = (value: number, total: number) =>
  Math.abs(total) < 0.5 ? "-" : `${new Intl.NumberFormat("vi-VN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format((value / total) * 100)}%`;
const amount = (value: number | undefined) => (Math.abs(value || 0) < 0.5 ? "-" : money(value || 0));

export default function RevenueAreaTab({ data }: { data: RevenueAreaReport }) {
  const [picked, setPicked] = useState<string | null>(null);
  const openColumn = data.columns.find((column) => column.key === picked) || null;
  const scope = data.branchCode === "ALL" ? "Tất cả cửa hàng" : data.branchCode;
  const tone = ["bg-blue-50", "bg-amber-50"];

  return (
    <div className="space-y-4">
      <section className="rounded-lg border border-slate-200 bg-white">
        <PanelHeader
          title={`Doanh thu theo khu vực ${data.year} và ${data.year - 1}`}
          subtitle={`${scope} · Bấm tên khu để xem từng bàn`}
          exportFileName={`doanh_thu_theo_khu_vuc_${data.year}_${data.branchCode}`}
        />
        {data.columns.length === 0 ? (
          <p className="p-6 text-sm text-slate-500">Chưa có doanh thu trong hai năm này.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-slate-600">
                <tr>
                  <th rowSpan={2} className="sticky left-0 z-10 bg-white px-3 py-2 font-semibold">Tháng</th>
                  {data.years.map((year, index) => (
                    <th key={year.year} colSpan={data.columns.length + 1} className={`border-l border-slate-300 px-3 py-2 text-center font-bold ${tone[index]}`}>
                      Năm {year.year}
                    </th>
                  ))}
                </tr>
                <tr>
                  {data.years.map((year, index) => [
                    ...data.columns.map((column, columnIndex) => (
                      // Bộ xuất Excel bỏ chữ trong nút bấm nên phải khai tên khu riêng cho file.
                      <th key={`${year.year}-${column.key}`} data-export-cells={JSON.stringify([column.label])} className={`whitespace-nowrap px-3 py-2 text-right font-semibold ${tone[index]} ${columnIndex === 0 ? "border-l border-slate-300" : ""}`}>
                        <button
                          type="button"
                          onClick={() => setPicked(picked === column.key ? null : column.key)}
                          aria-expanded={picked === column.key}
                          className={`underline decoration-dotted underline-offset-4 hover:text-blue-700 ${picked === column.key ? "text-blue-700" : ""}`}
                        >
                          {column.label}
                        </button>
                      </th>
                    )),
                    <th key={`${year.year}-total`} className={`whitespace-nowrap px-3 py-2 text-right font-bold ${tone[index]}`}>Tổng</th>,
                  ])}
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {data.years[0].months.map((_, monthIndex) => (
                  <tr key={monthIndex} className="border-t border-slate-100">
                    <td className="sticky left-0 z-10 bg-white px-3 py-2 font-medium">{monthIndex + 1}</td>
                    {data.years.map((year) => [
                      ...data.columns.map((column, columnIndex) => (
                        <td key={`${year.year}-${column.key}`} className={`whitespace-nowrap px-3 py-2 text-right ${columnIndex === 0 ? "border-l border-slate-300" : ""}`}>
                          {amount(year.months[monthIndex].values[column.key])}
                        </td>
                      )),
                      <td key={`${year.year}-total`} className="whitespace-nowrap px-3 py-2 text-right font-bold">{amount(year.months[monthIndex].total)}</td>,
                    ])}
                  </tr>
                ))}
                <tr className="border-t-2 border-slate-300 bg-slate-50 font-bold">
                  <td className="sticky left-0 z-10 bg-slate-50 px-3 py-2">Tổng</td>
                  {data.years.map((year) => [
                    ...data.columns.map((column, columnIndex) => (
                      <td key={`${year.year}-${column.key}`} className={`whitespace-nowrap px-3 py-2 text-right ${columnIndex === 0 ? "border-l border-slate-300" : ""}`}>{amount(year.totals[column.key])}</td>
                    )),
                    <td key={`${year.year}-total`} className="whitespace-nowrap px-3 py-2 text-right">{amount(year.total)}</td>,
                  ])}
                </tr>
                <tr className="border-t border-slate-200 font-semibold text-slate-600">
                  <td className="sticky left-0 z-10 whitespace-nowrap bg-white px-3 py-2">% doanh thu</td>
                  {data.years.map((year) => [
                    ...data.columns.map((column, columnIndex) => (
                      <td key={`${year.year}-${column.key}`} className={`whitespace-nowrap px-3 py-2 text-right ${columnIndex === 0 ? "border-l border-slate-300" : ""}`}>{percent(year.totals[column.key] || 0, year.total)}</td>
                    )),
                    <td key={`${year.year}-total`} className="whitespace-nowrap px-3 py-2 text-right">{percent(year.total, year.total)}</td>,
                  ])}
                </tr>
              </tbody>
            </table>
          </div>
        )}
        <div className="space-y-1 border-t border-slate-100 p-4 text-xs text-slate-500">
          <p>Số tiền là cột Tổng tiền (đã gồm SVC và thuế), cột Tổng bằng đúng Sổ doanh thu.</p>
          <p>
            <b>Chưa rõ khu vực</b>: dòng file không ghi khu, dòng sửa tay sau khi nạp, hoặc file nạp trước khi có báo cáo này.
            Bàn không ghi khu thì khai ở Cấu hình danh mục, mục Bàn, báo cáo sẽ tự xếp vào khu đó.
          </p>
        </div>
      </section>

      {openColumn && (
        <section className="rounded-lg border border-slate-200 bg-white">
          <PanelHeader
            title={`${openColumn.label}: doanh thu từng bàn ${data.year}`}
            subtitle={`${(data.tables[openColumn.key] || []).length} bàn · xếp theo doanh thu cả năm`}
            exportFileName={`doanh_thu_theo_ban_${data.year}_${openColumn.label.replace(/\s+/g, "_")}`}
          />
          <Table stickyHeader rightFrom={1} headers={["Bàn", ...Array.from({ length: 12 }, (_, index) => `T${index + 1}`), `Tổng ${data.year}`, "% khu", `Tổng ${data.year - 1}`]}>
            {(data.tables[openColumn.key] || []).map((row) => (
              <tr key={row.name} className="border-t border-slate-100">
                <Cell>{row.name}</Cell>
                {row.months.map((value, index) => <Cell key={index} right>{amount(value)}</Cell>)}
                <Cell right><b>{amount(row.total)}</b></Cell>
                <Cell right>{percent(row.total, data.years[0].totals[openColumn.key] || 0)}</Cell>
                <Cell right>{amount(row.previousTotal)}</Cell>
              </tr>
            ))}
          </Table>
        </section>
      )}
    </div>
  );
}
