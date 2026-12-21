// public/app.js — Six Finger Gauntlet frontend
// No frameworks, no build step. Loads index.json, lazy-loads seat maps.

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const state = {
  index: null,
  date: null,
  sort: "good",
  party: 1, // seats the user needs together
  hidden: new Set(), // lowercased format names the user chose to hide
  hideEmpty: false,
  alert: null, // alert-config.json — shared with the alert job
  alertFile: null, // the rules as committed to the repo
  alertDirty: false, // unsaved edits in this panel
};

const LS_HIDDEN = "doomsday.hiddenFormats";
const LS_PARTY = "doomsday.party";
const PARTY_SIZES = [1, 2, 3, 4];

// How long a screening wears the NEW badge after fetch.mjs first saw it. Long
// enough to catch a schedule drop on your next visit, short enough that the
// label still means something.
const NEW_WINDOW_MS = 12 * 3600 * 1000;

// How long the "checking" countdown and the "on sale" chip stay up. The
// countdown starts at firstSeen, so it is shared by every visitor rather than
// restarting on page load.
const SALE_WINDOW_MS = 15 * 60 * 1000;

// Anchor "now" to the server so a wrong device clock cannot make the countdown
// jump. `Date` is set from the index response header; generatedAt is a fallback.
let clockAnchor = null; // { server, local }
function setClockAnchor(serverMs) {
  if (Number.isFinite(serverMs)) {
    clockAnchor = { server: serverMs, local: Date.now() };
  }
}
function serverNow() {
  return clockAnchor ? clockAnchor.server + (Date.now() - clockAnchor.local) : Date.now();
}
function mmss(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

// Fallback if alert-config.json can't be loaded.
const DEFAULT_ALERT = {
  enabled: true,
  newScreenings: true,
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
  { id: "tough", label: "Toughest" },
];

// Preferred display order for format tags; anything unlisted sorts after, alphabetically.
const FORMAT_ORDER = [
  "UltraAVX", "IMAX", "3D", "D-BOX", "Dolby Atmos",
  "ScreenX", "VIP 19+", "Recliner", "Regular", "Laser Projection",
];

// Highlighted tags — the ones worth seeing at a glance.
const HI = new Set(["UltraAVX", "IMAX", "3D", "D-BOX", "ScreenX", "Dolby Atmos"]);

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// ---------------------------------------------------------------------------
// Difficulty model constants
// ---------------------------------------------------------------------------

// Straight-line km to Yonge–Dundas. Only ever used in coarse bands, so the
// approximate coordinates are good enough.
const THEATRE_GEO = {
  7260: [43.6205, -79.5170], // Queensway
  7408: [43.7893, -79.5350], // Vaughan
  7406: [43.7250, -79.4520], // Yorkdale
  7402: [43.6497, -79.3891], // Scotiabank Toronto
  7130: [43.6561, -79.3802], // Yonge-Dundas
  7400: [43.7064, -79.3986], // Yonge-Eglinton
  7139: [43.7360, -79.3450], // Don Mills VIP
  7199: [43.6708, -79.3898], // Varsity
  7298: [43.7698, -79.4110], // Empress Walk
  7115: [43.7780, -79.3440], // Fairview Mall
  7404: [43.7764, -79.2575], // Scarborough
  7253: [43.7350, -79.2850], // Eglinton Town Centre
  7240: [43.7860, -79.1930], // Morningside
};
const CORE = [43.6561, -79.3802];

// Fallback demand shape, used only when a date or venue has too little live
// inventory to measure. The live supply model (buildSupply) overrides it: the
// hand-tuned order goes stale the moment Cineplex adds or pulls a slate.
const DAY_PRIOR = {
  "2026-12-17": 28,
  "2026-12-18": 26,
  "2026-12-19": 17,
  "2026-12-20": 11,
  "2026-12-21": 6,
};

// Live demand maps inventory + 24h sales pace onto the 28-point day component.
// Fill is the primary signal; pace is a capped nudge because most dates still
// have tiny absolute sales this far out.
const DAY_POINTS = 28;
const FILL_FLOOR = 0.40;
const FILL_SPAN = 0.45;
const PACE_SCALE = 1.5;
const PACE_CAP = 0.06;
const OBSERVED_WEIGHT = 0.85;
const VENUE_WEIGHT = 0.8;
const VENUE_MIN_SHOWINGS = 3;
const VENUE_MIN_CAPACITY = 500;
const LIVE_POLL_MS = 30000;

// Six bands, decided by seats left AND how full the room is (see difficultyOf).
// The score only orders showings inside a band.
const DIFF_BANDS = [
  { label: "Freely available", lo: 0, hi: 24, cls: "d1" },
  { label: "Act Soon", lo: 25, hi: 49, cls: "d2" },
  { label: "Tight", lo: 50, hi: 69, cls: "d3" },
  { label: "Hard", lo: 70, hi: 89, cls: "d4" },
  { label: "Very hard", lo: 90, hi: 99, cls: "d5" },
  { label: "Sold out", lo: 100, hi: 100, cls: "d0" },
];

const BAND_BY_LABEL = Object.fromEntries(DIFF_BANDS.map((b) => [b.label, b]));
const BAND_ORDER = DIFF_BANDS.map((b) => b.label);

// An absolute seat count can be misleading: 32 seats in a 427-seat room are
// nearly sold out. These thresholds set a minimum band from the share of
// bookable seats still open; the final band is the harder of the two.
const FILL_FREE = 0.40;
const FILL_ACT_SOON = 0.18;
const FILL_TIGHT = 0.08;
const FILL_HARD = 0.03;

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  try {
    const res = await fetch("data/index.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.index = await res.json();
    setClockAnchor(Date.parse(res.headers.get("date") ?? ""));
    if (!clockAnchor) setClockAnchor(Date.parse(state.index.generatedAt));
    live.etag = res.headers.get("etag");
    live.lastModified = res.headers.get("last-modified");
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
  loadParty();

  // Pair data only exists once the refresh job has run against a seat map, so
  // hide the party control rather than claiming every showing is sold out.
  const runsReady = state.index.sessions.some((s) => Array.isArray(s.counts?.runs));
  if (!runsReady) state.party = 1;
  state.runsReady = runsReady;

  await initDemand();

  renderStamp();
  renderDateStrip();
  renderPartyChips();
  syncPartyCopy();
  renderSortChips();
  renderHideChips();
  wireFilterSheet();
  wireDiffTips();
  render();
  wireNotifyPanel();
  ledger.ready = initLedger();
  await loadAlertConfig();

  $("#hideEmpty").addEventListener("change", (e) => {
    state.hideEmpty = e.target.checked;
    updateFilterCount();
    render();
  });

  $("#clearHidden").addEventListener("click", () => {
    state.hidden.clear();
    saveHidden();
    renderHideChips();
    updateFilterCount();
    render();
  });

  startLivePolling();
  setInterval(tickCountdowns, 1000);
}

// ---------------------------------------------------------------------------
// Mobile filter sheet
// ---------------------------------------------------------------------------

function wireFilterSheet() {
  const btn = $("#filterBtn");
  const sheet = $("#filterSheet");
  const scrim = $("#sheetScrim");
  const done = $("#sheetDone");
  if (!btn || !sheet) return;

  const open = () => {
    sheet.classList.add("open");
    scrim.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    document.body.classList.add("sheet-open");
  };

  const close = () => {
    sheet.classList.remove("open");
    scrim.hidden = true;
    btn.setAttribute("aria-expanded", "false");
    document.body.classList.remove("sheet-open");
  };

  btn.addEventListener("click", () => {
    if (sheet.classList.contains("open")) close();
    else open();
  });
  done.addEventListener("click", close);
  scrim.addEventListener("click", close);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && sheet.classList.contains("open")) close();
  });

  // Leaving the mobile breakpoint (rotation, resize) must not leave the page
  // scroll-locked behind a sheet that is now the desktop filter bar.
  const mq = window.matchMedia("(max-width: 760px)");
  const onBreakpoint = (e) => {
    if (!e.matches && sheet.classList.contains("open")) close();
  };
  if (mq.addEventListener) mq.addEventListener("change", onBreakpoint);
  else if (mq.addListener) mq.addListener(onBreakpoint);

  // Keep the sheet open while filters change; only the Done button closes it.
  updateFilterCount();
}

function updateFilterCount() {
  const badge = $("#filterCount");
  if (!badge) return;
  const n =
    state.hidden.size +
    (state.hideEmpty ? 1 : 0) +
    (state.sort !== "good" ? 1 : 0) +
    (state.party > 1 ? 1 : 0);
  badge.hidden = n === 0;
  badge.textContent = String(n);
}

// ---------------------------------------------------------------------------
// Notification setup panel
// ---------------------------------------------------------------------------

const LS_TOPIC = "doomsday.ntfyTopic";
const LS_ALERT = "doomsday.alertConfig";

