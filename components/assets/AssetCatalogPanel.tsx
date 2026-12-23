"use client";

import { useEffect, useMemo, useState } from "react";
import ExportExcelButton from "@/components/ExportExcelButton";
import { ConfirmDeleteDialog } from "@/components/RowActions";
import CopyableText from "@/components/CopyableText";
import { SearchableSelect } from "@/components/SearchableSelect";
import { storeLabel } from "@/lib/branch-labels";
import { matchesSearch } from "@/lib/search-text";

import { ActionIcon } from "@/components/ActionIcon";
import AssetSpecSheet from "@/components/assets/AssetSpecSheet";
import { PhotoGallery } from "@/components/DocumentPhotos";
import { MAX_ASSET_SPECS, parseSpecPaste, type AssetSpec } from "@/lib/asset-catalog-specs";
// Xếp theo tên kiểu tiếng Việt (Đ sau D, dấu đúng chỗ); trùng tên thì theo mã.
const nameCollator = new Intl.Collator("vi", { sensitivity: "base", numeric: true });

/**
 * Danh mục mã Tài sản / CCDC (master list, khách xin 12/10/2026) — giống tab Mặt hàng bên Kho.
 * Tạo mã mới, sửa tên (áp cho mọi đợt / mọi nhà hàng đang dùng mã), ngưng hoặc xoá mã chưa dùng.
 * Một mã dùng được cho nhiều team (mỗi team một đợt); mã tạo trùng thì Gộp vào mã giữ lại.
 * Nghiệp vụ ở lib/asset-catalog.ts + /api/assets/catalog.
 */
export type CatalogItem = {
  id: string;
  code: string;
  name: string;
  assetGroup: string;
  departmentCode: string | null;
  unit: string | null;
  note: string | null;
  /** Thông số kỹ thuật (khách 23/12/2026) — mọi đợt / nhà hàng dùng mã đều thấy. */
  specifications: AssetSpec[];
  imageCount: number;
  status: string;
  usage: { lotCount: number; branchCodes: string[]; departmentCodes: string[]; quantity: number; originalCost: number; inUse: number };
};

type Option = { code: string; label: string };

type Props = {
  headers: () => Record<string, string>;
  assetGroups: Option[];
  departments: Option[];
  canCreate: boolean;
  canEdit: boolean;
  canDelete: boolean;
  /**
   * Nhập thông số + ảnh của mã (khách 23/12/2026): quyền Sửa, hoặc tick riêng "Nhập thông số & ảnh"
   * trong phạm vi phòng ban (lib/asset-spec-permission). Không có quyền Sửa thì chỉ khai thông số.
   */
  canEditSpecsOf: (item: CatalogItem) => boolean;
  /** Sau khi đổi tên: danh sách hồ sơ tải lại để hiện tên mới. */
  onChanged: () => void;
  /** Tạo hồ sơ (đợt mua) từ một mã của danh mục. */
  onCreateRecord: (item: CatalogItem) => void;
};

const emptyForm = { code: "", name: "", assetGroup: "", departmentCode: "", unit: "", note: "", status: "ACTIVE", specifications: [] as AssetSpec[] };
const money = (value: number) => new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 }).format(value || 0);
const qty = (value: number) => new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 2 }).format(value || 0);

