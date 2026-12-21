// public/upcoming.js — static catalogue of upcoming Cineplex films/events.
// No frameworks. Loads data/upcoming.json and filters it in the browser.

const $ = (s, r = document) => r.querySelector(s);
const esc = (v) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const state = {
  data: null,
  filter: "all",
  kind: "all",
  theatre: "all",
  query: "",
};

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function dayLabel(iso) {
  const d = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return String(iso);
  return `${DOW[d.getUTCDay()]} ${MONTH[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function clock(start) {
  const m = /T(\d{2}):(\d{2})/.exec(String(start ?? ""));
  if (!m) return "TBA";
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

function titleUrl(t) {
  return t.detailUrl || `https://www.cineplex.com/movie/${encodeURIComponent(t.slug || "")}`;
}

function showBanner(msg, sticky = false) {
  const el = $("#upBanner");
  if (!el) return;
  el.textContent = msg;
  el.hidden = !msg;
  el.classList.toggle("sticky", Boolean(sticky));
}

function renderStamp() {
  const data = state.data;
  const el = $("#upStamp");
  if (!el || !data) return;
  const ageMin = Math.max(0, (Date.now() - Date.parse(data.generatedAt)) / 60000);
  const stale = ageMin > 48 * 60;
  el.textContent = `${stale ? "behind" : "live"} · checked ${stamp(Date.parse(data.generatedAt))} ET`;
  el.classList.toggle("stale", stale);
}

function theatreName(id) {
  return state.data?.scope?.theatreNames?.[String(id)] || `Theatre ${id}`;
}

function screeningsFor(t) {
  const all = Array.isArray(t.screenings) ? t.screenings : [];
  return all.filter((s) => state.theatre === "all" || Number(s.theatreId) === Number(state.theatre));
}

function matches(t) {
  if (state.filter === "on-sale" && t.state !== "on-sale") return false;
  if (state.filter === "catalogue" && t.state !== "catalogue") return false;
  if (state.kind !== "all" && t.kind !== state.kind) return false;
  if (state.theatre !== "all" && t.state !== "on-sale") return false;
  const q = state.query.trim().toLowerCase();
  if (!q) return true;
  return (
    String(t.name).toLowerCase().includes(q) ||
    (t.genres || []).some((g) => String(g).toLowerCase().includes(q))
  );
}

function screeningHtml(t) {
  const sessions = screeningsFor(t);
  if (!sessions.length) {
    return `<p class="up-none">No Toronto-area tickets on sale yet. This title is listed in Cineplex’s catalogue.</p>`;
  }

  const byDate = new Map();
  for (const s of sessions) {
    if (!byDate.has(s.date)) byDate.set(s.date, new Map());
    const theatres = byDate.get(s.date);
    if (!theatres.has(s.theatreId)) theatres.set(s.theatreId, []);
    theatres.get(s.theatreId).push(s);
  }

  return [...byDate.keys()].sort().map((date) => {
    const venues = [...byDate.get(date).entries()].map(([id, rows]) => {
      rows.sort((a, b) => a.start.localeCompare(b.start));
      return `<div class="up-venue">
        <div class="up-venue-name">${esc(shortName(theatreName(id)))}</div>
        <div class="up-times">
          ${rows.map((s) => `<span class="up-time">
            <a href="${esc(s.bookingUrl)}" target="_blank" rel="noopener">${esc(clock(s.start))} ↗</a>
            <small>${esc(typeLabel(s))}</small>
          </span>`).join("")}
        </div>
      </div>`;
    }).join("");
    return `<div class="up-date"><h4>${esc(dayLabel(date))}</h4>${venues}</div>`;
  }).join("");
}

