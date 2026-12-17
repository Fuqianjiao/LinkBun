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
const KV_NETEASE_AUTH_KEY = "linkbun:netease:auth";
const KV_IDEAS_KEY = "linkbun:ideas:v1";
const KV_FLOMO_CFG_KEY = "linkbun:flomo:cfg";
const KV_MEDIA_PREFIX = "linkbun:media:";

const MAX_PAYLOAD_BYTES = 512 * 1024; // 512 KB for bookmarks
const MAX_PLANNER_BYTES = 1536 * 1024; // 1.5 MB for timeline + DIY stickers + room tickets
const MAX_IDEAS_BYTES = 1024 * 1024; // 1 MB for inspiration board notes
const MAX_MEDIA_BYTES = 15 * 1024 * 1024; // 15 MB per uploaded image/video in KV
const MAX_SITE_BYTES = 3 * 1024 * 1024; // 3 MB for single-file HTML with watercolor scenes
const DIDA_MCP_ENDPOINT = "https://mcp.dida365.com";
const FLOMO_MCP_ENDPOINT = "https://flomoapp.com/mcp";

async function signMediaId(mediaId, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(String(secret || "")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode("linkbun-media:" + String(mediaId)));
  return Array.from(new Uint8Array(sigBuf)).slice(0, 16).map(b => b.toString(16).padStart(2, "0")).join("");
}

function isSafePublicUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const h = u.hostname.toLowerCase();
    if (
      h === "localhost" ||
      h === "127.0.0.1" ||
      h === "0.0.0.0" ||
      h === "::1" ||
      h.endsWith(".local") ||
      h.endsWith(".internal") ||
      /^10\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
      /^169\.254\./.test(h)
    ) {
      return null;
    }
    return u;
  } catch {
    return null;
  }
}

function decodeHtmlEntitiesBasic(str) {
  return String(str || "")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = parseInt(n, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _;
    })
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchLinkPreview(rawUrl) {
  const u = isSafePublicUrl(rawUrl);
  if (!u) throw new Error("请输入有效的公网 http/https 链接");
  const host = u.hostname.replace(/^www\./, "");
  const fallback = { url: u.toString(), title: host, host, image: "" };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5500);
    const resp = await fetch(u.toString(), {
      method: "GET",
      redirect: "follow",
      signal: ctrl.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      },
    });
    clearTimeout(timer);
    if (!resp.ok) return fallback;
    const ct = (resp.headers.get("content-type") || "").toLowerCase();
    if (!ct.includes("text/html") && !ct.includes("application/xhtml")) return fallback;
    const reader = resp.body && resp.body.getReader ? resp.body.getReader() : null;
    let html = "";
    if (reader) {
      const dec = new TextDecoder("utf-8", { fatal: false });
      let total = 0;
      while (total < 65536) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        html += dec.decode(value, { stream: true });
      }
      try { await reader.cancel(); } catch {}
    } else {
      html = (await resp.text()).slice(0, 65536);
    }
    const ogTitle =
      html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i)?.[1] ||
      html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1] ||
      "";
    let ogImage =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1] ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i)?.[1] ||
      "";
    if (ogImage && ogImage.startsWith("//")) ogImage = u.protocol + ogImage;
    else if (ogImage && ogImage.startsWith("/")) ogImage = u.origin + ogImage;
    if (ogImage && !/^https?:\/\//i.test(ogImage)) ogImage = "";
    const title = decodeHtmlEntitiesBasic(ogTitle).slice(0, 120) || host;
    return { url: u.toString(), title, host, image: ogImage };
  } catch {
    return fallback;
  }
}

function flomoMd5Hex(str) {
  const bytes = new TextEncoder().encode(String(str));
  const len = bytes.length;
  const wordsLen = (((len + 8) >>> 6) + 1) << 4;
  const words = new Uint32Array(wordsLen);
  for (let i = 0; i < len; i++) words[i >>> 2] |= bytes[i] << ((i & 3) << 3);
  words[len >>> 2] |= 0x80 << ((len & 3) << 3);
  words[wordsLen - 2] = (len << 3) >>> 0;
  words[wordsLen - 1] = len >>> 29;
  const s = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (let i = 0; i < wordsLen; i += 16) {
    let A = a0, B = b0, C = c0, D = d0;
    for (let j = 0; j < 64; j++) {
      let F, g;
      if (j < 16) { F = (B & C) | (~B & D); g = j; }
      else if (j < 32) { F = (D & B) | (~D & C); g = (5 * j + 1) & 15; }
      else if (j < 48) { F = B ^ C ^ D; g = (3 * j + 5) & 15; }
      else { F = C ^ (B | ~D); g = (7 * j) & 15; }
      F = (F + A + K[j] + words[i + g]) >>> 0;
      A = D; D = C; C = B;
      B = (B + ((F << s[j]) | (F >>> (32 - s[j])))) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, a0, true); dv.setUint32(4, b0, true); dv.setUint32(8, c0, true); dv.setUint32(12, d0, true);
  return Array.from(out).map(b => b.toString(16).padStart(2, "0")).join("");
}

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

  let room = undefined;
  if (raw.room && typeof raw.room === "object") {
    const r = raw.room;
    const validScenes = ["carnival", "farm", "rainynight", "atelier"];
    const validAmb = ["off", "rain", "cafe", "fire", "chime"];
    room = {
      scene: validScenes.includes(r.scene) ? r.scene : "carnival",
      brightness: Math.max(0.35, Math.min(1.15, Number(r.brightness) || 0.78)),
      uiOpacity: Math.max(0.55, Math.min(1, Number(r.uiOpacity) || 0.9)),
      ambient: validAmb.includes(r.ambient) ? r.ambient : "off",
      ambientVol: Math.max(0, Math.min(1, Number(r.ambientVol ?? 0.38))),
      notes: Array.isArray(r.notes)
        ? r.notes.slice(0, 12).map((n) => ({
            id: String(n.id || "").slice(0, 48),
            text: String(n.text || "").slice(0, 120),
            pin: ["blush", "matcha", "gold", "sky"].includes(n.pin) ? n.pin : "blush",
            rotate: Math.max(-8, Math.min(8, Number(n.rotate) || 0)),
          }))
        : [],
      tickets: Array.isArray(r.tickets)
        ? r.tickets.slice(0, 240).map((tk) => ({
            id: String(tk.id || "").slice(0, 64),
            date: /^\d{4}-\d{2}-\d{2}$/.test(String(tk.date || "")) ? String(tk.date) : "",
            time: String(tk.time || "").slice(0, 16),
            minutes: Math.max(1, Math.min(600, Math.round(Number(tk.minutes) || 25))),
            scene: validScenes.includes(tk.scene) ? tk.scene : "carnival",
            sceneName: String(tk.sceneName || "游园会小舞台").slice(0, 24),
            title: String(tk.title || "沉静专注时刻").slice(0, 60),
            motif: String(tk.motif || "carnival").slice(0, 24),
            patch: ["burgundy", "forest", "cocoa", "plum"].includes(tk.patch) ? tk.patch : "burgundy",
            createdAt: Number(tk.createdAt) || Date.now(),
          }))
        : [],
      podcasts: Array.isArray(r.podcasts)
        ? r.podcasts.slice(0, 30).map((p) => ({
            id: String(p.id || "").slice(0, 64),
            url: String(p.url || "").slice(0, 300),
            title: String(p.title || "").slice(0, 120),
            podcastName: String(p.podcastName || "小宇宙播客").slice(0, 60),
            cover: String(p.cover || "").slice(0, 400),
            audioUrl: String(p.audioUrl || "").slice(0, 500),
          }))
        : [],
      playlists: Array.isArray(r.playlists)
        ? r.playlists.slice(0, 30).map((pl) => ({
            id: String(pl.id || "").slice(0, 64),
            name: String(pl.name || "网易云音乐").slice(0, 60),
            type: ["0", "2", "1"].includes(String(pl.type)) ? String(pl.type) : "0",
            neteaseId: String(pl.neteaseId || "").replace(/\D/g, "").slice(0, 20),
            url: String(pl.url || "").slice(0, 300),
          }))
        : [],
    };
  }

  return room ? { days, localTasks, room } : { days, localTasks };
}

function unescapeHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

function extractMetaContent(html, propName) {
  const esc = propName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const r1 = new RegExp(`<meta[^>]+(?:property|name)=["']${esc}["'][^>]+content=["']([^"']+)["']`, "i");
  const r2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${esc}["']`, "i");
  const m = html.match(r1) || html.match(r2);
  return m ? unescapeHtmlEntities(m[1]) : "";
}

function stripCdata(str) {
  return unescapeHtmlEntities(String(str || "").replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i, "$1").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
}

function extractXmlTag(xml, tagNames) {
  for (const tag of tagNames) {
    const esc = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = xml.match(new RegExp(`<${esc}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${esc}>`, "i"));
    if (m && m[1]) {
      const val = stripCdata(m[1]);
      if (val) return val;
    }
  }
  return "";
}

function isSafePublicHttpUrl(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || "").trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.port && u.port !== "80" && u.port !== "443") return null;
  const host = u.hostname.toLowerCase();
  if (!host || !host.includes(".") || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split(".").map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return null;
    if (parts[0] === 169 && parts[1] === 254) return null;
    if (parts[0] === 192 && parts[1] === 168) return null;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return null;
  }
  if (host.startsWith("[") || host.includes(":")) return null;
  return u;
}

async function resolveXiaoyuzhouEpisode(rawUrl) {
  let u;
  try {
    u = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error("请输入有效的小宇宙单集链接");
  }
  const host = u.hostname.toLowerCase();
  if (host !== "www.xiaoyuzhoufm.com" && host !== "xiaoyuzhoufm.com") {
    throw new Error("仅支持小宇宙官网单集链接（xiaoyuzhoufm.com/episode/...）");
  }
  const epMatch = u.pathname.match(/^\/episode\/([a-zA-Z0-9_-]+)/);
  if (!epMatch) {
    throw new Error("请粘贴具体单集链接（包含 /episode/）");
  }
  const canonicalUrl = `https://www.xiaoyuzhoufm.com/episode/${epMatch[1]}`;

  let html = "";
  let lastStatus = 0;
  let audioUrl = "";
  let title = "";
  let cover = "";
  let podcastName = "";

  // 通路 1：优先通过 Microlink 公开元信息接口提取 og:audio / title / cover / description
  try {
    const mlUrl =
      `https://api.microlink.io/?url=${encodeURIComponent(canonicalUrl)}` +
      `&data.audioUrl.selector=${encodeURIComponent('meta[property="og:audio"]')}` +
      `&data.audioUrl.attr=content`;
    const mlRes = await fetch(mlUrl, {
      headers: { Accept: "application/json", "User-Agent": "LinkBun/1.0" },
    });
    lastStatus = mlRes.status;
    if (mlRes.ok) {
      const ml = await mlRes.json().catch(() => ({}));
      const d = ml?.data || {};
      if (d.audioUrl && /^https?:\/\//i.test(String(d.audioUrl))) audioUrl = String(d.audioUrl);
      if (d.title) title = String(d.title);
      if (d.image?.url) cover = String(d.image.url);
      if (d.description) {
        const pm = String(d.description).match(/听《([^》]+)》/);
        if (pm) podcastName = pm[1].trim();
      }
    }
  } catch {}

  // 通路 2：若未取到音频直链，尝试公开只读 HTML 渲染通道
  if (!audioUrl) {
    try {
      const mirrorRes = await fetch(`https://r.jina.ai/${canonicalUrl}`, {
        method: "GET",
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
          "X-Return-Format": "html",
        },
        redirect: "follow",
      });
      lastStatus = mirrorRes.status;
      if (mirrorRes.ok) {
        const txt = await mirrorRes.text();
        if (txt && txt.length > 500) html = txt;
      }
    } catch {}
  }

  // 通路 3：直连小宇宙页面兜底
  if (!audioUrl && !html) {
    try {
      const res = await fetch(canonicalUrl, {
        method: "GET",
        headers: {
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "zh-CN,zh-Hans;q=0.9",
          Referer: "https://www.xiaoyuzhoufm.com/",
        },
        redirect: "follow",
      });
      lastStatus = res.status;
      if (res.ok) html = await res.text();
    } catch {}
  }

  if (!audioUrl && html) {
    audioUrl = extractMetaContent(html, "og:audio");
    if (!title) title = extractMetaContent(html, "og:title");
    if (!cover) cover = extractMetaContent(html, "og:image");

    // 备选 1: JSON-LD
    if (!audioUrl || !title || !podcastName) {
      const ldMatches = html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
      for (const m of ldMatches) {
        try {
          const obj = JSON.parse(m[1].trim());
          if (!audioUrl && obj?.associatedMedia?.contentUrl) audioUrl = String(obj.associatedMedia.contentUrl);
          if (!title && obj?.name) title = String(obj.name);
          if (!podcastName && obj?.partOfSeries?.name) podcastName = String(obj.partOfSeries.name);
        } catch {}
      }
    }

    // 备选 2: __NEXT_DATA__
    const nextMatch = html.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
    if (nextMatch) {
      try {
        const nd = JSON.parse(nextMatch[1]);
        const ep = nd?.props?.pageProps?.episode || nd?.props?.pageProps?.data?.episode;
        if (ep) {
          if (!audioUrl) audioUrl = String(ep.media?.source?.url || ep.enclosure?.url || "");
          if (!title && ep.title) title = String(ep.title);
          if (!cover) cover = String(ep.image?.picUrl || ep.podcast?.image?.picUrl || "");
          if (!podcastName && ep.podcast?.title) podcastName = String(ep.podcast.title);
        }
      } catch {}
    }

    // 备选 3: 从 og:description 提取《节目名》
    if (!podcastName) {
      const desc = extractMetaContent(html, "og:description") || extractMetaContent(html, "description");
      const podMatch = desc.match(/听《([^》]+)》/);
      if (podMatch) podcastName = podMatch[1].trim();
    }

    // 备选 4: xyzcdn 直链正则兜底
    if (!audioUrl) {
      const cdnMatch = html.match(/https:\/\/media\.xyzcdn\.net\/[^"'\s<>)]+\.(?:m4a|mp3)(?:\?[^"'\s<>)]*)?/i);
      if (cdnMatch) audioUrl = unescapeHtmlEntities(cdnMatch[0]);
    }
  }

  // 通路 3：若仍无音频直链，通过公开元信息接口把链接转为「节目名 + 单集标题」再转查官方 RSS
  if (!audioUrl) {
    try {
      if (!title || !podcastName) {
        const mlRes = await fetch(`https://api.microlink.io/?url=${encodeURIComponent(canonicalUrl)}`, {
          headers: { Accept: "application/json" },
        });
        if (mlRes.ok) {
          const ml = await mlRes.json().catch(() => ({}));
          if (!title && ml?.data?.title) title = String(ml.data.title);
          if (!cover && ml?.data?.image?.url) cover = String(ml.data.image.url);
          if (!podcastName && ml?.data?.description) {
            const pm = String(ml.data.description).match(/听《([^》]+)》/);
            if (pm) podcastName = pm[1].trim();
          }
        }
      }
      const searchKey = (podcastName || title || "").replace(/（[^）]*）|\([^)]*\)/g, "").trim();
      if (searchKey) {
        const podcasts = await searchPublicPodcasts(searchKey);
        const norm = (s) => String(s || "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
        const targetNorm = norm(title);
        for (const pod of podcasts.slice(0, 3)) {
          try {
            const feed = await resolvePodcastRssFeed(pod.feedUrl);
            const matched = feed.episodes.find((ep) => {
              const epNorm = norm(ep.title);
              return targetNorm && (epNorm.includes(targetNorm) || targetNorm.includes(epNorm));
            });
            if (matched && matched.audioUrl) {
              audioUrl = matched.audioUrl;
              if (!title) title = matched.title;
              if (!podcastName) podcastName = matched.podcastName || pod.name;
              if (!cover) cover = matched.cover || pod.cover;
              break;
            }
          } catch {}
        }
      }
    } catch {}
  }

  if (!audioUrl || !/^https?:\/\//i.test(audioUrl)) {
    throw new Error(
      lastStatus === 403
        ? "未提取到该单集音频直链（可能为付费单集或临时限流），可直接输入播客节目名搜索收听"
        : "未在该单集页面找到公开音频流（可能为付费/下架单集）"
    );
  }

  // 清理 og:title 末尾的 " - 播客名 | 小宇宙"
  if (!podcastName && title.includes(" - ")) {
    const parts = title.split(" - ");
    if (parts.length >= 2) {
      podcastName = parts[parts.length - 1].replace(/\s*\|\s*小宇宙.*$/, "").trim();
      title = parts.slice(0, -1).join(" - ").trim();
    }
  } else {
    title = title.replace(/\s*\|\s*小宇宙.*$/, "").trim();
  }

  return {
    url: canonicalUrl,
    title: (title || "小宇宙单集").slice(0, 120),
    podcastName: (podcastName || "小宇宙播客").slice(0, 60),
    cover: /^https?:\/\//i.test(cover) ? cover.slice(0, 400) : "",
    audioUrl: audioUrl.slice(0, 500),
  };
}

async function searchPublicPodcasts(query) {
  const q = String(query || "").trim();
  if (!q) throw new Error("请输入播客节目名或关键词");
  const endpoint = `https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=podcast&country=cn&limit=10`;
  const res = await fetch(endpoint, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
      Accept: "application/json",
    },
  });
  if (!res.ok) throw new Error(`播客目录搜索失败（HTTP ${res.status}）`);
  const json = await res.json().catch(() => ({}));
  let list = Array.isArray(json.results) ? json.results : [];
  if (!list.length) {
    const fallbackRes = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&media=podcast&limit=10`, {
      headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
    });
    if (fallbackRes.ok) {
      const fbJson = await fallbackRes.json().catch(() => ({}));
      list = Array.isArray(fbJson.results) ? fbJson.results : [];
    }
  }
  return list
    .filter((item) => item && item.feedUrl && isSafePublicHttpUrl(item.feedUrl))
    .slice(0, 8)
    .map((item) => ({
      name: String(item.collectionName || item.trackName || "未命名播客").slice(0, 80),
      artist: String(item.artistName || "").slice(0, 60),
      cover: String(item.artworkUrl600 || item.artworkUrl100 || "").slice(0, 400),
      feedUrl: String(item.feedUrl).slice(0, 500),
      episodeCount: Number(item.trackCount) || 0,
    }));
}

async function resolvePodcastRssFeed(rawFeedUrl) {
  const u = isSafePublicHttpUrl(rawFeedUrl);
  if (!u) throw new Error("请输入有效的公开播客 RSS 链接（仅支持公网 HTTP/HTTPS）");

  const res = await fetch(u.href, {
    method: "GET",
    headers: {
      "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      Accept: "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
      "Accept-Language": "zh-CN,zh;q=0.9",
    },
    redirect: "follow",
  });
  if (!res.ok) throw new Error(`无法读取播客 RSS 源（HTTP ${res.status}）`);
  const xml = (await res.text()).slice(0, 2_500_000);
  if (!/<rss[\s>]|<feed[\s>]|<channel[\s>]/i.test(xml)) {
    throw new Error("该链接不是有效的播客 RSS Feed");
  }

  const headXml = xml.split(/<item[\s>]/i)[0] || xml;
  const podcastName = extractXmlTag(headXml, ["title"]) || "公开播客";
  const imgAttr = headXml.match(/<itunes:image[^>]+href=["']([^"']+)["']/i);
  const imgTag = extractXmlTag(headXml, ["url"]);
  const channelCover = unescapeHtmlEntities(imgAttr?.[1] || imgTag || "");

  const itemMatches = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].slice(0, 20);
  const episodes = [];
  for (const m of itemMatches) {
    const block = m[1];
    const encMatch = block.match(/<enclosure[^>]+url=["']([^"']+)["']/i) || block.match(/<media:content[^>]+url=["']([^"']+)["']/i);
    const audioUrl = encMatch ? unescapeHtmlEntities(encMatch[1]) : "";
    if (!audioUrl || !/^https?:\/\//i.test(audioUrl)) continue;
    const title = extractXmlTag(block, ["title", "itunes:title"]) || "未命名单集";
    const pubDate = extractXmlTag(block, ["pubDate"]);
    const duration = extractXmlTag(block, ["itunes:duration"]);
    const epImgMatch = block.match(/<itunes:image[^>]+href=["']([^"']+)["']/i);
    const epCover = unescapeHtmlEntities(epImgMatch?.[1] || "") || channelCover;
    const link = extractXmlTag(block, ["link"]) || u.href;
    episodes.push({
      title: title.slice(0, 120),
      podcastName: podcastName.slice(0, 60),
      cover: /^https?:\/\//i.test(epCover) ? epCover.slice(0, 400) : "",
      audioUrl: audioUrl.slice(0, 500),
      url: /^https?:\/\//i.test(link) ? link.slice(0, 400) : u.href,
      pubDate: pubDate.slice(0, 40),
      duration: duration.slice(0, 20),
    });
  }

  if (!episodes.length) {
    throw new Error("该 RSS 源中未找到可播放的音频单集");
  }

  return {
    feedUrl: u.href,
    podcastName: podcastName.slice(0, 80),
    cover: /^https?:\/\//i.test(channelCover) ? channelCover.slice(0, 400) : "",
    episodes,
  };
}

/* ============ 网易云音乐纯 Web Crypto weapi 代理（扫码登录 + 私有 KV 存 Cookie） ============ */

const NCM_PRESET_KEY = new TextEncoder().encode("0CoJUm6Qyw8W8jud");
const NCM_IV = new TextEncoder().encode("0102030405060708");
const NCM_MODULUS = BigInt(
  "0x00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7"
);
const NCM_EXPONENT = BigInt("0x010001");

function ncmModPow(base, exp, mod) {
  let result = 1n;
  base %= mod;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % mod;
    exp >>= 1n;
    base = (base * base) % mod;
  }
  return result;
}

function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function ncmAesCbcBase64(plainText, keyBytes) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, ["encrypt"]);
  const enc = await crypto.subtle.encrypt({ name: "AES-CBC", iv: NCM_IV }, key, new TextEncoder().encode(plainText));
  return bytesToBase64(new Uint8Array(enc));
}

async function ncmWeapiEncrypt(obj) {
  const text = JSON.stringify(obj);
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const rand = new Uint8Array(16);
  crypto.getRandomValues(rand);
  let sk = "";
  for (let i = 0; i < 16; i++) sk += chars[rand[i] % chars.length];
  const first = await ncmAesCbcBase64(text, NCM_PRESET_KEY);
  const params = await ncmAesCbcBase64(first, new TextEncoder().encode(sk));
  const revBytes = new TextEncoder().encode(sk.split("").reverse().join(""));
  let revHex = "";
  for (const b of revBytes) revHex += b.toString(16).padStart(2, "0");
  const encSecKey = ncmModPow(BigInt("0x" + revHex), NCM_EXPONENT, NCM_MODULUS).toString(16).padStart(256, "0");
  return new URLSearchParams({ params, encSecKey }).toString();
}

function parseNcmSetCookies(headers) {
  const rawList = typeof headers.getSetCookie === "function"
    ? headers.getSetCookie()
    : (headers.get("set-cookie") ? [headers.get("set-cookie")] : []);
  const map = {};
  for (const item of rawList) {
    const first = String(item || "").split(";")[0];
    const eq = first.indexOf("=");
    if (eq > 0) {
      const k = first.slice(0, eq).trim();
      const v = first.slice(eq + 1).trim();
      if (k && v) map[k] = v;
    }
  }
  return map;
}

async function ncmWeapiCall(path, data = {}, authRecord = null) {
  const csrf = authRecord?.csrf || "";
  const body = await ncmWeapiEncrypt({ ...data, csrf_token: csrf });
  const cookieParts = ["os=pc", "appver=2.9.7"];
  if (authRecord?.musicU) cookieParts.push(`MUSIC_U=${authRecord.musicU}`);
  if (csrf) cookieParts.push(`__csrf=${csrf}`);
  const target = `https://music.163.com/weapi${path}${csrf ? `?csrf_token=${encodeURIComponent(csrf)}` : ""}`;
  const res = await fetch(target, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Referer: "https://music.163.com/",
      Origin: "https://music.163.com",
      "X-Real-IP": "116.25.146.177",
      "X-Forwarded-For": "116.25.146.177",
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      Cookie: cookieParts.join("; "),
    },
    body,
  });
  const cookies = parseNcmSetCookies(res.headers);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(json.message || json.msg || `网易云接口 HTTP ${res.status}`);
  }
  return { json, cookies };
}

