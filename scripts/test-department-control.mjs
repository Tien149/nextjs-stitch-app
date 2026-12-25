import assert from "node:assert/strict";
import test from "node:test";
import { defaultRatio, allocationRatioAt, classifyExpense, controlOfDepartment, controlOfItem, splitAmount } from "../lib/department-control.ts";

const item = (name, extra = {}) => ({ code: "X", name, ...extra });

test("tự nhận bộ phận và nhóm theo tên hạng mục", () => {
  const cases = [
    ["CP Gas", "KIT", "A"], ["Chi phí than", "KIT", "A"], ["CP test món", "KIT", "A"], ["Công cụ dụng cụ Bếp", "KIT", "A"],
    ["Đá lạnh, CO2", "BAR", "A"], ["Công cụ dụng cụ Bar", "BAR", "A"],
    ["CP trang trí bán hàng", "FOH", "A"], ["CP giặt ủi", "FOH", "A"], ["Đồng phục FOH", "FOH", "A"],
    ["CPCĐ - Thuê mặt bằng", "CHUNG", "B"], ["Tiền điện", "CHUNG", "B"], ["Tiền nước", "CHUNG", "B"], ["Cơm nhân viên", "CHUNG", "B"],
    ["Marketing", "CHUNG", "C"], ["Cước điện thoại, internet", "CHUNG", "C"], ["Thuê phần mềm", "CHUNG", "C"],
    ["CP Điện thoại", "CHUNG", "C"], ["CPBD - CP Điện", "CHUNG", "B"], ["CP nước uống khách", "CHUNG", "C"], ["Nước uống cho khách", "CHUNG", "C"], ["Lương Bảo Trì & Sửa Chữa", "CHUNG", "C"], ["Chi phí tham quan", "CHUNG", "C"],
    ["Sửa chữa điện máy", "CHUNG", "C"],
  ];
  for (const [name, department, group] of cases) {
    assert.deepEqual(controlOfItem(item(name)), { department, group, source: "auto" }, name);
  }
});

test("khai báo của khách thắng phần tự nhận; khai B thì không giữ bộ phận riêng", () => {
  assert.deepEqual(controlOfItem(item("CP Gas", { controlDepartment: "BAR", controlGroup: "A" })), { department: "BAR", group: "A", source: "declared" });
  assert.deepEqual(controlOfItem(item("CP Gas", { controlDepartment: "KIT", controlGroup: "B" })), { department: "CHUNG", group: "B", source: "declared" });
  assert.deepEqual(controlOfItem(item("CP Gas", { controlDepartment: "CHUNG", controlGroup: "A" })), { department: "CHUNG", group: "C", source: "declared" });
});

test("phòng ban quy về bốn bộ phận; mơ hồ hoặc văn phòng là Chung", () => {
  assert.equal(controlOfDepartment({ code: "KIT", name: "01. Team Bếp" }), "KIT");
  assert.equal(controlOfDepartment({ code: "BEP", name: "Bộ phận Bếp" }), "KIT");
  assert.equal(controlOfDepartment({ code: "BAR", name: "Team Bar" }), "BAR");
  assert.equal(controlOfDepartment({ code: "FOH", name: "FOH" }), "FOH");
  assert.equal(controlOfDepartment({ code: "MKT", name: "BD & Marketing" }), "CHUNG");
  assert.equal(controlOfDepartment({ code: "OPS", name: "Bar và FOH" }), "CHUNG");
});

