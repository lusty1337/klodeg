// режим "Админка": модель, доступ гостей, онлайн-статус, апелляции, живой инспектор чатов, пользователи и квоты
import { api, fileUrl } from "./api.js";
import { $, el, icon, toast, fmtTokens, fmtReset, fmtDateTime, fmtLastSeen, ask, renderMarkdown, lightbox, isMobile, copyText } from "./ui.js";

let me = null;
let onLockChange = () => {};
let llmTimer = 0;
let adminTimer = 0;
let inspTimer = 0;
let adminBusy = false;
let inspBusy = false;
let benchBusy = false;
let llmReady = false;
let llmState = "offline";
let llmProfile = "";
let llmProfiles = [];
let profileBusy = false;
let tunnelBusy = false;
let tunnelPollTimer = 0;
let tunnelCurUrl = "";
let tunnelActiveProvider = "";
let lastUsersKey = "";
let lastPendingKey = "";
let userRefs = new Map();
let imageModelCatalog = [];
let detailUserId = null;
let detailRefs = null;
let inspUser = null;
let inspChatId = null;
let inspChats = [];
let inspImages = [];
let inspActiveImage = null;
let inspTab = "chats";
let inspAdminHidden = false;
let lastInspListKey = "";
let lastInspThreadKey = "";
let lastInspImagesKey = "";
let lastInspLiveImgKey = "";

const LLM_STATE = {
  ready: ["on", "Работает"],
  loading: ["warn", "Загружается"],
  offline: ["", "Выгружена"],
};

const BAN_META = {
  active: ["on", "Активен"],
  suspended: ["err", "Приостановлен"],
  appeal_pending: ["warn", "Апелляция"],
  permanently_closed: ["err", "Закрыт навсегда"],
};

