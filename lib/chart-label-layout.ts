/**
 * Xếp nhãn số của các đường trên CÙNG một mốc (một tháng) để không đè nhau (khách 30/12/2026).
 *
 * Các điểm gần nhau gom thành cụm: nửa trên in chồng lên phía trên cụm, nửa dưới in xuống phía
 * dưới, giữ đúng thứ tự cao thấp. Hai cụm chạm nhau thì gộp lại rồi xếp chung. Toạ độ theo pixel
 * của SVG: y nhỏ là ở trên.
 */
export type ChartLabelPoint = { key: string; y: number };
export type ChartLabelBounds = { top: number; bottom: number };

/** Chiều cao dành cho một dòng nhãn (chữ 10px). */
export const CHART_LABEL_HEIGHT = 12;
/** Khoảng từ tâm điểm tới mép nhãn gần nhất — chừa chấm tròn bán kính 3,5. */
export const CHART_LABEL_GAP = 5;

type Cluster = { points: ChartLabelPoint[]; above: number; top: number; bottom: number };

function buildCluster(points: ChartLabelPoint[], bounds: ChartLabelBounds): Cluster {
  const first = points[0].y;
  const last = points[points.length - 1].y;
  const roomAbove = Math.max(0, Math.floor((first - CHART_LABEL_GAP - bounds.top) / CHART_LABEL_HEIGHT));
  const roomBelow = Math.max(0, Math.floor((bounds.bottom - last - CHART_LABEL_GAP) / CHART_LABEL_HEIGHT));
  let above = Math.ceil(points.length / 2);
  // Sát mép trên / mép dưới vùng vẽ thì dồn nhãn sang phía còn chỗ.
  if (above > roomAbove) above = Math.max(roomAbove, points.length - roomBelow);
  else if (points.length - above > roomBelow) above = Math.min(roomAbove, points.length - roomBelow);
  above = Math.min(points.length, Math.max(0, above));
  const below = points.length - above;
  return {
    points,
    above,
    top: first - (above > 0 ? CHART_LABEL_GAP + above * CHART_LABEL_HEIGHT : CHART_LABEL_GAP),
    bottom: last + (below > 0 ? CHART_LABEL_GAP + below * CHART_LABEL_HEIGHT : CHART_LABEL_GAP),
  };
}

/** Trả về y TÂM của nhãn theo từng khoá. */
export function layoutChartLabels(points: ChartLabelPoint[], bounds: ChartLabelBounds): Map<string, number> {
  const sorted = points.filter((point) => Number.isFinite(point.y)).sort((a, b) => a.y - b.y);
  const clusters: Cluster[] = [];
  for (const point of sorted) {
    let current = buildCluster([point], bounds);
    while (clusters.length > 0 && clusters[clusters.length - 1].bottom > current.top) {
      current = buildCluster([...clusters.pop()!.points, ...current.points], bounds);
    }
    clusters.push(current);
  }
  const result = new Map<string, number>();
  for (const { points: members, above } of clusters) {
    const first = members[0].y;
    const last = members[members.length - 1].y;
    members.forEach((point, index) => {
      const y = index < above
        ? first - CHART_LABEL_GAP - (above - index - 0.5) * CHART_LABEL_HEIGHT
        : last + CHART_LABEL_GAP + (index - above + 0.5) * CHART_LABEL_HEIGHT;
      result.set(point.key, y);
    });
  }
  return result;
}
