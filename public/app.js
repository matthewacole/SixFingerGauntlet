// public/app.js — Doomsday Seat Finder frontend
// No frameworks, no build step. Loads index.json, lazy-loads seat maps.

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const state = {
  index: null,
  date: null,
  sort: "good",
  hidden: new Set(), // lowercased format names the user chose to hide
  hideEmpty: false,
  alert: null, // alert-config.json — shared with the alert job
  watch: new Set(), // session ids starred for the fluctuation chart
};

const LS_HIDDEN = "doomsday.hiddenFormats";
const LS_WATCH = "doomsday.watch";

// Fallback if alert-config.json can't be loaded.
const DEFAULT_ALERT = {
  enabled: true,
  theatres: [7130, 7260, 7402, 7400],
  excludeFormats: [],
  threshold: 1,
  priorityDates: ["2026-12-17"],
  dates: ["2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21"],
  siteUrl: "",
};

const DEFAULT_THEATRES = [7130, 7260, 7402, 7400];

const SORTS = [
  { id: "good", label: "Good seats" },
  { id: "time", label: "Showtime" },
  { id: "format", label: "Format" },
];

// Preferred display order for format tags; anything unlisted sorts after, alphabetically.
const FORMAT_ORDER = [
  "UltraAVX", "IMAX", "3D", "D-BOX", "Dolby Atmos",
  "ScreenX", "VIP 19+", "Recliner", "Regular", "Laser Projection",
];

// Highlighted tags — the ones worth seeing at a glance.
const HI = new Set(["UltraAVX", "IMAX", "3D", "D-BOX", "ScreenX", "Dolby Atmos"]);

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  try {
    const res = await fetch("data/index.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.index = await res.json();
  } catch (err) {
    $("#main").innerHTML = "";
    showBanner(`Cineplex is not answering right now. (${err.message})`, true);
    $("#stamp").textContent = "no data";
    return;
  }

  // Default to opening day (Dec 18), not the first date in the list.
  state.date = state.index.film.opens;
  if (!state.index.dates.includes(state.date)) state.date = state.index.dates[0];

  loadHidden();
  loadWatch();

  renderStamp();
  renderDateStrip();
  renderSortChips();
  renderHideChips();
  render();
  wireNotifyPanel();
  initTracker();
  initLedger();
  await loadAlertConfig();

  $("#hideEmpty").addEventListener("change", (e) => {
    state.hideEmpty = e.target.checked;
    render();
  });

  $("#clearHidden").addEventListener("click", () => {
    state.hidden.clear();
    saveHidden();
    renderHideChips();
    render();
  });
}

// ---------------------------------------------------------------------------
// Notification setup panel
// ---------------------------------------------------------------------------

function wireNotifyPanel() {
  const toggle = $("#notifyToggle");
  const body = $("#notifyBody");

  toggle.addEventListener("click", () => {
    const open = body.hidden;
    body.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.classList.toggle("open", open);
  });

  const input = $("#topicInput");
  const btn = $("#testBtn");
  const msg = $("#testMsg");

  // Restore a topic the user already tried, so they don't retype it.
  try {
    const saved = localStorage.getItem("doomsday.ntfyTopic");
    if (saved) {
      input.value = saved;
      setNotifyState("topic entered · not verified");
    }
  } catch { /* ignore */ }

  btn.addEventListener("click", async () => {
    const topic = input.value.trim();
    if (!topic) {
      msg.className = "notify-msg err";
      msg.textContent = "Enter a topic name first.";
      return;
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic)) {
      msg.className = "notify-msg err";
      msg.textContent = "Topics may only contain letters, digits, - and _ (max 64).";
      return;
    }

    btn.disabled = true;
    btn.textContent = "Sending…";
    msg.className = "notify-msg";
    msg.textContent = "";

    try {
      // Publish straight to ntfy from the browser — ntfy allows cross-origin
      // POSTs, so this works on both the local preview and GitHub Pages
      // (which is static and rejects POSTs to its own URLs entirely).
      const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: "POST",
        headers: {
          Title: "Doomsday Seat Finder",
          Priority: "default",
          Tags: "tada",
        },
        body: "Test notification — your seat alerts are wired up. 🎬",
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`ntfy responded ${res.status}: ${text.slice(0, 120)}`);
      }

      const ack = await res.json().catch(() => ({}));
      if (!ack.id) throw new Error("ntfy did not confirm delivery");

      try { localStorage.setItem("doomsday.ntfyTopic", topic); } catch { /* ignore */ }
      setNotifyState("test delivered ✓");
      msg.className = "notify-msg ok";
      msg.textContent = "Sent. Check your device — it should arrive within a few seconds.";
    } catch (err) {
      setNotifyState("test failed");
      msg.className = "notify-msg err";
      msg.textContent = `Could not send: ${err.message}`;
    } finally {
      btn.disabled = false;
      btn.textContent = "Send test";
    }
  });
}

function setNotifyState(text) {
  $("#notifyState").textContent = text;
}

// ---------------------------------------------------------------------------
// Alert settings — shared config (public/data/alert-config.json)
// ---------------------------------------------------------------------------

async function loadAlertConfig() {
  // Local edits win over the committed file, so tweaks survive reloads
  // until the user pastes the JSON back into the repo.
  let local = null;
  try {
    const raw = localStorage.getItem("doomsday.alertConfig");
    if (raw) local = JSON.parse(raw);
  } catch { /* ignore */ }

  let file = null;
  try {
    const res = await fetch("data/alert-config.json", { cache: "no-store" });
    if (res.ok) file = await res.json();
  } catch { /* fall back to defaults */ }

  state.alert = { ...DEFAULT_ALERT, ...(file ?? {}), ...(local ?? {}) };
  renderAlertSettings();
}

