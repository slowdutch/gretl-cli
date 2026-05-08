#!/usr/bin/env node
/**
 * Gretl standalone daemon — runs the local HTTP API on 127.0.0.1:27892.
 * Persists state in ~/.gretl/config.json — same file and format as the desktop app.
 * Spawned by `gr daemon start` and runs detached in the background.
 */

import http from "http";
import fs from "fs";
import path from "path";
import os from "os";
import { spawn, ChildProcess } from "child_process";

const PORT = 27892;
const HOST = "127.0.0.1";
const DIR = path.join(os.homedir(), ".gretl");
const CONFIG_FILE = path.join(DIR, "config.json");
const LOG_FILE = path.join(DIR, "daemon.log");
const PID_FILE = path.join(DIR, "daemon.pid");

// ── Config (same schema as the desktop app) ───────────────────────────────────

interface Config {
  watched: number[];
  names: Record<string, string>;
  commands: Record<string, string>;
  cwds: Record<string, string>;
  groups: Record<string, string>;
  links: Record<string, number[]>;
  refresh_interval: number;
  theme: string;
  alert_on_drop: boolean;
}

function defaultConfig(): Config {
  return {
    watched: [],
    names: {},
    commands: {},
    cwds: {},
    groups: {},
    links: {},
    refresh_interval: 3,
    theme: "dark",
    alert_on_drop: true,
  };
}

function loadConfig(): Config {
  fs.mkdirSync(DIR, { recursive: true });
  if (!fs.existsSync(CONFIG_FILE)) return defaultConfig();
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    // Guard: file must be a plain object, not an array or primitive
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaultConfig();
    return { ...defaultConfig(), ...raw };
  } catch { return defaultConfig(); }
}

function saveConfig(cfg: Config) {
  fs.mkdirSync(DIR, { recursive: true });
  // Atomic write: write to temp file then rename so a crash mid-write never corrupts the config
  const tmp = CONFIG_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  fs.renameSync(tmp, CONFIG_FILE);
}

// ── Runtime process tracking (not persisted) ──────────────────────────────────

const procs: Map<number, ChildProcess> = new Map();
const pids: Map<number, number> = new Map();

// ── Live port scanning via lsof (same approach as the desktop app) ────────────

interface LivePort { port: number; pid: number; process: string; }

function scanLivePorts(): Promise<Map<number, LivePort>> {
  return new Promise((resolve) => {
    const result = new Map<number, LivePort>();
    const child = spawn("lsof", ["-iTCP", "-sTCP:LISTEN", "-n", "-P"], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    const timer = setTimeout(() => { child.kill(); resolve(result); }, 3000);
    child.stdout?.on("data", (d: Buffer) => out += d.toString());
    child.on("close", () => {
      clearTimeout(timer);
      for (const line of out.split("\n").slice(1)) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 9) continue;
        const processName = cols[0];
        const pid = parseInt(cols[1], 10);
        const addr = cols[8];
        const match = addr.match(/:(\d+)$/);
        if (!match || isNaN(pid)) continue;
        const port = parseInt(match[1], 10);
        if (!result.has(port)) result.set(port, { port, pid, process: processName });
      }
      resolve(result);
    });
    child.on("error", () => { clearTimeout(timer); resolve(result); });
  });
}

// ── Build HTTP response shape (mirrors app's PortInfo) ────────────────────────

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function buildPortInfo(port: number, cfg: Config, live: Map<number, LivePort>) {
  const key = String(port);
  // A port is active if: we spawned it, OR lsof sees it live
  const managed = procs.has(port) || (pids.has(port) && isAlive(pids.get(port)!));
  const liveInfo = live.get(port);
  const active = managed || !!liveInfo;
  if (!active && pids.has(port)) pids.delete(port);

  const pid = managed ? (pids.get(port) ?? null) : (liveInfo?.pid ?? null);
  const processName = managed ? (cfg.commands[key] ?? null) : (liveInfo?.process ?? null);

  return {
    port,
    name: cfg.names[key] ?? `port-${port}`,
    active,
    pid: active ? pid : null,
    process: active ? processName : null,
    has_command: !!cfg.commands[key],
    has_cwd: !!cfg.cwds[key],
    group: cfg.groups[key] ?? null,
    is_docker: false,
    links: cfg.links[key] ?? [],
  };
}

// ── HTTP helpers ──────────────────────────────────────────────────────────────

function json(res: http.ServerResponse, status: number, body: unknown) {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(data);
}

function readBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => raw += c);
    req.on("end", () => { try { resolve(JSON.parse(raw)); } catch { resolve({}); } });
  });
}

// ── Route handlers ────────────────────────────────────────────────────────────

