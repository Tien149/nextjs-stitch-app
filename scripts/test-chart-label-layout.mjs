/**
 * Nhãn số trên chart đường không đè nhau (khách 30/12/2026).
 *
 * Chạy: node --experimental-strip-types --no-warnings --import ./scripts/register-alias.mjs --test scripts/test-chart-label-layout.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { CHART_LABEL_HEIGHT, layoutChartLabels } from "../lib/chart-label-layout.ts";

const bounds = { top: 0, bottom: 280 };
// Trục như ảnh khách gửi: 4,5 tỷ ở đỉnh, -1,5 tỷ ở đáy.
const toY = (value) => 20 + ((4.5 - value) / 6) * 230;

function check(values, box = bounds) {
  const points = values.map((value, index) => ({ key: String(index), y: toY(value) }));
  const placed = layoutChartLabels(points, box);
  assert.equal(placed.size, points.length);
  const ys = [...placed.values()].sort((a, b) => a - b);
  for (let i = 1; i < ys.length; i += 1) assert.ok(ys[i] - ys[i - 1] >= CHART_LABEL_HEIGHT - 1e-9, `đè nhau: ${values}`);
  for (const y of ys) for (const point of points) assert.ok(Math.abs(y - point.y) >= CHART_LABEL_HEIGHT / 2 + 3.5, `nhãn che chấm: ${values}`);
  for (const y of ys) assert.ok(y - CHART_LABEL_HEIGHT / 2 >= box.top - 1e-9 && y + CHART_LABEL_HEIGHT / 2 <= box.bottom + 1e-9, `ra ngoài khung: ${values}`);
  return placed;
}

test("12 tháng như ảnh khách gửi", () => {
  const months = [
    [4.02, 3.43, 0.611, 0.722], [2.65, 2.77, -0.095, 0.015], [3.53, 3.26, 0.305, 0.414], [3.38, 3.18, 0.237, 0.35],
    [3.54, 3.28, 0.291, 0.401], [3.52, 3.24, 0.307, 0.418], [3.84, 3.42, 0.456, 0.573], [3.67, 3.34, 0.394, 0.515],
    [3.36, 3.13, 0.293, 0.415], [3.61, 3.3, 0.361, 0.484], [3.5, 3.31, 0.262, 0.383], [3.76, 0.939, 2.82, 2.82],
  ];
  for (const month of months) check(month);
});

test("hai điểm gần nhau: điểm cao in trên, điểm thấp in dưới", () => {
  const placed = check([3.5, 3.3]);
  assert.ok(placed.get("0") < toY(3.5));
  assert.ok(placed.get("1") > toY(3.3));
});

test("điểm đứng riêng vẫn in phía trên như cũ", () => {
  assert.ok(check([4, 1]).get("1") < toY(1));
});

test("bốn điểm trùng nhau vẫn tách đủ bốn nhãn", () => { check([2, 2, 2, 2]); });

test("sát mép trên / mép dưới thì dồn về phía còn chỗ", () => {
  check([4.5, 4.45], { top: 14, bottom: 280 });
  check([-1.45, -1.5], { top: 0, bottom: 251 });
});

test("tháng chưa có số thì không có nhãn", () => {
  assert.equal(layoutChartLabels([{ key: "a", y: Number.NaN }], bounds).size, 0);
});
