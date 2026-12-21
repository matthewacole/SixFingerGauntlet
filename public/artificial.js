// public/artificial.js — the Artificial tickets-on-sale watch page.
// No frameworks. Loads data/artificial.json and refreshes it conditionally
// every 30 seconds while the tab is visible.

const $ = (s, r = document) => r.querySelector(s);
const esc = (v) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const state = { data: null, date: null, etag: null, lastModified: null };
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function dayLabel(iso) {
  const d = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${DOW[d.getUTCDay()]} ${MONTH[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function showClock(start) {
  const m = /T(\d{2}):(\d{2})/.exec(String(start ?? ""));
  if (!m) return "time TBA";
  const h = Number(m[1]);
  return `${h % 12 || 12}:${m[2]} ${h >= 12 ? "PM" : "AM"}`;
}

function stamp(ms) {
  if (!ms) return "—";
  return new Date(ms).toLocaleString("en-CA", {
    timeZone: "America/New_York",
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true,
  });
}

function shortName(name) {
  return String(name ?? "")
    .replace(/^Cineplex (Odeon |VIP )?Cinemas? /i, "")
    .replace(/^Cineplex Odeon /i, "")
    .replace(/^Scotiabank Theatre /i, "Scotiabank ")
    .replace(/ and VIP$/i, "")
    .trim();
}

function typeLabel(s) {
  const types = Array.isArray(s.experienceTypes) ? s.experienceTypes.filter(Boolean) : [];
  return types.length ? types.join(", ") : s.auditorium || "Regular";
}

function defaultDate(data) {
  const active = (data.dates ?? [])
    .filter((d) => Object.values(data.sessions ?? {}).some((s) => s.date === d && s.listedNow))
    .sort();
  return active[0] ?? data.film?.trackFrom ?? data.dates?.[0] ?? null;
}

function countsFor(data, date) {
  const sessions = Object.values(data.sessions ?? {});
  return {
    listed: sessions.filter((s) => s.date === date && s.listedNow).length,
    bookable: sessions.filter((s) => s.date === date && s.bookableNow).length,
  };
}

function showBanner(msg, sticky = false) {
  const el = $("#artBanner");
  if (!el) return;
  el.textContent = msg;
  el.hidden = !msg;
  el.classList.toggle("sticky", Boolean(sticky));
}

function renderStamp() {
  const data = state.data;
  const el = $("#artStamp");
  if (!el || !data) return;
  const ageMin = Math.max(0, (Date.now() - Date.parse(data.generatedAt)) / 60000);
  const stale = ageMin > 45;
  el.textContent = `${stale ? "behind" : "live"} · checked ${ageMin < 1 ? "just now" : `${Math.round(ageMin)} min ago`}`;
  el.classList.toggle("stale", stale);
}

function renderDates() {
  const data = state.data;
  const strip = $("#artDates");
  if (!data || !strip) return;
  strip.innerHTML = (data.dates ?? []).map((iso) => {
    const c = countsFor(data, iso);
    const tag = c.bookable ? `${c.bookable} bookable` : c.listed ? `${c.listed} listed` : "";
    const pressed = iso === state.date;
    return `<button class="day${c.bookable ? " has-new" : ""}" type="button" data-date="${esc(iso)}" aria-pressed="${pressed}">
      <span class="dow">${esc(DOW[new Date(`${iso}T12:00:00Z`).getUTCDay()])}</span>
      <span class="dnum">${Number(iso.slice(8, 10))}</span>
      <span class="tag">${esc(tag || MONTH[Number(iso.slice(5, 7)) - 1])}</span>
    </button>`;
  }).join("");
}

function statusText(code) {
  if (code === "not-on-sale") return "Not on sale yet";
  if (code === "no-film") return "No Artificial showtimes";
  if (code === "error") return "Check failed — retrying";
  if (code === "listed") return "Listed";
  return "Waiting for first check";
}

function venueHtml(theatre, date, data) {
  const sessions = Object.values(data.sessions ?? {})
    .filter((s) => Number(s.theatreId) === Number(theatre.id) && s.date === date && s.listedNow)
    .sort((a, b) => String(a.start).localeCompare(String(b.start)));
  const cell = data.coverage?.[date]?.[String(theatre.id)] ?? {};
  const checked = cell.checkedAt ? ` · checked ${stamp(Date.parse(cell.checkedAt))}` : "";

  let rows = "";
  if (!sessions.length) {
    rows = `<div class="art-empty">${esc(statusText(cell.status))}${esc(checked)}</div>`;
  } else {
    rows = sessions.map((s) => {
      const fresh = Date.now() - Date.parse(s.firstBookableAt ?? s.firstListedAt ?? "") < 12 * 3600000;
      const links = s.bookableNow && s.bookingUrl
        ? `<a class="art-book" href="${esc(s.bookingUrl)}" target="_blank" rel="noopener">Book ↗</a>`
        : "";
      const time = s.bookableNow
        ? `Bookable since ${esc(stamp(Date.parse(s.firstBookableAt)))}`
        : `Listed ${esc(stamp(Date.parse(s.firstListedAt)))} · not bookable yet`;
      return `<div class="art-session">
        <div class="art-session-top">
          <strong>${esc(showClock(s.start))}</strong>
          <span class="art-type">${esc(typeLabel(s))}</span>
          ${s.bookableNow ? '<span class="art-pill on">BOOKABLE</span>' : '<span class="art-pill">LISTED</span>'}
          ${fresh ? '<span class="art-pill new">NEW</span>' : ""}
          ${links}
        </div>
        <div class="art-meta">${esc(time)}</div>
      </div>`;
    }).join("");
  }

  return `<article class="art-venue">
    <div class="art-venue-head">
      <strong>${esc(theatre.name || `Theatre ${theatre.id}`)}</strong>
      <span class="art-venue-state">${sessions.length ? `${sessions.length} screening${sessions.length === 1 ? "" : "s"}` : esc(statusText(cell.status))}</span>
    </div>
    ${rows}
  </article>`;
}

function renderBoard() {
  const data = state.data;
  const date = state.date;
  const main = $("#artMain");
  if (!data || !date || !main) return;

  const all = Object.values(data.sessions ?? {});
  const listed = all.filter((s) => s.listedNow).length;
  const bookable = all.filter((s) => s.bookableNow).length;
  const baseline = Date.parse(data.baselineAt ?? "");
  const newly = all.filter((s) => s.bookableNow && Date.parse(s.firstBookableAt ?? "") > baseline).length;
  const stats = data.stats ?? {};
  const lastSweep = stats.lastFullSweepAt ? stamp(Date.parse(stats.lastFullSweepAt)) : "—";

  const headline = listed
    ? `${listed} Artificial screening${listed === 1 ? "" : "s"} listed · ${bookable} bookable`
    : "No Artificial screenings listed yet";
  const sub = listed
    ? `Tracking ${data.film?.trackFrom} → ${data.film?.trackThrough} across ${data.theatres?.length ?? 13} theatres. Last full sweep ${esc(lastSweep)} ET.`
    : `We checked all ${data.theatres?.length ?? 13} theatres for Dec 24 onward. Cineplex currently lists the film for Jan 8, 2027. Last full sweep ${esc(lastSweep)} ET.`;

  const activities = [...(data.activity ?? [])].reverse().slice(0, 12);
  const activityHtml = activities.length
    ? activities.map((a) => `<li>
        <span class="art-pill ${a.type === "bookable" ? "on" : ""}">${a.type === "bookable" ? "BOOKABLE" : "LISTED"}</span>
        <strong>${esc(dayLabel(a.date))} ${esc(showClock(a.start))}</strong>
        <span>${esc(shortName(a.theatreName))}</span>
        <time>${esc(stamp(Date.parse(a.at)))} ET</time>
      </li>`).join("")
    : '<li class="art-empty">No discoveries yet. This feed will fill the moment Cineplex lists an Artificial screening.</li>';

  const lastPing = (data.sent ?? []).at(-1);
  const venues = (data.theatres ?? []).map((t) => venueHtml(t, date, data)).join("");

  main.innerHTML = `
    <section class="art-summary">
      <h2>${esc(headline)}</h2>
      <p>${sub}</p>
      <div class="art-stats">
        <span><strong>${listed}</strong> listed</span>
        <span><strong>${bookable}</strong> bookable</span>
        <span><strong>${newly}</strong> new since baseline</span>
        <span><strong>${Number(stats.sweeps) || 0}</strong> sweeps</span>
      </div>
    </section>

    <section class="art-section">
      <h2>${esc(dayLabel(date))} <span class="art-hint">13 theatres</span></h2>
      <div class="art-venues">${venues}</div>
    </section>

    <section class="art-section">
      <h2>Latest activity</h2>
      <ul class="art-activity">${activityHtml}</ul>
    </section>

    <section class="art-section art-notify-card">
      <h2>Notifications</h2>
      <p>
        One push when a screening first becomes bookable — none when it is only listed,
        none for seat counts, and no repeats. All 13 theatres and every format are included.
        Alerts use the same ntfy topic as Doomsday.
      </p>
      <p class="art-last-ping">
        ${lastPing ? `Last Artificial ping: <strong>${esc(stamp(Date.parse(lastPing.at)))} ET</strong> · ${Number(lastPing.count) || 0} screening(s)` : "No Artificial pings sent yet."}
        <a href="history.html">Notification setup was archived with Doomsday ↗</a>
      </p>
    </section>`;
}

function render() {
  renderStamp();
  renderDates();
  renderBoard();
}

async function load(initial = false) {
  const headers = {};
  if (!initial && state.etag) headers["If-None-Match"] = state.etag;
  if (!initial && state.lastModified) headers["If-Modified-Since"] = state.lastModified;

  const res = await fetch("data/artificial.json", { cache: "no-store", headers });
  if (res.status === 304) return false;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const next = await res.json();
  state.etag = res.headers.get("etag");
  state.lastModified = res.headers.get("last-modified");

  const prev = state.data;
  const changed =
    !prev ||
    prev.generatedAt !== next.generatedAt ||
    (prev.sent ?? []).length !== (next.sent ?? []).length;
  state.data = next;
  if (!state.date || !(next.dates ?? []).includes(state.date)) state.date = defaultDate(next);
  if (changed) render();
  else renderStamp();
  return changed;
}

async function boot() {
  try {
    await load(true);
    showBanner("");
  } catch (err) {
    $("#artMain").innerHTML = "";
    showBanner(`Artificial watch data is unavailable. (${err.message})`, true);
    $("#artStamp").textContent = "no data";
    return;
  }

  $("#artDates").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-date]");
    if (!btn || !state.data) return;
    state.date = btn.dataset.date;
    renderDates();
    renderBoard();
  });

  setInterval(() => {
    if (!document.hidden) load(false).catch(() => {});
  }, 30000);
  setInterval(renderStamp, 15000);
}

boot();
