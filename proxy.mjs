#!/usr/bin/env node
// strata-bridge: a stable local endpoint in front of Strata's model server.
//
// Why: the Strata app generates a fresh API key (and re-picks a port) every
// time it loads a model. Pointing clients straight at it means editing
// configs after every restart. This bridge listens on a fixed port and,
// per request, finds the live Strata serve.server process, reads its current
// config (port + api_key) and injects the Authorization header itself.
//
// Client configs therefore never change:
//   base_url: http://127.0.0.1:18600/v1   (any placeholder key is fine)
//
// Resolves via /proc scan for "serve.server --config <path> --port <n>",
// caches per (pid, config path, mtime). On an upstream 401 it re-resolves
// once and retries (covers a restart inside the cache window).
//
// Env overrides:
//   STRATA_BRIDGE_PORT  listen port (default 18600)
//   STRATA_BRIDGE_HOST  listen host (default 127.0.0.1 — keep it loopback)

import http from "node:http";
import fs from "node:fs";
import { readdirSync } from "node:fs";

const LISTEN_HOST = process.env.STRATA_BRIDGE_HOST || "127.0.0.1";
const LISTEN_PORT = Number(process.env.STRATA_BRIDGE_PORT || 18600);
const RESCAN_MS = 2000;          // how often to re-scan /proc while traffic flows
const MAX_BODY_BYTES = 256 * 1024 * 1024;

let cache = { at: 0, pid: 0, configPath: "", port: 0, key: "", mtimeMs: -1 };

function resolveBackend(force = false) {
  const now = Date.now();
  if (!force && now - cache.at < RESCAN_MS && cache.port) return cache;

  // Find live serve.server processes: cmdline contains "serve.server".
  let best = null;
  let bestMtime = -1;
  let procRoot;
  try { procRoot = readdirSync("/proc"); } catch { procRoot = []; }
  for (const pid of procRoot) {
    if (!/^\d+$/.test(pid)) continue;
    let cmdline;
    try { cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8"); } catch { continue; }
    if (!cmdline.includes("serve.server")) continue;
    const args = cmdline.split("\0");
    let configPath = "", port = 0;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--config" && args[i + 1]) configPath = args[i + 1];
      if (args[i] === "--port" && args[i + 1]) port = Number(args[i + 1]) || 0;
    }
    if (!configPath || !port) continue;
    let st;
    try { st = fs.statSync(configPath); } catch { continue; }
    // Multiple instances: prefer the most recently written config (latest load).
    if (st.mtimeMs > bestMtime) { bestMtime = st.mtimeMs; best = { pid: Number(pid), configPath, port, mtimeMs: st.mtimeMs }; }
  }

  if (!best) {
    cache = { at: now, pid: 0, configPath: "", port: 0, key: "", mtimeMs: -1 };
    return null;
  }

  // Reuse cached key when the same process + unchanged config file.
  if (!force && cache.pid === best.pid && cache.configPath === best.configPath
      && cache.port === best.port && cache.key && cache.mtimeMs === best.mtimeMs) {
    cache.at = now;
    return cache;
  }

  let key = "";
  try { key = String(JSON.parse(fs.readFileSync(best.configPath, "utf8")).api_key || ""); } catch { key = ""; }
  cache = { at: now, pid: best.pid, configPath: best.configPath, port: best.port, key, mtimeMs: best.mtimeMs };
  return cache;
}

function sendError(res, status, message, type = "server_error") {
  if (res.headersSent) { try { res.end(); } catch {} return; }
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { message, type } }));
}

const server = http.createServer((req, res) => {
  const backend = resolveBackend();
  if (!backend || !backend.port) {
    sendError(res, 503,
      "strata-bridge: no Strata model server is running. Open the Strata app and load the model, then retry.",
      "service_unavailable");
    return;
  }

  // Buffer the request body so a stale-key 401 can be retried once.
  const chunks = [];
  let size = 0, tooBig = false;
  req.on("data", (c) => {
    size += c.length;
    if (size > MAX_BODY_BYTES) { tooBig = true; req.destroy(); return; }
    chunks.push(c);
  });
  req.on("error", () => {});
  req.on("end", () => {
    if (tooBig) { sendError(res, 413, "strata-bridge: request body too large"); return; }
    forward(backend, req, res, Buffer.concat(chunks), false);
  });
});

function forward(backend, req, res, body, isRetry) {
  const headers = { ...req.headers };
  headers.host = `127.0.0.1:${backend.port}`;
  if (backend.key) headers.authorization = `Bearer ${backend.key}`;
  else delete headers.authorization;
  headers["content-length"] = String(body.length);
  // Avoid hop-by-hop confusion
  delete headers.connection;

  const upstream = http.request(
    { host: "127.0.0.1", port: backend.port, path: req.url, method: req.method, headers },
    (ures) => {
      // Stale key (e.g. Strata restarted within the cache window): re-resolve once.
      if (ures.statusCode === 401 && !isRetry) {
        ures.resume(); // drain
        const fresh = resolveBackend(true);
        if (fresh && fresh.port) { forward(fresh, req, res, body, true); return; }
      }
      res.writeHead(ures.statusCode || 502, ures.headers);
      ures.pipe(res); // streams SSE / chunked responses straight through
    },
  );

  upstream.on("error", (err) => {
    if (!res.headersSent) {
      sendError(res, 502, `strata-bridge: cannot reach Strata server on port ${backend.port}: ${err.message}`);
    } else { try { res.end(); } catch {} }
  });

  upstream.end(body);
}

server.on("clientError", (_e, socket) => { try { socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); } catch {} });

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`strata-bridge listening on http://${LISTEN_HOST}:${LISTEN_PORT} (resolves live Strata key/port per request)`);
});