export function initAdmin(opts) {
  onLockChange = opts.onLockChange;
  $("#lock-toggle").addEventListener("change", toggleLock);
  $("#btn-add-user").addEventListener("click", addUser);
  $("#btn-llm-refresh").addEventListener("click", loadLlm);
  $("#btn-llm-bench")?.addEventListener("click", runLlmBench);
  $("#btn-tunnel-refresh")?.addEventListener("click", () => loadTunnel(true));
  $("#btn-tunnel-copy")?.addEventListener("click", () => {
    if (tunnelCurUrl) copyText(tunnelCurUrl, "Адрес туннеля скопирован");
  });
  $("#btn-admin-cancel-img")?.addEventListener("click", () => cancelActiveImageJob($("#btn-admin-cancel-img")));
  window.addEventListener("nh:status", (ev) => {
    renderAdminActiveImage(ev.detail?.active_image_job || null, Number(ev.detail?.image_queue_len || 0));
  });
  $("#insp-tab-chats")?.addEventListener("click", () => switchInspTab("chats"));
  $("#insp-tab-images")?.addEventListener("click", () => switchInspTab("images"));
  $("#insp-clear-section")?.addEventListener("click", () => clearInspScope(inspTab === "images" ? "images" : "chats"));
  $("#insp-clear-all")?.addEventListener("click", () => clearInspScope("all"));
  $("#content-filter-global")?.addEventListener("change", async (e) => {
    const enabled = Boolean(e.target.checked);
    try {
      await api("/api/admin/content-filter", { method: "POST", body: { global_enabled: enabled } });
      toast(enabled ? "Глобальный фильтр контента включён" : "Глобальный фильтр контента выключен");
      refreshAdminQuiet();
    } catch (err) {
      e.target.checked = !enabled;
      toast(err.message, true);
    }
  });
  $("#content-filter-incognito")?.addEventListener("change", async (e) => {
    const enabled = Boolean(e.target.checked);
    try {
      await api("/api/admin/content-filter", { method: "POST", body: { incognito_enabled: enabled } });
      toast(enabled ? "Фильтр в режиме инкогнито включён" : "Фильтр в режиме инкогнито выключен");
    } catch (err) {
      e.target.checked = !enabled;
      toast(err.message, true);
    }
  });
  $("#btn-save-filter-rules")?.addEventListener("click", async () => {
    const rules = ($("#content-filter-rules")?.value || "").trim();
    try {
      const cfg = await api("/api/admin/content-filter", { method: "POST", body: { rules } });
      if ($("#content-filter-rules")) $("#content-filter-rules").value = cfg.rules || "";
      toast("Правила фильтра сохранены");
    } catch (err) {
      toast(err.message, true);
    }
  });
  $("#btn-storage-refresh")?.addEventListener("click", () => loadStorageInfo(true));
  $("#btn-purge-all-cats")?.addEventListener("click", () => {
    document.querySelectorAll('#purge-cats-grid input[type="checkbox"]').forEach((c) => { c.checked = true; });
  });
  $("#btn-purge-none-cats")?.addEventListener("click", () => {
    document.querySelectorAll('#purge-cats-grid input[type="checkbox"]').forEach((c) => { c.checked = false; });
  });
  $("#btn-purge-run")?.addEventListener("click", runStoragePurge);
  $("#btn-llm-start").addEventListener("click", async () => {
    $("#btn-llm-start").disabled = true;
    try {
      await api("/api/admin/llm/start", { method: "POST" });
      toast("Модель загружается…");
      await loadLlm();
      pollLlm();
    } catch (e) {
      $("#btn-llm-start").disabled = false;
      toast(e.message, true);
    }
  });
  $("#btn-llm-stop").addEventListener("click", async () => {
    $("#btn-llm-stop").disabled = true;
    try {
      await api("/api/admin/llm/stop", { method: "POST" });
      clearInterval(llmTimer);
      toast("Модель выгружена, память свободна");
      await loadLlm();
      window.dispatchEvent(new CustomEvent("nh:refresh-status"));
    } catch (e) {
      toast(e.message, true);
      loadLlm();
    }
  });
  const chatsDlg = $("#chats-dialog");
  $("#insp-close").addEventListener("click", () => chatsDlg.close());
  chatsDlg.addEventListener("close", stopInspPoll);
  const udDlg = $("#user-detail-dialog");
  $("#ud-close")?.addEventListener("click", () => udDlg.close());
  udDlg?.addEventListener("close", () => {
    detailUserId = null;
    detailRefs = null;
  });
  $("#insp-refresh")?.addEventListener("click", () => refreshInspQuiet(true));
  $("#insp-back")?.addEventListener("click", () => {
    $("#insp-body").dataset.mobileStep = "list";
  });
  $("#insp-ban-btn").addEventListener("click", async () => {
    if (!inspUser) return;
    const isBanned = inspUser.ban_status && inspUser.ban_status !== "active";
    const ok = isBanned
      ? await setBanStatus(inspUser, "active")
      : await suspendPrompt(inspUser);
    if (ok) {
      await openUserChats(inspUser);
      loadAdmin(me, !$("#lock-toggle").checked);
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (me && !$(".view-admin").classList.contains("hidden")) refreshAdminQuiet();
    if (chatsDlg.open && inspUser) refreshInspQuiet(false);
  });
}

function presenceText(u) {
  if (u.online) {
    if (u.image_generating) return "Онлайн · рисует картинку…";
    return u.generating ? "Онлайн · печатает…" : "Онлайн";
  }
  return u.last_seen ? `Был(а): ${fmtLastSeen(u.last_seen)}` : "Ещё не заходил";
}

function renderAdminActiveImage(job, queueLen = 0) {
  const card = $("#admin-forge-active-card");
  if (!card) return;
  const active = Boolean(job && !job.finished);
  card.classList.toggle("hidden", !active);
  if (!active) return;
  const isPriv = Boolean(job.private);
  const who = isPriv ? "" : (job.username ? ` · ${job.username}` : "");
  const qTag = queueLen > 0 ? ` · в очереди: ${queueLen}` : "";
  $("#admin-forge-active-title").textContent = job.kind === "warmup"
    ? `Прогрев Forge${who}`
    : (isPriv ? `Приватная генерация картинки${qTag}` : `Генерация картинки${who}${qTag}`);
  const req = isPriv
    ? "Пользователь отключил сбор данных · детали скрыты"
    : (job.request_text ? `«${job.request_text.slice(0, 140)}${job.request_text.length > 140 ? "…" : ""}»` : (job.text || "Выполняется…"));
  $("#admin-forge-active-prompt").textContent = (!isPriv && job.text && job.request_text) ? `${job.text} · ${req}` : req;
  const pct = Math.max(0, Math.min(100, Number(job.progress) || 0));
  $("#admin-forge-active-pct").textContent = `${pct}%`;
  $("#admin-forge-active-bar").style.width = `${pct}%`;
}

async function cancelActiveImageJob(btn = null) {
  if (btn) btn.disabled = true;
  try {
    await api("/api/image/cancel", { method: "POST", body: { force: false } });
    toast("Отменяю генерацию картинки…");
    renderAdminActiveImage(null);
    window.dispatchEvent(new CustomEvent("nh:refresh-status"));
    if (inspUser && $("#chats-dialog")?.open) {
      setTimeout(() => refreshInspQuiet(false), 600);
    }
    setTimeout(() => {
      if (me && !$(".view-admin").classList.contains("hidden")) {
        loadLlm();
        refreshAdminQuiet();
      }
    }, 800);
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function applyPresence(node, u) {
  if (!node) return;
  const on = Boolean(u.online);
  node.className = `user-presence${on ? " online" : ""}`;
  node.replaceChildren(el("i", { class: `dot${on ? " on" : ""}` }), el("span", { text: presenceText(u) }));
}

function usageTexts(us) {
  const u5 = `5 ч: ${fmtTokens(us.used_5h)}${us.limit_5h != null ? ` / ${fmtTokens(us.limit_5h)} (${us.pct_5h}%)` : ""}${us.reset_5h ? ` · сброс ${fmtReset(us.reset_5h)}` : ""}`;
  const uw = `Неделя: ${fmtTokens(us.used_week)}${us.limit_week != null ? ` / ${fmtTokens(us.limit_week)} (${us.pct_week}%)` : ""}${us.reset_week ? ` · сброс ${fmtReset(us.reset_week, true)}` : ""}`;
  const uImg = (us.limit_images_5h != null || (us.used_img_5h || 0) > 0)
    ? `Картинки (5 ч): ${us.used_img_5h || 0}${us.limit_images_5h != null ? ` / ${us.limit_images_5h}` : ""}${us.reset_img_5h ? ` · сброс ${fmtReset(us.reset_img_5h)}` : ""}`
    : "";
  return [u5, uw, uImg];
}

function startAdminPoll() {
  clearInterval(adminTimer);
  // мягкое фоновое обновление онлайна, счётчиков чатов, квот и апелляций без перезагрузки страницы
  adminTimer = setInterval(() => {
    if ($(".view-admin").classList.contains("hidden")) {
      clearInterval(adminTimer);
      adminTimer = 0;
      return;
    }
    if (!document.hidden) refreshAdminQuiet();
  }, 5000);
}

async function refreshAdminQuiet() {
  if (!me || adminBusy) return;
  adminBusy = true;
  try {
    const [users] = await Promise.all([
      api("/api/admin/users"),
      loadTunnel(false),
    ]);
    renderPendingUsers(users);
    renderAppeals(users);
    syncUsers(users);
    window.dispatchEvent(new CustomEvent("nh:appeals-updated"));
  } catch {
    // тихий фоновый опрос не спамит тостами при кратковременном обрыве
  } finally {
    adminBusy = false;
  }
}

export async function loadAdmin(currentUser, aiLocked) {
  me = currentUser;
  setLocked(aiLocked);
  loadLlm().then((st) => {
    if (st === "loading") pollLlm();
  });
  loadTunnel(false);
  loadContentFilter();
  loadStorageInfo(false);
  startAdminPoll();
  try {
    const [users, imgModels] = await Promise.all([
      api("/api/admin/users"),
      api("/api/admin/image-models").catch(() => imageModelCatalog),
    ]);
    if (Array.isArray(imgModels)) imageModelCatalog = imgModels;
    renderPendingUsers(users, true);
    renderAppeals(users);
    syncUsers(users, true);
    window.dispatchEvent(new CustomEvent("nh:appeals-updated"));
  } catch (e) {
    toast(e.message, true);
  }
}

const TUNNEL_STATE = {
  connected: ["on", "Подключён"],
  connecting: ["warn", "Подключаюсь…"],
  reconnecting: ["warn", "Переподключение…"],
  stopped: ["", "Не запущен"],
};

const TUNNEL_NAMES = {
  pinggy: "Pinggy (SSH)",
  "cloudflared:http2": "Cloudflare HTTP/2",
  "cloudflared:quic": "Cloudflare QUIC",
  "localhost.run": "localhost.run (SSH)",
};

async function loadTunnel(showErr = false) {
  try {
    const d = await api("/api/admin/tunnel");
    renderTunnel(d);
    return d;
  } catch (e) {
    if (showErr) toast(e.message, true);
    return null;
  }
}

function renderTunnel(d) {
  if (!d) return;
  const tag = $("#tunnel-state");
  const meta = $("#tunnel-active-meta");
  const errEl = $("#tunnel-error");
  const urlRow = $("#tunnel-url-row");
  const urlEl = $("#tunnel-url");
  const box = $("#tunnel-providers");
  if (!tag || !meta || !box) return;

  const stKey = d.running ? (d.status || "connecting") : "stopped";
  const [cls, stTxt] = TUNNEL_STATE[stKey] || TUNNEL_STATE.stopped;
  tag.className = `status-tag ${cls}`;
  tag.textContent = stTxt;

  const activeId = d.provider || d.configured || "";
  tunnelActiveProvider = activeId;
  const activeName = TUNNEL_NAMES[activeId] || activeId || "не выбран";
  const cfgName = TUNNEL_NAMES[d.configured] || d.configured || "";
  const parts = [];
  if (d.running) {
    parts.push(`Сейчас: ${activeName}`);
    if (d.configured && d.provider && d.provider !== d.configured) {
      parts.push(`резерв вместо ${cfgName}`);
    }
    if (d.published) parts.push("Gist обновлён");
    else if (d.url) parts.push("обновляю Gist…");
  } else {
    parts.push(`Выбран по умолчанию: ${cfgName || activeName}`);
    parts.push("запусти run_public.bat для туннеля");
  }
  meta.textContent = parts.join(" · ");
  if (errEl) errEl.textContent = d.error || "";

  tunnelCurUrl = d.url || "";
  if (urlRow && urlEl) {
    urlRow.classList.toggle("hidden", !tunnelCurUrl);
    urlEl.textContent = tunnelCurUrl;
    urlEl.title = tunnelCurUrl;
  }

  const list = Array.isArray(d.providers) ? d.providers : [];
  const key = list.map((p) => p.id).join("|");
  if (box.dataset.key !== key) {
    box.dataset.key = key;
    box.replaceChildren(
      ...list.map((p) =>
        el("button", {
          type: "button",
          "data-id": p.id,
          title: p.desc || p.label,
          text: p.label,
          onclick: () => switchTunnel(p.id, p.label),
        })
      )
    );
  }
  const selectedId = d.running ? (d.provider || d.configured) : d.configured;
  for (const b of box.children) {
    b.setAttribute("aria-pressed", String(b.dataset.id === selectedId));
    b.disabled = tunnelBusy;
  }
}

function pollTunnelQuick() {
  clearInterval(tunnelPollTimer);
  let n = 0;
  tunnelPollTimer = setInterval(async () => {
    if ($(".view-admin").classList.contains("hidden") || ++n > 15) {
      clearInterval(tunnelPollTimer);
      tunnelPollTimer = 0;
      return;
    }
    const d = await loadTunnel(false);
    if (d && d.status === "connected" && d.url && d.published) {
      clearInterval(tunnelPollTimer);
      tunnelPollTimer = 0;
    }
  }, 2000);
}

async function switchTunnel(providerId, label) {
  if (tunnelBusy) return;
  if (providerId === tunnelActiveProvider) {
    const ok = await ask({
      title: `Переподключить ${label}?`,
      text: "Туннель пересоздаст соединение и выдаст новый публичный адрес.",
      ok: "Переподключить",
    });
    if (!ok) return;
  }
  tunnelBusy = true;
  const box = $("#tunnel-providers");
  if (box) for (const b of box.children) b.disabled = true;
  try {
    const d = await api("/api/admin/tunnel", { method: "POST", body: { provider: providerId } });
    renderTunnel(d);
    toast(d.running ? `Переключаю туннель на ${label}…` : `Сохранён канал ${label} (заработает при запуске run_public.bat)`);
    if (d.running) pollTunnelQuick();
  } catch (e) {
    toast(e.message, true);
  } finally {
    tunnelBusy = false;
    loadTunnel(false);
  }
}

function pollLlm() {
  clearInterval(llmTimer);
  let n = 0;
  llmTimer = setInterval(async () => {
    if ($(".view-admin").classList.contains("hidden")) {
      clearInterval(llmTimer);
      return;
    }
    const st = await loadLlm();
    ++n;
    // на первых 2 тиках не обрываем опрос, если llama-server ещё только стартует
    if (st === "ready" || (st === "offline" && n >= 2) || n > 240) {
      clearInterval(llmTimer);
      window.dispatchEvent(new CustomEvent("nh:refresh-status"));
    }
  }, 2000);
}

async function loadLlm() {
  try {
    const d = await api("/api/admin/llm");
    const key = d.paused ? (d.pause_reason === "demucs" ? "paused_demucs" : "paused") : d.state;
    const [cls, text] = key === "paused_demucs"
      ? ["warn", "Пауза: Demucs в VRAM"]
      : key === "paused"
        ? ["warn", "Пауза: рисуется картинка"]
        : LLM_STATE[key] || LLM_STATE.offline;
    const tag = $("#llm-state");
    tag.className = `status-tag ${cls}`;
    tag.textContent = text;
    const mins = Math.floor((d.uptime || 0) / 60);
    const secs = (d.uptime || 0) % 60;
    const ramGb = d.rss_mib != null ? ` · в ОЗУ ${(d.rss_mib / 1024).toFixed(1)} ГБ` : "";
    const suffix = d.state === "ready" && d.uptime
      ? ` · работает ${mins || 1} мин${ramGb}`
      : d.state === "loading"
        ? ` · грузится ${mins ? `${mins} мин ` : ""}${secs} с${ramGb} (первый старт с SSD ~1–1.5 мин)`
        : "";
    $("#llm-model-name").textContent = d.model + suffix;
    $("#llm-problem").textContent = d.problem || (d.state === "offline" && d.last_error ? d.last_error : "");
    $("#llm-cmd").textContent = d.cmd || "";
    $("#llm-log").textContent = d.log || "Лог пуст: модель ещё не запускалась.";
    $("#btn-llm-start").disabled = !d.managed || d.state !== "offline" || Boolean(d.problem);
    $("#btn-llm-stop").disabled = !d.managed || d.state === "offline";
    llmReady = d.state === "ready" && !d.paused;
    llmState = d.state;
    renderLlmProfiles(d);
    renderAdminActiveImage(d.active_image_job || null, Number(d.image_queue_len || 0));
    const benchBtn = $("#btn-llm-bench");
    if (benchBtn) benchBtn.disabled = benchBusy || !llmReady;
    return d.state;
  } catch (e) {
    toast(e.message, true);
  }
}

function renderLlmProfiles(d) {
  const box = $("#llm-profile");
  if (!box || !Array.isArray(d.profiles)) return;
  llmProfiles = d.profiles;
  llmProfile = d.profile;
  const key = d.profiles.map((p) => p.id).join("|");
  if (box.dataset.key !== key) {
    box.dataset.key = key;
    box.style.gridTemplateColumns = `repeat(${d.profiles.length}, minmax(0, 1fr))`;
    box.replaceChildren(
      ...d.profiles.map((p) =>
        el("button", {
          type: "button",
          "data-id": p.id,
          title: `${p.label}${p.size_gb ? ` · ${p.size_gb} ГБ` : ""}`,
          text: p.short,
          onclick: () => switchLlmProfile(p.id),
        })
      )
    );
  }
  for (const b of box.children) {
    b.setAttribute("aria-pressed", String(b.dataset.id === d.profile));
    b.disabled = profileBusy || d.paused;
  }
}

async function switchLlmProfile(id) {
  if (profileBusy || id === llmProfile) return;
  const prof = llmProfiles.find((p) => p.id === id);
  const label = prof?.label || id;
  if (llmState !== "offline") {
    const ok = await ask({
      title: `Переключить на ${label}?`,
      text: "Текущая модель выгрузится, выбранная загрузится заново (около минуты).",
      ok: "Переключить",
    });
    if (!ok) return;
  }
  profileBusy = true;
  const box = $("#llm-profile");
  if (box) for (const b of box.children) b.disabled = true;
  try {
    const r = await api("/api/admin/llm/profile", { method: "POST", body: { profile: id } });
    toast(r.restarted ? `Загружается ${label}…` : `Выбрана ${label}`);
    profileBusy = false;
    await loadLlm();
    if (r.restarted) pollLlm();
    window.dispatchEvent(new CustomEvent("nh:refresh-status"));
  } catch (e) {
    toast(e.message, true);
  } finally {
    profileBusy = false;
    loadLlm();
  }
}

async function runLlmBench() {
  if (benchBusy) return;
  const box = $("#llm-bench");
  const btn = $("#btn-llm-bench");
  const valEl = $("#llm-bench-tps");
  const metaEl = $("#llm-bench-meta");
  benchBusy = true;
  box?.classList.add("is-busy");
  if (btn) btn.disabled = true;
  const prevVal = valEl.textContent;
  valEl.textContent = "…";
  metaEl.textContent = "Идёт тестовая генерация…";
  try {
    const r = await api("/api/admin/llm/bench", { method: "POST" });
    valEl.textContent = Number(r.gen_tps || 0).toFixed(1);
    const parts = [
      `1-й токен ${(r.ttft_ms / 1000).toFixed(2)} с`,
      `${r.tokens} ток за ${(r.total_ms / 1000).toFixed(1)} с`,
    ];
    if (r.prompt_tps) parts.push(`промпт ${r.prompt_tps} ток/с`);
    metaEl.textContent = parts.join(" · ");
  } catch (e) {
    valEl.textContent = prevVal;
    metaEl.textContent = e.message || "Не удалось замерить скорость";
    toast(e.message, true);
  } finally {
    benchBusy = false;
    box?.classList.remove("is-busy");
    if (btn) btn.disabled = !llmReady;
  }
}

function setLocked(v) {
  $("#lock-toggle").checked = !v;
  $("#lock-text").textContent = v
    ? "Сейчас ИИ отвечает только администраторам. Гости видят интерфейс, но запросы не проходят."
    : "Гости могут пользоваться ИИ в рамках своих лимитов.";
  onLockChange(v);
}

async function toggleLock() {
  const locked = !$("#lock-toggle").checked;
  try {
    const r = await api("/api/admin/lock", { method: "POST", body: { locked } });
    setLocked(r.ai_locked);
    toast(r.ai_locked ? "Доступ гостей закрыт" : "Доступ гостей открыт");
  } catch (e) {
    toast(e.message, true);
    setLocked(!locked);
  }
}

async function patch(user, body) {
  try {
    Object.assign(user, await api(`/api/admin/users/${user.id}`, { method: "PATCH", body }));
    toast("Сохранено");
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

async function setBanStatus(user, status, reason = null) {
  try {
    const body = reason !== null ? { status, reason } : { status };
    Object.assign(user, await api(`/api/admin/users/${user.id}/ban`, { method: "POST", body }));
    const labels = {
      active: `Приостановка для ${user.username} отозвана`,
      suspended: `Аккаунт ${user.username} приостановлен`,
      permanently_closed: `Аккаунт ${user.username} закрыт навсегда`,
    };
    toast(labels[status] || "Статус обновлён");
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

async function suspendPrompt(user) {
  const r = await ask({
    title: `Приостановить ${user.username}?`,
    text: "Пользователь увидит экран приостановки Claude и сможет отправить апелляцию.",
    ok: "Приостановить",
    danger: true,
    fields: [{ name: "reason", label: "Заметка для себя (пользователь её не увидит)", placeholder: "например: нарушение устных правил" }],
  });
  if (!r) return false;
  return setBanStatus(user, "suspended", r.reason || "");
}

function renderAppeals(users) {
  const pending = users.filter((u) => u.ban_status === "appeal_pending");
  const card = $("#appeals-card");
  card.classList.toggle("hidden", pending.length === 0);
  $("#appeals-count").textContent = String(pending.length);
  if (!pending.length) return;

  $("#appeals-list").replaceChildren(
    ...pending.map((u) =>
      el(
        "div",
        { class: "appeal-card" },
        el(
          "div",
          { class: "appeal-meta" },
          el("div", { class: "row" }, el("strong", { text: u.username }), u.ban_reason ? el("span", { class: "hint", text: `· заметка: ${u.ban_reason}` }) : null),
          el("span", { class: "hint", text: u.appeal_at ? fmtDateTime(u.appeal_at) : "" })
        ),
        el("div", { class: "appeal-text", text: u.appeal_text || "(пустое обращение)" }),
        el(
          "div",
          { class: "user-actions" },
          el("button", {
            class: "btn", type: "button",
            onclick: () => openUserChats(u),
          }, icon("chat", 15), `Чаты (${u.chat_count || 0})`),
          el("button", {
            class: "btn primary", type: "button",
            onclick: async () => {
              if (await setBanStatus(u, "active")) loadAdmin(me, !$("#lock-toggle").checked);
            },
          }, icon("check", 15), "Отозвать приостановку"),
          el("button", {
            class: "btn danger", type: "button",
            onclick: async () => {
              if (!(await ask({
                title: `Отклонить запрос ${u.username}?`,
                text: "У пользователя появится экран «Ваш аккаунт останется закрытым» без повторной апелляции.",
                ok: "Закрыть навсегда",
                danger: true,
              }))) return;
              if (await setBanStatus(u, "permanently_closed")) loadAdmin(me, !$("#lock-toggle").checked);
            },
          }, icon("lock", 15), "Закрыть навсегда")
        )
      )
    )
  );
}

function userStatusMeta(u) {
  const st = u.ban_status || "active";
  if (st !== "active") return BAN_META[st] || BAN_META.suspended;
  if (u.role !== "admin" && u.approval_status === "pending") return ["warn", "Ожидает"];
  if (u.role !== "admin" && u.approval_status === "rejected") return ["err", "Отклонён"];
  if (u.role !== "admin" && u.ai_disabled) return ["warn", "ИИ выкл."];
  return BAN_META.active;
}

function effectiveAllowedModels(u) {
  if (Array.isArray(u.allowed_image_models)) return new Set(u.allowed_image_models);
  return new Set(imageModelCatalog.filter((m) => !m.admin_only_default).map((m) => m.filename));
}

function buildModelPermsBox(u, { livePatch = false, disabled = false } = {}) {
  if (!imageModelCatalog.length) return { node: null, getSelected: () => null, setDisabled: () => {} };
  const admin = u.role === "admin";
  const curSet = admin ? new Set(imageModelCatalog.map((m) => m.filename)) : effectiveAllowedModels(u);
  const boxes = [];
  const list = el("div", { class: "model-perm-grid" });
  for (const m of imageModelCatalog) {
    const cb = el("input", {
      type: "checkbox",
      checked: admin || curSet.has(m.filename),
      disabled: admin || disabled,
    });
    cb.dataset.modelId = m.filename;
    if (livePatch && !admin) {
      cb.addEventListener("change", async () => {
        const chosen = boxes.filter((b) => b.checked).map((b) => b.dataset.modelId);
        const ok = await patch(u, { allowed_image_models: chosen });
        if (!ok) cb.checked = !cb.checked;
        else u.allowed_image_models = chosen;
      });
    }
    boxes.push(cb);
    const shortName = m.guest_label || m.label;
    const tag = m.engine === "sdcpp" ? (m.installed ? " · sd.cpp" : " · качается") : "";
    list.append(el("label", { class: "switch compact", title: m.label }, cb, el("span"), `${shortName}${tag}`));
  }
  const wrap = el(
    "div",
    { class: "model-perms-wrap" },
    el("div", { class: "model-perms-label", text: "Доступные модели генерации" }),
    list
  );
  return {
    node: wrap,
    getSelected: () => boxes.filter((b) => b.checked).map((b) => b.dataset.modelId),
    setDisabled: (off) => {
      if (admin) return;
      for (const b of boxes) b.disabled = Boolean(off);
    },
  };
}

function renderPendingUsers(users, force = false) {
  const pending = users.filter((u) => u.role !== "admin" && u.approval_status === "pending");
  const card = $("#pending-users-card");
  if (!card) return;
  card.classList.toggle("hidden", pending.length === 0);
  $("#pending-users-count").textContent = String(pending.length);
  const key = pending.map((u) => u.id).join("|");
  if (!force && key === lastPendingKey) return;
  lastPendingKey = key;
  if (!pending.length) {
    $("#pending-users-list").replaceChildren();
    return;
  }

  $("#pending-users-list").replaceChildren(
    ...pending.map((u) => {
      const cbThink = el("input", { type: "checkbox", checked: u.perms?.think !== false });
      const cbImg = el("input", { type: "checkbox", checked: Boolean(u.perms?.image) });
      const cbImgHq = el("input", { type: "checkbox", checked: false, disabled: !cbImg.checked });
      const cbVoice = el("input", { type: "checkbox", checked: false });
      const cbYolo = el("input", { type: "checkbox", checked: false });
      const cbStems = el("input", { type: "checkbox", checked: false });
      const cbMusic = el("input", { type: "checkbox", checked: false });
      const cbVoiceClone = el("input", { type: "checkbox", checked: false });
      const cbApi = el("input", { type: "checkbox", checked: false });
      const inLim5 = el("input", { type: "number", min: "0", step: "1000", placeholder: "без лимита", value: u.limit_5h ?? "" });
      const inLimW = el("input", { type: "number", min: "0", step: "1000", placeholder: "без лимита", value: u.limit_week ?? "" });
      const inLimImg = el("input", { type: "number", min: "0", step: "1", placeholder: "без лимита", value: u.limit_images_5h ?? "" });
      const modelPerms = buildModelPermsBox(u, { livePatch: false, disabled: !cbImg.checked });

      cbImg.addEventListener("change", () => {
        cbImgHq.disabled = !cbImg.checked;
        if (!cbImg.checked) cbImgHq.checked = false;
        modelPerms.setDisabled(!cbImg.checked);
      });

      const approveBtn = el("button", {
        class: "btn primary",
        type: "button",
        onclick: async () => {
          approveBtn.disabled = true;
          rejectBtn.disabled = true;
          try {
            await api(`/api/admin/users/${u.id}/approval`, {
              method: "POST",
              body: {
                approve: true,
                perm_think: cbThink.checked,
                perm_image: cbImg.checked,
                perm_image_hq: cbImg.checked && cbImgHq.checked,
                perm_voice: cbVoice.checked,
                perm_yolo: cbYolo.checked,
                perm_stems: cbStems.checked,
                perm_music: cbMusic.checked,
                perm_voice_clone: cbVoiceClone.checked,
                perm_api: cbApi.checked,
                allowed_image_models: cbImg.checked ? modelPerms.getSelected() : null,
                limit_5h: inLim5.value.trim() === "" ? null : Number(inLim5.value),
                limit_week: inLimW.value.trim() === "" ? null : Number(inLimW.value),
                limit_images_5h: inLimImg.value.trim() === "" ? null : Number(inLimImg.value),
              },
            });
            toast(`Доступ для ${u.username} одобрен`);
            lastPendingKey = "";
            loadAdmin(me, !$("#lock-toggle").checked);
          } catch (e) {
            toast(e.message, true);
            approveBtn.disabled = false;
            rejectBtn.disabled = false;
          }
        },
      }, icon("check", 15), "Разрешить");

      const rejectBtn = el("button", {
        class: "btn danger",
        type: "button",
        onclick: async () => {
          rejectBtn.disabled = true;
          approveBtn.disabled = true;
          try {
            await api(`/api/admin/users/${u.id}/approval`, {
              method: "POST",
              body: { approve: false },
            });
            toast(`Заявка ${u.username} отклонена`);
            lastPendingKey = "";
            loadAdmin(me, !$("#lock-toggle").checked);
          } catch (e) {
            toast(e.message, true);
            rejectBtn.disabled = false;
            approveBtn.disabled = false;
          }
        },
      }, icon("close", 15), "Отклонить");

      return el(
        "div",
        { class: "pending-user-card", "data-pending-uid": String(u.id) },
        el(
          "div",
          { class: "pending-user-head" },
          el("div", { class: "avatar", text: u.username.slice(0, 1).toUpperCase() }),
          el(
            "div",
            { class: "pending-user-ident" },
            el("strong", { text: u.username }),
            el("span", { class: "hint", text: u.created_at ? `Зарегистрирован: ${fmtDateTime(u.created_at)}` : "Новая заявка" })
          ),
          el("span", { class: "status-tag warn", text: "Ждёт решения" })
        ),
        el(
          "div",
          { class: "pending-groups" },
          el(
            "div",
            { class: "user-group" },
            el("div", { class: "user-group-title", text: "Чат и ИИ" }),
            el("label", { class: "switch" }, cbThink, el("span"), "Размышления"),
            el(
              "div",
              { class: "grid-2" },
              el("label", { class: "field" }, "Лимит за 5 ч", inLim5),
              el("label", { class: "field" }, "Лимит за неделю", inLimW)
            )
          ),
          el(
            "div",
            { class: "user-group" },
            el("div", { class: "user-group-title", text: "Картинки" }),
            el("div", { class: "user-group-switches" },
              el("label", { class: "switch" }, cbImg, el("span"), "Генерация картинок"),
              el("label", { class: "switch" }, cbImgHq, el("span"), "Детальная генерация")
            ),
            modelPerms.node,
            el("label", { class: "field" }, "Картинок за 5 ч", inLimImg)
          )
        ),
        el(
          "details",
          { class: "more" },
          el("summary", { text: "Дополнительные режимы и API" }),
          el(
            "div",
            { class: "more-body user-group-switches" },
            el("label", { class: "switch" }, cbVoice, el("span"), "Звонок"),
            el("label", { class: "switch" }, cbYolo, el("span"), "Зрение"),
            el("label", { class: "switch" }, cbStems, el("span"), "Стемы"),
            el("label", { class: "switch" }, cbMusic, el("span"), "Музыка"),
            el("label", { class: "switch" }, cbVoiceClone, el("span"), "Клон голоса"),
            el("label", { class: "switch" }, cbApi, el("span"), "Доступ к API")
          )
        ),
        el("div", { class: "user-actions" }, approveBtn, rejectBtn)
      );
    })
  );
}

function permSwitch(u, perm, label, { allowAdminToggle = false, onChanged = null } = {}) {
  const admin = u.role === "admin";
  const box = el("input", {
    type: "checkbox",
    checked: allowAdminToggle ? Boolean(u.perms[perm]) : (admin || Boolean(u.perms[perm])),
    disabled: !allowAdminToggle && admin,
  });
  box.addEventListener("change", async () => {
    const ok = await patch(u, { [`perm_${perm}`]: box.checked });
    if (!ok) {
      box.checked = !box.checked;
      return;
    }
    if (allowAdminToggle && me && u.id === me.id) {
      window.dispatchEvent(new CustomEvent("nh:self-perms-changed", { detail: { [perm]: box.checked } }));
    }
    if (onChanged) onChanged(box.checked);
  });
  return { node: el("label", { class: "switch" }, box, el("span"), label), input: box };
}

function limitField(u, field, label, step = 1000) {
  const input = el("input", { type: "number", min: "0", step: String(step), placeholder: "без лимита", value: u[field] ?? "" });
  input.addEventListener("change", () => {
    const v = input.value.trim();
    patch(u, v === "" ? { [`clear_${field}`]: true } : { [field]: Number(v) });
  });
  return el("label", { class: "field" }, label, input);
}

function chatsBtnLabel(u) {
  const ch = `Чаты (${u.chat_count || 0})`;
  return u.image_count ? `${ch} · Картинки (${u.image_count})` : ch;
}

function userSummaryLine(u) {
  const parts = [presenceText(u)];
  if (u.usage?.limit_5h != null) parts.push(`5 ч: ${u.usage.pct_5h}%`);
  parts.push(`Чаты: ${u.chat_count || 0}`);
  if (u.image_count || u.perms?.image) parts.push(`Картинки: ${u.image_count || 0}`);
  return parts.join(" · ");
}

function syncUsers(users, forceRender = false) {
  // пользователи со статусом pending отображаются отдельно в блоке «Заявки на доступ»
  const listUsers = users.filter((u) => u.role === "admin" || u.approval_status !== "pending");
  const key = listUsers.map((u) => `${u.id}:${u.role}:${u.ban_status || "active"}:${u.approval_status || "approved"}:${u.ai_disabled ? 1 : 0}`).join("|");
  if (!forceRender && key === lastUsersKey && userRefs.size === listUsers.length) {
    for (const u of listUsers) {
      const ref = userRefs.get(u.id);
      if (!ref) continue;
      Object.assign(ref.user, u);
      ref.dotEl.className = `dot${u.online ? " on" : ""}`;
      ref.summaryEl.textContent = userSummaryLine(u);
      if (ref.statusBadge) {
        const [stCls, stLabel] = userStatusMeta(u);
        ref.statusBadge.className = `status-tag ${stCls}`;
        ref.statusBadge.textContent = stLabel;
      }
      if (detailUserId === u.id && detailRefs) {
        syncOpenDetail(u);
      }
    }
    return;
  }
  lastUsersKey = key;
  renderUsers(listUsers);
  if (detailUserId != null) {
    const fresh = listUsers.find((x) => x.id === detailUserId);
    if (fresh && $("#user-detail-dialog")?.open) syncOpenDetail(fresh);
  }
}

function renderUsers(users) {
  userRefs = new Map();
  if (!users.length) {
    $("#users").replaceChildren(el("p", { class: "hint", text: "Пока нет пользователей." }));
    return;
  }
  $("#users").replaceChildren(
    ...users.map((u) => {
      const self = u.id === me.id;
      const [stCls, stLabel] = userStatusMeta(u);
      const isBanned = (u.ban_status || "active") !== "active";
      const dotEl = el("i", { class: `dot${u.online ? " on" : ""}` });
      const summaryEl = el("span", { class: "user-row-meta", text: userSummaryLine(u) });
      const statusBadge = !self ? el("span", { class: `status-tag ${stCls}`, text: stLabel }) : el("span", { class: "status-tag on", text: "Это ты" });

      userRefs.set(u.id, { user: u, dotEl, summaryEl, statusBadge });

      return el(
        "button",
        {
          type: "button",
          class: `user-row${isBanned ? " disabled" : ""}`,
          "data-user-row": String(u.id),
          onclick: () => openUserDetail(u),
        },
        el(
          "div",
          { class: "user-row-avatar" },
          el("div", { class: "avatar", text: u.username.slice(0, 1).toUpperCase() }),
          dotEl
        ),
        el(
          "div",
          { class: "user-row-main" },
          el(
            "div",
            { class: "user-row-top" },
            el("strong", { text: u.username }),
            el("span", { class: "user-row-role", text: u.role === "admin" ? "админ" : "гость" })
          ),
          summaryEl
        ),
        el(
          "div",
          { class: "user-row-right" },
          statusBadge,
          icon("chevronRight", 16)
        )
      );
    })
  );
}

function syncOpenDetail(u) {
  if (!detailRefs) return;
  const [stCls, stLabel] = userStatusMeta(u);
  const badge = $("#ud-status");
  if (badge) {
    badge.className = `status-tag ${stCls}`;
    badge.textContent = stLabel;
  }
  applyPresence($("#ud-presence"), u);
  const [u5, uw, uImg] = usageTexts(u.usage);
  if (detailRefs.u5El) detailRefs.u5El.textContent = u5;
  if (detailRefs.uwEl) detailRefs.uwEl.textContent = uw;
  if (detailRefs.uImgEl) {
    detailRefs.uImgEl.textContent = uImg || "Картинки (5 ч): 0";
    detailRefs.uImgEl.classList.toggle("hidden", !uImg && !u.perms?.image);
  }
  if (detailRefs.chatBtnText) detailRefs.chatBtnText.textContent = chatsBtnLabel(u);
}

function openUserDetail(u) {
  detailUserId = u.id;
  const self = u.id === me.id;
  const isAdminUser = u.role === "admin";
  const st = u.ban_status || "active";
  const isBanned = st !== "active";
  const isRejected = !isAdminUser && u.approval_status === "rejected";

  $("#ud-avatar").textContent = u.username.slice(0, 1).toUpperCase();
  $("#ud-username").textContent = u.username;
  const [stCls, stLabel] = userStatusMeta(u);
  const statusBadge = $("#ud-status");
  statusBadge.className = `status-tag ${stCls}`;
  statusBadge.textContent = self ? "Админ · это ты" : stLabel;
  applyPresence($("#ud-presence"), u);

  const [u5Text, uwText, uImgText] = usageTexts(u.usage);
  const u5El = el("span", { text: u5Text });
  const uwEl = el("span", { text: uwText });
  const uImgEl = el("span", { class: (uImgText || u.perms?.image) ? "" : "hidden", text: uImgText || "Картинки (5 ч): 0" });
  const chatBtnText = el("span", { text: chatsBtnLabel(u) });

  // Группа 1: Чат и ИИ
  let aiControl = null;
  if (!isAdminUser && !self) {
    if (isRejected) {
      aiControl = el(
        "div",
        { class: "user-ai-row" },
        el("span", { class: "user-ai-hint off", text: "Заявка на доступ отклонена" }),
        el("button", {
          class: "btn primary small",
          type: "button",
          onclick: async () => {
            try {
              const updated = await api(`/api/admin/users/${u.id}/approval`, {
                method: "POST",
                body: {
                  approve: true,
                  perm_think: u.perms?.think !== false,
                  perm_image: Boolean(u.perms?.image),
                  perm_image_hq: Boolean(u.perms?.image_hq),
                  perm_voice: Boolean(u.perms?.voice),
                  perm_yolo: Boolean(u.perms?.yolo),
                  perm_stems: Boolean(u.perms?.stems),
                  perm_api: Boolean(u.perms?.api),
                  limit_5h: u.limit_5h,
                  limit_week: u.limit_week,
                  limit_images_5h: u.limit_images_5h,
                },
              });
              Object.assign(u, updated);
              toast(`Доступ для ${u.username} одобрен`);
              openUserDetail(u);
              loadAdmin(me, !$("#lock-toggle").checked);
            } catch (e) {
              toast(e.message, true);
            }
          },
        }, icon("check", 14), "Одобрить доступ")
      );
    } else {
      const aiBox = el("input", { type: "checkbox", checked: !u.ai_disabled });
      const aiHint = el("span", {
        class: `user-ai-hint${u.ai_disabled ? " off" : ""}`,
        text: u.ai_disabled ? "Без бана · запросы заблокированы" : "Может писать в чат",
      });
      aiBox.addEventListener("change", async () => {
        const disabled = !aiBox.checked;
        if (!(await patch(u, { ai_disabled: disabled }))) {
          aiBox.checked = !disabled;
          return;
        }
        u.ai_disabled = disabled;
        aiHint.textContent = disabled ? "Без бана · запросы заблокированы" : "Может писать в чат";
        aiHint.classList.toggle("off", disabled);
        syncOpenDetail(u);
        refreshAdminQuiet();
      });
      aiControl = el("div", { class: "user-ai-row" }, el("label", { class: "switch" }, aiBox, el("span"), "Доступ к ИИ"), aiHint);
    }
  }

  const swThink = permSwitch(u, "think", "Размышления");
  const groupChat = el(
    "section",
    { class: "user-group" },
    el("div", { class: "user-group-title", text: "Чат и ИИ" }),
    aiControl,
    swThink.node,
    el("div", { class: "user-usage-bar" }, u5El, uwEl),
    el(
      "div",
      { class: "grid-2" },
      limitField(u, "limit_5h", "Лимит за 5 ч"),
      limitField(u, "limit_week", "Лимит за неделю")
    ),
    el(
      "div",
      { class: "user-actions" },
      el("button", {
        class: "btn small", type: "button",
        onclick: async () => {
          try {
            await api(`/api/admin/users/${u.id}/reset-usage`, { method: "POST", body: { scope: "5h" } });
            toast("5-часовое окно сброшено");
            await refreshAdminQuiet();
          } catch (e) {
            toast(e.message, true);
          }
        },
      }, icon("refresh", 14), "Сброс 5 ч"),
      el("button", {
        class: "btn small", type: "button",
        onclick: async () => {
          try {
            await api(`/api/admin/users/${u.id}/reset-usage`, { method: "POST", body: { scope: "all" } });
            toast("Вся квота сброшена");
            await refreshAdminQuiet();
          } catch (e) {
            toast(e.message, true);
          }
        },
      }, icon("refresh", 14), "Сброс всего")
    )
  );

  // Группа 2: Картинки (генерация + детальный режим + доступ к конкретным моделям + лимит картинок рядом)
  const swImgHq = permSwitch(u, "image_hq", "Детальная генерация");
  if (!isAdminUser && !u.perms?.image) {
    swImgHq.input.disabled = true;
  }
  const modelPerms = buildModelPermsBox(u, { livePatch: true, disabled: !isAdminUser && !u.perms?.image });
  const swImg = permSwitch(u, "image", "Генерация картинок", {
    onChanged: async (enabled) => {
      if (!isAdminUser) {
        swImgHq.input.disabled = !enabled;
        modelPerms.setDisabled(!enabled);
        if (!enabled && swImgHq.input.checked) {
          swImgHq.input.checked = false;
          await patch(u, { perm_image_hq: false });
        }
      }
      uImgEl.classList.toggle("hidden", !enabled && !uImgText);
    },
  });
  const groupImages = el(
    "section",
    { class: "user-group" },
    el("div", { class: "user-group-title", text: "Картинки" }),
    el("div", { class: "user-group-switches" }, swImg.node, swImgHq.node),
    el("p", { class: "hint", text: "Если детальная генерация выключена — пользователю доступен только быстрый режим (до 20 шагов, компактный размер, без второго прохода)." }),
    modelPerms.node,
    el("div", { class: "user-usage-bar" }, uImgEl),
    limitField(u, "limit_images_5h", "Картинок за 5 ч", 1)
  );

  // Группа 3: Дополнительные режимы
  const swVoice = permSwitch(u, "voice", "Звонок");
  const swYolo = permSwitch(u, "yolo", "Зрение");
  const swStems = permSwitch(u, "stems", "Стемы");
  const swMusic = permSwitch(u, "music", "Музыка");
  const swVoiceClone = permSwitch(u, "voice_clone", "Клон голоса");
  const groupExtra = el(
    "section",
    { class: "user-group" },
    el("div", { class: "user-group-title", text: "Дополнительные режимы" }),
    el("div", { class: "user-group-switches" }, swVoice.node, swYolo.node, swStems.node, swMusic.node, swVoiceClone.node)
  );

  // Группа 4: Аккаунт и API
  const role = el(
    "select",
    { disabled: self, "aria-label": `Роль ${u.username}` },
    el("option", { value: "user", text: "гость (Claude)" }),
    el("option", { value: "admin", text: "админ (NeuroHub)" })
  );
  role.value = u.role;
  role.addEventListener("change", async () => {
    if (await patch(u, { role: role.value })) {
      openUserDetail(u);
      loadAdmin(me, !$("#lock-toggle").checked);
    }
  });
  const swApi = permSwitch(u, "api", "Отображение и доступ к API", { allowAdminToggle: true });

  // Скрыть контент пользователя от админа + индивидуальный фильтр запрещённого контента
  let hideSwitchNode = null;
  let filterFieldNode = null;
  if (!self && !isAdminUser) {
    const cbHide = el("input", { type: "checkbox", checked: Boolean(u.admin_hide_content) });
    cbHide.addEventListener("change", async () => {
      const ok = await patch(u, { admin_hide_content: cbHide.checked });
      if (!ok) {
        cbHide.checked = !cbHide.checked;
        return;
      }
      u.admin_hide_content = cbHide.checked;
      toast(cbHide.checked ? `Контент ${u.username} скрыт от вас` : `Просмотр контента ${u.username} возвращён`);
      refreshAdminQuiet();
    });
    hideSwitchNode = el(
      "div",
      { class: "user-privacy-block" },
      el("label", { class: "switch" }, cbHide, el("span"), "Скрыть чаты и генерации от меня"),
      el("p", { class: "hint", text: "Вы не будете видеть запросы и картинки этого пользователя в инспекторе, даже если он не отключал сбор данных." })
    );

    const selFilter = el(
      "select",
      { "aria-label": `Фильтр контента для ${u.username}` },
      el("option", { value: "inherit", text: "Как глобально (по умолчанию)" }),
      el("option", { value: "on", text: "Всегда включён (блокировать запрещёнку)" }),
      el("option", { value: "off", text: "Всегда выключен (без фильтра)" })
    );
    selFilter.value = u.content_filter_mode || "inherit";
    selFilter.addEventListener("change", async () => {
      const ok = await patch(u, { content_filter_mode: selFilter.value });
      if (!ok) {
        selFilter.value = u.content_filter_mode || "inherit";
        return;
      }
      u.content_filter_mode = selFilter.value;
      toast("Настройка фильтра контента сохранена");
    });
    filterFieldNode = el("label", { class: "field" }, "Фильтр запрещённого контента", selFilter);
  }

  const groupAccount = el(
    "section",
    { class: "user-group" },
    el("div", { class: "user-group-title", text: "Аккаунт, приватность и фильтр" }),
    el("label", { class: "field user-role-field" }, "Роль", role),
    swApi.node,
    hideSwitchNode,
    filterFieldNode,
    el(
      "div",
      { class: "user-actions" },
      el("button", {
        class: "btn small", type: "button",
        onclick: async () => {
          const r = await ask({ title: `Новый пароль для ${u.username}`, fields: [{ name: "pw", type: "text", placeholder: "минимум 4 символа" }], ok: "Сменить" });
          if (r?.pw) patch(u, { password: r.pw });
        },
      }, icon("key", 14), "Пароль"),
      el("button", {
        class: "btn small ghost danger-text", type: "button",
        onclick: async () => {
          if (!(await ask({
            title: `Очистить все данные ${u.username}?`,
            text: "Удалятся все чаты, картинки, музыка, стемы и голоса этого пользователя с диска. Сама учётка сохранится.",
            ok: "Очистить всё",
            danger: true,
          }))) return;
          try {
            await api(`/api/admin/users/${u.id}/data?scope=all`, { method: "DELETE" });
            toast(`Все данные ${u.username} очищены`);
            loadAdmin(me, !$("#lock-toggle").checked);
          } catch (e) {
            toast(e.message, true);
          }
        },
      }, icon("trash", 14), "Очистить данные"),
      self ? null : (
        isBanned
          ? el("button", {
              class: "btn small primary", type: "button",
              onclick: async () => {
                if (await setBanStatus(u, "active")) {
                  openUserDetail(u);
                  loadAdmin(me, !$("#lock-toggle").checked);
                }
              },
            }, icon("play", 14), "Отозвать бан")
          : el("button", {
              class: "btn small danger", type: "button",
              onclick: async () => {
                if (await suspendPrompt(u)) {
                  openUserDetail(u);
                  loadAdmin(me, !$("#lock-toggle").checked);
                }
              },
            }, icon("lock", 14), "Приостановить")
      ),
      self ? null : el("button", {
        class: "btn small ghost danger-text", type: "button",
        onclick: async () => {
          if (!(await ask({ title: `Удалить ${u.username}?`, text: "Удалятся и все его чаты. Отменить нельзя.", ok: "Удалить", danger: true }))) return;
          try {
            await api(`/api/admin/users/${u.id}`, { method: "DELETE" });
            $("#user-detail-dialog")?.close();
            loadAdmin(me, !$("#lock-toggle").checked);
          } catch (e) {
            toast(e.message, true);
          }
        },
      }, icon("trash", 14), "Удалить")
    )
  );

  // Кнопка быстрого перехода к чатам и картинкам сверху
  const topBar = el(
    "div",
    { class: "user-detail-top-actions" },
    el("button", {
      class: "btn block",
      type: "button",
      onclick: () => openUserChats(u),
    }, icon("chat", 16), chatBtnText)
  );

  detailRefs = { u5El, uwEl, uImgEl, chatBtnText };
  $("#ud-body").replaceChildren(topBar, groupChat, groupImages, groupExtra, groupAccount);
  const dlg = $("#user-detail-dialog");
  if (dlg && !dlg.open) dlg.showModal();
}

// ---------------- живой инспектор чатов ----------------
function stopInspPoll() {
  clearInterval(inspTimer);
  inspTimer = 0;
}

function startInspPoll() {
  stopInspPoll();
  inspTimer = setInterval(() => {
    const dlg = $("#chats-dialog");
    if (!dlg.open || !inspUser) return stopInspPoll();
    if (!document.hidden) refreshInspQuiet(false);
  }, 3000);
}

function updateInspHeader(u) {
  const isSelf = me && u.id === me.id;
  const st = u.ban_status || "active";
  const [baseCls, baseLabel] = BAN_META[st] || BAN_META.suspended;
  const isBanned = st !== "active";
  const aiOff = u.role !== "admin" && Boolean(u.ai_disabled);
  const badge = $("#insp-status");
  badge.className = `status-tag ${!isBanned && aiOff ? "warn" : baseCls}`;
  badge.textContent = !isBanned && aiOff ? "ИИ выкл." : baseLabel;
  applyPresence($("#insp-presence"), u);
  const banBtn = $("#insp-ban-btn");
  banBtn.classList.toggle("hidden", isSelf);
  banBtn.className = `btn ${st === "active" ? "danger" : "primary"}${isSelf ? " hidden" : ""}`;
  banBtn.textContent = st === "active" ? "Приостановить" : "Отозвать бан";
}

function switchInspTab(tab) {
  inspTab = tab === "images" ? "images" : "chats";
  $("#insp-tab-chats")?.setAttribute("aria-selected", String(inspTab === "chats"));
  $("#insp-tab-images")?.setAttribute("aria-selected", String(inspTab === "images"));
  $("#insp-body")?.classList.toggle("hidden", inspTab !== "chats");
  $("#insp-images-panel")?.classList.toggle("hidden", inspTab !== "images");
  const secBtn = $("#insp-clear-section");
  const secLbl = secBtn?.querySelector("span:last-child");
  if (secLbl) secLbl.textContent = inspTab === "images" ? "Удалить все картинки" : "Удалить все чаты";
}

async function clearInspScope(scope) {
  if (!inspUser) return;
  const titles = {
    chats: `Удалить все чаты ${inspUser.username}?`,
    images: `Удалить все картинки ${inspUser.username}?`,
    all: `Удалить ВСЕ данные ${inspUser.username}?`,
  };
  const texts = {
    chats: "Все чаты, сообщения и вложения из чатов этого пользователя будут удалены без возможности восстановления.",
    images: "Все сгенерированные картинки этого пользователя будут удалены из галереи и с диска.",
    all: "Удалятся все чаты, картинки, музыка, стемы и голоса этого пользователя. Сама учётка сохранится.",
  };
  if (!(await ask({ title: titles[scope] || titles.all, text: texts[scope] || texts.all, ok: "Удалить", danger: true }))) return;
  try {
    await api(`/api/admin/users/${inspUser.id}/data?scope=${encodeURIComponent(scope)}`, { method: "DELETE" });
    if (scope === "chats" || scope === "all") {
      inspChatId = null;
      lastInspListKey = "";
      lastInspThreadKey = "";
      $("#insp-thread").replaceChildren(el("div", { class: "placeholder" }, icon("chat", 28), el("p", { text: "Чаты удалены." })));
    }
    if (scope === "images" || scope === "all") {
      lastInspImagesKey = "";
    }
    toast("Удалено");
    await refreshInspQuiet(false, false);
    refreshAdminQuiet();
    loadStorageInfo(false);
  } catch (e) {
    toast(e.message, true);
  }
}

function renderInspImages(images, activeImg) {
  const liveBox = $("#insp-images-live");
  const grid = $("#insp-images-grid");
  if (!liveBox || !grid) return;

  const liveKey = activeImg
    ? `${activeImg.job_id}:${activeImg.stage}:${activeImg.progress}:${activeImg.text || ""}:${activeImg.request_text || ""}`
    : "NONE";
  if (liveKey !== lastInspLiveImgKey) {
    lastInspLiveImgKey = liveKey;
    if (!activeImg) {
      liveBox.classList.add("hidden");
      liveBox.replaceChildren();
    } else {
      const pct = Math.max(0, Math.min(100, Number(activeImg.progress) || 0));
      const cancelBtn = el(
        "button",
        {
          type: "button",
          class: "btn danger small",
          onclick: () => cancelActiveImageJob(cancelBtn),
        },
        icon("close", 14),
        el("span", { text: "Отменить генерацию" })
      );
      liveBox.classList.remove("hidden");
      liveBox.replaceChildren(
        el(
          "div",
          { class: "insp-img-live-head" },
          el(
            "div",
            { class: "insp-img-live-title" },
            el("i", { class: "chat-gen-dot", "aria-hidden": "true" }),
            el("span", { text: `${activeImg.text || "Генерирует картинку…"} · ${pct}%` })
          ),
          cancelBtn
        ),
        activeImg.request_text ? el("p", { class: "insp-img-live-req", text: `Запрос: «${activeImg.request_text}»` }) : null,
        el("div", { class: "progress" }, el("div", { style: `width:${pct}%` }))
      );
    }
  }

  const imgKey = inspAdminHidden ? "ADMIN_HIDDEN" : (images.length ? images.map((r) => r.id).join("|") : "EMPTY");
  if (imgKey === lastInspImagesKey) return;
  lastInspImagesKey = imgKey;

  if (inspAdminHidden) {
    grid.replaceChildren(
      el("div", { class: "placeholder" }, icon("shield", 28), el("p", { text: "Вы скрыли контент этого пользователя в его настройках." }))
    );
    return;
  }

  if (!images.length) {
    grid.replaceChildren(
      el("div", { class: "placeholder" }, icon("image", 28), el("p", { text: "Пользователь ещё не генерировал картинки." }))
    );
    return;
  }

  grid.replaceChildren(
    ...images.map((rec) => {
      const thumbImg = el("img", { alt: rec.request_text || rec.prompt || "" });
      fileUrl(rec.id, "?thumb=1").then((u) => { thumbImg.src = u; }).catch(() => {});
      const dlName = `image_${rec.seed || rec.id}.jpg`;
      const openFull = async () => {
        try {
          const fullUrl = await fileUrl(rec.id, "?preview=1");
          lightbox(fullUrl, { alt: rec.request_text || rec.prompt || "", downloadName: dlName });
        } catch (e) {
          toast(e.message || "Не удалось открыть картинку", true);
        }
      };
      const reqText = (rec.request_text || "").trim();
      const modelName = rec.model_label || (rec.model || "").replace(/\.safetensors$/, "");
      const metaLine = [
        rec.created_at ? fmtDateTime(rec.created_at) : "",
        modelName,
        rec.width && rec.height ? `${rec.width}×${rec.height}` : "",
        rec.steps ? `${rec.steps} шаг.` : "",
        rec.seed != null ? `seed ${rec.seed}` : "",
      ].filter(Boolean).join(" · ");

      const delImgBtn = el(
        "button",
        {
          type: "button",
          class: "btn small ghost danger-text",
          onclick: async () => {
            if (!inspUser) return;
            if (!(await ask({ title: "Удалить картинку?", text: "Картинка будет удалена из галереи пользователя и с диска.", ok: "Удалить", danger: true }))) return;
            try {
              await api(`/api/admin/users/${inspUser.id}/images/${encodeURIComponent(rec.id)}`, { method: "DELETE" });
              lastInspImagesKey = "";
              toast("Картинка удалена");
              await refreshInspQuiet(false, false);
              refreshAdminQuiet();
              loadStorageInfo(false);
            } catch (e) {
              toast(e.message, true);
            }
          },
        },
        icon("trash", 14),
        "Удалить"
      );

      return el(
        "div",
        { class: "insp-img-card" },
        el("button", { type: "button", class: "insp-img-thumb-btn", title: "Открыть в полном размере", onclick: openFull }, thumbImg),
        reqText ? el("p", { class: "insp-img-req", text: reqText }) : null,
        el("div", { class: "insp-img-meta", text: metaLine }),
        rec.prompt
          ? el(
              "details",
              { class: "more" },
              el("summary", { text: "Итоговый промпт" }),
              el(
                "div",
                { class: "more-body" },
                el("p", { class: "mono", text: rec.prompt }),
                rec.negative_prompt ? el("p", { class: "mono muted", text: `Негатив: ${rec.negative_prompt}` }) : null
              )
            )
          : null,
        el("div", { class: "insp-img-actions" }, delImgBtn)
      );
    })
  );
}

async function openUserChats(user) {
  inspUser = user;
  inspChatId = null;
  inspChats = [];
  inspImages = [];
  inspActiveImage = null;
  inspAdminHidden = false;
  lastInspListKey = "";
  lastInspThreadKey = "";
  lastInspImagesKey = "";
  lastInspLiveImgKey = "";
  switchInspTab("chats");
  const dlg = $("#chats-dialog");
  $("#insp-title").textContent = `Чаты: ${user.username}`;
  $("#insp-tab-chats-count").textContent = String(user.chat_count || 0);
  $("#insp-tab-images-count").textContent = String(user.image_count || 0);
  $("#insp-tab-images-dot")?.classList.toggle("hidden", !user.image_generating);
  updateInspHeader(user);

  $("#insp-body").dataset.mobileStep = "list";
  $("#insp-current-title").textContent = "";
  $("#insp-chat-list").replaceChildren(el("p", { class: "hint", text: "Загрузка чатов…" }));
  $("#insp-thread").replaceChildren(el("div", { class: "placeholder" }, icon("chat", 28), el("p", { text: "Выбери чат слева, чтобы прочитать переписку." })));
  $("#insp-images-live").classList.add("hidden");
  $("#insp-images-grid").replaceChildren(el("p", { class: "hint", text: "Загрузка картинок…" }));
  if (!dlg.open) dlg.showModal();

  await refreshInspQuiet(false, true);
  startInspPoll();
}

async function refreshInspQuiet(manual = false, isInitial = false) {
  if (!inspUser || inspBusy) return;
  const uid = inspUser.id;
  inspBusy = true;
  try {
    const data = await api(`/api/admin/users/${uid}/chats`);
    if (!inspUser || inspUser.id !== uid) return;
    if (data.user) {
      inspUser = { ...inspUser, ...data.user };
      updateInspHeader(inspUser);
    }
    inspAdminHidden = Boolean(data.admin_hidden);
    inspChats = data.chats || [];
    inspImages = data.images || [];
    inspActiveImage = data.active_image || null;
    $("#insp-tab-chats-count").textContent = String(inspChats.length);
    $("#insp-tab-images-count").textContent = String(inspImages.length);
    $("#insp-tab-images-dot")?.classList.toggle("hidden", !inspActiveImage);
    renderInspImages(inspImages, inspActiveImage);

    if (inspAdminHidden) {
      if (lastInspListKey !== "ADMIN_HIDDEN") {
        lastInspListKey = "ADMIN_HIDDEN";
        $("#insp-chat-list").replaceChildren(el("p", { class: "hint", text: "Контент скрыт вами в настройках пользователя." }));
        $("#insp-thread").replaceChildren(
          el("div", { class: "placeholder" }, icon("shield", 28), el("p", { text: "Вы скрыли просмотр чатов и генераций этого пользователя. Отключите «Скрыть чаты и генерации от меня» в его карточке, чтобы вернуть доступ." }))
        );
      }
      if (manual) toast("Обновлено");
      return;
    }

    if (!inspChats.length) {
      if (lastInspListKey !== "EMPTY") {
        lastInspListKey = "EMPTY";
        $("#insp-chat-list").replaceChildren(el("p", { class: "hint", text: "У пользователя пока нет чатов." }));
      }
      if (manual) toast("Обновлено");
      return;
    }
    // если на ПК чат ещё не выбран (первый вход или пользователь только создал первый чат), открываем верхний
    if (!inspChatId && !isMobile()) {
      await loadInspChat(inspChats[0].id, inspChats, { silent: !isInitial });
    } else {
      renderInspChatList(inspChats);
      if (inspChatId && inspChats.some((c) => c.id === inspChatId)) {
        const active = inspChats.find((c) => c.id === inspChatId);
        if (active) $("#insp-current-title").textContent = active.title;
        await loadInspChat(inspChatId, inspChats, { silent: true });
      }
    }
    if (manual) toast("Обновлено");
  } catch (e) {
    if (manual || isInitial) toast(e.message, true);
  } finally {
    inspBusy = false;
  }
}

function renderInspChatList(chats) {
  const key = `${inspChatId || 0}|` + chats.map((c) => `${c.id}:${c.title}:${c.msg_count}:${Math.floor(c.updated_at)}:${c.generating ? 1 : 0}`).join("|");
  if (key === lastInspListKey) return;
  lastInspListKey = key;
  $("#insp-chat-list").replaceChildren(
    ...chats.map((c) =>
      el(
        "div",
        { class: "insp-chat-row" },
        el(
          "button",
          {
            type: "button",
            class: "insp-chat-btn",
            "aria-current": c.id === inspChatId ? "page" : null,
            onclick: () => loadInspChat(c.id, chats, { silent: false }),
          },
          el(
            "span",
            { class: "insp-chat-head" },
            c.generating ? el("i", { class: "chat-gen-dot", "aria-hidden": "true" }) : null,
            el("strong", { text: c.title })
          ),
          el("span", { text: `${c.msg_count} сообщ. · ${fmtDateTime(c.updated_at)}${c.generating ? " · печатает…" : ""}` })
        ),
        el(
          "button",
          {
            type: "button",
            class: "insp-chat-del",
            title: "Удалить чат",
            "aria-label": `Удалить чат ${c.title}`,
            onclick: async (e) => {
              e.stopPropagation();
              if (!inspUser) return;
              if (!(await ask({ title: `Удалить чат «${c.title}»?`, text: "Чат, его сообщения и вложения будут удалены навсегда.", ok: "Удалить", danger: true }))) return;
              try {
                await api(`/api/admin/users/${inspUser.id}/chats/${c.id}`, { method: "DELETE" });
                if (inspChatId === c.id) {
                  inspChatId = null;
                  lastInspThreadKey = "";
                  $("#insp-thread").replaceChildren(el("div", { class: "placeholder" }, icon("chat", 28), el("p", { text: "Чат удалён." })));
                }
                lastInspListKey = "";
                toast("Чат удалён");
                await refreshInspQuiet(false, false);
                refreshAdminQuiet();
                loadStorageInfo(false);
              } catch (err) {
                toast(err.message, true);
              }
            },
          },
          icon("trash", 14)
        )
      )
    )
  );
}

const MODEL_LABELS = {
  "fable-8": "Claude Fable 8",
  "fable-5.2": "Claude Fable 5.2",
  "opus-5.6": "Claude Opus 5.6",
  "sonnet-5.5": "Claude Sonnet 5.5",
  "haiku-5.5": "Claude Haiku 5.5",
  "mythos-5.5": "Claude Mythos 5.5",
  "opus-5.5": "Claude Opus 5.5",
};

function buildInspMsgNode(m, username, isLive = false) {
  const isUser = !isLive && m.role === "user";
  const box = el("div", { class: `insp-msg${isUser ? " user" : ""}${isLive ? " live" : ""}` });
  const asstName = MODEL_LABELS[m.model] || "Claude Fable 8";
  const asstLabel = m.effort ? `${asstName} · ${m.effort}` : asstName;
  box.append(
    el(
      "div",
      { class: "insp-msg-meta" },
      el("strong", { text: isUser ? username : asstLabel }),
      isLive
        ? el("span", { class: "insp-live-badge" }, el("i", { class: "chat-gen-dot", "aria-hidden": "true" }), el("span", { text: m.thinking ? "Думает сейчас…" : "Печатает сейчас…" }))
        : el(
            "span",
            { class: "insp-msg-meta-right" },
            el("span", { text: fmtDateTime(m.created_at) }),
            m.id
              ? el(
                  "button",
                  {
                    type: "button",
                    class: "insp-msg-del",
                    title: "Удалить сообщение",
                    "aria-label": "Удалить сообщение",
                    onclick: async () => {
                      if (!inspChatId) return;
                      if (!(await ask({ title: "Удалить сообщение?", text: "Сообщение и его вложения будут удалены из чата.", ok: "Удалить", danger: true }))) return;
                      try {
                        await api(`/api/admin/chats/${inspChatId}/messages/${m.id}`, { method: "DELETE" });
                        lastInspThreadKey = "";
                        lastInspListKey = "";
                        toast("Сообщение удалено");
                        await refreshInspQuiet(false, false);
                      } catch (err) {
                        toast(err.message, true);
                      }
                    },
                  },
                  icon("trash", 13)
                )
              : null
          )
    )
  );
  if (m.attachments?.length) {
    const attRow = el("div", { class: "att-list" });
    for (const a of m.attachments) {
      if (a.kind === "image") {
        const img = el("img", { alt: a.name, loading: "lazy" });
        fileUrl(a.id).then((u) => { img.src = u; img.onclick = () => lightbox(u); }).catch(() => {});
        attRow.append(img);
      } else {
        attRow.append(el("span", { class: "file-chip" }, icon("file", 14), el("span", { text: a.name })));
      }
    }
    box.append(attRow);
  }
  if (m.tools?.length) {
    const tRow = el("div", { class: "tools" });
    for (const t of m.tools) {
      const label = t.name === "web_search" ? `Поиск: ${t.args?.query || ""}` : t.name === "fetch_url" ? `Открыл: ${t.args?.url || ""}` : t.name;
      tRow.append(el("span", { class: "tool-chip", text: label }));
    }
    box.append(tRow);
  }
  if (m.reasoning) {
    box.append(el("details", { class: "think" }, el("summary", { text: "Размышления" }), el("div", { class: "think-body", text: m.reasoning })));
  }
  if (m.content) {
    const body = el("div", { class: "md" });
    if (isUser) body.textContent = m.content;
    else body.innerHTML = renderMarkdown(m.content);
    box.append(body);
  } else if (isLive) {
    box.append(el("p", { class: "hint", text: m.status || "Ожидает ответ модели…" }));
  }
  return box;
}

async function loadInspChat(chatId, chats, { silent = false } = {}) {
  const switched = inspChatId !== chatId;
  inspChatId = chatId;
  const active = chats.find((c) => c.id === chatId);
  $("#insp-current-title").textContent = active ? active.title : "";
  if (!silent || switched) {
    $("#insp-body").dataset.mobileStep = "thread";
  }
  renderInspChatList(chats);
  const threadEl = $("#insp-thread");
  if (!silent) {
    lastInspThreadKey = "";
    threadEl.replaceChildren(el("p", { class: "hint", text: "Загружаю сообщения…" }));
  }
  try {
    const data = await api(`/api/admin/chats/${chatId}`);
    if (inspChatId !== chatId) return;
    if (data.user && inspUser && data.user.id === inspUser.id) {
      inspUser = { ...inspUser, ...data.user };
      updateInspHeader(inspUser);
    }
    const msgs = data.messages || [];
    const live = data.live || null;
    const last = msgs[msgs.length - 1];
    const fp = `${chatId}|${msgs.length}|${last?.id || 0}|${(last?.content || "").length}|${live ? `${live.content.length}:${live.reasoning.length}:${live.tools.length}:${live.thinking ? 1 : 0}:${live.status}` : "0"}`;
    if (silent && fp === lastInspThreadKey) return;
    lastInspThreadKey = fp;

    // запоминаем, был ли админ внизу переписки и какие спойлеры размышлений открыты
    const wasNearBottom = switched || !silent || (threadEl.scrollHeight - threadEl.scrollTop - threadEl.clientHeight < 90);
    const openThinks = new Set();
    threadEl.querySelectorAll("details.think").forEach((d, i) => {
      if (d.open) openThinks.add(i);
    });

    if (!msgs.length && !live) {
      threadEl.replaceChildren(el("p", { class: "hint", text: "Чат пустой." }));
      return;
    }
    const nodes = msgs.map((m) => buildInspMsgNode(m, data.user?.username || "гость", false));
    if (live) nodes.push(buildInspMsgNode(live, data.user?.username || "гость", true));
    threadEl.replaceChildren(...nodes);

    if (openThinks.size) {
      threadEl.querySelectorAll("details.think").forEach((d, i) => {
        if (openThinks.has(i)) d.open = true;
      });
    }
    if (wasNearBottom) {
      threadEl.scrollTop = threadEl.scrollHeight;
    }
  } catch (e) {
    if (!silent) toast(e.message, true);
  }
}

async function addUser() {
  const r = await ask({
    title: "Новый пользователь (Claude)",
    text: "У гостя автоматически откроется интерфейс Claude с дефолтными лимитами (5 ч и неделя).",
    ok: "Создать",
    fields: [
      { name: "username", label: "Логин" },
      { name: "password", label: "Пароль", type: "text", placeholder: "минимум 4 символа" },
    ],
  });
  if (!r) return;
  try {
    await api("/api/admin/users", { method: "POST", body: { username: r.username, password: r.password } });
    toast("Пользователь создан");
    loadAdmin(me, !$("#lock-toggle").checked);
  } catch (e) {
    toast(e.message, true);
  }
}

async function loadContentFilter() {
  try {
    const cfg = await api("/api/admin/content-filter");
    const cb = $("#content-filter-global");
    const cbInc = $("#content-filter-incognito");
    const ta = $("#content-filter-rules");
    if (cb) cb.checked = Boolean(cfg.global_enabled);
    if (cbInc) cbInc.checked = Boolean(cfg.incognito_enabled);
    if (ta && document.activeElement !== ta) ta.value = cfg.rules || "";
  } catch {}
}

const PURGE_META = [
  { id: "chats", title: "Чаты и сообщения", sub: (s) => `${s.chats?.count || 0} чатов · ${s.chats?.messages || 0} сообщ.` },
  { id: "images", title: "Сгенерированные картинки", sub: (s) => `${s.images?.count || 0} шт. (галереи и файлы)` },
  { id: "music", title: "Сгенерированная музыка", sub: (s) => `${s.music?.count || 0} треков · ${s.music?.mb || 0} МБ` },
  { id: "stems", title: "Разобранные стемы", sub: (s) => `${s.stems?.count || 0} разборов · ${s.stems?.mb || 0} МБ` },
  { id: "voice_clone", title: "Клоны голоса и озвучки", sub: (s) => `${s.voice_clone?.count || 0} записей · ${s.voice_clone?.mb || 0} МБ` },
  { id: "uploads", title: "Загруженные файлы", sub: (s) => `${s.uploads?.count || 0} файлов · ${s.uploads?.mb || 0} МБ` },
  { id: "logs", title: "Логи API и счётчики", sub: (s) => `${s.logs?.count || 0} записей · ${s.logs?.mb || 0} МБ` },
];

async function loadStorageInfo(showToast = false) {
  const grid = $("#purge-cats-grid");
  if (!grid) return;
  try {
    const s = await api("/api/admin/storage");
    const tag = $("#storage-total-tag");
    if (tag) tag.textContent = `${s.total_disk_mb ?? 0} МБ (БД ${s.db_mb ?? 0} МБ)`;
    const prevChecked = new Set(
      [...grid.querySelectorAll('input[type="checkbox"]:checked')].map((c) => c.value)
    );
    grid.replaceChildren(
      ...PURGE_META.map((cat) => {
        const cb = el("input", {
          type: "checkbox",
          value: cat.id,
          checked: prevChecked.has(cat.id),
        });
        return el(
          "label",
          { class: "purge-item" },
          cb,
          el(
            "span",
            { class: "purge-item-meta" },
            el("strong", { text: cat.title }),
            el("span", { text: cat.sub(s) })
          )
        );
      })
    );
    if (showToast) toast("Статистика обновлена");
  } catch (e) {
    if (showToast) toast(e.message, true);
  }
}

async function runStoragePurge() {
  const picked = [...document.querySelectorAll('#purge-cats-grid input[type="checkbox"]:checked')].map((c) => c.value);
  if (!picked.length) return toast("Выбери хотя бы одну категорию для очистки");
  const names = picked.map((id) => PURGE_META.find((m) => m.id === id)?.title || id).join(", ");
  if (!(await ask({
    title: "Очистить выбранные данные?",
    text: `Будут безвозвратно удалены с диска и из БД: ${names}. Учётные записи пользователей останутся нетронутыми.`,
    ok: "Очистить",
    danger: true,
  }))) return;
  const btn = $("#btn-purge-run");
  if (btn) btn.disabled = true;
  try {
    const res = await api("/api/admin/purge", { method: "POST", body: { categories: picked } });
    toast(`Очищено (освобождено ~${res.freed_mb || 0} МБ)`);
    await loadStorageInfo(false);
    refreshAdminQuiet();
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}
