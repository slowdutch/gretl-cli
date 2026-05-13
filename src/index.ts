#!/usr/bin/env node

import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";
import { runMcpServer } from "./mcp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const BASE = "http://127.0.0.1:27892";
const GRETL_DIR = path.join(os.homedir(), ".gretl");
const PID_FILE = path.join(GRETL_DIR, "daemon.pid");
const LOG_FILE = path.join(GRETL_DIR, "daemon.log");

// ── Daemon management ─────────────────────────────────────────────────────────

function daemonPid(): number | null {
  try {
    const pid = parseInt(fs.readFileSync(PID_FILE, "utf8").trim(), 10);
    process.kill(pid, 0); // throws if not running
    return pid;
  } catch { return null; }
}

function cmdDaemonStart() {
  if (daemonPid()) { console.log("Gretl daemon is already running."); return; }
  const daemonScript = path.join(__dirname, "daemon.js");
  if (!fs.existsSync(daemonScript)) {
    console.error("Daemon binary not found. Please reinstall @gretl/cli.");
    process.exit(1);
  }
  const child = spawn(process.execPath, [daemonScript], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
  });
  child.unref();
  // Poll /health until the HTTP server is actually accepting connections
  let attempts = 0;
  const wait = setInterval(() => {
    attempts++;
    fetch(`${BASE}/health`).then(r => {
      if (r.ok) {
        clearInterval(wait);
        const pid = daemonPid();
        console.log(`Gretl daemon started (pid ${pid})`);
        console.log(`Listening on 127.0.0.1:27892 · logs: ${LOG_FILE}`);
      }
    }).catch(() => {
      if (attempts > 25) {
        clearInterval(wait);
        console.error("Daemon did not start in time. Check logs: " + LOG_FILE);
        process.exit(1);
      }
    });
  }, 200);
}

function cmdDaemonStop() {
  const pid = daemonPid();
  if (!pid) { console.log("Gretl daemon is not running."); return; }
  try {
    process.kill(pid, "SIGTERM");
    fs.rmSync(PID_FILE, { force: true });
    console.log("Gretl daemon stopped.");
  } catch (e) {
    console.error("Failed to stop daemon:", e);
    process.exit(1);
  }
}

function cmdDaemonStatus() {
  const pid = daemonPid();
  if (pid) {
    console.log(`Gretl daemon running (pid ${pid}) · 127.0.0.1:27892`);
  } else {
    console.log("Gretl daemon is not running. Start it with: gr daemon start");
  }
}

interface PortInfo {
  port: number;
  name: string;
  active: boolean;
  pid: number | null;
  process: string | null;
  has_command: boolean;
  group: string | null;
  is_docker: boolean;
  links: number[];
}

async function ensureDaemon(): Promise<void> {
  try {
    const r = await fetch(`${BASE}/health`);
    if (r.ok) return;
  } catch { /* not running */ }

  // Auto-start daemon
  const daemonScript = path.join(__dirname, "daemon.js");
  if (!fs.existsSync(daemonScript)) {
    console.error("Daemon not found. Please reinstall @gretl/cli.");
    process.exit(1);
  }
  fs.mkdirSync(GRETL_DIR, { recursive: true });
  const log = fs.openSync(LOG_FILE, "a");
  const child = spawn(process.execPath, [daemonScript], {
    detached: true,
    stdio: ["ignore", log, log],
  });
  child.unref();

  // Wait up to 5s for it to come up
  for (let i = 0; i < 25; i++) {
    await new Promise(r => setTimeout(r, 200));
    try { const r = await fetch(`${BASE}/health`); if (r.ok) return; } catch { /* keep waiting */ }
  }
  console.error("Daemon did not start. Check logs: " + LOG_FILE);
  process.exit(1);
}

