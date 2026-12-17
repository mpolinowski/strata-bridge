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
// With STRATA_BRIDGE_AUTOSTART=1 the bridge also behaves like Ollama: when
// no Strata server is running, the first request starts the model via
// Strata's own `runtime start` (a detached, Strata-managed owner host),
// waits until the model is loaded, then proxies. The instance then stays
// loaded until something stops it (`strata runtime stop`).
//
// Env overrides:
//   STRATA_BRIDGE_PORT      listen port (default 18600)
//   STRATA_BRIDGE_HOST      listen host (default 127.0.0.1 — keep it loopback)
//   STRATA_BRIDGE_AUTOSTART 1/true/yes → start the model on first request
//   STRATA_BRIDGE_PROFILE   profile name (auto-detected from the installed
//                           model run config when omitted)

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readdirSync } from "node:fs";
import { spawn } from "node:child_process";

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

// --- autostart (Ollama-style lazy loading) -------------------------------------

const AUTOSTART = /^(1|true|yes)$/i.test(process.env.STRATA_BRIDGE_AUTOSTART || "");
const XDG_CONFIG = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
const XDG_DATA = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
const XDG_STATE = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
const INSTALL_DIR = path.join(XDG_DATA, "strata", "install");          // model run configs written by Strata setup
const PROFILES_DIR = path.join(XDG_CONFIG, "strata", "profiles");      // saved profiles (what `runtime` commands accept)
const RUNTIME_DIR = path.join(XDG_STATE, "strata", "runtime");         // managed-instance state files
const CONTROL_ROOT = path.join(XDG_DATA, "strata", "components", "control");
const START_WAIT_MS = 30 * 60 * 1000;   // cap on waiting for a cold model load

function log(msg) { console.log(`strata-bridge: ${msg}`); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** Newest installed Strata control component: { python, cli } or null. */
function resolveStrataCli() {
  let dirs;
  try { dirs = readdirSync(CONTROL_ROOT); } catch { return null; }
  const versions = dirs
    .filter((d) => /^\d+\.\d+\.\d+/.test(d))
    .sort((a, b) => {
      const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
      for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
      return 0;
    });
  for (const v of versions.slice().reverse()) {
    const base = path.join(CONTROL_ROOT, v);
    const cli = path.join(base, "strata.py");
    if (!fs.existsSync(cli)) continue;
    let py = null;
    try {
      const pyDir = path.join(base, "python", "bin");
      const found = readdirSync(pyDir).filter((f) => /^python3(\.\d+)?$/.test(f)).sort();
      if (found.length) {
        const cand = path.join(pyDir, found[found.length - 1]);
        if (fs.existsSync(cand)) py = cand;
      }
    } catch { /* no bundled python: fall back to PATH below */ }
    return { python: py || "python3", cli };
  }
  return null;
}

/** Profile name: explicit env, else the unique installed model run config's model_name. */
function resolveProfile() {
  if (process.env.STRATA_BRIDGE_PROFILE) return process.env.STRATA_BRIDGE_PROFILE;
  let files;
  try { files = readdirSync(INSTALL_DIR).filter((f) => f.startsWith("strata-") && f.endsWith(".json")); } catch { return null; }
  const names = new Set();
  for (const f of files) {
    try { names.add(String(JSON.parse(fs.readFileSync(path.join(INSTALL_DIR, f), "utf8")).model_name || "")); } catch { /* skip */ }
  }
  names.delete("");
  if (names.size !== 1) {
    if (names.size > 1) log(`autostart: several installed models (${[...names].join(", ")}); set STRATA_BRIDGE_PROFILE`);
    return null;
  }
  return [...names][0];
}

function findInstallConfig(profile) {
  let files;
  try { files = readdirSync(INSTALL_DIR).filter((f) => f.endsWith(".json")); } catch { return null; }
  for (const f of files) {
    const p = path.join(INSTALL_DIR, f);
    try { if (JSON.parse(fs.readFileSync(p, "utf8")).model_name === profile) return p; } catch { /* skip */ }
  }
  return null;
}

/** True when a managed runtime instance for this profile has a live owner host. */
function runtimeHostAlive(profile) {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(RUNTIME_DIR, `${profile}.json`), "utf8"));
    if (!st.host_pid) return false;
    process.kill(st.host_pid, 0);
    return true;
  } catch { return false; }
}

/** GET /health; true once the model reports loaded. */
function probeHealthy(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/health", timeout: 3000 }, (res) => {
      let body = "";
      res.on("data", (d) => { body += d; });
      res.on("end", () => {
        try { const j = JSON.parse(body); resolve(!!j && (j.loaded === true || (j.status === "ok" && !!j.model))); }
        catch { resolve(false); }
      });
    });
    req.on("timeout", () => { req.destroy(); resolve(false); });
    req.on("error", () => resolve(false));
  });
}