function renderAlertSettings() {
  const cfg = state.alert;

  // --- theatre grid ---
  const grid = $("#alertTheatres");
  grid.innerHTML = "";
  const selected = new Set(cfg.theatres.map(Number));

  for (const t of state.index.theatres) {
    const on = selected.has(Number(t.id));
    const b = document.createElement("button");
    b.type = "button";
    b.className = "theatre-pick";
    b.setAttribute("aria-pressed", String(on));
    b.innerHTML = `<span class="tp-name">${esc(shortName(t.name))}</span>
                   <span class="tp-id">${esc(String(t.id))}</span>`;
    b.title = t.name;
    b.addEventListener("click", () => {
      const nowOn = b.getAttribute("aria-pressed") !== "true";
      b.setAttribute("aria-pressed", String(nowOn));
      syncTheatreCount();
    });
    grid.appendChild(b);
  }
  syncTheatreCount();

  // --- format avoidance chips ---
  const fbox = $("#alertFormats");
  fbox.innerHTML = "";
  const excluded = new Set((cfg.excludeFormats ?? []).map((f) => f.toLowerCase()));

  for (const name of availableFormats()) {
    const key = name.toLowerCase();
    const b = document.createElement("button");
    b.className = "chip chip-hide";
    b.type = "button";
    b.textContent = name;
    b.setAttribute("aria-pressed", String(excluded.has(key)));
    b.title = `Never alert on ${name} showings`;
    b.addEventListener("click", () => {
      const on = b.getAttribute("aria-pressed") !== "true";
      b.setAttribute("aria-pressed", String(on));
    });
    fbox.appendChild(b);
  }

  // --- threshold ---
  $("#alertThreshold").value = String(cfg.threshold ?? 1);
  $("#alertThreshold").oninput = syncThresholdText;
  syncThresholdText();

  // --- urgent dates ---
  const pbox = $("#priorityDates");
  pbox.innerHTML = "";
  const prio = new Set(cfg.priorityDates ?? []);
  for (const iso of state.index.dates) {
    const d = new Date(`${iso}T12:00:00`);
    const label = `${DOW[d.getDay()]} ${d.getDate()}` +
      (iso === state.index.film.preview ? " · Preview" :
       iso === state.index.film.opens ? " · Opening" : "");
    const b = document.createElement("button");
    b.className = "chip chip-urgent";
    b.type = "button";
    b.textContent = label;
    b.dataset.iso = iso;
    b.setAttribute("aria-pressed", String(prio.has(iso)));
    b.title = `Send ${iso} alerts with urgent priority (rings through silent mode)`;
    b.addEventListener("click", () => {
      const on = b.getAttribute("aria-pressed") !== "true";
      b.setAttribute("aria-pressed", String(on));
    });
    pbox.appendChild(b);
  }

  // --- quick theatre picks ---
  $("#selAllTheatres").onclick = () => setTheatrePicks(state.index.theatres.map((t) => t.id));
  $("#selNoneTheatres").onclick = () => setTheatrePicks([]);
  $("#selDefaultTheatres").onclick = () => setTheatrePicks(DEFAULT_THEATRES);

  // --- save ---
  $("#saveConfig").onclick = saveAlertConfig;

  updateConfigView();
}

function setTheatrePicks(ids) {
  const wanted = new Set(ids.map(Number));
  $$("#alertTheatres .theatre-pick").forEach((b) => {
    const id = Number(b.querySelector(".tp-id").textContent);
    b.setAttribute("aria-pressed", String(wanted.has(id)));
  });
  syncTheatreCount();
}

function syncTheatreCount() {
  const n = $$("#alertTheatres .theatre-pick[aria-pressed='true']").length;
  $("#theatreCount").textContent = `${n} of ${state.index.theatres.length} selected`;
}

function syncThresholdText() {
  const v = Number($("#alertThreshold").value) || 1;
  const el = $("#thresholdText");
  if (el) el.textContent = String(v);
}

function collectAlertConfig() {
  const theatres = $$("#alertTheatres .theatre-pick")
    .filter((b) => b.getAttribute("aria-pressed") === "true")
    .map((b) => Number(b.querySelector(".tp-id").textContent));

  const excludeFormats = $$("#alertFormats .chip")
    .filter((b) => b.getAttribute("aria-pressed") === "true")
    .map((b) => b.textContent);

  const threshold = Math.min(50, Math.max(1, Number($("#alertThreshold").value) || 1));

  const priorityDates = $$("#priorityDates .chip")
    .filter((b) => b.getAttribute("aria-pressed") === "true")
    .map((b) => b.dataset.iso);

  return {
    enabled: state.alert?.enabled ?? true,
    theatres,
    excludeFormats,
    threshold,
    priorityDates,
    dates: state.alert?.dates ?? DEFAULT_ALERT.dates,
    siteUrl: state.alert?.siteUrl ?? "",
  };
}

function saveAlertConfig() {
  const cfg = collectAlertConfig();
  state.alert = cfg;

  try {
    localStorage.setItem("doomsday.alertConfig", JSON.stringify(cfg));
  } catch { /* private mode */ }

  $("#alertThreshold").value = String(cfg.threshold);
  syncThresholdText();
  updateConfigView();

  const msg = $("#configMsg");
  msg.className = "notify-msg ok";
  msg.textContent = cfg.theatres.length === 0
    ? "Saved — but no theatres selected, so nothing will alert."
    : `Saved. ${cfg.theatres.length} theatre(s), threshold ${cfg.threshold}` +
      (cfg.excludeFormats.length ? `, avoiding ${cfg.excludeFormats.length} format(s)` : "") +
      (cfg.priorityDates.length ? `, urgent on ${cfg.priorityDates.join(", ")}` : "") + ".";
}

function updateConfigView() {
  const cfg = collectAlertConfig();
  const view = $("#cfgView");
  if (view) view.value = JSON.stringify(cfg, null, 2);

  const badge = $("#cfgBadge");
  if (badge) {
    const urg = (cfg.priorityDates ?? []).length;
    badge.textContent = `${cfg.theatres.length} theatres · threshold ${cfg.threshold}` +
      (cfg.excludeFormats.length ? ` · avoiding ${cfg.excludeFormats.length}` : "") +
      (urg ? ` · urgent on ${urg} date${urg > 1 ? "s" : ""}` : "");
  }
}

// "Cineplex Cinemas Yonge-Dundas and VIP" -> "Yonge-Dundas"
function shortName(name) {
  return name
    .replace(/^Cineplex (Odeon |VIP )?Cinemas? /i, "")
    .replace(/^Cineplex Odeon /i, "")
    .replace(/^Scotiabank Theatre /i, "Scotiabank ")
    .replace(/ and VIP$/i, "")
    .replace(/\s*\(age restricted 19\+\)$/i, "")
    .replace(/\s*\(19\+\)$/i, "")
    .replace(/\s+Cinemas?$/i, "")
    .trim();
}

// ---------------------------------------------------------------------------
// Hidden formats (persisted across reloads)
// ---------------------------------------------------------------------------

function loadHidden() {
  try {
    const raw = localStorage.getItem(LS_HIDDEN);
    if (raw) state.hidden = new Set(JSON.parse(raw));
  } catch {
    state.hidden = new Set();
  }
}

function saveHidden() {
  try {
    localStorage.setItem(LS_HIDDEN, JSON.stringify([...state.hidden]));
  } catch {
    /* private mode — filters just won't persist */
  }
}

// ---------------------------------------------------------------------------
// Watch list (starred showings, shown on the fluctuation chart)
// ---------------------------------------------------------------------------

function loadWatch() {
  try {
    const raw = localStorage.getItem(LS_WATCH);
    if (raw) state.watch = new Set(JSON.parse(raw).map(String));
  } catch {
    state.watch = new Set();
  }
}

function saveWatch() {
  try {
    localStorage.setItem(LS_WATCH, JSON.stringify([...state.watch]));
  } catch {
    /* private mode — watch list just won't persist */
  }
}

