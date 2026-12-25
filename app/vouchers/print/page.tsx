"use client";

import { useEffect, useState } from "react";
import { storeLabel } from "@/lib/branch-labels";
import { money } from "@/lib/format-number";
import { moneySourceDisplayName, type MoneySourceOption } from "@/lib/money-sources";
import { type VoucherDocumentChannel, voucherChannelLabel, voucherTypeLabel } from "@/lib/voucher-channel";
import { voucherPrintTotals } from "@/lib/voucher-print-list";

/**
 * In NHIỀU phiếu thu/chi trên một bảng danh sách (khách 25/12/2026) — mở từ màn Phiếu thu/chi hoặc
 * Chứng từ ngân hàng: tick các phiếu → In. Mỗi phiếu một dòng theo đúng thứ tự trên màn hình.
 */
type Voucher = {
  id: string;
  code: string;
  voucherType: string;
  documentChannel: VoucherDocumentChannel;
  voucherDate: string;
  partnerName: string;
  branchCode: string;
  moneySourceCode: string;
  amount: number;
  description: string;
  status: string;
};

const dayText = (value: string) => new Date(value).toLocaleDateString("vi-VN");

export default function VoucherListPrintPage() {
  const [vouchers, setVouchers] = useState<Voucher[] | null>(null);
  const [error, setError] = useState("");
  const [branches, setBranches] = useState<Array<{ code: string; name: string }>>([]);
  const [moneySources, setMoneySources] = useState<MoneySourceOption[]>([]);

  useEffect(() => {
    const ids = new URLSearchParams(window.location.search).get("ids") || "";
    fetch(`/api/vouchers?ids=${encodeURIComponent(ids)}`)
      .then(async (response) => {
        const data = (await response.json().catch(() => ({}))) as { vouchers?: Voucher[]; error?: string };
        if (response.ok && data.vouchers) setVouchers(data.vouchers);
        else setError(data.error || "Không tải được các phiếu");
      })
      .catch(() => setError("Không kết nối được máy chủ"));
    fetch("/api/branding").then(async (response) => {
      if (response.ok) setBranches(((await response.json()) as { branches?: Array<{ code: string; name: string }> }).branches || []);
    }).catch(() => undefined);
    fetch("/api/master-data?type=MONEY_SOURCE").then(async (response) => {
      if (response.ok) setMoneySources((await response.json()) as MoneySourceOption[]);
    }).catch(() => undefined);
  }, []);

  if (error) return <div className="p-10 text-rose-700">{error}</div>;
  if (!vouchers) return <div className="p-10">Đang tải các phiếu...</div>;

  const branchName = (code: string) => branches.find((branch) => branch.code === code)?.name || storeLabel(code);
  const sourceName = (code: string) => {
    const source = moneySources.find((item) => item.code === code);
    return source ? moneySourceDisplayName(source) : code;
  };
  const branchCodes = [...new Set(vouchers.map((voucher) => voucher.branchCode))];
  const channels = [...new Set(vouchers.map((voucher) => voucher.documentChannel || "CASH"))];
  const dates = vouchers.map((voucher) => voucher.voucherDate).sort();
  const from = dayText(dates[0]);
  const to = dayText(dates[dates.length - 1]);
  const totals = voucherPrintTotals(vouchers);

  return (
    <main className="min-h-screen bg-white text-slate-950 p-8 print:p-0">
      <style>{"@page { size: A4 landscape; margin: 10mm; }"}</style>
      <div className="max-w-6xl mx-auto border border-slate-200 p-8 print:border-0 print:max-w-none print:p-0">
        <div className="flex justify-between items-start border-b border-slate-200 pb-4">
          <h1 className="text-xl font-bold uppercase">{branchCodes.map(branchName).join(" · ")}</h1>
          <button type="button" onClick={() => window.print()} className="print:hidden rounded-lg bg-blue-600 text-white px-4 py-2 text-sm font-bold">In danh sách</button>
        </div>

        <section className="text-center py-5">
          <h2 className="text-2xl font-bold uppercase tracking-wide">{channels.length === 1 ? voucherChannelLabel(channels[0]) : "Danh sách chứng từ thu/chi"}</h2>
          <p className="text-sm text-slate-500 mt-1">{from === to ? `Ngày ${from}` : `Từ ngày ${from} đến ngày ${to}`} · {vouchers.length} phiếu</p>
        </section>

        <table className="w-full border-collapse text-xs print:text-[10px]">
          <thead>
            <tr className="border-y-2 border-slate-300 text-[10px] uppercase text-slate-500">
              <th className="py-2 pr-2 text-left">STT</th>
              <th className="py-2 pr-2 text-left">Ngày</th>
              <th className="py-2 pr-2 text-left">Số phiếu</th>
              <th className="py-2 pr-2 text-left">Loại</th>
              <th className="py-2 pr-2 text-left">Đối tác</th>
              <th className="py-2 pr-2 text-left">Nội dung</th>
              <th className="py-2 pr-2 text-left">Nguồn tiền</th>
              <th className="py-2 pr-2 text-right">Thu</th>
              <th className="py-2 text-right">Chi</th>
            </tr>
          </thead>
          <tbody>
            {vouchers.map((voucher, index) => {
              const payment = voucher.voucherType === "PAYMENT";
              return (
                <tr key={voucher.id} className="border-b border-slate-200 align-top break-inside-avoid">
                  <td className="py-1.5 pr-2">{index + 1}</td>
                  <td className="py-1.5 pr-2 whitespace-nowrap">{dayText(voucher.voucherDate)}</td>
                  <td className="py-1.5 pr-2 whitespace-nowrap">
                    {voucher.code}
                    {["DRAFT", "PENDING_REVIEW"].includes(voucher.status) && <small className="block text-slate-500">Chờ duyệt</small>}
                  </td>
                  <td className="py-1.5 pr-2 whitespace-nowrap">{voucherTypeLabel(voucher.voucherType, voucher.documentChannel || "CASH")}</td>
                  <td className="py-1.5 pr-2">{voucher.partnerName}</td>
                  <td className="py-1.5 pr-2">{voucher.description}</td>
                  <td className="py-1.5 pr-2">{sourceName(voucher.moneySourceCode)}</td>
                  <td className="py-1.5 pr-2 text-right tabular-nums whitespace-nowrap">{payment ? "" : money(voucher.amount)}</td>
                  <td className="py-1.5 text-right tabular-nums whitespace-nowrap">{payment ? money(voucher.amount) : ""}</td>
                </tr>
              );
            })}
            {/* Dòng tổng nằm trong tbody: để ở tfoot thì trình duyệt in lặp lại ở mọi trang. */}
            <tr className="border-t-2 border-slate-300 font-bold break-inside-avoid">
              <td colSpan={7} className="py-2">Tổng cộng {vouchers.length} phiếu</td>
              <td className="py-2 pr-2 text-right tabular-nums whitespace-nowrap">{money(totals.receipt)}</td>
              <td className="py-2 text-right tabular-nums whitespace-nowrap">{money(totals.payment)}</td>
            </tr>
          </tbody>
        </table>

        <div className="grid grid-cols-3 gap-8 text-center mt-10 text-sm break-inside-avoid">
          <div><b>Người lập</b><div className="h-20" /></div>
          <div><b>Kế toán</b><div className="h-20" /></div>
          <div><b>Phê duyệt</b><div className="h-20" /></div>
        </div>
      </div>
    </main>
  );
}
