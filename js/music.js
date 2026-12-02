// Режим «Музыка»: локальная генерация треков на ACE-Step 1.5 Turbo (вокал/инструментал, история, аудиоплеер).
import { api, stream, authedUrl, isIncognito, fetchIncognitoBlobUrl } from "./api.js";
import { $, el, icon, toast, fmtDateTime, ask } from "./ui.js";

const ST = {
  engine: null,
  history: [],
  busy: false,
  controller: null,
};

export function initMusic() {
  const form = $("#music-form");
  if (!form) return;

  $("#music-instrumental")?.addEventListener("change", () => {
    const inst = Boolean($("#music-instrumental").checked);
    $("#music-lyrics-field")?.classList.toggle("hidden", inst);
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!ST.busy) startGenerate();
  });

  $("#btn-music-load")?.addEventListener("click", loadEngine);
  $("#btn-music-unload")?.addEventListener("click", () => unloadEngine(false));
  $("#btn-music-return-llm")?.addEventListener("click", () => unloadEngine(true));
}

export async function loadMusicMode() {
  try {
    const d = await api("/api/music/info");
    ST.engine = d.engine;
    ST.history = d.history || [];
    renderEngine();
    renderHistory();
  } catch (e) {
    toast(e.message, true);
  }
}

function renderEngine() {
  const eng = ST.engine || {};
  const tag = $("#music-engine-state");
  const sub = $("#music-engine-sub");
  const loadBtn = $("#btn-music-load");
  const unloadBtn = $("#btn-music-unload");
  const retBtn = $("#btn-music-return-llm");
  const genBtn = $("#btn-music-gen");
  if (!tag) return;

  if (!eng.installed) {
    tag.className = "status-tag warn";
    tag.textContent = "Докачивается…";
    if (sub) sub.textContent = "Модель ACE-Step 1.5 ещё скачивается в фоне. Как только файлы докачаются — кнопка сразу активируется.";
  } else if (eng.busy) {
    tag.className = "status-tag warn";
    tag.textContent = "Генерирует…";
  } else if (eng.loading) {
    tag.className = "status-tag warn";
    tag.textContent = "Загружается…";
  } else if (eng.loaded) {
    tag.className = "status-tag ok";
    tag.textContent = "В памяти (готов)";
    if (sub) sub.textContent = "ACE-Step 1.5 Turbo загружен (CPU offload под 6 ГБ VRAM). Можно генерировать треки подряд.";
  } else {
    tag.className = "status-tag";
    tag.textContent = "Выгружен";
    if (sub) sub.textContent = "Локальная генерация треков с вокалом и инструменталом (MIT, CPU offload под 6 ГБ VRAM).";
  }

  const busy = ST.busy || eng.busy || eng.loading;
  if (loadBtn) loadBtn.disabled = busy || !eng.installed || eng.loaded;
  if (unloadBtn) unloadBtn.disabled = busy || !eng.loaded;
  if (retBtn) retBtn.disabled = busy || !eng.loaded;
  if (genBtn) genBtn.disabled = busy || !eng.installed;
}

async function loadEngine() {
  ST.busy = true;
  renderEngine();
  try {
    const r = await api("/api/music/load", { method: "POST" });
    ST.engine = r.engine;
    toast("ACE-Step 1.5 загружен");
    window.dispatchEvent(new CustomEvent("nh:refresh-status"));
  } catch (e) {
    toast(e.message, true);
  } finally {
    ST.busy = false;
    renderEngine();
  }
}

async function unloadEngine(reloadLlm) {
  ST.busy = true;
  renderEngine();
  try {
    const r = await api(`/api/music/unload?reload_llm=${reloadLlm ? "true" : "false"}`, { method: "POST" });
    ST.engine = r.engine;
    toast(reloadLlm ? "ACE-Step выгружен, возвращаю языковую модель" : "ACE-Step выгружен");
    window.dispatchEvent(new CustomEvent("nh:refresh-status"));
  } catch (e) {
    toast(e.message, true);
  } finally {
    ST.busy = false;
    renderEngine();
  }
}

