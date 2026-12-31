"use client";

import React from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  usePlotArea,
  useXAxisScale,
  useYAxisScale,
  DefaultZIndexes,
  ZIndexLayer,
} from "recharts";
import { layoutChartLabels } from "@/lib/chart-label-layout";

/**
 * Bộ chart dùng chung cho các báo cáo so sánh ngân sách/thực tế (feedback chị Bình
 * 26/08/2026). Mọi chart nhận series dạng mảng số thẳng hàng với labels — component
 * tự ghép thành shape của recharts để trang báo cáo không phải lặp lại việc đó.
 */

export const CHART_COLORS = ["#2563eb", "#f97316", "#10b981", "#f59e0b", "#8b5cf6", "#f43f5e", "#0ea5e9", "#94a3b8", "#84cc16", "#d946ef"];

const fullVnd = (value: number) => `${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 }).format(value)} đ`;

/** 1.932.735.673 -> "1,93 tỷ"; 845.941.929 -> "846 tr" — cho trục tiền đỡ chật. */
export function compactVnd(value: number) {
  const absolute = Math.abs(value);
  if (absolute >= 1_000_000_000) return `${(value / 1_000_000_000).toLocaleString("vi-VN", { maximumFractionDigits: 2 })} tỷ`;
  if (absolute >= 1_000_000) return `${(value / 1_000_000).toLocaleString("vi-VN", { maximumFractionDigits: 0 })} tr`;
  if (absolute >= 1_000) return `${(value / 1_000).toLocaleString("vi-VN", { maximumFractionDigits: 0 })} k`;
  return value.toLocaleString("vi-VN", { maximumFractionDigits: 0 });
}

export type ChartSeries = { name: string; values: number[]; color?: string; /** Nét đứt — dùng cho đường ngân sách/kế hoạch. */ dashed?: boolean };

/** `decimals`: số chữ số lẻ giữ lại — tiền làm tròn tới đồng (0), số người giữ 0,5 (2). */
function toRows(labels: string[], series: ChartSeries[], decimals = 0) {
  const factor = 10 ** decimals;
  return labels.map((label, index) => {
    const row: Record<string, number | string> = { label };
    // NaN = "chưa có số" (ví dụ tháng chưa tới) — recharts bỏ trống điểm đó thay vì vẽ 0.
    for (const item of series) {
      const value = item.values[index];
      row[item.name] = Number.isFinite(value) ? Math.round(value * factor) / factor : (null as unknown as number);
    }
    return row;
  });
}

const tooltipProps = {
  formatter: (value: unknown) => fullVnd(Number(value ?? 0)),
  contentStyle: { fontSize: 12, borderRadius: 8, borderColor: "#e2e8f0" },
} as const;

const axisProps = {
  tick: { fontSize: 11, fill: "#64748b" },
  axisLine: { stroke: "#e2e8f0" },
  tickLine: false as const,
};

/** Số người trên chart: nhân sự chia đôi hai bộ phận ghi số lẻ (0,5) nên in tối đa 2 chữ số thập phân. */
const headcountLabel = (value: number) => value.toLocaleString("vi-VN", { maximumFractionDigits: 2 });

