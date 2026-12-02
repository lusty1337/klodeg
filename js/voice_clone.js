// Режим «Клон голоса»: Qwen3-TTS 1.7B Base — загрузка образцов 3–20 с + озвучка текста на русском и английском.
import { api, stream, authedUrl, isIncognito, fetchIncognitoBlobUrl } from "./api.js";
import { $, el, icon, toast, fmtDateTime, ask } from "./ui.js";

const ST = {
  engine: null,
  voices: [],
  history: [],
  busy: false,
  controller: null,
};

export function initVoiceClone() {
  const voiceForm = $("#tts-voice-form");
  const genForm = $("#tts-gen-form");
  if (!voiceForm || !genForm) return;

  voiceForm.addEventListener("submit", (e) => {
    e.preventDefault();
    uploadVoice();
  });
  genForm.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!ST.busy) startSynth();
  });

  $("#btn-tts-load")?.addEventListener("click", loadEngine);
  $("#btn-tts-unload")?.addEventListener("click", () => unloadEngine(false));
  $("#btn-tts-return-llm")?.addEventListener("click", () => unloadEngine(true));
}

export async function loadVoiceCloneMode() {
  try {
    const d = await api("/api/tts/info");
    ST.engine = d.engine;
    ST.voices = d.voices || [];
    ST.history = d.history || [];
    renderEngine();
    renderVoices();
    renderHistory();
  } catch (e) {
    toast(e.message, true);
  }
}

function renderEngine() {
  const eng = ST.engine || {};
  const tag = $("#tts-engine-state");
  const sub = $("#tts-engine-sub");
  const loadBtn = $("#btn-tts-load");
  const unloadBtn = $("#btn-tts-unload");
  const retBtn = $("#btn-tts-return-llm");
  const genBtn = $("#btn-tts-gen");
  if (!tag) return;

  if (!eng.installed) {
    tag.className = "status-tag warn";
    tag.textContent = "Докачивается…";
    if (sub) sub.textContent = "Модель Qwen3-TTS 1.7B ещё скачивается в фоне. Образцы голосов можно загрузить уже сейчас.";
  } else if (eng.busy) {
    tag.className = "status-tag warn";
    tag.textContent = "Озвучивает…";
  } else if (eng.loading) {
    tag.className = "status-tag warn";
    tag.textContent = "Загружается…";
  } else if (eng.loaded) {
    tag.className = "status-tag ok";
    tag.textContent = "В VRAM (готов)";
    if (sub) sub.textContent = "Qwen3-TTS 1.7B загружен в GPU (float16). Озвучка занимает несколько секунд.";
  } else {
    tag.className = "status-tag";
    tag.textContent = "Выгружен";
    if (sub) sub.textContent = "Клонирование любого голоса по образцу 3–15 сек (русский и английский, float16 CUDA).";
  }

  const busy = ST.busy || eng.busy || eng.loading;
  if (loadBtn) loadBtn.disabled = busy || !eng.installed || eng.loaded;
  if (unloadBtn) unloadBtn.disabled = busy || !eng.loaded;
  if (retBtn) retBtn.disabled = busy || !eng.loaded;
  if (genBtn) genBtn.disabled = busy || !eng.installed || !ST.voices.length;
}

async function loadEngine() {
  ST.busy = true;
  renderEngine();
  try {
    const r = await api("/api/tts/load", { method: "POST" });
    ST.engine = r.engine;
    toast("Qwen3-TTS загружен в видеопамять");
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
    const r = await api(`/api/tts/unload?reload_llm=${reloadLlm ? "true" : "false"}`, { method: "POST" });
    ST.engine = r.engine;
    toast(reloadLlm ? "Qwen3-TTS выгружен, возвращаю чат" : "Qwen3-TTS выгружен");
    window.dispatchEvent(new CustomEvent("nh:refresh-status"));
  } catch (e) {
    toast(e.message, true);
  } finally {
    ST.busy = false;
    renderEngine();
  }
}

async function uploadVoice() {
  const fileIn = $("#tts-voice-file");
  const file = fileIn?.files?.[0];
  if (!file) return toast("Выбери аудиофайл с образцом голоса");
  const btn = $("#btn-tts-add-voice");
  btn.disabled = true;
  try {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("name", $("#tts-voice-name").value.trim());
    fd.append("transcript", $("#tts-voice-transcript").value.trim());
    const r = await api("/api/tts/voices", { method: "POST", body: fd });
    ST.voices = r.voices || [];
    $("#tts-voice-form").reset();
    renderVoices();
    renderEngine();
    toast(`Образец «${r.voice?.name || "Голос"}» сохранён`);
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
  }
}

