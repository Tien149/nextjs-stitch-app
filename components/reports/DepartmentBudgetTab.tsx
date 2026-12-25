"use client";

import { useState } from "react";
import { PanelHeader, Table, Cell, money } from "@/components/reports/report-ui";
import { budgetFigures } from "@/lib/department-pnl";
import type { ControlCode } from "@/lib/department-control";
import type { DepartmentBudgetReport } from "@/lib/department-pnl-server";

/** Kiểm soát ngân sách theo bộ phận (họp khách 25/12/2026, theo bản vẽ khách đã duyệt). */
const amount = (value: number) => (Math.abs(value) < 0.5 ? "-" : value < 0 ? `(${money(-value)})` : money(value));

function Meter({ usage, actual }: { usage: number | null; actual: number }) {
  if (usage === null) return <span className={actual > 0.5 ? "font-bold text-rose-600" : "text-slate-400"}>{actual > 0.5 ? "Chưa có ngân sách" : "-"}</span>;
  const over = usage > 1.0005;
  return (
    <span className="flex items-center justify-end gap-2">
      <span className="h-1.5 w-16 overflow-hidden rounded-full bg-slate-100" aria-hidden="true">
        <span className={`block h-full rounded-full ${over ? "bg-rose-600" : "bg-blue-600"}`} style={{ width: `${Math.min(100, Math.max(0, usage * 100))}%` }} />
      </span>
      <span className={`w-12 text-right ${over ? "font-bold text-rose-600" : ""}`}>{Math.round(usage * 100)}%</span>
    </span>
  );
}

