// Режим «Картинки»: прогрев Forge (админ), Qwen + локальные .md гайды -> фоновая генерация Forge с автопереподключением и ретраем.
import { api, uploadWithProgress, stream, streamGet, fileUrl, resolveApiBase, isIncognito, fetchIncognitoBlobUrl } from "./api.js";
import { $, $$, el, icon, setIcon, toast, lightbox, copyText, copyImage, openImageEditor, fmtReset, ask } from "./ui.js";

let checkpoints = [];
let gallery = [];
let refPhotos = []; // [{id, name, url, fullUrl}] прикреплённые фото (до 2)
let lastImageInfo = null;
let myUserId = null;
let isAdmin = false;
let canDetailedImage = false;
let dataCollection = true;
let lastUsage = null;
let controller = null;
let activeJobId = null;
let activeKind = null; // "generate" | "warmup"
let activeEngine = "forge";
let activeModelName = "";
let lastFailedKind = null;
let onUsage = () => {};

const MAX_REF_PHOTOS = 5;
const FAST_RATIOS = ["640x960", "768x768", "960x640", "576x960"];
const ZIMAGE_FAST_RATIOS = ["1024x1280", "1024x1024", "1280x1024", "896x1408"];
const ZIMAGE_DETAILED_RATIOS = ["1152x1536", "1280x1280", "1536x1152", "1024x1536"];
const QWEN_FAST_RATIOS = ["768x1024", "896x896", "1024x768", "704x1152"];
const QWEN_DETAILED_RATIOS = ["896x1152", "1024x1024", "1152x896", "832x1280"];
const DETAILED_RATIOS = ["832x1216", "1024x1024", "1216x832", "768x1344"];
const FAST_MAX_STEPS = 20;
const FAST_MAX_SIDE = 960;
const FAST_MAX_PIXELS = 655360;
let sourceRatioSelected = false;

const STAGE_PCT = {
  prompting: 8,
  unloading_llm: 16,
  starting_forge: 26,
  loading_sd: 38,
  generating: 44,
  decoding: 87,
  upscaling: 94,
  unloading_sd: 92,
  reloading_llm: 95,
  closing_forge: 90,
};

function genJobId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function initImage(opts) {
  onUsage = opts.onUsage || (() => {});
  $("#img-form").addEventListener("submit", (e) => {
    e.preventDefault();
    if (controller && activeKind === "generate") cancelActive();
    else if (!controller) start();
  });
  $("#img-request").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) $("#img-form").requestSubmit();
  });
  $("#img-model").addEventListener("change", () => {
    applyDefaults();
    syncImageModeUi({ preserveValues: true });
    syncRefControls();
    syncFormHint();
    if (lastImageInfo) paintForgeBar(lastImageInfo);
  });
  $("#img-detailed")?.addEventListener("change", () => {
    syncImageModeUi({ preserveValues: false });
  });
  $("#btn-img-add-ref")?.addEventListener("click", () => $("#img-ref-file")?.click());
  $("#img-ref-file")?.addEventListener("change", async (e) => {
    const flist = [...(e.target.files || [])];
    e.target.value = "";
    await uploadRefFiles(flist);
  });

  // Вставка скопированного фото по Ctrl+V (в поле запроса или на вкладке картинок)
  const handleImagePaste = async (e) => {
    const view = $(".view-image");
    if (!view || view.classList.contains("hidden")) return;
    if (document.querySelector("dialog[open]")) return;
    const files = extractClipboardImages(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    if (!canAttachPhoto()) {
      toast("Выбранная модель не поддерживает прикрепление фото — переключите модель");
      return;
    }
    await uploadRefFiles(files);
  };
  document.addEventListener("paste", handleImagePaste);

  // Перетаскивание фото прямо в поле запроса
  const composer = $("#img-composer");
  if (composer) {
    composer.addEventListener("dragover", (e) => {
      if (!canAttachPhoto()) return;
      if ([...(e.dataTransfer?.items || [])].some((it) => it.kind === "file")) {
        e.preventDefault();
        composer.classList.add("drag-over");
      }
    });
    composer.addEventListener("dragleave", () => composer.classList.remove("drag-over"));
    composer.addEventListener("drop", async (e) => {
      composer.classList.remove("drag-over");
      if (!canAttachPhoto()) return;
      const imgs = [...(e.dataTransfer?.files || [])].filter((f) => (f.type || "").startsWith("image/"));
      if (!imgs.length) return;
      e.preventDefault();
      await uploadRefFiles(imgs);
    });
  }
  for (const b of $$("#img-ratio button")) {
    b.addEventListener("click", () => {
      if (b.dataset.ratio === "source") {
        sourceRatioSelected = true;
        if (!applySourceAspectSize()) {
          toast("Прикрепи фото — формат автоматически подстроится под него");
        }
        syncRatio();
      } else if (b.dataset.size) {
        sourceRatioSelected = false;
        setSize(...b.dataset.size.split("x").map(Number));
      }
    });
  }
  for (const id of ["#img-width", "#img-height"]) $(id).addEventListener("change", () => {
    sourceRatioSelected = false;
    if (!isDetailedActive() && !isSelectedSdcpp()) {
      const [cw, ch] = clampFastSize(Number($("#img-width").value), Number($("#img-height").value));
      $("#img-width").value = cw;
      $("#img-height").value = ch;
    }
    syncRatio();
  });
  $("#img-steps")?.addEventListener("change", () => {
    if (!isDetailedActive()) {
      const v = Number($("#img-steps").value) || FAST_MAX_STEPS;
      $("#img-steps").value = Math.max(4, Math.min(FAST_MAX_STEPS, v));
    }
  });

  $("#btn-img-warmup")?.addEventListener("click", () => {
    if (controller) return;
    startWarmup();
  });
  $("#btn-img-cancel-any")?.addEventListener("click", () => cancelAnyAsAdmin());
  $("#btn-img-privacy-settings")?.addEventListener("click", () => {
    window.dispatchEvent(new CustomEvent("nh:open-privacy-settings"));
  });
  window.addEventListener("nh:privacy-changed", (ev) => {
    if (typeof ev.detail?.is_admin === "boolean") isAdmin = ev.detail.is_admin;
    if (typeof ev.detail?.data_collection === "boolean") dataCollection = ev.detail.data_collection;
    paintPrivacyNote();
  });
  $("#btn-img-retry")?.addEventListener("click", () => {
    if (controller) return;
    if (lastFailedKind === "warmup") startWarmup();
    else start();
  });

  // админский статус-бар и доступ к детальному режиму обновляются вживую по /api/status
  window.addEventListener("nh:status", (ev) => {
    const job = ev.detail?.active_image_job || null;
    const qLen = Number(ev.detail?.image_queue_len || 0);
    if (typeof ev.detail?.user_can_image_hq === "boolean" && ev.detail.user_can_image_hq !== canDetailedImage) {
      canDetailedImage = Boolean(ev.detail.user_can_image_hq);
      syncImageModeUi({ preserveValues: true });
    }
    paintActiveJobBanner(job, qLen);
    if (isAdmin && job && !controller && !$(".view-image")?.classList.contains("hidden")) {
      attachActiveJob(job.job_id, job.kind || "generate");
    }
  });

  // если телефон свернули во время генерации Forge — возвращаемся в поток и подхватываем готовую картинку
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && activeJobId && !controller) attachActiveJob(activeJobId, activeKind || "generate");
  });
  window.addEventListener("online", () => {
    if (activeJobId && !controller) attachActiveJob(activeJobId, activeKind || "generate");
  });
}

function clamp64(val, lo = 512, hi = 1536) {
  return Math.max(lo, Math.min(hi, Math.round((Number(val) || lo) / 64) * 64));
}