function detailHtml(t) {
  const facts = [];
  if (t.rating) {
    facts.push(["Rating", t.ratingDescription ? `${t.rating} — ${t.ratingDescription}` : t.rating, "wide"]);
  }
  if (t.runtime) facts.push(["Runtime", `${t.runtime} min`]);
  facts.push(["Release", dayLabel(t.releaseDate)]);
  facts.push(["Type", t.kind === "event" ? "Event" : "Film"]);
  if (t.genres?.length) facts.push(["Genre", t.genres.join(", ")]);
  if (t.language) facts.push(["Language", t.language]);
  if (t.distributor) facts.push(["Distributor", t.distributor]);

  const credits = [
    ["Director", t.director],
    ["Starring", t.starring],
    ["Writers", t.writers],
    ["Producers", t.producers],
  ].filter(([, value]) => value);

  const advisory = [
    t.contentWarnings?.length ? `Content warnings: ${t.contentWarnings.join(", ")}` : "",
    t.advisory ? `Advisory: ${t.advisory}` : "",
  ].filter(Boolean);

  return `<div class="up-detail">
    ${t.synopsis
      ? `<p class="up-synopsis">${esc(t.synopsis)}</p>`
      : `<p class="up-none">No description available from Cineplex yet.</p>`}
    ${t.trailer ? `<button class="up-trailer-btn" type="button" data-trailer="${esc(t.trailer)}" data-title="${esc(t.name)}" aria-label="Watch the ${esc(t.name)} trailer"><span aria-hidden="true">▶</span> Watch trailer</button>` : ""}
    <dl class="up-facts">
      ${facts.map(([label, value, className]) => `<div${className ? ` class="${className}"` : ""}><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("")}
    </dl>
    ${advisory.length
      ? advisory.map((line) => `<p class="up-advisory">${esc(line)}</p>`).join("")
      : ""}
    ${credits.length
      ? `<dl class="up-credits">${credits.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join("")}</dl>`
      : ""}
    <div class="up-screenings">
      <h3 class="up-body-head">Local screenings</h3>
      ${screeningHtml(t)}
    </div>
  </div>
  <p class="up-links"><a href="${esc(titleUrl(t))}" target="_blank" rel="noopener">Cineplex details ↗</a></p>`;
}

function cardHtml(t) {
  const poster = t.poster
    ? `<img class="up-poster" src="${esc(t.poster)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
    : `<span class="up-poster up-no-poster" aria-hidden="true">▶</span>`;
  const meta = [t.rating, t.runtime ? `${t.runtime} min` : "", ...(t.genres || []).slice(0, 2)]
    .filter(Boolean)
    .join(" · ");
  const onSale = t.state === "on-sale";
  const count = screeningsFor(t).length;
  return `<details class="up-card ${onSale ? "on-sale" : "catalogue"}">
    <summary>
      ${poster}
      <div class="up-card-main">
        <div class="up-card-top">
          <span class="up-title">${esc(t.name)}</span>
          <span class="up-pill ${onSale ? "on" : ""}">${onSale ? "ON SALE" : "CATALOGUE"}</span>
        </div>
        <div class="up-meta">
          <span class="up-kind">${t.kind === "event" ? "Event" : "Film"}</span>
          <span>Release ${esc(dayLabel(t.releaseDate))}</span>
          ${meta ? `<span>${esc(meta)}</span>` : ""}
        </div>
        <div class="up-sub">${onSale ? `${count} local screening${count === 1 ? "" : "s"}` : "Not on sale at these theatres yet"}</div>
      </div>
    </summary>
    <div class="up-card-body">
      ${detailHtml(t)}
    </div>
  </details>`;
}

function ensureTrailerModal() {
  if ($("#upTrailerModal")) return;
  const modal = document.createElement("div");
  modal.className = "up-modal";
  modal.id = "upTrailerModal";
  modal.hidden = true;
  modal.innerHTML = `<div class="up-modal-box" role="dialog" aria-modal="true" aria-labelledby="upTrailerTitle">
    <div class="up-modal-head">
      <strong class="up-modal-title" id="upTrailerTitle"></strong>
      <button type="button" class="up-modal-close" aria-label="Close trailer">✕</button>
    </div>
    <div class="up-modal-frame"></div>
    <p class="up-modal-note">Trailer via Cineplex / Brightcove</p>
  </div>`;
  document.body.appendChild(modal);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeTrailer();
  });
  modal.querySelector(".up-modal-close").addEventListener("click", closeTrailer);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !modal.hidden) closeTrailer();
  });
}

function openTrailer(url, title) {
  ensureTrailerModal();
  const modal = $("#upTrailerModal");
  const frame = modal.querySelector(".up-modal-frame");
  modal.querySelector(".up-modal-title").textContent = title;
  frame.innerHTML = "";
  const iframe = document.createElement("iframe");
  iframe.src = url;
  iframe.title = `${title} trailer`;
  iframe.allow = "autoplay; encrypted-media; fullscreen; picture-in-picture";
  iframe.allowFullscreen = true;
  iframe.referrerPolicy = "strict-origin-when-cross-origin";
  frame.appendChild(iframe);
  modal.hidden = false;
  document.body.classList.add("up-modal-open");
  modal.querySelector(".up-modal-close").focus();
}

function closeTrailer() {
  const modal = $("#upTrailerModal");
  if (!modal) return;
  modal.hidden = true;
  modal.querySelector(".up-modal-frame").innerHTML = "";
  document.body.classList.remove("up-modal-open");
}

