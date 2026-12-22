// Media & Tech Dashboard API
// A small Cloudflare Worker that sits between the public GitHub Pages site and Notion.
// The Notion key lives only here, as the secret NOTION_TOKEN. The site never sees it.
//
// GET  /api/modules            published training modules, built from the Notion module pages
// POST /api/complete           a volunteer finished a module   -> Training Completions
// POST /api/request            a tech / fix request             -> Tech & Fix Requests
// POST /api/checkin            a leader post-service check-in   -> Leader Feedback

import { hubRoute } from "./hub.js";

const NOTION = "https://api.notion.com/v1";
const VERSION = "2022-06-28";

const DB = {
  modules: "431bab6a2667819b9d9efd35e87c9fc5",
  completions: "431bab6a266781d6b34ef2aee2da9a2d",
  requests: "431bab6a2667816e8ee4c81f735d7617",
  feedback: "431bab6a266781f58411c868a2e173b0",
};

// Answers the public forms may send, so nobody can invent new options in your databases.
const ALLOWED = {
  location: ["Worship Center - Stage", "Worship Center - FOH / Booth", "Worship Center - House", "Greenroom", "Lobby", "Kids Rooms", "Youth Room", "Offices", "Classrooms", "Outdoor / Parking", "Off-site", "Other"],
  system: ["Audio", "Visual", "Lighting", "Other"],
  area: ["Production Director", "Audio", "Video / Cameras", "ProPresenter / Slides", "Lighting", "Livestream", "Photography", "Stage & Mics"],
  rating: ["5 - Great", "4 - Good", "3 - Okay", "2 - Tough", "1 - Rough"],
  staffing: ["Fully staffed", "Short 1 person", "Short 2 or more", "Had extras"],
  plan: ["Yes - had what I needed", "Barely - last minute changes", "No - was in the dark"],
  doing: ["Fresh and energized", "Steady", "Stretched", "Running on empty"],
  shadowed: ["Yes", "Not yet"],
};

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const origin = req.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
    const okOrigin = !allowed.length || allowed.includes(origin);
    const cors = {
      "Access-Control-Allow-Origin": okOrigin && origin ? origin : (allowed[0] || "*"),
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Vary": "Origin",
    };
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const json = (data, status = 200, extra = {}) =>
      new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json", ...extra } });

    try {
      if (!env.NOTION_TOKEN) return json({ error: "The NOTION_TOKEN secret is not set on this Worker." }, 500);
      if (url.pathname === "/api/modules" && req.method === "GET") {
        const cache = caches.default;
        const key = new Request(url.origin + "/api/modules");
        if (!url.searchParams.has("refresh")) {
          const hit = await cache.match(key);
          if (hit) { const r = new Response(hit.body, hit); Object.entries(cors).forEach(([k, v]) => r.headers.set(k, v)); return r; }
        }
        const modules = await loadModules(env);
        const res = json({ modules, updated: new Date().toISOString() }, 200, { "Cache-Control": "public, max-age=300" });
        ctx.waitUntil(cache.put(key, res.clone()));
        return res;
      }
      if (url.pathname.startsWith("/api/hub/")) {
        if (!okOrigin) return json({ error: "Not allowed from this site." }, 403);
        return json(await hubRoute(env, req, url));
      }
      if (req.method === "POST" && !okOrigin) return json({ error: "Not allowed from this site." }, 403);
      if (req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        if (body.website) return json({ ok: true }); // honeypot: bots fill hidden fields
        if (url.pathname === "/api/complete") return json(await complete(env, body));
        if (url.pathname === "/api/request") return json(await request(env, body));
        if (url.pathname === "/api/checkin") return json(await checkin(env, body));
      }
      return json({ error: "Not found" }, 404);
    } catch (e) {
      return json({ error: e.message || "Something went wrong" }, e.status || 500);
    }
  },
};