function runCli(python, cli, args) {
  return new Promise((resolve) => {
    const child = spawn(python, [cli, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", errOut = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { errOut += d; });
    child.on("error", (e) => resolve({ code: -1, out, err: errOut + String(e.message || e) }));
    child.on("close", (code) => resolve({ code: code ?? -1, out, err: errOut }));
  });
}

/** Compact failure reason from `runtime start` (its JSON stdout carries the state). */
function describeStartFailure(out, errOut) {
  const trimmed = out.trim();
  const candidates = trimmed ? [trimmed, ...trimmed.split("\n").reverse()] : [];
  for (const text of candidates) {
    try {
      const j = JSON.parse(text);
      if (j && typeof j === "object") {
        const why = [j.state, j.reason, j.detail, j.error]
          .filter((v) => typeof v === "string" && v).join(": ");
        if (why) return ` — ${why.slice(0, 300)}`;
      }
    } catch { /* not this line's JSON; keep looking */ }
  }
  const extra = errOut.trim() || trimmed;
  return extra ? `: ${extra.slice(0, 300)}` : "";
}

const LAUNCH_ATTEMPTS = 3;             // a launch can be raced (app restart, ...)
const ATTEMPT_WAIT_MS = 4 * 60 * 1000; // one attempt's patience before re-checking

let autostartPromise = null;

/** Single-flight: start the model if nothing is running, wait for readiness. */
function ensureBackend() {
  const found = resolveBackend();
  if (found && found.port) return Promise.resolve(found);
  if (!AUTOSTART) return Promise.resolve(null);
  if (!autostartPromise) {
    const profile = resolveProfile();
    if (!profile) return Promise.resolve(null);
    autostartPromise = autostart(profile).finally(() => { autostartPromise = null; });
  }
  return autostartPromise;
}

async function autostart(profile) {
  const cli = resolveStrataCli();
  if (!cli) { log(`autostart: no Strata control component under ${CONTROL_ROOT}`); return null; }

  // Saved profiles live in ~/.config/strata/profiles; create one from the
  // installed run config the first time (this is what `runtime start` needs).
  if (!fs.existsSync(path.join(PROFILES_DIR, `${profile}.json`))) {
    const runCfg = findInstallConfig(profile);
    if (!runCfg) { log(`autostart: no installed run config for "${profile}"`); return null; }
    const r = await runCli(cli.python, cli.cli, ["profile", "create", profile, "--from-config", runCfg]);
    if (r.code !== 0) { log(`autostart: profile create failed: ${(r.err || r.out).trim()}`); return null; }
    log(`autostart: saved profile "${profile}" from ${runCfg}`);
  }

  const deadline = Date.now() + START_WAIT_MS;

  /** Poll every 3 s (up to capMs) until a healthy server appears. */
  const waitForHealthy = async (capMs) => {
    const until = Math.min(deadline, Date.now() + capMs);
    while (Date.now() < until) {
      await sleep(3000);
      const b = resolveBackend(true);
      if (b && b.port && (await probeHealthy(b.port))) return b;
    }
    return null;
  };

  // A single launch can be raced by things outside the bridge (e.g. the
  // Strata app restarting and reclaiming the model), so retry a few times
  // before giving up — the waiting request just waits longer.
  let attempt = 0;
  while (Date.now() < deadline) {
    if (runtimeHostAlive(profile)) {
      // An owner host is starting or running (Strata app, or an earlier
      // attempt whose CLI already exited) — wait for it, don't duplicate it.
      log(`autostart: instance "${profile}" already starting or running; waiting for it`);
      const b = await waitForHealthy(ATTEMPT_WAIT_MS);
      if (b) { log(`autostart: model ready on port ${b.port}`); return b; }
      continue;  // owner gone without a server: re-evaluate (may launch)
    }
    if (attempt >= LAUNCH_ATTEMPTS) break;
    attempt++;

    let spawnErr = "", startDone = false, startCode = -1, out = "", errOut = "";
    // `runtime start` spawns a detached owner host (survives this bridge);
    // the CLI itself exits once the model reports ready (or on failure).
    const child = spawn(cli.python, [cli.cli, "runtime", "start", "--profile", profile,
      "--wait", String(Math.floor(START_WAIT_MS / 1000) - 60), "--output", "json"],
      { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { errOut += d; });
    child.on("error", (e) => { spawnErr = String(e.message || e); startDone = true; });
    child.on("close", (code) => {
      startDone = true; startCode = code ?? -1;
      if (startCode !== 0) {
        const why = describeStartFailure(out, errOut);
        log(`autostart: runtime start exited ${startCode}${why}`);
        if (/probe_http_/.test(why)) {
          log('autostart: hint: the readiness probe got an unexpected HTTP reply — something else is likely answering on the model\'s port (e.g. a database). Check the port; if it collides, set a "port" override in the Strata profile.');
        }
      } else log("autostart: runtime start reports the model ready");
    });
    log(`autostart: starting model "${profile}" (attempt ${attempt}/${LAUNCH_ATTEMPTS}; the first load may take a few minutes)`);

    // Wait for this attempt to bear fruit: a server coming up ends it; a
    // failed CLI with nothing up moves on to the next attempt.
    const attemptDeadline = Math.min(deadline, Date.now() + ATTEMPT_WAIT_MS);
    while (Date.now() < attemptDeadline) {
      await sleep(3000);
      const b = resolveBackend(true);
      if (b && b.port && (await probeHealthy(b.port))) {
        log(`autostart: model ready on port ${b.port}`);
        return b;
      }
      if (spawnErr) { log(`autostart: failed to launch: ${spawnErr}`); return null; }
      if (startDone && startCode !== 0 && !b) break;
    }
    await sleep(5000);  // brief pause before re-evaluating
  }
  log("autostart: timed out waiting for the model to load");
  return null;
}

function sendError(res, status, message, type = "server_error") {
  if (res.headersSent) { try { res.end(); } catch {} return; }
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { message, type } }));
}