function toggleWatch(id) {
  id = String(id);
  if (state.watch.has(id)) state.watch.delete(id);
  else state.watch.add(id);
  saveWatch();

  const on = state.watch.has(id);
  $$("[data-watch]").forEach((b) => {
    if (b.dataset.watch !== id) return;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
    b.textContent = on ? "★" : "☆";
  });

  if (tracker.view === "showings" && tracker.tape) drawChart();
}

// Every format that actually occurs in the loaded data, in display order.
function availableFormats() {
  const seen = new Set();
  for (const s of state.index.sessions) {
    for (const t of s.experienceTypes ?? []) seen.add(t);
  }
  const rank = (t) => {
    const i = FORMAT_ORDER.indexOf(t);
    return i === -1 ? FORMAT_ORDER.length : i;
  };
  return [...seen].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function sessionHidden(s) {
  if (state.hidden.size === 0) return false;
  for (const t of s.experienceTypes ?? []) {
    if (state.hidden.has(t.toLowerCase())) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Header pieces
// ---------------------------------------------------------------------------

function renderStamp() {
  const d = new Date(state.index.generatedAt);
  const el = $("#stamp");
  el.textContent = `data as of ${d.toLocaleString("en-CA", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  })}`;

  // Warn when the snapshot is older than 30 minutes (runs every ~5 by day,
  // ~15 overnight).
  const ageMin = (Date.now() - d.getTime()) / 60000;
  if (ageMin > 30) {
    el.classList.add("stale");
    el.textContent = `data as of ${d.toLocaleString("en-CA", {
      month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    })} — may be stale`;
  }
}

function renderDateStrip() {
  const strip = $("#datestrip");
  strip.innerHTML = "";

  for (const iso of state.index.dates) {
    const d = new Date(`${iso}T12:00:00`);
    const isPreview = iso === state.index.film.preview;
    const isOpening = iso === state.index.film.opens;

    const btn = document.createElement("button");
    btn.className = "day";
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(iso === state.date));
    btn.innerHTML = `
      <span class="dow">${DOW[d.getDay()]}</span>
      <span class="dnum">${d.getDate()}</span>
      <span class="tag ${isPreview ? "preview" : ""}">${
        isPreview ? "Preview" : isOpening ? "Opening" : ""
      }</span>`;
    btn.addEventListener("click", () => {
      state.date = iso;
      $$(".day", strip).forEach((b) => b.setAttribute("aria-pressed", "false"));
      btn.setAttribute("aria-pressed", "true");
      render();
    });
    strip.appendChild(btn);
  }
}

function renderSortChips() {
  const box = $("#sortChips");
  box.innerHTML = "";
  for (const f of SORTS) {
    const b = document.createElement("button");
    b.className = "chip";
    b.type = "button";
    b.textContent = f.label;
    b.setAttribute("aria-pressed", String(f.id === state.sort));
    b.addEventListener("click", () => {
      state.sort = f.id;
      $$(".chip", box).forEach((c) => c.setAttribute("aria-pressed", "false"));
      b.setAttribute("aria-pressed", "true");
      render();
    });
    box.appendChild(b);
  }
}

// Multi-select: ticking a format hides every showing that carries it.
function renderHideChips() {
  const box = $("#hideChips");
  box.innerHTML = "";

  for (const name of availableFormats()) {
    const key = name.toLowerCase();
    const b = document.createElement("button");
    b.className = "chip chip-hide";
    b.type = "button";
    b.textContent = name;
    b.setAttribute("aria-pressed", String(state.hidden.has(key)));
    b.title = `Hide every ${name} showing`;
    b.addEventListener("click", () => {
      if (state.hidden.has(key)) state.hidden.delete(key);
      else state.hidden.add(key);
      saveHidden();
      b.setAttribute("aria-pressed", String(state.hidden.has(key)));
      syncClearButton();
      render();
    });
    box.appendChild(b);
  }

  syncClearButton();
}

function syncClearButton() {
  $("#clearHidden").hidden = state.hidden.size === 0;
}

function showBanner(msg, isErr = false) {
  const b = $("#banner");
  b.textContent = msg;
  b.classList.toggle("err", isErr);
  b.hidden = false;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function fmtTime(iso) {
  const d = new Date(iso);
  let h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, "0");
  const ap = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  return `${h}:${m} ${ap}`;
}

// Primary format for a session, used when sorting by format.
function primaryFormat(s) {
  const types = s.experienceTypes ?? [];
  if (types.length === 0) return "zzz";
  const rank = (t) => {
    const i = FORMAT_ORDER.indexOf(t);
    return i === -1 ? FORMAT_ORDER.length : i;
  };
  return [...types].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))[0];
}

function sorterFor(mode) {
  const byTime = (a, b) =>
    a.start.localeCompare(b.start) || a.theatreName.localeCompare(b.theatreName);

  if (mode === "time") return byTime;

  if (mode === "format") {
    return (a, b) =>
      primaryFormat(a).localeCompare(primaryFormat(b)) ||
      (b.counts?.goodSeats ?? -1) - (a.counts?.goodSeats ?? -1) ||
      byTime(a, b);
  }

  // Default: most good seats first.
  return (a, b) =>
    (b.counts?.goodSeats ?? -1) - (a.counts?.goodSeats ?? -1) || byTime(a, b);
}

// ---------------------------------------------------------------------------
// Main render
// ---------------------------------------------------------------------------