function wireNotifyPanel() {
  const toggle = $("#notifyToggle");
  const body = $("#notifyBody");
  if (!toggle || !body) return;

  toggle.addEventListener("click", () => {
    const open = body.hidden;
    body.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.classList.toggle("open", open);
  });

  // --- step tabs ---
  const stepBtns = $$(".nstep-btn");
  const stepPanels = $$(".nstep");
  const showStep = (step) => {
    for (const b of stepBtns) {
      b.setAttribute("aria-selected", String(b.dataset.step === step));
    }
    for (const p of stepPanels) p.hidden = p.dataset.step !== step;
  };
  for (const b of stepBtns) {
    b.addEventListener("click", () => showStep(b.dataset.step));
  }
  showStep("connect");

  // --- topic ---
  const input = $("#topicInput");
  const reveal = $("#topicReveal");
  const testBtn = $("#testBtn");
  const msg = $("#testMsg");

  const topicValue = () => input.value.trim();
  const updateTopicLink = () => {
    const t = topicValue();
    $("#topicOpen").href = t
      ? `https://ntfy.sh/${encodeURIComponent(t)}`
      : "https://ntfy.sh";
  };
  input.addEventListener("input", updateTopicLink);

  try {
    const saved = localStorage.getItem(LS_TOPIC);
    if (saved) {
      input.value = saved;
      setNotifyState("topic entered · not verified");
    }
  } catch { /* ignore */ }
  updateTopicLink();

  reveal.addEventListener("click", () => {
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    reveal.textContent = showing ? "Show" : "Hide";
    reveal.setAttribute("aria-pressed", String(!showing));
  });

  $("#topicGenerate").addEventListener("click", () => {
    input.value = randomTopic();
    updateTopicLink();
    msg.className = "notify-msg";
    msg.textContent = "New private topic generated. Subscribe to it on your phone.";
  });

  $("#topicCopy").addEventListener("click", async () => {
    if (!topicValue()) {
      msg.className = "notify-msg err";
      msg.textContent = "Enter or generate a topic first.";
      return;
    }
    const ok = await copyText(topicValue());
    msg.className = ok ? "notify-msg ok" : "notify-msg err";
    msg.textContent = ok ? "Topic copied." : "Could not copy — select the text and copy manually.";
  });

  // --- test (uses the current, unsaved rule selections) ---
  testBtn.addEventListener("click", async () => {
    const topic = topicValue();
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

    const cfg = collectAlertConfig();
    if (cfg.theatres.length === 0) {
      msg.className = "notify-msg err";
      msg.textContent = "Pick at least one theatre in step 2 before testing.";
      return;
    }

    testBtn.disabled = true;
    testBtn.textContent = "Sending…";
    msg.className = "notify-msg";
    msg.textContent = "";

    try {
      // Publish straight to ntfy from the browser — ntfy allows cross-origin
      // POSTs, so this works on both the local preview and GitHub Pages
      // (which is static and rejects POSTs to its own URLs entirely).
      const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: "POST",
        headers: {
          Title: "Doomsday test · your current rules",
          Priority: cfg.priorityDates.length ? "high" : "default",
          Tags: "clapper",
        },
        body: testMessage(cfg),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`ntfy responded ${res.status}: ${text.slice(0, 120)}`);
      }

      const ack = await res.json().catch(() => ({}));
      if (!ack.id) throw new Error("ntfy did not confirm delivery");

      try { localStorage.setItem(LS_TOPIC, topic); } catch { /* ignore */ }
      setNotifyState("test delivered ✓");
      msg.className = "notify-msg ok";
      msg.textContent = "Sent with your current rules. Check your device — it should arrive within a few seconds.";
    } catch (err) {
      setNotifyState("test failed");
      msg.className = "notify-msg err";
      msg.textContent = `Could not send: ${err.message}`;
    } finally {
      testBtn.disabled = false;
      testBtn.textContent = "Send test";
    }
  });

  // --- threshold stepper ---
  const threshold = $("#alertThreshold");
  const clampThreshold = () => {
    const v = Math.min(50, Math.max(1, Number(threshold.value) || 1));
    threshold.value = String(v);
    return v;
  };
  threshold.addEventListener("input", () => {
    syncThresholdText();
    updateRuleUI();
  });
  threshold.addEventListener("change", () => {
    clampThreshold();
    updateRuleUI();
  });
  $("#thresholdMinus").addEventListener("click", () => {
    threshold.value = String(Math.max(1, (Number(threshold.value) || 1) - 1));
    updateRuleUI();
  });
  $("#thresholdPlus").addEventListener("click", () => {
    threshold.value = String(Math.min(50, (Number(threshold.value) || 1) + 1));
    updateRuleUI();
  });
  $$("[data-threshold]").forEach((b) => {
    b.addEventListener("click", () => {
      threshold.value = b.dataset.threshold;
      updateRuleUI();
    });
  });

  // --- new-screening push toggle ---
  const newScreenings = $("#alertNewScreenings");
  if (newScreenings) newScreenings.addEventListener("change", onRuleChange);

  // --- clear shortcuts ---
  $("#clearFormats").addEventListener("click", () => {
    $$("#alertFormats .chip").forEach((b) => b.setAttribute("aria-pressed", "false"));
    onRuleChange();
  });
  $("#clearPriority").addEventListener("click", () => {
    $$("#priorityDates .chip").forEach((b) => b.setAttribute("aria-pressed", "false"));
    onRuleChange();
  });

  // --- publish actions ---
  $("#saveConfig").addEventListener("click", saveAlertConfig);
  $("#copyConfig").addEventListener("click", async () => {
    const ok = await copyText(JSON.stringify(collectAlertConfig(), null, 2) + "\n");
    const el = $("#configMsg");
    el.className = ok ? "notify-msg ok" : "notify-msg err";
    el.textContent = ok
      ? "JSON copied. Paste it over public/data/alert-config.json on GitHub."
      : "Could not copy — open Preview JSON and copy it manually.";
  });
  $("#downloadConfig").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(collectAlertConfig(), null, 2) + "\n"], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "alert-config.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const el = $("#configMsg");
    el.className = "notify-msg ok";
    el.textContent = "Downloaded alert-config.json.";
  });
  $("#discardDraft").addEventListener("click", () => {
    try { localStorage.removeItem(LS_ALERT); } catch { /* ignore */ }
    state.alert = { ...DEFAULT_ALERT, ...(state.alertFile ?? {}) };
    renderAlertSettings();
    const el = $("#configMsg");
    el.className = "notify-msg";
    el.textContent = "Local draft discarded. Showing the published rules.";
  });
}

function setNotifyState(text) {
  const el = $("#notifyState");
  if (el) el.textContent = text;
}

function randomTopic() {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = new Uint8Array(22);
  crypto.getRandomValues(bytes);
  let out = "doomsday-seats-";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

function testMessage(cfg) {
  const n = cfg.theatres.length;
  const fmt = cfg.excludeFormats.length
    ? `Skipping ${cfg.excludeFormats.join(", ")}.`
    : "All formats alert.";
  const urgent = cfg.priorityDates.length
    ? `Urgent on ${cfg.priorityDates.map(dateShort).join(", ")}.`
    : "No urgent dates.";
  return [
    "Test alert — your seat alerts are wired up. 🎬",
    "",
    `Watching ${n} theatre${n === 1 ? "" : "s"}.`,
    `Alert when one showing gains ${cfg.threshold}+ good seat${cfg.threshold === 1 ? "" : "s"} at once.`,
    `New screenings: ${cfg.newScreenings ? "on" : "off"}.`,
    fmt,
    urgent,
    "",
    "This is what a real alert will look like. No seats were harmed.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Alert settings — shared config (public/data/alert-config.json)
// ---------------------------------------------------------------------------

async function loadAlertConfig() {
  // Local edits win over the committed file, so tweaks survive reloads
  // until the user pastes the JSON back into the repo.
  let local = null;
  try {
    const raw = localStorage.getItem(LS_ALERT);
    if (raw) local = JSON.parse(raw);
  } catch { /* ignore */ }

  let file = null;
  try {
    const res = await fetch("data/alert-config.json", { cache: "no-store" });
    if (res.ok) file = await res.json();
  } catch { /* fall back to defaults */ }

  state.alertFile = file;
  state.alertDirty = false;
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
      onRuleChange();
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
      syncFormatClear();
      onRuleChange();
    });
    fbox.appendChild(b);
  }
  syncFormatClear();

  // --- new-screening push toggle ---
  const newScreenings = $("#alertNewScreenings");
  if (newScreenings) newScreenings.checked = cfg.newScreenings !== false;

  // --- threshold ---
  $("#alertThreshold").value = String(cfg.threshold ?? 1);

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
      onRuleChange();
    });
    pbox.appendChild(b);
  }

  // --- quick theatre picks ---
  $("#selAllTheatres").onclick = () => {
    setTheatrePicks(state.index.theatres.map((t) => t.id));
    onRuleChange();
  };
  $("#selNoneTheatres").onclick = () => {
    setTheatrePicks([]);
    onRuleChange();
  };
  $("#selDefaultTheatres").onclick = () => {
    setTheatrePicks(DEFAULT_THEATRES);
    onRuleChange();
  };

  updateRuleUI();
}

function syncFormatClear() {
  const n = $$("#alertFormats .chip[aria-pressed='true']").length;
  $("#clearFormats").hidden = n === 0;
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
  const v = Math.min(50, Math.max(1, Number($("#alertThreshold").value) || 1));
  const el = $("#thresholdText");
  if (el) el.textContent = String(v);

  const hint = $("#thresholdHint");
  if (hint) {
    hint.textContent = v === 1
      ? "Any single new good seat triggers an alert."
      : `A showing must gain ${v} or more good seats between two refreshes.`;
  }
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
    newScreenings: $("#alertNewScreenings")
      ? $("#alertNewScreenings").checked
      : state.alert?.newScreenings !== false,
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
  state.alertDirty = false;

  try {
    localStorage.setItem(LS_ALERT, JSON.stringify(cfg));
  } catch { /* private mode */ }

  $("#alertThreshold").value = String(cfg.threshold);
  updateRuleUI();

  const msg = $("#configMsg");
  msg.className = "notify-msg ok";
  msg.textContent = cfg.theatres.length === 0
    ? "Saved on this device — but no theatres selected, so nothing will alert."
    : `Saved on this device. ${cfg.theatres.length} theatre(s), threshold ${cfg.threshold}` +
      (cfg.newScreenings ? "" : ", new screenings off") +
      (cfg.excludeFormats.length ? `, avoiding ${cfg.excludeFormats.length} format(s)` : "") +
      (cfg.priorityDates.length ? `, urgent on ${cfg.priorityDates.join(", ")}` : "") +
      ". Copy or download the JSON to publish it.";
}

function onRuleChange() {
  state.alertDirty = true;
  const msg = $("#configMsg");
  if (msg) {
    msg.className = "notify-msg";
    msg.textContent = "Unsaved changes — save, copy, or download when ready.";
  }
  updateRuleUI();
}

function updateRuleUI() {
  syncThresholdText();
  renderRuleSummary();
  updateConfigView();
  renderAlertPreview();
  updateDraftState();
}

function renderRuleSummary() {
  const box = $("#ruleSummary");
  if (!box) return;

  const cfg = collectAlertConfig();
  const n = cfg.theatres.length;
  const urgent = cfg.priorityDates ?? [];

  box.innerHTML = `
    <div class="nsum-line"><span class="nsum-k">Theatres</span><span class="nsum-v">${
      n ? `${n} selected` : '<em>none — no alerts will send</em>'
    }</span></div>
    <div class="nsum-line"><span class="nsum-k">New shows</span><span class="nsum-v">${
      cfg.newScreenings ? "alert" : "off — site only"
    }</span></div>
    <div class="nsum-line"><span class="nsum-k">Trigger</span><span class="nsum-v">${
      cfg.threshold
    }+ good seat${cfg.threshold === 1 ? "" : "s"} opening at once</span></div>
    <div class="nsum-line"><span class="nsum-k">Formats</span><span class="nsum-v">${
      cfg.excludeFormats.length
        ? `never ${esc(cfg.excludeFormats.join(", "))}`
        : "all formats alert"
    }</span></div>
    <div class="nsum-line"><span class="nsum-k">Urgent</span><span class="nsum-v">${
      urgent.length ? esc(urgent.map(dateShort).join(", ")) : "none"
    }</span></div>`;
}

function renderAlertPreview() {
  const box = $("#alertPreview");
  if (!box) return;

  const cfg = collectAlertConfig();
  const names = cfg.theatres.map(theatreName).map(shortName);
  const shown = names.slice(0, 2).join(" / ");
  const extra = names.length > 2 ? ` +${names.length - 2} more` : "";
  const urgent = cfg.priorityDates ?? [];

  box.innerHTML = `
    <div class="preview-card">
      <div class="preview-top"><span class="preview-app">ntfy</span><span>now</span></div>
      <div class="preview-title">🎬 Doomsday seats</div>
      <div class="preview-body">${
        names.length
          ? `<b>${cfg.threshold}+ good seat${cfg.threshold === 1 ? "" : "s"}</b> just opened at ${esc(shown)}${esc(extra)}.`
          : "<b>No theatres selected.</b> This alert would never send."
      }</div>
      <div class="preview-meta">${
        urgent.length ? `Urgent · ${esc(urgent.map(dateShort).join(", "))}` : "Normal priority"
      }${
        cfg.excludeFormats.length
          ? ` · skipping ${esc(cfg.excludeFormats.join(", "))}`
          : ""
      }${
        cfg.newScreenings ? "" : " · new screenings off"
      }</div>
    </div>`;
}

function updateConfigView() {
  const cfg = collectAlertConfig();
  const view = $("#cfgView");
  if (view) view.textContent = JSON.stringify(cfg, null, 2);

  const differs = configDiffersFromFile();
  const badge = $("#cfgBadge");
  if (badge) {
    badge.textContent = differs
      ? "local draft"
      : state.alertFile
        ? "published file"
        : "not published";
  }

  const note = $("#draftNote");
  if (note) note.hidden = !differs;
}

function updateDraftState() {
  const differs = configDiffersFromFile();
  setNotifyState(
    differs ? "local draft" : state.alertFile ? "published rules" : "not configured",
  );
}

function configSignature(cfg) {
  return JSON.stringify({
    enabled: cfg.enabled !== false,
    newScreenings: cfg.newScreenings !== false,
    theatres: [...(cfg.theatres ?? [])].map(Number).sort((a, b) => a - b),
    excludeFormats: [...(cfg.excludeFormats ?? [])].map((f) => String(f).toLowerCase()).sort(),
    threshold: Number(cfg.threshold ?? 1),
    priorityDates: [...(cfg.priorityDates ?? [])].sort(),
    dates: cfg.dates ?? DEFAULT_ALERT.dates,
    siteUrl: cfg.siteUrl ?? "",
  });
}

function configDiffersFromFile() {
  const base = { ...DEFAULT_ALERT, ...(state.alertFile ?? {}) };
  return configSignature(collectAlertConfig()) !== configSignature(base);
}