/** Line nhiều series — dùng cho xu hướng lương/COGS/doanh thu qua các tháng. */
export function MoneyLineChart({ labels, series, height = 280, countMode = false }: { labels: string[]; series: ChartSeries[]; height?: number; countMode?: boolean }) {
  // Số người không làm tròn về số nguyên: nhân sự chia đôi hai bộ phận phải hiện 0,5.
  const rows = toRows(labels, series, countMode ? 2 : 0);
  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={rows} margin={{ top: 8, right: 16, bottom: 0, left: 4 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
        <XAxis dataKey="label" {...axisProps} />
        <YAxis {...axisProps} width={56} tickFormatter={(value: number) => (countMode ? headcountLabel(value) : compactVnd(value))} />
        <Tooltip
          formatter={(value: unknown) => (countMode ? `${headcountLabel(Number(value ?? 0))} người` : fullVnd(Number(value ?? 0)))}
          contentStyle={tooltipProps.contentStyle}
        />
        <Legend wrapperStyle={{ fontSize: 12 }} />
        {series.map((item, index) => (
          <Line key={item.name} type="monotone" dataKey={item.name} stroke={item.color || CHART_COLORS[index % CHART_COLORS.length]} strokeWidth={2} strokeDasharray={item.dashed ? "6 4" : undefined} dot={{ r: 3 }} />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
}

/** Bề ngang tối thiểu của một mốc để nhãn kiểu "-1,23 tỷ" không chạm nhãn tháng bên cạnh. */
const TREND_LABEL_WIDTH = 46;

/** Số trên từng điểm của TrendLineChart — xếp theo từng tháng để không đè nhau (khách 30/12/2026). */
function TrendValueLabels({ rows, series }: { rows: ReturnType<typeof toRows>; series: ChartSeries[] }) {
  const xScale = useXAxisScale();
  const yScale = useYAxisScale();
  const plot = usePlotArea();
  if (!xScale || !yScale || !plot) return null;
  // Lề trên của chart (20px) cũng dùng được cho nhãn.
  const bounds = { top: Math.max(0, plot.y - 18), bottom: plot.y + plot.height };
  return (
    // Lớp nhãn nằm trên mọi đường, không thì đường vẽ sau gạch ngang chữ.
    <ZIndexLayer zIndex={DefaultZIndexes.label}>
    <g pointerEvents="none">
      {rows.map((row, rowIndex) => {
        const x = xScale(row.label);
        if (x === undefined) return null;
        const points = series.flatMap((item) => {
          const value = row[item.name];
          const y = typeof value === "number" ? yScale(value) : undefined;
          return y === undefined ? [] : [{ key: item.name, y }];
        });
        const placed = layoutChartLabels(points, bounds);
        return series.map((item, index) => {
          const y = placed.get(item.name);
          if (y === undefined) return null;
          return (
            <text
              key={`${rowIndex}-${item.name}`}
              x={x}
              y={y}
              dy="0.35em"
              textAnchor="middle"
              // Viền trắng để đường kẻ chạy ngang qua không làm rối chữ.
              style={{ fontSize: 10, fontWeight: 700, fill: item.color || CHART_COLORS[index % CHART_COLORS.length], stroke: "#fff", strokeWidth: 3, strokeLinejoin: "round", paintOrder: "stroke" }}
            >
              {compactVnd(Number(row[item.name]))}
            </text>
          );
        });
      })}
    </g>
    </ZIndexLayer>
  );
}

/**
 * Chart đường "dứt khoát" cho báo cáo xu hướng nội bộ (khách chốt 28/09/2026: cột là cột,
 * đường là đường) — nối thẳng giữa các điểm thay vì uốn cong, mỗi điểm in số gọn ngay trên
 * đầu như slide mẫu. Tháng chưa có số truyền NaN để đường dừng lại chứ không rơi về 0.
 */
export function TrendLineChart({ labels, series, height = 340, showValues = true }: { labels: string[]; series: ChartSeries[]; height?: number; showValues?: boolean }) {
  const rows = toRows(labels, series);
  return (
    // Màn hẹp (điện thoại): giữ mỗi mốc đủ rộng cho một nhãn, kéo ngang thay vì nén cho chữ đè nhau.
    <div className="overflow-x-auto">
    <div style={{ minWidth: showValues ? labels.length * TREND_LABEL_WIDTH + 100 : undefined }}>
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={rows} margin={{ top: 20, right: 24, bottom: 0, left: 4 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
        <XAxis dataKey="label" {...axisProps} padding={{ left: 16, right: 16 }} />
        <YAxis {...axisProps} width={60} tickFormatter={(value: number) => compactVnd(value)} />
        <Tooltip {...tooltipProps} />
        {/* Giữ thứ tự series như nơi gọi khai báo (mặc định recharts xếp legend theo ABC). */}
        <Legend wrapperStyle={{ fontSize: 12 }} itemSorter={null} />
        {series.map((item, index) => {
          const color = item.color || CHART_COLORS[index % CHART_COLORS.length];
          return (
            <Line key={item.name} type="linear" dataKey={item.name} stroke={color} strokeWidth={2.5} strokeDasharray={item.dashed ? "6 4" : undefined} dot={{ r: 3.5, fill: color }} activeDot={{ r: 5 }} connectNulls={false} isAnimationActive={false} />
          );
        })}
        {showValues && <TrendValueLabels rows={rows} series={series} />}
      </LineChart>
    </ResponsiveContainer>
    </div>
    </div>
  );
}

/** Bar thực tế + line ngân sách/kế hoạch — chart so sánh chính của feedback. */
export function PlanActualComboChart({ labels, planName, actualName, plan, actual, height = 280 }: { labels: string[]; planName: string; actualName: string; plan: number[]; actual: number[]; height?: number }) {
  const rows = toRows(labels, [
    { name: actualName, values: actual },
    { name: planName, values: plan },
  ]);
  return (
    <ResponsiveContainer width="100%" height={height}>
      <ComposedChart data={rows} margin={{ top: 8, right: 16, bottom: 0, left: 4 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
        <XAxis dataKey="label" {...axisProps} />
        <YAxis {...axisProps} width={56} tickFormatter={(value: number) => compactVnd(value)} />
        <Tooltip {...tooltipProps} />
        <Legend wrapperStyle={{ fontSize: 12 }} />
        <Bar dataKey={actualName} fill="#2563eb" radius={[3, 3, 0, 0]} maxBarSize={28} />
        <Line type="monotone" dataKey={planName} stroke="#f97316" strokeWidth={2} dot={{ r: 3 }} />
      </ComposedChart>
    </ResponsiveContainer>
  );
}

/** Bar nhiều series đứng cạnh nhau — so kế hoạch/thực hiện luỹ kế. */
export function MoneyBarChart({ labels, series, height = 280 }: { labels: string[]; series: ChartSeries[]; height?: number }) {
  const rows = toRows(labels, series);
  return (
    <ResponsiveContainer width="100%" height={height}>
      <ComposedChart data={rows} margin={{ top: 8, right: 16, bottom: 0, left: 4 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
        <XAxis dataKey="label" {...axisProps} />
        <YAxis {...axisProps} width={56} tickFormatter={(value: number) => compactVnd(value)} />
        <Tooltip {...tooltipProps} />
        <Legend wrapperStyle={{ fontSize: 12 }} />
        {series.map((item, index) => (
          <Bar key={item.name} dataKey={item.name} fill={item.color || CHART_COLORS[index % CHART_COLORS.length]} radius={[3, 3, 0, 0]} maxBarSize={28} />
        ))}
      </ComposedChart>
    </ResponsiveContainer>
  );
}

/** Donut tỷ trọng kèm % trên từng lát — pie doanh thu theo bộ phận / theo nguồn. */
export function ShareDonutChart({ data, height = 280 }: { data: Array<{ name: string; value: number }>; height?: number }) {
  const alive = data.filter((item) => Math.abs(item.value) > 0.5);
  const total = alive.reduce((sum, item) => sum + item.value, 0);
  if (alive.length === 0 || total <= 0) {
    return <p className="py-10 text-center text-sm text-slate-400">Chưa có dữ liệu để vẽ tỷ trọng.</p>;
  }
  return (
    <ResponsiveContainer width="100%" height={height}>
      <PieChart>
        <Pie
          data={alive}
          dataKey="value"
          nameKey="name"
          innerRadius="45%"
          outerRadius="72%"
          paddingAngle={1}
          label={(props: { name?: string; percent?: number }) => `${props.name} ${((props.percent || 0) * 100).toFixed(1)}%`}
          labelLine={{ stroke: "#cbd5e1" }}
          fontSize={11}
        >
          {alive.map((item, index) => (
            <Cell key={item.name} fill={CHART_COLORS[index % CHART_COLORS.length]} />
          ))}
        </Pie>
        <Tooltip {...tooltipProps} />
      </PieChart>
    </ResponsiveContainer>
  );
}

/** Bar + line trộn: cột kế hoạch/thực tế đứng cạnh nhau, đường lợi nhuận đè lên — chart chính của Dashboard P&L. */
export function MixedChart({ labels, bars, lines, height = 280 }: { labels: string[]; bars: ChartSeries[]; lines: ChartSeries[]; height?: number }) {
  const rows = toRows(labels, [...bars, ...lines]);
  return (
    <ResponsiveContainer width="100%" height={height}>
      <ComposedChart data={rows} margin={{ top: 8, right: 16, bottom: 0, left: 4 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
        <XAxis dataKey="label" {...axisProps} />
        <YAxis {...axisProps} width={56} tickFormatter={(value: number) => compactVnd(value)} />
        <Tooltip {...tooltipProps} />
        <Legend wrapperStyle={{ fontSize: 12 }} />
        {bars.map((item, index) => (
          <Bar key={item.name} dataKey={item.name} fill={item.color || CHART_COLORS[index % CHART_COLORS.length]} radius={[3, 3, 0, 0]} maxBarSize={22} />
        ))}
        {lines.map((item, index) => (
          <Line key={item.name} type="monotone" dataKey={item.name} stroke={item.color || CHART_COLORS[(bars.length + index) % CHART_COLORS.length]} strokeWidth={2} strokeDasharray={item.dashed ? "6 4" : undefined} dot={{ r: 3 }} />
        ))}
      </ComposedChart>
    </ResponsiveContainer>
  );
}

/** Line theo % (biên lợi nhuận, tỷ lệ tiêu hao). `values` là tỷ lệ 0..1. */
export function PercentLineChart({ labels, series, height = 280 }: { labels: string[]; series: ChartSeries[]; height?: number }) {
  const rows = labels.map((label, index) => {
    const row: Record<string, number | string> = { label };
    for (const item of series) row[item.name] = Number(((item.values[index] || 0) * 100).toFixed(1));
    return row;
  });
  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={rows} margin={{ top: 8, right: 16, bottom: 0, left: 4 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
        <XAxis dataKey="label" {...axisProps} />
        <YAxis {...axisProps} width={44} tickFormatter={(value: number) => `${value}%`} />
        <Tooltip formatter={(value: unknown) => `${Number(value ?? 0).toFixed(1)}%`} contentStyle={tooltipProps.contentStyle} />
        <Legend wrapperStyle={{ fontSize: 12 }} />
        {series.map((item, index) => (
          <Line key={item.name} type="monotone" dataKey={item.name} stroke={item.color || CHART_COLORS[index % CHART_COLORS.length]} strokeWidth={2} strokeDasharray={item.dashed ? "6 4" : undefined} dot={{ r: 3 }} />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
}

/** Bar ngang: độ lệch theo cửa hàng — dương xanh, âm đỏ. */
export function HorizontalBarChart({ rows, height = 260 }: { rows: Array<{ name: string; value: number }>; height?: number }) {
  const data = rows.map((row) => ({ name: row.name, value: Math.round(row.value) }));
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} layout="vertical" margin={{ top: 8, right: 24, bottom: 0, left: 8 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" horizontal={false} />
        <XAxis type="number" {...axisProps} tickFormatter={(value: number) => compactVnd(value)} />
        <YAxis type="category" dataKey="name" {...axisProps} width={130} />
        <Tooltip {...tooltipProps} />
        <Bar dataKey="value" radius={[0, 4, 4, 0]} maxBarSize={22}>
          {data.map((row) => (
            <Cell key={row.name} fill={row.value >= 0 ? "#10b981" : "#f43f5e"} />
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}

/** Donut gọn kèm chú giải bên phải (top N + "Khác") — cụm 3 donut cơ cấu của Dashboard P&L. */
export function DonutLegendChart({ data, height = 200, top = 5, colors = CHART_COLORS }: { data: Array<{ name: string; value: number }>; height?: number; top?: number; colors?: string[] }) {
  const alive = data.filter((item) => item.value > 0.5).sort((a, b) => b.value - a.value);
  // Lát âm (VD COGS Bếp âm vì kiểm kê thừa lớn hơn xuất) không vẽ được trên donut: nói ra thay vì
  // lặng lẽ bỏ đi, không thì lát còn lại hiện 100% và người xem tưởng thiếu hạng mục.
  const negative = data.filter((item) => item.value < -0.5);
  const negativeNote = negative.length > 0 && (
    <p className="mt-2 text-[11px] text-amber-600">
      Không vẽ phần âm: {negative.map((item) => `${item.name} ${Math.round(item.value).toLocaleString("vi-VN")} đ`).join(" · ")}
    </p>
  );
  const shown = alive.slice(0, top);
  const rest = alive.slice(top).reduce((sum, item) => sum + item.value, 0);
  if (rest > 0.5) shown.push({ name: "Khác", value: rest });
  const total = shown.reduce((sum, item) => sum + item.value, 0);
  if (shown.length === 0 || total <= 0) {
    return <><p className="py-8 text-center text-sm text-slate-400">Chưa có dữ liệu để vẽ tỷ trọng.</p>{negativeNote}</>;
  }
  return (
    <>
    <div className="flex items-center gap-3">
      <div className="w-1/2 min-w-0" style={{ height }}>
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie data={shown} dataKey="value" nameKey="name" innerRadius="55%" outerRadius="90%" paddingAngle={1} stroke="#fff">
              {shown.map((item, index) => (
                <Cell key={item.name} fill={colors[index % colors.length]} />
              ))}
            </Pie>
            <Tooltip {...tooltipProps} />
          </PieChart>
        </ResponsiveContainer>
      </div>
      <ul className="w-1/2 min-w-0 space-y-1.5 text-[11px]">
        {shown.map((item, index) => (
          <li key={item.name} className="flex items-center gap-1.5 min-w-0">
            <span className="h-2.5 w-2.5 rounded-sm shrink-0" style={{ background: colors[index % colors.length] }} />
            <span className="truncate text-slate-600" title={item.name}>{item.name}</span>
            <span className="ml-auto font-bold text-slate-700 shrink-0">{((item.value / total) * 100).toFixed(1)}%</span>
          </li>
        ))}
      </ul>
    </div>
    {negativeNote}
    </>
  );
}