function clampFastSize(w, h) {
  w = Math.max(512, Number(w) || 768);
  h = Math.max(512, Number(h) || 768);
  if (w === h) {
    let side = clamp64(Math.min(w, Math.floor(Math.sqrt(FAST_MAX_PIXELS))), 512, FAST_MAX_SIDE);
    while (side * side > FAST_MAX_PIXELS && side > 512) side -= 64;
    return [side, side];
  }
  let scale = 1.0;
  if (Math.max(w, h) > FAST_MAX_SIDE) scale = Math.min(scale, FAST_MAX_SIDE / Math.max(w, h));
  if (w * scale * h * scale > FAST_MAX_PIXELS) scale = Math.min(scale, Math.sqrt(FAST_MAX_PIXELS / (w * h)));
  let nw = clamp64(Math.round(w * scale), 512, FAST_MAX_SIDE);
  let nh = clamp64(Math.round(h * scale), 512, FAST_MAX_SIDE);
  while (nw * nh > FAST_MAX_PIXELS && Math.max(nw, nh) > 512) {
    if (nw >= nh) nw -= 64;
    else nh -= 64;
  }
  return [nw, nh];
}

function isDetailedActive() {
  return Boolean(canDetailedImage && $("#img-detailed")?.checked);
}

function isSelectedSdcpp() {
  const ck = selectedCheckpoint();
  return Boolean(ck?.engine === "sdcpp" || String($("#img-model")?.value || "").startsWith("sdcpp:"));
}

function isSelectedQwenEdit() {
  const ck = selectedCheckpoint();
  return Boolean(ck?.supports_ref_edit || String($("#img-model")?.value || "") === "sdcpp:qwen_image_edit");
}

function applySourceAspectSize() {
  const first = refPhotos.find((r) => !r.loading && r.natW > 0 && r.natH > 0);
  if (!first) return false;
  const detailed = isDetailedActive();
  const isQwen = isSelectedQwenEdit();
  const targetArea = isQwen
    ? (detailed ? (1024 * 1024) : (864 * 864))
    : (detailed ? (1344 * 1344) : (1152 * 1152));
  const ratio = first.natW / first.natH;
  const hi = isQwen ? (detailed ? 1280 : 1024) : (detailed ? 1536 : 1408);
  const h = Math.sqrt(targetArea / ratio);
  const w = h * ratio;
  $("#img-width").value = clamp64(Math.round(w), 576, hi);
  $("#img-height").value = clamp64(Math.round(h), 576, hi);
  syncRatio();
  return true;
}

function syncImageModeUi({ preserveValues = false } = {}) {
  const row = $("#img-detailed-row");
  const cb = $("#img-detailed");
  const hint = $("#img-detailed-hint");
  const fastHint = $("#img-fast-hint");
  const adLabel = $("#img-adetailer-label");
  const adCb = $("#img-adetailer");
  const upRow = $("#img-upscale-row");

  row?.classList.toggle("hidden", !canDetailedImage);
  if (!canDetailedImage && cb) cb.checked = false;

  const detailed = isDetailedActive();
  const isSdcpp = isSelectedSdcpp();
  const isQwen = isSelectedQwenEdit();
  upRow?.classList.toggle("hidden", !isSdcpp);
  renderLoraChips();
  const presets = isQwen
    ? (detailed ? QWEN_DETAILED_RATIOS : QWEN_FAST_RATIOS)
    : isSdcpp
      ? (detailed ? ZIMAGE_DETAILED_RATIOS : ZIMAGE_FAST_RATIOS)
      : (detailed ? DETAILED_RATIOS : FAST_RATIOS);
  const btns = $$("#img-ratio button[data-size]");
  let activeIdx = btns.findIndex((b) => b.getAttribute("aria-pressed") === "true");
  if (activeIdx < 0) activeIdx = 0;
  btns.forEach((b, i) => {
    if (presets[i]) b.dataset.size = presets[i];
  });

  $("#img-width").max = String(detailed || isSdcpp ? 1536 : FAST_MAX_SIDE);
  $("#img-height").max = String(detailed || isSdcpp ? 1536 : FAST_MAX_SIDE);
  $("#img-steps").max = String(detailed ? 60 : FAST_MAX_STEPS);

  if (hint) {
    if (isAdmin) {
      hint.textContent = isSdcpp
        ? (detailed ? "Детальный режим: повышенное разрешение и больше шагов (апскейл — отдельным тумблером)." : "Стандартный режим: оптимальные быстрые шаги модели.")
        : (detailed
            ? "Детальный режим: высокое разрешение, до 60 шагов и ADetailer."
            : "Быстрый режим: до 20 шагов, компактный размер, без второго прохода.");
    } else {
      hint.textContent = detailed
        ? "Высокое разрешение и повышение чёткости деталей (генерируется чуть дольше)."
        : "Быстрый режим: оптимальный баланс скорости и чёткости.";
    }
  }
  fastHint?.classList.toggle("hidden", detailed || isSdcpp);
  adLabel?.classList.toggle("hidden", !detailed || isSdcpp);
  if ((!detailed || isSdcpp) && adCb) adCb.checked = false;

  if (sourceRatioSelected && applySourceAspectSize()) {
    // сохраняем соотношение исходника
  } else if (!preserveValues) {
    const [pw, ph] = (presets[activeIdx] || presets[0]).split("x").map(Number);
    setSize(pw, ph);
    const ck = selectedCheckpoint();
    const defSteps = ck?.defaults?.steps || 28;
    $("#img-steps").value = isSdcpp ? defSteps : (detailed ? defSteps : FAST_MAX_STEPS);
  } else if (!detailed && !isSdcpp) {
    const [cw, ch] = clampFastSize(Number($("#img-width").value), Number($("#img-height").value));
    setSize(cw, ch);
    const curSteps = Number($("#img-steps").value) || FAST_MAX_STEPS;
    if (curSteps > FAST_MAX_STEPS) $("#img-steps").value = FAST_MAX_STEPS;
  }
  syncRatio();
}

const selectedLoras = new Set();

function renderLoraChips() {
  const row = $("#img-loras-row");
  const list = $("#img-loras-list");
  if (!row || !list) return;
  const ck = selectedCheckpoint();
  const loras = Array.isArray(ck?.loras) ? ck.loras : [];
  row.classList.toggle("hidden", !loras.length);
  if (!loras.length) return;
  const validIds = new Set(loras.map((l) => l.id));
  for (const id of [...selectedLoras]) {
    if (!validIds.has(id)) selectedLoras.delete(id);
  }
  const key = loras.map((l) => l.id).join("|");
  if (list.dataset.key !== key) {
    list.dataset.key = key;
    list.replaceChildren(
      ...loras.map((l) =>
        el("button", {
          type: "button",
          class: "img-lora-chip",
          "data-id": l.id,
          "aria-pressed": String(selectedLoras.has(l.id)),
          title: l.desc || l.label,
          text: l.label,
          onclick: (e) => {
            const btn = e.currentTarget;
            if (selectedLoras.has(l.id)) selectedLoras.delete(l.id);
            else selectedLoras.add(l.id);
            btn.setAttribute("aria-pressed", String(selectedLoras.has(l.id)));
          },
        })
      )
    );
  } else {
    for (const b of list.children) {
      b.setAttribute("aria-pressed", String(selectedLoras.has(b.dataset.id)));
    }
  }
}

function selectedCheckpoint() {
  return checkpoints.find((c) => c.filename === $("#img-model")?.value) || null;
}

function canAttachPhoto() {
  const ck = selectedCheckpoint();
  return Boolean(ck && (ck.supports_img2img || ck.supports_ref_edit));
}

function isImageFile(f) {
  if (!f) return false;
  if ((f.type || "").startsWith("image/")) return true;
  return /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif|jfif)$/i.test(f.name || "");
}

