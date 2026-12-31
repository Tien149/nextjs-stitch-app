/**
 * Áp dụng luật "combo rã theo món con, cost về combo" cho các lần rã ĐÃ chạy, chỉ sửa phần combo
 * (lib/combo-adjust.ts), rồi "Tính giá vốn tháng" từ --from tới --to (kèm ghi sổ lại giá vốn).
 *
 *   npm run combo:apply -- --from 2026-08                      (chạy thử: in thay đổi rồi huỷ)
 *   npm run combo:apply -- --from 2026-08 --to 2026-12 --apply (ghi thật — sao lưu trước)
 */
import { prisma } from "../lib/prisma.ts";
import { isPeriodLocked } from "../lib/phase3.ts";
import { adjustComboRun, planComboTags } from "../lib/combo-adjust.ts";
import { applyMonthlyCost } from "../lib/inventory-monthly-cost-db.ts";

const args = process.argv.slice(2);
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] || "" : "");
const apply = args.includes("--apply");
const from = value("--from");
const to = value("--to");
const isPeriod = (text) => /^\d{4}-\d{2}$/.test(text);
if (!isPeriod(from) || (to && !isPeriod(to)) || (apply && !to)) {
  console.log("Cách dùng: npm run combo:apply -- --from 2026-08 [--to 2026-12 --apply]");
  process.exit(1);
}
const actor = "script apply-combo-children";
const ROLLBACK = new Error("DRY_RUN_ROLLBACK");
const started = Date.now();
const log = (text) => console.log(`[${Math.round((Date.now() - started) / 1000)}s] ${text}`);
const day = (date) => date.toISOString().slice(0, 10);

try {
  try {
    await prisma.$transaction(async (tx) => {
      const tags = await planComboTags(tx, new Date(`${from}-01T00:00:00.000Z`));
      const summary = new Map();
      for (const tag of tags) {
        if (await isPeriodLocked(tag.saleDate, tag.branchCode)) throw new Error(`${day(tag.saleDate)} ${tag.branchCode} nằm trong kỳ đã khoá sổ — mở kỳ trước.`);
        if (!tag.run) console.log(`!! ${day(tag.saleDate)} ${tag.branchCode} ${tag.productCode}: ngày này chưa có lần rã — để chờ rã.`);
        await tx.revenueImportRow.update({ where: { id: tag.id }, data: { comboCode: tag.comboCode, note: tag.note, inventoryStatus: tag.run ? `POSTED:${tag.run}` : "PENDING" } });
        const key = `${day(tag.saleDate).slice(0, 7)} ${tag.branchCode} ${tag.comboCode || tag.productCode}`;
        const entry = summary.get(key) || { combos: 0, children: 0, revived: 0 };
        if (tag.child) entry.children += tag.quantity;
        else { entry.combos += tag.quantity; if (tag.revived) entry.revived += tag.quantity; }
        summary.set(key, entry);
      }
      log(`Gắn mã combo cho ${tags.length} dòng`);
      for (const [key, entry] of [...summary].sort()) console.log(`  ${key}: ${entry.combos} combo, ${entry.children} phần món con${entry.revived ? ` · ${entry.revived} combo trước đây CHƯA trừ kho` : ""}`);
      const runs = new Map(tags.filter((tag) => tag.run).map((tag) => [tag.run, tag.branchCode]));
      for (const [runCode, branchCode] of [...runs].sort()) {
        const changes = await adjustComboRun(tx, { runCode, branchCode, actor });
        log(`${runCode} · ${branchCode}: ${changes.length} dòng số lượng đổi`);
        await tx.auditLog.create({ data: { module: "/inventory", action: "ADJUST_COMBO_CHILDREN", entityType: "InventoryTransaction", entityCode: runCode, branchCode, actorName: actor, metadataJson: JSON.stringify({ changes }) } });
      }
      if (!apply) throw ROLLBACK;
    }, { timeout: 10 * 60 * 1000, maxWait: 60 * 1000 });
  } catch (error) {
    if (error !== ROLLBACK) throw error;
  }
  if (apply) {
    log("Đã ghi phần combo, đang tính giá vốn tháng…");
    const outcome = await applyMonthlyCost(from, actor, to);
    log(`Tính giá vốn ${outcome.report.fromPeriod}..${outcome.report.toPeriod}: ${outcome.report.changedLines} dòng đổi giá`);
    for (const row of outcome.reposted) if (row.status !== "POSTED") console.log(`!! Giá vốn ${row.period} ${row.branchCode}: ${row.status} ${row.error || ""}`);
  }
  log(apply ? "ĐÃ GHI" : "CHẠY THỬ — đã huỷ, chưa ghi gì");
} finally {
  await prisma.$disconnect();
}