function render() {
  const main = $("#main");
  const s = state.index;
  const isPreview = state.date === s.film.preview;

  let sessions = s.sessions.filter((x) => x.date === state.date);
  sessions = sessions.filter((x) => !sessionHidden(x));

  if (state.hideEmpty) {
    sessions = sessions.filter((x) => (x.counts?.goodSeats ?? 0) > 0);
  }

  sessions = [...sessions].sort(sorterFor(state.sort));

  const totalGood = sessions.reduce((n, x) => n + (x.counts?.goodSeats ?? 0), 0);
  const withMap = sessions.filter((x) => x.hasSeatMap).length;
  const anySoldOut = sessions.length > 0 && sessions.every((x) => x.isSoldOut);

  const hiddenCount = s.sessions.filter(
    (x) => x.date === state.date && sessionHidden(x),
  ).length;

  if (sessions.length === 0) {
    main.innerHTML = `<div class="empty">${
      hiddenCount > 0
        ? `All ${hiddenCount} showing${hiddenCount > 1 ? "s" : ""} on this date are hidden by your format filters.`
        : state.hideEmpty
          ? "No showings with available seats match this filter."
          : "No showings found for this date."
    }</div>`;
    return;
  }

  // Group by theatre, preserving the sorted order of first appearance.
  const groups = new Map();
  for (const x of sessions) {
    if (!groups.has(x.theatreId)) groups.set(x.theatreId, []);
    groups.get(x.theatreId).push(x);
  }

  const summary = `
    <div class="summary">
      <div class="stat"><div class="n">${sessions.length}</div><div class="l">showings</div></div>
      <div class="stat good"><div class="n">${totalGood}</div><div class="l">good seats</div></div>
      <div class="stat"><div class="n">${groups.size}</div><div class="l">theatres</div></div>
      <div class="stat"><div class="n">${withMap}</div><div class="l">seat maps</div></div>
    </div>`;

  const html = [summary];

  for (const [theatreId, list] of groups) {
    const name = list[0].theatreName;
    const good = list.reduce((n, x) => n + (x.counts?.goodSeats ?? 0), 0);

    const rows = list.map((x) => rowHtml(x)).join("");

    html.push(`
      <section class="theatre">
        <div class="theatre-head">
          <h2>${esc(name)}</h2>
          <span class="meta">${list.length} showing${list.length > 1 ? "s" : ""} · ${good} good seat${good === 1 ? "" : "s"}</span>
        </div>
        ${rows}
      </section>`);
  }

  main.innerHTML = html.join("");

  // Wire up seat-map buttons.
  $$("[data-map]").forEach((b) =>
    b.addEventListener("click", () => openMap(b.dataset.map)),
  );

  // Wire up watch (star) buttons.
  $$("[data-watch]").forEach((b) =>
    b.addEventListener("click", () => toggleWatch(b.dataset.watch)),
  );

  if (anySoldOut) {
    showBanner("Every showing on this date is sold out. Try another date.");
  } else {
    $("#banner").hidden = true;
  }

  if (isPreview) {
    showBanner("Dec 17 is a preview screening — opening day is Dec 18.");
  }
}

function rowHtml(x) {
  const c = x.counts;
  const good = c ? c.goodSeats : null;
  const hasMap = x.hasSeatMap;

  const countsHtml = hasMap
    ? `<div class="counts">
         <div class="good ${good === 0 ? "zero" : ""}">${good}</div>
         <div class="raw">good · <s>${c.open} raw</s></div>
       </div>`
    : `<div class="counts">
         <div class="good zero">—</div>
         <div class="raw">${x.rawSeatsRemaining ?? "?"} raw</div>
       </div>`;

  const tags = (x.experienceTypes ?? [])
    .slice(0, 4)
    .map((t) => `<span class="fmt-tag ${HI.has(t) ? "hi" : ""}">${esc(t)}</span>`)
    .join("");

  const book = `<a class="btn primary" href="${esc(x.bookingUrl)}" target="_blank" rel="noopener">Book ↗</a>`;

  const mapBtn = hasMap
    ? `<button class="btn" data-map="${esc(x.id)}">Seat map</button>`
    : `<button class="btn" aria-disabled="true" title="Seat map unavailable">Seat map</button>`;

  const watched = state.watch.has(String(x.id));
  const watchBtn =
    `<button class="btn watch ${watched ? "on" : ""}" data-watch="${esc(x.id)}" ` +
    `aria-pressed="${watched}" title="Track this showing on the chart">` +
    `${watched ? "★" : "☆"}</button>`;

  return `
    <div class="row" data-session="${esc(x.id)}">
      <div class="time">${fmtTime(x.start)}</div>
      <div class="where">
        <div class="aud">
          ${esc(x.auditorium)}
          ${x.isVip ? '<span class="badge-vip">19+</span>' : ""}
          ${x.isPreview ? '<span class="badge-prev">PREVIEW</span>' : ""}
        </div>
        <div class="fmt">${tags}</div>
      </div>
      ${countsHtml}
      <div class="actions">${watchBtn}${mapBtn}${book}</div>
    </div>`;
}

// ---------------------------------------------------------------------------
// Seat map modal
// ---------------------------------------------------------------------------

async function openMap(sessionId) {
  const modal = $("#modal");
  const seatmap = $("#seatmap");
  const sub = $("#modalSub");

  const s = state.index.sessions.find((x) => x.id === sessionId);
  if (!s) return;

  modal.hidden = false;
  seatmap.innerHTML = `<div class="loading">Loading seat map…</div>`;
  sub.textContent = `${s.theatreName} · ${s.auditorium} · ${fmtTime(s.start)}`;
  $("#modalBook").href = s.bookingUrl;
  $("#modalLegend").innerHTML = `
    <span><i class="swatch open"></i> Available</span>
    <span><i class="swatch taken"></i> Taken</span>
    <span><i class="swatch broken"></i> Broken</span>
    <span><i class="swatch filtered"></i> Filtered (not counted)</span>`;

  document.body.style.overflow = "hidden";

  let map;
  try {
    const res = await fetch(`data/seats/${encodeURIComponent(sessionId)}.json`, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    map = await res.json();
  } catch (err) {
    seatmap.innerHTML = `<div class="empty">Cineplex is temporarily unavailable. (${esc(err.message)})</div>`;
    return;
  }

  seatmap.innerHTML = renderSeatMap(map);
}

function renderSeatMap(map) {
  const out = ['<div class="screen"></div>'];

  let prevGroup = null;
  for (const row of map.rows) {
    // Separate the D-BOX / balcony blocks visually.
    if (prevGroup && row.group !== prevGroup) {
      out.push(`<div style="height:14px"></div>`);
    }
    prevGroup = row.group;

    const cells = [];
    let lastCol = null;

    for (const seat of [...row.seats].sort((a, b) => a.column - b.column)) {
      // Insert an aisle gap where column numbers jump.
      if (lastCol !== null && seat.column - lastCol > 1) {
        cells.push('<span class="seat gap"></span>');
      }
      lastCol = seat.column;

      const cls = seatClass(seat.status);
      const filtered = seat.isFiltered ?? seat.filtered;
      const label = `${seat.label} — ${statusWord(seat.status)}${filtered ? " (filtered)" : ""}`;

      cells.push(
        `<button class="seat ${cls} ${filtered ? "is-filtered" : ""}" ` +
          `title="${esc(label)}" aria-label="${esc(label)}" ${filtered ? "tabindex='-1'" : ""}></button>`,
      );
    }

    const groupNote =
      row.group === "dboxSeats" ? " (D-BOX)" : row.group === "balconySeats" ? " (Balcony)" : "";
    out.push(
      `<div class="srow"><span class="rlabel" title="Row ${esc(String(row.label))}${groupNote}">` +
        `${esc(String(row.label))}</span>${cells.join("")}</div>`,
    );
  }

  const c = map.counts;
  out.push(`
    <div class="modal-foot">
      <span class="modal-note">
        <strong>${c.goodSeats}</strong> good seats ·
        ${c.open} open total ·
        ${c.filtered} filtered out
        ${c.broken ? ` · ${c.broken} broken` : ""}
      </span>
    </div>`);

  return out.join("");
}

function seatClass(status) {
  if (status === "Available") return "open";
  if (status === "Broken") return "broken";
  return "taken";
}

function statusWord(status) {
  if (status === "Available") return "available";
  if (status === "Broken") return "out of service";
  if (status === "Unknown") return "unknown";
  return "taken";
}

// ---------------------------------------------------------------------------
// Modal close
// ---------------------------------------------------------------------------

function closeMap() {
  $("#modal").hidden = true;
  document.body.style.overflow = "";
}

$$("[data-close]").forEach((el) => el.addEventListener("click", closeMap));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#modal").hidden) closeMap();
});

