/**
 * Thu mua sửa dòng ngay lúc duyệt yêu cầu mua (khách 25/12/2026): đổi mặt hàng khi người đặt chọn
 * nhầm mã, thêm mặt hàng, sửa ghi chú. So dòng gửi lên với các dòng PR còn mở.
 */
export type ApproveLineInput = {
  /** Trống = dòng thu mua thêm. */
  lineId?: string;
  itemId?: string;
  quantity?: number;
  unitCode?: string;
  unitCost?: number;
  supplierCode?: string;
  supplierName?: string;
  /** undefined = không đụng ghi chú; chuỗi trống = xoá ghi chú. */
  note?: string;
};

export function planApproveLines(open: Array<{ id: string; itemId: string; note: string | null }>, input: ApproveLineInput[], options: { requireAll?: boolean } = {}) {
  // Màn duyệt gửi đủ mọi dòng nó thấy; thiếu dòng = có dòng vừa mở lại (đơn khác bị huỷ) mà người duyệt chưa thấy.
  if (options.requireAll && open.some((line) => !input.some((row) => row.lineId === line.id))) throw new Error("Yêu cầu mua vừa được sửa, hãy tải lại.");
  const openById = new Map(open.map((line) => [line.id, line]));
  const swap: Array<{ lineId: string; itemId: string }> = [];
  const add: ApproveLineInput[] = [];
  const notes: Array<{ lineId: string; note: string | null }> = [];
  for (const row of input) {
    if (!row.lineId) {
      if (!row.itemId) throw new Error("Chọn mặt hàng cho dòng vừa thêm.");
      add.push(row);
      continue;
    }
    const line = openById.get(row.lineId);
    if (!line) throw new Error("Yêu cầu mua vừa được sửa, hãy tải lại.");
    if (row.itemId && row.itemId !== line.itemId) swap.push({ lineId: line.id, itemId: row.itemId });
    if (row.note !== undefined) {
      const note = row.note.trim() || null;
      if (note !== (line.note?.trim() || null)) notes.push({ lineId: line.id, note });
    }
  }
  const swapped = new Map(swap.map((entry) => [entry.lineId, entry.itemId]));
  // Chỉ xét mặt hàng vừa đổi / thêm: phiếu cũ vốn có hai dòng cùng mã vẫn duyệt được như trước.
  const finalItems = [...open.map((line) => swapped.get(line.id) || line.itemId), ...add.map((row) => row.itemId)];
  for (const itemId of [...swapped.values(), ...add.map((row) => row.itemId)]) {
    if (finalItems.filter((candidate) => candidate === itemId).length > 1) throw new Error("Mặt hàng bị trùng, hãy cộng số lượng vào một dòng.");
  }
  return { keep: open.filter((line) => !swapped.has(line.id)).map((line) => line.id), swap, add, notes };
}
