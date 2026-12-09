/**
 * LinkBun All-in-One Cloudflare Worker
 * - 同源网页托管（GET / + PUT /api/site）
 * - 书签工具箱 KV 云端同步（GET/PUT /api/data -> linkbun:state:v1）
 * - 计划面板时间轴 & DIY 贴纸云端同步（GET/PUT /api/planner -> linkbun:planner:v1）
 * - 滴答清单官方 Streamable HTTP MCP 双向同步代理（/api/dida/* -> https://mcp.dida365.com）
 *
 * 必需绑定：
 * - KV Namespace: LINKBUN_KV
 * - Secret 环境变量: SYNC_SECRET（访问口令，切勿硬编码在代码中）
 */

const KV_DATA_KEY = "linkbun:state:v1";
const KV_SITE_KEY = "linkbun:site:html";
const KV_PLANNER_KEY = "linkbun:planner:v1";
const KV_DIDA_TOKEN_KEY = "linkbun:dida:token";

const MAX_PAYLOAD_BYTES = 512 * 1024; // 512 KB for bookmarks
const MAX_PLANNER_BYTES = 1536 * 1024; // 1.5 MB for timeline + DIY stickers
const MAX_SITE_BYTES = 2 * 1024 * 1024; // 2 MB for single-file HTML
const DIDA_MCP_ENDPOINT = "https://mcp.dida365.com";

function corsHeaders(env, request) {
  const configured = env.ALLOWED_ORIGIN && env.ALLOWED_ORIGIN.trim();
  const origin = request.headers.get("Origin") || "*";
  const allowOrigin = configured || (origin !== "null" ? origin : "*");
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function jsonResponse(body, status, env, request) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(env, request),
    },
  });
}

async function sha256Bytes(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(digest);
}