function theatreName(id) {
  const t = state.index.theatres.find((x) => Number(x.id) === Number(id));
  return t ? t.name : String(id);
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
  const when = d.toLocaleString("en-CA", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });

  // Warn when the snapshot is older than 30 minutes (runs every ~5 by day,
  // ~15 overnight). A live refresh clears the warning again.
  const ageMin = (Date.now() - d.getTime()) / 60000;
  const stale = ageMin > 30;
  el.classList.toggle("stale", stale);
  el.textContent = `data as of ${when}${stale ? " — may be stale" : ""}`;
  el.title = "Refreshes every 30 seconds while this tab is visible";
}

function renderDateStrip() {
  const strip = $("#datestrip");
  strip.innerHTML = "";

  for (const iso of state.index.dates) {
    const d = new Date(`${iso}T12:00:00`);
    const isPreview = iso === state.index.film.preview;
    const isOpening = iso === state.index.film.opens;
    const hasNew = state.index.sessions.some((s) => s.date === iso && isNewSession(s));

    const btn = document.createElement("button");
    btn.className = hasNew ? "day has-new" : "day";
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(iso === state.date));
    if (hasNew) btn.title = "New screenings added in the last 12 hours";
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

// ---------------------------------------------------------------------------
// Party size — "how many of us need to sit together?"
// ---------------------------------------------------------------------------

function loadParty() {
  try {
    const n = Number(localStorage.getItem(LS_PARTY));
    if (PARTY_SIZES.includes(n)) state.party = n;
  } catch {
    /* private mode */
  }
}

function saveParty() {
  try {
    localStorage.setItem(LS_PARTY, String(state.party));
  } catch {
    /* private mode */
  }
}

function renderPartyChips() {
  const ctrl = $("#partyCtrl");
  const box = $("#partyChips");
  if (!ctrl || !box) return;

  // No run data yet means pair counts would be wrong, not zero. Hide instead.
  ctrl.hidden = !state.runsReady;
  box.innerHTML = "";
  if (!state.runsReady) return;

  for (const n of PARTY_SIZES) {
    const b = document.createElement("button");
    b.className = "chip";
    b.type = "button";
    b.textContent = String(n);
    b.title = n === 1 ? "Just me — any open good seat" : `${n} seats together`;
    b.setAttribute("aria-pressed", String(n === state.party));
    b.addEventListener("click", () => {
      state.party = n;
      saveParty();
      $$(".chip", box).forEach((c) => c.setAttribute("aria-pressed", "false"));
      b.setAttribute("aria-pressed", "true");
      syncPartyCopy();
      updateFilterCount();
      render();
    });
    box.appendChild(b);
  }
}

function syncPartyCopy() {
  const label = $("#hideEmptyLabel");
  if (label) {
    label.textContent =
      state.party === 1
        ? "Hide showings with no good seats"
        : `Hide showings without ${state.party} seats together`;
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
      updateFilterCount();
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
      updateFilterCount();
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

  if (mode === "tough") {
    return (a, b) =>
      (difficultyOf(b)?.score ?? -1) - (difficultyOf(a)?.score ?? -1) || byTime(a, b);
  }

  if (mode === "format") {
    return (a, b) =>
      primaryFormat(a).localeCompare(primaryFormat(b)) ||
      goodSeatsFor(b) - goodSeatsFor(a) ||
      byTime(a, b);
  }

  // Default: most usable seats first, for the party size you picked.
  return (a, b) => goodSeatsFor(b) - goodSeatsFor(a) || byTime(a, b);
}

// ---------------------------------------------------------------------------
// Events, shared by the demand model and the ledger
// ---------------------------------------------------------------------------

const eventsCache = { promise: null };

function loadEvents(fresh = false) {
  if (fresh) eventsCache.promise = null;
  if (!eventsCache.promise) {
    eventsCache.promise = fetch("data/events.json", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : { events: [] }))
      .then((tape) => (Array.isArray(tape?.events) ? tape.events : []))
      .catch(() => []);
  }
  return eventsCache.promise;
}



// ---------------------------------------------------------------------------
// Difficulty: how hard is it to get into this showing?
//
// Seat supply decides the band; date, time, format and distance only shift the
// number inside that band. Venue turnover from the seat ledger is shown as
// context, never scored, because the ledger is days old and a venue with five
// claims should not outrank one with eighty.
// ---------------------------------------------------------------------------

const diff = { model: null, supply: null };

async function initDemand(fresh = false) {
  try {
    const [events, history] = await Promise.all([
      loadEvents(fresh),
      loadHistory(fresh),
    ]);
    diff.model = buildDemand(events, state.index.sessions);
    diff.supply = buildSupply(
      history,
      state.index.sessions,
      Date.parse(state.index.generatedAt) || Date.now(),
    );
  } catch {
    diff.model = null;
    diff.supply = null;
  }
}

function buildDemand(tape, sessions) {
  const byId = new Map(sessions.map((s) => [String(s.id), s]));

  // One cycle per physical seat. A seat that is released and re-held would
  // otherwise restart its dwell clock and look like fresh demand.
  const keyed = new Map();
  for (const e of tape) {
    const key = `${e[2]}|${e[1]}`;
    const prev = keyed.get(key);
    if (!prev || Number(e[3]) < Number(prev[3])) keyed.set(key, e);
  }

  // The first batch seen in a showing was already open, not newly opened.
  const firstSeen = new Map();
  for (const e of keyed.values()) {
    const sid = String(e[2]);
    const t = Number(e[3]);
    if (!firstSeen.has(sid) || t < firstSeen.get(sid)) firstSeen.set(sid, t);
  }

  const samples = [];
  const theatre = new Map();
  const session = new Map();

  for (const e of keyed.values()) {
    if (e[4] == null) continue;
    const sid = String(e[2]);
    const a = Number(e[3]);
    const c = Number(e[4]);
    if (a === firstSeen.get(sid)) continue;
    const minutes = (c - a) / 60000;
    if (!(minutes > 0)) continue;

    samples.push(minutes);
    const s = byId.get(sid);
    if (!s) continue;
    const tk = String(s.theatreId);
    if (!theatre.has(tk)) theatre.set(tk, []);
    theatre.get(tk).push(minutes);
    if (!session.has(sid)) session.set(sid, []);
    session.get(sid).push(minutes);
  }

  if (samples.length < 20) return null;

  samples.sort((a, b) => a - b);
  const global = samples[Math.floor(samples.length / 2)];
  const K = 12;

  const th = new Map();
  for (const [k, list] of theatre) {
    list.sort((a, b) => a - b);
    const median = list[Math.floor(list.length / 2)];
    th.set(k, {
      dwell: (list.length * median + K * global) / (list.length + K),
      n: list.length,
    });
  }

  const sess = new Map();
  for (const [k, list] of session) {
    if (list.length < 5) continue;
    list.sort((a, b) => a - b);
    sess.set(k, { dwell: list[Math.floor(list.length / 2)] });
  }

  return { global, theatre: th, session: sess };
}

// ---------------------------------------------------------------------------
// Live supply model: how much of each date / venue is already gone
//
// history.json is a sparse delta tape. Replaying it to a cutoff gives the
// good-seat count for every session at that moment, which is enough to measure
// 24-hour sales pace. Fill is measured from the current index, so added or
// withdrawn screenings change the denominator immediately.
// ---------------------------------------------------------------------------

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

function replayGood(history, cutoffMs) {
  const out = new Map();
  for (const [id, v] of Object.entries(history?.base ?? {})) {
    const n = Number(v);
    if (Number.isFinite(n)) out.set(String(id), n);
  }
  for (const smp of history?.samples ?? []) {
    const t = Date.parse(smp?.t ?? "");
    if (!Number.isFinite(t) || t > cutoffMs) break;
    for (const [id, v] of Object.entries(smp?.d ?? {})) {
      const n = Number(v);
      if (Number.isFinite(n)) out.set(String(id), n);
    }
  }
  return out;
}

function supplyBucket(map, key, good, capacity, sold) {
  let b = map.get(key);
  if (!b) map.set(key, (b = { good: 0, capacity: 0, sold: 0, showings: 0 }));
  b.good += good;
  b.capacity += capacity;
  b.sold += sold;
  b.showings++;
}

function fillDemand(b) {
  const fill = b.capacity ? 1 - b.good / b.capacity : 0;
  const pace = b.capacity ? b.sold / b.capacity : 0;
  return {
    fill,
    pace,
    value: clamp01(
      (fill - FILL_FLOOR) / FILL_SPAN +
        Math.min(PACE_CAP, Math.max(0, pace) * PACE_SCALE),
    ),
  };
}

function buildSupply(history, sessions, nowMs) {
  const before = replayGood(history, nowMs - 24 * 3600 * 1000);
  const dates = new Map();
  const venues = new Map();

  for (const s of sessions) {
    const c = s.counts;
    if (!c) continue;
    const capacity = Math.max((c.total ?? 0) - (c.filtered ?? 0), 0);
    if (!capacity) continue;

    const rawGood = Number(c.goodSeats);
    const good = Math.max(0, Math.min(Number.isFinite(rawGood) ? rawGood : 0, capacity));
    const id = String(s.id);
    const had = before.has(id) ? Number(before.get(id)) : null;
    const sold = Number.isFinite(had) ? Math.max(0, had - good) : 0;

    supplyBucket(dates, s.date, good, capacity, sold);
    supplyBucket(venues, `${s.date}|${s.theatreId}`, good, capacity, sold);
  }

  const dateDemand = new Map();
  for (const [date, b] of dates) {
    const { fill, pace, value } = fillDemand(b);
    const prior = (DAY_PRIOR[date] ?? 14) / DAY_POINTS;
    // Live inventory leads; the old hand-tuned shape only anchors the edge.
    const demand = clamp01(OBSERVED_WEIGHT * value + (1 - OBSERVED_WEIGHT) * prior);
    dateDemand.set(date, { ...b, fill, pace, demand });
  }

  const venueDemand = new Map();
  for (const [key, b] of venues) {
    const { fill, pace, value } = fillDemand(b);
    const date = key.slice(0, 10);
    const d = dateDemand.get(date)?.demand ?? (DAY_PRIOR[date] ?? 14) / DAY_POINTS;
    const demand = clamp01(VENUE_WEIGHT * value + (1 - VENUE_WEIGHT) * d);
    venueDemand.set(key, { ...b, fill, pace, demand });
  }

  return { at: nowMs, dates: dateDemand, venues: venueDemand };
}

function venueSupply(s) {
  const v = diff.supply?.venues.get(`${s.date}|${s.theatreId}`);
  if (!v || v.showings < VENUE_MIN_SHOWINGS || v.capacity < VENUE_MIN_CAPACITY) return null;
  return v;
}

function dayPointsFor(s) {
  const v = venueSupply(s);
  if (v) return DAY_POINTS * v.demand;
  const d = diff.supply?.dates.get(s.date);
  if (d) return DAY_POINTS * d.demand;
  return DAY_PRIOR[s.date] ?? 14;
}

function kmFromCore(theatreId) {
  const g = THEATRE_GEO[theatreId];
  if (!g) return null;
  const dLat = (g[0] - CORE[0]) * 111.32;
  const dLon = (g[1] - CORE[1]) * 111.32 * Math.cos(((g[0] + CORE[0]) / 2) * (Math.PI / 180));
  return Math.hypot(dLat, dLon);
}

function timePoints(iso) {
  const h = new Date(iso).getHours();
  if (h >= 18 && h < 21) return 14;
  if (h === 21) return 12;
  if (h === 22) return 13; // late shows are nearly as full as prime
  if (h >= 23) return 10;
  if (h >= 12 && h < 17) return 9;
  return 5;
}

function formatPoints(s) {
  const t = s.experienceTypes ?? [];
  let p;
  if (t.includes("UltraAVX")) p = 27;
  else if (t.includes("VIP 19+")) p = 15;
  else if (t.includes("Regular")) p = 6;
  else if (t.includes("ScreenX")) p = 4;
  else if (t.includes("3D")) p = 2;
  else p = 8;
  if (t.includes("UltraAVX") && (t.includes("3D") || t.includes("ScreenX"))) p -= 2;
  if (t.includes("D-BOX")) p += 2;
  if (t.includes("Dolby Atmos")) p += 2;
  return Math.min(p, 27);
}

function locationPoints(s) {
  const d = kmFromCore(s.theatreId);
  if (d == null) return 9;
  if (d <= 2) return 16;
  if (d <= 5) return 13;
  if (d <= 10) return 9;
  if (d <= 18) return 5;
  return 2;
}

// Seats that are part of a row block big enough for the whole party.
function goodSeatsFor(s, party = state.party) {
  const c = s.counts;
  if (!c) return 0;
  if (party <= 1) return c.goodSeats ?? 0;
  if (!Array.isArray(c.runs)) return 0;
  return c.runs.reduce((n, r) => n + (r >= party ? r : 0), 0);
}

function fitsParty(s, party = state.party) {
  if (party <= 1) return (s.counts?.goodSeats ?? 0) > 0;
  const runs = s.counts?.runs;
  return Array.isArray(runs) && runs.some((r) => r >= party);
}

// A showing that is listed but not yet purchasable has no counts to test, so
// keep it in the main list instead of burying it in the "sold out" strip: its
// countdown is the whole point of the two-stage alert.
function isPending(x) {
  return x.notOnSale === true;
}
function usableForParty(x) {
  return isPending(x) || fitsParty(x);
}

// Supply decides the band. These thresholds are the published rule: 30+ is
// always freely available, and the tail steps down by how few usable seats are
// left. party is already folded into `seats`, so nothing else can move a band.
function bandForSeats(seats) {
  if (seats <= 0) return "Sold out";
  if (seats >= 30) return "Freely available";
  if (seats >= 15) return "Act Soon";
  if (seats >= 8) return "Tight";
  if (seats >= 3) return "Hard";
  return "Very hard";
}

// The contiguity lift kept from the original model: a room with few seats left
// is easier if a group can actually sit together.
function seatBandFor(seats, run) {
  let band = bandForSeats(seats);
  if (band !== "Freely available" && band !== "Sold out" && run != null) {
    if (run >= 5) band = "Act Soon";
    else if (run >= 3 && band !== "Act Soon") band = "Tight";
  }
  return band;
}

function fillBandFor(seats, capacity) {
  if (seats <= 0 || capacity <= 0) return "Sold out";
  const share = seats / capacity;
  if (share >= FILL_FREE) return "Freely available";
  if (share >= FILL_ACT_SOON) return "Act Soon";
  if (share >= FILL_TIGHT) return "Tight";
  if (share >= FILL_HARD) return "Hard";
  return "Very hard";
}

function bandForSupply(seats, run, capacity) {
  if (seats <= 0) return "Sold out";
  const seatBand = seatBandFor(seats, run);
  const fillBand = fillBandFor(seats, capacity);
  // Absolute seats are a floor on what you can book; a nearly full room can
  // only make the rating harder, never softer.
  return BAND_ORDER[Math.max(BAND_ORDER.indexOf(seatBand), BAND_ORDER.indexOf(fillBand))];
}

// Piecewise map from usable seats to a score that spans its band exactly.
function seatScoreFor(seats) {
  if (seats <= 0) return 100;
  if (seats >= 30) return Math.max(0, 24 - (seats - 30) * 0.8);
  if (seats >= 15) return 25 + (29 - seats) * (24 / 14);
  if (seats >= 8) return 50 + (14 - seats) * (19 / 6);
  if (seats >= 3) return 70 + (7 - seats) * (19 / 4);
  return 90 + (2 - seats) * 9;
}

// Demand, time, format and distance never change a band. They only nudge the
// number inside it, symmetrically, by at most five points.
function slotPressure(s) {
  const day = clamp01(dayPointsFor(s) / DAY_POINTS);
  const time = clamp01((timePoints(s.start) - 5) / 9);
  const fmt = clamp01((formatPoints(s) - 2) / 25);
  const loc = clamp01((locationPoints(s) - 2) / 14);
  return (day + time + fmt + loc) / 4;
}

// Seat supply and contiguity decide the band; the number is supply plus a
// small symmetric slot nudge. No other component can lift or drop the band.
function difficultyOf(s, party = state.party) {
  if (!s.counts || !s.counts.total) return null;
  const c = s.counts;
  const seats = goodSeatsFor(s, party);
  const runs = Array.isArray(c.runs) ? c.runs : null;
  const run = runs ? (runs[0] ?? 0) : null;
  const capacity = Math.max((c.total ?? 0) - (c.filtered ?? 0), 0);
  const bandKey = bandForSupply(seats, run, capacity);
  const band = BAND_BY_LABEL[bandKey];
  const seatBand = seatBandFor(seats, run);
  const fillBand = fillBandFor(seats, capacity);
  const fill = capacity > 0 ? Math.max(0, Math.min(1, 1 - seats / capacity)) : 0;

  const day = dayPointsFor(s);
  const time = timePoints(s.start);
  const fmt = formatPoints(s);
  const loc = locationPoints(s);
  const pressure = slotPressure(s);
  const adjustable = bandKey !== "Sold out" && bandKey !== "Freely available";
  const adj = adjustable ? Math.round((pressure - 0.5) * 10) : 0;

  let score = seatScoreFor(seats);
  if (bandKey === "Sold out") score = 100;
  else if (adjustable) score = Math.max(band.lo, Math.min(band.hi, Math.round(score + adj)));
  else score = Math.max(band.lo, Math.min(band.hi, Math.round(score)));

  // No two seats together ranks at the hard end of the band, but cannot leave it.
  if (run === 1 && seats >= 3 && bandKey !== "Sold out") {
    score = Math.min(band.hi, score + 8);
  }

  return {
    score, band: band.label, cls: band.cls, seats, run, bandKey,
    seatBand, fillBand, fill, capacity,
    day, time, fmt, loc, pressure, adj,
  };
}

function difficultySummary(s, d = difficultyOf(s), party = state.party) {
  if (!d) return "";
  const seats = `${d.seats} seat${d.seats === 1 ? "" : "s"}${party > 1 ? ` for ${party}` : ""}`;
  const block = d.run != null && d.seats > 0 ? `, groups up to ${d.run}` : "";
  return `${d.band}. ${seats}${block}.`;
}

// One plain sentence instead of a list of scoring inputs.
function slotSentence(s, d) {
  const dayN = clamp01(d.day / DAY_POINTS);
  const dayWord =
    dayN >= 0.8 ? "one of the busier days"
      : dayN >= 0.55 ? "a busy day"
        : dayN >= 0.35 ? "an average day"
          : "one of the quieter days";
  const h = new Date(s.start).getHours();
  const timeWord =
    h >= 18 && h < 22 ? "Evening show"
      : h >= 22 ? "Late show"
        : h >= 17 ? "Early-evening show"
          : h >= 12 && h < 17 ? "Afternoon show"
            : "Morning show";
  return `${timeWord} on ${dayWord}.`;
}

function difficultyReasons(s, d = difficultyOf(s), party = state.party) {
  if (!d) return [];
  const c = s.counts ?? {};
  const out = [];
  const gonePct = Math.round(Math.max(0, Math.min(1, d.fill ?? 0)) * 100);
  const openPct = 100 - gonePct;

  // 1. What you can actually book, in plain language.
  if (d.seats === 0) {
    out.push(party > 1
      ? `No group of ${party} seats is open right now.`
      : "No good seats are open right now.");
  } else if (d.band === "Freely available") {
    const roomLine = gonePct === 0 ? "Nothing has gone yet." : `Only ${gonePct}% of the room has gone.`;
    out.push(
      `${d.seats} seats left — plenty of room` +
      `${d.run != null ? `, with groups up to ${d.run}` : ""}. ${roomLine}`,
    );
  } else if (d.fillBand && d.fillBand !== d.seatBand) {
    out.push(
      `${d.seats} seats are open, but only ${openPct}% of the room is left — that reads ${d.band}.`,
    );
  } else {
    out.push(party > 1
      ? `${d.seats} seats left for a group of ${party}.`
      : `${d.seats} seat${d.seats === 1 ? "" : "s"} left.`);
  }

  // 2. How those seats are grouped — a big block is easier to book.
  if (d.seats > 0) {
    const runs = Array.isArray(c.runs) ? c.runs.filter((n) => n > 0) : [];
    if (d.run != null && d.run <= 2) {
      out.push(d.run === 1 ? "Every open seat is a single." : "The biggest group is 2 — pairs only.");
    } else if (runs.length > 1) {
      out.push(`Open seats sit in ${runs.length} separate blocks; the largest is ${runs[0]}.`);
    } else if (d.run != null) {
      out.push(`The largest unbroken block is ${d.run} seats.`);
    }
  }

  // 3. The room itself, not just the theatre-wide total.
  if (d.seats > 0 && d.capacity > 0) {
    out.push(`${d.seats} of ${d.capacity} usable seats in this auditorium are still open.`);
  }

  // 4. When the time slot nudges the number inside the band.
  if (d.band !== "Sold out" && d.band !== "Freely available") {
    out.push(slotSentence(s, d));
  }

  // 5. Which input set the band: the seat count, the room's fill, or both.
  const seatIdx = BAND_ORDER.indexOf(d.seatBand);
  const fillIdx = BAND_ORDER.indexOf(d.fillBand);
  if (d.band === "Sold out") {
    if ((c.goodSeats ?? 0) > 0 && party > 1) {
      out.push(
        `${c.goodSeats} good seats are open, but none form a group of ${party}, so this reads Sold out for your group.`,
      );
    } else {
      out.push("No usable seats are open, so it is Sold out.");
    }
  } else if (seatIdx === fillIdx) {
    out.push(`Both the seat count and the room's fill point to ${d.band}.`);
  } else if (fillIdx > seatIdx) {
    out.push(
      `The room is only ${openPct}% open, so fill pushes this to ${d.band} ` +
      `even though the seat count alone reads ${d.seatBand}.`,
    );
  } else {
    out.push(
      `The seat count puts this at ${d.seatBand}; the room's fill alone would read ${d.fillBand}.`,
    );
  }

  // 6. The wider venue's supply that day.
  const v = venueSupply(s);
  if (v) {
    const venueFill = Math.round(Math.max(0, Math.min(1, v.fill)) * 100);
    out.push(`Across this theatre that day, ${venueFill}% of seats are already gone.`);
  }

  // 7. Last-resort hint: Cineplex sometimes releases seats.
  if (d.band === "Sold out" || d.band === "Very hard") {
    out.push("Cineplex can release seats — check again before showtime.");
  }

  return out;
}

// ---------------------------------------------------------------------------
// Difficulty hover card
// ---------------------------------------------------------------------------

let diffTipTimer = null;

function diffTipHtml(s, d, party) {
  const reasons = difficultyReasons(s, d, party);
  const lead = `${d.seats} seat${d.seats === 1 ? "" : "s"}${party > 1 ? ` for ${party}` : ""}${d.run != null && d.seats > 0 ? ` · groups up to ${d.run}` : ""}`;
  return `
    <div class="dt-head">
      <span class="dt-band ${d.cls}">${esc(d.band)}</span>
      <span class="dt-score">${d.score}<span class="dt-of">/100</span></span>
    </div>
    <p class="dt-lead">${esc(lead)}</p>
    <ul class="dt-list">${reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>
    <p class="dt-foot">Based on seats left for your group and how full the room is. Availability is a snapshot.</p>`;
}

function positionDiffTip(el, tip) {
  const r = el.getBoundingClientRect();
  const gap = 8;
  const pad = 12;
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  // Prefer below the badge - it reads as a caption - unless that side is
  // cramped. Only when neither side fits the card do we clamp and scroll.
  const roomBelow = vh - r.bottom - gap - pad;
  const roomAbove = r.top - gap - pad;
  const belowIsBetter = roomBelow >= 300 || roomBelow >= roomAbove;
  const room = Math.max(120, belowIsBetter ? roomBelow : roomAbove);
  tip.style.maxHeight = `${Math.min(540, room)}px`;

  const tw = tip.offsetWidth;
  const th = Math.min(tip.offsetHeight, Math.min(540, room));
  let left = r.left + r.width / 2 - tw / 2;
  left = Math.max(pad, Math.min(vw - tw - pad, left));
  let top = belowIsBetter ? r.bottom + gap : r.top - gap - th;
  top = Math.max(pad, Math.min(vh - th - pad, top));
  tip.style.left = `${Math.round(left)}px`;
  tip.style.top = `${Math.round(top)}px`;
}

function showDiffTip(el) {
  const tip = $("#diffTip");
  if (!tip || !state.index) return;
  const s = state.index.sessions.find((x) => String(x.id) === el.dataset.diff);
  if (!s) return;
  const d = difficultyOf(s, state.party);
  if (!d) return;
  clearTimeout(diffTipTimer);
  tip.innerHTML = diffTipHtml(s, d, state.party);
  tip.hidden = false;
  tip.dataset.for = el.dataset.diff;
  positionDiffTip(el, tip);
}

function hideDiffTip() {
  clearTimeout(diffTipTimer);
  const tip = $("#diffTip");
  if (!tip) return;
  tip.hidden = true;
  tip.dataset.for = "";
}

function scheduleHideDiffTip() {
  clearTimeout(diffTipTimer);
  diffTipTimer = setTimeout(hideDiffTip, 140);
}

function wireDiffTips() {
  const tip = $("#diffTip");
  if (!tip) return;

  document.addEventListener("pointerover", (e) => {
    const el = e.target instanceof Element ? e.target.closest("[data-diff]") : null;
    if (!el) return;
    if (tip.hidden || tip.dataset.for !== el.dataset.diff) showDiffTip(el);
  });
  document.addEventListener("pointerout", (e) => {
    const el = e.target instanceof Element ? e.target.closest("[data-diff]") : null;
    if (!el) return;
    const to = e.relatedTarget;
    if (to instanceof Node && el.contains(to)) return;
    scheduleHideDiffTip();
  });

  document.addEventListener("focusin", (e) => {
    const el = e.target instanceof Element ? e.target.closest("[data-diff]") : null;
    if (el && (tip.hidden || tip.dataset.for !== el.dataset.diff)) showDiffTip(el);
  });
  document.addEventListener("focusout", (e) => {
    const el = e.target instanceof Element ? e.target.closest("[data-diff]") : null;
    if (el) scheduleHideDiffTip();
  });

  tip.addEventListener("pointerenter", () => clearTimeout(diffTipTimer));
  tip.addEventListener("pointerleave", hideDiffTip);

  document.addEventListener("pointerdown", (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (t && (t.closest("[data-diff]") || tip.contains(t))) return;
    hideDiffTip();
  });

  window.addEventListener("scroll", (e) => {
    if (e.target instanceof Node && tip.contains(e.target)) return;
    hideDiffTip();
  }, true);
  window.addEventListener("resize", hideDiffTip);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hideDiffTip();
  });
}