function extractClipboardImages(dt) {
  if (!dt) return [];
  const out = [];
  if (dt.items && dt.items.length) {
    for (const item of dt.items) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (isImageFile(f)) out.push(f);
      }
    }
  }
  if (!out.length && dt.files && dt.files.length) {
    for (const f of dt.files) {
      if (isImageFile(f)) out.push(f);
    }
  }
  return out;
}

/** Сжимает фото на клиенте до компактного JPEG (~40–80 КБ), чтобы быстро и без обрывов грузилось через мобильный туннель. */
async function prepareImageForUpload(file) {
  const nameBase = (file.name || `photo_${Date.now()}.jpg`).replace(/\.[^.]+$/, "");
  const ext = (file.type || "image/jpeg").split("/")[1]?.replace("jpeg", "jpg") || "jpg";
  const fallback = file.name ? file : new File([file], `${nameBase}.${ext}`, { type: file.type || "image/jpeg" });
  const needConvert = fallback.size > 60_000 || !/^image\/(jpeg|png|webp)$/i.test(fallback.type || "");
  if (!needConvert) return fallback;

  return new Promise((resolve) => {
    const objUrl = URL.createObjectURL(fallback);
    const img = new Image();
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      URL.revokeObjectURL(objUrl);
      resolve(res);
    };
    const timer = setTimeout(() => finish(fallback), 5000);
    img.onload = () => {
      clearTimeout(timer);
      try {
        const maxSide = 1280;
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        if (!w || !h) return finish(fallback);
        const scale = Math.min(1, maxSide / Math.max(w, h));
        w = Math.max(1, Math.round(w * scale));
        h = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) return finish(fallback);
        ctx.drawImage(img, 0, 0, w, h);
        canvas.toBlob(
          (blob) => {
            if (!blob || blob.size === 0) return finish(fallback);
            finish(new File([blob], `${nameBase}.jpg`, { type: "image/jpeg" }));
          },
          "image/jpeg",
          0.90
        );
      } catch {
        finish(fallback);
      }
    };
    img.onerror = () => {
      clearTimeout(timer);
      finish(fallback);
    };
    img.src = objUrl;
  });
}

function updateRefProgressDom(tempId, pct) {
  const node = $(`#img-ref-list [data-temp-id="${tempId}"]`);
  if (!node) return;
  const p = Math.max(0, Math.min(100, Math.round(pct)));
  const lbl = node.querySelector(".img-ref-pct");
  const bar = node.querySelector(".img-ref-prog > i");
  if (lbl) lbl.textContent = `${p}%`;
  if (bar) bar.style.width = `${p}%`;
}

