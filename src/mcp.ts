import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const BASE = "http://127.0.0.1:27892";

interface Port {
  name: string;
  port: number;
  active: boolean;
  pid: number | null;
  process: string | null;
  group: string | null;
  has_command: boolean;
  is_docker: boolean;
}

async function api(path: string, method = "GET", body?: unknown): Promise<unknown> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`Gretl daemon error: ${res.status} ${await res.text()}`);
  return res.json();
}

async function getPorts(): Promise<Port[]> {
  return api("/ports") as Promise<Port[]>;
}

function portSummary(p: { name: string; port: number; active: boolean; group?: string | null; pid?: number | null; process?: string | null }) {
  const status = p.active ? "running" : "stopped";
  const pid = p.pid ? ` pid:${p.pid}` : "";
  const proc = p.process ? ` (${p.process})` : "";
  const group = p.group ? ` [${p.group}]` : "";
  return `${p.name} :${p.port} ${status}${pid}${proc}${group}`;
}

export async function runMcpServer() {
  const server = new Server(
    { name: "gretl", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "list_ports",
        description: "List all ports Gretl is monitoring, with their status (running/stopped), process, PID, and group.",
        inputSchema: {
          type: "object",
          properties: {
            filter: {
              type: "string",
              enum: ["all", "running", "stopped"],
              description: "Filter by status. Defaults to all.",
            },
          },
        },
      },
      {
        name: "get_port",
        description: "Get detailed info about a specific port by port number or service name.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Port number (e.g. '3000') or service name (e.g. 'frontend')" },
          },
          required: ["query"],
        },
      },
      {
        name: "start_port",
        description: "Start a stopped service by port number or name. Only works if a start command is configured.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Port number or service name" },
          },
          required: ["query"],
        },
      },
      {
        name: "stop_port",
        description: "Stop a running service by port number or name (kills the process).",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Port number or service name" },
          },
          required: ["query"],
        },
      },
      {
        name: "restart_port",
        description: "Restart a service by port number or name.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Port number or service name" },
          },
          required: ["query"],
        },
      },
      {
        name: "list_groups",
        description: "List all service groups and the status of their ports.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "start_group",
        description: "Start all stopped services in a group.",
        inputSchema: {
          type: "object",
          properties: {
            group: { type: "string", description: "Group name (case-insensitive)" },
          },
          required: ["group"],
        },
      },
      {
        name: "stop_group",
        description: "Stop all running services in a group.",
        inputSchema: {
          type: "object",
          properties: {
            group: { type: "string", description: "Group name (case-insensitive)" },
          },
          required: ["group"],
        },
      },
      {
        name: "group_status",
        description: "Get detailed status of all ports in a specific group.",
        inputSchema: {
          type: "object",
          properties: {
            group: { type: "string", description: "Group name" },
          },
          required: ["group"],
        },
      },
      {
        name: "open_port",
        description: "Open a running service in the default browser by port number or name.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Port number or service name" },
          },
          required: ["query"],
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    const a = (args ?? {}) as Record<string, string>;

    try {
      switch (name) {

        case "list_ports": {
          const ports: ReturnType<typeof portSummary>[] = [];
          const data = await getPorts();
          const filter = a.filter ?? "all";
          for (const p of data) {
            if (filter === "running" && !p.active) continue;
            if (filter === "stopped" && p.active) continue;
            ports.push(portSummary(p));
          }
          const running = data.filter((p: { active: boolean }) => p.active).length;
          return {
            content: [{
              type: "text",
              text: ports.length
                ? `${running}/${data.length} running\n\n${ports.join("\n")}`
                : "No ports found.",
            }],
          };
        }

        case "get_port": {
          const data = await getPorts();
          const q = a.query.toLowerCase();
          const port = data.find((p: { name: string; port: number }) =>
            p.port.toString() === q || p.name.toLowerCase() === q || p.name.toLowerCase().includes(q)
          );
          if (!port) return { content: [{ type: "text", text: `No port found matching "${a.query}".` }] };
          const lines = [
            `Name: ${port.name}`,
            `Port: ${port.port}`,
            `Status: ${port.active ? "running" : "stopped"}`,
            `PID: ${port.pid ?? "—"}`,
            `Process: ${port.process ?? "—"}`,
            `Group: ${port.group ?? "—"}`,
            `Has start command: ${port.has_command ? "yes" : "no"}`,
            `Docker: ${port.is_docker ? "yes" : "no"}`,
          ];
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        case "start_port": {
          const data = await getPorts();
          const q = a.query.toLowerCase();
          const port = data.find((p: { name: string; port: number }) =>
            p.port.toString() === q || p.name.toLowerCase() === q || p.name.toLowerCase().includes(q)
          );
          if (!port) return { content: [{ type: "text", text: `No port found matching "${a.query}".` }] };
          if (port.active) return { content: [{ type: "text", text: `${port.name} (:${port.port}) is already running.` }] };
          if (!port.has_command) return { content: [{ type: "text", text: `${port.name} has no start command configured. Add one in Gretl first.` }] };
          await api(`/ports/${port.port}/start`, "POST");
          return { content: [{ type: "text", text: `Started ${port.name} on port ${port.port}.` }] };
        }

        case "stop_port": {
          const data = await getPorts();
          const q = a.query.toLowerCase();
          const port = data.find((p: { name: string; port: number }) =>
            p.port.toString() === q || p.name.toLowerCase() === q || p.name.toLowerCase().includes(q)
          );
          if (!port) return { content: [{ type: "text", text: `No port found matching "${a.query}".` }] };
          if (!port.active) return { content: [{ type: "text", text: `${port.name} (:${port.port}) is already stopped.` }] };
          await api(`/ports/${port.port}/kill`, "POST");
          return { content: [{ type: "text", text: `Stopped ${port.name} on port ${port.port}.` }] };
        }

        case "restart_port": {
          const data = await getPorts();
          const q = a.query.toLowerCase();
          const port = data.find((p: { name: string; port: number }) =>
            p.port.toString() === q || p.name.toLowerCase() === q || p.name.toLowerCase().includes(q)
          );
          if (!port) return { content: [{ type: "text", text: `No port found matching "${a.query}".` }] };
          if (port.active) await api(`/ports/${port.port}/kill`, "POST");
          if (!port.has_command) return { content: [{ type: "text", text: `Stopped ${port.name}. No start command configured to restart it.` }] };
          // Small delay then start
          await new Promise((r) => setTimeout(r, 1500));
          await api(`/ports/${port.port}/start`, "POST");
          return { content: [{ type: "text", text: `Restarted ${port.name} on port ${port.port}.` }] };
        }

        case "list_groups": {
          const data = await getPorts();
          const groups: Record<string, { running: number; total: number; ports: string[] }> = {};
          for (const p of data) {
            const g = p.group ?? "(ungrouped)";
            groups[g] ??= { running: 0, total: 0, ports: [] };
            groups[g].total++;
            if (p.active) groups[g].running++;
            groups[g].ports.push(`  ${p.active ? "●" : "○"} ${p.name} :${p.port}`);
          }
          if (!Object.keys(groups).length) return { content: [{ type: "text", text: "No ports monitored." }] };
          const lines: string[] = [];
          for (const [g, info] of Object.entries(groups)) {
            lines.push(`▸ ${g} — ${info.running}/${info.total} running`);
            lines.push(...info.ports);
          }
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        case "start_group": {
          const data = await getPorts();
          const g = a.group.toLowerCase();
          const members = data.filter((p: { group: string | null }) => p.group?.toLowerCase() === g);
          if (!members.length) return { content: [{ type: "text", text: `No group found matching "${a.group}".` }] };
          const toStart = members.filter((p: { active: boolean; has_command: boolean }) => !p.active && p.has_command);
          if (!toStart.length) return { content: [{ type: "text", text: `All services in "${a.group}" are already running (or have no start command).` }] };
          await Promise.all(toStart.map((p: { port: number }) => api(`/ports/${p.port}/start`, "POST")));
          const names = toStart.map((p: { name: string; port: number }) => `${p.name} :${p.port}`).join(", ");
          return { content: [{ type: "text", text: `Started: ${names}` }] };
        }

        case "stop_group": {
          const data = await getPorts();
          const g = a.group.toLowerCase();
          const members = data.filter((p: { group: string | null }) => p.group?.toLowerCase() === g);
          if (!members.length) return { content: [{ type: "text", text: `No group found matching "${a.group}".` }] };
          const toStop = members.filter((p: { active: boolean }) => p.active);
          if (!toStop.length) return { content: [{ type: "text", text: `All services in "${a.group}" are already stopped.` }] };
          await Promise.all(toStop.map((p: { port: number }) => api(`/ports/${p.port}/kill`, "POST")));
          const names = toStop.map((p: { name: string; port: number }) => `${p.name} :${p.port}`).join(", ");
          return { content: [{ type: "text", text: `Stopped: ${names}` }] };
        }

        case "group_status": {
          const data = await getPorts();
          const g = a.group.toLowerCase();
          const members = data.filter((p: { group: string | null }) => p.group?.toLowerCase() === g);
          if (!members.length) return { content: [{ type: "text", text: `No group found matching "${a.group}".` }] };
          const running = members.filter((p: { active: boolean }) => p.active).length;
          const lines = [`${a.group} — ${running}/${members.length} running`, ""];
          for (const p of members) lines.push(portSummary(p));
          return { content: [{ type: "text", text: lines.join("\n") }] };
        }

        case "open_port": {
          const data = await getPorts();
          const q = a.query.toLowerCase();
          const port = data.find((p) =>
            p.port.toString() === q || p.name.toLowerCase() === q || p.name.toLowerCase().includes(q)
          );
          if (!port) return { content: [{ type: "text", text: `No port found matching "${a.query}".` }] };
          if (!port.active) return { content: [{ type: "text", text: `${port.name} (:${port.port}) is not running — start it first.` }] };
          await api(`/ports/${port.port}/open`, "POST");
          return { content: [{ type: "text", text: `Opened ${port.name} (http://localhost:${port.port}) in browser.` }] };
        }

        default:
          return { content: [{ type: "text", text: `Unknown tool: ${name}` }] };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("ECONNREFUSED") || msg.includes("fetch failed")) {
        return { content: [{ type: "text", text: "Gretl daemon is not running. Start it with: gr daemon start" }] };
      }
      return { content: [{ type: "text", text: `Error: ${msg}` }] };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