function normalizeNcmTrack(t) {
  if (!t || !t.id) return null;
  const artists = Array.isArray(t.ar)
    ? t.ar.map((a) => a.name).filter(Boolean).join(" / ")
    : (Array.isArray(t.artists) ? t.artists.map((a) => a.name).filter(Boolean).join(" / ") : "");
  const coverRaw = t.al?.picUrl || t.album?.picUrl || "";
  return {
    id: String(t.id),
    name: String(t.name || "未命名歌曲").slice(0, 80),
    artists: String(artists || "未知歌手").slice(0, 60),
    album: String(t.al?.name || t.album?.name || "").slice(0, 60),
    cover: coverRaw ? String(coverRaw).replace(/^http:\/\//i, "https://") + "?param=140y140" : "",
    duration: Math.round((Number(t.dt || t.duration) || 0) / 1000),
    fee: Number(t.fee) || 0,
  };
}

/* ============ 滴答清单官方 Streamable HTTP MCP 客户端（对齐 DidaFloat 协议） ============ */

class DidaMcpClient {
  constructor(token, endpoint = DIDA_MCP_ENDPOINT, label = "滴答清单") {
    this.token = token;
    this.endpoint = endpoint;
    this.label = label;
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
        const err = new Error(`${this.label} API 口令无效或已过期，请重新填写`);
        err.status = 401;
        throw err;
      }
      const text = await res.text().catch(() => "");
      const err = new Error(`${this.label} MCP 请求失败（HTTP ${res.status}）${text ? ": " + text.slice(0, 120) : ""}`);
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
      throw new Error(`无法解析${this.label} MCP SSE 响应`);
    }

    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`无法解析${this.label} MCP JSON 响应`);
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

