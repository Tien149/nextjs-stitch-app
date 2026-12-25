/** In nhiều phiếu thu/chi trên một bảng danh sách (khách 25/12/2026: "màn hình hiện sao mình in vậy luôn"). */
export const MAX_PRINT_VOUCHERS = 150;

/** `?ids=a,b` → danh sách mã, bỏ trống / trùng, giữ thứ tự gửi lên. */
export function parsePrintIds(raw: string) {
  const ids = [...new Set(raw.split(",").map((id) => id.trim()).filter(Boolean))];
  if (ids.length > MAX_PRINT_VOUCHERS) throw new Error(`Chọn tối đa ${MAX_PRINT_VOUCHERS} phiếu mỗi lần in`);
  return ids;
}

/** Xếp phiếu theo thứ tự đã chọn. Thiếu phiếu (đã xoá) thì báo, không in thiếu mà im lặng. */
export function orderByIds<T extends { id: string }>(rows: T[], ids: string[]) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const found = ids.flatMap((id) => byId.get(id) || []);
  if (found.length < ids.length) throw new Error(`${ids.length - found.length} phiếu không còn trong danh sách (có thể đã xoá). Tải lại danh sách rồi chọn lại.`);
  return found;
}

export function voucherPrintTotals(rows: Array<{ voucherType: string; amount: number }>) {
  const sum = (payment: boolean) => rows.filter((row) => (row.voucherType === "PAYMENT") === payment).reduce((total, row) => total + row.amount, 0);
  return { receipt: sum(false), payment: sum(true) };
}