async function uploadRefFiles(flist) {
  if (!flist || !flist.length) return;
  const slotsLeft = MAX_REF_PHOTOS - refPhotos.length;
  if (slotsLeft <= 0) {
    toast(`Можно прикрепить максимум ${MAX_REF_PHOTOS} фото`);
    return;
  }
  const picked = [...flist];
  if (picked.length > slotsLeft) {
    toast(`Можно прикрепить максимум ${MAX_REF_PHOTOS} фото — загружаю первые ${slotsLeft}`);
  }
  const batch = picked.slice(0, slotsLeft);

  const items = batch.map((raw) => {
    const item = {
      tempId: `tmp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      id: null,
      name: raw.name || "photo.jpg",
      url: null,
      fullUrl: null,
      blobUrl: null,
      loading: true,
      progress: 5,
      abortCtrl: new AbortController(),
      raw,
    };
    refPhotos.push(item);
    return item;
  });
  renderRefPhotos();

  await Promise.all(
    items.map(async (item) => {
      try {
        const prepared = await prepareImageForUpload(item.raw);
        if (item.abortCtrl.signal.aborted) return;
        item.name = prepared.name || item.name;
        item.progress = 12;
        updateRefProgressDom(item.tempId, 12);

        const att = await uploadWithProgress(
          prepared,
          (pct) => {
            const mapped = 12 + Math.round(pct * 0.88);
            item.progress = mapped;
            updateRefProgressDom(item.tempId, mapped);
          },
          "/api/upload",
          { signal: item.abortCtrl.signal }
        );
        if (item.abortCtrl.signal.aborted) return;
        if (att.kind !== "image") {
          throw new Error("Можно прикреплять только изображения");
        }
        const localUrl = URL.createObjectURL(prepared);
        item.id = att.id;
        item.name = att.name || item.name;
        item.blobUrl = localUrl;
        item.url = localUrl;
        item.fullUrl = localUrl;
        item.loading = false;
        item.progress = 100;
        item.raw = null;
        // читаем реальные пропорции исходного фото для формата «Как в исходнике»
        const probeImg = new Image();
        probeImg.onload = () => {
          item.natW = probeImg.naturalWidth || 0;
          item.natH = probeImg.naturalHeight || 0;
          if (sourceRatioSelected) applySourceAspectSize();
        };
        probeImg.src = localUrl;
        renderRefPhotos();
      } catch (err) {
        const idx = refPhotos.indexOf(item);
        if (idx >= 0) refPhotos.splice(idx, 1);
        if (item.blobUrl) URL.revokeObjectURL(item.blobUrl);
        renderRefPhotos();
        if (err.name !== "AbortError") {
          toast(err.message || "Не удалось загрузить фото", true);
        }
      }
    })
  );
}

function renderRefPhotos() {
  const list = $("#img-ref-list");
  const counter = $("#img-ref-counter");
  const plusBtn = $("#btn-img-add-ref");
  const allow = canAttachPhoto();
  if (plusBtn) plusBtn.disabled = refPhotos.length >= MAX_REF_PHOTOS;
  if (counter) {
    counter.textContent = `${refPhotos.length}/${MAX_REF_PHOTOS}`;
    counter.classList.toggle("hidden", !refPhotos.length || !allow);
  }
  if (!list) return;
  if (!allow || !refPhotos.length) {
    list.replaceChildren();
    return;
  }
  const canMask = isSelectedQwenEdit();
  list.replaceChildren(
    ...refPhotos.map((rf, idx) => {
      const delBtn = el(
        "button",
        {
          type: "button",
          class: "img-ref-del",
          title: rf.loading ? "Отменить загрузку" : "Убрать фото",
          "aria-label": rf.loading ? "Отменить загрузку" : "Убрать фото",
          onclick: (e) => {
            e.stopPropagation();
            if (rf.loading) rf.abortCtrl?.abort();
            if (rf.blobUrl) URL.revokeObjectURL(rf.blobUrl);
            const curIdx = refPhotos.indexOf(rf);
            if (curIdx >= 0) refPhotos.splice(curIdx, 1);
            renderRefPhotos();
          },
        },
        icon("close", 11)
      );
      if (rf.loading) {
        const pct = Math.max(0, Math.min(100, Math.round(rf.progress || 0)));
        return el(
          "div",
          { class: "img-ref-thumb is-loading", "data-temp-id": rf.tempId },
          el("span", { class: "img-ref-pct", text: `${pct}%` }),
          el("div", { class: "img-ref-prog" }, el("i", { style: `width:${pct}%` })),
          delBtn
        );
      }
      const children = [
        el("img", {
          src: rf.url,
          alt: rf.name,
          title: rf.name,
          onclick: () => lightbox(rf.fullUrl || rf.url, { alt: rf.name }),
        }),
      ];
      if (canMask && idx === 0 && rf.maskPreviewUrl) {
        children.push(el("img", { src: rf.maskPreviewUrl, class: "img-ref-mask-ov", alt: "" }));
      }
      if (canMask && idx === 0) {
        const hasM = Boolean(rf.maskDataUrl);
        children.push(
          el("button", {
            type: "button",
            class: `img-ref-mask-btn${hasM ? " has-mask" : ""}`,
            title: hasM ? "Изменить или убрать маску области" : "Выделить кистью только зону правки (остальное останется оригиналом)",
            text: hasM ? "Маска ✓" : "Маска",
            onclick: (e) => {
              e.stopPropagation();
              openMaskEditor(rf);
            },
          })
        );
      }
      children.push(delBtn);
      return el("div", { class: "img-ref-thumb" }, ...children);
    })
  );
}

// ---------------- Редактор маски (Inpaint-кисть) ----------------
let maskBound = false;
let maskTargetRef = null;
let maskTool = "brush";
let maskHistory = [];
let maskDrawing = false;
let maskLastPt = null;

function initMaskEditorOnce() {
  if (maskBound) return;
  maskBound = true;
  const dlg = $("#mask-editor-dialog");
  const draw = $("#mask-draw-canvas");
  if (!dlg || !draw) return;
  const ctx = draw.getContext("2d", { willReadFrequently: true });

  const setTool = (t) => {
    maskTool = t;
    $("#mask-tool-brush")?.setAttribute("aria-pressed", String(t === "brush"));
    $("#mask-tool-erase")?.setAttribute("aria-pressed", String(t === "erase"));
  };
  $("#mask-tool-brush")?.addEventListener("click", () => setTool("brush"));
  $("#mask-tool-erase")?.addEventListener("click", () => setTool("erase"));

  const pushSnap = () => {
    try {
      maskHistory.push(ctx.getImageData(0, 0, draw.width, draw.height));
      if (maskHistory.length > 16) maskHistory.shift();
    } catch {}
  };

  $("#mask-undo")?.addEventListener("click", () => {
    const prev = maskHistory.pop();
    if (prev) ctx.putImageData(prev, 0, 0);
  });

  $("#mask-clear")?.addEventListener("click", () => {
    pushSnap();
    ctx.clearRect(0, 0, draw.width, draw.height);
  });

  $("#mask-invert")?.addEventListener("click", () => {
    pushSnap();
    const imgd = ctx.getImageData(0, 0, draw.width, draw.height);
    const d = imgd.data;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] > 20) {
        d[i] = 0; d[i + 1] = 0; d[i + 2] = 0; d[i + 3] = 0;
      } else {
        d[i] = 224; d[i + 1] = 86; d[i + 2] = 68; d[i + 3] = 255;
      }
    }
    ctx.putImageData(imgd, 0, 0);
  });

  const ptFromEvent = (e) => {
    const rect = draw.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / Math.max(1, rect.width)) * draw.width,
      y: ((e.clientY - rect.top) / Math.max(1, rect.height)) * draw.height,
      scale: draw.width / Math.max(1, rect.width),
    };
  };

  const strokeTo = (p1, p2) => {
    const brushPx = Number($("#mask-brush-size")?.value || 48) * p2.scale;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = Math.max(6, brushPx);
    if (maskTool === "erase") {
      ctx.globalCompositeOperation = "destination-out";
      ctx.strokeStyle = "rgba(0,0,0,1)";
    } else {
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = "rgb(224, 86, 68)";
    }
    ctx.beginPath();
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
    ctx.stroke();
    ctx.restore();
  };

  draw.addEventListener("pointerdown", (e) => {
    if (e.button && e.button !== 0) return;
    e.preventDefault();
    draw.setPointerCapture?.(e.pointerId);
    pushSnap();
    maskDrawing = true;
    const pt = ptFromEvent(e);
    maskLastPt = pt;
    strokeTo(pt, { x: pt.x + 0.1, y: pt.y + 0.1, scale: pt.scale });
  });
  draw.addEventListener("pointermove", (e) => {
    if (!maskDrawing || !maskLastPt) return;
    e.preventDefault();
    const pt = ptFromEvent(e);
    strokeTo(maskLastPt, pt);
    maskLastPt = pt;
  });
  const endDraw = () => {
    maskDrawing = false;
    maskLastPt = null;
  };
  draw.addEventListener("pointerup", endDraw);
  draw.addEventListener("pointercancel", endDraw);

  const closeDlg = () => dlg.close();
  $("#mask-close")?.addEventListener("click", closeDlg);
  $("#mask-cancel")?.addEventListener("click", closeDlg);

  $("#mask-apply")?.addEventListener("click", () => {
    if (!maskTargetRef) return closeDlg();
    // проверяем, есть ли хоть один закрашенный пиксель, и экспортируем чистую Ч/Б маску (белый = править)
    const imgd = ctx.getImageData(0, 0, draw.width, draw.height);
    const d = imgd.data;
    let painted = 0;
    const outCanvas = document.createElement("canvas");
    outCanvas.width = draw.width;
    outCanvas.height = draw.height;
    const octx = outCanvas.getContext("2d");
    const outImg = octx.createImageData(draw.width, draw.height);
    const od = outImg.data;
    for (let i = 0; i < d.length; i += 4) {
      const on = d[i + 3] > 20;
      if (on) painted++;
      const v = on ? 255 : 0;
      od[i] = v; od[i + 1] = v; od[i + 2] = v; od[i + 3] = 255;
    }
    if (painted < 16) {
      maskTargetRef.maskDataUrl = "";
      maskTargetRef.maskPreviewUrl = "";
      toast("Маска очищена — будет редактироваться всё фото");
    } else {
      octx.putImageData(outImg, 0, 0);
      maskTargetRef.maskDataUrl = outCanvas.toDataURL("image/png");
      maskTargetRef.maskPreviewUrl = draw.toDataURL("image/png");
      // при маске автоматически включаем «Как в исходнике», чтобы пиксели совпали 1-в-1
      sourceRatioSelected = true;
      applySourceAspectSize();
      toast("Маска применена — всё вне выделения останется оригиналом");
    }
    renderRefPhotos();
    closeDlg();
  });
}

function openMaskEditor(rf) {
  initMaskEditorOnce();
  const dlg = $("#mask-editor-dialog");
  const bg = $("#mask-bg-canvas");
  const draw = $("#mask-draw-canvas");
  if (!dlg || !bg || !draw) return;
  maskTargetRef = rf;
  maskHistory = [];
  maskTool = "brush";
  $("#mask-tool-brush")?.setAttribute("aria-pressed", "true");
  $("#mask-tool-erase")?.setAttribute("aria-pressed", "false");

  const img = new Image();
  img.onload = () => {
    const maxS = 960;
    const scale = Math.min(1, maxS / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const cw = Math.max(64, Math.round((img.naturalWidth || 512) * scale));
    const ch = Math.max(64, Math.round((img.naturalHeight || 512) * scale));
    bg.width = cw; bg.height = ch;
    draw.width = cw; draw.height = ch;
    const bctx = bg.getContext("2d");
    const dctx = draw.getContext("2d", { willReadFrequently: true });
    bctx.clearRect(0, 0, cw, ch);
    bctx.drawImage(img, 0, 0, cw, ch);
    dctx.clearRect(0, 0, cw, ch);
    if (rf.maskPreviewUrl) {
      const prev = new Image();
      prev.onload = () => dctx.drawImage(prev, 0, 0, cw, ch);
      prev.src = rf.maskPreviewUrl;
    }
    if (!dlg.open) dlg.showModal();
  };
  img.src = rf.fullUrl || rf.url;
}

function syncRefControls() {
  const ck = selectedCheckpoint();
  const canI2I = Boolean(ck && (ck.supports_img2img || ck.supports_ref_edit));
  const canWebRef = Boolean(ck && ck.supports_web_ref);
  $("#img-composer-bar")?.classList.toggle("hidden", !canI2I);
  $("#img-web-ref-wrap")?.classList.toggle("hidden", !canWebRef);
  $("#img-strength-field")?.classList.toggle("hidden", !canI2I || Boolean(ck?.supports_ref_edit));
  if (!canWebRef && $("#img-web-ref")) $("#img-web-ref").checked = false;
  renderRefPhotos();
}

function syncFormHint() {
  const formHint = $("#img-form-hint");
  if (!formHint) return;
  const ck = selectedCheckpoint();
  if (isAdmin) {
    formHint.textContent = ck?.engine === "sdcpp"
      ? "Опиши сцену естественным языком — модель понимает прямые описания без тегов."
      : "Пиши своими словами, можно с настройками: «1024 на 1024», «cfg 7». Модель сама соберёт промпт по инструкции.";
  } else {
    formHint.textContent = "Опиши своими словами, что хочешь увидеть — мы подберём стиль и детали автоматически.";
  }
}

function setSize(w, h) {
  $("#img-width").value = w;
  $("#img-height").value = h;
  syncRatio();
}

function syncRatio() {
  const cur = `${$("#img-width").value}x${$("#img-height").value}`;
  for (const b of $$("#img-ratio button")) {
    if (b.dataset.ratio === "source") {
      b.setAttribute("aria-pressed", String(sourceRatioSelected));
    } else {
      b.setAttribute("aria-pressed", String(!sourceRatioSelected && b.dataset.size === cur));
    }
  }
}

function paintForgeBar(info) {
  lastImageInfo = info || lastImageInfo;
  if (!lastImageInfo) return;
  const ck = selectedCheckpoint();
  const isSdcpp = ck?.engine === "sdcpp";
  const titleEl = $("#img-engine-title");
  const tag = $("#img-forge-state");
  const hint = $("#img-guides-hint");
  const warmBtn = $("#btn-img-warmup");

  if (isSdcpp) {
    if (titleEl) titleEl.textContent = "sd.cpp · CUDA 12";
    if (tag) {
      if (ck.installed !== false) {
        tag.textContent = "Готов к работе";
        tag.className = "status-tag ok";
      } else {
        tag.textContent = "Модель скачивается…";
        tag.className = "status-tag warn";
      }
    }
    if (hint) {
      hint.textContent = ck.installed !== false
        ? `${ck.short_label || ck.label} · запускается по запросу и сразу освобождает VRAM`
        : `Ещё скачивается: ${(ck.missing || []).join(", ") || "файлы модели"}`;
    }
    warmBtn?.classList.add("hidden");
  } else {
    if (titleEl) titleEl.textContent = "Forge API";
    if (tag) {
      if (lastImageInfo.forge_online && lastImageInfo.forge_warmed) {
        tag.textContent = "Прогрет · модель выгружена";
        tag.className = "status-tag ok";
      } else if (lastImageInfo.forge_online) {
        tag.textContent = "Запущен (API)";
        tag.className = "status-tag ok";
      } else {
        tag.textContent = "Выключен";
        tag.className = "status-tag";
      }
    }
    if (hint && checkpoints.length) {
      const withGuide = checkpoints.filter((c) => c.guide_file);
      const loaded = withGuide.filter((c) => c.guide_loaded).length;
      const filesText = withGuide.map((c) => `${c.guide_file}${c.guide_loaded ? " ✓" : ""}`).join(", ");
      hint.textContent = withGuide.length
        ? `Инструкции .md (${loaded}/${withGuide.length}): ${filesText}`
        : "Скрытый запуск Forge без браузера · прогревает модель и освобождает VRAM для Qwen";
    }
    warmBtn?.classList.remove("hidden");
  }
  paintActiveJobBanner(lastImageInfo.active_job || null, Number(lastImageInfo.queue_length || 0));
}

function paintActiveJobBanner(job, queueLen = 0) {
  const cancelBtn = $("#btn-img-cancel-any");
  const activeHint = $("#img-forge-active-hint");
  if (!cancelBtn || !activeHint) return;
  const active = Boolean(isAdmin && job && !job.finished);
  cancelBtn.classList.toggle("hidden", !active);
  if (!active) {
    activeHint.classList.add("hidden");
    activeHint.textContent = "";
    return;
  }
  const who = job.private ? " · приватный режим" : (job.username ? ` · ${job.username}` : "");
  const pct = typeof job.progress === "number" ? ` · ${job.progress}%` : "";
  const qTag = queueLen > 0 ? ` · в очереди: ${queueLen}` : "";
  const req = (!job.private && job.request_text) ? ` — «${job.request_text.slice(0, 90)}${job.request_text.length > 90 ? "…" : ""}»` : "";
  activeHint.textContent = job.kind === "warmup"
    ? `Идёт прогрев Forge${who}${pct}`
    : `Сейчас генерируется картинка${who}${pct}${qTag}${req}`;
  activeHint.classList.remove("hidden");
}

function paintPrivacyNote() {
  const note = $("#img-privacy-note");
  if (!note) return;
  // мелкая подпись показывается только обычным пользователям в разделе генерации и пропадает при выключении сбора данных
  note.classList.toggle("hidden", isAdmin || !dataCollection);
}

async function cancelAnyAsAdmin() {
  const btn = $("#btn-img-cancel-any");
  if (btn) btn.disabled = true;
  try {
    await api("/api/image/cancel", { method: "POST", body: { force: false } });
    if (controller) controller.abort();
    toast("Запрос на отмену генерации отправлен");
    paintActiveJobBanner(null);
    window.dispatchEvent(new CustomEvent("nh:refresh-status"));
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function paintQuotaChip(usage) {
  lastUsage = usage || lastUsage;
  const chip = $("#img-quota-chip");
  if (!chip) return;
  if (isAdmin || !lastUsage || lastUsage.limit_images_5h == null) {
    chip.classList.add("hidden");
    return;
  }
  const used = lastUsage.used_img_5h || 0;
  const lim = lastUsage.limit_images_5h;
  const blocked = Boolean(lastUsage.img_blocked);
  const reset = lastUsage.reset_img_5h ? ` · сброс ${fmtReset(lastUsage.reset_img_5h, false)}` : "";
  chip.className = `img-quota-chip${blocked ? " full" : ""}`;
  chip.textContent = blocked
    ? `Лимит картинок исчерпан (${used} / ${lim})${reset}`
    : `Картинок за 5 ч: ${used} / ${lim}${reset}`;
}

export async function loadImageMode() {
  try {
    const info = await api("/api/image/info");
    if (info.user_id != null) myUserId = info.user_id;
    isAdmin = Boolean(info.is_admin);
    canDetailedImage = Boolean(info.can_detailed_image ?? isAdmin);
    if (typeof info.data_collection === "boolean") dataCollection = info.data_collection;
    paintPrivacyNote();
    checkpoints = info.checkpoints || [];
    gallery = info.gallery || [];
    const sel = $("#img-model");
    const cur = sel.value;
    sel.replaceChildren(...checkpoints.map((c) => el("option", { value: c.filename, text: c.label })));
    if (!checkpoints.length) {
      sel.append(el("option", { value: "", text: isAdmin ? "Нет моделей в D:\\Forge\\…\\Stable-diffusion" : "Нет доступных моделей" }));
    }
    if (cur && checkpoints.some((c) => c.filename === cur)) {
      sel.value = cur;
      syncImageModeUi({ preserveValues: true });
    } else {
      syncImageModeUi({ preserveValues: false });
      applyDefaults();
    }
    syncRefControls();
    syncFormHint();
    if (!isAdmin) $("#img-plan")?.classList.add("hidden");
    paintForgeBar(info);
    paintQuotaChip(info.usage);
    if (info.usage) onUsage(info.usage);
    renderGallery();
    if (gallery.length && !$("#img-hero img")) showHero(gallery[0]);

    // если на сервере уже идёт генерация или прогрев — сразу цепляемся к потоку
    if (info.active_job && !controller) {
      attachActiveJob(info.active_job.job_id, info.active_job.kind || "generate");
    }
  } catch (e) {
    toast(e.message, true);
  }
}

function applyDefaults() {
  const ck = checkpoints.find((c) => c.filename === $("#img-model").value);
  if (!ck?.defaults) return;
  const d = ck.defaults;
  const detailed = isDetailedActive();
  const isSdcpp = ck.engine === "sdcpp";
  if (sourceRatioSelected && applySourceAspectSize()) {
    $("#img-steps").value = d.steps || (isSdcpp ? 8 : 28);
  } else if (detailed || isSdcpp) {
    setSize(d.width || 1024, d.height || 1024);
    $("#img-steps").value = d.steps || (isSdcpp ? 8 : 28);
  } else {
    const [fw, fh] = clampFastSize(d.width || 768, d.height || 768);
    setSize(fw, fh);
    $("#img-steps").value = Math.min(FAST_MAX_STEPS, d.steps || FAST_MAX_STEPS);
  }
  $("#img-cfg").value = d.cfg_scale ?? 6.5;
  setSelect("#img-sampler", d.sampler_name || "DPM++ 2M");
  setSelect("#img-scheduler", d.scheduler || "Karras");
}

/** Выставляет значение select, добавляя вариант, если его нет (Qwen мог выбрать другой сэмплер). */
function setSelect(sel, value) {
  const s = $(sel);
  if (![...s.options].some((o) => o.value === value)) s.append(el("option", { value, text: value }));
  s.value = value;
}

function clearError() {
  $("#img-error-box")?.classList.add("hidden");
  const t = $("#img-error-text");
  if (t) t.textContent = "";
}

function showError(message, kind = "generate", canRetry = true) {
  lastFailedKind = kind;
  const box = $("#img-error-box");
  const txt = $("#img-error-text");
  const btn = $("#btn-img-retry");
  if (txt) txt.textContent = message || "Ошибка генерации. Можно попробовать снова.";
  if (btn) {
    btn.classList.toggle("hidden", !canRetry);
    const label = btn.querySelector("span:last-child");
    if (label) label.textContent = kind === "warmup" ? "Повторить прогрев" : "Перегенерировать";
  }
  box?.classList.remove("hidden");
}

function setBusy(busy, text = "", kind = "generate") {
  const btn = $("#img-submit");
  const warmBtn = $("#btn-img-warmup");
  const isGenBusy = busy && kind === "generate";
  btn.lastChild.textContent = isGenBusy ? "Отменить" : "Сгенерировать";
  setIcon(btn, isGenBusy ? "close" : "sparkles");
  btn.classList.toggle("primary", !isGenBusy);
  btn.disabled = busy && kind !== "generate";
  if (warmBtn) {
    warmBtn.disabled = busy;
    const lbl = warmBtn.querySelector("span:last-child");
    if (lbl) lbl.textContent = busy && kind === "warmup" ? "Прогреваю…" : "Прогреть";
  }
  $("#img-status").classList.toggle("hidden", !busy && !text);
  if (text) $("#img-status-text").textContent = text;
}

function setProgress(p) {
  $("#img-progress-bar").style.width = `${Math.max(0, Math.min(100, p))}%`;
}

async function cancelActive() {
  try {
    await api("/api/image/cancel", { method: "POST", body: activeJobId ? { job_id: activeJobId } : {} });
  } catch {}
  if (controller) controller.abort();
}

function syncActiveModelFromId(modelId) {
  if (!modelId) return;
  const ck = checkpoints.find((c) => c.filename === modelId);
  if (ck) {
    activeEngine = ck.engine || (String(modelId).startsWith("sdcpp:") ? "sdcpp" : "forge");
    activeModelName = ck.short_label || (activeEngine === "sdcpp" ? "sd.cpp" : "Forge");
  } else if (String(modelId).startsWith("sdcpp:")) {
    activeEngine = "sdcpp";
    activeModelName = modelId.includes("qwen") ? "Qwen-Image-Edit" : "Z-Image-Turbo";
  } else {
    activeEngine = "forge";
    activeModelName = "Forge";
  }
}

async function runImageFlow({ kind, startRequest }) {
  clearError();
  const abort = new AbortController();
  controller = abort;
  activeKind = kind;
  if (kind === "warmup") {
    activeEngine = "forge";
    activeModelName = "Forge";
  } else {
    syncActiveModelFromId($("#img-model")?.value);
  }
  setBusy(true, kind === "warmup" ? "Запускаю прогрев Forge…" : (isAdmin ? "Запускаю…" : "Рисую…"), kind);
  setProgress(3);

  let finished = false;
  let succeeded = false;
  let failedMsg = "";
  let canRetry = true;

  const onEvent = (ev) => {
    switch (ev.type) {
      case "snapshot":
        if (ev.job_id) activeJobId = ev.job_id;
        if (ev.kind) activeKind = ev.kind;
        if (ev.model) syncActiveModelFromId(ev.model);
        if (ev.plan?.model) syncActiveModelFromId(ev.plan.model);
        if (isAdmin && ev.plan) showPlan(ev.plan);
        if (isAdmin) paintActiveJobBanner(ev);
        if (ev.queue_pos > 0) {
          setBusy(true, `В очереди: позиция ${ev.queue_pos}`, activeKind);
          setProgress(6);
        } else {
          if (ev.text || !isAdmin) setBusy(true, isAdmin ? ev.text : "Рисую…", activeKind);
          if (typeof ev.progress === "number") setProgress(ev.progress);
        }
        break;
      case "queue": {
        const pos = Math.max(1, Number(ev.position) || 1);
        const tot = Number(ev.total) || 0;
        const lbl = tot > 1 ? `В очереди: позиция ${pos} из ${tot}` : `В очереди: позиция ${pos}`;
        setBusy(true, lbl, activeKind);
        setProgress(6);
        break;
      }
      case "stage":
        if (ev.engine) activeEngine = ev.engine;
        if (ev.model_name) activeModelName = ev.model_name;
        setBusy(true, isAdmin ? (ev.text || "") : "Рисую…", activeKind);
        if (typeof ev.progress === "number") setProgress(ev.progress);
        else if (STAGE_PCT[ev.stage]) setProgress(STAGE_PCT[ev.stage]);
        break;
      case "plan":
        if (ev.plan?.model) syncActiveModelFromId(ev.plan.model);
        if (isAdmin && ev.plan) showPlan(ev.plan);
        break;
      case "progress": {
        if (ev.engine) activeEngine = ev.engine;
        if (ev.model_name) activeModelName = ev.model_name;
        const p = Math.max(0, Math.min(99, ev.progress || 0));
        if (ev.overall) {
          setProgress(p);
          const engineLabel = activeEngine === "sdcpp" ? (activeModelName || "sd.cpp") : "Forge";
          const label = isAdmin
            ? (ev.label || `${engineLabel} рисует: ${p}%${ev.eta ? ` · ~${Math.round(ev.eta)} с` : ""}`)
            : (p >= 87 ? `Финальная обработка: ${p}%` : (p > 0 ? `Рисую: ${p}%` : "Рисую…"));
          setBusy(true, label, activeKind);
        } else {
          setProgress(44 + Math.round(p * 0.46));
          const engineLabel = activeEngine === "sdcpp" ? (activeModelName || "sd.cpp") : "Forge";
          const label = isAdmin
            ? `${engineLabel} рисует: ${p}%${ev.eta ? ` · осталось ~${Math.round(ev.eta)} с` : ""}`
            : (p > 0 ? `Рисую: ${p}%` : "Рисую…");
          setBusy(true, label, activeKind);
        }
        break;
      }
      case "done":
        finished = true;
        succeeded = true;
        activeJobId = null;
        paintActiveJobBanner(null);
        setProgress(100);
        if (ev.usage && (!ev.record || !myUserId || !ev.record.user_id || ev.record.user_id === myUserId)) {
          paintQuotaChip(ev.usage);
          onUsage(ev.usage);
        }
        // строгая проверка владельца: если админ просто наблюдал за чужой генерацией, не добавляем её в «Мои картинки»
        if (ev.record && (!myUserId || !ev.record.user_id || ev.record.user_id === myUserId)) {
          if (ev.record.incognito) {
            if (refPhotos.length) {
              for (const r of refPhotos) { if (r.url) try { URL.revokeObjectURL(r.url); } catch {} }
              refPhotos = [];
              renderRefPhotos();
            }
            showHero(ev.record);
          } else {
            gallery = [ev.record, ...gallery.filter((x) => x.id !== ev.record.id)];
            showHero(ev.record);
            renderGallery();
          }
        } else if (ev.kind === "generate" && isAdmin) {
          toast("Генерация пользователя завершена");
        }
        if (ev.kind === "warmup") {
          toast("Forge прогрет, Qwen снова готов");
        }
        break;
      case "idle":
        finished = true;
        activeJobId = null;
        paintActiveJobBanner(null);
        break;
      case "error":
        finished = true;
        activeJobId = null;
        paintActiveJobBanner(null);
        failedMsg = ev.message || "Ошибка генерации";
        canRetry = ev.can_retry !== false;
        showError(failedMsg, activeKind, canRetry);
        toast(failedMsg, true);
        break;
    }
  };

  try {
    try {
      await startRequest(onEvent, abort.signal);
    } catch (err) {
      if (err.name === "AbortError" || err.status) throw err;
      // обрыв сети/туннеля — НЕ отменяем Forge, а переподключаемся к фоновой задаче
      if (!finished) {
        await reconnectImageStream(onEvent, abort.signal, () => finished);
      }
    }
    if (!finished && !abort.signal.aborted) {
      await reconnectImageStream(onEvent, abort.signal, () => finished);
    }
  } catch (e) {
    if (e.name === "AbortError") {
      toast(kind === "warmup" ? "Прогрев отменён" : "Генерация отменена");
    } else {
      failedMsg = e.message || "Нет связи с сервером";
      showError(failedMsg, kind, e.status !== 429);
      toast(failedMsg, true);
    }
  } finally {
    if (controller === abort) controller = null;
    if (finished) activeJobId = null;
    const doneText = succeeded
      ? (kind === "warmup"
          ? "Forge прогрет (модель выгружена), Qwen готов."
          : (isAdmin ? "Готово. Языковая модель возвращается в память в фоне." : "Готово!"))
      : "";
    setBusy(false, doneText, kind);
    if (succeeded) {
      setTimeout(() => !controller && $("#img-status").classList.add("hidden"), 4500);
    }
    refreshForgeStateQuiet();
    window.dispatchEvent(new CustomEvent("nh:refresh-status"));
  }
}

async function reconnectImageStream(onEvent, signal, isDone) {
  const delays = [600, 1400, 2600, 4500, 7000];
  let lastErr = null;
  for (const ms of delays) {
    if (signal.aborted || isDone()) return;
    await new Promise((r) => setTimeout(r, ms));
    if (signal.aborted || isDone()) return;
    await resolveApiBase(true).catch(() => {});
    const q = activeJobId ? `?job_id=${encodeURIComponent(activeJobId)}` : "";
    try {
      await streamGet(`/api/image/stream${q}`, onEvent, signal);
      if (isDone() || signal.aborted) return;
    } catch (err) {
      if (err.name === "AbortError" || err.status) throw err;
      lastErr = err;
    }
  }
  if (lastErr && !isDone() && !signal.aborted) throw lastErr;
}

async function refreshForgeStateQuiet() {
  try {
    const info = await api("/api/image/info");
    if (info.user_id != null) myUserId = info.user_id;
    isAdmin = Boolean(info.is_admin);
    const nextDetailed = Boolean(info.can_detailed_image ?? isAdmin);
    if (nextDetailed !== canDetailedImage) {
      canDetailedImage = nextDetailed;
      syncImageModeUi({ preserveValues: true });
    }
    if (typeof info.data_collection === "boolean") dataCollection = info.data_collection;
    paintPrivacyNote();
    checkpoints = info.checkpoints || checkpoints;
    paintForgeBar(info);
    paintQuotaChip(info.usage);
    if (info.usage) onUsage(info.usage);
    if (info.gallery?.length && info.gallery[0]?.id !== gallery[0]?.id) {
      gallery = info.gallery;
      showHero(gallery[0]);
      renderGallery();
    }
  } catch {}
}

async function attachActiveJob(jobId, kind) {
  activeJobId = jobId;
  await runImageFlow({
    kind,
    startRequest: (onEvent, signal) => streamGet(`/api/image/stream?job_id=${encodeURIComponent(jobId)}`, onEvent, signal),
  });
}

async function startWarmup() {
  await runImageFlow({
    kind: "warmup",
    startRequest: (onEvent, signal) => stream("/api/image/warmup", {}, onEvent, signal, { retryNetwork: true }),
  });
}

async function start() {
  const text = $("#img-request").value.trim();
  if (!text) return toast("Опиши, что нарисовать");
  if (refPhotos.some((r) => r.loading)) return toast("Дождись завершения загрузки фото");
  const seedRaw = $("#img-seed").value.trim();
  const detailed = isDetailedActive();
  const isSdcpp = isSelectedSdcpp();
  if (sourceRatioSelected) applySourceAspectSize();
  let width = Number($("#img-width").value) || (detailed || isSdcpp ? 1024 : 768);
  let height = Number($("#img-height").value) || (detailed || isSdcpp ? 1024 : 768);
  let steps = Number($("#img-steps").value) || (detailed ? 28 : FAST_MAX_STEPS);
  if (!detailed && !isSdcpp) {
    [width, height] = clampFastSize(width, height);
    steps = Math.max(4, Math.min(FAST_MAX_STEPS, steps));
  }
  const refIds = canAttachPhoto() ? refPhotos.filter((r) => r.id && !r.loading).map((r) => r.id) : [];
  const firstReadyRef = canAttachPhoto() ? refPhotos.find((r) => r.id && !r.loading) : null;
  const maskDataUrl = (isSelectedQwenEdit() && firstReadyRef?.maskDataUrl) ? firstReadyRef.maskDataUrl : "";
  const body = {
    request_text: text,
    model: $("#img-model").value,
    direct_prompt: isAdmin ? Boolean($("#img-direct")?.checked) : false,
    detailed,
    negative_prompt: isAdmin ? ($("#img-neg")?.value.trim() || "") : "",
    width,
    height,
    steps,
    cfg_scale: Number($("#img-cfg").value) || (isSdcpp ? 1.0 : 6.5),
    sampler_name: $("#img-sampler").value,
    scheduler: $("#img-scheduler").value,
    clip_skip: 2,
    seed: seedRaw === "" ? -1 : Number(seedRaw),
    adetailer: detailed && !isSdcpp ? Boolean($("#img-adetailer").checked) : false,
    ref_attachments: refIds,
    web_ref: Boolean($("#img-web-ref")?.checked),
    strength: Number($("#img-strength")?.value) || 0.65,
    match_source_aspect: Boolean((sourceRatioSelected || maskDataUrl) && refIds.length > 0),
    upscale: Boolean(isSdcpp && $("#img-upscale")?.checked),
    loras: isSdcpp ? [...selectedLoras] : [],
    mask_data_url: maskDataUrl,
    client_job_id: genJobId(),
    incognito: isIncognito(),
  };

  await runImageFlow({
    kind: "generate",
    startRequest: (onEvent, signal) => stream("/api/image/generate", body, onEvent, signal, { retryNetwork: true }),
  });
}

function showPlan(p) {
  setSize(p.width, p.height);
  $("#img-steps").value = p.steps;
  $("#img-cfg").value = p.cfg_scale;
  setSelect("#img-sampler", p.sampler_name);
  if (p.scheduler) setSelect("#img-scheduler", p.scheduler);
  if ([...$("#img-model").options].some((o) => o.value === p.model)) $("#img-model").value = p.model;
  $("#img-plan").classList.remove("hidden");
  $("#img-plan-expl").textContent = p.explanation || "";
  $("#img-plan-pos").textContent = p.prompt;
  $("#img-plan-neg").textContent = p.negative_prompt ? `Негатив: ${p.negative_prompt}` : "";
  const guideTag = p.guide_file ? (p.guide_from_file ? ` · гайд ${p.guide_file}` : " · базовый гайд") : "";
  $("#img-plan-meta").textContent = `${p.width}×${p.height} · ${p.steps} шагов · CFG ${p.cfg_scale} · ${p.sampler_name}${guideTag}`;
}

let heroSeq = 0;

async function deleteGalleryImage(rec) {
  const ok = await ask({
    title: "Удалить картинку?",
    text: "Изображение будет удалено из вашей галереи без возможности восстановления.",
    ok: "Удалить",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/image/${encodeURIComponent(rec.id)}`, { method: "DELETE" });
    gallery = gallery.filter((x) => x.id !== rec.id);
    renderGallery();
    if (gallery.length) {
      showHero(gallery[0]);
    } else {
      $("#img-hero").replaceChildren(
        el("div", { class: "placeholder" }, icon("image", 30), el("p", { text: "Здесь появится картинка" }))
      );
    }
    toast("Картинка удалена");
  } catch (e) {
    toast(e.message || "Не удалось удалить картинку", true);
  }
}

let currentHeroRec = null;

async function showHero(rec) {
  currentHeroRec = rec;
  const box = $("#img-hero");
  const seq = ++heroSeq;
  const dlFill = el("div", { class: "hero-dl-fill" });
  const dlMeta = el("span", { class: "hero-dl-meta", text: "0%" });
  box.replaceChildren(
    el(
      "div",
      { class: "placeholder hero-dl-wrap" },
      icon("image", 30),
      el("p", { text: "Загружаю картинку…" }),
      el("div", { class: "hero-dl-bar" }, dlFill),
      dlMeta
    )
  );
  const onDlProgress = ({ pct, loaded, total }) => {
    if (seq !== heroSeq) return;
    if (pct > 0) dlFill.style.width = `${Math.min(100, pct)}%`;
    if (total > 0) {
      dlMeta.textContent = `${Math.min(100, pct)}% · ${Math.round(loaded / 1024)} / ${Math.round(total / 1024)} КБ`;
    } else if (loaded > 0) {
      dlMeta.textContent = `${Math.round(loaded / 1024)} КБ`;
    }
  };
  let u;
  try {
    if (rec.incognito) {
      if (!rec._blobUrl && rec.asset_url) {
        rec._blobUrl = await fetchIncognitoBlobUrl(rec.asset_url, onDlProgress);
      }
      u = rec._blobUrl;
      if (!u) throw new Error("Изображение уже недоступно");
    } else {
      // выдаём исходную сгенерированную картинку без урезания и пересжатия
      u = await fileUrl(rec.id, "", onDlProgress);
    }
  } catch (e) {
    if (seq !== heroSeq) return;
    box.replaceChildren(
      el(
        "div",
        { class: "placeholder" },
        icon("image", 30),
        el("p", { text: "Не удалось загрузить картинку" }),
        el("button", { class: "btn small primary", type: "button", onclick: () => showHero(rec) }, icon("refresh", 14), "Повторить")
      )
    );
    return;
  }
  if (seq !== heroSeq) return;
  const dlName = `image_${rec.seed || rec.id}.png`;
  const modelName = rec.model_label || (rec.model || "").replace(/\.safetensors$/, "");
  const metaBase = isAdmin
    ? `${modelName} · ${rec.width}×${rec.height} · ${rec.steps} шагов · CFG ${rec.cfg_scale} · seed ${rec.seed}`
    : `${modelName} · ${rec.width}×${rec.height}`;
  const metaText = rec.incognito ? `Инкогнито (не сохранено) · ${metaBase}` : metaBase;
  const img = el("img", {
    alt: rec.prompt || "",
    src: u,
    onclick: () => lightbox(u, { alt: rec.prompt || "", downloadName: dlName }),
  });
  const meta = el(
    "div",
    { class: "hero-meta" },
    el("div", { class: "small muted", text: metaText }),
    el(
      "div",
      { class: "row wrap" },
      el("button", { class: "btn", type: "button", onclick: () => copyImage(u) }, icon("copy", 15), "Копировать"),
      el("button", { class: "btn", type: "button", onclick: () => openImageEditor(u, { downloadName: dlName }) }, icon("pen", 15), "Рисовать"),
      el("button", { class: "btn", type: "button", onclick: () => lightbox(u, { alt: rec.prompt || "", downloadName: dlName }) }, icon("zoomIn", 15), "Приблизить"),
      el("a", { class: "btn", href: u, download: dlName }, icon("download", 15), "Скачать"),
      isAdmin ? el("button", { class: "btn", type: "button", onclick: () => { $("#img-seed").value = rec.seed; toast(`Seed ${rec.seed} подставлен`); } }, icon("lock", 15), "Этот seed") : null,
      isAdmin && rec.prompt ? el("button", { class: "btn", type: "button", onclick: () => copyText(rec.prompt, "Промпт скопирован") }, icon("copy", 15), "Промпт") : null,
      rec.incognito
        ? el("button", { class: "btn ghost", type: "button", onclick: () => clearHeroIncognito() }, icon("close", 15), "Скрыть")
        : el("button", { class: "btn ghost danger-text", type: "button", id: "btn-img-delete", onclick: () => deleteGalleryImage(rec) }, icon("trash", 15), "Удалить")
    )
  );
  box.replaceChildren(img, meta);
}

function clearHeroIncognito() {
  if (!currentHeroRec?.incognito) return;
  currentHeroRec = null;
  if (gallery.length) {
    showHero(gallery[0]);
  } else {
    $("#img-hero")?.replaceChildren(
      el("div", { class: "placeholder" }, icon("image", 30), el("p", { text: "Здесь появится картинка" }))
    );
  }
}

window.addEventListener("nh:incognito", ({ detail }) => {
  if (!detail?.enabled) {
    clearHeroIncognito();
    // удаляем загруженные в инкогнито, но ещё не отправленные фото-референсы
    const stale = refPhotos.filter((r) => r.id && !r.loading);
    if (stale.length) {
      for (const r of stale) {
        api(`/api/files/${encodeURIComponent(r.id)}`, { method: "DELETE" }).catch(() => {});
        if (r.url) try { URL.revokeObjectURL(r.url); } catch {}
      }
      refPhotos = [];
      renderRefPhotos();
    }
  }
});

function renderGallery() {
  const grid = $("#img-gallery");
  if (!gallery.length) {
    grid.replaceChildren(el("p", { class: "muted small", text: "Пока пусто." }));
    return;
  }
  grid.replaceChildren(
    ...gallery.map((rec) => {
      // без loading="lazy": в iOS Safari асинхронный blob-URL с lazy часто остаётся серым квадратом
      const img = el("img", { alt: rec.prompt || "" });
      fileUrl(rec.id, "?thumb=1").then((u) => (img.src = u)).catch(() => {});
      return el("button", {
        class: "gal-card", type: "button", title: rec.prompt || "",
        onclick: () => {
          showHero(rec);
          $("#img-hero").scrollIntoView({ behavior: "smooth", block: "start" });
        },
      }, img);
    })
  );
}