// ---------------------------------------------------------------------------
// Main render
// ---------------------------------------------------------------------------

function render() {
  hideDiffTip();
  const main = $("#main");
  const s = state.index;
  const isPreview = state.date === s.film.preview;

  let sessions = s.sessions.filter((x) => x.date === state.date && !sessionHidden(x));
  if (state.hideEmpty) sessions = sessions.filter((x) => usableForParty(x));

  const sorted = [...sessions].sort(sorterFor(state.sort));

  // Every view except "Toughest" leads with what you can actually book; the
  // sold-out remainder collapses into a strip inside its own theatre card.
  // Toughest is a research view, so it keeps every row in place at the top.
  const split = state.sort !== "tough" && !state.hideEmpty;

  const totalGood = sorted.reduce((n, x) => n + (fitsParty(x) ? goodSeatsFor(x) : 0), 0);
  const withMap = sorted.filter((x) => x.hasSeatMap).length;
  const anyFits = sorted.some((x) => fitsParty(x));
  const anyPending = sorted.some((x) => isPending(x));
  const anyRaw = sorted.some((x) => (x.counts?.goodSeats ?? 0) > 0);
  const anySoldOut = sorted.length > 0 && !anyRaw && !anyPending;
  const noneFit = sorted.length > 0 && !anyFits && !anyPending;

  const hiddenCount = s.sessions.filter(
    (x) => x.date === state.date && sessionHidden(x),
  ).length;

  if (sorted.length === 0) {
    main.innerHTML = `<div class="empty">${
      hiddenCount > 0
        ? `All ${hiddenCount} showing${hiddenCount > 1 ? "s" : ""} on this date are hidden by your format filters.`
        : state.hideEmpty
          ? "No showings with available seats match this filter."
          : "No showings found for this date."
    }</div>`;
    renderBest();
    return;
  }

  // Group by theatre, preserving the sorted order of first appearance. Dead
  // venues are included: on preview night eleven of thirteen have nothing left,
  // and hiding them inside one global pile made the page look like only two
  // cinemas existed.
  const groups = new Map();
  for (const x of sorted) {
    if (!groups.has(x.theatreId)) groups.set(x.theatreId, []);
    groups.get(x.theatreId).push(x);
  }

  const summary = `
    <div class="summary">
      <div class="stat"><div class="n">${sorted.length}</div><div class="l">showings</div></div>
      <div class="stat good"><div class="n">${totalGood}</div><div class="l">${seatWord()}</div></div>
      <div class="stat"><div class="n">${groups.size}</div><div class="l">theatres</div></div>
      <div class="stat"><div class="n">${withMap}</div><div class="l">seat maps</div></div>
    </div>`;

  const html = [summary];

  for (const [, list] of groups) {
    const name = list[0].theatreName;
    const use = split ? list.filter((x) => usableForParty(x)) : list;
    const rest = split ? list.filter((x) => !usableForParty(x)) : [];
    const good = use.reduce((n, x) => n + goodSeatsFor(x), 0);

    const rows = use.map((x) => rowHtml(x)).join("");
    const plural = list.length === 1 ? "" : "s";
    const meta =
      use.length === 0
        ? theatreDeadMeta(list)
        : `${list.length} showing${plural} · ${good} ${seatWord(good)}`;

    html.push(`
      <section class="theatre">
        <div class="theatre-head">
          <h2>${esc(name)}</h2>
          <span class="meta">${meta}</span>
        </div>
        ${rows}
        ${rest.length ? theatreSoldOut(rest) : ""}
      </section>`);
  }

  main.innerHTML = html.join("");

  // Wire up seat-map buttons.
  $$("[data-map]").forEach((b) =>
    b.addEventListener("click", () => openMap(b.dataset.map)),
  );

  if (anySoldOut) {
    showBanner("Every showing on this date is sold out. Try another date.");
  } else if (noneFit) {
    showBanner(
      `No showing on this date has ${state.party} seats together. Try another date.`,
    );
  } else {
    $("#banner").hidden = true;
  }

  if (isPreview) {
    showBanner("Dec 17 is a preview screening — opening day is Dec 18.");
  }

  renderBest();
}