// ---------------------------------------------------------------------------
// Fluctuation tracker — good seats over time
//
// history.json is a sparse delta tape: a baseline map plus one entry per
// refresh containing only the sessions whose count changed. Replaying it
// forward gives the full series for any session; date and theatre lines are
// running sums maintained during the replay.
// ---------------------------------------------------------------------------

const DATE_COLORS = ["#f5c518", "#34d399", "#60a5fa", "#f472b6", "#a78bfa"];

const LINE_PALETTE = [
  "#f5c518", "#34d399", "#60a5fa", "#f472b6", "#a78bfa",
  "#fb923c", "#22d3ee", "#a3e635", "#f87171", "#e879f9",
  "#38bdf8", "#facc15", "#4ade80", "#fb7185", "#c084fc",
];

const TRACKER_VIEWS = [
  { id: "dates", label: "Dates" },
  { id: "theatres", label: "Theatres" },
  { id: "showings", label: "Showings" },
];

const TRACKER_RANGES = [
  { id: "24h", label: "24 h", days: 1 },
  { id: "3d", label: "3 days", days: 3 },
  { id: "all", label: "All", days: null },
];

const tracker = {
  history: null,
  tape: null,
  view: "dates",
  range: "all",
  markers: true,
  hidden: new Set(),
};