function renderControls() {
  const data = state.data;
  const select = $("#upTheatre");
  if (!data || !select) return;
  const names = data.scope?.theatreNames || {};
  select.innerHTML = `<option value="all">All 13 theatres</option>` +
    (data.scope?.theatres || []).map((id) =>
      `<option value="${esc(String(id))}">${esc(shortName(names[String(id)] || `Theatre ${id}`))}</option>`
    ).join("");
  select.value = state.theatre;

  for (const btn of document.querySelectorAll("button[data-filter]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.filter === state.filter));
  }
  for (const btn of document.querySelectorAll("button[data-kind]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.kind === state.kind));
  }
}

function render() {
  const data = state.data;
  const main = $("#upMain");
  if (!data || !main) return;
  renderStamp();
  renderControls();

  const shown = (data.titles || []).filter(matches);
  const onSale = shown.filter((t) => t.state === "on-sale").length;
  const catalogue = shown.length - onSale;
  const sessions = shown.reduce((n, t) => n + screeningsFor(t).length, 0);

  main.innerHTML = `
    <section class="up-summary">
      <h2>${shown.length} title${shown.length === 1 ? "" : "s"} · ${onSale} on sale · ${catalogue} catalogue-only</h2>
      <p>
        ${sessions} purchasable local screening${sessions === 1 ? "" : "s"}
        ${state.theatre === "all"
          ? "across the same 13 Toronto &amp; Vaughan theatres"
          : `at ${esc(shortName(theatreName(state.theatre)))}`}.
        Last catalogue build ${esc(stamp(Date.parse(data.generatedAt)))} ET.
      </p>
      <div class="up-stats">
        <span><strong>${Number(data.stats?.films) || 0}</strong> films</span>
        <span><strong>${Number(data.stats?.events) || 0}</strong> events</span>
        <span><strong>${Number(data.stats?.onSale) || 0}</strong> on sale</span>
        <span><strong>${Number(data.stats?.catalogueOnly) || 0}</strong> catalogue-only</span>
        <span><strong>${Number(data.stats?.showtimeRequests) || 0}</strong> theatre/date checks</span>
      </div>
    </section>

    <section class="up-section">
      <div class="up-controls">
        <label class="up-search">
          <span>Search</span>
          <input id="upSearch" type="search" value="${esc(state.query)}" placeholder="Title or genre…" autocomplete="off">
        </label>
        <div class="up-groups">
          <div class="ctrl-label">Status</div>
          <div class="chips">
            <button class="chip" type="button" data-filter="all">All</button>
            <button class="chip" type="button" data-filter="on-sale">On sale now</button>
            <button class="chip" type="button" data-filter="catalogue">Catalogue only</button>
          </div>
        </div>
        <div class="up-groups">
          <div class="ctrl-label">Type</div>
          <div class="chips">
            <button class="chip" type="button" data-kind="all">All</button>
            <button class="chip" type="button" data-kind="film">Films</button>
            <button class="chip" type="button" data-kind="event">Events</button>
          </div>
        </div>
        <label class="up-theatre-label">
          <span>Theatre</span>
          <select id="upTheatre"></select>
        </label>
      </div>

      <div class="up-grid">
        ${shown.length ? shown.map(cardHtml).join("") : `<p class="empty">No titles match these filters.</p>`}
      </div>
    </section>`;

  renderControls();

  $("#upSearch").addEventListener("input", (e) => {
    state.query = e.target.value;
    render();
    const input = $("#upSearch");
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  });
  $("#upTheatre").addEventListener("change", (e) => {
    state.theatre = e.target.value;
    render();
  });
  for (const btn of document.querySelectorAll("button[data-filter]")) {
    btn.addEventListener("click", () => {
      state.filter = btn.dataset.filter;
      render();
    });
  }
  for (const btn of document.querySelectorAll("button[data-kind]")) {
    btn.addEventListener("click", () => {
      state.kind = btn.dataset.kind;
      render();
    });
  }
  for (const btn of main.querySelectorAll(".up-trailer-btn")) {
    btn.addEventListener("click", () => {
      openTrailer(btn.dataset.trailer, btn.dataset.title);
    });
  }
}

async function boot() {
  try {
    ensureTrailerModal();
    const res = await fetch("data/upcoming.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.data = await res.json();
    showBanner("");
    render();
  } catch (err) {
    $("#upMain").innerHTML = "";
    showBanner(`Upcoming catalogue is unavailable. (${err.message})`, true);
    $("#upStamp").textContent = "no data";
  }
}

boot();
