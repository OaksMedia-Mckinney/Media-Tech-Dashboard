// Media & Tech Dashboard: the signed-in hub's server side.
//
// Sign-in: an approved email plus the team passcode. Secrets on the Worker:
//   HUB_USERS       who may sign in, e.g. "media@oakschurch.com:admin; lead@oakschurch.com:lead"
//   HUB_PASSCODE    the team passcode
//   SESSION_SECRET  any long random text, used to sign sign-in sessions
//   PCO_APP_ID, PCO_SECRET  a Planning Center personal access token (acts as its owner)
//   NOTION_TOKEN    the Notion integration key
//
// The hub page calls POST /api/hub/call with {server, tool, input}, using the same tool names as
// the Claude version of the hub, so the page itself barely changes.

const PCO = "https://api.planningcenteronline.com";
const NOTION = "https://api.notion.com/v1";
const NV = "2022-06-28";
const DAY = 864e5;

// Notion data sources (as the hub names them) -> databases
const DB = {
  "431bab6a-2667-81fd-ac75-000bd09e1045": "431bab6a2667816e8ee4c81f735d7617", // Tech & Fix Requests
  "431bab6a-2667-81ce-840c-000bb89491ab": "431bab6a2667819b9d9efd35e87c9fc5", // Training Modules
  "431bab6a-2667-8152-8a3c-000b1e15851c": "431bab6a266781d6b34ef2aee2da9a2d", // Training Completions
  "431bab6a-2667-81ba-a13b-000b34ad3779": "431bab6a2667819ab3acc7a0e7a479f2", // Projects & Tasks
  "431bab6a-2667-81a4-a824-000b07e063ac": "431bab6a266781f58411c868a2e173b0", // Leader Feedback
};
const DB_REQUESTS = "431bab6a2667816e8ee4c81f735d7617";
const ADMIN_ONLY = new Set(["431bab6a2667819ab3acc7a0e7a479f2", "431bab6a266781f58411c868a2e173b0"]);
const LEAD_WRITABLE = new Set([DB_REQUESTS]);
const LEAD_REQUEST_FIELDS = new Set(["Status", "Assigned To", "Resolution Notes", "Urgency", "Est. Cost"]);

const fail = (msg, status = 400) => { const e = new Error(msg); e.status = status; throw e; };
const hex = s => s.replace(/-/g, "");