async function initTracker() {
  const toggle = $("#trackerToggle");
  const body = $("#trackerBody");
  if (!toggle || !body) return;

  toggle.addEventListener("click", () => {
    const open = body.hidden;
    body.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.classList.toggle("open", open);
    if (open && tracker.tape) drawChart();
  });

  $("#trackerMarkers").addEventListener("change", (e) => {
    tracker.markers = e.target.checked;
    drawChart();
  });

  renderTrackerChips();

  try {
    const res = await fetch("data/history.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    tracker.history = await res.json();
  } catch {
    tracker.history = null;
  }

  $("#tracker").hidden = false;

  if (!tracker.history?.base) {
    $("#trackerState").textContent = "collecting…";
    $("#chartEmpty").textContent =
      "No history yet — the first sample is written on the next refresh.";
    $("#chartEmpty").hidden = false;
    return;
  }

  tracker.tape = buildTape(tracker.history);
  renderSpark();
  updateTrackerState();
  drawChart();
}

// Replay the delta tape into per-date and per-theatre running totals.
function buildTape(hist) {
  const meta = new Map();
  for (const s of state.index.sessions) {
    meta.set(String(s.id), { date: s.date, theatreId: String(s.theatreId) });
  }

  const cur = new Map(Object.entries(hist.base));
  const dt = new Map();
  const tt = new Map();

  for (const [id, v] of cur) {
    const m = meta.get(id);
    if (!m) continue;
    dt.set(m.date, (dt.get(m.date) ?? 0) + v);
    tt.set(m.theatreId, (tt.get(m.theatreId) ?? 0) + v);
  }

  const t = [hist.baseAt];
  const dates = {};
  const theatres = {};

  for (const iso of state.index.dates) dates[iso] = [dt.get(iso) ?? 0];
  for (const th of state.index.theatres) theatres[String(th.id)] = [tt.get(String(th.id)) ?? 0];

  for (const smp of hist.samples ?? []) {
    t.push(smp.t);
    for (const [id, v] of Object.entries(smp.d ?? {})) {
      const old = cur.get(id) ?? 0;
      if (old === v) continue;
      cur.set(id, v);
      const m = meta.get(id);
      if (!m) continue;
      dt.set(m.date, (dt.get(m.date) ?? 0) + (v - old));
      tt.set(m.theatreId, (tt.get(m.theatreId) ?? 0) + (v - old));
    }
    for (const iso in dates) dates[iso].push(dt.get(iso) ?? 0);
    for (const id in theatres) theatres[id].push(tt.get(id) ?? 0);
  }

  return { t, dates, theatres, meta };
}

// Individual series for a handful of watched sessions.
function seriesForSessions(hist, ids) {
  const want = [...ids].map(String);
  const cur = {};
  const out = {};

  for (const id of want) {
    cur[id] = hist.base[id] ?? 0;
    out[id] = [cur[id]];
  }

  for (const smp of hist.samples ?? []) {
    const d = smp.d ?? {};
    for (const id of want) {
      if (Object.prototype.hasOwnProperty.call(d, id)) cur[id] = d[id];
    }
    for (const id of want) out[id].push(cur[id]);
  }

  return out;
}

function chartSeries() {
  const tape = tracker.tape;
  const zeros = () => tape.t.map(() => 0);

  if (tracker.view === "dates") {
    return state.index.dates.map((iso, i) => ({
      key: iso,
      label: dateShort(iso),
      color: DATE_COLORS[i % DATE_COLORS.length],
      values: tape.dates[iso] ?? zeros(),
    }));
  }

  if (tracker.view === "theatres") {
    return state.index.theatres.map((th, i) => ({
      key: String(th.id),
      label: shortName(th.name),
      color: LINE_PALETTE[i % LINE_PALETTE.length],
      values: tape.theatres[th.id] ?? zeros(),
    }));
  }

  if (state.watch.size === 0) return [];

  const per = seriesForSessions(tracker.history, state.watch);
  return [...state.watch].map((id, i) => ({
    key: id,
    label: sessionLabel(id),
    color: LINE_PALETTE[i % LINE_PALETTE.length],
    values: per[id] ?? zeros(),
  }));
}

function drawChart() {
  const svg = $("#chart");
  const emptyEl = $("#chartEmpty");
  const tip = $("#chartTip");
  if (!svg || !tracker.tape) return;

  const everything = chartSeries();
  const shown = everything.filter((s) => !tracker.hidden.has(s.key));
  const { start, end } = visibleRange();
  const n = end - start;

  if (everything.length === 0 || shown.length === 0 || n < 2) {
    svg.innerHTML = "";
    svg.removeAttribute("viewBox");
    svg.style.display = "none";
    tip.hidden = true;
    emptyEl.hidden = false;
    emptyEl.textContent =
      everything.length === 0
        ? "Star a showing (☆) in the list below to plot it here."
        : shown.length === 0
          ? "All series are hidden — click a legend entry to bring one back."
          : "Not enough samples yet — the chart appears after the next refresh.";
    renderLegend(everything);
    return;
  }

  svg.style.display = "";
  emptyEl.hidden = true;
  tip.hidden = true;

  const t = tracker.tape.t;
  const W = 1000;
  const H = 340;
  const P = { l: 46, r: 16, t: 14, b: 30 };
  const innerW = W - P.l - P.r;
  const innerH = H - P.t - P.b;

  const t0 = Date.parse(t[start]);
  const t1 = Date.parse(t[end - 1]);
  const span = Math.max(1, t1 - t0);

  const visible = shown.map((s) => ({ ...s, values: s.values.slice(start, end) }));

  let maxV = 1;
  for (const s of visible) for (const v of s.values) if (v > maxV) maxV = v;
  const yMax = maxV * 1.12;

  const X = (ms) => P.l + ((ms - t0) / span) * innerW;
  const Y = (v) => P.t + (1 - v / yMax) * innerH;

  const parts = [];

  // horizontal grid + y labels
  for (let i = 0; i <= 4; i++) {
    const v = (yMax / 4) * i;
    const y = Y(v);
    parts.push(
      `<line class="grid" x1="${P.l}" y1="${y.toFixed(1)}" x2="${W - P.r}" y2="${y.toFixed(1)}"/>`,
      `<text class="axis" x="${P.l - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end">${fmtNum(Math.round(v))}</text>`,
    );
  }

  // x labels
  for (let i = 0; i < 5; i++) {
    const ms = t0 + (span * i) / 4;
    const anchor = i === 0 ? "start" : i === 4 ? "end" : "middle";
    parts.push(
      `<text class="axis" x="${X(ms).toFixed(1)}" y="${H - 8}" text-anchor="${anchor}">${fmtAxisTime(ms, span)}</text>`,
    );
  }

  // Lines are decimated for rendering when there are thousands of points;
  // the hover maths still uses the full resolution.
  const step = Math.max(1, Math.ceil(n / 900));
  const markerPts = [];

  for (const s of visible) {
    const pts = [];
    for (let i = 0; i < s.values.length; i += step) {
      pts.push(`${X(Date.parse(t[start + i])).toFixed(1)},${Y(s.values[i]).toFixed(1)}`);
    }
    const lastIdx = s.values.length - 1;
    if (lastIdx % step !== 0) {
      pts.push(`${X(t1).toFixed(1)},${Y(s.values[lastIdx]).toFixed(1)}`);
    }
    parts.push(
      `<polyline class="line" stroke="${s.color}" points="${pts.join(" ")}"/>`,
    );

    if (tracker.markers) {
      // Per-series threshold so a busy date line does not swamp a quiet
      // showing line. Accumulate drift so a slow sell-out still gets one
      // marker rather than thirty.
      const seriesMax = Math.max(1, ...s.values);
      const thr = Math.max(3, seriesMax * 0.03);
      let run = 0;
      for (let i = 1; i < s.values.length; i++) {
        run += s.values[i] - s.values[i - 1];
        if (Math.abs(run) >= thr) {
          markerPts.push({
            x: X(Date.parse(t[start + i])),
            y: Y(s.values[i]),
            dir: run > 0 ? 1 : -1,
            d: run,
          });
          run = 0;
        }
      }
    }
  }

  // Cap markers so the chart stays readable on busy days.
  const markers =
    markerPts.length > 140
      ? [...markerPts].sort((a, b) => Math.abs(b.d) - Math.abs(a.d)).slice(0, 140)
      : markerPts;

  for (const m of markers) {
    const z = 4.5;
    const pts =
      m.dir > 0
        ? `${m.x.toFixed(1)},${(m.y - z).toFixed(1)} ${(m.x - z).toFixed(1)},${(m.y + z).toFixed(1)} ${(m.x + z).toFixed(1)},${(m.y + z).toFixed(1)}`
        : `${m.x.toFixed(1)},${(m.y + z).toFixed(1)} ${(m.x - z).toFixed(1)},${(m.y - z).toFixed(1)} ${(m.x + z).toFixed(1)},${(m.y - z).toFixed(1)}`;
    parts.push(
      `<polygon class="mk ${m.dir > 0 ? "up" : "down"}" points="${pts}">` +
        `<title>${m.dir > 0 ? "+" : ""}${m.d} seats</title></polygon>`,
    );
  }

  parts.push(
    `<line id="cross" class="cross" x1="0" y1="${P.t}" x2="0" y2="${H - P.b}" visibility="hidden"/>`,
    `<rect id="hoverRect" x="${P.l}" y="${P.t}" width="${innerW}" height="${innerH}" fill="transparent"/>`,
  );

  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML = parts.join("");

  // --- hover ---
  const rect = $("#hoverRect");
  const cross = $("#cross");
  const wrap = $("#chartWrap");

  const hideTip = () => {
    tip.hidden = true;
    cross.setAttribute("visibility", "hidden");
  };

  rect.addEventListener("mouseleave", hideTip);
  rect.addEventListener("mousemove", (ev) => {
    const box = svg.getBoundingClientRect();
    if (box.width === 0) return;
    const px = ((ev.clientX - box.left) / box.width) * W;
    if (px < P.l || px > W - P.r) {
      hideTip();
      return;
    }

    const ms = t0 + ((px - P.l) / innerW) * span;

    // Binary search for the nearest sample.
    let lo = start;
    let hi = end - 1;
    let idx = start;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (Date.parse(t[mid]) <= ms) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    const x = X(Date.parse(t[idx]));
    cross.setAttribute("x1", x.toFixed(1));
    cross.setAttribute("x2", x.toFixed(1));
    cross.setAttribute("visibility", "visible");

    const rows = visible
      .map((s) => {
        const v = s.values[idx - start] ?? 0;
        const prev = idx > start ? s.values[idx - start - 1] ?? v : v;
        const d = v - prev;
        return (
          `<div class="tip-row"><i style="background:${s.color}"></i>` +
          `<span class="tip-name">${esc(s.label)}</span>` +
          `<span class="tip-val">${v}</span>` +
          `<span class="tip-d ${d > 0 ? "up" : d < 0 ? "down" : ""}">${d ? (d > 0 ? "+" : "") + d : ""}</span></div>`
        );
      })
      .join("");

    tip.innerHTML =
      `<div class="tip-time">${fmtTipTime(Date.parse(t[idx]))}</div>` +
      `<div class="tip-list">${rows}</div>`;
    tip.hidden = false;

    const wrapBox = wrap.getBoundingClientRect();
    let left = ev.clientX - wrapBox.left + 16;
    if (left + 230 > wrapBox.width) left = ev.clientX - wrapBox.left - 246;
    tip.style.left = `${Math.max(4, left)}px`;
    tip.style.top = `${Math.max(4, ev.clientY - wrapBox.top - 12)}px`;
  });

  renderLegend(everything);
  updateTrackerState();
}

function visibleRange() {
  const t = tracker.tape?.t ?? [];
  const range = TRACKER_RANGES.find((r) => r.id === tracker.range) ?? TRACKER_RANGES[2];
  if (!range.days || t.length < 2) return { start: 0, end: t.length };

  const last = Date.parse(t[t.length - 1]);
  const cutoff = last - range.days * 86400000;
  let start = 0;
  while (start < t.length - 1 && Date.parse(t[start]) < cutoff) start++;
  return { start, end: t.length };
}

function renderTrackerChips() {
  buildChips($("#trackerView"), TRACKER_VIEWS, () => tracker.view, (id) => {
    tracker.view = id;
    drawChart();
  });
  buildChips($("#trackerRange"), TRACKER_RANGES, () => tracker.range, (id) => {
    tracker.range = id;
    drawChart();
  });
}

function buildChips(box, items, current, onPick) {
  if (!box) return;
  box.innerHTML = "";
  for (const item of items) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.textContent = item.label;
    b.setAttribute("aria-pressed", String(current() === item.id));
    b.addEventListener("click", () => {
      $$(".chip", box).forEach((c) => c.setAttribute("aria-pressed", "false"));
      b.setAttribute("aria-pressed", "true");
      onPick(item.id);
    });
    box.appendChild(b);
  }
}

