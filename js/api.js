// обёртка над API бэкенда: динамический адрес туннеля, токен, JSON, файлы, SSE-стрим и переподключение
let currentBase = (window.NEUROHUB_API || "").replace(/\/$/, "");
let resolvedOnce = false;

export function getBase() {
  return currentBase;
}

export async function resolveApiBase(force = false) {
  if (resolvedOnce && !force) return currentBase;
  resolvedOnce = true;

  const qsApi = new URLSearchParams(location.search).get("api");
  if (qsApi) {
    currentBase = qsApi.trim().replace(/\/$/, "");
    return currentBase;
  }
  const saved = (localStorage.getItem("nh_api") || "").trim().replace(/\/$/, "");
  if (saved) {
    currentBase = saved;
    return currentBase;
  }
  if (window.NEUROHUB_API) {
    currentBase = String(window.NEUROHUB_API).trim().replace(/\/$/, "");
    return currentBase;
  }
  const pointer = (window.NEUROHUB_ENDPOINT_JSON || "").trim();
  const fallback = (window.NEUROHUB_ENDPOINT_FALLBACK || "").trim();
  if (!pointer && !fallback) return currentBase;

  const extractApi = (data) => {
    if (data?.api) return String(data.api).trim().replace(/\/$/, "");
    // GitHub Gist REST API возвращает files["klodeg-endpoint.json"].content без кэша CDN
    const f = data?.files && (data.files["klodeg-endpoint.json"] || Object.values(data.files)[0]);
    if (f?.content) {
      const inner = JSON.parse(f.content);
      if (inner?.api) return String(inner.api).trim().replace(/\/$/, "");
    }
    return "";
  };

  for (const url of [pointer, fallback].filter(Boolean)) {
    try {
      const sep = url.includes("?") ? "&" : "?";
      const res = await fetch(`${url}${sep}t=${Date.now()}`, { cache: "no-store" });
      if (res.ok) {
        const apiUrl = extractApi(await res.json());
        if (apiUrl) {
          currentBase = apiUrl;
          return currentBase;
        }
      }
    } catch {
      // пробуем резервный URL или покажем оффлайн-экран при вызове /api/status
    }
  }
  return currentBase;
}

export const auth = {
  get token() { return localStorage.getItem("nh_token"); },
  set token(v) { v ? localStorage.setItem("nh_token", v) : localStorage.removeItem("nh_token"); },
};

// Режим инкогнито: живёт только в ОЗУ вкладки и никогда не сохраняется в localStorage
let _incognito = false;
const _incognitoBlobs = new Set();

export function isIncognito() {
  return _incognito;
}

export function setIncognito(on) {
  const next = Boolean(on);
  if (_incognito === next) return next;
  _incognito = next;
  if (!next) revokeIncognitoBlobs();
  if (next) document.documentElement.dataset.incognito = "1";
  else delete document.documentElement.dataset.incognito;
  window.dispatchEvent(new CustomEvent("nh:incognito", { detail: { enabled: next } }));
  return next;
}

export function trackIncognitoBlob(url) {
  if (url) _incognitoBlobs.add(url);
  return url;
}

export function revokeIncognitoBlobs() {
  for (const url of _incognitoBlobs) {
    try { URL.revokeObjectURL(url); } catch {}
  }
  _incognitoBlobs.clear();
}

