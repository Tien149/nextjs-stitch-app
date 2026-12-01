"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Chỉ báo "đang xử lý" dùng chung cho MỌI màn (khách 01/12/2026: bấm Rã BOM, Ghi sổ, Duyệt… xong
 * không thấy gì xảy ra nên tưởng hệ thống không chạy). Bắt ở tầng fetch như SessionExpiryGuard: mọi
 * lệnh GHI (POST/PUT/PATCH/DELETE) tới /api của chính trang, chạy quá DELAY_MS thì hiện
 *   - thanh chạy mảnh trên đầu trang (tiến dần tới ~90% rồi đứng, xong thì đầy và tắt);
 *   - khung nhỏ "Đang xử lý… 12 giây", sau LONG_MS nhắc đừng đóng trang;
 *   - xong: "Đã xong · 34 giây" (hoặc "Có lỗi" nếu máy chủ trả lỗi) vài giây rồi tắt.
 * Đang có lệnh ghi chạy mà đóng / tải lại trang thì trình duyệt hỏi lại. Không có % thật — máy chủ
 * chưa báo tiến độ; chỉ cho biết đang chạy và đã bao lâu.
 *
 * Bỏ qua: chuông thông báo, đăng nhập/đổi mật khẩu, và request gắn header `x-no-activity`.
 */

const DELAY_MS = 500;
/** Lệnh nối tiếp nhau trong khoảng này (duyệt lần lượt từng phiếu, lưu rồi tải lại…) tính chung một lượt. */
const GRACE_MS = 400;
const LONG_MS = 20_000;
const DONE_SHOW_MS = 2_500;
const ERROR_SHOW_MS = 5_000;
/** Lệnh xong dưới mức này thì không hiện "Đã xong" — kết quả đã thấy ngay trên màn. */
const DONE_MIN_MS = 2_000;
const IGNORED_PATHS = ["/api/notifications", "/api/auth/"];
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

type Finished = { ok: boolean; elapsed: number };

function trackedRequest(input: RequestInfo | URL, init?: RequestInit) {
  const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (!WRITE_METHODS.has(method)) return null;
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  let url: URL;
  try {
    url = new URL(raw, window.location.href);
  } catch {
    return null;
  }
  if (url.origin !== window.location.origin || !url.pathname.startsWith("/api/")) return null;
  if (IGNORED_PATHS.some((path) => url.pathname.startsWith(path))) return null;
  const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
  if (headers.has("x-no-activity")) return null;
  return { upload: typeof FormData !== "undefined" && init?.body instanceof FormData };
}

const seconds = (ms: number) => {
  const total = Math.max(1, Math.round(ms / 1000));
  return total < 60 ? `${total} giây` : `${Math.floor(total / 60)} phút ${String(total % 60).padStart(2, "0")} giây`;
};