function seatWord(n = 2) {
  if (state.party === 1) return n === 1 ? "good seat" : "good seats";
  return n === 1 ? `seat for ${state.party}` : `seats for ${state.party}`;
}

function theatreDeadMeta(list) {
  const plural = list.length === 1 ? "" : "s";
  const anySeat = list.some((x) => (x.counts?.goodSeats ?? 0) > 0);
  if (state.party > 1 && anySeat) {
    return `${list.length} showing${plural} · none fit ${state.party}`;
  }
  return `${list.length} showing${plural} · all sold out`;
}

// A theatre's unusable rows, kept under the venue they belong to. Splitting the
// count tells a pair whether the room is gone or merely down to singles.
function theatreSoldOut(list) {
  const dead = list.filter((x) => (x.counts?.goodSeats ?? 0) === 0).length;
  const singles = list.length - dead;
  const bits = [];
  if (dead) bits.push(`${dead} sold out`);
  if (singles) bits.push(`${singles} single${singles === 1 ? "" : "s"} only`);
  return `<details class="soldout">
    <summary>${bits.join(" · ")} — show</summary>
    <div class="soldout-rows">${list.map(rowHtml).join("")}</div>
  </details>`;
}

// One line that answers the actual question: where can I sit, soonest?
function renderBest() {
  const el = $("#best");
  if (!el) return;

  const party = state.party;
  const pool = state.index.sessions.filter((x) => !sessionHidden(x) && fitsParty(x));
  if (pool.length === 0) {
    el.hidden = false;
    el.innerHTML = `<span class="best-text">No showing in the week fits ${party} right now. Try a smaller party, or turn off a format filter.</span>`;
    return;
  }

  const dates = [...new Set(pool.map((x) => x.date))].sort();
  const onToday = pool.filter((x) => x.date === state.date);

  // Prefer tonight. Only look ahead when the selected date has nothing usable —
  // and never suggest a preview earlier in the week than the date on screen.
  let first;
  let candidates;
  if (onToday.length) {
    first = state.date;
    candidates = onToday;
  } else {
    const ahead = dates.filter((d) => d >= state.date);
    first = ahead[0] ?? dates[0];
    candidates = pool.filter((x) => x.date === first);
  }

  candidates.sort(
    (a, b) =>
      goodSeatsFor(b) - goodSeatsFor(a) || (difficultyOf(a)?.score ?? 0) - (difficultyOf(b)?.score ?? 0),
  );
  const pick = candidates[0];
  const later = first !== state.date;
  const d = difficultyOf(pick);

  const lead = later
    ? `Nothing fits ${party} on ${dateShort(state.date)}. First open ${dateShort(first)} ·`
    : `Best chance for ${party} on ${dateShort(first)}:`;

  el.hidden = false;
  el.innerHTML =
    `<span class="best-lead">${esc(lead)}</span>` +
    `<strong>${fmtTime(pick.start)} · ${esc(shortName(pick.theatreName))} · ${pick.auditorium}</strong>` +
    `<span class="best-meta">${goodSeatsFor(pick)} ${party === 1 ? "good seats" : `seats fit ${party}`}` +
    `${d ? ` · ${d.band.toLowerCase()}` : ""}</span>` +
    (later
      ? `<button class="best-go" type="button" data-best-date="${esc(first)}">Show ${dateShort(first)}</button>`
      : "");

  const go = $("[data-best-date]", el);
  if (go) {
    go.addEventListener("click", () => {
      state.date = go.dataset.bestDate;
      renderDateStrip();
      render();
    });
  }
}

function diffBar(score) {
  const on = score >= 90 ? 5 : score >= 70 ? 4 : score >= 50 ? 3 : score >= 25 ? 2 : 1;
  return `<span class="dbar" aria-hidden="true">${[1, 2, 3, 4, 5]
    .map((i) => `<i class="${i <= on ? "on" : ""}"></i>`)
    .join("")}</span>`;
}

// Sessions carry the poll that first saw them (fetch.mjs / seen.json). Missing
// field = an older snapshot: no badge rather than a false one.
function isNewSession(x) {
  const t = Date.parse(x.firstSeen ?? "");
  if (!Number.isFinite(t)) return false;
  const age = serverNow() - t;
  return age >= -60000 && age <= NEW_WINDOW_MS;
}

