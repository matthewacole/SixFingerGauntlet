// scripts/notify-artificial.mjs - only push when Artificial tickets become
// bookable. Reuses the Doomsday NTFY_TOPIC secret; no second topic or secret.
//
// Env:
//   NTFY_TOPIC      ntfy.sh topic name (same GitHub repo secret)
//   NTFY_DRY=1      print the built message, send nothing, commit nothing
//   ARTIFICIAL_SITE_URL  optional override for the tracker link
//
// Send first, mark `notifiedAt` only after ntfy confirms. A failed send stays
// pending and retries on the next refresh. Always exits 0.

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { formatAlert, pendingBookable } from "./lib/artificial.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA_PATH = path.join(ROOT, "public", "data", "artificial.json");
const SITE_URL =
  process.env.ARTIFICIAL_SITE_URL ||
  "https://matthewacole.github.io/SixFingerGauntlet/artificial.html";
const STALE_AFTER_MIN = 30;
const log = (...a) => console.log("[artificial-notify]", ...a);

async function readJsonOrNull(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function main() {
  const data = await readJsonOrNull(DATA_PATH);
  if (!data || !data.sessions) {
    log("no artificial.json - nothing to do");
    return;
  }

  const ageMin = (Date.now() - Date.parse(data.generatedAt ?? "")) / 60000;
  if (!(ageMin >= 0 && ageMin <= STALE_AFTER_MIN)) {
    log(`tracker data is ${Number.isFinite(ageMin) ? ageMin.toFixed(0) : "?"} min old - no alerts`);
    return;
  }

  const pending = pendingBookable(data, Date.now());
  if (!pending.length) {
    log("no newly bookable screenings - no alert");
    return;
  }

  const body = formatAlert(data, pending, SITE_URL);
  const headers = {
    Title: "Artificial tickets are on sale",
    Priority: "high",
    Tags: "ticket",
    Actions: `view, Open tracker, ${SITE_URL}`,
  };

  if (process.env.NTFY_DRY === "1") {
    log(`dry run (${pending.length} screening(s)) - body:\n${body}\n--- end of body ---`);
    log("dry run: nothing sent, notifiedAt NOT committed");
    return;
  }

  const topic = process.env.NTFY_TOPIC?.trim();
  if (!topic || !/^[A-Za-z0-9_-]{1,64}$/.test(topic)) {
    log("NTFY_TOPIC missing or invalid - alerts pending, notifiedAt NOT committed");
    return;
  }

  log(`sending (${Buffer.byteLength(body, "utf8")} bytes, topic hidden):\n${body}`);
  try {
    const res = await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: "POST",
      headers,
      body,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      log(`ntfy ${res.status} - notifiedAt NOT committed, will retry: ${text.slice(0, 200)}`);
      return;
    }
    const ack = await res.json().catch(() => ({}));

    const sentMs = Date.now();
    for (const s of pending) {
      if (data.sessions[s.id]) data.sessions[s.id].notifiedAt = sentMs;
    }
    data.sent = [
      ...(Array.isArray(data.sent) ? data.sent : []),
      {
        at: sentMs,
        count: pending.length,
        sessionIds: pending.map((s) => String(s.id)),
        title: body.split("\n")[0],
      },
    ].slice(-30);

    await writeFile(DATA_PATH, `${JSON.stringify(data, null, 2)}\n`);
    log(`sent ${pending.length} screening(s) as ${headers.Priority} (id ${ack.id ?? "?"}) - marked notified`);
  } catch (err) {
    log(`ntfy failed (${err?.message ?? err}) - notifiedAt NOT committed, will retry`);
  }
}

main()
  .catch((err) => log("unexpected error (swallowed):", err?.stack ?? err))
  .finally(() => process.exit(0));