async function startGenerate() {
  const caption = $("#music-caption").value.trim();
  if (!caption) return toast("Опиши стиль и жанр трека");
  const instrumental = Boolean($("#music-instrumental").checked);
  const lyrics = $("#music-lyrics").value.trim();
  const duration = Number($("#music-duration").value) || 60;
  const language = $("#music-lang").value || "ru";
  const bpmRaw = $("#music-bpm").value.trim();
  const keyscale = $("#music-key").value.trim();

  ST.busy = true;
  ST.controller = new AbortController();
  renderEngine();
  const pBox = $("#music-progress-box");
  const pBar = $("#music-progress-bar");
  const pTxt = $("#music-progress-text");
  pBox?.classList.remove("hidden");
  if (pBar) pBar.style.width = "10%";
  if (pTxt) pTxt.textContent = "Запускаю ACE-Step 1.5…";

  try {
    let incogRec = null;
    await stream(
      "/api/music/generate",
      {
        caption,
        lyrics,
        instrumental,
        duration,
        bpm: bpmRaw ? Number(bpmRaw) : null,
        keyscale,
        language,
        seed: -1,
        incognito: isIncognito(),
      },
      (ev) => {
        if (ev.type === "progress") {
          if (pBar && typeof ev.pct === "number") pBar.style.width = `${ev.pct}%`;
          if (pTxt && ev.text) pTxt.textContent = ev.text;
        } else if (ev.type === "done" && ev.record) {
          if (pBar) pBar.style.width = "100%";
          if (pTxt) pTxt.textContent = "Трек готов!";
          if (ev.engine) ST.engine = ev.engine;
          if (ev.record.incognito && ev.record.asset_url) {
            incogRec = ev.record;
          } else {
            ST.history = [ev.record, ...ST.history.filter((x) => x.id !== ev.record.id)];
            renderHistory();
            toast("Трек сгенерирован");
          }
        } else if (ev.type === "error") {
          toast(ev.message || "Ошибка генерации музыки", true);
        }
      },
      ST.controller.signal
    );
    if (incogRec) {
      try {
        incogRec._blobUrl = await fetchIncognitoBlobUrl(incogRec.asset_url);
        ST.history = [incogRec, ...ST.history.filter((x) => x.id !== incogRec.id)];
        renderHistory();
        toast("Трек готов (инкогнито — на сервере уже удалён)");
      } catch (err) {
        toast(err.message || "Не удалось получить аудио", true);
      }
    }
  } catch (e) {
    if (e.name !== "AbortError") toast(e.message || "Ошибка генерации музыки", true);
  } finally {
    ST.busy = false;
    ST.controller = null;
    renderEngine();
    setTimeout(() => !ST.busy && pBox?.classList.add("hidden"), 3500);
    window.dispatchEvent(new CustomEvent("nh:refresh-status"));
  }
}

function renderHistory() {
  const list = $("#music-history-list");
  const cnt = $("#music-history-count");
  if (!list) return;
  if (cnt) cnt.textContent = ST.history.length ? `${ST.history.length} трек.` : "";
  if (!ST.history.length) {
    list.replaceChildren(el("p", { class: "hint", text: "Пока нет сгенерированных треков." }));
    return;
  }
  list.replaceChildren(
    ...ST.history.map((rec) => {
      const url = rec.incognito ? (rec._blobUrl || "") : authedUrl(`/api/music/file/${encodeURIComponent(rec.id)}`);
      const meta = [
        rec.incognito ? "Инкогнито (не сохранён)" : "",
        `${rec.duration} с`,
        rec.instrumental ? "Инструментал" : `Вокал (${rec.language || "ru"})`,
        rec.bpm ? `${rec.bpm} BPM` : "",
        rec.keyscale || "",
        rec.created_at ? fmtDateTime(rec.created_at) : "",
      ].filter(Boolean).join(" · ");

      return el(
        "div",
        { class: "audio-hist-item" },
        el(
          "div",
          { class: "audio-hist-head" },
          el(
            "div",
            { class: "audio-hist-meta" },
            el("strong", { text: rec.caption }),
            el("span", { class: "hint", text: meta })
          ),
          el(
            "div",
            { class: "row" },
            url ? el("a", { class: "btn small", href: url, download: rec.file || `music_${rec.id}.mp3` }, icon("download", 14), "Скачать") : null,
            el("button", {
              class: "btn small ghost danger-text",
              type: "button",
              onclick: async () => {
                if (rec.incognito) {
                  ST.history = ST.history.filter((x) => x.id !== rec.id);
                  renderHistory();
                  return;
                }
                if (!(await ask({ title: "Удалить трек?", ok: "Удалить", danger: true }))) return;
                try {
                  await api(`/api/music/${encodeURIComponent(rec.id)}`, { method: "DELETE" });
                  ST.history = ST.history.filter((x) => x.id !== rec.id);
                  renderHistory();
                } catch (e) {
                  toast(e.message, true);
                }
              },
            }, icon("trash", 14))
          )
        ),
        el("audio", { controls: true, preload: "none", src: url, class: "audio-player" })
      );
    })
  );
}

window.addEventListener("nh:incognito", ({ detail }) => {
  if (!detail?.enabled && ST.history.some((x) => x.incognito)) {
    ST.history = ST.history.filter((x) => !x.incognito);
    renderHistory();
  }
});