function renderLegend(series) {
  const box = $("#chartLegend");
  if (!box) return;

  if (!series || series.length === 0) {
    box.innerHTML = "";
    return;
  }

  box.innerHTML = series
    .map((s) => {
      const off = tracker.hidden.has(s.key);
      return (
        `<button type="button" class="legend-item ${off ? "off" : ""}" ` +
        `data-key="${esc(s.key)}" style="--c:${s.color}">` +
        `<i></i><span>${esc(s.label)}</span></button>`
      );
    })
    .join("");

  $$(".legend-item", box).forEach((b) => {
    b.addEventListener("click", () => {
      const key = b.dataset.key;
      if (tracker.hidden.has(key)) tracker.hidden.delete(key);
      else tracker.hidden.add(key);
      drawChart();
    });
  });
}

function renderSpark() {
  const svg = $("#trackerSpark svg");
  const tape = tracker.tape;
  if (!svg || !tape?.t?.length) return;

  const totals = tape.t.map((_, i) => {
    let sum = 0;
    for (const iso in tape.dates) sum += tape.dates[iso][i] ?? 0;
    return sum;
  });

  const W = 120;
  const H = 26;
  const pad = 2;
  let max = Math.max(1, ...totals);
  let min = Math.min(...totals);
  if (max === min) {
    // Flat so far — draw it down the middle rather than pinned to the floor.
    max = min + 1;
    min = min - 1;
  }

  const stride = Math.max(1, Math.ceil(totals.length / 120));
  const pts = [];
  for (let i = 0; i < totals.length; i += stride) {
    const x = pad + (i / Math.max(1, totals.length - 1)) * (W - pad * 2);
    const y = H - pad - ((totals[i] - min) / (max - min)) * (H - pad * 2);
    pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }
  // Always include the final point so the line ends at "now".
  const lastX = W - pad;
  const lastY = H - pad - ((totals[totals.length - 1] - min) / (max - min)) * (H - pad * 2);
  pts.push(`${lastX.toFixed(1)},${lastY.toFixed(1)}`);

  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML =
    `<polyline points="${pts.join(" ")}" fill="none" stroke="var(--good)" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>` +
    `<circle cx="${lastX.toFixed(1)}" cy="${lastY.toFixed(1)}" r="2.2" fill="var(--good)"/>`;
}

function updateTrackerState() {
  const tape = tracker.tape;
  if (!tape) return;
  const last = Date.parse(tape.t[tape.t.length - 1]);
  const ageMin = Math.max(0, Math.round((Date.now() - last) / 60000));
  const age =
    ageMin < 1 ? "just now" : ageMin < 60 ? `${ageMin} min ago` : `${Math.round(ageMin / 60)} h ago`;
  const n = tape.t.length;
  $("#trackerState").textContent = `${n} sample${n === 1 ? "" : "s"} · ${age}`;
}

// --- tracker formatting helpers ---

function dateShort(iso) {
  const d = new Date(`${iso}T12:00:00`);
  return `${DOW[d.getDay()]} ${d.getDate()}`;
}

function sessionLabel(id) {
  const s = state.index.sessions.find((x) => String(x.id) === String(id));
  if (!s) return `#${id}`;
  const d = new Date(`${s.date}T12:00:00`);
  return `${DOW[d.getDay()]} ${d.getDate()} · ${fmtTime(s.start)} · ${shortName(s.theatreName)}`;
}

function fmtNum(n) {
  if (n >= 1000) {
    const k = n / 1000;
    return `${k >= 10 ? Math.round(k) : k.toFixed(1)}k`;
  }
  return String(n);
}