test("chọn dòng báo cáo: bộ phận trên phiếu thắng hạng mục, nhóm B chỉ chia khi để Chung", () => {
  const gas = controlOfItem(item("CP Gas"));
  const power = controlOfItem(item("Tiền điện"));
  assert.deepEqual(classifyExpense("otherOpex", null, gas), { section: "direct", department: "KIT" });
  assert.deepEqual(classifyExpense("otherOpex", "BAR", gas), { section: "direct", department: "BAR" });
  assert.deepEqual(classifyExpense("otherOpex", "CHUNG", gas), { section: "common", department: "CHUNG" });
  assert.deepEqual(classifyExpense("otherOpex", null, power), { section: "allocated", department: null });
  assert.deepEqual(classifyExpense("otherOpex", "CHUNG", power), { section: "allocated", department: null });
  assert.deepEqual(classifyExpense("otherOpex", "KIT", power), { section: "direct", department: "KIT" });
  assert.deepEqual(classifyExpense("payroll", "FOH", power), { section: "payroll", department: "FOH" });
  assert.deepEqual(classifyExpense("payroll", "CHUNG", gas), { section: "common", department: "CHUNG" });
  assert.deepEqual(classifyExpense("cogs", null, controlOfItem(item("Giá vốn"))), { section: "cogs", department: "CHUNG" });
  assert.deepEqual(classifyExpense("capex", null, controlOfItem(item("Thuê mặt bằng ban đầu"))), { section: "capex", department: "CHUNG" });
  assert.deepEqual(classifyExpense("otherIncome", null, power), { section: "otherIncome", department: "CHUNG" });
});

test("chia tiền không mất đồng nào, kể cả số âm và số lẻ", () => {
  for (const amount of [100, 101, -101, 1, 0, 47_021_701, 1234.56]) {
    const parts = splitAmount(amount, { KIT: 0.3, BAR: 0.2, FOH: 0.5 });
    assert.ok(Math.abs(parts.KIT + parts.BAR + parts.FOH - amount) < 1e-6, String(amount));
  }
  assert.deepEqual(splitAmount(101, { KIT: 0.3, BAR: 0.2, FOH: 0.5 }), { KIT: 30, BAR: 20, FOH: 51 });
});

test("tỷ lệ: kế thừa lần khai gần nhất, tháng trước lần khai đầu dùng lần đầu, chưa khai dùng mặc định", () => {
  const rows = [
    { period: "2026-09", branchCode: "NME", departmentCode: "KIT", metric: "alloc:DIEN", ratio: 0.6 },
    { period: "2026-09", branchCode: "NME", departmentCode: "BAR", metric: "alloc:DIEN", ratio: 0.1 },
    { period: "2026-09", branchCode: "NME", departmentCode: "FOH", metric: "alloc:DIEN", ratio: 0.3 },
    { period: "2026-11", branchCode: "NME", departmentCode: "KIT", metric: "alloc:DIEN", ratio: 1 },
    { period: "2026-11", branchCode: "NME", departmentCode: "BAR", metric: "alloc:DIEN", ratio: 0 },
    { period: "2026-11", branchCode: "NME", departmentCode: "FOH", metric: "alloc:DIEN", ratio: 0 },
    { period: "2026-09", branchCode: "NME", departmentCode: "KIT", metric: "payroll", ratio: 0.128 },
  ];
  const at = (period, branchCode = "NME") => allocationRatioAt(rows, { period, branchCode, item: item("Tiền điện", { code: "DIEN" }) });
  assert.deepEqual(at("2026-10"), { ratio: { KIT: 0.6, BAR: 0.1, FOH: 0.3 }, period: "2026-09" });
  assert.deepEqual(at("2026-12").ratio, { KIT: 1, BAR: 0, FOH: 0 });
  assert.equal(at("2026-08").period, "2026-09");
  assert.deepEqual(at("2026-10", "ASA"), { ratio: { KIT: 0.5, BAR: 0.2, FOH: 0.3 }, period: null });
  for (const name of ["Thuê mặt bằng", "Tiền điện", "Tiền nước", "Cơm nhân viên", "Khoản lạ"]) {
    const r = defaultRatio(name);
    assert.ok(Math.abs(r.KIT + r.BAR + r.FOH - 1) < 1e-9, name);
  }
});

test("than đốt là của Bếp, thân thiết / thân thể thì không", () => {
  const of = (name) => controlOfItem({ code: "X", name }).department;
  assert.equal(of("CP Than"), "KIT");
  assert.equal(of("Than hoa nướng"), "KIT");
  assert.equal(of("CP Chăm sóc khách hàng thân thiết"), "CHUNG");
  assert.equal(of("Bảo hiểm thân thể".normalize("NFD")), "CHUNG");
});