export default function AssetCatalogPanel({ headers, assetGroups, departments, canCreate, canEdit, canDelete, canEditSpecsOf, onChanged, onCreateRecord }: Props) {
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [search, setSearch] = useState("");
  const [groupFilter, setGroupFilter] = useState("ALL");
  const [statusFilter, setStatusFilter] = useState("ACTIVE");
  const [usageFilter, setUsageFilter] = useState("ALL");
  const [editing, setEditing] = useState<CatalogItem | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [deleting, setDeleting] = useState<CatalogItem | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [merging, setMerging] = useState<CatalogItem | null>(null);
  const [mergeTarget, setMergeTarget] = useState("");
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [mergeBusy, setMergeBusy] = useState(false);
  const [specView, setSpecView] = useState<CatalogItem | null>(null);
  /** Đang sửa bằng quyền "Nhập thông số & ảnh": chỉ ô thông số mở. */
  const specsOnly = Boolean(editing) && !canEdit;
  const [photoItem, setPhotoItem] = useState<CatalogItem | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");

  const load = async () => {
    const response = await fetch("/api/assets/catalog", { headers: headers() });
    const payload = await response.json().catch(() => ({}));
    if (response.ok) setItems(payload.items || []);
    else setMessage({ tone: "error", text: payload.error || "Không tải được danh mục" });
    setLoaded(true);
  };

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 0);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const groupLabel = (code: string) => assetGroups.find((group) => group.code === code)?.label || code;
  const departmentLabel = (code: string | null) => (code ? departments.find((department) => department.code === code)?.label || code : "");
  /** Các team (phòng ban) đang có hồ sơ của mã — một mã theo dõi ở nhiều team, mỗi team một đợt. */
  const usedDepartments = (item: CatalogItem) => (item.usage.departmentCodes || []).map(departmentLabel).sort((a, b) => nameCollator.compare(a, b)).join(", ");

  const rows = useMemo(() => items.filter((item) => {
    if (groupFilter !== "ALL" && item.assetGroup !== groupFilter) return false;
    if (statusFilter !== "ALL" && item.status !== statusFilter) return false;
    if (usageFilter === "USED" && item.usage.lotCount === 0) return false;
    if (usageFilter === "UNUSED" && item.usage.lotCount > 0) return false;
    return matchesSearch(search, [item.code, item.name, item.note, ...(item.specifications || []).flatMap((spec) => [spec.label, spec.value])]);
  }).sort((a, b) => nameCollator.compare(a.name, b.name) || nameCollator.compare(a.code, b.code)), [items, groupFilter, statusFilter, usageFilter, search]);

  const startCreate = () => {
    setEditing(null);
    setForm({ ...emptyForm, assetGroup: assetGroups[0]?.code || "" });
    setShowForm(true);
    setMessage(null);
  };
  const startEdit = (item: CatalogItem) => {
    setEditing(item);
    setForm({ code: item.code, name: item.name, assetGroup: item.assetGroup, departmentCode: item.departmentCode || "", unit: item.unit || "", note: item.note || "", status: item.status, specifications: (item.specifications || []).map((spec) => ({ ...spec })) });
    setPasteOpen(false);
    setShowForm(true);
    setMessage(null);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setMessage(null);
    try {
      const response = await fetch("/api/assets/catalog", {
        method: editing ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json", ...headers() },
        body: JSON.stringify(editing ? (specsOnly ? { id: editing.id, specifications: form.specifications } : { id: editing.id, ...form, code: undefined }) : form),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        setMessage({ tone: "error", text: payload.error || "Không lưu được mã" });
        return;
      }
      setMessage({
        tone: "ok",
        text: editing
          ? `Đã lưu ${specsOnly ? "thông số mã" : "mã"} ${editing.code}${payload.renamedRecords ? ` — đổi tên ${payload.renamedRecords} hồ sơ đang dùng mã này` : ""}.`
          : `Đã tạo mã ${payload.code} - ${payload.name}.`,
      });
      setShowForm(false);
      setEditing(null);
      await load();
      if (editing && payload.renamedRecords) onChanged();
    } finally {
      setSaving(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleting) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      const response = await fetch(`/api/assets/catalog?id=${encodeURIComponent(deleting.id)}`, { method: "DELETE", headers: headers() });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        setDeleteError(payload.error || "Không xoá được mã");
        return;
      }
      setMessage({ tone: "ok", text: `Đã xoá mã ${deleting.code} (khôi phục được ở Thùng rác).` });
      setDeleting(null);
      await load();
    } finally {
      setDeleteBusy(false);
    }
  };

  const startMerge = (item: CatalogItem) => {
    setMerging(item);
    // Gợi ý sẵn mã cùng tên cùng nhóm (trường hợp hay gặp: cùng một món tạo hai mã cho hai team).
    const twin = items.find((other) => other.id !== item.id && other.status === "ACTIVE" && other.assetGroup === item.assetGroup && nameCollator.compare(other.name, item.name) === 0);
    setMergeTarget(twin?.code || "");
    setMergeError(null);
  };
  const mergeOptions = merging
    ? items
      .filter((other) => other.id !== merging.id && other.status === "ACTIVE" && other.assetGroup === merging.assetGroup)
      .sort((a, b) => nameCollator.compare(a.name, b.name))
      .map((other) => ({ value: other.code, label: `${other.code} - ${other.name}`, subLabel: `${usedDepartments(other) || "Chưa có hồ sơ"} · ${other.usage.lotCount} đợt` }))
    : [];
  const mergeTargetItem = items.find((item) => item.code === mergeTarget);
  const confirmMerge = async () => {
    if (!merging || !mergeTarget) return;
    setMergeBusy(true);
    setMergeError(null);
    try {
      const response = await fetch("/api/assets/catalog/merge", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers() },
        body: JSON.stringify({ sourceCode: merging.code, targetCode: mergeTarget }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        setMergeError(payload.error || "Không gộp được mã");
        return;
      }
      const moved = (payload.movedRecords || []) as Array<{ toLot: number }>;
      setMessage({
        tone: "ok",
        text: moved.length
          ? `Đã gộp ${merging.code} vào ${mergeTarget}: ${moved.length} hồ sơ thành đợt ${moved.map((row) => row.toLot).join(", ")} của ${mergeTarget}. Mã ${merging.code} đã vào Thùng rác.`
          : `Đã gộp ${merging.code} vào ${mergeTarget}. Mã ${merging.code} chưa có hồ sơ nên chỉ chuyển vào Thùng rác.`,
      });
      setMerging(null);
      await load();
      if (moved.length) onChanged();
    } finally {
      setMergeBusy(false);
    }
  };

  const setSpec = (index: number, patch: Partial<AssetSpec>) => setForm((v) => ({ ...v, specifications: v.specifications.map((spec, i) => (i === index ? { ...spec, ...patch } : spec)) }));
  const addSpec = () => setForm((v) => ({ ...v, specifications: [...v.specifications, { label: "", value: "" }].slice(0, MAX_ASSET_SPECS) }));
  const removeSpec = (index: number) => setForm((v) => ({ ...v, specifications: v.specifications.filter((_, i) => i !== index) }));
  const moveSpec = (index: number, delta: number) => setForm((v) => {
    const list = [...v.specifications];
    const target = index + delta;
    if (target < 0 || target >= list.length) return v;
    [list[index], list[target]] = [list[target], list[index]];
    return { ...v, specifications: list };
  });
  const applyPaste = () => {
    const rows = parseSpecPaste(pasteText);
    if (rows.length) setForm((v) => ({ ...v, specifications: [...v.specifications.filter((spec) => spec.label || spec.value), ...rows].slice(0, MAX_ASSET_SPECS) }));
    setPasteText("");
    setPasteOpen(false);
  };
  const specSummary = (item: CatalogItem) => (item.specifications || []).slice(0, 3).map((spec) => `${spec.label}: ${spec.value}`).join(" · ");

  const inputClass = "mt-1 w-full border border-slate-300 rounded-lg px-3 py-2 text-sm focus:border-blue-500 focus:ring-1 focus:ring-blue-500 bg-white disabled:bg-slate-100 disabled:text-slate-500";
  const usedCount = items.filter((item) => item.usage.lotCount > 0).length;

  return (
    <div className="grid xl:grid-cols-[340px_minmax(0,1fr)] 2xl:grid-cols-[360px_minmax(0,1fr)] gap-5">
      {(showForm || canCreate) && (
        <form onSubmit={submit} className="bg-white border border-slate-200 rounded-xl shadow-sm p-5 space-y-4 h-fit">
          <div>
            <p className="text-xs font-bold text-blue-600 uppercase">Danh mục mã</p>
            <h2 className="font-bold text-lg text-slate-900 mt-0.5">{editing ? `${specsOnly ? "Thông số mã" : "Sửa mã"} ${editing.code}` : "Tạo mã tài sản / CCDC"}</h2>
            <p className="text-[11px] text-slate-500 mt-1">
              {specsOnly
                ? "Bạn nhập được thông số kỹ thuật và ảnh; tên, nhóm, phòng ban do kế toán sửa."
                : editing
                ? "Đổi tên áp dụng cho mọi đợt, mọi nhà hàng đang dùng mã này. Mã đã có hồ sơ thì không đổi nhóm."
                : "Tạo mã trước, rồi bấm Tạo hồ sơ ở dòng của mã để ghi đợt mua (ngày mua, nguyên giá, số kỳ phân bổ)."}
            </p>
          </div>
          {!showForm ? (
            <button type="button" onClick={startCreate} className="w-full rounded-lg bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 text-sm font-bold inline-flex items-center justify-center gap-2">
              <span className="material-symbols-outlined text-lg">add</span>Thêm mã mới
            </button>
          ) : (
            <>
              <label className="text-xs font-bold text-slate-600 block">
                Mã
                <input
                  className={`${inputClass} font-mono uppercase`}
                  value={form.code}
                  onChange={(e) => setForm((v) => ({ ...v, code: e.target.value.toUpperCase() }))}
                  placeholder="Để trống để hệ thống tự sinh"
                  disabled={Boolean(editing)}
                  maxLength={50}
                />
                {!editing && <span className="mt-1 block text-[11px] font-normal text-slate-500">Tự sinh = 4 ký tự tiền tố nhóm + 3 ký tự phòng ban + 4 số (cần chọn phòng ban).</span>}
              </label>
              <label className="text-xs font-bold text-slate-600 block">
                Tên tài sản / CCDC *
                <input className={inputClass} value={form.name} onChange={(e) => setForm((v) => ({ ...v, name: e.target.value }))} required disabled={specsOnly} />
              </label>
              <label className="text-xs font-bold text-slate-600 block">
                Nhóm *
                <select className={inputClass} value={form.assetGroup} onChange={(e) => setForm((v) => ({ ...v, assetGroup: e.target.value }))} disabled={specsOnly || Boolean(editing && editing.usage.lotCount > 0)} required>
                  <option value="">Chọn nhóm</option>
                  {assetGroups.map((group) => <option key={group.code} value={group.code}>{group.label}</option>)}
                </select>
              </label>
              <label className="text-xs font-bold text-slate-600 block">
                Phòng ban mặc định
                <select className={inputClass} value={form.departmentCode} onChange={(e) => setForm((v) => ({ ...v, departmentCode: e.target.value }))} disabled={specsOnly}>
                  <option value="">Không chọn</option>
                  {departments.map((department) => <option key={department.code} value={department.code}>{department.label}</option>)}
                </select>
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="text-xs font-bold text-slate-600 block">
                  ĐVT
                  <input className={inputClass} value={form.unit} onChange={(e) => setForm((v) => ({ ...v, unit: e.target.value }))} placeholder="cái, bộ..." disabled={specsOnly} />
                </label>
                {editing && (
                  <label className="text-xs font-bold text-slate-600 block">
                    Trạng thái
                    <select className={inputClass} value={form.status} onChange={(e) => setForm((v) => ({ ...v, status: e.target.value }))} disabled={specsOnly}>
                      <option value="ACTIVE">Đang dùng</option>
                      <option value="INACTIVE">Ngưng</option>
                    </select>
                  </label>
                )}
              </div>
              <label className="text-xs font-bold text-slate-600 block">
                Ghi chú
                <textarea className={`${inputClass} h-16 resize-none`} value={form.note} onChange={(e) => setForm((v) => ({ ...v, note: e.target.value }))} disabled={specsOnly} />
              </label>
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-bold text-slate-600">Thông số kỹ thuật</p>
                  <button type="button" onClick={() => setPasteOpen((open) => !open)} className="text-[11px] font-bold text-blue-700 hover:underline">
                    {pasteOpen ? "Đóng dán" : "Dán nhiều dòng"}
                  </button>
                </div>
                {pasteOpen && (
                  <div className="space-y-1.5 rounded-lg border border-blue-200 bg-blue-50/50 p-2">
                    <textarea
                      className={`${inputClass} mt-0 h-24 font-mono text-[11px]`}
                      value={pasteText}
                      onChange={(e) => setPasteText(e.target.value)}
                      placeholder={"Mỗi dòng một thông số, dán từ Excel (2 cột) hoặc gõ Tên: Giá trị\nCông suất: 3000 W\nSức chứa: 50 kg"}
                    />
                    <button type="button" onClick={applyPaste} disabled={!pasteText.trim()} className="rounded-lg bg-blue-600 px-3 py-1.5 text-[11px] font-bold text-white disabled:opacity-50">Thêm vào bảng</button>
                  </div>
                )}
                {form.specifications.map((spec, index) => (
                  <div key={index} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto_auto] items-start gap-1">
                    <input className={`${inputClass} mt-0 px-2 py-1.5 text-xs`} value={spec.label} onChange={(e) => setSpec(index, { label: e.target.value })} placeholder="Tên (vd. Công suất)" maxLength={120} />
                    <input className={`${inputClass} mt-0 px-2 py-1.5 text-xs`} value={spec.value} onChange={(e) => setSpec(index, { value: e.target.value })} placeholder="Giá trị (vd. 3000 W)" maxLength={500} />
                    <span className="flex shrink-0 flex-col">
                      <button type="button" onClick={() => moveSpec(index, -1)} disabled={index === 0} className="text-slate-400 hover:text-slate-700 disabled:opacity-30" title="Lên"><span className="material-symbols-outlined text-sm leading-none">expand_less</span></button>
                      <button type="button" onClick={() => moveSpec(index, 1)} disabled={index === form.specifications.length - 1} className="text-slate-400 hover:text-slate-700 disabled:opacity-30" title="Xuống"><span className="material-symbols-outlined text-sm leading-none">expand_more</span></button>
                    </span>
                    <button type="button" onClick={() => removeSpec(index)} className="mt-1 shrink-0 text-slate-400 hover:text-rose-600" title="Bỏ dòng"><span className="material-symbols-outlined text-base">close</span></button>
                  </div>
                ))}
                {form.specifications.length < MAX_ASSET_SPECS && (
                  <button type="button" onClick={addSpec} className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 hover:underline">
                    <span className="material-symbols-outlined text-sm">add</span>Thêm dòng thông số
                  </button>
                )}
              </div>
              <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
                {editing ? (
                  <button type="button" onClick={() => setPhotoItem(editing)} className="inline-flex items-center gap-1 font-bold text-blue-700 hover:underline">
                    <span className="material-symbols-outlined text-sm">add_photo_alternate</span>Ảnh của mã ({editing.imageCount || 0})
                  </button>
                ) : (
                  <span>Tạo mã xong, bấm Sửa hoặc nút Ảnh ở dòng của mã để thêm ảnh.</span>
                )}
              </div>
              <div className="flex gap-2">
                <button type="button" onClick={() => { setShowForm(false); setEditing(null); }} className="flex-1 rounded-lg border border-slate-300 px-4 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50">Huỷ</button>
                <button type="submit" disabled={saving} className="flex-1 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white px-4 py-2 text-sm font-bold">
                  {saving ? "Đang lưu..." : editing ? "Lưu" : "Tạo mã"}
                </button>
              </div>
            </>
          )}
          {message && (
            <p className={`text-xs rounded-lg px-3 py-2 border ${message.tone === "ok" ? "bg-emerald-50 border-emerald-200 text-emerald-800" : "bg-rose-50 border-rose-200 text-rose-800"}`}>{message.text}</p>
          )}
        </form>
      )}

      <section className="min-w-0 bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden flex flex-col max-h-[760px]">
        <div className="px-4 py-3 border-b border-slate-200 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="font-bold text-slate-900 text-base">Danh mục mã Tài sản &amp; CCDC</h2>
              <p className="text-xs text-slate-500">{items.length} mã · {usedCount} mã đang có hồ sơ · {items.length - usedCount} mã chưa có hồ sơ</p>
            </div>
            <ExportExcelButton fileName="danh_muc_ma_tai_san_ccdc" sheetName="Danh muc ma" targetId="asset-catalog-table" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
            <input type="search" className="border border-slate-300 rounded-lg px-3 py-2 text-sm" placeholder="Tìm mã, tên, ghi chú..." value={search} onChange={(e) => setSearch(e.target.value)} />
            <select className="border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white" value={groupFilter} onChange={(e) => setGroupFilter(e.target.value)}>
              <option value="ALL">Tất cả nhóm</option>
              {assetGroups.map((group) => <option key={group.code} value={group.code}>{group.label}</option>)}
            </select>
            <select className="border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white" value={usageFilter} onChange={(e) => setUsageFilter(e.target.value)}>
              <option value="ALL">Có / chưa có hồ sơ</option>
              <option value="USED">Đang có hồ sơ</option>
              <option value="UNUSED">Chưa có hồ sơ</option>
            </select>
            <select className="border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="ACTIVE">Đang dùng</option>
              <option value="INACTIVE">Ngưng</option>
              <option value="ALL">Tất cả trạng thái</option>
            </select>
          </div>
        </div>
        <div id="asset-catalog-table" className="overflow-auto flex-1 custom-scrollbar">
          <table className="w-full text-left text-xs min-w-[980px]">
            <thead className="bg-slate-100 text-slate-600 uppercase font-bold border-b border-slate-200 sticky top-0 z-10">
              <tr>
                <th className="px-4 py-3">Mã</th>
                <th className="px-3 py-3">Tên tài sản / CCDC</th>
                <th className="px-3 py-3">Nhóm</th>
                <th className="px-3 py-3">Phòng ban / Team</th>
                <th className="px-3 py-3">ĐVT</th>
                <th className="px-3 py-3 text-right">Số đợt</th>
                <th className="px-3 py-3">Nhà hàng</th>
                <th className="px-3 py-3 text-right">Tổng SL</th>
                <th className="px-3 py-3 text-right">Tổng nguyên giá</th>
                <th className="px-3 py-3 text-center">Trạng thái</th>
                <th className="px-4 py-3 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.length === 0 ? (
                <tr><td colSpan={11} className="px-4 py-12 text-center text-slate-400">{loaded ? "Không có mã nào khớp bộ lọc." : "Đang tải danh mục..."}</td></tr>
              ) : rows.map((item) => (
                <tr key={item.id} className={`hover:bg-slate-50/80 ${editing?.id === item.id ? "bg-blue-50/60" : ""}`}>
                  <td className="px-4 py-2.5 font-mono font-bold text-slate-900"><CopyableText value={item.code} /></td>
                  <td className="px-3 py-2.5">
                    <span className="font-medium text-slate-800">{item.name}</span>
                    {item.note && <p className="text-[11px] text-slate-400">{item.note}</p>}
                    {(item.specifications?.length > 0 || item.imageCount > 0) && (
                      <button type="button" onClick={() => setSpecView(item)} className="mt-0.5 flex max-w-[360px] items-center gap-1 text-left text-[11px] text-blue-700 hover:underline" title="Xem thông số kỹ thuật và ảnh">
                        <span className="material-symbols-outlined text-sm">{item.imageCount ? "photo_library" : "list_alt"}</span>
                        <span className="truncate">
                          {item.specifications?.length ? `${item.specifications.length} thông số${item.imageCount ? ` · ${item.imageCount} ảnh` : ""} — ${specSummary(item)}` : `${item.imageCount} ảnh`}
                        </span>
                      </button>
                    )}
                  </td>
                  <td className="px-3 py-2.5">{groupLabel(item.assetGroup)}</td>
                  <td className="px-3 py-2.5">
                    {usedDepartments(item) || (item.departmentCode ? <span className="text-slate-400" title="Phòng ban mặc định — mã chưa có hồ sơ">{departmentLabel(item.departmentCode)} (mặc định)</span> : "")}
                  </td>
                  <td className="px-3 py-2.5">{item.unit || ""}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{item.usage.lotCount || ""}</td>
                  <td className="px-3 py-2.5">{item.usage.branchCodes.map((code) => storeLabel(code)).join(", ")}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{item.usage.lotCount ? qty(item.usage.quantity) : ""}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{item.usage.lotCount ? money(item.usage.originalCost) : ""}</td>
                  <td className="px-3 py-2.5 text-center">
                    {item.status === "ACTIVE"
                      ? <span className="px-2 py-0.5 rounded text-[11px] font-bold bg-emerald-100 text-emerald-800">Đang dùng</span>
                      : <span className="px-2 py-0.5 rounded text-[11px] font-bold bg-slate-200 text-slate-600">Ngưng</span>}
                  </td>
                  <td className="px-4 py-2.5 text-right whitespace-nowrap">
                    {canCreate && item.status === "ACTIVE" && (
                      <button type="button" onClick={() => onCreateRecord(item)} className="text-[11px] font-bold text-emerald-700 hover:underline mr-3" title="Ghi hồ sơ / đợt mua mới cho mã này">Tạo hồ sơ</button>
                    )}
                    <button type="button" onClick={() => setSpecView(item)} className="text-[11px] font-bold text-blue-700 hover:underline mr-3" title="Xem thông số kỹ thuật và ảnh của mã">Thông số</button>
                    {canEditSpecsOf(item) && (
                      <button type="button" onClick={() => setPhotoItem(item)} className="text-[11px] font-bold text-slate-700 hover:underline mr-3" title="Thêm / xem ảnh của mã">Ảnh{item.imageCount ? ` (${item.imageCount})` : ""}</button>
                    )}
                    {canEdit && <ActionIcon kind="edit" title="Sửa" onClick={() => startEdit(item)} />}
                    {!canEdit && canEditSpecsOf(item) && (
                      <button type="button" onClick={() => startEdit(item)} className="text-[11px] font-bold text-emerald-700 hover:underline mr-3" title="Nhập thông số kỹ thuật cho mã này">Nhập thông số</button>
                    )}
                    {canEdit && canDelete && (
                      <button type="button" onClick={() => startMerge(item)} className="text-[11px] font-bold text-amber-700 hover:underline mr-3" title="Gộp mã này vào một mã khác (mã tạo trùng)">Gộp</button>
                    )}
                    {canDelete && item.usage.lotCount === 0 && (
                      <button type="button" onClick={() => { setDeleteError(null); setDeleting(item); }} className="text-[11px] font-bold text-rose-700 hover:underline">Xoá</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {merging && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl w-full max-w-lg shadow-xl max-h-[90vh] flex flex-col">
            <div className="p-5 border-b border-slate-200 flex items-start gap-3">
              <span className="material-symbols-outlined text-amber-600 text-2xl shrink-0">merge</span>
              <div className="min-w-0">
                <h3 className="font-bold text-slate-900">Gộp mã {merging.code}</h3>
                <p className="text-sm text-slate-500 mt-1">{merging.name} · {usedDepartments(merging) || "chưa có hồ sơ"} · {merging.usage.lotCount} đợt</p>
              </div>
            </div>
            <div className="p-5 space-y-4 overflow-y-auto">
              <div>
                <p className="text-sm font-bold text-slate-700 mb-2">Gộp vào mã (mã giữ lại)</p>
                <SearchableSelect value={mergeTarget} onChange={setMergeTarget} options={mergeOptions} placeholder="Gõ mã hoặc tên để tìm..." />
                {mergeOptions.length === 0 && <p className="text-xs text-slate-500 mt-2">Không có mã nào khác cùng nhóm đang dùng để gộp vào.</p>}
              </div>
              {mergeTargetItem && (
                <ul className="text-xs bg-amber-50 border border-amber-200 text-amber-900 rounded-lg px-3 py-2.5 space-y-1 list-disc pl-6">
                  <li>{merging.usage.lotCount ? `${merging.usage.lotCount} hồ sơ của ${merging.code} thành đợt mới của ${mergeTargetItem.code}, tên đổi thành "${mergeTargetItem.name}".` : `${merging.code} chưa có hồ sơ nào.`}</li>
                  <li>Mỗi đợt giữ nguyên nhà hàng, team, kho, ngày mua, nguyên giá, lịch phân bổ — số liệu không đổi, chỉ đổi mã.</li>
                  <li>Mã công nợ / bút toán ghi tăng đổi theo mã + đợt mới; mã {merging.code} chuyển vào Thùng rác.</li>
                </ul>
              )}
              {mergeError && <p className="text-sm bg-rose-50 border border-rose-200 text-rose-700 rounded-lg px-3 py-2.5">{mergeError}</p>}
            </div>
            <div className="p-5 border-t border-slate-200 flex justify-end gap-2">
              <button type="button" onClick={() => setMerging(null)} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50">Huỷ</button>
              <button type="button" onClick={confirmMerge} disabled={!mergeTarget || mergeBusy} className="rounded-lg bg-amber-600 hover:bg-amber-700 disabled:opacity-60 text-white px-4 py-2 text-sm font-bold">
                {mergeBusy ? "Đang gộp..." : `Gộp vào ${mergeTarget || "..."}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {specView && (
        <AssetSpecSheet code={specView.code} name={specView.name} headers={headers} canEditImages={canEditSpecsOf(specView)} onClose={() => { setSpecView(null); void load(); }} />
      )}
      {photoItem && (
        <PhotoGallery
          entityType="AssetCatalogItem"
          entityId={photoItem.id}
          code={photoItem.code}
          apiBase="/api/assets/catalog/images"
          title={`Ảnh mã ${photoItem.code} - ${photoItem.name}`}
          emptyText="Mã chưa có ảnh"
          canAdd={canEditSpecsOf(photoItem)}
          canDelete={canEditSpecsOf(photoItem)}
          onClose={() => setPhotoItem(null)}
          onChanged={() => void load()}
        />
      )}

      <ConfirmDeleteDialog
        open={Boolean(deleting)}
        title={`Xoá mã ${deleting?.code || ""}?`}
        description={deleting ? `${deleting.name}. Mã chưa có hồ sơ nào; xoá xong vẫn khôi phục được ở Thùng rác.` : undefined}
        submitting={deleteBusy}
        error={deleteError}
        onCancel={() => { setDeleting(null); setDeleteError(null); }}
        onConfirm={confirmDelete}
      />
    </div>
  );
}
