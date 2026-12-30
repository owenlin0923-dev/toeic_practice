/**
 * 多益隨身練 Service Worker (v4)
 * - SHELL_CACHE：快取 PWA 外殼（index.html / manifest / icons），更新版本時只清舊外殼
 * - DATA_CACHE：獨立保存唯讀共享字庫 data/library.json（network-first，離線自動退回快取）
 * - AUDIO_CACHE：獨立保存 edge-tts MP3（升級介面不遺失離線音檔）
 * - 支援 iOS Safari HTML5 <audio> 必須的 HTTP 206 Range 回應切片
 * - 絕不快取 script.google.com 等跨網域 API 呼叫
 */
const SHELL_CACHE = "toeic-pwa-shell-v4";
const DATA_CACHE = "toeic-pwa-data-v1";
const AUDIO_CACHE = "toeic-pwa-audio-v1";
const APP_SHELL = [
  "./",
  "./index.html",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((k) => k !== SHELL_CACHE && k !== DATA_CACHE && k !== AUDIO_CACHE)
          .map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

async function buildRangeResponse(fullResponse, rangeHeader) {
  const buf = await fullResponse.arrayBuffer();
  const total = buf.byteLength;
  const m = /bytes=(\d*)-(\d*)/i.exec(rangeHeader || "");
  if (!m) {
    return new Response(buf, {
      status: 200,
      headers: {
        "Content-Type": fullResponse.headers.get("Content-Type") || "audio/mpeg",
        "Content-Length": String(total),
        "Accept-Ranges": "bytes"
      }
    });
  }

  let start = m[1] === "" ? 0 : parseInt(m[1], 10);
  let end = m[2] === "" ? total - 1 : parseInt(m[2], 10);
  if (m[1] === "" && m[2] !== "") {
    // suffix-byte-range-spec: bytes=-N
    const suffix = parseInt(m[2], 10);
    start = Math.max(0, total - suffix);
    end = total - 1;
  }
  if (isNaN(start) || isNaN(end) || start > end || start >= total) {
    return new Response(null, {
      status: 416,
      headers: { "Content-Range": "bytes */" + total }
    });
  }
  end = Math.min(end, total - 1);
  const sliced = buf.slice(start, end + 1);
  return new Response(sliced, {
    status: 206,
    statusText: "Partial Content",
    headers: {
      "Content-Type": fullResponse.headers.get("Content-Type") || "audio/mpeg",
      "Content-Range": "bytes " + start + "-" + end + "/" + total,
      "Content-Length": String(sliced.byteLength),
      "Accept-Ranges": "bytes"
    }
  });
}

async function handleAudioRequest(request) {
  const cache = await caches.open(AUDIO_CACHE);
  const cacheKey = new Request(request.url, { method: "GET" });
  const rangeHeader = request.headers.get("range");

  let fullRes = await cache.match(cacheKey);
  if (!fullRes) {
    try {
      // 主動發送不含 Range 的 GET，確保快取到完整 200 OK MP3 供後續 206 切片
      const netRes = await fetch(cacheKey);
      if (netRes && netRes.ok && netRes.status === 200) {
        await cache.put(cacheKey, netRes.clone());
        fullRes = netRes;
      } else {
        return netRes;
      }
    } catch (err) {
      return Response.error();
    }
  }

  if (rangeHeader) {
    return buildRangeResponse(fullRes, rangeHeader);
  }
  return fullRes;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 唯讀共享字庫採 network-first，確保新增單字／文法後重新開啟就能抓到新版，離線時自動退回快取
  if (url.pathname.endsWith("/data/library.json")) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(DATA_CACHE).then((cache) => cache.put(url.origin + url.pathname, copy));
          }
          return res;
        })
        .catch(() => caches.match(url.origin + url.pathname))
    );
    return;
  }

  // 音檔索引檔採 network-first，確保新上傳的 audio/manifest.json 即時生效
  if (url.pathname.endsWith("/audio/manifest.json")) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(AUDIO_CACHE).then((cache) => cache.put(url.origin + url.pathname, copy));
          }
          return res;
        })
        .catch(() => caches.match(url.origin + url.pathname))
    );
    return;
  }

  // edge-tts 獨立小 MP3 採 cache-first（以 ?v=<hash> 區分版本）並支援 iOS Safari Range 206
  if (url.pathname.includes("/audio/") && url.pathname.toLowerCase().endsWith(".mp3")) {
    event.respondWith(handleAudioRequest(req));
    return;
  }

  // HTML 頁面採 network-first，確保重新部署時抓到新版，離線時退回快取
  const isNav = req.mode === "navigate" || url.pathname.endsWith(".html") || url.pathname.endsWith("/");
  if (isNav) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put("./index.html", copy));
          }
          return res;
        })
        .catch(() => caches.match("./index.html"))
    );
    return;
  }

  // 圖示與 manifest 採 cache-first 並背景更新
  event.respondWith(
    caches.match(req).then((cached) => {
      const fetchPromise = fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => cached);
      return cached || fetchPromise;
    })
  );
});