async function readBlobWithProgress(res, onProgress, stallMs = 20000) {
  const total = Number(res.headers.get("content-length") || 0);
  const ct = res.headers.get("content-type") || "application/octet-stream";
  if (!res.body || typeof res.body.getReader !== "function") {
    const blob = await res.blob();
    onProgress?.({ pct: 100, loaded: blob.size, total: blob.size });
    return blob;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  onProgress?.({ pct: total ? 2 : 0, loaded: 0, total });
  try {
    for (;;) {
      let timer;
      const readRes = await Promise.race([
        reader.read(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Таймаут загрузки файла")), stallMs);
        }),
      ]).finally(() => clearTimeout(timer));
      if (readRes.done) break;
      const chunk = readRes.value;
      if (chunk && chunk.byteLength) {
        chunks.push(chunk);
        loaded += chunk.byteLength;
        const pct = total > 0 ? Math.min(99, Math.round((loaded * 100) / total)) : 0;
        onProgress?.({ pct, loaded, total });
      }
    }
  } catch (err) {
    try { reader.cancel(); } catch {}
    throw err;
  }
  onProgress?.({ pct: 100, loaded, total: total || loaded });
  return new Blob(chunks, { type: ct });
}

export async function fetchIncognitoBlobUrl(assetPath, onProgress = null) {
  const backoffs = [400, 1200];
  let lastErr = null;
  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    const ctrl = new AbortController();
    const headTimer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const res = await fetchWithRetry(
        assetPath,
        { headers: headers(), cache: "no-store", signal: ctrl.signal },
        { retryNetwork: true }
      );
      clearTimeout(headTimer);
      if (!res.ok) throw new ApiError(res.status, "Файл инкогнито уже недоступен");
      const blob = await readBlobWithProgress(res, onProgress, 20000);
      if (!blob.size) throw new Error("Пустой ответ сервера");
      // Сразу удаляем буфер из ОЗУ сервера после успешного получения всех байт
      fetch(currentBase + assetPath, { method: "DELETE", headers: headers(), keepalive: true }).catch(() => {});
      return trackIncognitoBlob(URL.createObjectURL(blob));
    } catch (err) {
      clearTimeout(headTimer);
      lastErr = err.name === "AbortError" ? new Error("Таймаут загрузки файла") : err;
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) break;
      if (attempt < backoffs.length) {
        onProgress?.({ pct: 0, loaded: 0, total: 0 });
        await sleep(backoffs[attempt]);
      }
    }
  }
  throw normalizeNetworkError(lastErr || new Error("Не удалось загрузить файл"));
}

export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function handle(res) {
  if (res.ok) return res.status === 204 ? null : res.json();
  let msg = `Ошибка ${res.status}`;
  try {
    const data = await res.json();
    if (typeof data.detail === "string") msg = data.detail;
    else if (Array.isArray(data.detail)) msg = data.detail.map((d) => d.msg).join("; ");
  } catch { /* не JSON */ }
  if (res.status === 401) window.dispatchEvent(new CustomEvent("nh:unauthorized"));
  if (res.status === 403 && msg.includes("приостановлен")) {
    window.dispatchEvent(new CustomEvent("nh:banned"));
  }
  throw new ApiError(res.status, msg);
}

function headers(extra = {}) {
  const h = { ...extra };
  if (auth.token) h.Authorization = `Bearer ${auth.token}`;
  // у Pinggy Free этот заголовок отключает HTML-заглушку для мобильных браузеров
  if (/pinggy/i.test(currentBase)) h["X-Pinggy-No-Screen"] = "1";
  return h;
}