async function verifySecret(provided, expected) {
  if (!provided || !expected) return false;
  const a = await sha256Bytes(provided);
  const b = await sha256Bytes(expected);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function extractBearerToken(request) {
  const auth = request.headers.get("Authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function sanitizePayload(raw) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.breads)) {
    return null;
  }

  const breads = [];
  for (const item of raw.breads) {
    if (!item || typeof item !== "object") continue;
    let cleanUrl = "";
    try {
      const u = new URL(String(item.url || "").trim());
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      cleanUrl = u.href;
    } catch {
      continue;
    }
    breads.push({
      id: String(item.id || "").slice(0, 64),
      name: String(item.name || "").slice(0, 40),
      url: cleanUrl,
      note: String(item.note || "").slice(0, 64),
      shape: String(item.shape || "loaf").slice(0, 24),
      roast: [1, 2, 3].includes(Number(item.roast)) ? Number(item.roast) : 2,
      category: String(item.category || "日常办公").slice(0, 20),
      pinned: Boolean(item.pinned),
      clicks: Math.max(0, Number(item.clicks) || 0),
    });
  }

  const categories = Array.isArray(raw.categories)
    ? [...new Set(raw.categories.map((c) => String(c || "").trim().slice(0, 20)).filter(Boolean))]
    : ["AI 工具", "设计灵感", "日常办公", "开发效率"];

  return {
    breads,
    categories: categories.length ? categories : ["日常办公"],
    card: String(raw.card || "cream").slice(0, 16),
    bg: String(raw.bg || "linen").slice(0, 16),
    sound: raw.sound !== false,
  };
}

function sanitizePlannerPayload(raw) {
  if (!raw || typeof raw !== "object") return null;

  const days = {};
  if (raw.days && typeof raw.days === "object") {
    for (const [dateKey, dayObj] of Object.entries(raw.days)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !dayObj || typeof dayObj !== "object") continue;

      const blocks = Array.isArray(dayObj.blocks)
        ? dayObj.blocks.slice(0, 80).map((b) => ({
            id: String(b.id || "").slice(0, 80),
            taskId: String(b.taskId || "").slice(0, 80),
            source: b.source === "dida" ? "dida" : "local",
            projectId: String(b.projectId || "").slice(0, 80),
            projectName: String(b.projectName || "").slice(0, 40),
            title: String(b.title || "").slice(0, 120),
            note: String(b.note || "").slice(0, 500),
            startMin: Math.max(360, Math.min(1410, Math.round(Number(b.startMin) || 540))),
            durationMin: Math.max(15, Math.min(720, Math.round(Number(b.durationMin) || 60))),
            color: ["blush", "butter", "matcha", "sky", "lavender"].includes(b.color) ? b.color : "blush",
            done: Boolean(b.done),
          }))
        : [];

      const stickers = Array.isArray(dayObj.stickers)
        ? dayObj.stickers.slice(0, 60).map((s) => {
            const type = ["bakery", "note", "image"].includes(s.type) ? s.type : "bakery";
            const out = {
              id: String(s.id || "").slice(0, 64),
              type,
              x: Math.max(-5, Math.min(98, Number(s.x) || 20)),
              y: Math.max(0, Math.min(2000, Number(s.y) || 60)),
              scale: Math.max(0.45, Math.min(2.6, Number(s.scale) || 1)),
              rotate: Math.max(-45, Math.min(45, Number(s.rotate) || 0)),
              z: Math.max(1, Math.min(500, Math.round(Number(s.z) || 10))),
            };
            if (type === "bakery") {
              out.shape = String(s.shape || "croissant").slice(0, 24);
            } else if (type === "note") {
              out.text = String(s.text || "").slice(0, 240);
              out.style = ["ribbon", "bubble", "card", "stamp"].includes(s.style) ? s.style : "card";
              out.tone = ["butter", "blush", "matcha", "sky", "cream"].includes(s.tone) ? s.tone : "butter";
            } else if (type === "image") {
              const src = String(s.src || "");
              if (src.startsWith("data:image/") && src.length <= 260000) {
                out.src = src;
              }
              out.caption = String(s.caption || "").slice(0, 40);
            }
            return out;
          })
        : [];

      if (blocks.length || stickers.length) {
        days[dateKey] = { blocks, stickers };
      }
    }
  }

  const localTasks = Array.isArray(raw.localTasks)
    ? raw.localTasks.slice(0, 200).map((t) => ({
        id: String(t.id || "").slice(0, 80),
        title: String(t.title || "").slice(0, 120),
        note: String(t.note || "").slice(0, 500),
        category: String(t.category || "今日待办").slice(0, 24),
        date: /^\d{4}-\d{2}-\d{2}$/.test(String(t.date || "")) ? String(t.date) : "",
        done: Boolean(t.done),
        createdAt: Number(t.createdAt) || Date.now(),
      }))
    : [];

  return { days, localTasks };
}

/* ============ 滴答清单官方 Streamable HTTP MCP 客户端（对齐 DidaFloat 协议） ============ */

class DidaMcpClient {
  constructor(token, endpoint = DIDA_MCP_ENDPOINT) {
    this.token = token;
    this.endpoint = endpoint;
    this.sessionId = null;
    this.nextId = 1;
    this.initialized = false;
    this.toolSchemas = {};
    this.toolNames = [];
  }

