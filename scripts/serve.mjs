// scripts/serve.mjs — tiny static file server for local preview.
// Usage: node scripts/serve.mjs [port]

import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const PORT = Number(process.argv[2] ?? 4173);

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

createServer(async (req, res) => {
  const send = (code, type, body) => {
    res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
    res.end(body);
  };
  const json = (code, obj) => send(code, "application/json; charset=utf-8", JSON.stringify(obj));

  // Local-only: fires a test notification to an ntfy topic.
  // This endpoint exists only in the preview server — GitHub Pages never runs it.
  if (req.method === "POST" && req.url === "/__test_notify") {
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 4096) break;
    }

    let topic;
    try {
      topic = JSON.parse(raw || "{}").topic;
    } catch {
      return json(400, { ok: false, error: "Invalid JSON body" });
    }

    if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(topic ?? ""))) {
      return json(400, { ok: false, error: "Invalid topic name" });
    }

    try {
      const ntfyRes = await fetch(`https://ntfy.sh/${topic}`, {
        method: "POST",
        headers: {
          Title: "Doomsday Seat Finder",
          Priority: "default",
          Tags: "tada",
        },
        body: "Test notification — your seat alerts are wired up. 🎬",
      });

      if (!ntfyRes.ok) {
        const text = await ntfyRes.text();
        return json(502, { ok: false, error: `ntfy responded ${ntfyRes.status}: ${text.slice(0, 200)}` });
      }
      return json(200, { ok: true });
    } catch (err) {
      return json(502, { ok: false, error: String(err.message ?? err) });
    }
  }

  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    let rel = decodeURIComponent(url.pathname);
    if (rel.endsWith("/")) rel += "index.html";

    const file = path.join(ROOT, path.normalize(rel));
    // Path traversal guard.
    if (!file.startsWith(ROOT)) {
      res.writeHead(403).end("Forbidden");
      return;
    }

    const info = await stat(file);
    const target = info.isDirectory() ? path.join(file, "index.html") : file;

    const body = await readFile(target);
    const type = TYPES[path.extname(target).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
    res.end(body);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
  }
}).listen(PORT, () => {
  console.log(`Preview running at http://localhost:${PORT}`);
});
