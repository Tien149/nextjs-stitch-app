/**
 * Phạm vi cửa hàng: chỉ "Tất cả cửa hàng" (ALL) mới thấy hết; phân tới đâu thấy tới đó; chưa phân = không
 * thấy gì (khách 30/12/2026, Head Chef thấy định lượng nhà hàng khác).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { branchInScope, branchInScopeOrShared, branchScopeOf, hasAllBranches, masterBranchWhere, NO_BRANCH, normalizeBranchCodes } from "../lib/branch-scope.ts";
import { assertBranchAccess, branchFilterForSession, getAllowedBranches, requestedBranch } from "../lib/accounting.ts";
import { hasFullBranchAccess, visibleStoreOptions } from "../lib/branch-labels.ts";
import { legacyBranchScope } from "../lib/legacy-books.ts";

const as = (...allowedBranches) => ({ id: "u", name: "Bếp trưởng", role: "Head Chef", branch: "", email: "", loginAt: "", allowedBranches });
const [all, one, two, none] = [as("ALL"), as("NME"), as("NME", "ASA"), as()];

test("phạm vi: ALL = null, còn lại đúng danh sách được phân, trống = không cửa hàng nào", () => {
  assert.equal(branchScopeOf(all), null);
  assert.deepEqual(branchScopeOf(as("nme ", "ASA")), ["NME", "ASA"]);
  assert.deepEqual(branchScopeOf(none), []);
  assert.deepEqual(branchScopeOf(null), []);
  assert.deepEqual([all, one, two, none].map(hasAllBranches), [true, false, false, false]);
  assert.deepEqual(getAllowedBranches(all), ["ALL"]);
});

test("định lượng / bảng giá: thấy bản của mình và bản dùng chung, không thấy của cửa hàng khác", () => {
  const visible = (user) => ["NME", "ASA", null, "ALL"].filter((code) => branchInScopeOrShared(user, code));
  assert.deepEqual(visible(one), ["NME", null, "ALL"]);
  assert.deepEqual(visible(two), ["NME", "ASA", null, "ALL"]);
  assert.deepEqual(visible(none), [null, "ALL"]);
  assert.equal(branchInScope(one, "ASA", "NME"), true);
  assert.equal(branchInScope(one, "ASA", null), false);
});

test("requestedBranch / branchFilterForSession không bao giờ trả ALL cho tài khoản giới hạn", () => {
  for (const wanted of ["ALL", "", "KHAC"]) {
    assert.equal(requestedBranch(one, wanted), "NME");
    assert.equal(requestedBranch(two, wanted), "NME");
    assert.equal(requestedBranch(none, wanted), NO_BRANCH);
  }
  assert.equal(requestedBranch(all, ""), "ALL");
  assert.deepEqual(branchFilterForSession(all), {});
  assert.deepEqual(branchFilterForSession(two, "ALL"), { branchCode: { in: ["NME", "ASA"] } });
  assert.deepEqual(branchFilterForSession(one, "ASA"), { branchCode: "NME" });
  assert.deepEqual(branchFilterForSession(none), { branchCode: NO_BRANCH });
});

test("assertBranchAccess chặn cửa hàng khác, chặn ALL và chặn tài khoản chưa phân", () => {
  assertBranchAccess(all, "ASA");
  assertBranchAccess(one, "nme");
  assertBranchAccess(one, "");
  assert.throws(() => assertBranchAccess(one, "ASA"), /BUSINESS|ngoài cửa hàng/);
  assert.throws(() => assertBranchAccess(two, "ALL"));
  assert.throws(() => assertBranchAccess(none, "NME"));
  assert.throws(() => assertBranchAccess(none, ""));
});

test("giao diện và sổ cũ: trống không còn là tất cả", () => {
  assert.equal(hasFullBranchAccess(none), false);
  assert.equal(hasFullBranchAccess(all), true);
  assert.deepEqual(visibleStoreOptions(none), []);
  assert.deepEqual(legacyBranchScope([]), []);
  assert.equal(legacyBranchScope(["ALL"]), null);
  assert.deepEqual(masterBranchWhere(all), {});
});

test("Phân quyền: có ALL thì chỉ lưu ALL, trống thì trả mảng rỗng để báo lỗi", () => {
  assert.deepEqual(normalizeBranchCodes(["nme", "NME", " asa"]), ["NME", "ASA"]);
  assert.deepEqual(normalizeBranchCodes(["NME", "ALL"]), ["ALL"]);
  assert.deepEqual(normalizeBranchCodes([""]), []);
  assert.deepEqual(normalizeBranchCodes(undefined), []);
});
