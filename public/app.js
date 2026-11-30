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
};

const LS_HIDDEN = "doomsday.hiddenFormats";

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

  renderStamp();
  renderDateStrip();
  renderSortChips();
  renderHideChips();
  render();
  wireNotifyPanel();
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

  // Warn when the snapshot is older than 45 minutes (job runs every 15).
  const ageMin = (Date.now() - d.getTime()) / 60000;
  if (ageMin > 45) {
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

  return `
    <div class="row">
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
      <div class="actions">${mapBtn}${book}</div>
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

    out.push(
      `<div class="srow"><span class="rlabel">${esc(String(row.label))}</span>${cells.join("")}</div>`,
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

function esc(v) {
  return String(v).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

boot();