async function fetchPorts(): Promise<PortInfo[]> {
  await ensureDaemon();
  try {
    const res = await fetch(`${BASE}/ports`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json() as Promise<PortInfo[]>;
  } catch {
    console.error("Cannot connect to Gretl daemon. Check logs: " + LOG_FILE);
    process.exit(1);
  }
}

// Resolve a query (port number OR name substring) to a list of matching ports
function resolve(ports: PortInfo[], query: string): PortInfo[] {
  const asNum = parseInt(query, 10);
  if (!isNaN(asNum)) {
    const exact = ports.filter((p) => p.port === asNum);
    if (exact.length) return exact;
  }
  const q = query.toLowerCase();
  return ports.filter((p) => p.name.toLowerCase().includes(q));
}

// Resolve by group name (case-insensitive)
function resolveGroup(ports: PortInfo[], group: string): PortInfo[] {
  const q = group.toLowerCase();
  return ports.filter((p) => p.group?.toLowerCase() === q);
}

function statusBadge(p: PortInfo) {
  return p.active ? "\x1b[32m● Running\x1b[0m" : "\x1b[90m○ Stopped\x1b[0m";
}

function pad(s: string, n: number) {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

async function apiPost(path: string) {
  await ensureDaemon();
  const res = await fetch(`${BASE}${path}`, { method: "POST" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
  return body;
}

// ── Commands ──────────────────────────────────────────────────────────────────

async function cmdList(filter?: string) {
  const ports = await fetchPorts();
  const list = filter ? resolve(ports, filter) : ports;

  if (!list.length) {
    console.log(filter ? `No ports matching "${filter}"` : "No ports monitored.");
    return;
  }

  // Group by group name
  const groups = new Map<string, PortInfo[]>();
  for (const p of list) {
    const g = p.group ?? "Ungrouped";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(p);
  }

  const sorted = [...groups.keys()].sort((a, b) => {
    if (a === "Ungrouped") return 1;
    if (b === "Ungrouped") return -1;
    return a.localeCompare(b);
  });

  // Column widths
  const COL_STATUS = 10;
  const COL_PORT   = 7;
  const COL_NAME   = Math.min(36, Math.max(16, ...list.map(p => p.name.length + 2)));
  const COL_PID    = 9;
  const COL_PROC   = 16;

  const dim    = (s: string) => `\x1b[90m${s}\x1b[0m`;
  const bold   = (s: string) => `\x1b[1m${s}\x1b[0m`;
  const header = [
    pad("STATUS",  COL_STATUS),
    pad("PORT",    COL_PORT),
    pad("SERVICE", COL_NAME),
    pad("PID",     COL_PID),
    "PROCESS",
  ].join("  ");

  const divider = "─".repeat(COL_STATUS + COL_PORT + COL_NAME + COL_PID + COL_PROC + 8);

  console.log();
  console.log(dim(header));
  console.log(dim(divider));

  for (const group of sorted) {
    const members = groups.get(group)!;
    const running = members.filter(p => p.active).length;
    console.log(`\n${bold(group.toUpperCase())}  ${dim(`${running} running / ${members.length} total`)}`);

    for (const p of members) {
      const status  = p.active ? "\x1b[32m● running\x1b[0m " : "\x1b[33m○ stopped\x1b[0m";
      const portCol = p.active ? `\x1b[34m${pad(String(p.port), COL_PORT)}\x1b[0m` : `\x1b[33m${pad(String(p.port), COL_PORT)}\x1b[0m`;
      const docker  = p.is_docker ? " 🐳" : "";
      const name    = p.active ? pad(p.name + docker, COL_NAME) : `\x1b[33m${pad(p.name + docker, COL_NAME)}\x1b[0m`;
      const pid     = p.pid    ? dim(pad(String(p.pid), COL_PID)) : dim(pad("—", COL_PID));
      const proc    = p.process ? dim(p.process) : dim("—");
      console.log(`${status}  ${portCol}  ${name}  ${pid}  ${proc}`);
    }
  }

  const totalRunning = list.filter(p => p.active).length;
  console.log();
  console.log(dim(divider));
  console.log(dim(`${list.length} ports · `) + `\x1b[32m${totalRunning} running\x1b[0m` + dim(` · ${list.length - totalRunning} stopped · ${sorted.length} groups`));
  console.log();
}

async function cmdStart(query: string) {
  const ports = await fetchPorts();
  const matches = resolve(ports, query);

  if (!matches.length) {
    console.error(`No port found matching "${query}"`);
    process.exit(1);
  }

  // If multiple matches, start all of them (e.g. "gr start jobs" starts dashboard + server)
  for (const p of matches) {
    if (p.active) {
      console.log(`\x1b[33m⚡ ${p.name} :${p.port} is already running\x1b[0m`);
      continue;
    }
    if (!p.has_command) {
      console.log(`\x1b[31m✗ ${p.name} :${p.port} has no start command configured\x1b[0m`);
      continue;
    }
    try {
      await apiPost(`/ports/${p.port}/start`);
      console.log(`\x1b[32m▶ Starting ${p.name} :${p.port}\x1b[0m`);
    } catch (e) {
      console.error(`\x1b[31m✗ ${p.name} :${p.port} — ${e}\x1b[0m`);
    }
  }
}

async function cmdStop(query: string) {
  const ports = await fetchPorts();
  const matches = resolve(ports, query);

  if (!matches.length) {
    console.error(`No port found matching "${query}"`);
    process.exit(1);
  }

  for (const p of matches) {
    if (!p.active) {
      console.log(`\x1b[33m○ ${p.name} :${p.port} is already stopped\x1b[0m`);
      continue;
    }
    try {
      await apiPost(`/ports/${p.port}/stop`);
      console.log(`\x1b[31m■ Stopped ${p.name} :${p.port}\x1b[0m`);
    } catch (e) {
      console.error(`\x1b[31m✗ ${p.name} :${p.port} — ${e}\x1b[0m`);
    }
  }
}

async function cmdStatus(query: string) {
  const ports = await fetchPorts();
  const matches = resolve(ports, query);

  if (!matches.length) {
    console.error(`No port found matching "${query}"`);
    process.exit(1);
  }

  for (const p of matches) {
    const pid = p.pid ? ` (pid ${p.pid})` : "";
    console.log(`${statusBadge(p)}  ${p.name} :${p.port}${pid}`);
  }
}

async function cmdLink(dir?: string) {
  const path = dir ? require("path").resolve(dir) : process.cwd();
  const fs = await import("fs");
  const tomlPath = require("path").join(path, "gr.toml");
  if (!fs.existsSync(tomlPath)) {
    console.log(`\x1b[33m⚠ No gr.toml found in ${path}\x1b[0m`);
    console.log(`  Create one first, or run \`gr export\` in Gretl Settings.`);
    process.exit(1);
  }
  const res = await fetch(`${BASE}/projects/link`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  }).catch(() => null);

  // Fallback: write directly to the registry file (works even without HTTP endpoint)
  if (!res?.ok) {
    const os = await import("os");
    const registryPath = require("path").join(os.homedir(), ".gretl_projects");
    let existing: string[] = [];
    if (fs.existsSync(registryPath)) {
      existing = fs.readFileSync(registryPath, "utf8").split("\n").filter(Boolean);
    }
    if (!existing.includes(path)) {
      existing.push(path);
      fs.writeFileSync(registryPath, existing.join("\n"));
    }
  }
  console.log(`\x1b[32m✓ Linked ${path}\x1b[0m`);
  console.log(`  Gretl will load gr.toml from this project on next startup.`);
}

async function cmdUnlink(dir?: string) {
  const path = dir ? require("path").resolve(dir) : process.cwd();
  const os = await import("os");
  const fs = await import("fs");
  const registryPath = require("path").join(os.homedir(), ".gretl_projects");
  if (!fs.existsSync(registryPath)) { console.log("No linked projects."); return; }
  const existing = fs.readFileSync(registryPath, "utf8").split("\n").filter(Boolean);
  const updated = existing.filter((p) => p !== path);
  fs.writeFileSync(registryPath, updated.join("\n"));
  console.log(`\x1b[31m✗ Unlinked ${path}\x1b[0m`);
}

async function cmdScan() {
  const os = await import("os");
  const fs = await import("fs");
  const path = await import("path");
  const home = os.homedir();
  const commonDirs = ["Desktop", "Projects", "projects", "Code", "code", "Dev", "dev", "Work", "work", "src", "repos", "Repos"];
  const found: string[] = [];

  for (const d of commonDirs) {
    const base = path.join(home, d);
    if (!fs.existsSync(base)) continue;
    // Check root
    if (fs.existsSync(path.join(base, "gr.toml"))) found.push(base);
    // Check one level deep
    try {
      for (const entry of fs.readdirSync(base)) {
        const sub = path.join(base, entry);
        if (fs.statSync(sub).isDirectory() && fs.existsSync(path.join(sub, "gr.toml"))) {
          found.push(sub);
        }
      }
    } catch { }
  }

  if (!found.length) { console.log("No gr.toml files found in common directories."); return; }

  // Load registry
  const registryPath = path.join(home, ".gretl_projects");
  const linked = fs.existsSync(registryPath)
    ? fs.readFileSync(registryPath, "utf8").split("\n").filter(Boolean)
    : [];

  console.log(`\nFound ${found.length} project${found.length !== 1 ? "s" : ""} with gr.toml:\n`);
  for (const p of found) {
    const isLinked = linked.includes(p);
    const name = p.split("/").pop();
    console.log(`  ${isLinked ? "\x1b[32m✓ linked\x1b[0m  " : "\x1b[90m○ unlinked\x1b[0m"} ${name} \x1b[90m(${p})\x1b[0m`);
  }
  console.log(`\nRun \x1b[1mgr link [path]\x1b[0m to link a project.\n`);
}

async function cmdRestart(query: string) {
  const ports = await fetchPorts();
  const matches = resolve(ports, query);

  if (!matches.length) {
    console.error(`No port found matching "${query}"`);
    process.exit(1);
  }

  for (const p of matches) {
    // Stop if running
    if (p.active) {
      try {
        await apiPost(`/ports/${p.port}/stop`);
        console.log(`\x1b[31m■ Stopped ${p.name} :${p.port}\x1b[0m`);
      } catch (e) {
        console.error(`\x1b[31m✗ Could not stop ${p.name} :${p.port} — ${e}\x1b[0m`);
        continue;
      }
      // Brief pause to let the process release the port
      await new Promise((r) => setTimeout(r, 1000));
    }
    // Start
    if (!p.has_command) {
      console.log(`\x1b[90m✗ ${p.name} :${p.port} has no start command\x1b[0m`);
      continue;
    }
    try {
      await apiPost(`/ports/${p.port}/start`);
      console.log(`\x1b[32m▶ Starting ${p.name} :${p.port}\x1b[0m`);
    } catch (e) {
      console.error(`\x1b[31m✗ Could not start ${p.name} :${p.port} — ${e}\x1b[0m`);
    }
  }
}

async function cmdGroup(action: string, group: string) {
  const ports = await fetchPorts();
  const matches = resolveGroup(ports, group);

  if (!matches.length) {
    console.error(`No ports found in group "${group}"`);
    process.exit(1);
  }

  const running = matches.filter(p => p.active).length;
  const dim  = (s: string) => `\x1b[90m${s}\x1b[0m`;
  const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;

  if (action === "status") {
    const COL_STATUS = 10;
    const COL_PORT   = 7;
    const COL_NAME   = Math.min(36, Math.max(16, ...matches.map(p => p.name.length + 2)));
    const COL_PID    = 9;

    console.log();
    console.log(`${bold(group.toUpperCase())}  ${dim(`${running} running / ${matches.length} total`)}`);
    console.log(dim("─".repeat(COL_STATUS + COL_PORT + COL_NAME + COL_PID + 16)));
    console.log(dim(`${pad("STATUS", COL_STATUS)}  ${pad("PORT", COL_PORT)}  ${pad("SERVICE", COL_NAME)}  ${pad("PID", COL_PID)}  PROCESS`));

    for (const p of matches) {
      const status  = p.active ? "\x1b[32m● running\x1b[0m " : "\x1b[33m○ stopped\x1b[0m";
      const portCol = p.active ? `\x1b[34m${pad(String(p.port), COL_PORT)}\x1b[0m` : `\x1b[33m${pad(String(p.port), COL_PORT)}\x1b[0m`;
      const name    = p.active ? pad(p.name, COL_NAME) : `\x1b[33m${pad(p.name, COL_NAME)}\x1b[0m`;
      const pid     = p.pid ? dim(pad(String(p.pid), COL_PID)) : dim(pad("—", COL_PID));
      const proc    = p.process ? dim(p.process) : dim("—");
      console.log(`${status}  ${portCol}  ${name}  ${pid}  ${proc}`);
    }
    console.log();
    return;
  }

  console.log(`${bold(group.toUpperCase())} — ${matches.length} port${matches.length !== 1 ? "s" : ""}`);

  for (const p of matches) {
    if (action === "start") {
      if (p.active) {
        console.log(`  \x1b[33m⚡ ${p.name} :${p.port} already running\x1b[0m`);
      } else if (!p.has_command) {
        console.log(`  \x1b[90m✗ ${p.name} :${p.port} no start command\x1b[0m`);
      } else {
        await apiPost(`/ports/${p.port}/start`);
        console.log(`  \x1b[32m▶ Starting ${p.name} :${p.port}\x1b[0m`);
      }
    } else if (action === "stop") {
      if (!p.active) {
        console.log(`  \x1b[33m○ ${p.name} :${p.port} already stopped\x1b[0m`);
      } else {
        await apiPost(`/ports/${p.port}/stop`);
        console.log(`  \x1b[31m■ Stopped ${p.name} :${p.port}\x1b[0m`);
      }
    }
  }
}

async function cmdOpen(query: string) {
  const ports = await fetchPorts();
  const matches = resolve(ports, query);

  if (!matches.length) {
    console.error(`No port found matching "${query}"`);
    process.exit(1);
  }

  const { execSync } = await import("child_process");
  for (const p of matches) {
    const url = `http://localhost:${p.port}`;
    console.log(`Opening ${url}`);
    try {
      if (process.platform === "darwin") execSync(`open ${url}`);
      else if (process.platform === "win32") execSync(`start ${url}`, { shell: "cmd.exe" });
      else execSync(`xdg-open ${url}`);
    } catch {
      console.error(`Could not open browser`);
    }
  }
}

// ── Bridge (SSH tunnel) ───────────────────────────────────────────────────────

const BACKEND = process.env.GR_API ?? "https://api.gretl.dev";
const GR_TOKEN = process.env.GR_TOKEN ?? "";

async function backendGet(path: string) {
  const res = await fetch(`${BACKEND}${path}`, {
    headers: { Authorization: `Bearer ${GR_TOKEN}` },
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json();
}

async function backendPost(path: string, body?: unknown) {
  const res = await fetch(`${BACKEND}${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${GR_TOKEN}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json();
}

/** Parse a duration string like "30m" / "1h" / "45s" → seconds */
function parseDuration(s: string): number | null {
  const m = s.match(/^(\d+)\s*(s|m|h)?$/i);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  const unit = (m[2] ?? "m").toLowerCase();
  if (unit === "s") return n;
  if (unit === "m") return n * 60;
  if (unit === "h") return n * 3600;
  return null;
}

interface BackendError { error?: string; requires_approval?: boolean; tether_id?: string; max_duration_seconds?: number }
interface TetherSummary { id: string; name: string; remote_port: number; local_port: number; description?: string; requires_approval?: boolean; max_duration_seconds?: number; servers: { host: string; ssh_port: number; ssh_user: string } }
interface ConnectResp { session_id: string; request_id?: string; expires_at?: string; ssh_host: string; ssh_port: number; ssh_user: string; local_port: number; remote_port: number }
interface AccessRequest { id: string; status: "pending" | "approved" | "denied" | "expired" | "revoked"; expires_at?: string }

async function cmdBridge(name: string, opts: { duration?: string; reason?: string }) {
  if (!GR_TOKEN) {
    console.error("\x1b[31mSet GR_TOKEN env var to your Gretl API token to use bridges.\x1b[0m");
    process.exit(1);
  }

  // Find the tether
  const tethers = await backendGet("/tunnels") as TetherSummary[];
  const tether = tethers.find((t) => t.name === name);
  if (!tether) {
    console.error(`No tunnel named "${name}" found. Run \`gr bridge list\` to see available tunnels.`);
    process.exit(1);
  }

  console.log(`\x1b[36m⇄  Opening bridge: ${tether.name}\x1b[0m`);
  console.log(`   ${tether.servers.ssh_user}@${tether.servers.host}:${tether.remote_port} → localhost:${tether.local_port}`);
  if (tether.description) console.log(`   ${tether.description}`);

  // Try direct connect first — if the tether requires approval, the backend
  // returns a structured 403 telling us to go through JIT
  let connectInfo: ConnectResp | null = null;

  try {
    connectInfo = await backendPost(`/tunnels/${tether.id}/connect`) as ConnectResp;
  } catch (e) {
    const errMsg = e instanceof Error ? e.message : String(e);
    let backendErr: BackendError = {};
    try { backendErr = JSON.parse(errMsg.replace(/^\d+\s+/, "")); } catch { /* not JSON */ }

    if (backendErr.requires_approval) {
      connectInfo = await jitFlow(tether, opts);
    } else {
      console.error(`\x1b[31m  ${backendErr.error ?? errMsg}\x1b[0m`);
      process.exit(1);
    }
  }

  if (!connectInfo) process.exit(1);

  const expiresAt = connectInfo.expires_at ? new Date(connectInfo.expires_at) : null;

  // Spawn ssh tunnel
  const { spawn } = await import("child_process");
  const ssh = spawn("ssh", [
    "-N",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ControlMaster=auto",
    "-o", `ControlPath=${process.env.HOME}/.ssh/gretl-cm/${connectInfo.ssh_host}:${connectInfo.ssh_port}`,
    "-o", "ControlPersist=60",
    "-L", `${connectInfo.local_port}:localhost:${connectInfo.remote_port}`,
    "-p", String(connectInfo.ssh_port),
    `${connectInfo.ssh_user}@${connectInfo.ssh_host}`,
  ], { stdio: "inherit" });

  if (expiresAt) {
    const minsLeft = Math.round((expiresAt.getTime() - Date.now()) / 60000);
    console.log(`\x1b[32m✓  Bridge open on localhost:${connectInfo.local_port}\x1b[0m  (auto-closes in ${minsLeft}m)`);
  } else {
    console.log(`\x1b[32m✓  Bridge open on localhost:${connectInfo.local_port}\x1b[0m  (Ctrl-C to close)`);
  }

  const cleanup = async (reason: string) => {
    ssh.kill("SIGTERM");
    await backendPost(`/tunnels/sessions/${connectInfo.session_id}/disconnect`, { reason }).catch(() => { });
    console.log(`\x1b[90m  Bridge closed.\x1b[0m`);
  };

  // Auto-close timer for JIT-bound sessions (client-side enforcement)
  if (expiresAt) {
    const ms = Math.max(0, expiresAt.getTime() - Date.now());
    setTimeout(() => {
      console.log(`\n\x1b[33m  ⏱  Approval window expired — closing tunnel.\x1b[0m`);
      cleanup("expired").then(() => process.exit(0));
    }, ms);
  }

  // Defense-in-depth: poll backend every 30s to confirm the request is still
  // approved. If an admin revoked it or the backend marked it expired ahead of
  // our local clock, close immediately.
  const requestId = (connectInfo as ConnectResp & { request_id?: string }).request_id;
  if (requestId) {
    const verify = setInterval(async () => {
      try {
        const mine = await backendGet("/access/requests/mine") as AccessRequest[];
        const r = mine.find((x) => x.id === requestId);
        if (r && r.status !== "approved") {
          clearInterval(verify);
          console.log(`\n\x1b[33m  Backend reports status=${r.status} — closing tunnel.\x1b[0m`);
          cleanup(r.status === "revoked" ? "revoked" : "expired").then(() => process.exit(0));
        }
      } catch {
        // network blip — keep going
      }
    }, 30_000);
    process.on("exit", () => clearInterval(verify));
  }

  process.on("SIGINT", () => cleanup("manual").then(() => process.exit(0)));
  process.on("SIGTERM", () => cleanup("manual").then(() => process.exit(0)));
  ssh.on("exit", () => cleanup("error").then(() => process.exit(0)));
}

/** JIT approval flow — submit request, poll for decision, return connect info */
async function jitFlow(tether: TetherSummary, opts: { duration?: string; reason?: string }): Promise<ConnectResp> {
  console.log(`\x1b[33m🔐 This tether requires approval (JIT access).\x1b[0m`);

  const reason = opts.reason ?? "";
  if (!reason) {
    console.error("\x1b[31m  Pass --reason \"why you need this\" — required for audit log.\x1b[0m");
    process.exit(1);
  }

  const max = tether.max_duration_seconds ?? 1800;
  const requested = opts.duration ? parseDuration(opts.duration) : Math.min(1800, max);
  if (requested === null) {
    console.error(`\x1b[31m  Bad --duration. Use formats like 30m, 1h, 600s.\x1b[0m`);
    process.exit(1);
  }
  if (requested > max) {
    console.error(`\x1b[31m  Duration ${requested}s exceeds tether max of ${max}s.\x1b[0m`);
    process.exit(1);
  }

  console.log(`   Reason:   ${reason}`);
  console.log(`   Duration: ${Math.round(requested / 60)} minutes`);
  console.log(`\x1b[36m📨 Submitting access request…\x1b[0m`);

  const request = await backendPost("/access/requests", {
    tether_id: tether.id,
    reason,
    duration_seconds: requested,
  }) as AccessRequest;

  console.log(`   Request ID: ${request.id}`);
  console.log(`\x1b[90m   Waiting for approver to decide (poll every 5s, Ctrl-C to cancel)…\x1b[0m`);

  // Poll until decision
  const startedAt = Date.now();
  const POLL_MS = 5000;
  const TIMEOUT_MS = 15 * 60 * 1000; // 15 min

  while (true) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    if (Date.now() - startedAt > TIMEOUT_MS) {
      console.error(`\x1b[31m  Timed out after 15 minutes.\x1b[0m`);
      process.exit(1);
    }

    const mine = await backendGet("/access/requests/mine") as AccessRequest[];
    const updated = mine.find((r) => r.id === request.id);
    if (!updated) continue;

    if (updated.status === "approved") {
      console.log(`\x1b[32m✓  Approved!\x1b[0m  Opening tunnel…`);
      return await backendPost(`/access/requests/${request.id}/connect`) as ConnectResp;
    }
    if (updated.status === "denied") {
      console.error(`\x1b[31m✗  Request denied.\x1b[0m`);
      process.exit(1);
    }
    if (updated.status === "expired" || updated.status === "revoked") {
      console.error(`\x1b[31m✗  Request ${updated.status}.\x1b[0m`);
      process.exit(1);
    }
    process.stdout.write(".");
  }
}

/** Show pending JIT access requests (for approvers) */
async function cmdAccessList() {
  if (!GR_TOKEN) { console.error("\x1b[31mSet GR_TOKEN.\x1b[0m"); process.exit(1); }
  const reqs = await backendGet("/access/requests") as Array<{
    id: string; reason: string; duration_seconds: number; created_at: string;
    tethers?: { name?: string }; members?: { email?: string };
  }>;
  if (!reqs.length) { console.log("No pending access requests."); return; }
  console.log(`\n${"REQ".padEnd(8)} ${"WHO".padEnd(28)} ${"TETHER".padEnd(20)} ${"MIN".padStart(4)}  REASON`);
  console.log("─".repeat(90));
  for (const r of reqs) {
    const id = r.id.slice(0, 6);
    const who = (r.members?.email ?? "?").slice(0, 27);
    const tether = (r.tethers?.name ?? "?").slice(0, 19);
    const mins = Math.round(r.duration_seconds / 60).toString();
    console.log(`${id.padEnd(8)} ${who.padEnd(28)} ${tether.padEnd(20)} ${mins.padStart(4)}  ${r.reason}`);
  }
  console.log();
}

async function cmdAccessApprove(reqId: string) {
  if (!GR_TOKEN) { console.error("\x1b[31mSet GR_TOKEN.\x1b[0m"); process.exit(1); }
  await backendPost(`/access/requests/${reqId}/approve`);
  console.log(`\x1b[32m✓  Approved request ${reqId.slice(0, 8)}.\x1b[0m`);
}

async function cmdAccessDeny(reqId: string, note?: string) {
  if (!GR_TOKEN) { console.error("\x1b[31mSet GR_TOKEN.\x1b[0m"); process.exit(1); }
  await backendPost(`/access/requests/${reqId}/deny`, { note });
  console.log(`\x1b[33m✗  Denied request ${reqId.slice(0, 8)}.\x1b[0m`);
}

async function cmdBridgeList() {
  if (!GR_TOKEN) {
    console.error("\x1b[31mSet GR_TOKEN env var to use bridges.\x1b[0m");
    process.exit(1);
  }
  const tethers = await backendGet("/tunnels") as Array<{ name: string; remote_port: number; local_port: number; description?: string; servers: { name: string; environment: string } }>;
  if (!tethers.length) { console.log("No tunnels configured for your org yet."); return; }
  console.log(`\n${"NAME".padEnd(24)} ${"LOCAL".padStart(6)} ${"REMOTE".padStart(7)}  SERVER`);
  console.log("─".repeat(70));
  for (const t of tethers) {
    const env = t.servers.environment !== "other" ? ` (${t.servers.environment})` : "";
    console.log(`${t.name.padEnd(24)} :${String(t.local_port).padStart(5)} :${String(t.remote_port).padStart(6)}  ${t.servers.name}${env}`);
    if (t.description) console.log(`${"".padEnd(25)}\x1b[90m${t.description}\x1b[0m`);
  }
  console.log();
}

// ── Expose (reverse tunnel) ───────────────────────────────────────────────────
// gr expose <local-port> <server-name> [remote-port] [--public]
// Pushes your local port to a remote server so teammates can reach it.

interface PreviewExposeResp {
  id: string; slug: string; public_url: string; ssh_host: string;
  ssh_port: number; ssh_user: string; remote_port: number; expires_at: string;
}

/** gr expose --preview --pr=42 [local-port] */
async function cmdExposePreview(localPortStr: string, opts: { pr?: number; branch?: string; ttlMin?: number; slug?: string }) {
  if (!GR_TOKEN) {
    console.error("\x1b[31mSet GR_TOKEN to use preview environments.\x1b[0m");
    process.exit(1);
  }
  const localPort = parseInt(localPortStr, 10);
  if (isNaN(localPort)) { console.error("Local port must be a number."); process.exit(1); }

  console.log(`\x1b[36m✨ Allocating preview environment for localhost:${localPort}…\x1b[0m`);

  let env: PreviewExposeResp;
  try {
    env = await backendPost("/preview/expose", {
      local_port: localPort,
      pr_number: opts.pr,
      branch: opts.branch,
      ttl_minutes: opts.ttlMin,
      slug: opts.slug,
    }) as PreviewExposeResp;
  } catch (e) {
    console.error(`\x1b[31m  ${e instanceof Error ? e.message : e}\x1b[0m`);
    process.exit(1);
  }

  const minutesLeft = Math.round((new Date(env.expires_at).getTime() - Date.now()) / 60000);
  console.log(`\n\x1b[1m\x1b[32m  ${env.public_url}\x1b[0m`);
  console.log(`\x1b[90m  Slug:    ${env.slug}`);
  console.log(`  Backing: ${env.ssh_host}:${env.remote_port} → localhost:${localPort}`);
  console.log(`  Expires: in ${minutesLeft}m\x1b[0m\n`);

  const { spawn } = await import("child_process");
  const ssh = spawn("ssh", [
    "-N",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ControlMaster=auto",
    "-o", `ControlPath=${process.env.HOME}/.ssh/gretl-cm/${env.ssh_host}:${env.ssh_port}`,
    "-o", "ControlPersist=60",
    "-R", `0.0.0.0:${env.remote_port}:localhost:${localPort}`,
    "-p", String(env.ssh_port),
    `${env.ssh_user}@${env.ssh_host}`,
  ], { stdio: "inherit" });

  console.log(`\x1b[32m✓  Preview live\x1b[0m  (Ctrl-C to end)\n`);

  // Heartbeat every 30s so the backend knows we're still alive
  const heartbeat = setInterval(() => {
    backendPost(`/preview/${env.id}/heartbeat`).catch(() => { });
  }, 30_000);

  const cleanup = async () => {
    clearInterval(heartbeat);
    ssh.kill("SIGTERM");
    await backendPost(`/preview/${env.id}/end`).catch(() => { });
    console.log(`\x1b[90m  Preview ended.\x1b[0m`);
  };

  process.on("SIGINT", () => cleanup().then(() => process.exit(0)));
  process.on("SIGTERM", () => cleanup().then(() => process.exit(0)));
  ssh.on("exit", () => cleanup().then(() => process.exit(0)));
}

async function cmdPreviewList() {
  if (!GR_TOKEN) { console.error("\x1b[31mSet GR_TOKEN.\x1b[0m"); process.exit(1); }
  const list = await backendGet("/preview") as Array<{
    id: string; slug: string; public_url: string; pr_number?: number;
    members?: { email?: string }; expires_at?: string;
  }>;
  if (!list.length) { console.log("No active previews."); return; }
  console.log(`\n${"SLUG".padEnd(28)} ${"WHO".padEnd(24)} ${"PR".padStart(6)}  EXPIRES`);
  console.log("─".repeat(80));
  for (const p of list) {
    const who = (p.members?.email ?? "?").slice(0, 23);
    const pr = p.pr_number ? `#${p.pr_number}` : "—";
    const exp = p.expires_at ? new Date(p.expires_at).toLocaleString() : "—";
    console.log(`${p.slug.padEnd(28)} ${who.padEnd(24)} ${pr.padStart(6)}  ${exp}`);
    console.log(`\x1b[90m  → ${p.public_url}\x1b[0m`);
  }
  console.log();
}

async function cmdExpose(localPortStr: string, serverName: string, remotePortStr?: string, flags: string[] = []) {
  if (!GR_TOKEN) {
    console.error("\x1b[31mSet GR_TOKEN to use expose.\x1b[0m");
    process.exit(1);
  }

  const localPort = parseInt(localPortStr, 10);
  if (isNaN(localPort)) { console.error("Local port must be a number."); process.exit(1); }
  const remotePort = remotePortStr ? parseInt(remotePortStr, 10) : localPort;
  const bindAll = flags.includes("--public");

  // Look up server by name
  const servers = await backendGet("/servers") as Array<{ id: string; name: string; host: string; ssh_port: number; ssh_user: string }>;
  const server = servers.find((s) => s.name.toLowerCase().includes(serverName.toLowerCase()));
  if (!server) {
    console.error(`No server matching "${serverName}". Run \`gr bridge list\` to see servers.`);
    process.exit(1);
  }

  const sessionId = `expose-${Date.now()}`;
  const visibility = bindAll ? "\x1b[33mpublic (0.0.0.0)\x1b[0m" : "private (127.0.0.1)";

  console.log(`\x1b[36m⇡  Exposing localhost:${localPort} → ${server.name}:${remotePort}\x1b[0m`);
  console.log(`   Visibility: ${visibility}  (Ctrl-C to stop)`);

  const { spawn } = await import("child_process");
  const bindAddr = bindAll ? "0.0.0.0" : "127.0.0.1";
  const ssh = spawn("ssh", [
    "-N",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ControlMaster=auto",
    "-o", `ControlPath=${process.env.HOME}/.ssh/gretl-cm/${server.host}:${server.ssh_port}`,
    "-o", "ControlPersist=60",
    "-R", `${bindAddr}:${remotePort}:localhost:${localPort}`,
    "-p", String(server.ssh_port),
    `${server.ssh_user}@${server.host}`,
  ], { stdio: "inherit" });

  console.log(`\x1b[32m✓  Tunnel open\x1b[0m  — teammates can reach localhost:${remotePort} on ${server.name}`);

  process.on("SIGINT", () => { ssh.kill("SIGTERM"); console.log("\n\x1b[90m  Tunnel closed.\x1b[0m"); process.exit(0); });
  process.on("SIGTERM", () => { ssh.kill("SIGTERM"); process.exit(0); });
  ssh.on("exit", () => { console.log("\x1b[90m  ssh exited.\x1b[0m"); process.exit(0); });
}

// ── Server power management ───────────────────────────────────────────────────

async function cmdServerSleep(name: string) {
  if (!GR_TOKEN) { console.error("\x1b[31mSet GR_TOKEN.\x1b[0m"); process.exit(1); }
  const servers = await backendGet("/servers") as Array<{ id: string; name: string }>;
  const s = servers.find((x) => x.name.toLowerCase().includes(name.toLowerCase()));
  if (!s) { console.error(`No server matching "${name}"`); process.exit(1); }
  const out = await backendPost(`/servers/${s.id}/sleep`) as { power_state: string; no_op?: boolean };
  if (out.no_op) console.log(`\x1b[90m  ${s.name} is already ${out.power_state}\x1b[0m`);
  else console.log(`\x1b[36m💤  ${s.name} → ${out.power_state}\x1b[0m`);
}

async function cmdServerWake(name: string) {
  if (!GR_TOKEN) { console.error("\x1b[31mSet GR_TOKEN.\x1b[0m"); process.exit(1); }
  const servers = await backendGet("/servers") as Array<{ id: string; name: string }>;
  const s = servers.find((x) => x.name.toLowerCase().includes(name.toLowerCase()));
  if (!s) { console.error(`No server matching "${name}"`); process.exit(1); }
  const out = await backendPost(`/servers/${s.id}/wake`) as { power_state: string; no_op?: boolean };
  if (out.no_op) console.log(`\x1b[90m  ${s.name} is already ${out.power_state}\x1b[0m`);
  else console.log(`\x1b[32m⏰  ${s.name} → ${out.power_state}\x1b[0m`);
}

async function cmdServerIdle() {
  if (!GR_TOKEN) { console.error("\x1b[31mSet GR_TOKEN.\x1b[0m"); process.exit(1); }
  const idle = await backendGet("/servers/idle") as Array<{
    name: string; environment: string; idle_minutes: number; idle_timeout_minutes: number;
    over_threshold: boolean; power_state: string; hourly_cost_usd?: number;
  }>;
  if (!idle.length) { console.log("No servers with auto-sleep enabled."); return; }
  console.log(`\n${"NAME".padEnd(24)} ${"STATE".padEnd(10)} ${"IDLE".padStart(8)} ${"LIMIT".padStart(7)}  ${"$ /hr".padStart(7)}`);
  console.log("─".repeat(75));
  for (const s of idle) {
    const flag = s.over_threshold ? "\x1b[33m⚠\x1b[0m " : "  ";
    console.log(`${flag}${s.name.padEnd(22)} ${s.power_state.padEnd(10)} ${(s.idle_minutes + "m").padStart(8)} ${(s.idle_timeout_minutes + "m").padStart(7)}  ${(s.hourly_cost_usd != null ? "$" + s.hourly_cost_usd.toFixed(2) : "—").padStart(7)}`);
  }
  console.log();
}

async function cmdServerSavings() {
  if (!GR_TOKEN) { console.error("\x1b[31mSet GR_TOKEN.\x1b[0m"); process.exit(1); }
  const out = await backendGet("/servers/savings") as { window_days: number; saved_hours: number; saved_dollars: number };
  console.log(`\n\x1b[32m💰 Auto-sleep savings (last ${out.window_days} days)\x1b[0m`);
  console.log(`   Hours saved: ${out.saved_hours}`);
  console.log(`   $ saved:     $${out.saved_dollars.toFixed(2)}\n`);
}

// ── Help ──────────────────────────────────────────────────────────────────────

function help() {
  console.log(`
\x1b[1mgr\x1b[0m — Gretl CLI

\x1b[1mUsage:\x1b[0m
  gr list [query]            List all ports, optionally filtered by name or number
  gr start <query>           Start a service by name or port number
  gr stop <query>            Stop a service by name or port number
  gr restart <query>         Stop then start a service
  gr status <query>          Show status of a service
  gr open <query>            Open a service in the browser
  gr group start <group>     Start all ports in a group
  gr group stop <group>      Stop all ports in a group
  gr group status <group>    Show status of all ports in a group
  gr link [path]             Link current (or given) directory's gr.toml to Gretl
  gr unlink [path]           Unlink a project directory
  gr scan                    Scan common directories for gr.toml files
  gr bridge <name>           Open a named SSH tunnel to a remote server
                             Add --duration 30m --reason "..." for JIT-protected tethers
  gr bridge list             List available tunnels for your team
  gr expose <port> <server>  Expose your local port on a remote server (reverse tunnel)
                             Add [remote-port] to use a different port on the server
                             Add --public to bind 0.0.0.0 (whole team can reach it)
  gr expose <port> --preview Get a public preview URL for your local port
                             Flags: --pr=42 --branch=name --ttl=8h --slug=name
  gr preview list            Show active preview environments for your team
  gr access list             [admin] Show pending JIT access requests
  gr access approve <id>     [admin] Approve a request
  gr access deny <id>        [admin] Deny a request
  gr server sleep <name>     [admin] Stop a cloud server now
  gr server wake <name>      Start a sleeping cloud server
  gr server idle             Show idle servers + cost
  gr server savings          Show $ saved by auto-sleep last 30 days

\x1b[1mExamples:\x1b[0m
  gr list                    Show all monitored ports
  gr list jobs               Show ports matching "jobs"
  gr start 7400              Start port 7400 by number
  gr start "jobs board server"  Start a specific port by name
  gr restart jobs            Restart all Jobs ports
  gr group start jobs        Start every port in the Jobs group
  gr group stop personal     Stop every port in the Personal group
  gr group status jobs       Show status of all Jobs ports
  gr status 8032             Check if port 8032 is running
  gr open jobs               Open Jobs Board Dashboard in browser

  gr version                 Show CLI version

\x1b[90mGretl must be running for gr to work.\x1b[0m
`);
}

// ── Entry ─────────────────────────────────────────────────────────────────────

const [cmd, arg1, arg2] = process.argv.slice(2);

switch (cmd) {
  case "list": cmdList(arg1); break;
  case "start": if (!arg1) { console.error("Usage: gr start <name or port>"); process.exit(1); } cmdStart(arg1); break;
  case "stop": if (!arg1) { console.error("Usage: gr stop <name or port>"); process.exit(1); } cmdStop(arg1); break;
  case "restart": if (!arg1) { console.error("Usage: gr restart <name or port>"); process.exit(1); } cmdRestart(arg1); break;
  case "status": if (!arg1) { console.error("Usage: gr status <name or port>"); process.exit(1); } cmdStatus(arg1); break;
  case "open": if (!arg1) { console.error("Usage: gr open <name or port>"); process.exit(1); } cmdOpen(arg1); break;
  case "link": cmdLink(arg1); break;
  case "unlink": cmdUnlink(arg1); break;
  case "scan": cmdScan(); break;
  case "bridge": {
    if (arg1 === "list" || arg1 === "ls") { cmdBridgeList(); break; }
    if (!arg1) { console.error("Usage: gr bridge <name>  or  gr bridge list"); process.exit(1); }
    // Parse --duration / --reason flags from the rest of argv
    const rest = process.argv.slice(2);
    const durIdx = rest.indexOf("--duration");
    const reasonIdx = rest.indexOf("--reason");
    const duration = durIdx >= 0 ? rest[durIdx + 1] : undefined;
    const reason = reasonIdx >= 0 ? rest[reasonIdx + 1] : undefined;
    cmdBridge(arg1, { duration, reason });
    break;
  }
  case "server": {
    if (arg1 === "sleep") {
      if (!arg2) { console.error("Usage: gr server sleep <name>"); process.exit(1); }
      cmdServerSleep(arg2); break;
    }
    if (arg1 === "wake") {
      if (!arg2) { console.error("Usage: gr server wake <name>"); process.exit(1); }
      cmdServerWake(arg2); break;
    }
    if (arg1 === "idle") { cmdServerIdle(); break; }
    if (arg1 === "savings") { cmdServerSavings(); break; }
    console.error("Usage: gr server <sleep|wake|idle|savings> [name]");
    process.exit(1);
  }
  case "access": {
    if (arg1 === "list" || arg1 === "ls") { cmdAccessList(); break; }
    if (arg1 === "approve") {
      if (!arg2) { console.error("Usage: gr access approve <request-id>"); process.exit(1); }
      cmdAccessApprove(arg2); break;
    }
    if (arg1 === "deny") {
      if (!arg2) { console.error("Usage: gr access deny <request-id> [note]"); process.exit(1); }
      const note = process.argv.slice(5).join(" ") || undefined;
      cmdAccessDeny(arg2, note); break;
    }
    console.error("Usage: gr access <list|approve|deny> [id]");
    process.exit(1);
  }
  case "expose": {
    const argv = process.argv.slice(2);
    const isPreview = argv.includes("--preview");

    if (isPreview) {
      const positional = argv.filter((a) => !a.startsWith("-") && a !== "expose");
      const [exposePort] = positional;
      if (!exposePort) {
        console.error("Usage: gr expose <local-port> --preview [--pr=42] [--branch=name] [--ttl=8h] [--slug=name]");
        process.exit(1);
      }
      const flagVal = (name: string): string | undefined => {
        const m = argv.find((a) => a.startsWith(`--${name}=`));
        if (m) return m.slice(name.length + 3);
        const i = argv.indexOf(`--${name}`);
        return i >= 0 ? argv[i + 1] : undefined;
      };
      const ttlRaw = flagVal("ttl");
      const ttlMin = ttlRaw ? (() => {
        const m = ttlRaw.match(/^(\d+)\s*(m|h|d)?$/i);
        if (!m) return undefined;
        const n = parseInt(m[1], 10);
        const u = (m[2] ?? "m").toLowerCase();
        return u === "h" ? n * 60 : u === "d" ? n * 60 * 24 : n;
      })() : undefined;
      cmdExposePreview(exposePort, {
        pr: flagVal("pr") ? parseInt(flagVal("pr")!, 10) : undefined,
        branch: flagVal("branch"),
        slug: flagVal("slug"),
        ttlMin,
      });
      break;
    }

    const flags = argv.filter((a) => a.startsWith("--"));
    const positional = argv.filter((a) => !a.startsWith("-") && a !== "expose");
    const [exposePort, exposeServer, exposeRemote] = positional;
    if (!exposePort || !exposeServer) {
      console.error("Usage: gr expose <local-port> <server-name> [remote-port] [--public]");
      console.error("       gr expose <local-port> --preview [--pr=42] [--branch=name] [--ttl=8h] [--slug=name]");
      process.exit(1);
    }
    cmdExpose(exposePort, exposeServer, exposeRemote, flags);
    break;
  }
  case "preview": {
    if (arg1 === "list" || arg1 === "ls") { cmdPreviewList(); break; }
    console.error("Usage: gr preview list");
    process.exit(1);
  }
  case "group": {
    const validActions = ["start", "stop", "status"];
    if (!arg1 || !validActions.includes(arg1)) {
      console.error("Usage: gr group <start|stop|status> <group name>");
      process.exit(1);
    }
    if (!arg2) { console.error("Usage: gr group <start|stop|status> <group name>"); process.exit(1); }
    cmdGroup(arg1, arg2);
    break;
  }
  case "mcp": {
    runMcpServer().catch((e) => { console.error(e); process.exit(1); });
    break;
  }
  case "daemon": {
    if (arg1 === "start") { cmdDaemonStart(); break; }
    if (arg1 === "stop")  { cmdDaemonStop();  break; }
    if (arg1 === "status" || !arg1) { cmdDaemonStatus(); break; }
    console.error("Usage: gr daemon <start|stop|status>");
    process.exit(1);
  }
  case "version":
  case "--version":
  case "-v":
    console.log("gr 1.0.9");
    break;
  case undefined:
  case "help":
  case "--help":
  case "-h": help(); break;
  default:
    console.error(`Unknown command "${cmd}". Run \`gr help\` for usage.`);
    process.exit(1);
}