// Two-stage new-screening state. `notOnSale` is written by fetch.mjs when
// Cineplex lists the showing but has not put it on sale yet; `onSaleAt` is when
// the seat map first became usable. The countdown is derived from firstSeen, so
// it is the same for every visitor and does not restart on reload.
function saleBadge(x) {
  const first = Date.parse(x.firstSeen ?? "");
  if (!Number.isFinite(first)) return "";
  const now = serverNow();

  // A started showing cannot be bought, so neither chip is useful any more.
  const start = Date.parse(x.start ?? "");
  if (Number.isFinite(start) && start <= now) return "";

  if (x.notOnSale === true) {
    const until = first + SALE_WINDOW_MS;
    if (now < until) {
      return (
        `<span class="badge-check" data-until="${until}" role="timer" aria-live="off">` +
        `⏳ <span data-left>checking · ${mmss(until - now)}</span></span>`
      );
    }
    if (now - first <= NEW_WINDOW_MS) {
      return `<span class="badge-check done" title="Cineplex has not put this showing on sale yet">⏳ not on sale yet</span>`;
    }
    return "";
  }

  // Only show the green chip for a showing that was actually waiting first.
  // A screening that arrives already purchasable is just NEW, not "now on
  // sale" — otherwise every fresh listing would flash the green chip.
  if (x.onSale === true && Number.isFinite(x.onSaleAt)) {
    const flipped = Number.isFinite(first) && x.onSaleAt - first > 60 * 1000;
    if (flipped && x.onSaleAt + SALE_WINDOW_MS > now) {
      return (
        `<span class="badge-sale" data-until="${x.onSaleAt + SALE_WINDOW_MS}" ` +
        `data-mode="sale" data-first="${first}" role="timer" aria-live="off">✓ on sale</span>`
      );
    }
  }
  return "";
}

// One ticker for every countdown chip on the page. The 30-second live poll
// replaces the list only when index.json changes, so this keeps the seconds
// moving in between without re-rendering anything.
function tickCountdowns() {
  const now = serverNow();
  for (const el of $$("[data-until]")) {
    const until = Number(el.dataset.until);
    if (!(until > now)) {
      if (el.dataset.mode === "sale") {
        // The green chip has done its job; fall back to NEW while the
        // screening is still recent, otherwise disappear.
        const first = Number(el.dataset.first);
        el.outerHTML =
          Number.isFinite(first) && now - first <= NEW_WINDOW_MS
            ? '<span class="badge-new">NEW</span>'
            : "";
      } else {
        el.classList.add("done");
        el.removeAttribute("data-until");
        const text = el.querySelector("[data-left]");
        if (text) text.textContent = "not on sale yet";
      }
      continue;
    }
    const text = el.querySelector("[data-left]");
    if (text) text.textContent = `checking · ${mmss(until - now)}`;
  }
}

function rowHtml(x) {
  const c = x.counts;
  const good = goodSeatsFor(x);
  const fits = fitsParty(x);
  const hasMap = x.hasSeatMap;

  const rawGood = c?.goodSeats ?? 0;
  const avail = !hasMap
    ? ""
    : rawGood === 0
      ? `<span class="avail sold">Sold out</span>`
      : !fits
        ? `<span class="avail single">Singles only</span>`
        : "";

  const countsHtml = hasMap
    ? `<div class="counts">
         <div class="good ${good === 0 ? "zero" : ""}">${good}</div>
         <div class="raw">${state.party === 1 ? "good" : `fit ${state.party}`} · <s>${c.open} raw</s></div>
         ${avail}
       </div>`
    : `<div class="counts">
         <div class="good zero">—</div>
         <div class="raw">${x.rawSeatsRemaining ?? "?"} raw</div>
       </div>`;

  const d = difficultyOf(x);
  const diffHtml = d
    ? `<span class="diff ${d.cls}" data-diff="${esc(x.id)}" tabindex="0" aria-label="${esc(difficultySummary(x, d))}">` +
      `<span class="dlabel">${d.band}</span>${diffBar(d.score)}` +
      `<span class="dnum">${d.score}</span></span>`
    : "";

  const tags = (x.experienceTypes ?? [])
    .slice(0, 4)
    .map((t) => `<span class="fmt-tag ${HI.has(t) ? "hi" : ""}">${esc(t)}</span>`)
    .join("");

  const book = `<a class="btn primary" href="${esc(x.bookingUrl)}" target="_blank" rel="noopener">Book ↗</a>`;

  const mapBtn = hasMap
    ? `<button class="btn" data-map="${esc(x.id)}">Seat map</button>`
    : `<button class="btn" aria-disabled="true" title="Seat map unavailable">Seat map</button>`;

  return `
    <div class="row" data-session="${esc(x.id)}">
      <div class="time">${fmtTime(x.start)}</div>
      <div class="where">
        <div class="aud">
          ${esc(x.auditorium)}
          ${x.isVip ? '<span class="badge-vip">19+</span>' : ""}
          ${x.isPreview ? '<span class="badge-prev">PREVIEW</span>' : ""}
          ${saleBadge(x) || (isNewSession(x) ? '<span class="badge-new">NEW</span>' : "")}
        </div>
        <div class="fmt">${tags}</div>
        ${diffHtml}
      </div>
      ${countsHtml}
      <div class="actions">${mapBtn}${book}</div>
    </div>`;
}

// ---------------------------------------------------------------------------
// Seat map modal
// ---------------------------------------------------------------------------

async function openMap(sessionId, seatLabel) {
  const modal = $("#modal");
  const seatmap = $("#seatmap");
  const sub = $("#modalSub");

  const s = state.index.sessions.find((x) => x.id === sessionId);
  if (!s) return;

  modal.hidden = false;
  seatmap.innerHTML = `<div class="loading">Loading seat map…</div>`;
  sub.textContent = `${s.theatreName} · ${s.auditorium} · ${fmtTime(s.start)}`;

  const d = difficultyOf(s);
  const diffEl = $("#modalDiff");
  if (diffEl) {
    if (d) {
      const why = difficultySummary(s, d);
      diffEl.hidden = false;
      diffEl.innerHTML =
        `<span class="diff ${d.cls}" data-diff="${esc(s.id)}" tabindex="0" aria-label="${esc(why)}">` +
        `<span class="dlabel">${d.band}</span>` +
        `${diffBar(d.score)}<span class="dnum">${d.score}</span></span>` +
        `<span class="diff-why">${esc(why)}</span>`;
    } else {
      diffEl.hidden = true;
    }
  }

  $("#modalBook").href = s.bookingUrl;
  $("#modalLegend").innerHTML = `
    <span><i class="swatch open"></i> Available</span>
    <span><i class="swatch taken"></i> Taken</span>
    <span><i class="swatch broken"></i> Broken</span>
    <span><i class="swatch filtered"></i> Filtered (not counted)</span>` +
    (state.party >= 2 && state.runsReady
      ? `<span><i class="swatch fit"></i> Fits ${state.party}</span>`
      : "");

  document.body.style.overflow = "hidden";

  // The history panel loads independently: a failed seat map should not hide it.
  $("#modalTimeline").hidden = true;
  renderTimeline(sessionId);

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

  if (seatLabel) {
    const want = String(seatLabel);
    const seat = [...seatmap.querySelectorAll("[data-seat]")].find(
      (el) => el.dataset.seat === want,
    );
    if (seat) {
      seat.scrollIntoView({ block: "nearest", inline: "center" });
      seat.classList.add("seat-flash");
      setTimeout(() => seat.classList.remove("seat-flash"), 4200);
    }
  } else if (state.party >= 2 && lastBestRun) {
    // Flash the block you'd actually book, not an arbitrary single seat.
    const block = $$(".seat.best", seatmap);
    if (block.length) {
      block[0].scrollIntoView({ block: "nearest", inline: "center" });
      block.forEach((el) => el.classList.add("seat-flash"));
      setTimeout(() => block.forEach((el) => el.classList.remove("seat-flash")), 4200);
    }
  }
}

let lastBestRun = null;

