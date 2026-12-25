"use client";

import { CONTROL_DEPARTMENTS, controlLabel, controlOfItem } from "@/lib/department-control";

type PnlItemOption = { code: string; name: string; controlDepartment?: string | null; controlGroup?: string | null };

/**
 * Bộ phận chịu khoản chi (khách 25/12/2026). Chọn hạng mục là ô này tự có bộ phận của hạng mục;
 * chỉ phải đổi khi khoản này là của bộ phận khác. Để theo hạng mục thì lưu trống, nên sau này
 * khách đổi khai báo hạng mục là phiếu cũ đi theo, không phải sửa từng phiếu.
 */
export default function DepartmentSelect({ value, pnlItemCode, items, onChange, className }: {
  value: string;
  pnlItemCode: string;
  items: PnlItemOption[];
  onChange: (departmentCode: string) => void;
  className?: string;
}) {
  const item = items.find((row) => row.code === pnlItemCode);
  const control = item ? controlOfItem(item) : null;
  const shared = control?.group === "B";
  return (
    <select
      aria-label="Bộ phận"
      value={pnlItemCode ? value : ""}
      disabled={!pnlItemCode}
      onChange={(event) => onChange(event.target.value)}
      className={className || "mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-normal text-slate-800 outline-none focus:border-blue-500 disabled:bg-slate-50 disabled:text-slate-400"}
    >
      <option value="">
        {!pnlItemCode ? "Chọn hạng mục P&L trước" : control ? `${shared ? "Chung, chia theo tỷ lệ" : controlLabel(control.department)} (theo hạng mục)` : "Theo hạng mục"}
      </option>
      {CONTROL_DEPARTMENTS.filter((row) => !(shared && row.code === "CHUNG")).map((row) => (
        <option key={row.code} value={row.code}>{row.label}</option>
      ))}
    </select>
  );
}