export default function DepartmentBudgetTab({ data }: { data: DepartmentBudgetReport }) {
  const [picked, setPicked] = useState<ControlCode | null>(null);
  const department = data.departments.find((row) => row.code === picked) || data.departments[0];
  if (!department) return <p className="rounded-lg border border-slate-200 bg-white p-6 text-sm text-slate-500">Tài khoản của bạn chưa được gán bộ phận Bếp, Bar hoặc FOH nên chưa có ngân sách để xem.</p>;
  const monthIndex = data.months.indexOf(data.period);
  const label = `${data.period.slice(5)}/${data.period.slice(0, 4)}`;
  const sum = (key: "budget" | "limit" | "actual") => data.months.map((_, index) => department.items.reduce((total, item) => total + item[key][index], 0));
  const total = { budget: sum("budget"), limit: sum("limit"), actual: sum("actual") };
  const figuresRow = (key: string, name: React.ReactNode, series: typeof total, strong?: boolean) => {
    const row = budgetFigures(series, monthIndex);
    const isOver = row.over > 0.5;
    return (
      <tr key={key} className={`border-t ${strong ? "border-slate-300 bg-slate-50 font-bold" : "border-slate-100"}`}>
        <Cell>{name}</Cell>
        <Cell right>{amount(row.budget)}</Cell>
        <Cell right>{amount(row.limit)}</Cell>
        <Cell right>{amount(row.actual)}</Cell>
        <Cell right><span className={isOver ? "font-bold text-rose-600" : ""}>{Math.abs(row.over) < 0.5 ? "-" : `${isOver ? "+" : "-"}${money(Math.abs(row.over))}`}</span></Cell>
        <Cell right><Meter usage={row.usage} actual={row.actual} /></Cell>
        <Cell right>{amount(row.yearBudget)}</Cell>
        <Cell right>{amount(row.spent)}</Cell>
        <Cell right><span className={row.remaining < -0.5 ? "font-bold text-rose-600" : ""}>{amount(row.remaining)}</span></Cell>
        <Cell right>{row.monthlyCap === null ? "-" : row.monthlyCap <= 0 ? <span className={row.yearBudget > 0 ? "font-bold text-rose-600" : "text-slate-400"}>{row.yearBudget > 0 ? "Hết ngân sách" : "-"}</span> : amount(row.monthlyCap)}</Cell>
      </tr>
    );
  };

  return (
    <div className="space-y-4">
      <div className="inline-flex overflow-hidden rounded-lg border border-slate-300">
        {data.departments.map((row) => (
          <button key={row.code} type="button" aria-pressed={row.code === department.code} onClick={() => setPicked(row.code)} className={`px-4 py-2 text-sm font-bold ${row.code === department.code ? "bg-blue-600 text-white" : "bg-white text-slate-600 hover:bg-slate-50"}`}>{row.label}</button>
        ))}
      </div>
      {!data.hasPlan && <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">Năm này chưa có ngân sách. Nhập ở tab Ngân sách, báo cáo này tự chia về từng bộ phận.</p>}
      <section className="rounded-lg border border-slate-200 bg-white">
        <PanelHeader title={`${department.label}: ngân sách và thực tế tháng ${label}`} subtitle="Màu đỏ là vượt hạn mức" exportFileName={`ngan_sach_${department.code}_${data.period}`} />
        <Table rightFrom={1} headers={["Hạng mục", "Ngân sách tháng", "Hạn mức tháng", "Thực tế", "Vượt (+) / còn (-)", "% dùng", "Ngân sách năm", "Đã chi lũy kế", "Còn lại cả năm", "Trần mỗi tháng còn lại"]}>
          {department.items.map((item, index) => figuresRow(`${item.code}-${index}`, (
            <span className="inline-block min-w-[180px] whitespace-normal">
              {item.name}
              {item.floating && <span className="ml-2 whitespace-nowrap rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-semibold text-slate-600">theo % doanh thu</span>}
              {item.allocated && <span className="ml-2 whitespace-nowrap rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-semibold text-slate-600">phân bổ</span>}
            </span>
          ), item))}
          {figuresRow("total", "Tổng chi phí", total, true)}
        </Table>
        <div className="space-y-1 border-t border-slate-100 p-4 text-xs text-slate-500">
          <p>Hạn mức: khoản tính theo % thì lấy theo doanh thu thực tế, khoản cố định thì lấy theo ngân sách. Trần mỗi tháng còn lại = còn lại cả năm chia số tháng còn lại.</p>
          <p>Ngân sách bộ phận tự chia từ tab Ngân sách, bốn bộ phận cộng lại đúng ngân sách cửa hàng. {department.code === "CHUNG" ? "Khoản \"phân bổ\" (thuê, điện, nước, cơm) theo dõi tại đây vì không bộ phận nào tự quyết." : ""}</p>
        </div>
      </section>
      <section className="rounded-lg border border-slate-200 bg-white">
        <PanelHeader title={`${department.label} theo từng tháng`} subtitle={`Năm ${data.period.slice(0, 4)}`} exportFileName={`ngan_sach_thang_${department.code}_${data.period.slice(0, 4)}`} />
        <Table rightFrom={1} headers={["Tháng", "Ngân sách chi phí", "Thực tế chi phí", "Doanh thu kế hoạch", "Doanh thu thực tế"]}>
          {data.months.map((month, index) => (
            <tr key={month} className={`border-t border-slate-100 ${index === monthIndex ? "bg-blue-50" : ""}`}>
              <Cell>{Number(month.slice(5))}</Cell>
              <Cell right>{amount(total.budget[index])}</Cell>
              <Cell right><span className={total.budget[index] > 0 && total.actual[index] > total.limit[index] + 0.5 ? "font-bold text-rose-600" : ""}>{amount(total.actual[index])}</span></Cell>
              <Cell right>{amount(department.revenuePlan[index])}</Cell>
              <Cell right>{amount(department.revenueActual[index])}</Cell>
            </tr>
          ))}
          <tr className="border-t border-slate-300 bg-slate-50 font-bold">
            <Cell>Cả năm</Cell>
            {[total.budget, total.actual, department.revenuePlan, department.revenueActual].map((series, index) => <Cell key={index} right>{amount(series.reduce((a, b) => a + b, 0))}</Cell>)}
          </tr>
        </Table>
      </section>
    </div>
  );
}
