/**
 * LinkBun All-in-One Cloudflare Worker (同源网页托管 + KV 云端同步)
 *
 * 必需绑定：
 * - KV Namespace: LINKBUN_KV（存储站点 HTML 与用户书签状态）
 * - Secret 环境变量: SYNC_SECRET（访问口令，切勿硬编码在代码中）
 * 可选环境变量：
 * - ALLOWED_ORIGIN（默认同源或请求 Origin）
 */

const KV_DATA_KEY = "linkbun:state:v1";
const KV_SITE_KEY = "linkbun:site:html";
const MAX_PAYLOAD_BYTES = 512 * 1024; // 512 KB
const MAX_SITE_BYTES = 2 * 1024 * 1024; // 2 MB

function corsHeaders(env, request) {
  const configured = env.ALLOWED_ORIGIN && env.ALLOWED_ORIGIN.trim();
  const origin = request.headers.get("Origin") || "*";
  const allowOrigin = configured || (origin !== "null" ? origin : "*");
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 预检请求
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
      return jsonResponse({ ok: true, service: "linkbun", version: 2 }, 200, env, request);
    }

    if (url.pathname !== "/api/data" && url.pathname !== "/api/site") {
      return jsonResponse({ ok: false, error: "Not Found" }, 404, env, request);
    }

    // 服务端配置自检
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

    // 更新托管站点 HTML（需口令鉴权，不影响用户数据）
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

    // 读取云端数据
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

    // 写入云端数据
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

      // 乐观锁：若云端已有更新版本且本次非强制推送，拒绝静默覆盖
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
      await env.LINKBUN_KV.put(
        KV_DATA_KEY,
        JSON.stringify({ updatedAt, data: cleanData })
      );

      return jsonResponse({ ok: true, updatedAt }, 200, env, request);
    }

    return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405, env, request);
  },
};