function cleanFlomoHtmlToText(html) {
  return String(html || "")
    .replace(/<\/p>\s*<p[^>]*>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .trim();
}

function normalizeFlomoMemoList(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : (Array.isArray(raw?.memos) ? raw.memos
      : (Array.isArray(raw?.data) ? raw.data
        : (Array.isArray(raw?.items) ? raw.items
          : (Array.isArray(raw?.results) ? raw.results : []))));
  const out = [];
  for (const m of arr) {
    if (!m || typeof m !== "object") continue;
    const rawContent = m.content ?? m.text ?? m.body ?? m.memo ?? "";
    const text = cleanFlomoHtmlToText(rawContent);
    if (!text) continue;
    const slug = String(m.slug || m.id || m.memo_id || "").trim();
    const rawTime = m.created_at || m.createdAt || m.updated_at || m.updatedAt || m.time || "";
    let createdAt = Date.now();
    if (typeof rawTime === "number" && rawTime > 0) {
      createdAt = rawTime < 1e12 ? rawTime * 1000 : rawTime;
    } else if (typeof rawTime === "string" && rawTime.trim()) {
      const parsed = Date.parse(rawTime.replace(" ", "T"));
      if (Number.isFinite(parsed)) createdAt = parsed;
    }
    const tags = Array.isArray(m.tags) ? m.tags.map((t) => String(t).replace(/^#/, "").trim()).filter(Boolean) : [];
    out.push({ slug, text, tags, createdAt });
  }
  return out;
}

class FlomoMcpClient extends DidaMcpClient {
  constructor(token) {
    super(token, FLOMO_MCP_ENDPOINT, "flomo");
  }

  async pushMemo(content, slug = "") {
    await this.ensureInitialized();
    const isUpdate = Boolean(slug && !String(slug).startsWith("pushed-"));
    const tool = isUpdate
      ? this.pickTool(["update_memo", "memo_update", "edit_memo", "update_note"])
      : null;
    const createTool = tool || this.pickTool([
      "create_memo", "memo_create", "write_memo", "write_note", "add_memo", "save_memo", "create_note", "post_memo",
    ]);
    if (!createTool) {
      throw new Error(`flomo MCP 未暴露写入工具（可用工具：${this.toolNames.join(", ")}）`);
    }
    const schema = this.toolSchemas[createTool] || {};
    const props = schema.properties || {};
    const args = {};
    const contentKey = Object.keys(props).find((k) => /^(content|text|memo|body|note)$/i.test(k)) || "content";
    args[contentKey] = content;
    if (tool && isUpdate) {
      const idKey = Object.keys(props).find((k) => /^(slug|memo_slug|id|memo_id)$/i.test(k));
      if (idKey) args[idKey] = slug;
    }
    const result = await this.callTool(createTool, args);
    const txt = extractMcpText(result);
    let parsed = null;
    try { parsed = JSON.parse(txt); } catch {}
    const outSlug =
      parsed?.slug ||
      parsed?.memo?.slug ||
      parsed?.data?.slug ||
      parsed?.id ||
      (txt.match(/slug["']?\s*[:=]\s*["']?([A-Za-z0-9_-]{4,40})/i)?.[1] || "");
    return { slug: outSlug || slug || "", rawText: txt };
  }

  async pullMemos(limit = 50) {
    await this.ensureInitialized();
    const readTool = this.pickTool([
      "list_memos", "get_memos", "recent_memos", "get_recent_memos", "search_memos", "memo_search", "read_memos", "list_notes", "search_notes",
    ]);
    if (!readTool) {
      throw new Error(`flomo MCP 未暴露读取/搜索工具（可用工具：${this.toolNames.join(", ")}）`);
    }
    const schema = this.toolSchemas[readTool] || {};
    const props = schema.properties || {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    const args = {};
    for (const key of Object.keys(props)) {
      const low = key.toLowerCase();
      if (low === "limit" || low === "page_size" || low === "size" || low === "count" || low === "top_k") {
        args[key] = limit;
      } else if (low === "offset" || low === "page") {
        args[key] = low === "page" ? 1 : 0;
      } else if ((low === "query" || low === "keyword" || low === "q" || low === "search") && required.includes(key)) {
        args[key] = "";
      }
    }
    let result;
    try {
      result = await this.callTool(readTool, args);
    } catch (err) {
      const qKey = Object.keys(props).find((k) => /^(query|keyword|q|search)$/i.test(k));
      if (qKey) {
        args[qKey] = "#";
        result = await this.callTool(readTool, args);
      } else {
        throw err;
      }
    }
    const txt = extractMcpText(result);
    if (!txt) return [];
    try {
      const parsed = JSON.parse(txt);
      const list = normalizeFlomoMemoList(parsed);
      if (list.length) return list;
    } catch {}
    const jsonMatch = txt.match(/(\[[\s\S]*\]|\{[\s\S]*\})/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[1]);
        const list = normalizeFlomoMemoList(parsed);
        if (list.length) return list;
      } catch {}
    }
    const blocks = txt.split(/\n-{3,}\n|\n{2,}(?=\d+\.\s|\[|\*\*)/).map((b) => b.trim()).filter(Boolean);
    return blocks.slice(0, limit).map((b) => ({
      slug: "",
      text: b.replace(/^\d+\.\s+/, "").trim(),
      tags: [],
      createdAt: Date.now(),
    })).filter((m) => m.text.length >= 2);
  }
}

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
      return jsonResponse({ ok: true, service: "linkbun", version: 12, features: ["bookmarks", "planner", "dida-mcp", "room", "podcast-rss", "netease-auth", "ideas", "flomo", "flomo-mcp", "media", "link-preview", "netease-collected"] }, 200, env, request);
    }

    // 私有签名媒体读取（<img> / <video> 直连，使用 HMAC 签名鉴权，支持视频 Range 分片拖动）
    if (url.pathname.startsWith("/api/media/") && request.method === "GET") {
      if (!env.LINKBUN_KV || !env.SYNC_SECRET) {
        return jsonResponse({ ok: false, error: "Media service not configured" }, 503, env, request);
      }
      const mediaId = decodeURIComponent(url.pathname.slice("/api/media/".length)).trim();
      if (!/^[a-zA-Z0-9_-]{8,64}$/.test(mediaId)) {
        return jsonResponse({ ok: false, error: "Invalid media ID" }, 400, env, request);
      }
      const sig = (url.searchParams.get("sig") || "").trim();
      const expectedSig = await signMediaId(mediaId, env.SYNC_SECRET);
      const bearer = extractBearerToken(request);
      const bearerOk = bearer ? await verifySecret(bearer, env.SYNC_SECRET) : false;
      const sigOk = sig.length === expectedSig.length && (await verifySecret(sig, expectedSig));
      if (!sigOk && !bearerOk) {
        return jsonResponse({ ok: false, error: "媒体访问签名无效（Unauthorized）" }, 401, env, request);
      }
      const kvRes = await env.LINKBUN_KV.getWithMetadata(KV_MEDIA_PREFIX + mediaId, "arrayBuffer");
      if (!kvRes || !kvRes.value) {
        return jsonResponse({ ok: false, error: "媒体文件不存在" }, 404, env, request);
      }
      const buf = kvRes.value;
      const totalLen = buf.byteLength;
      const contentType = (kvRes.metadata && kvRes.metadata.contentType) || "application/octet-stream";
      const baseHeaders = {
        "Content-Type": contentType,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=604800",
        ...corsHeaders(env, request),
      };
      const rangeHeader = request.headers.get("Range");
      if (rangeHeader && /^bytes=\d*-\d*$/i.test(rangeHeader.trim())) {
        const [, startStr, endStr] = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/i);
        let start = startStr ? parseInt(startStr, 10) : 0;
        let end = endStr ? parseInt(endStr, 10) : totalLen - 1;
        if (Number.isNaN(start)) start = 0;
        if (Number.isNaN(end) || end >= totalLen) end = totalLen - 1;
        if (start > end || start >= totalLen) {
          return new Response(null, {
            status: 416,
            headers: { ...baseHeaders, "Content-Range": `bytes */${totalLen}` },
          });
        }
        const slice = buf.slice(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            ...baseHeaders,
            "Content-Range": `bytes ${start}-${end}/${totalLen}`,
            "Content-Length": String(slice.byteLength),
          },
        });
      }
      return new Response(buf, {
        status: 200,
        headers: {
          ...baseHeaders,
          "Content-Length": String(totalLen),
        },
      });
    }

    // 公开白名单只读代理：解析小宇宙单集公开音频元数据（仅限 xiaoyuzhoufm.com/episode/*）
    if (url.pathname === "/api/audio/xiaoyuzhou" && request.method === "GET") {
      const targetUrl = url.searchParams.get("url") || "";
      try {
        const ep = await resolveXiaoyuzhouEpisode(targetUrl);
        return jsonResponse({ ok: true, ...ep }, 200, env, request);
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message || "小宇宙单集解析失败" }, 400, env, request);
      }
    }

    // 公开播客目录搜索（基于 Apple iTunes Search API，返回官方 RSS 源）
    if (url.pathname === "/api/audio/podcast-search" && request.method === "GET") {
      const q = url.searchParams.get("q") || "";
      try {
        const results = await searchPublicPodcasts(q);
        return jsonResponse({ ok: true, results }, 200, env, request);
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message || "播客搜索失败" }, 400, env, request);
      }
    }

    // 公开播客 RSS Feed 解析（仅允许公网 HTTP/HTTPS，返回最新 20 期音频直链）
    if (url.pathname === "/api/audio/rss" && request.method === "GET") {
      const feedUrl = url.searchParams.get("url") || "";
      try {
        const feed = await resolvePodcastRssFeed(feedUrl);
        return jsonResponse({ ok: true, ...feed }, 200, env, request);
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message || "RSS 解析失败" }, 400, env, request);
      }
    }

    // 仅允许受保护的 API 路由
    const isApi =
      url.pathname === "/api/data" ||
      url.pathname === "/api/site" ||
      url.pathname === "/api/planner" ||
      url.pathname === "/api/ideas" ||
      url.pathname === "/api/media" ||
      url.pathname.startsWith("/api/media/") ||
      url.pathname === "/api/link-preview" ||
      url.pathname.startsWith("/api/flomo/") ||
      url.pathname.startsWith("/api/dida/") ||
      url.pathname.startsWith("/api/netease/");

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

    // 2.6 灵感面板 KV 云端同步（linkbun:ideas:v1）
    if (url.pathname === "/api/ideas") {
      if (request.method === "GET") {
        const stored = await env.LINKBUN_KV.get(KV_IDEAS_KEY, "json");
        if (!stored) {
          return jsonResponse({ ok: true, empty: true, updatedAt: 0, ideas: null }, 200, env, request);
        }
        return jsonResponse(
          {
            ok: true,
            empty: false,
            updatedAt: Number(stored.updatedAt) || 0,
            ideas: stored.ideas || null,
          },
          200,
          env,
          request
        );
      }

      if (request.method === "PUT") {
        const rawText = await request.text();
        if (new TextEncoder().encode(rawText).length > MAX_IDEAS_BYTES) {
          return jsonResponse({ ok: false, error: "灵感数据体积超出 1MB 限制" }, 413, env, request);
        }
        let body;
        try {
          body = JSON.parse(rawText);
        } catch {
          return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400, env, request);
        }
        const ideas = body && body.ideas && typeof body.ideas === "object" ? body.ideas : null;
        if (!ideas || !Array.isArray(ideas.items)) {
          return jsonResponse({ ok: false, error: "缺少有效灵感数据结构（items）" }, 400, env, request);
        }
        const updatedAt = Number(body.updatedAt) || Date.now();
        await env.LINKBUN_KV.put(KV_IDEAS_KEY, JSON.stringify({ updatedAt, ideas }));
        return jsonResponse({ ok: true, updatedAt }, 200, env, request);
      }

      return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405, env, request);
    }

    // 2.6.5 私有媒体上传与清理（图片 / 短视频，单文件 <= 15MB，存独立 KV Key）
    if (url.pathname === "/api/media" && request.method === "POST") {
      const allowedMime = new Set([
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/gif",
        "image/avif",
        "video/mp4",
        "video/webm",
        "video/quicktime",
      ]);
      let fileBytes = null;
      let contentType = "";
      let fileName = "";
      const reqCt = (request.headers.get("Content-Type") || "").toLowerCase();
      if (reqCt.includes("multipart/form-data")) {
        let fd;
        try {
          fd = await request.formData();
        } catch {
          return jsonResponse({ ok: false, error: "无法解析上传表单" }, 400, env, request);
        }
        const f = fd.get("file");
        if (!f || typeof f.arrayBuffer !== "function") {
          return jsonResponse({ ok: false, error: "缺少上传文件（file）" }, 400, env, request);
        }
        contentType = String(f.type || "").split(";")[0].trim().toLowerCase();
        fileName = String(f.name || "").slice(0, 120);
        fileBytes = await f.arrayBuffer();
      } else {
        contentType = reqCt.split(";")[0].trim();
        fileName = decodeURIComponent(request.headers.get("X-File-Name") || "").slice(0, 120);
        fileBytes = await request.arrayBuffer();
      }
      if (!allowedMime.has(contentType)) {
        return jsonResponse({ ok: false, error: `不支持的媒体类型：${contentType || "未知"}` }, 415, env, request);
      }
      if (!fileBytes || fileBytes.byteLength === 0) {
        return jsonResponse({ ok: false, error: "上传文件内容为空" }, 400, env, request);
      }
      if (fileBytes.byteLength > MAX_MEDIA_BYTES) {
        return jsonResponse({ ok: false, error: "单个媒体文件不能超过 15 MB（大视频建议直接贴链接）" }, 413, env, request);
      }
      const randBytes = new Uint8Array(8);
      crypto.getRandomValues(randBytes);
      const randHex = Array.from(randBytes).map(b => b.toString(16).padStart(2, "0")).join("");
      const mediaId = `m_${Date.now().toString(36)}_${randHex}`;
      await env.LINKBUN_KV.put(KV_MEDIA_PREFIX + mediaId, fileBytes, {
        metadata: {
          contentType,
          size: fileBytes.byteLength,
          name: fileName,
          createdAt: Date.now(),
        },
      });
      const sig = await signMediaId(mediaId, env.SYNC_SECRET);
      return jsonResponse({
        ok: true,
        mediaId,
        url: `/api/media/${mediaId}?sig=${sig}`,
        contentType,
        size: fileBytes.byteLength,
        name: fileName,
      }, 200, env, request);
    }

    if (url.pathname.startsWith("/api/media/") && request.method === "DELETE") {
      const mediaId = decodeURIComponent(url.pathname.slice("/api/media/".length)).trim();
      if (!/^[a-zA-Z0-9_-]{8,64}$/.test(mediaId)) {
        return jsonResponse({ ok: false, error: "Invalid media ID" }, 400, env, request);
      }
      await env.LINKBUN_KV.delete(KV_MEDIA_PREFIX + mediaId);
      return jsonResponse({ ok: true, deleted: mediaId }, 200, env, request);
    }

    // 2.6.6 网页链接轻预览（提取 <title> / og:title 与域名）
    if (url.pathname === "/api/link-preview" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400, env, request);
      }
      try {
        const meta = await fetchLinkPreview(body && body.url);
        return jsonResponse({ ok: true, ...meta }, 200, env, request);
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message || "链接解析失败" }, 400, env, request);
      }
    }

    // 2.7 flomo 双向同步代理（官方 Streamable HTTP MCP 优先，兼容旧 Webhook）
    if (url.pathname.startsWith("/api/flomo/")) {
      const maskSecret = (val) => {
        const s = String(val || "").trim();
        if (!s) return "";
        if (s.length <= 12) return s.slice(0, 3) + "••••" + s.slice(-2);
        return s.slice(0, 6) + "••••" + s.slice(-4);
      };
      const maskWebhook = (val) => {
        const s = String(val || "").trim();
        if (!s) return "";
        if (s.length <= 16) return maskSecret(s);
        return s.slice(0, 26) + "••••" + s.slice(-4);
      };

      if (url.pathname === "/api/flomo/config") {
        if (request.method === "GET") {
          const cfg = (await env.LINKBUN_KV.get(KV_FLOMO_CFG_KEY, "json")) || {};
          return jsonResponse({
            ok: true,
            hasMcpToken: Boolean(cfg.mcpToken),
            mcpTokenMasked: maskSecret(cfg.mcpToken),
            tools: Array.isArray(cfg.tools) ? cfg.tools : [],
            hasWebhook: Boolean(cfg.webhookUrl),
            hasToken: Boolean(cfg.mcpToken || cfg.accessToken),
            webhookMasked: maskWebhook(cfg.webhookUrl),
            tokenMasked: maskSecret(cfg.mcpToken || cfg.accessToken),
            updatedAt: Number(cfg.updatedAt) || 0,
          }, 200, env, request);
        }

        if (request.method === "PUT") {
          let body;
          try {
            body = await request.json();
          } catch {
            return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400, env, request);
          }
          const existing = (await env.LINKBUN_KV.get(KV_FLOMO_CFG_KEY, "json")) || {};
          let mcpToken = existing.mcpToken || "";
          let tools = Array.isArray(existing.tools) ? existing.tools : [];
          let webhookUrl = existing.webhookUrl || "";
          let accessToken = existing.accessToken || "";

          if (typeof body.mcpToken === "string") {
            const t = body.mcpToken.trim().replace(/^Bearer\s+/i, "");
            if (!t) {
              return jsonResponse({ ok: false, error: "请输入 flomo 官方 MCP Token" }, 400, env, request);
            }
            try {
              const client = new FlomoMcpClient(t);
              await client.ensureInitialized();
              mcpToken = t;
              tools = client.toolNames.slice(0, 20);
            } catch (err) {
              const status = err.status === 401 ? 401 : 502;
              return jsonResponse({ ok: false, error: err.message || "flomo MCP 握手校验失败" }, status, env, request);
            }
          }

          if (typeof body.webhookUrl === "string") {
            const w = body.webhookUrl.trim();
            if (w && !/^https:\/\/flomoapp\.com\/iwh\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/?$/.test(w)) {
              return jsonResponse({ ok: false, error: "flomo API 写入地址格式不正确，应以 https://flomoapp.com/iwh/ 开头" }, 400, env, request);
            }
            webhookUrl = w;
          }
          if (typeof body.accessToken === "string") {
            accessToken = body.accessToken.trim().replace(/^Bearer\s+/i, "");
          }
          const next = { mcpToken, tools, webhookUrl, accessToken, updatedAt: Date.now() };
          await env.LINKBUN_KV.put(KV_FLOMO_CFG_KEY, JSON.stringify(next));
          return jsonResponse({
            ok: true,
            hasMcpToken: Boolean(mcpToken),
            mcpTokenMasked: maskSecret(mcpToken),
            tools,
            hasWebhook: Boolean(webhookUrl),
            hasToken: Boolean(mcpToken || accessToken),
            webhookMasked: maskWebhook(webhookUrl),
            tokenMasked: maskSecret(mcpToken || accessToken),
            updatedAt: next.updatedAt,
          }, 200, env, request);
        }

        if (request.method === "DELETE") {
          await env.LINKBUN_KV.delete(KV_FLOMO_CFG_KEY);
          return jsonResponse({ ok: true }, 200, env, request);
        }

        return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405, env, request);
      }

      if (url.pathname === "/api/flomo/push" && request.method === "POST") {
        const cfg = (await env.LINKBUN_KV.get(KV_FLOMO_CFG_KEY, "json")) || {};
        if (!cfg.mcpToken && !cfg.webhookUrl) {
          return jsonResponse({ ok: false, error: "请先连接 flomo 官方 MCP Token" }, 400, env, request);
        }
        let body;
        try {
          body = await request.json();
        } catch {
          return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400, env, request);
        }
        const content = String(body?.content || "").trim();
        const slug = String(body?.slug || "").trim();
        if (!content) {
          return jsonResponse({ ok: false, error: "灵感内容不能为空" }, 400, env, request);
        }
        try {
          if (cfg.mcpToken) {
            const client = new FlomoMcpClient(cfg.mcpToken);
            const res = await client.pushMemo(content, slug);
            return jsonResponse({
              ok: true,
              via: "mcp",
              slug: res.slug || "",
              message: "已通过 flomo MCP 同步",
            }, 200, env, request);
          }
          const upstream = await fetch(cfg.webhookUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify({ content }),
          });
          const respJson = await upstream.json().catch(() => ({}));
          if (!upstream.ok || (respJson.code !== undefined && Number(respJson.code) !== 0)) {
            throw new Error(respJson.message || `flomo 返回 HTTP ${upstream.status}`);
          }
          return jsonResponse({
            ok: true,
            via: "webhook",
            slug: respJson?.memo?.slug || "",
            message: respJson.message || "已推送到 flomo",
          }, 200, env, request);
        } catch (err) {
          return jsonResponse({ ok: false, error: err.message || "推送 flomo 失败" }, err.status === 401 ? 401 : 502, env, request);
        }
      }

      if (url.pathname === "/api/flomo/pull" && request.method === "POST") {
        const cfg = (await env.LINKBUN_KV.get(KV_FLOMO_CFG_KEY, "json")) || {};
        if (cfg.mcpToken) {
          try {
            const client = new FlomoMcpClient(cfg.mcpToken);
            const memos = await client.pullMemos(60);
            return jsonResponse({ ok: true, via: "mcp", memos, count: memos.length }, 200, env, request);
          } catch (err) {
            return jsonResponse({ ok: false, error: err.message || "flomo MCP 拉取失败" }, err.status === 401 ? 401 : 502, env, request);
          }
        }
        if (!cfg.accessToken) {
          return jsonResponse({ ok: false, error: "尚未配置 flomo 读取 Token（也可直接导入 flomo 导出的 HTML 备份文件）" }, 400, env, request);
        }
        let body = {};
        try { body = await request.json(); } catch {}
        const latestUpdatedAt = Number(body?.latestUpdatedAt) || 0;
        const ts = Math.floor(Date.now() / 1000);
        const params = {
          api_key: "flomo_web",
          app_version: "4.0",
          latest_updated_at: String(latestUpdatedAt),
          limit: "100",
          platform: "web",
          timestamp: String(ts),
          tz: "8:0",
          webp: "1",
        };
        const sorted = Object.keys(params).sort().map(k => `${k}=${params[k]}`).join("&");
        const sign = flomoMd5Hex(sorted + "dbbc3dd73364b4084c3a69346e0ce2b2");
        const q = `${sorted}&sign=${sign}`;
        try {
          const upstream = await fetch(`https://flomoapp.com/api/v1/memo/updated/?${q}`, {
            method: "GET",
            headers: {
              Authorization: `Bearer ${cfg.accessToken}`,
              Accept: "application/json",
              "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
            },
          });
          const respJson = await upstream.json().catch(() => ({}));
          if (!upstream.ok || (respJson.code !== undefined && Number(respJson.code) !== 0)) {
            throw new Error(respJson.message || `flomo 拉取返回 HTTP ${upstream.status}`);
          }
          const rawList = Array.isArray(respJson.data) ? respJson.data : [];
          const memos = rawList
            .filter(m => m && !m.deleted_at)
            .map(m => {
              const html = String(m.content || "");
              const text = html
                .replace(/<\/p>\s*<p[^>]*>/gi, "\n")
                .replace(/<br\s*\/?>/gi, "\n")
                .replace(/<[^>]+>/g, "")
                .replace(/&nbsp;/g, " ")
                .replace(/&lt;/g, "<")
                .replace(/&gt;/g, ">")
                .replace(/&amp;/g, "&")
                .replace(/&quot;/g, '"')
                .trim();
              const tags = Array.isArray(m.tags) ? m.tags.filter(Boolean).map(String) : [];
              const updatedSec = m.updated_at ? Math.floor(new Date(String(m.updated_at).replace(" ", "T") + "+08:00").getTime() / 1000) : ts;
              return {
                slug: String(m.slug || ""),
                text,
                tags,
                createdAt: m.created_at ? new Date(String(m.created_at).replace(" ", "T") + "+08:00").getTime() : Date.now(),
                updatedAt: updatedSec * 1000,
              };
            })
            .filter(m => m.text);
          return jsonResponse({ ok: true, memos, count: memos.length }, 200, env, request);
        } catch (err) {
          return jsonResponse({ ok: false, error: err.message || "从 flomo 拉取失败，请检查 Token 是否有效" }, 502, env, request);
        }
      }

      return jsonResponse({ ok: false, error: "Not Found" }, 404, env, request);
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

    // 4. 网易云音乐个人账号扫码登录与播歌代理（Cookie 仅存于私有 LINKBUN_KV）
    if (url.pathname.startsWith("/api/netease/")) {
      try {
        if (url.pathname === "/api/netease/status" && request.method === "GET") {
          const auth = await env.LINKBUN_KV.get(KV_NETEASE_AUTH_KEY, "json");
          if (!auth || !auth.musicU) {
            return jsonResponse({ ok: true, loggedIn: false, profile: null }, 200, env, request);
          }
          return jsonResponse({ ok: true, loggedIn: true, profile: auth.profile || null, updatedAt: auth.updatedAt || 0 }, 200, env, request);
        }

        if (url.pathname === "/api/netease/qr" && request.method === "GET") {
          const { json } = await ncmWeapiCall("/login/qrcode/unikey", { type: 1 });
          if (json.code !== 200 || !json.unikey) {
            throw new Error(json.message || "生成网易云登录二维码失败");
          }
          const unikey = String(json.unikey);
          return jsonResponse(
            {
              ok: true,
              unikey,
              qrUrl: `https://music.163.com/login?codekey=${encodeURIComponent(unikey)}`,
            },
            200,
            env,
            request
          );
        }

        if (url.pathname === "/api/netease/qr/check" && request.method === "GET") {
          const key = (url.searchParams.get("key") || "").trim();
          if (!key) return jsonResponse({ ok: false, error: "缺少扫码 key" }, 400, env, request);
          const { json, cookies } = await ncmWeapiCall("/login/qrcode/client/login", { type: 1, key });
          const code = Number(json.code) || 0;
          if (code === 803) {
            const musicU = cookies.MUSIC_U || "";
            const csrf = cookies.__csrf || "";
            if (!musicU) throw new Error("扫码已确认但未获取到登录凭证，请重试");
            const tempAuth = { musicU, csrf };
            let profile = { uid: 0, nickname: "网易云用户", avatarUrl: "", vipType: 0 };
            try {
              const acc = await ncmWeapiCall("/w/nuser/account/get", {}, tempAuth);
              const p = acc.json?.profile;
              if (p) {
                profile = {
                  uid: Number(p.userId) || 0,
                  nickname: String(p.nickname || "网易云用户").slice(0, 40),
                  avatarUrl: p.avatarUrl ? String(p.avatarUrl).replace(/^http:\/\//i, "https://") + "?param=80y80" : "",
                  vipType: Number(p.vipType) || Number(acc.json?.account?.vipType) || 0,
                };
              }
            } catch {}
            const record = { musicU, csrf, profile, updatedAt: Date.now() };
            await env.LINKBUN_KV.put(KV_NETEASE_AUTH_KEY, JSON.stringify(record));
            return jsonResponse({ ok: true, code: 803, message: "登录成功", profile }, 200, env, request);
          }
          return jsonResponse({ ok: true, code, message: String(json.message || "") }, 200, env, request);
        }

        if (url.pathname === "/api/netease/auth" && request.method === "DELETE") {
          await env.LINKBUN_KV.delete(KV_NETEASE_AUTH_KEY);
          return jsonResponse({ ok: true, loggedIn: false }, 200, env, request);
        }

        // 以下接口需要已登录态
        const auth = await env.LINKBUN_KV.get(KV_NETEASE_AUTH_KEY, "json");
        if (!auth || !auth.musicU) {
          return jsonResponse({ ok: false, code: "NETEASE_NOT_LOGGED_IN", error: "请先扫码登录网易云账号" }, 401, env, request);
        }

        if (url.pathname === "/api/netease/daily" && request.method === "GET") {
          const { json } = await ncmWeapiCall("/v3/discovery/recommend/songs", {}, auth);
          if (json.code === 301) {
            return jsonResponse({ ok: false, code: "NETEASE_EXPIRED", error: "网易云登录已过期，请重新扫码" }, 401, env, request);
          }
          const rawList = json?.data?.dailySongs || json?.recommend || [];
          const tracks = rawList.map(normalizeNcmTrack).filter(Boolean).slice(0, 40);
          return jsonResponse({ ok: true, tracks }, 200, env, request);
        }

        if (url.pathname === "/api/netease/playlists" && request.method === "GET") {
          let uid = auth.profile?.uid || 0;
          if (!uid) {
            const acc = await ncmWeapiCall("/w/nuser/account/get", {}, auth);
            uid = Number(acc.json?.profile?.userId) || 0;
          }
          if (!uid) throw new Error("未能读取网易云用户 ID，请重新扫码登录");

          const allRaw = [];
          const seenIds = new Set();
          let offset = 0;
          const pageSize = 100;
          for (let page = 0; page < 4; page++) {
            const { json } = await ncmWeapiCall("/user/playlist", { uid, limit: pageSize, offset, includeVideo: false }, auth);
            const batch = Array.isArray(json?.playlist) ? json.playlist : [];
            if (!batch.length) break;
            for (const pl of batch) {
              const pid = String(pl.id || "");
              if (!pid || seenIds.has(pid)) continue;
              seenIds.add(pid);
              allRaw.push(pl);
            }
            if (!json?.more || batch.length < pageSize) break;
            offset += batch.length;
          }

          const mapPl = (pl) => {
            const creatorUid = Number(pl.userId || pl.creator?.userId || 0);
            const subscribed = Boolean(pl.subscribed) || (creatorUid > 0 && creatorUid !== Number(uid));
            return {
              id: String(pl.id),
              name: String(pl.name || "未命名歌单").slice(0, 60),
              cover: pl.coverImgUrl ? String(pl.coverImgUrl).replace(/^http:\/\//i, "https://") + "?param=140y140" : "",
              trackCount: Number(pl.trackCount) || 0,
              creator: String(pl.creator?.nickname || "").slice(0, 40),
              subscribed,
            };
          };

          const all = allRaw.map(mapPl);
          const created = all.filter((pl) => !pl.subscribed);
          const collected = all.filter((pl) => pl.subscribed);
          return jsonResponse({ ok: true, playlists: created, created, collected }, 200, env, request);
        }

        if (url.pathname === "/api/netease/playlist" && request.method === "GET") {
          const id = (url.searchParams.get("id") || "").trim();
          if (!/^\d+$/.test(id)) return jsonResponse({ ok: false, error: "歌单 ID 无效" }, 400, env, request);
          const { json } = await ncmWeapiCall("/v6/playlist/detail", { id, n: 60, s: 0 }, auth);
          const pl = json.playlist || {};
          const tracks = (pl.tracks || []).map(normalizeNcmTrack).filter(Boolean).slice(0, 60);
          return jsonResponse(
            {
              ok: true,
              playlist: {
                id: String(pl.id || id),
                name: String(pl.name || "歌单").slice(0, 60),
                cover: pl.coverImgUrl ? String(pl.coverImgUrl).replace(/^http:\/\//i, "https://") + "?param=140y140" : "",
              },
              tracks,
            },
            200,
            env,
            request
          );
        }

        if (url.pathname === "/api/netease/song" && request.method === "GET") {
          const id = (url.searchParams.get("id") || "").trim();
          if (!/^\d+$/.test(id)) return jsonResponse({ ok: false, error: "歌曲 ID 无效" }, 400, env, request);
          const { json } = await ncmWeapiCall(
            "/song/enhance/player/url/v1",
            { ids: JSON.stringify([Number(id)]), level: "exhigh", encodeType: "aac" },
            auth
          );
          const item = Array.isArray(json.data) ? json.data[0] : null;
          const rawUrl = item?.url ? String(item.url).replace(/^http:\/\//i, "https://") : "";
          if (!rawUrl) {
            return jsonResponse({ ok: false, error: "该曲目暂无可用播放音源（可能为无版权或需数字专辑购买）" }, 404, env, request);
          }
          return jsonResponse(
            {
              ok: true,
              id,
              url: rawUrl,
              isTrial: Boolean(item?.freeTrialInfo),
              time: Math.round((Number(item?.time) || 0) / 1000),
            },
            200,
            env,
            request
          );
        }

        return jsonResponse({ ok: false, error: "Not Found" }, 404, env, request);
      } catch (err) {
        return jsonResponse({ ok: false, error: err.message || "网易云服务请求失败" }, 502, env, request);
      }
    }

    // 5. 滴答清单官方 Streamable HTTP MCP 代理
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