async function handlePorts(req: http.IncomingMessage, res: http.ServerResponse, parts: string[]) {
  const cfg = loadConfig();

  // GET /ports — live scan so status reflects reality
  if (req.method === "GET" && parts.length === 1) {
    const live = await scanLivePorts();
    return json(res, 200, cfg.watched.map((p) => buildPortInfo(p, cfg, live)));
  }

  // POST /ports — add/update
  if (req.method === "POST" && parts.length === 1) {
    readBody(req).then(async (body: any) => {
      const c = loadConfig();
      const key = String(body.port);
      if (!c.watched.includes(body.port)) c.watched.push(body.port);
      if (body.name  != null) c.names[key]    = body.name;
      if (body.cmd   != null) c.commands[key] = body.cmd;
      if (body.cwd   != null) c.cwds[key]     = body.cwd;
      if (body.group != null) c.groups[key]   = body.group;
      if (body.links != null) c.links[key]    = body.links;
      saveConfig(c);
      const live = await scanLivePorts();
      json(res, 200, buildPortInfo(body.port, c, live));
    });
    return;
  }

  const portNum = parseInt(parts[1], 10);
  if (isNaN(portNum)) return json(res, 400, { error: "Invalid port" });
  const key = String(portNum);

  // GET /ports/:port
  if (req.method === "GET" && parts.length === 2) {
    if (!cfg.watched.includes(portNum)) return json(res, 404, { error: "Not found" });
    const live = await scanLivePorts();
    return json(res, 200, buildPortInfo(portNum, cfg, live));
  }

  // DELETE /ports/:port
  if (req.method === "DELETE" && parts.length === 2) {
    if (!cfg.watched.includes(portNum)) return json(res, 404, { error: "Not found" });
    const c = loadConfig();
    c.watched = c.watched.filter((p) => p !== portNum);
    delete c.names[key]; delete c.commands[key];
    delete c.cwds[key];  delete c.groups[key]; delete c.links[key];
    saveConfig(c);
    return json(res, 200, { ok: true });
  }

  // POST /ports/:port/start
  if (req.method === "POST" && parts[2] === "start") {
    if (!cfg.watched.includes(portNum)) return json(res, 404, { error: "Not found" });
    if (procs.has(portNum)) return json(res, 200, { ok: true, message: "Already running" });
    const cmd = cfg.commands[key];
    if (!cmd) return json(res, 400, { error: "No command configured for this service" });

    const child = spawn(cmd, {
      shell: true,
      cwd: cfg.cwds[key] ?? process.cwd(),
      detached: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const logStream = fs.createWriteStream(path.join(DIR, `${portNum}.log`), { flags: "a" });
    child.stdout?.pipe(logStream);
    child.stderr?.pipe(logStream);
    child.on("exit", () => { procs.delete(portNum); pids.delete(portNum); });

    if (child.pid) pids.set(portNum, child.pid);
    procs.set(portNum, child);
    return json(res, 200, { ok: true, pid: child.pid });
  }

  // POST /ports/:port/stop
  if (req.method === "POST" && parts[2] === "stop") {
    if (!cfg.watched.includes(portNum)) return json(res, 404, { error: "Not found" });
    const child = procs.get(portNum);
    if (child) { try { child.kill("SIGTERM"); } catch {} procs.delete(portNum); }
    const pid = pids.get(portNum);
    if (pid) { try { process.kill(pid, "SIGTERM"); } catch {} pids.delete(portNum); }
    return json(res, 200, { ok: true });
  }

  // GET /ports/:port/logs
  if (req.method === "GET" && parts[2] === "logs") {
    if (!cfg.watched.includes(portNum)) return json(res, 404, { error: "Not found" });
    const logPath = path.join(DIR, `${portNum}.log`);
    if (!fs.existsSync(logPath)) return json(res, 200, { lines: [] });
    const lines = fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean).slice(-200);
    return json(res, 200, { lines });
  }

  json(res, 404, { error: "Not found" });
}

// ── Server ────────────────────────────────────────────────────────────────────

const server = http.createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,DELETE", "Access-Control-Allow-Headers": "Content-Type" });
    return res.end();
  }

  const url = new URL(req.url ?? "/", `http://${HOST}`);
  const parts = url.pathname.replace(/^\//, "").split("/");

  if (parts[0] === "ports") return handlePorts(req, res, parts);
  if (parts[0] === "health" && req.method === "GET") return json(res, 200, { ok: true, version: "1.0.4" });

  json(res, 404, { error: "Not found" });
});

server.listen(PORT, HOST, () => {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(PID_FILE, String(process.pid));
  fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] Gretl daemon started on ${HOST}:${PORT} (pid ${process.pid})\n`);
  if (process.send) process.send("ready");
});

process.on("SIGTERM", () => { server.close(); process.exit(0); });
process.on("SIGINT",  () => { server.close(); process.exit(0); });
