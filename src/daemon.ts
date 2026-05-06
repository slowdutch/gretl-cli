#!/usr/bin/env node
/**
 * Gretl standalone daemon — runs the local HTTP API on 127.0.0.1:27892.
 * Persists state in ~/.gretl/config.json.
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

// ── State ─────────────────────────────────────────────────────────────────────

interface ServiceEntry {
  port: number;
  name: string;
  cmd?: string;
  cwd?: string;
  env?: Record<string, string>;
  group?: string;
  active: boolean;
  pid: number | null;
  process: string | null;
  has_command: boolean;
  is_docker: boolean;
  links: number[];
}

function loadConfig(): ServiceEntry[] {
  if (!fs.existsSync(CONFIG_FILE)) return [];
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")); }
  catch { return []; }
}

function saveConfig(entries: ServiceEntry[]) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(entries, null, 2));
}

let services: ServiceEntry[] = loadConfig();
const procs: Map<number, ChildProcess> = new Map();

function sync() {
  // Mark services as inactive if their PID is gone
  for (const svc of services) {
    if (svc.active && svc.pid) {
      try { process.kill(svc.pid, 0); }
      catch { svc.active = false; svc.pid = null; }
    }
  }
  saveConfig(services);
}

// ── HTTP helpers ──────────────────────────────────────────────────────────────

function json(res: http.ServerResponse, status: number, body: unknown) {
  const data = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(data);
}

function readBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => raw += c);
    req.on("end", () => { try { resolve(JSON.parse(raw)); } catch { resolve({}); } });
  });
}

// ── Route handlers ────────────────────────────────────────────────────────────

function handlePorts(req: http.IncomingMessage, res: http.ServerResponse, parts: string[]) {
  sync();

  // GET /ports
  if (req.method === "GET" && parts.length === 1) {
    return json(res, 200, services);
  }

  // POST /ports  — add/update
  if (req.method === "POST" && parts.length === 1) {
    readBody(req).then((body: any) => {
      const existing = services.findIndex((s) => s.port === body.port);
      const entry: ServiceEntry = {
        port: body.port,
        name: body.name ?? `port-${body.port}`,
        cmd: body.cmd,
        cwd: body.cwd,
        env: body.env,
        group: body.group ?? null,
        active: false,
        pid: null,
        process: null,
        has_command: !!body.cmd,
        is_docker: false,
        links: body.links ?? [],
      };
      if (existing >= 0) services[existing] = { ...services[existing], ...entry };
      else services.push(entry);
      saveConfig(services);
      json(res, 200, entry);
    });
    return;
  }

  const portNum = parseInt(parts[1], 10);
  const svc = services.find((s) => s.port === portNum);

  // GET /ports/:port — single lookup
  if (req.method === "GET" && parts.length === 2) {
    if (!svc) return json(res, 404, { error: "Not found" });
    return json(res, 200, svc);
  }

  // DELETE /ports/:port
  if (req.method === "DELETE" && parts.length === 2) {
    if (!svc) return json(res, 404, { error: "Not found" });
    services = services.filter((s) => s.port !== portNum);
    saveConfig(services);
    return json(res, 200, { ok: true });
  }

  // POST /ports/:port/start
  if (req.method === "POST" && parts[2] === "start") {
    if (!svc) return json(res, 404, { error: "Not found" });
    if (svc.active) return json(res, 200, { ok: true, message: "Already running" });
    if (!svc.cmd) return json(res, 400, { error: "No command configured for this service" });

    const child = spawn(svc.cmd, {
      shell: true,
      cwd: svc.cwd ?? process.cwd(),
      env: { ...process.env, ...(svc.env ?? {}) },
      detached: false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const log = fs.createWriteStream(path.join(DIR, `${svc.name}.log`), { flags: "a" });
    child.stdout?.pipe(log);
    child.stderr?.pipe(log);

    child.on("exit", () => {
      svc.active = false;
      svc.pid = null;
      procs.delete(portNum);
      saveConfig(services);
    });

    svc.active = true;
    svc.pid = child.pid ?? null;
    svc.process = svc.cmd;
    procs.set(portNum, child);
    saveConfig(services);
    return json(res, 200, { ok: true, pid: svc.pid });
  }

  // POST /ports/:port/stop
  if (req.method === "POST" && parts[2] === "stop") {
    if (!svc) return json(res, 404, { error: "Not found" });
    const child = procs.get(portNum);
    if (child) { try { child.kill("SIGTERM"); } catch {} procs.delete(portNum); }
    else if (svc.pid) { try { process.kill(svc.pid, "SIGTERM"); } catch {} }
    svc.active = false;
    svc.pid = null;
    saveConfig(services);
    return json(res, 200, { ok: true });
  }

  // GET /ports/:port/logs
  if (req.method === "GET" && parts[2] === "logs") {
    if (!svc) return json(res, 404, { error: "Not found" });
    const logPath = path.join(DIR, `${svc.name}.log`);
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
  if (parts[0] === "health" && req.method === "GET") return json(res, 200, { ok: true, version: "1.0.0" });

  json(res, 404, { error: "Not found" });
});

server.listen(PORT, HOST, () => {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(PID_FILE, String(process.pid));
  fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] Gretl daemon started on ${HOST}:${PORT} (pid ${process.pid})\n`);
  // Signal to parent that we're ready
  if (process.send) process.send("ready");
});

process.on("SIGTERM", () => { server.close(); process.exit(0); });
process.on("SIGINT", () => { server.close(); process.exit(0); });