function looksLikeStaleTunnel(res) {
  if (res.status === 502 || res.status === 503 || res.status === 504 || res.status === 530) return true;
  // закрытый туннель возвращает HTML/текстовую заглушку, а не JSON нашего FastAPI
  if (res.status === 404 && !(res.headers.get("content-type") || "").includes("application/json")) return true;
  return false;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeNetworkError(err) {
  if (!err || err.name === "AbortError" || err.status) return err;
  const msg = String(err.message || "");
  if (/load failed|failed to fetch|networkerror|network request failed/i.test(msg)) {
    return new Error("Нет связи с сервером — попробуй ещё раз");
  }
  return err;
}

async function refreshTunnelBase() {
  if (!window.NEUROHUB_ENDPOINT_JSON || localStorage.getItem("nh_api")) return false;
  const prev = currentBase;
  await resolveApiBase(true);
  return Boolean(currentBase && currentBase !== prev);
}

async function fetchWithRetry(path, init, { retryNetwork = false } = {}) {
  const method = (init?.method || "GET").toUpperCase();
  const canRetry = retryNetwork || method === "GET" || method === "HEAD" || method === "OPTIONS" || method === "DELETE";
  // iOS Safari часто отдаёт "Load failed" при отправке в протухший keep-alive сокет туннеля:
  // повторный запрос открывает свежее соединение и проходит сразу, даже если URL туннеля не менялся
  const backoffs = canRetry ? [280, 750] : [];

  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(currentBase + path, init);
      if (looksLikeStaleTunnel(res)) {
        const changed = await refreshTunnelBase();
        if (changed) {
          return fetch(currentBase + path, init);
        }
        if (attempt < backoffs.length) {
          await sleep(backoffs[attempt], init?.signal);
          continue;
        }
      }
      return res;
    } catch (err) {
      if (err.name === "AbortError") throw err;
      const changed = await refreshTunnelBase().catch(() => false);
      if (changed) {
        try {
          return await fetch(currentBase + path, init);
        } catch (retryErr) {
          if (retryErr.name === "AbortError") throw retryErr;
          err = retryErr;
        }
      }
      if (attempt < backoffs.length) {
        await sleep(backoffs[attempt], init?.signal);
        continue;
      }
      throw normalizeNetworkError(err);
    }
  }
}

export async function api(path, { method = "GET", body, headers: extraHeaders, retryNetwork = false } = {}) {
  const isForm = typeof FormData !== "undefined" && body instanceof FormData;
  const baseHeaders = body !== undefined && !isForm ? { "Content-Type": "application/json" } : {};
  const res = await fetchWithRetry(
    path,
    {
      method,
      headers: headers({ ...baseHeaders, ...(extraHeaders || {}) }),
      body: body !== undefined ? (isForm ? body : JSON.stringify(body)) : undefined,
    },
    { retryNetwork }
  );
  return handle(res);
}

export async function upload(file, path = "/api/upload") {
  const fd = new FormData();
  fd.append("file", file, file.name || "file");
  const targetPath = (path === "/api/upload" && _incognito) ? "/api/upload?incognito=1" : path;
  const res = await fetchWithRetry(targetPath, { method: "POST", headers: headers(), body: fd }, { retryNetwork: true });
  return handle(res);
}

function isThrottledTunnel() {
  if (!currentBase) return false;
  return /(?:lhr\.life|localhost\.run)/i.test(currentBase);
}

function bytesToBase64(bytes) {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

/** Почанковая загрузка (8 КБ): проходит даже через сильно задушенные SSH-туннели (localhost.run) и даёт честный прогресс от сервера. */
async function uploadChunked(file, onProgress, { signal } = {}) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const chunkSize = 8 * 1024;
  const total = Math.max(1, Math.ceil(buf.length / chunkSize));
  const uploadId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const fname = file.name || "photo.jpg";
  let lastRes = null;

  for (let i = 0; i < total; i++) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const slice = buf.subarray(i * chunkSize, Math.min(buf.length, (i + 1) * chunkSize));
    const payload = JSON.stringify({
      upload_id: uploadId,
      filename: fname,
      index: i,
      total,
      data_b64: bytesToBase64(slice),
      incognito: _incognito,
    });

    let ok = false;
    let lastErr = null;
    for (let attempt = 0; attempt < 3 && !ok; attempt++) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 35000);
      const onOuterAbort = () => ctrl.abort();
      signal?.addEventListener("abort", onOuterAbort, { once: true });
      try {
        const res = await fetch(currentBase + "/api/upload/chunk", {
          method: "POST",
          headers: headers({ "Content-Type": "application/json" }),
          body: payload,
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        signal?.removeEventListener("abort", onOuterAbort);
        if (res.status === 404 && (res.headers.get("content-type") || "").includes("application/json")) {
          // старый бэкенд без /api/upload/chunk — откатываемся на обычную загрузку
          const e = new Error("CHUNK_UNSUPPORTED");
          e.chunkUnsupported = true;
          throw e;
        }
        if (looksLikeStaleTunnel(res)) {
          await refreshTunnelBase().catch(() => {});
          throw new Error("Туннель временно недоступен");
        }
        lastRes = await handle(res);
        ok = true;
      } catch (err) {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onOuterAbort);
        if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
        if (err.chunkUnsupported || (err instanceof ApiError && err.status < 500)) throw err;
        lastErr = err.name === "AbortError" ? new Error("Таймаут загрузки части файла") : err;
        if (attempt < 2) await sleep(400 * (attempt + 1), signal);
      }
    }
    if (!ok) throw lastErr || new Error("Не удалось загрузить фото");
    onProgress?.(Math.min(100, Math.round(((i + 1) * 100) / total)));
  }
  return lastRes;
}