export default function GlobalActivityIndicator() {
  /** Số lệnh ghi đang chạy, lệnh có file, và lúc lệnh đầu tiên của cụm bắt đầu. */
  const [running, setRunning] = useState({ count: 0, uploads: 0, since: 0 });
  const [visible, setVisible] = useState(false);
  const [now, setNow] = useState(0);
  const [finished, setFinished] = useState<Finished | null>(null);
  const anyFailedRef = useRef(false);
  const lastEndRef = useRef(0);

  useEffect(() => {
    const originalFetch = window.fetch;
    const patchedFetch: typeof window.fetch = async (input, init) => {
      const tracked = trackedRequest(input, init);
      if (!tracked) return originalFetch(input, init);
      setRunning((current) => ({
        count: current.count + 1,
        uploads: current.uploads + (tracked.upload ? 1 : 0),
        since: current.count > 0 || (current.since && Date.now() - lastEndRef.current < GRACE_MS) ? current.since : Date.now(),
      }));
      let ok = false;
      try {
        const response = await originalFetch(input, init);
        // 409 = máy chủ hỏi xác nhận (sửa BOM đã rã, khoá kỳ lệch…) — không phải lỗi.
        ok = response.ok || response.status === 409;
        return response;
      } finally {
        if (!ok) anyFailedRef.current = true;
        lastEndRef.current = Date.now();
        setRunning((current) => ({
          count: Math.max(0, current.count - 1),
          uploads: Math.max(0, current.uploads - (tracked.upload ? 1 : 0)),
          since: current.since,
        }));
      }
    };
    window.fetch = patchedFetch;
    return () => {
      if (window.fetch === patchedFetch) window.fetch = originalFetch;
    };
  }, []);

  // Bắt đầu cụm: chờ DELAY_MS mới hiện (lệnh nhanh không làm nháy màn). Hết cụm: báo kết quả.
  useEffect(() => {
    if (running.count > 0) {
      const timer = window.setTimeout(() => {
        setFinished(null);
        setVisible(true);
      }, Math.max(0, DELAY_MS - (Date.now() - running.since)));
      return () => window.clearTimeout(timer);
    }
    if (!running.since) return;
    const since = running.since;
    const timers: number[] = [];
    // Chờ GRACE_MS: có lệnh mới nối tiếp thì effect này bị huỷ, cụm chạy tiếp với đồng hồ cũ.
    timers.push(window.setTimeout(() => {
      const elapsed = lastEndRef.current - since;
      const failed = anyFailedRef.current;
      anyFailedRef.current = false;
      setVisible(false);
      // Lệnh xong trước khi kịp hiện thanh chạy thì thôi — kết quả / lỗi đã hiện ngay trên màn.
      setFinished(elapsed >= DELAY_MS && (failed || elapsed >= DONE_MIN_MS) ? { ok: !failed, elapsed } : null);
      timers.push(window.setTimeout(() => setFinished(null), failed ? ERROR_SHOW_MS : DONE_SHOW_MS));
    }, GRACE_MS));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [running.count, running.since]);

  // Đồng hồ đếm giây khi đang hiện.
  useEffect(() => {
    if (!visible) return;
    const tick = () => setNow(Date.now());
    const first = window.setTimeout(tick, 0);
    const timer = window.setInterval(tick, 500);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [visible]);

  // Đang ghi mà đóng / tải lại trang: hỏi lại.
  useEffect(() => {
    if (running.count === 0) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [running.count]);

  const elapsed = visible && now ? Math.max(0, now - running.since) : 0;
  // Tiến dần tới 90% (nửa đường sau ~6 giây) — không phải % thật.
  const fill = visible ? 8 + 82 * (1 - Math.exp(-elapsed / 9_000)) : finished ? 100 : 0;
  const label = running.uploads > 0 ? "Đang tải file lên & xử lý" : "Đang xử lý";

  return (
    <>
      <div
        aria-hidden
        className={`pointer-events-none fixed inset-x-0 top-0 z-[90] h-1 transition-opacity duration-500 ${visible ? "opacity-100" : "opacity-0"}`}
      >
        <div
          className={`h-full ${finished && !finished.ok ? "bg-rose-500" : "bg-blue-600"} shadow-[0_0_8px_rgba(37,99,235,0.6)] transition-[width] duration-500 ease-out`}
          style={{ width: `${fill}%` }}
        />
      </div>
      {(visible || finished) && (
        <div role="status" aria-live="polite" className="pointer-events-none fixed inset-x-0 top-3 z-[90] flex justify-center px-4">
          <div
            className={`flex max-w-md items-start gap-2 rounded-full border px-4 py-2 text-sm font-bold shadow-lg ${
              visible
                ? "border-blue-200 bg-white text-slate-800"
                : finished?.ok
                  ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                  : "border-rose-200 bg-rose-50 text-rose-800"
            }`}
          >
            <span className={`material-symbols-outlined text-lg leading-5 ${visible ? "animate-spin text-blue-600" : ""}`}>
              {visible ? "progress_activity" : finished?.ok ? "check_circle" : "error"}
            </span>
            <span>
              {visible ? (
                <>
                  {label}… <span className="tabular-nums font-medium text-slate-500">{seconds(elapsed)}</span>
                  {running.count > 1 && <span className="font-medium text-slate-500"> · {running.count} thao tác</span>}
                  {elapsed >= LONG_MS && <small className="block font-medium text-amber-700">Việc lớn có thể mất vài phút — đừng đóng hay tải lại trang.</small>}
                </>
              ) : finished?.ok ? (
                <>Đã xong <span className="font-medium">· {seconds(finished.elapsed)}</span></>
              ) : (
                <>Có lỗi — xem thông báo trên màn hình</>
              )}
            </span>
          </div>
        </div>
      )}
    </>
  );
}