  async send(payload, expectsResponse = true) {
    const headers = {
      Authorization: `Bearer ${this.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }

    const res = await fetch(this.endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });

    const newSid = res.headers.get("Mcp-Session-Id") || res.headers.get("mcp-session-id");
    if (newSid) this.sessionId = newSid;

    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        const err = new Error("滴答清单 API 口令无效或已过期，请重新填写");
        err.status = 401;
        throw err;
      }
      const text = await res.text().catch(() => "");
      const err = new Error(`滴答清单 MCP 请求失败（HTTP ${res.status}）${text ? ": " + text.slice(0, 120) : ""}`);
      err.status = 502;
      throw err;
    }

    if (!expectsResponse) return {};
    const text = await res.text();
    if (!text.trim()) return {};

    const ct = (res.headers.get("Content-Type") || "").toLowerCase();
    if (ct.includes("text/event-stream") || text.includes("\ndata:") || text.startsWith("data:")) {
      const lines = text.split("\n").reverse();
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const body = line.slice(5).trim();
        if (!body || body === "[DONE]") continue;
        try {
          return JSON.parse(body);
        } catch {
          // continue searching earlier event frame
        }
      }
      throw new Error("无法解析滴答清单 MCP SSE 响应");
    }

    try {
      return JSON.parse(text);
    } catch {
      throw new Error("无法解析滴答清单 MCP JSON 响应");
    }
  }

  async request(method, params = {}) {
    const id = this.nextId++;
    return this.send({ jsonrpc: "2.0", id, method, params }, true);
  }

  async notify(method, params) {
    const payload = params ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", method };
    await this.send(payload, false);
  }

  async ensureInitialized() {
    if (this.initialized) return;
    const initRes = await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "LinkBun", version: "2.0.0" },
    });
    if (!initRes || initRes.error || !initRes.result) {
      throw new Error(initRes?.error?.message || "滴答清单 MCP 初始化失败");
    }
    await this.notify("notifications/initialized");

    const listRes = await this.request("tools/list", {});
    const tools = listRes?.result?.tools;
    if (Array.isArray(tools)) {
      for (const t of tools) {
        if (t && typeof t.name === "string") {
          this.toolNames.push(t.name);
          this.toolSchemas[t.name] = t.inputSchema || {};
        }
      }
    }
    this.initialized = true;
  }

  async callTool(name, args = {}) {
    await this.ensureInitialized();
    const res = await this.request("tools/call", { name, arguments: args });
    if (res?.error) {
      throw new Error(res.error.message || `MCP 工具 ${name} 调用失败`);
    }
    const result = res?.result;
    if (!result) throw new Error("滴答清单 MCP 未返回有效结果");
    if (result.isError) {
      const msg = extractMcpText(result) || `滴答清单返回错误（${name}）`;
      throw new Error(msg);
    }
    return result;
  }

  pickTool(candidates) {
    for (const c of candidates) {
      if (this.toolSchemas[c]) return c;
    }
    for (const name of this.toolNames) {
      const low = name.toLowerCase();
      if (candidates.some((c) => low.includes(c))) return name;
    }
    return null;
  }

  buildTimeQueryArgs(schema, desiredQuery = "today") {
    const props = schema?.properties || {};
    const out = {};
    if (Object.prototype.hasOwnProperty.call(props, "client_timezone")) {
      out.client_timezone = "Asia/Shanghai";
    }
    for (const [key, def] of Object.entries(props)) {
      if (Array.isArray(def?.enum) && def.enum.length) {
        if (def.enum.includes(desiredQuery)) { out[key] = desiredQuery; return out; }
        if (desiredQuery === "all" && def.enum.includes("week")) { out[key] = "week"; return out; }
        if (def.enum.includes("today")) { out[key] = "today"; return out; }
      }
    }
    for (const key of Object.keys(props)) {
      const norm = key.toLowerCase().replace(/_/g, "");
      if (norm === "timequery" || norm === "query" || norm === "querycommand" || norm === "range") {
        out[key] = desiredQuery;
        return out;
      }
    }
    return out;
  }

  async fetchTasks(scope = "today") {
    await this.ensureInitialized();
    const listTool = this.pickTool([
      "list_undone_tasks_by_time_query",
      "get_tasks",
      "list_tasks",
      "search_tasks",
    ]);
    if (!listTool) {
      throw new Error(`滴答清单 MCP 未暴露任务查询工具（可用工具：${this.toolNames.join(", ")}）`);
    }
    const schema = this.toolSchemas[listTool] || {};
    const wanted = scope === "week" ? "week" : scope === "all" ? "all" : "today";
    let result;
    try {
      const args = this.buildTimeQueryArgs(schema, wanted);
      result = await this.callTool(listTool, args);
    } catch (err) {
      if (wanted !== "today") {
        const fallbackArgs = this.buildTimeQueryArgs(schema, "today");
        result = await this.callTool(listTool, fallbackArgs);
      } else {
        throw err;
      }
    }
    return extractDidaTasks(result);
  }

  async completeTask(task) {
    await this.ensureInitialized();
    const tool = this.pickTool(["complete_task", "finish_task"]);
    if (!tool) throw new Error("滴答清单 MCP 未提供完成任务工具");
    const schema = this.toolSchemas[tool] || {};
    const args = buildTaskIdArgs(schema, task);
    return this.callTool(tool, args);
  }

  async createTask(input) {
    await this.ensureInitialized();
    const tool = this.pickTool(["create_task", "add_task", "new_task"]);
    if (!tool) throw new Error("滴答清单 MCP 暂未提供创建任务工具");
    const schema = this.toolSchemas[tool] || {};
    const args = buildTaskMutationArgs(schema, input, false);
    const res = await this.callTool(tool, args);
    return { result: res, task: extractDidaTasks(res)[0] || null };
  }

  async updateTask(input) {
    await this.ensureInitialized();
    const tool = this.pickTool(["update_task", "modify_task", "edit_task"]);
    if (!tool) throw new Error("滴答清单 MCP 暂未提供更新任务工具");
    const schema = this.toolSchemas[tool] || {};
    const args = buildTaskMutationArgs(schema, input, true);
    return this.callTool(tool, args);
  }

  async deleteTask(task) {
    await this.ensureInitialized();
    const tool = this.pickTool(["delete_task", "remove_task"]);
    if (!tool) throw new Error("滴答清单 MCP 暂未提供删除任务工具");
    const schema = this.toolSchemas[tool] || {};
    const args = buildTaskIdArgs(schema, task);
    return this.callTool(tool, args);
  }
}

function firstProp(props, candidates) {
  for (const c of candidates) {
    if (Object.prototype.hasOwnProperty.call(props, c)) return c;
  }
  return null;
}

function resolveSchemaNode(rootSchema, node) {
  if (!node || typeof node !== "object") return {};
  if (typeof node.$ref === "string") {
    const refPath = node.$ref.replace(/^#\//, "").split("/");
    let cur = rootSchema;
    for (const seg of refPath) {
      if (cur && typeof cur === "object") cur = cur[seg];
      else { cur = null; break; }
    }
    if (cur && typeof cur === "object") return resolveSchemaNode(rootSchema, cur);
  }
  for (const branchKey of ["anyOf", "oneOf", "allOf"]) {
    if (Array.isArray(node[branchKey])) {
      for (const branch of node[branchKey]) {
        const resolved = resolveSchemaNode(rootSchema, branch);
        if (resolved && (resolved.properties || resolved.type === "object")) {
          return resolved;
        }
      }
    }
  }
  return node;
}

function normalizeIsoDate(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  return s.replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
}

function fillTaskFields(target, props, input, includeId = false) {
  if (includeId && input.id) {
    const idKey = firstProp(props, ["id", "taskId", "task_id"]);
    if (idKey) target[idKey] = String(input.id);
  }
  if (input.title !== undefined && String(input.title).trim()) {
    const titleKey = firstProp(props, ["title", "name", "summary"]);
    if (titleKey) target[titleKey] = String(input.title).trim().slice(0, 120);
  }
  if (input.note !== undefined && input.note !== "") {
    const noteKey = firstProp(props, ["content", "description", "desc", "note"]);
    if (noteKey) target[noteKey] = String(input.note).slice(0, 500);
  }
  if (input.projectId) {
    const projKey = firstProp(props, ["projectId", "project_id", "listId", "list_id"]);
    if (projKey) target[projKey] = String(input.projectId);
  }
  if (input.startDate !== undefined && input.startDate !== "") {
    const startKey = firstProp(props, ["startDate", "start_date", "startTime", "start_time"]);
    if (startKey) target[startKey] = normalizeIsoDate(input.startDate);
  }
  if (input.dueDate !== undefined && input.dueDate !== "") {
    const dueKey = firstProp(props, ["dueDate", "due_date", "endDate", "dueTime", "due_time"]);
    if (dueKey) target[dueKey] = normalizeIsoDate(input.dueDate);
  }
  const allDayKey = firstProp(props, ["isAllDay", "is_all_day", "allDay"]);
  if (allDayKey && typeof input.isAllDay === "boolean") {
    target[allDayKey] = input.isAllDay;
  }
  const tzKey = firstProp(props, ["timeZone", "time_zone", "timezone"]);
  if (tzKey && (input.startDate || input.dueDate)) {
    target[tzKey] = input.timeZone || "Asia/Shanghai";
  }
}

function buildTaskMutationArgs(schema, input, isUpdate) {
  const topProps = schema?.properties || {};
  const args = isUpdate ? buildTaskIdArgs(schema, input) : {};
  if (Object.prototype.hasOwnProperty.call(topProps, "client_timezone")) {
    args.client_timezone = input.timeZone || "Asia/Shanghai";
  }
  const nestedKey = firstProp(topProps, ["task", "task_data", "data", "payload", "updates"]);

  if (nestedKey) {
    const resolved = resolveSchemaNode(schema, topProps[nestedKey]);
    const subProps = resolved?.properties || {};
    const taskObj = {};
    if (Object.keys(subProps).length) {
      fillTaskFields(taskObj, subProps, input, isUpdate);
    } else {
      if (isUpdate && input.id) taskObj.id = String(input.id);
      if (input.title !== undefined && String(input.title).trim()) taskObj.title = String(input.title).trim().slice(0, 120);
      if (input.note !== undefined && input.note !== "") taskObj.content = String(input.note).slice(0, 500);
      if (input.projectId) taskObj.projectId = String(input.projectId);
      if (input.startDate) taskObj.startDate = normalizeIsoDate(input.startDate);
      if (input.dueDate) taskObj.dueDate = normalizeIsoDate(input.dueDate);
      if (typeof input.isAllDay === "boolean") taskObj.isAllDay = input.isAllDay;
      if (input.startDate || input.dueDate) taskObj.timeZone = input.timeZone || "Asia/Shanghai";
    }
    args[nestedKey] = taskObj;
    if (input.projectId) {
      const topProj = firstProp(topProps, ["projectId", "project_id", "listId", "list_id"]);
      if (topProj && !args[topProj]) args[topProj] = String(input.projectId);
    }
    return args;
  }

  fillTaskFields(args, topProps, input, isUpdate);
  if (!isUpdate && !args.title && input.title) {
    args.title = String(input.title).trim().slice(0, 120);
  }
  return args;
}

function buildTaskIdArgs(schema, task) {
  const props = schema?.properties || {};
  const required = Array.isArray(schema?.required) ? schema.required : [];
  const raw = task?.raw && typeof task.raw === "object" ? task.raw : {};
  const args = {};
  const names = new Set([...Object.keys(props), ...required]);

  for (const name of names) {
    const low = name.toLowerCase();
    if (low === "taskid" || low === "task_id" || low === "id") {
      if (task.id) args[name] = String(task.id);
    } else if (low === "projectid" || low === "project_id" || low === "listid" || low === "list_id") {
      const pid = task.projectId || raw.projectId || raw.project_id || raw.listId || raw.list_id;
      if (pid) args[name] = String(pid);
    }
  }
  if (!Object.keys(args).length && task?.id) {
    args.taskId = String(task.id);
  }
  return args;
}

function extractMcpText(result) {
  if (!result || !Array.isArray(result.content)) return "";
  return result.content
    .map((c) => (c && typeof c.text === "string" ? c.text : ""))
    .filter(Boolean)
    .join("\n");
}

function collectDicts(value, out) {
  if (!value) return;
  if (Array.isArray(value)) {
    for (const item of value) collectDicts(item, out);
  } else if (typeof value === "object") {
    out.push(value);
    for (const child of Object.values(value)) collectDicts(child, out);
  }
}

function extractDidaTasks(result) {
  const candidates = [];
  collectDicts(result, candidates);
  const text = extractMcpText(result);
  if (text) {
    try {
      collectDicts(JSON.parse(text), candidates);
    } catch {
      // text may not be pure JSON
    }
  }

  const seen = new Set();
  const tasks = [];
  for (const raw of candidates) {
    const id = strVal(raw.id ?? raw.taskId ?? raw.task_id);
    const title = strVal(raw.title ?? raw.name);
    if (!id || !title || seen.has(id)) continue;
    // Skip project objects that lack task signals when clearly a project wrapper
    if (Array.isArray(raw.tasks) && !raw.startDate && !raw.dueDate && !raw.projectId) continue;
    seen.add(id);

    tasks.push({
      id,
      title,
      note: strVal(raw.content ?? raw.description ?? raw.desc) || "",
      projectId: strVal(raw.projectId ?? raw.project_id ?? raw.listId ?? raw.list_id) || "",
      projectName: strVal(raw.projectName ?? raw.listName ?? raw.project_name) || "滴答清单",
      startDate: strVal(raw.startDate ?? raw.start_date ?? raw.startTime ?? raw.start_time) || "",
      dueDate: strVal(raw.dueDate ?? raw.due_date ?? raw.dueTime ?? raw.due_time) || "",
      isAllDay: raw.isAllDay === true || raw.is_all_day === true,
      priority: Number(raw.priority) || 0,
      status: Number(raw.status) || 0,
      timeZone: strVal(raw.timeZone ?? raw.timezone ?? raw.time_zone) || "Asia/Shanghai",
      raw: {
        id,
        projectId: strVal(raw.projectId ?? raw.project_id ?? raw.listId ?? raw.list_id) || "",
      },
    });
  }
  return tasks;
}

function strVal(v) {
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  return "";
}

function maskToken(token) {
  if (!token || token.length < 8) return "****";
  return `${token.slice(0, 4)}••••${token.slice(-4)}`;
}

/* ============ 主入口 ============ */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env, request) });
    }

    // 主页：从 KV 托管 LinkBun 水彩烘焙工具箱单页应用
    if ((url.pathname === "/" || url.pathname === "/index.html") && request.method === "GET") {
      if (!env.LINKBUN_KV) {
        return new Response("KV namespace LINKBUN_KV is not bound", { status: 503 });
      }
      const html = await env.LINKBUN_KV.get(KV_SITE_KEY, "text");
      if (!html) {
        return new Response("LinkBun site is initializing... Please upload index.html via PUT /api/site.", {
          status: 503,
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
      return new Response(html, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=60",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    // 公开健康检查（不暴露数据）
    if (url.pathname === "/health") {
      return jsonResponse({ ok: true, service: "linkbun", version: 5, features: ["bookmarks", "planner", "dida-mcp"] }, 200, env, request);
    }

    // 仅允许受保护的 API 路由
    const isApi =
      url.pathname === "/api/data" ||
      url.pathname === "/api/site" ||
      url.pathname === "/api/planner" ||
      url.pathname.startsWith("/api/dida/");

    if (!isApi) {
      return jsonResponse({ ok: false, error: "Not Found" }, 404, env, request);
    }

    if (!env.LINKBUN_KV) {
      return jsonResponse({ ok: false, error: "KV namespace LINKBUN_KV is not bound" }, 503, env, request);
    }
    if (!env.SYNC_SECRET) {
      return jsonResponse({ ok: false, error: "SYNC_SECRET is not configured on Worker" }, 503, env, request);
    }

    // 口令鉴权
    const token = extractBearerToken(request);
    const authorized = await verifySecret(token, env.SYNC_SECRET);
    if (!authorized) {
      return jsonResponse({ ok: false, error: "口令校验失败（Unauthorized）" }, 401, env, request);
    }

    // 1. 更新托管站点 HTML
    if (url.pathname === "/api/site") {
      if (request.method !== "PUT") {
        return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405, env, request);
      }
      const html = await request.text();
      const bytes = new TextEncoder().encode(html).length;
      if (bytes > MAX_SITE_BYTES) {
        return jsonResponse({ ok: false, error: "站点页面体积超出 2MB 上限" }, 413, env, request);
      }
      const trimmed = html.trimStart().toLowerCase();
      if (!trimmed.startsWith("<!doctype html") && !trimmed.startsWith("<html")) {
        return jsonResponse({ ok: false, error: "内容不是有效的 HTML 文档" }, 400, env, request);
      }
      await env.LINKBUN_KV.put(KV_SITE_KEY, html);
      return jsonResponse({ ok: true, bytes, updatedAt: Date.now() }, 200, env, request);
    }

    // 2. 书签工具箱 KV 双向同步
    if (url.pathname === "/api/data") {
      if (request.method === "GET") {
        const stored = await env.LINKBUN_KV.get(KV_DATA_KEY, "json");
        if (!stored) {
          return jsonResponse({ ok: true, empty: true, updatedAt: 0, data: null }, 200, env, request);
        }
        return jsonResponse(
          {
            ok: true,
            empty: false,
            updatedAt: Number(stored.updatedAt) || 0,
            data: stored.data || null,
          },
          200,
          env,
          request
        );
      }

      if (request.method === "PUT") {
        const rawText = await request.text();
        if (new TextEncoder().encode(rawText).length > MAX_PAYLOAD_BYTES) {
          return jsonResponse({ ok: false, error: "数据体积超出 512KB 上限" }, 413, env, request);
        }
        let body;
        try {
          body = JSON.parse(rawText);
        } catch {
          return jsonResponse({ ok: false, error: "请求体不是有效 JSON" }, 400, env, request);
        }
        const cleanData = sanitizePayload(body.data);
        if (!cleanData) {
          return jsonResponse({ ok: false, error: "缺少有效的 breads 数据数组" }, 400, env, request);
        }
        const force = Boolean(body.force);
        const baseUpdatedAt = Number(body.baseUpdatedAt) || 0;
        const existing = await env.LINKBUN_KV.get(KV_DATA_KEY, "json");
        if (!force && existing && Number(existing.updatedAt) > baseUpdatedAt) {
          return jsonResponse(
            {
              ok: false,
              conflict: true,
              error: "云端已有更新版本，请先拉取或选择强制推送",
              serverUpdatedAt: Number(existing.updatedAt),
            },
            409,
            env,
            request
          );
        }
        const updatedAt = Date.now();
        await env.LINKBUN_KV.put(KV_DATA_KEY, JSON.stringify({ updatedAt, data: cleanData }));
        return jsonResponse({ ok: true, updatedAt }, 200, env, request);
      }
      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405, env, request);
    }

    // 3. 计划面板（每日时间轴 + DIY 贴纸 + 本地待办）KV 双向同步
    if (url.pathname === "/api/planner") {
      if (request.method === "GET") {
        const stored = await env.LINKBUN_KV.get(KV_PLANNER_KEY, "json");
        if (!stored) {
          return jsonResponse({ ok: true, empty: true, updatedAt: 0, data: null }, 200, env, request);
        }
        return jsonResponse(
          {
            ok: true,
            empty: false,
            updatedAt: Number(stored.updatedAt) || 0,
            data: stored.data || null,
          },
          200,
          env,
          request
        );
      }

      if (request.method === "PUT") {
        const rawText = await request.text();
        if (new TextEncoder().encode(rawText).length > MAX_PLANNER_BYTES) {
          return jsonResponse({ ok: false, error: "计划画布数据超出 1.5MB 上限（可适当减少大图贴纸）" }, 413, env, request);
        }
        let body;
        try {
          body = JSON.parse(rawText);
        } catch {
          return jsonResponse({ ok: false, error: "请求体不是有效 JSON" }, 400, env, request);
        }
        const cleanData = sanitizePlannerPayload(body.data);
        if (!cleanData) {
          return jsonResponse({ ok: false, error: "计划画布数据格式无效" }, 400, env, request);
        }
        const force = Boolean(body.force);
        const baseUpdatedAt = Number(body.baseUpdatedAt) || 0;
        const existing = await env.LINKBUN_KV.get(KV_PLANNER_KEY, "json");
        if (!force && existing && Number(existing.updatedAt) > baseUpdatedAt) {
          return jsonResponse(
            {
              ok: false,
              conflict: true,
              error: "云端计划画布已有更新版本，请刷新同步",
              serverUpdatedAt: Number(existing.updatedAt),
            },
            409,
            env,
            request
          );
        }
        const updatedAt = Date.now();
        await env.LINKBUN_KV.put(KV_PLANNER_KEY, JSON.stringify({ updatedAt, data: cleanData }));
        return jsonResponse({ ok: true, updatedAt }, 200, env, request);
      }
      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405, env, request);
    }

    // 4. 滴答清单官方 Streamable HTTP MCP 代理
    if (url.pathname === "/api/dida/token") {
      if (request.method === "GET") {
        const stored = await env.LINKBUN_KV.get(KV_DIDA_TOKEN_KEY, "json");
        if (!stored || !stored.token) {
          return jsonResponse({ ok: true, connected: false, maskedToken: "", tools: [], updatedAt: 0 }, 200, env, request);
        }
        return jsonResponse(
          {
            ok: true,
            connected: true,
            maskedToken: maskToken(stored.token),
            tools: Array.isArray(stored.tools) ? stored.tools : [],
            updatedAt: Number(stored.updatedAt) || 0,
          },
          200,
          env,
          request
        );
      }

      if (request.method === "PUT") {
        let body;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ ok: false, error: "请求体不是有效 JSON" }, 400, env, request);
        }
        const didaToken = String(body.token || "").trim();
        if (!didaToken) {
          return jsonResponse({ ok: false, error: "请输入滴答清单 API 口令" }, 400, env, request);
        }
        try {
          const client = new DidaMcpClient(didaToken);
          await client.ensureInitialized();
          const record = {
            token: didaToken,
            tools: client.toolNames,
            updatedAt: Date.now(),
          };
          await env.LINKBUN_KV.put(KV_DIDA_TOKEN_KEY, JSON.stringify(record));
          return jsonResponse(
            {
              ok: true,
              connected: true,
              maskedToken: maskToken(didaToken),
              tools: client.toolNames,
              updatedAt: record.updatedAt,
            },
            200,
            env,
            request
          );
        } catch (err) {
          return jsonResponse({ ok: false, error: err.message || "连接滴答清单 MCP 失败" }, err.status || 502, env, request);
        }
      }

      if (request.method === "DELETE") {
        await env.LINKBUN_KV.delete(KV_DIDA_TOKEN_KEY);
        return jsonResponse({ ok: true, connected: false }, 200, env, request);
      }

      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405, env, request);
    }

    // 其余 /api/dida/* 接口需要先有已绑定的滴答口令
    const didaCfg = await env.LINKBUN_KV.get(KV_DIDA_TOKEN_KEY, "json");
    if (!didaCfg || !didaCfg.token) {
      return jsonResponse({ ok: false, code: "DIDA_NOT_CONFIGURED", error: "尚未配置滴答清单 API 口令" }, 400, env, request);
    }

    const client = new DidaMcpClient(didaCfg.token);

    try {
      if (url.pathname === "/api/dida/schemas" && request.method === "GET") {
        await client.ensureInitialized();
        const picked = {};
        for (const k of ["create_task", "update_task", "complete_task", "delete_task", "list_undone_tasks_by_time_query", "list_undone_tasks_by_date"]) {
          if (client.toolSchemas[k]) picked[k] = client.toolSchemas[k];
        }
        return jsonResponse({ ok: true, schemas: picked }, 200, env, request);
      }

      if (url.pathname === "/api/dida/tasks" && request.method === "GET") {
        const scope = url.searchParams.get("scope") || "today";
        const tasks = await client.fetchTasks(scope);
        return jsonResponse({ ok: true, scope, tasks, tools: client.toolNames, syncedAt: Date.now() }, 200, env, request);
      }

      if (url.pathname === "/api/dida/task" && request.method === "POST") {
        const body = await request.json();
        if (!body || !String(body.title || "").trim()) {
          return jsonResponse({ ok: false, error: "任务标题不能为空" }, 400, env, request);
        }
        const out = await client.createTask(body);
        return jsonResponse({ ok: true, task: out.task, tools: client.toolNames }, 200, env, request);
      }

      if (url.pathname === "/api/dida/task/complete" && request.method === "POST") {
        const body = await request.json();
        if (!body || !body.id) {
          return jsonResponse({ ok: false, error: "缺少任务 ID" }, 400, env, request);
        }
        await client.completeTask(body);
        return jsonResponse({ ok: true, id: String(body.id) }, 200, env, request);
      }

      if (url.pathname === "/api/dida/task/update" && request.method === "POST") {
        const body = await request.json();
        if (!body || !body.id) {
          return jsonResponse({ ok: false, error: "缺少任务 ID" }, 400, env, request);
        }
        await client.updateTask(body);
        return jsonResponse({ ok: true, id: String(body.id) }, 200, env, request);
      }

      if (url.pathname === "/api/dida/task/delete" && request.method === "POST") {
        const body = await request.json();
        if (!body || !body.id) {
          return jsonResponse({ ok: false, error: "缺少任务 ID" }, 400, env, request);
        }
        await client.deleteTask(body);
        return jsonResponse({ ok: true, id: String(body.id) }, 200, env, request);
      }

      return jsonResponse({ ok: false, error: "Not Found" }, 404, env, request);
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message || "滴答清单 MCP 调用失败" }, err.status || 502, env, request);
    }
  },
};