function fmtAxisTime(ms, spanMs) {
  const d = new Date(ms);
  if (spanMs <= 36 * 3600 * 1000) {
    return d.toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString("en-CA", { month: "short", day: "numeric" });
}

function fmtTipTime(ms) {
  return new Date(ms).toLocaleString("en-CA", {
    weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

// ---------------------------------------------------------------------------
// Newly available — the seat ledger
//
// events.json is append-only: [seatId, label, sessionId, appearedMs,
// claimedMs|null] for every GOOD seat that was empty-then-available while we
// were watching. "Claimed" means the seat was gone at a later refresh —
// normally bought, sometimes sitting in someone else's cart.
//
// Baseline seats (available before monitoring began) are not here: they never
// "showed up". Seats that appear and sell between two polls cannot be seen at
// all; that is the one blind spot of a polling design.
// ---------------------------------------------------------------------------

const LEDGER_FILTERS = [
  { id: "open", label: "Still available" },
  { id: "claimed", label: "Claimed" },
  { id: "all", label: "All" },
];

const LEDGER_MAX_ROWS = 250;

const ledger = {
  entries: [],
  filter: "open",
  day: "all",
  format: "all",
  meta: new Map(),
};

async function initLedger() {
  const toggle = $("#ledgerToggle");
  const body = $("#ledgerBody");
  if (!toggle || !body) return;

  toggle.addEventListener("click", () => {
    const open = body.hidden;
    body.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.classList.toggle("open", open);
  });

  ledger.meta = new Map(state.index.sessions.map((s) => [String(s.id), s]));

  buildChips($("#ledgerFilter"), LEDGER_FILTERS, () => ledger.filter, (id) => {
    ledger.filter = id;
    renderLedger();
  });

  $("#ledger").hidden = false;

  try {
    const res = await fetch("data/events.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const tape = await res.json();
    ledger.entries = (tape?.events ?? []).map(([id, label, sessionId, t, c]) => ({
      id: String(id),
      label: String(label),
      sessionId: String(sessionId),
      t: Number(t),
      c: c == null ? null : Number(c),
    }));
  } catch {
    ledger.entries = [];
  }

  buildLedgerFilters();
  renderLedger();
}

// Day and screening-type chips, derived from the sessions the entries point at.
// A day with nothing open still keeps its chip (stable UI, honest empty state).
function buildLedgerFilters() {
  const seen = new Map();
  for (const e of ledger.entries) {
    const s = ledger.meta.get(e.sessionId);
    if (s) seen.set(e.sessionId, s);
  }

  const days = [...new Set([...seen.values()].map((s) => s.date).filter(Boolean))].sort();
  // Offer every experience type that occurs, not just each showing's primary one:
  // an "UltraAVX + 3D" screening is a real 3D screening and belongs under 3D.
  const formats = [...new Set(
    [...seen.values()].flatMap((s) => s.experienceTypes ?? []).filter(Boolean),
  )].sort((a, b) => {
    const ia = FORMAT_ORDER.indexOf(a);
    const ib = FORMAT_ORDER.indexOf(b);
    return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib) || a.localeCompare(b);
  });

  buildChips(
    $("#ledgerDay"),
    [{ id: "all", label: "All days" }, ...days.map((d) => ({ id: d, label: dateShort(d) }))],
    () => ledger.day,
    (id) => {
      ledger.day = id;
      renderLedger();
    },
  );

  buildChips(
    $("#ledgerType"),
    [{ id: "all", label: "All types" }, ...formats.map((f) => ({ id: f, label: f }))],
    () => ledger.format,
    (id) => {
      ledger.format = id;
      renderLedger();
    },
  );
}

function renderLedger() {
  const list = $("#ledgerList");
  const note = $("#ledgerNote");
  const badge = $("#ledgerBadge");
  const stateEl = $("#ledgerState");
  if (!list) return;

  const openCount = ledger.entries.filter((e) => e.c == null).length;

  badge.hidden = openCount === 0;
  badge.textContent = String(openCount);
  stateEl.textContent = ledger.entries.length
    ? `${openCount} open · ${ledger.entries.length} seen`
    : "watching";

  let rows = ledger.entries;
  if (ledger.filter === "open") rows = rows.filter((e) => e.c == null);
  else if (ledger.filter === "claimed") rows = rows.filter((e) => e.c != null);

  if (ledger.day !== "all") {
    rows = rows.filter((e) => ledger.meta.get(e.sessionId)?.date === ledger.day);
  }
  if (ledger.format !== "all") {
    rows = rows.filter((e) => {
      const s = ledger.meta.get(e.sessionId);
      return s ? (s.experienceTypes ?? []).includes(ledger.format) : false;
    });
  }

  // Newest activity first: a claim is news too, so judge by the later stamp.
  rows = [...rows].sort((a, b) => (b.c ?? b.t) - (a.c ?? a.t));

  if (rows.length === 0) {
    const what =
      ledger.filter === "open" ? "still-available" : ledger.filter === "claimed" ? "claimed" : "";
    const bits = [
      what,
      ledger.format === "all" ? "" : ledger.format,
      ledger.day === "all" ? "" : dateShort(ledger.day),
    ].filter(Boolean);

    list.innerHTML = `<div class="ledger-empty">${esc(
      ledger.entries.length === 0
        ? "No seats have appeared yet. The baseline is captured and watching."
        : bits.length
          ? `No ${bits.join(" ")} seats — try another day, type, or view.`
          : "Nothing here yet.",
    )}</div>`;
    note.textContent = "";
    return;
  }

  const shown = rows.slice(0, LEDGER_MAX_ROWS);

  const noteBits = [];
  if (ledger.day !== "all" || ledger.format !== "all") {
    noteBits.push(`${rows.length} of ${ledger.entries.length}`);
  }
  if (rows.length > shown.length) noteBits.push(`showing the newest ${shown.length}`);
  note.textContent = noteBits.join(" · ");

  list.innerHTML = shown.map(ledgerRowHtml).join("");

  $$("[data-jump]", list).forEach((el) =>
    el.addEventListener("click", () => jumpToSession(el.dataset.jump)),
  );
}

function ledgerRowHtml(e) {
  const s = ledger.meta.get(e.sessionId);
  const where = s
    ? `${dateShort(s.date)} · ${fmtTime(s.start)} · ${shortName(s.theatreName)}`
    : `showing ${e.sessionId} (no longer listed)`;

  const fmt =
    ledger.format !== "all" && (s?.experienceTypes ?? []).includes(ledger.format)
      ? ledger.format
      : s
        ? primaryFormat(s)
        : "";
  const fmtBadge =
    fmt && fmt !== "zzz"
      ? `<span class="ev-fmt" title="${esc((s.experienceTypes ?? []).join(", "))}">${esc(fmt)}</span>`
      : `<span class="ev-fmt empty" aria-hidden="true"></span>`;

  const status =
    e.c == null
      ? `<span class="ev-status open">available ${durationText(Date.now() - e.t)}</span>`
      : `<span class="ev-status taken">claimed ${fmtDayTime(e.c)} · held ${durationText(e.c - e.t)}</span>`;

  return (
    `<button type="button" class="ev-row" data-jump="${esc(e.sessionId)}">` +
    `<span class="ev-seat">${esc(e.label)}</span>` +
    fmtBadge +
    `<span class="ev-where">${esc(where)}</span>` +
    `<span class="ev-when">appeared ${fmtDayTime(e.t)}</span>` +
    status +
    `</button>`
  );
}

function jumpToSession(id) {
  const s = ledger.meta.get(String(id));
  if (!s) return;

  if (state.date !== s.date) {
    state.date = s.date;
    renderDateStrip();
    render();
  }

  const row = document.querySelector(`[data-session="${CSS.escape(String(id))}"]`);
  if (!row) {
    showBanner("That showing is currently hidden by your format filters.");
    return;
  }

  row.scrollIntoView({ block: "center", behavior: "smooth" });
  row.classList.add("flash");
  setTimeout(() => row.classList.remove("flash"), 2200);
}

function durationText(ms) {
  const min = Math.max(0, Math.round(ms / 60000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

function fmtClock(ms) {
  return fmtTime(new Date(ms).toISOString());
}

// Ledger stamps span days (and the backfill reaches back to Nov 30), so the
// day belongs next to the time: "Mon Dec 1, 2:11 PM".
function fmtDayTime(ms) {
  const d = new Date(ms);
  const month = d.toLocaleDateString("en-CA", { month: "short" });
  return `${DOW[d.getDay()]} ${month} ${d.getDate()}, ${fmtClock(ms)}`;
}

// ---------------------------------------------------------------------------

function esc(v) {
  return String(v).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

boot();