function renderVoices() {
  const list = $("#tts-voices-list");
  const sel = $("#tts-voice-select");
  if (!list || !sel) return;
  const cur = sel.value;
  if (!ST.voices.length) {
    sel.replaceChildren(el("option", { value: "", text: "Сначала загрузи образец голоса выше" }));
    list.replaceChildren(el("p", { class: "hint", text: "Нет сохранённых образцов голосов." }));
    return;
  }
  sel.replaceChildren(...ST.voices.map((v) => el("option", { value: v.id, text: `${v.name} (${v.duration} с)` })));
  if (cur && ST.voices.some((v) => v.id === cur)) sel.value = cur;

  list.replaceChildren(
    ...ST.voices.map((v) =>
      el(
        "div",
        { class: "tts-voice-chip" },
        el(
          "div",
          { class: "tts-voice-meta" },
          el("strong", { text: `${v.name} · ${v.duration} с` }),
          v.transcript ? el("span", { class: "hint", text: `«${v.transcript.slice(0, 90)}${v.transcript.length > 90 ? "…" : ""}»` }) : null
        ),
        el("button", {
          class: "btn small ghost danger-text",
          type: "button",
          onclick: async () => {
            if (!(await ask({ title: `Удалить голос «${v.name}»?`, ok: "Удалить", danger: true }))) return;
            try {
              await api(`/api/tts/voices/${encodeURIComponent(v.id)}`, { method: "DELETE" });
              ST.voices = ST.voices.filter((x) => x.id !== v.id);
              renderVoices();
              renderEngine();
            } catch (e) {
              toast(e.message, true);
            }
          },
        }, icon("trash", 14))
      )
    )
  );
}

async function startSynth() {
  const voiceId = $("#tts-voice-select").value;
  const text = $("#tts-text").value.trim();
  const language = $("#tts-lang").value || "Russian";
  if (!voiceId) return toast("Сначала добавь образец голоса");
  if (!text) return toast("Введи текст для озвучки");

  ST.busy = true;
  ST.controller = new AbortController();
  renderEngine();
  const pBox = $("#tts-progress-box");
  const pBar = $("#tts-progress-bar");
  const pTxt = $("#tts-progress-text");
  pBox?.classList.remove("hidden");
  if (pBar) pBar.style.width = "12%";
  if (pTxt) pTxt.textContent = "Готовлю Qwen3-TTS…";

  try {
    let incogRec = null;
    await stream(
      "/api/tts/generate",
      { voice_id: voiceId, text, language, incognito: isIncognito() },
      (ev) => {
        if (ev.type === "progress") {
          if (pBar && typeof ev.pct === "number") pBar.style.width = `${ev.pct}%`;
          if (pTxt && ev.text) pTxt.textContent = ev.text;
        } else if (ev.type === "done" && ev.record) {
          if (pBar) pBar.style.width = "100%";
          if (pTxt) pTxt.textContent = "Готово!";
          if (ev.engine) ST.engine = ev.engine;
          if (ev.record.incognito && ev.record.asset_url) {
            incogRec = ev.record;
          } else {
            ST.history = [ev.record, ...ST.history.filter((x) => x.id !== ev.record.id)];
            renderHistory();
            toast("Озвучка готова");
          }
        } else if (ev.type === "error") {
          toast(ev.message || "Ошибка клонирования голоса", true);
        }
      },
      ST.controller.signal
    );
    if (incogRec) {
      try {
        incogRec._blobUrl = await fetchIncognitoBlobUrl(incogRec.asset_url);
        ST.history = [incogRec, ...ST.history.filter((x) => x.id !== incogRec.id)];
        renderHistory();
        toast("Озвучка готова (инкогнито — на сервере уже удалена)");
      } catch (err) {
        toast(err.message || "Не удалось получить аудио", true);
      }
    }
  } catch (e) {
    if (e.name !== "AbortError") toast(e.message || "Ошибка синтеза", true);
  } finally {
    ST.busy = false;
    ST.controller = null;
    renderEngine();
    setTimeout(() => !ST.busy && pBox?.classList.add("hidden"), 3000);
    window.dispatchEvent(new CustomEvent("nh:refresh-status"));
  }
}

function renderHistory() {
  const list = $("#tts-history-list");
  const cnt = $("#tts-history-count");
  if (!list) return;
  if (cnt) cnt.textContent = ST.history.length ? `${ST.history.length} запис.` : "";
  if (!ST.history.length) {
    list.replaceChildren(el("p", { class: "hint", text: "Пока нет озвучек." }));
    return;
  }
  list.replaceChildren(
    ...ST.history.map((rec) => {
      const url = rec.incognito ? (rec._blobUrl || "") : authedUrl(`/api/tts/file/${encodeURIComponent(rec.id)}`);
      const meta = `${rec.incognito ? "Инкогнито (не сохранено) · " : ""}${rec.voice_name} · ${rec.duration} с · ${rec.created_at ? fmtDateTime(rec.created_at) : ""}`;
      return el(
        "div",
        { class: "audio-hist-item" },
        el(
          "div",
          { class: "audio-hist-head" },
          el(
            "div",
            { class: "audio-hist-meta" },
            el("strong", { text: rec.text.slice(0, 120) + (rec.text.length > 120 ? "…" : "") }),
            el("span", { class: "hint", text: meta })
          ),
          el(
            "div",
            { class: "row" },
            url ? el("a", { class: "btn small", href: url, download: rec.file || `voice_${rec.id}.wav` }, icon("download", 14), "Скачать") : null,
            el("button", {
              class: "btn small ghost danger-text",
              type: "button",
              onclick: async () => {
                if (rec.incognito) {
                  ST.history = ST.history.filter((x) => x.id !== rec.id);
                  renderHistory();
                  return;
                }
                if (!(await ask({ title: "Удалить озвучку?", ok: "Удалить", danger: true }))) return;
                try {
                  await api(`/api/tts/history/${encodeURIComponent(rec.id)}`, { method: "DELETE" });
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