/* ---------- Notion helpers ---------- */
async function notion(env, path, method = "GET", body) {
  const r = await fetch(NOTION + path, {
    method,
    headers: { Authorization: "Bearer " + env.NOTION_TOKEN, "Notion-Version": VERSION, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json();
  if (!r.ok) { const err = new Error("Notion: " + (data.message || r.status)); err.status = 502; throw err; }
  return data;
}
async function children(env, id) {
  let out = [], cursor;
  do {
    const d = await notion(env, `/blocks/${id}/children?page_size=100${cursor ? "&start_cursor=" + cursor : ""}`);
    out = out.concat(d.results); cursor = d.has_more ? d.next_cursor : null;
  } while (cursor);
  return out;
}
const txt = rt => (rt || []).map(t => t.plain_text).join("").trim();
const isBold = rt => (rt || []).some(t => t.annotations && t.annotations.bold);
const prop = (p, name) => {
  const v = p.properties[name]; if (!v) return "";
  if (v.type === "title") return txt(v.title);
  if (v.type === "rich_text") return txt(v.rich_text);
  if (v.type === "select") return v.select ? v.select.name : "";
  if (v.type === "number") return v.number;
  if (v.type === "url") return v.url || "";
  return "";
};
const clip = (s, n = 2000) => String(s || "").trim().slice(0, n);
const rt = s => [{ type: "text", text: { content: clip(s) } }];
const pick = (list, v) => (ALLOWED[list].includes(v) ? { select: { name: v } } : undefined);
function need(v, label) { if (!String(v || "").trim()) { const e = new Error(label + " is required"); e.status = 400; throw e; } }
async function create(env, db, properties) {
  Object.keys(properties).forEach(k => properties[k] === undefined && delete properties[k]);
  const p = await notion(env, "/pages", "POST", { parent: { database_id: db }, properties });
  return { ok: true, id: p.id };
}

/* ---------- training modules ---------- */
async function loadModules(env) {
  const q = await notion(env, `/databases/${DB.modules}/query`, "POST", {
    filter: { property: "Status", select: { equals: "Published" } },
    sorts: [{ property: "Order", direction: "ascending" }],
  });
  return Promise.all(q.results.map(async p => {
    const level = prop(p, "Level");
    const m = {
      id: prop(p, "Module ID") || p.id, t: prop(p, "Module"), sum: prop(p, "Summary"), min: prop(p, "Minutes") || 10,
      lv: /Required/.test(level) ? "Required" : /Advanced|Lead/.test(level) ? "Lead" : "Position",
      track: /Required/.test(level) ? "found" : /Advanced|Lead/.test(level) ? "lead" : "pos",
      pos: prop(p, "PCO Positions").replace(/,\s*/g, " · "), vid: prop(p, "Video URL"),
      secs: [], chk: [], quiz: [],
    };
    let mode = "sec", cur = null;
    for (const b of await children(env, p.id)) {
      const t = b.type, v = b[t] || {};
      if (t === "callout") continue;
      if (t === "video" && !m.vid) { m.vid = v.type === "external" ? v.external.url : ""; continue; }
      if (t === "heading_1" || t === "heading_2" || t === "heading_3") {
        const h = txt(v.rich_text);
        mode = /first shift|checklist/i.test(h) && !m.chk.length ? "chk" : /quick check|quiz/i.test(h) ? "quiz" : "sec";
        if (mode === "sec") { cur = [h, []]; m.secs.push(cur); }
        continue;
      }
      if (mode === "chk" && (t === "to_do" || t === "bulleted_list_item")) { const s = txt(v.rich_text); if (s) m.chk.push(s); continue; }
      if (mode === "quiz" && t === "numbered_list_item") {
        const opts = [], kids = b.has_children ? await children(env, b.id) : [];
        let right = 0;
        kids.forEach(k => { const kv = k[k.type] || {}; const s = txt(kv.rich_text); if (!s) return; if (isBold(kv.rich_text)) right = opts.length; opts.push(s); });
        if (opts.length >= 2) m.quiz.push([txt(v.rich_text), opts, right]);
        continue;
      }
      if (mode === "sec" && cur && (t === "bulleted_list_item" || t === "numbered_list_item" || t === "paragraph")) { const s = txt(v.rich_text); if (s) cur[1].push(s); }
    }
    return m;
  }));
}

/* ---------- forms ---------- */
async function complete(env, b) {
  need(b.name, "Your name"); need(b.module, "Module");
  return create(env, DB.completions, {
    "Volunteer Name": { title: rt(clip(b.name, 120)) },
    Email: b.email && /@/.test(b.email) ? { email: clip(b.email, 200) } : undefined,
    Module: { select: { name: clip(b.module, 100) } },
    "Quiz Score": Number.isFinite(+b.score) ? { number: Math.max(0, Math.min(100, Math.round(+b.score))) } : undefined,
    "Shadowed a Sunday": pick("shadowed", b.shadowed),
    "Questions or Notes": b.notes ? { rich_text: rt(b.notes) } : undefined,
  });
}
async function request(env, b) {
  need(b.what, "What happened");
  const title = clip(`${b.system || "Tech"} · ${b.location || "Somewhere"}: ${b.what}`, 90);
  const contact = clip(b.contact, 200);
  return create(env, DB.requests, {
    Request: { title: rt(title) },
    Location: pick("location", b.location),
    System: pick("system", b.system),
    Description: { rich_text: rt(b.what) },
    "Requester Name": b.name ? { rich_text: rt(clip(b.name, 120)) } : undefined,
    "Requester Email": /@/.test(contact) ? { email: contact } : undefined,
    "Requester Phone": contact && !/@/.test(contact) ? { phone_number: contact } : undefined,
    "Request Type": { select: { name: "Fix / Something is broken" } },
  });
}
async function checkin(env, b) {
  need(b.name, "Your name");
  const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || "") ? b.date : null;
  const text = k => (b[k] ? { rich_text: rt(b[k]) } : undefined);
  return create(env, DB.feedback, {
    "Your Name": { title: rt(clip(b.name, 120)) },
    "Service Date": date ? { date: { start: date } } : undefined,
    "Your Area": pick("area", b.area),
    "How did today go": pick("rating", b.rating),
    "Team staffing": pick("staffing", b.staffing),
    "Plan and info on time": pick("plan", b.plan),
    "How are you doing": pick("doing", b.doing),
    "Win to celebrate": text("win"),
    "Gear or tech issues": text("gear"),
    "What made it harder": text("harder"),
    "Volunteer follow-up": text("followup"),
    "How can Abner help": text("help"),
  });
}