function renderSeatMap(map) {
  const party = state.runsReady ? state.party : 1;
  lastBestRun = null;

  const usable = (seat) =>
    seat.status === "Available" && !(seat.isFiltered ?? seat.filtered);

  // First pass: each row's contiguous blocks, plus the biggest one in the room.
  let bestLen = 0;
  const rows = map.rows.map((row) => {
    const ordered = [...row.seats].sort((a, b) => a.column - b.column);
    const runOf = new Map();
    for (let i = 0; i < ordered.length; ) {
      if (!usable(ordered[i])) {
        i++;
        continue;
      }
      let j = i;
      while (
        j + 1 < ordered.length &&
        ordered[j + 1].column === ordered[j].column + 1 &&
        usable(ordered[j + 1])
      ) {
        j++;
      }
      const len = j - i + 1;
      for (let k = i; k <= j; k++) runOf.set(ordered[k].label, { len, start: ordered[i].label });
      if (party >= 2 && len >= party && len > bestLen) {
        bestLen = len;
        lastBestRun = ordered[i].label;
      }
      i = j + 1;
    }
    return { row, ordered, runOf };
  });

  const out = ['<div class="screen"></div>'];
  let prevGroup = null;
  for (const { row, ordered, runOf } of rows) {
    // Separate the D-BOX / balcony blocks visually.
    if (prevGroup && row.group !== prevGroup) {
      out.push(`<div style="height:14px"></div>`);
    }
    prevGroup = row.group;

    const cells = [];
    let lastCol = null;

    for (const seat of ordered) {
      // Insert an aisle gap where column numbers jump.
      if (lastCol !== null && seat.column - lastCol > 1) {
        cells.push('<span class="seat gap"></span>');
      }
      lastCol = seat.column;

      const cls = seatClass(seat.status);
      const filtered = seat.isFiltered ?? seat.filtered;
      const run = runOf.get(seat.label);
      const fits = party >= 2 && run && run.len >= party;
      const best = fits && run.len === bestLen && run.start === lastBestRun;
      const label =
        `${seat.label} — ${statusWord(seat.status)}${filtered ? " (filtered)" : ""}` +
        (fits ? ` · ${run.len} together` : "");

      cells.push(
        `<button class="seat ${cls} ${filtered ? "is-filtered" : ""} ${fits ? "fit" : ""} ${best ? "best" : ""}" data-seat="${esc(seat.label)}" ` +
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
  // A refresh can land while the seat map is open; defer the list rebuild
  // until the modal is gone so the open panel is not yanked away.
  if (live.pendingRender) {
    live.pendingRender = false;
    render();
  }
}

$$("[data-close]").forEach((el) => el.addEventListener("click", closeMap));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#modal").hidden) closeMap();
});

// ---------------------------------------------------------------------------
// Showing timeline — good seats over time, inside the seat-map modal
//
// history.json is a sparse delta tape: a baseline map plus one entry per
// refresh containing only the sessions whose count changed. Replaying it
// forward gives the full series for any session. events.json supplies the
// per-seat marks: every good seat that appeared while we were watching.
// ---------------------------------------------------------------------------

const history = { data: null, promise: null };

function loadHistory(fresh = false) {
  if (fresh) {
    history.promise = null;
    history.data = null;
  }
  if (!history.promise) {
    history.promise = fetch("data/history.json", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null)
      .then((data) => (history.data = data));
  }
  return history.promise;
}

// Replay the delta tape for one session.
function sessionSeries(hist, id) {
  const key = String(id);
  const base = hist?.base?.[key];
  if (base == null || !hist.baseAt) return null;

  const t = [hist.baseAt];
  const values = [base];
  for (const sample of hist.samples ?? []) {
    t.push(sample.t);
    const d = sample.d ?? {};
    values.push(
      Object.prototype.hasOwnProperty.call(d, key) ? d[key] : values[values.length - 1],
    );
  }
  return { t, values };
}

async function renderTimeline(sessionId) {
  const box = $("#modalTimeline");
  const chart = $("#modalTimelineChart");
  const rows = $("#modalTimelineRows");
  const note = $("#modalTimelineNote");
  if (!box || !chart || !rows || !note) return;

  box.hidden = false;
  chart.innerHTML = `<div class="tl-empty">Loading history…</div>`;
  rows.innerHTML = "";
  note.textContent = "";

  const hist = await loadHistory();
  if (ledger.ready) await ledger.ready.catch(() => {});

  const series = hist ? sessionSeries(hist, sessionId) : null;
  const events = ledger.entries
    .filter((e) => e.sessionId === String(sessionId))
    .sort((a, b) => a.t - b.t);

  if (!series && events.length === 0) {
    chart.innerHTML = "";
    rows.innerHTML =
      `<div class="tl-empty">History begins with the first refresh after this showing appeared.</div>`;
    return;
  }

  const open = events.filter((e) => e.c == null).length;
  const lastSample = series ? Date.parse(series.t[series.t.length - 1]) : null;
  note.textContent = series
    ? `${events.length} seat${events.length === 1 ? "" : "s"} opened · ${open} still open` +
      ` · latest sample ${fmtTipTime(lastSample)}`
    : `${events.length} seat${events.length === 1 ? "" : "s"} opened · no count history yet`;

  chart.innerHTML = series
    ? timelineSvg(series, events)
    : `<div class="tl-empty">No seat-count history for this showing yet.</div>`;
  rows.innerHTML = timelineRows(events);
}

function timelineRows(events) {
  if (events.length === 0) return "";
  const recent = [...events]
    .sort((a, b) => (b.c ?? b.t) - (a.c ?? a.t))
    .slice(0, 60);

  return recent
    .map((e) => {
      const status =
        e.c == null
          ? `<span class="tl-st open">still open ${durationText(Date.now() - e.t)}</span>`
          : `<span class="tl-st">claimed · held ${durationText(e.c - e.t)}</span>`;
      return (
        `<div class="tl-row"><b>${esc(e.label)}</b>` +
        `<span>appeared ${fmtDayTime(e.t)}</span>${status}</div>`
      );
    })
    .join("");
}

// A compact stock chart with one triangle per seat that appeared.
function timelineSvg(series, events) {
  const times = series.t.map(Date.parse);
  const vals = series.values;
  const W = 720;
  const H = 138;
  const P = { l: 34, r: 10, t: 10, b: 18 };
  const innerW = W - P.l - P.r;
  const innerH = H - P.t - P.b;

  const t0 = times[0];
  const t1 = Math.max(times[times.length - 1], t0 + 1);
  const maxV = Math.max(1, ...vals);
  const top = maxV * 1.1;

  const X = (ms) => P.l + ((ms - t0) / (t1 - t0)) * innerW;
  const Y = (v) => P.t + (1 - v / top) * innerH;

  const parts = [];

  // Grid + y labels.
  for (let i = 0; i <= 3; i++) {
    const v = (maxV / 3) * i;
    const y = Y(v);
    parts.push(
      `<line class="tl-grid" x1="${P.l}" y1="${y.toFixed(1)}" x2="${W - P.r}" y2="${y.toFixed(1)}"/>`,
      `<text class="tl-axis" x="${P.l - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end">${fmtNum(Math.round(v))}</text>`,
    );
  }

  // Decimate the line to roughly one point per pixel.
  const step = Math.max(1, Math.ceil(times.length / Math.max(120, innerW)));
  const pts = [];
  for (let i = 0; i < times.length; i += step) {
    pts.push(`${X(times[i]).toFixed(1)},${Y(vals[i]).toFixed(1)}`);
  }
  const last = times.length - 1;
  if (last % step !== 0) {
    pts.push(`${X(times[last]).toFixed(1)},${Y(vals[last]).toFixed(1)}`);
  }

  const floor = (H - P.b).toFixed(1);
  parts.push(
    `<path class="tl-area" d="M ${X(t0).toFixed(1)} ${floor} L ${pts.join(" L ")} ` +
      `L ${X(t1).toFixed(1)} ${floor} Z"/>`,
    `<polyline class="tl-line" points="${pts.join(" ")}"/>`,
  );

  // Seat marks, positioned at the curve height when the seat appeared.
  const markStride = Math.max(1, Math.ceil(events.length / 300));
  for (let i = 0; i < events.length; i += markStride) {
    const e = events[i];
    if (e.t < t0 || e.t > t1) continue;

    // Nearest sample at or before the seat's appearance.
    let lo = 0;
    let hi = times.length - 1;
    let idx = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= e.t) {
        idx = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    const x = X(e.t);
    const y = Y(vals[idx]) - 3.5;
    const open = e.c == null;
    parts.push(
      `<polygon class="tl-mark ${open ? "open" : "taken"}" ` +
        `points="${x.toFixed(1)},${(y - 5).toFixed(1)} ${(x - 3.4).toFixed(1)},${y.toFixed(1)} ` +
        `${(x + 3.4).toFixed(1)},${y.toFixed(1)}">` +
        `<title>${esc(e.label)} · ${open ? "still available" : "claimed"}</title></polygon>`,
    );
  }

  // Time axis: first and last sample.
  parts.push(
    `<text class="tl-axis" x="${P.l}" y="${H - 3}" text-anchor="start">${fmtAxisTime(t0, t1 - t0)}</text>`,
    `<text class="tl-axis" x="${W - P.r}" y="${H - 3}" text-anchor="end">${fmtAxisTime(t1, t1 - t0)}</text>`,
  );

  return (
    `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Good seats over time">` +
    `${parts.join("")}</svg>`
  );
}

// ---------------------------------------------------------------------------
// Shared formatting + chip helpers
// ---------------------------------------------------------------------------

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

function dateShort(iso) {
  const d = new Date(`${iso}T12:00:00`);
  return `${DOW[d.getDay()]} ${d.getDate()}`;
}

function dateFull(iso) {
  const d = new Date(`${iso}T12:00:00`);
  return `${DOW[d.getDay()]}, ${MONTH[d.getMonth()]} ${d.getDate()}`;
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

const LEDGER_SORTS = [
  { id: "time", label: "Newest" },
  { id: "theatre", label: "Theatre" },
];

const LEDGER_MAX_ROWS = 250;
const LEDGER_THEATRE_ROWS = 18; // per venue in the theatre view — all 13 fit under the old cap
const LS_LEDGER_SEEN = "doomsday.ledgerSeen";
const PING_CHIP_MS = 48 * 3600 * 1000;

const ledger = {
  entries: [],
  filter: "open",
  day: "all",
  theatre: "all",
  format: "all",
  sort: "time",
  more: new Set(),      // theatres whose row cap has been lifted
  collapsed: new Set(), // theatres the user folded up
  meta: new Map(),
  seen: null, // sessionId -> last activity the user has read; null = first ever visit
  sent: null, // alert audit log (sent.json)
  pinged: new Set(), // showings alerted in the last 48 h
  ready: null,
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
    if (open) markLedgerSeen();
  });

  ledger.meta = new Map(state.index.sessions.map((s) => [String(s.id), s]));
  loadLedgerSeen();

  buildChips($("#ledgerFilter"), LEDGER_FILTERS, () => ledger.filter, (id) => {
    ledger.filter = id;
    renderLedger();
  });

  $("#ledger").hidden = false;

  try {
    const tape = await loadEvents();
    ledger.entries = tape.map(([id, label, sessionId, t, c]) => ({
      id: String(id),
      label: String(label),
      sessionId: String(sessionId),
      t: Number(t),
      c: c == null ? null : Number(c),
    }));
  } catch {
    ledger.entries = [];
  }

  try {
    const res = await fetch("data/sent.json", { cache: "no-store" });
    if (res.ok) ledger.sent = await res.json();
  } catch { /* no audit log yet — the pane simply omits the line */ }

  const cutoff = Date.now() - PING_CHIP_MS;
  for (const entry of ledger.sent?.entries ?? []) {
    const [sentMs, , , sessionIds] = entry;
    if (Number(sentMs) < cutoff) continue;
    for (const id of sessionIds ?? []) ledger.pinged.add(String(id));
  }

  buildLedgerFilters();
  renderLedger();
}

// Day and screening-type chips, derived from the sessions the entries point at.
// A day with nothing open still keeps its chip (stable UI, honest empty state).
function loadLedgerSeen() {
  try {
    const raw = localStorage.getItem(LS_LEDGER_SEEN);
    // A missing key means this is the very first visit: everything on the
    // ledger counts as new, so the badge is meaningful from day one.
    ledger.seen = raw ? JSON.parse(raw) : null;
  } catch {
    ledger.seen = null;
  }
}

// Latest activity (open or claim) per showing.
function latestBySession() {
  const latest = new Map();
  for (const e of ledger.entries) {
    const stamp = e.c ?? e.t;
    if (!(latest.get(e.sessionId) >= stamp)) latest.set(e.sessionId, stamp);
  }
  return latest;
}

function ledgerUnseen() {
  const latest = latestBySession();
  if (ledger.seen === null) return latest.size;
  let n = 0;
  for (const [id, stamp] of latest) {
    if (stamp > (ledger.seen[id] ?? 0)) n++;
  }
  return n;
}

function updateLedgerBadge() {
  const badge = $("#ledgerBadge");
  if (!badge) return;
  const unseen = ledgerUnseen();
  badge.hidden = unseen === 0;
  badge.textContent = String(unseen);
  badge.title = `${unseen} showing${unseen === 1 ? "" : "s"} with seat activity since your last visit`;
}

function markLedgerSeen() {
  const next = { ...(ledger.seen ?? {}) };
  for (const [id, stamp] of latestBySession()) {
    next[id] = Math.max(next[id] ?? 0, stamp);
  }
  ledger.seen = next;
  try {
    localStorage.setItem(LS_LEDGER_SEEN, JSON.stringify(next));
  } catch { /* private mode — the badge just never clears */ }
  updateLedgerBadge();
}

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

  const theatres = [...new Set(
    [...seen.values()]
      .map((s) => (s?.theatreId == null ? "?" : String(s.theatreId)))
      .filter(Boolean),
  )].sort((a, b) => {
    if (a === "?") return 1;
    if (b === "?") return -1;
    return shortName(theatreName(a)).localeCompare(shortName(theatreName(b)));
  });

  buildChips(
    $("#ledgerTheatre"),
    [
      { id: "all", label: "All theatres" },
      ...theatres.map((id) => ({
        id,
        label: id === "?" ? "Unknown" : shortName(theatreName(id)),
      })),
    ],
    () => ledger.theatre,
    (id) => {
      ledger.theatre = id;
      renderLedger();
    },
  );

  buildChips($("#ledgerSort"), LEDGER_SORTS, () => ledger.sort, (id) => {
    ledger.sort = id;
    renderLedger();
  });
}