/* ---------- sessions ---------- */
const enc = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uText = s => b64u(enc.encode(s));
const fromB64u = s => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0)));
async function hmac(env, data) {
  if (!env.SESSION_SECRET) fail("SESSION_SECRET is not set on the Worker", 500);
  const key = await crypto.subtle.importKey("raw", enc.encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
function users(env) {
  const m = {};
  String(env.HUB_USERS || "").split(/[;,\n]/).map(s => s.trim()).filter(Boolean).forEach(s => {
    const [email, role] = s.split(":").map(x => x.trim());
    if (email) m[email.toLowerCase()] = role === "admin" ? "admin" : "lead";
  });
  return m;
}
function sameText(a, b) { a = String(a); b = String(b); let d = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0); return d === 0; }
async function login(env, body) {
  const email = String(body.email || "").trim().toLowerCase();
  const role = users(env)[email];
  if (!env.HUB_PASSCODE) fail("HUB_PASSCODE is not set on the Worker", 500);
  if (!role || !sameText(body.code || "", env.HUB_PASSCODE)) {
    await new Promise(r => setTimeout(r, 1200));
    fail("That email and passcode don't match. Ask Abner for access.", 401);
  }
  const name = String(body.name || email.split("@")[0]).slice(0, 60);
  const payload = b64uText(JSON.stringify({ email, role, name, exp: Date.now() + 30 * DAY }));
  return { token: payload + "." + await hmac(env, payload), email, role, name };
}
async function session(env, req) {
  const t = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const [payload, sig] = t.split(".");
  if (!payload || !sig || !sameText(sig, await hmac(env, payload))) fail("Please sign in again.", 401);
  const s = JSON.parse(fromB64u(payload));
  if (!s.exp || s.exp < Date.now()) fail("Your sign-in expired. Please sign in again.", 401);
  const role = users(env)[s.email];
  if (!role) fail("Your access was removed. Ask Abner.", 401);
  return { ...s, role };
}

/* ---------- Planning Center ---------- */
async function pco(env, path, method = "GET", body) {
  if (!env.PCO_APP_ID || !env.PCO_SECRET) fail("The Planning Center token isn't set on the Worker", 500);
  const r = await fetch(PCO + path, {
    method,
    headers: { Authorization: "Basic " + btoa(env.PCO_APP_ID + ":" + env.PCO_SECRET), "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 429) fail("Planning Center rate limit, slow down and retry", 429);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) fail("Planning Center: " + ((data.errors && data.errors[0] && (data.errors[0].detail || data.errors[0].title)) || r.status), r.status === 404 ? 404 : 502);
  return data;
}
const STATUS = { C: "confirmed", U: "unconfirmed", D: "declined" };
function paged(data) {
  const next = data.meta && data.meta.next && data.meta.next.offset;
  return { data: data.data || [], included: data.included || [], meta: { total_count: data.meta && data.meta.total_count }, has_more: !!next, next_page_token: next ? String(next) : null };
}
function qs(o) { const p = new URLSearchParams(); Object.entries(o).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== "") p.set(k, v); }); const s = p.toString(); return s ? "?" + s : ""; }
const id = v => String(v).replace(/[^\w-]/g, "");

const PCO_TOOLS = {
  async services_plans(env, i) {
    const d = await pco(env, `/services/v2/service_types/${id(i.service_type_id)}/plans` + qs({
      filter: i.filter, order: i.order_by, per_page: Math.min(+i.per_page || 25, 100), offset: i.page_after,
      include: (i.include || []).join(","),
    }));
    return paged(d);
  },
  async services_needed_positions(env, i) {
    const d = await pco(env, `/services/v2/service_types/${id(i.service_type_id)}/plans/${id(i.plan_id)}/needed_positions` + qs({ include: "team,time", per_page: 100 }));
    const out = paged(d);
    if (i.team_id) out.data = out.data.filter(x => x.relationships && x.relationships.team && x.relationships.team.data && x.relationships.team.data.id === String(i.team_id));
    return out;
  },
  async services_plan_people(env, i) {
    const d = await pco(env, `/services/v2/service_types/${id(i.service_type_id)}/plans/${id(i.plan_id)}/team_members` + qs({
      include: (i.include || []).filter(x => x === "person" || x === "team").join(","), per_page: 100, offset: i.page_after,
    }));
    const out = paged(d);
    out.data.forEach(x => { if (x.attributes && STATUS[x.attributes.status]) x.attributes.status = STATUS[x.attributes.status]; });
    if (i.team_id) out.data = out.data.filter(x => x.relationships && x.relationships.team && x.relationships.team.data && x.relationships.team.data.id === String(i.team_id));
    return out;
  },
  async services_teams(env, i) {
    const d = await pco(env, `/services/v2/service_types/${id(i.service_type_id)}/teams` + qs({ include: (i.include || []).join(","), per_page: 100 }));
    const out = paged(d);
    out.included.forEach(p => { if (p.type === "Person" && p.attributes && !p.attributes.full_name) p.attributes.full_name = [p.attributes.first_name, p.attributes.last_name].filter(Boolean).join(" "); });
    return out;
  },
  async services_blockouts(env, i) {
    return paged(await pco(env, `/services/v2/people/${id(i.person_id)}/blockouts` + qs({ filter: (i.filter || []).join(","), per_page: Math.min(+i.per_page || 25, 100) })));
  },
  async people_search(env, i) {
    const q = [i.first_name, i.last_name].filter(Boolean).join(" ").replace(/%/g, "").trim();
    if (!q) return { data: [] };
    return paged(await pco(env, `/people/v2/people` + qs({ "where[search_name]": q, "where[status]": i.status || "active", per_page: Math.min(+i.per_page || 25, 50) })));
  },
  async services_plan_people_create(env, i, user) {
    const results = [];
    for (const a of (i.assignments || []).slice(0, 10)) {
      try {
        const d = await pco(env, `/services/v2/service_types/${id(i.service_type_id)}/plans/${id(i.plan_id)}/team_members`, "POST", {
          data: {
            type: "PlanPerson",
            attributes: { team_position_name: String(a.team_position_name).slice(0, 100), notes: ("Added by " + user.name + " via Media & Tech Dashboard").slice(0, 255) },
            relationships: { person: { data: { type: "Person", id: id(a.person_id) } }, team: { data: { type: "Team", id: id(a.team_id) } } },
          },
        });
        results.push({ result: "scheduled", status: "scheduled", id: d.data && d.data.id });
      } catch (e) {
        results.push({ result: /already/i.test(e.message) ? "already_scheduled" : "failed", status: /already/i.test(e.message) ? "already_scheduled" : "failed", reason: e.message });
      }
    }
    return { results };
  },
};

/* ---------- Notion ---------- */
async function notion(env, path, method = "GET", body) {
  const r = await fetch(NOTION + path, { method, headers: { Authorization: "Bearer " + env.NOTION_TOKEN, "Notion-Version": NV, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 429) fail("Notion rate limit, retry", 429);
  const data = await r.json();
  if (!r.ok) fail("Notion: " + (data.message || r.status), 502);
  return data;
}
const schemas = {};
async function schema(env, db) { return schemas[db] || (schemas[db] = (await notion(env, `/databases/${db}`)).properties); }
const plain = rt => (rt || []).map(t => t.plain_text).join("");
function row(page) {
  const o = { url: page.url, createdTime: page.created_time };
  for (const [k, v] of Object.entries(page.properties)) {
    switch (v.type) {
      case "title": o[k] = plain(v.title); break;
      case "rich_text": o[k] = plain(v.rich_text); break;
      case "select": o[k] = v.select ? v.select.name : null; break;
      case "status": o[k] = v.status ? v.status.name : null; break;
      case "multi_select": o[k] = v.multi_select.map(x => x.name); break;
      case "number": o[k] = v.number; break;
      case "checkbox": o[k] = v.checkbox ? "__YES__" : "__NO__"; break;
      case "url": case "email": case "phone_number": o[k] = v[v.type]; break;
      case "date": o[k] = v.date ? v.date.start : null; if (v.date) { o["date:" + k + ":start"] = v.date.start; } break;
      case "created_time": o[k] = v.created_time; break;
      case "last_edited_time": o[k] = v.last_edited_time; break;
      case "unique_id": o[k] = v.unique_id ? v.unique_id.number : null; break;
      default: break;
    }
  }
  return o;
}
async function propsFor(env, db, input) {
  const sc = await schema(env, db), out = {};
  for (const [rawKey, val] of Object.entries(input || {})) {
    let key = rawKey, part = null;
    const m = rawKey.match(/^date:(.+):(start|end|is_datetime)$/);
    if (m) { key = m[1]; part = m[2]; }
    const p = sc[key]; if (!p) continue;
    const s = val == null ? "" : String(val);
    switch (p.type) {
      case "title": out[key] = { title: [{ text: { content: s.slice(0, 2000) } }] }; break;
      case "rich_text": out[key] = { rich_text: s ? [{ text: { content: s.slice(0, 2000) } }] : [] }; break;
      case "select": out[key] = { select: s ? { name: s.slice(0, 100) } : null }; break;
      case "status": out[key] = { status: s ? { name: s } : null }; break;
      case "number": out[key] = { number: val === "" || val == null ? null : Number(val) }; break;
      case "checkbox": out[key] = { checkbox: val === true || val === "__YES__" }; break;
      case "url": case "email": case "phone_number": out[key] = { [p.type]: s || null }; break;
      case "date": if (part === "start" || (!part && s)) out[key] = { date: s ? { start: s.slice(0, 30) } : null }; break;
      default: break;
    }
  }
  return out;
}
async function pageDb(env, pageId) {
  const p = await notion(env, `/pages/${pageIdOf(pageId)}`);
  return hex((p.parent && p.parent.database_id) || "");
}
function pageIdOf(v) { const m = String(v).match(/([0-9a-f]{32})(?:[?#]|$)/i) || String(v).match(/([0-9a-f-]{36})/i); if (!m) fail("Bad page id"); return hex(m[1]); }

const NOTION_TOOLS = {
  async "notion-query-data-sources"(env, i, user) {
    const d = i.data || {};
    const db = DB[String(d.data_source_url || "").replace("collection://", "")];
    if (!db) fail("Unknown data source");
    if (ADMIN_ONLY.has(db) && user.role !== "admin") fail("Admins only", 403);
    const q = await notion(env, `/databases/${db}/query`, "POST", { page_size: Math.min(+d.limit || 100, 100), sorts: (d.sort || []).map(s => ({ property: s.property, direction: s.direction })) });
    return { results: q.results.map(row), has_more: q.has_more };
  },
  async "notion-update-page"(env, i, user) {
    const db = await pageDb(env, i.page_id);
    if (!Object.values(DB).includes(db)) fail("Not a Media & Tech page", 403);
    if (user.role !== "admin") {
      if (!LEAD_WRITABLE.has(db)) fail("Admins only", 403);
      if (i.command !== "update_properties" || Object.keys(i.properties || {}).some(k => !LEAD_REQUEST_FIELDS.has(k))) fail("Admins only", 403);
    }
    if (i.command === "update_properties") {
      await notion(env, `/pages/${pageIdOf(i.page_id)}`, "PATCH", { properties: await propsFor(env, db, i.properties) });
      return { ok: true };
    }
    if (i.command === "insert_content") {
      const m = String(i.content || "").match(/source="([^"]+)"/);
      if (m && /^https:\/\//.test(m[1])) await notion(env, `/blocks/${pageIdOf(i.page_id)}/children`, "PATCH", { children: [{ object: "block", type: "video", video: { type: "external", external: { url: m[1].replace(/%22/g, "") } } }] });
      return { ok: true };
    }
    fail("Not supported");
  },
  async "notion-create-pages"(env, i, user) {
    const db = DB[String((i.parent && i.parent.data_source_id) || "").replace("collection://", "")];
    if (!db) fail("Unknown data source");
    if (user.role !== "admin" && !LEAD_WRITABLE.has(db)) fail("Admins only", 403);
    const created = [];
    for (const p of (i.pages || []).slice(0, 5)) {
      const r = await notion(env, "/pages", "POST", { parent: { database_id: db }, properties: await propsFor(env, db, p.properties) });
      created.push({ id: r.id, url: r.url });
    }
    return { pages: created };
  },
};

/* ---------- entry ---------- */
export async function hubRoute(env, req, url) {
  if (url.pathname === "/api/hub/login" && req.method === "POST") return login(env, await req.json().catch(() => ({})));
  const user = await session(env, req);
  if (url.pathname === "/api/hub/me") return { email: user.email, role: user.role, name: user.name };
  if (url.pathname === "/api/hub/call" && req.method === "POST") {
    const { server, tool, input } = await req.json().catch(() => ({}));
    const table = server === "Planning Center" ? PCO_TOOLS : server === "Notion" ? NOTION_TOOLS : null;
    const fn = table && Object.prototype.hasOwnProperty.call(table, tool) ? table[tool] : null;
    if (!fn) fail("Unknown tool", 404);
    return fn(env, input || {}, user);
  }
  fail("Not found", 404);
}