/** Загрузка файла с честным прогрессом (0–100%), защитой от зависания на 99% и почанковой отправкой через туннель. */
export async function uploadWithProgress(file, onProgress, path = "/api/upload", { signal } = {}) {
  if (path === "/api/upload" && isThrottledTunnel() && file.size > 6 * 1024) {
    try {
      return await uploadChunked(file, onProgress, { signal });
    } catch (err) {
      if (!err.chunkUnsupported) throw err;
      // сервер ещё не перезапущен с новым /api/upload/chunk — пробуем обычную отправку
    }
  }

  const sendOnce = () =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));
      const xhr = new XMLHttpRequest();
      const targetPath = (path === "/api/upload" && _incognito) ? "/api/upload?incognito=1" : path;
      xhr.open("POST", currentBase + targetPath, true);
      xhr.timeout = 25000;
      const hdrs = headers();
      for (const [k, v] of Object.entries(hdrs)) xhr.setRequestHeader(k, v);

      const onAbort = () => {
        try { xhr.abort(); } catch {}
        reject(new DOMException("Aborted", "AbortError"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => signal?.removeEventListener("abort", onAbort);

      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0) {
          // до ответа сервера держим шкалу до 85%, чтобы не вводить в заблуждение вечными «99%»
          onProgress?.(Math.min(85, Math.round((ev.loaded * 85) / ev.total)));
        }
      };
      xhr.onload = () => {
        cleanup();
        try {
          const ct = xhr.getResponseHeader("content-type") || "";
          let data = null;
          if (ct.includes("application/json")) {
            try { data = JSON.parse(xhr.responseText || "null"); } catch {}
          }
          if (xhr.status >= 200 && xhr.status < 300) {
            onProgress?.(100);
            return resolve(data ?? xhr.responseText);
          }
          if (xhr.status === 401 && !path.startsWith("/api/auth/")) {
            auth.token = "";
            window.dispatchEvent(new CustomEvent("nh:unauthorized"));
          }
          const raw = data?.detail;
          const msg = typeof raw === "string"
            ? raw
            : (Array.isArray(raw) ? raw.map((x) => x.msg || "").filter(Boolean).join("; ") : `Ошибка ${xhr.status}`);
          const err = new Error(msg || `Ошибка ${xhr.status}`);
          err.status = xhr.status;
          reject(err);
        } catch (e) {
          reject(e);
        }
      };
      xhr.onerror = () => {
        cleanup();
        reject(new Error("Нет связи с сервером — попробуй ещё раз"));
      };
      xhr.onabort = () => {
        cleanup();
        reject(new DOMException("Aborted", "AbortError"));
      };
      xhr.ontimeout = () => {
        cleanup();
        reject(new Error("Загрузка фото заняла слишком много времени — попробуй ещё раз"));
      };

      const fd = new FormData();
      fd.append("file", file, file.name || "photo.jpg");
      xhr.send(fd);
    });

  try {
    return await sendOnce();
  } catch (err) {
    if (err.name === "AbortError" || (err.status && err.status < 500 && err.status !== 404)) throw err;
    await refreshTunnelBase().catch(() => {});
    onProgress?.(0);
    return await sendOnce();
  }
}