function renderLedger() {
  const list = $("#ledgerList");
  const note = $("#ledgerNote");
  const stateEl = $("#ledgerState");
  if (!list) return;

  const openCount = ledger.entries.filter((e) => e.c == null).length;

  updateLedgerBadge();
  stateEl.textContent = ledger.entries.length
    ? `${openCount} open · ${ledger.entries.length} seen`
    : "watching";

  const pingEl = $("#ledgerPing");
  if (pingEl) {
    const last = ledger.sent?.entries?.[ledger.sent.entries.length - 1];
    if (last) {
      const total = Number(last[2]) || 0;
      pingEl.hidden = false;
      pingEl.innerHTML =
        `Last ping ${esc(fmtDayTime(Number(last[0])))} · ` +
        `${total} change${total === 1 ? "" : "s"} · ${esc(String(last[1] ?? ""))} priority`;
    } else {
      pingEl.hidden = true;
    }
  }

  let rows = ledger.entries;
  if (ledger.filter === "open") rows = rows.filter((e) => e.c == null);
  else if (ledger.filter === "claimed") rows = rows.filter((e) => e.c != null);

  if (ledger.day !== "all") {
    rows = rows.filter((e) => ledger.meta.get(e.sessionId)?.date === ledger.day);
  }
  if (ledger.theatre !== "all") {
    rows = rows.filter(
      (e) => String(ledger.meta.get(e.sessionId)?.theatreId ?? "?") === ledger.theatre,
    );
  }
  if (ledger.format !== "all") {
    rows = rows.filter((e) => {
      const s = ledger.meta.get(e.sessionId);
      return s ? (s.experienceTypes ?? []).includes(ledger.format) : false;
    });
  }

  // Appearance time is the ledger's clock: a later claim is shown on the row
  // but never moves it. Seats from the same poll tie-break by label, so the
  // order is stable refresh to refresh.
  rows = [...rows].sort((a, b) => b.t - a.t || a.label.localeCompare(b.label));

  if (rows.length === 0) {
    const what =
      ledger.filter === "open" ? "still-available" : ledger.filter === "claimed" ? "claimed" : "";
    const bits = [
      what,
      ledger.format === "all" ? "" : ledger.format,
      ledger.day === "all" ? "" : dateShort(ledger.day),
      ledger.theatre === "all"
        ? ""
        : ledger.theatre === "?"
          ? "unknown theatre"
          : shortName(theatreName(ledger.theatre)),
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

  const groups = buildLedgerGroups(rows);
  const view =
    ledger.sort === "theatre" ? theatreLedgerHtml(groups) : flatLedgerHtml(rows);

  list.classList.toggle("flat", ledger.sort === "time");
  list.innerHTML = view.html;

  // Per-theatre expansion and folded sections survive filter/sort changes.
  $$("[data-lg-more]", list).forEach((btn) =>
    btn.addEventListener("click", () => {
      ledger.more.add(btn.dataset.lgMore);
      renderLedger();
    }),
  );
  $$("details[data-lg-theatre]", list).forEach((d) =>
    d.addEventListener("toggle", () => {
      if (d.open) ledger.collapsed.delete(d.dataset.lgTheatre);
      else ledger.collapsed.add(d.dataset.lgTheatre);
    }),
  );

  const noteBits = [];
  if (ledger.day !== "all" || ledger.format !== "all" || ledger.theatre !== "all") {
    noteBits.push(`${rows.length} of ${ledger.entries.length} seats`);
  } else {
    noteBits.push(`${rows.length} seat${rows.length === 1 ? "" : "s"}`);
  }
  if (ledger.sort === "theatre") {
    noteBits.push(`${view.theatreCount} theatre${view.theatreCount === 1 ? "" : "s"}`);
    if (view.shownCount < rows.length) noteBits.push(`${view.shownCount} shown`);
  } else if (rows.length > view.shownCount) {
    noteBits.push(`newest ${view.shownCount} shown`);
  }
  note.textContent = noteBits.join(" · ");

  $$("[data-open]", list).forEach((el) =>
    el.addEventListener("click", () => openMap(el.dataset.open, el.dataset.seat)),
  );
}

// Group the events by showing. Each batch is one screening, so the theatre
// name never has to be repeated or truncated in every row.
function buildLedgerGroups(rows) {
  const bySession = new Map();
  for (const e of rows) {
    if (!bySession.has(e.sessionId)) bySession.set(e.sessionId, []);
    bySession.get(e.sessionId).push(e);
  }

  return [...bySession.entries()].map(([sessionId, entries]) => {
    const open = entries.filter((e) => e.c == null).length;
    entries.sort((a, b) => b.t - a.t || a.label.localeCompare(b.label));
    return {
      sessionId,
      session: ledger.meta.get(sessionId),
      entries,
      open,
      claimed: entries.length - open,
    };
  });
}

// Flat list: every seat is one row, newest appearance first, with enough
// showing context on the row to make the theatre and time obvious.
function flatLedgerHtml(rows) {
  const take = rows.slice(0, LEDGER_MAX_ROWS);
  return { html: take.map(flatRowHtml).join(""), shownCount: take.length };
}

function flatRowHtml(e) {
  const s = ledger.meta.get(e.sessionId);
  const when = s ? `${dateShort(s.date)} · ${fmtTime(s.start)}` : "showing no longer listed";
  const where = s ? `${shortName(s.theatreName)} · ${s.auditorium}` : `#${e.sessionId}`;
  const fmt = s ? primaryFormat(s) : "";
  const fmtBadge =
    fmt && fmt !== "zzz"
      ? `<span class="lg-fmt" title="${esc((s.experienceTypes ?? []).join(", "))}">${esc(fmt)}</span>`
      : "";
  const pingBadge = ledger.pinged.has(e.sessionId)
    ? `<span class="lg-ping" title="An alert was sent for this showing in the last 48 hours">pinged</span>`
    : "";
  const status =
    e.c == null
      ? `<span class="ev-status open">available ${durationText(Date.now() - e.t)}</span>`
      : `<span class="ev-status taken">claimed ${fmtDayTime(e.c)} · held ${durationText(e.c - e.t)}</span>`;

  return (
    `<button type="button" class="ev-row flat" data-open="${esc(e.sessionId)}" data-seat="${esc(e.label)}">` +
    `<span class="ev-seat">${esc(e.label)}</span>` +
    `<span class="ev-show"><span class="ev-show-when">${esc(when)}</span>` +
    `<span class="ev-show-where"> · ${esc(where)}</span>${fmtBadge}${pingBadge}</span>` +
    `<span class="ev-when">appeared ${fmtDayTime(e.t)}</span>` +
    status +
    `</button>`
  );
}

// Theatre view: group under venue headings (A–Z), showings by start time,
// seats newest-first inside each showing. Every venue gets its own small budget
// so the first few A–Z theatres cannot swallow the whole 250-row allowance.
function theatreLedgerHtml(groups) {
  const byTheatre = new Map();
  for (const g of groups) {
    const key = g.session ? String(g.session.theatreId) : "?";
    if (!byTheatre.has(key)) byTheatre.set(key, []);
    byTheatre.get(key).push(g);
  }

  const blocks = [...byTheatre.entries()]
    .map(([id, list]) => {
      list.sort(
        (a, b) => showingStart(a) - showingStart(b) || a.sessionId.localeCompare(b.sessionId),
      );
      return {
        id,
        name: id === "?" ? "Unknown theatre" : shortName(theatreName(id)),
        list,
      };
    })
    .sort((a, b) => {
      if (a.id === "?") return 1;
      if (b.id === "?") return -1;
      return a.name.localeCompare(b.name);
    });

  let shownCount = 0;
  const html = [];

  for (const block of blocks) {
    const seats = block.list.reduce((n, g) => n + g.entries.length, 0);
    const open = block.list.reduce((n, g) => n + g.open, 0);
    const expanded = ledger.more.has(block.id);
    let remaining = expanded ? LEDGER_MAX_ROWS : LEDGER_THEATRE_ROWS;
    let blockShown = 0;
    const inner = [];

    for (const g of block.list) {
      if (remaining <= 0) break;
      const take = g.entries.slice(0, remaining);
      remaining -= take.length;
      blockShown += take.length;
      shownCount += take.length;
      inner.push(ledgerGroupHtml(g, take));
    }

    const hidden = seats - blockShown;
    const more = hidden > 0 && !expanded
      ? `<button class="mini lg-more" type="button" data-lg-more="${esc(block.id)}">show ${hidden} more</button>`
      : "";

    html.push(
      `<details class="lg-theatre" data-lg-theatre="${esc(block.id)}"` +
        `${ledger.collapsed.has(block.id) ? "" : " open"}>` +
        `<summary class="lg-theatre-head"><span>${esc(block.name)}</span>` +
        `<span class="meta">${block.list.length} showing${block.list.length === 1 ? "" : "s"} · ` +
        `${seats} seat${seats === 1 ? "" : "s"} · ${open} open</span></summary>` +
        inner.join("") +
        more +
        `</details>`,
    );
  }

  return { html: html.join(""), shownCount, theatreCount: blocks.length };
}

function showingStart(g) {
  return g.session ? Date.parse(g.session.start) : Number.MAX_SAFE_INTEGER;
}

function ledgerGroupHtml(g, entries) {
  const s = g.session;
  const when = s ? `${dateShort(s.date)} · ${fmtTime(s.start)}` : "showing no longer listed";
  const where = s
    ? `${shortName(s.theatreName)} · ${s.auditorium}`
    : `#${g.sessionId}`;
  const fmt = s ? primaryFormat(s) : "";
  const fmtBadge =
    fmt && fmt !== "zzz"
      ? `<span class="lg-fmt" title="${esc((s.experienceTypes ?? []).join(", "))}">${esc(fmt)}</span>`
      : "";
  const pingBadge = ledger.pinged.has(g.sessionId)
    ? `<span class="lg-ping" title="An alert was sent for this showing in the last 48 hours">pinged</span>`
    : "";

  return (
    `<section class="ledger-group">` +
      `<button type="button" class="lg-head" data-open="${esc(g.sessionId)}" title="Open the seat map and history">` +
      `<span class="lg-when">${esc(when)}</span>` +
      `<span class="lg-where">${esc(where)}${fmtBadge}${pingBadge}</span>` +
      `<span class="lg-stats"><b>${g.entries.length}</b> seat${g.entries.length === 1 ? "" : "s"} · ` +
      `<span class="open">${g.open} open</span> · ${g.claimed} claimed</span>` +
      `</button>` +
      `<div class="lg-rows">${entries.map(ledgerRowHtml).join("")}</div>` +
      `</section>`
  );
}

function ledgerRowHtml(e) {
  const status =
    e.c == null
      ? `<span class="ev-status open">available ${durationText(Date.now() - e.t)}</span>`
      : `<span class="ev-status taken">claimed ${fmtDayTime(e.c)} · held ${durationText(e.c - e.t)}</span>`;

  return (
    `<button type="button" class="ev-row" data-open="${esc(e.sessionId)}" data-seat="${esc(e.label)}">` +
    `<span class="ev-seat">${esc(e.label)}</span>` +
    `<span class="ev-when">appeared ${fmtDayTime(e.t)}</span>` +
    status +
    `</button>`
  );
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

// ---------------------------------------------------------------------------
// Live refresh — poll while the tab is visible, re-render only on change
// ---------------------------------------------------------------------------

const live = {
  timer: null,
  etag: null,
  lastModified: null,
  busy: false,
  pendingRender: false,
};

function startLivePolling() {
  if (!live.timer) live.timer = setInterval(pollLive, LIVE_POLL_MS);
}

function stopLivePolling() {
  if (live.timer) {
    clearInterval(live.timer);
    live.timer = null;
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopLivePolling();
    return;
  }
  startLivePolling();
  pollLive();
});

async function pollLive() {
  if (live.busy || document.hidden || !state.index) return;
  live.busy = true;
  try {
    const headers = {};
    if (live.etag) headers["If-None-Match"] = live.etag;
    else if (live.lastModified) headers["If-Modified-Since"] = live.lastModified;

    const res = await fetch("data/index.json", { cache: "no-store", headers });
    if (res.status === 304) return;
    if (!res.ok) return;

    live.etag = res.headers.get("etag");
    live.lastModified = res.headers.get("last-modified");
    const next = await res.json();
    setClockAnchor(Date.parse(res.headers.get("date") ?? ""));
    if (!clockAnchor) setClockAnchor(Date.parse(next.generatedAt));
    if (!next?.sessions || next.generatedAt === state.index.generatedAt) return;
    await applyLiveIndex(next);
  } catch {
    /* keep the current snapshot */
  } finally {
    live.busy = false;
  }
}

async function applyLiveIndex(next) {
  const scrollY = window.scrollY;
  const modalOpen = !$("#modal").hidden;
  const hadRuns = Boolean(state.runsReady);

  state.index = next;
  if (!next.dates.includes(state.date)) {
    state.date = next.dates.includes(next.film?.opens) ? next.film.opens : next.dates[0];
  }

  const runsReady = next.sessions.some((s) => Array.isArray(s.counts?.runs));
  state.runsReady = runsReady;
  if (!runsReady) state.party = 1;

  await initDemand(true);

  renderStamp();
  renderDateStrip();
  renderHideChips();
  updateFilterCount();
  if (hadRuns !== runsReady) {
    renderPartyChips();
    syncPartyCopy();
  }

  if (modalOpen) {
    live.pendingRender = true;
    return;
  }

  render();
  window.scrollTo(0, scrollY);
}

boot();