const server = http.createServer((req, res) => {
  // A client that vanishes mid-request (harness timeout, Ctrl-C, cancelled
  // SSE stream) makes writes to `res` fail; without this listener the
  // ECONNRESET/EPIPE becomes an uncaught exception and kills the bridge —
  // taking every other in-flight request down with it.
  res.on("error", () => {});

  ensureBackend().then((backend) => {
    if (!backend || !backend.port) {
      sendError(res, 503,
        AUTOSTART
          ? "strata-bridge: could not start the Strata model server. Check 'journalctl --user -u strata-bridge' and 'strata doctor'."
          : "strata-bridge: no Strata model server is running. Open the Strata app and load the model, then retry.",
        "service_unavailable");
      return;
    }

    // Buffer the request body so a stale-key 401 can be retried once.
    const chunks = [];
    let size = 0, tooBig = false;
    req.on("data", (c) => {
      if (tooBig) return; // oversized: keep draining the body, discard it
      size += c.length;
      if (size > MAX_BODY_BYTES) { tooBig = true; return; }
      chunks.push(c);
    });
    req.on("error", () => {});
    req.on("end", () => {
      if (tooBig) { sendError(res, 413, "strata-bridge: request body too large"); return; }
      forward(backend, req, res, Buffer.concat(chunks), false);
    });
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
  // The buffered body goes out with the recomputed content-length as its only
  // framing. A chunked client's transfer-encoding header would otherwise ride
  // along and Node would re-frame the body as chunked — sending both headers,
  // invalid per RFC 9112 §6.1. Strata tolerates that (TE wins there), but a
  // stricter backend would 400 it; CL-only framing is clean for anyone.
  delete headers["transfer-encoding"];

  const upstream = http.request(
    { host: "127.0.0.1", port: backend.port, path: req.url, method: req.method, headers },
    (ures) => {
      // Stale key (e.g. Strata restarted within the cache window): re-resolve once.
      if (ures.statusCode === 401 && !isRetry) {
        ures.resume(); // drain
        const fresh = resolveBackend(true);
        if (fresh && fresh.port) { forward(fresh, req, res, body, true); return; }
      }
      // Client already gone when the reply lands: tear the upstream request
      // down instead of streaming into a dead socket.
      if (res.writableFinished || res.destroyed) { ures.destroy(); return; }
      // ...and if it vanishes mid-stream, stop pulling from Strata so its
      // server thread isn't left blocked writing to a socket nobody reads.
      res.on("close", () => { try { ures.destroy(); } catch {} });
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

// An unhandled 'error' here (e.g. the port got taken between boots) would
// crash with a raw stack trace, and systemd's start limit would then park
// the unit in start-limit-hit with no readable reason. Log, then exit.
server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `strata-bridge: cannot listen on port ${LISTEN_PORT} — it is already in use. ` +
      `Find the holder with 'ss -tlnp | grep ${LISTEN_PORT}', free it, ` +
      `or re-run install.sh with --port <other>.`,
    );
  } else {
    console.error(`strata-bridge: server error: ${err.message}`);
  }
  process.exit(1);
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(`strata-bridge listening on http://${LISTEN_HOST}:${LISTEN_PORT} (resolves live Strata key/port per request${AUTOSTART ? "; autostart: first request starts the model if none is loaded" : ""})`);
});