const blobCache = new Map();
const blobPending = new Map();
export async function fileUrl(id, query = "", onProgress = null) {
  const key = query ? `${id}${query}` : id;
  if (blobCache.has(key)) {
    onProgress?.({ pct: 100, loaded: 0, total: 0 });
    return blobCache.get(key);
  }
  if (blobPending.has(key)) return blobPending.get(key);
  const task = (async () => {
    // дедуплицируем параллельные запросы и повторяем при обрыве чтения тела через туннель
    const backoffs = [350, 900, 1800];
    let lastErr = null;
    for (let attempt = 0; attempt <= backoffs.length; attempt++) {
      const ctrl = new AbortController();
      const headTimer = setTimeout(() => ctrl.abort(), 20000);
      try {
        const res = await fetchWithRetry(`/api/files/${id}${query}`, { headers: headers(), signal: ctrl.signal }, { retryNetwork: true });
        clearTimeout(headTimer);
        if (!res.ok) throw new ApiError(res.status, "Файл недоступен");
        const blob = onProgress ? await readBlobWithProgress(res, onProgress, 20000) : await res.blob();
        if (!blob.size) throw new Error("Пустой ответ сервера");
        const url = URL.createObjectURL(blob);
        blobCache.set(key, url);
        return url;
      } catch (err) {
        clearTimeout(headTimer);
        lastErr = err.name === "AbortError" ? new Error("Таймаут загрузки файла") : err;
        if (err.status && err.status >= 400 && err.status < 500) break;
        if (attempt < backoffs.length) {
          await sleep(backoffs[attempt]);
        }
      }
    }
    throw normalizeNetworkError(lastErr || new Error("Не удалось загрузить файл"));
  })();
  blobPending.set(key, task);
  try {
    return await task;
  } finally {
    blobPending.delete(key);
  }
}

export function wsUrl(path) {
  const base = currentBase
    ? currentBase.replace(/^http/, "ws")
    : `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}`;
  return `${base}${path}${path.includes("?") ? "&" : "?"}token=${encodeURIComponent(auth.token || "")}`;
}

async function readSse(res, onEvent) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const flush = (chunk) => {
    for (const line of chunk.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      try {
        onEvent(JSON.parse(line.slice(6)));
      } catch (e) {
        console.error(e);
      }
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      flush(buf.slice(0, idx));
      buf = buf.slice(idx + 2);
    }
  }
  if (buf.trim()) flush(buf);
}

export async function stream(path, body, onEvent, signal, { retryNetwork = false } = {}) {
  const res = await fetchWithRetry(
    path,
    {
      method: "POST",
      headers: headers({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
      signal,
    },
    { retryNetwork }
  );
  if (!res.ok) return handle(res);
  await readSse(res, onEvent);
}

export async function streamGet(path, onEvent, signal) {
  // POST вместо GET, чтобы Cloudflare/прокси не буферизовали SSE при переподключении к генерации
  const res = await fetchWithRetry(
    path,
    {
      method: "POST",
      headers: headers(),
      signal,
    },
    { retryNetwork: true }
  );
  if (!res.ok) return handle(res);
  await readSse(res, onEvent);
}

export async function streamForm(path, formData, onEvent, signal) {
  const res = await fetchWithRetry(path, {
    method: "POST",
    headers: headers(),
    body: formData,
    signal,
  });
  if (!res.ok) return handle(res);
  await readSse(res, onEvent);
}

export function authedUrl(path) {
  const sep = path.includes("?") ? "&" : "?";
  return `${currentBase}${path}${sep}token=${encodeURIComponent(auth.token || "")}`;
}
