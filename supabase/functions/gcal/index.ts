// Google Calendar sync for the task dashboard.
// Each person connects once. The server keeps their refresh token (never sent to a browser) and puts
// their task deadlines, planned time slots and ticket deadlines on their own primary Google Calendar.
// Actions: status, statusAll (admin), connect {code}, disconnect, list {from, days}, sync {id}, syncMine
import { createClient } from "npm:@supabase/supabase-js@2.120.0";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const TZ = Deno.env.get("TEAM_TIMEZONE") ?? "Asia/Kolkata";
const SECRET = (Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "").trim().replace(/^["'\s]+|["'\s]+$/g, "");
const APP_URL = Deno.env.get("APP_URL") ?? "";
const CAL = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

type Task = Record<string, any>;
const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const parse = (s: string) => new Date(s + "T00:00:00Z");
const addD = (s: string, n: number) => { const d = parse(s); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };
const todayTZ = () => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
const hm2m = (h: string) => { const [a, b] = h.split(":").map(Number); return a * 60 + (b || 0); };
const m2hm = (m: number) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const isRec = (t: Task) => t.rep && t.rep.t && t.rep.t !== "none";
function hit(r: any, d: Date) {
  if (r.t === "daily") return true;
  if (r.t === "weekly") return (r.days || []).includes(d.getUTCDay());
  if (r.t === "monthly") { const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(); return d.getUTCDate() === Math.min(r.md || 1, last); }
  return false;
}
function occ(t: Task, from: string, to: string) {
  const out: string[] = []; const s = from > t.due ? from : t.due; let e = to;
  if (t.rep.until && t.rep.until < e) e = t.rep.until;
  for (let k = s, n = 0; k <= e && n < 400; k = addD(k, 1), n++) if (hit(t.rep, parse(k))) out.push(k);
  return out;
}

async function hash(s: string) {
  const b = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: who } = await admin.auth.getUser(token);
  if (!who?.user) return json({ error: "Please sign in again." }, 401);
  const { data: me } = await admin.from("people").select("key,name,is_admin,gone").eq("user_id", who.user.id).eq("gone", false).maybeSingle();
  if (!me) return json({ error: "Your login is not linked to anyone on the team." }, 403);

  let body: Record<string, any> = {};
  try { body = await req.json(); } catch { return json({ error: "Bad request." }, 400); }
  const action = String(body.action ?? "");

  const { data: cfg } = await admin.from("settings").select("value").eq("key", "google_client_id").maybeSingle();
  const CLIENT_ID = String(cfg?.value ?? "").trim();
  const ready = () => !!(CLIENT_ID && SECRET);

  // ---- Google tokens ----
  const access = new Map<string, string>();
  async function accessFor(key: string): Promise<string | null> {
    if (access.has(key)) return access.get(key)!;
    const { data: row } = await admin.from("gcal_tokens").select("refresh_token").eq("user_key", key).maybeSingle();
    if (!row) return null;
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: SECRET, refresh_token: row.refresh_token, grant_type: "refresh_token" }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.access_token) {
      if (j.error === "invalid_grant") { await admin.from("gcal_tokens").delete().eq("user_key", key); await admin.from("gcal_events").delete().eq("user_key", key); }
      else await admin.from("gcal_tokens").update({ last_error: String(j.error_description || j.error || r.status) }).eq("user_key", key);
      return null;
    }
    access.set(key, j.access_token);
    return j.access_token;
  }
  async function g(key: string, path: string, init?: RequestInit) {
    const at = await accessFor(key);
    if (!at) throw Object.assign(new Error("Google Calendar is not connected."), { code: "connect" });
    const r = await fetch(path, { ...(init || {}), headers: { Authorization: "Bearer " + at, "Content-Type": "application/json" } });
    if (r.status === 204) return {};
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j?.error?.message || "Google Calendar error " + r.status), { status: r.status });
    return j;
  }

  // ---- what a person's calendar should hold for one task ----
  function desired(t: Task | null, key: string) {
    const out = new Map<string, Record<string, any>>();
    if (!t || !t.due) return out;
    const isOwner = t.owner === key, isCo = t.co === key;
    if (!isOwner && !isCo) return out;
    const link = APP_URL ? `\n\nOpen the dashboard: ${APP_URL}` : "";
    const who = isCo && !isOwner ? " (co-owner)" : "";
    const base = { extendedProperties: { private: { ctd: "1", task: String(t.id) } }, reminders: { useDefault: true } };
    const deadline = (d: string, ref: string) => {
      const time = t.time || "";
      const when = time
        ? { start: { dateTime: `${d}T${m2hm(Math.max(0, hm2m(time) - 30))}:00`, timeZone: TZ }, end: { dateTime: `${d}T${time}:00`, timeZone: TZ } }
        : { start: { date: d }, end: { date: addD(d, 1) } };
      out.set(ref, { ...base, ...when, summary: `Deadline: ${t.title}${who}`, transparency: "transparent",
        description: `${t.notes ? t.notes + "\n\n" : ""}Due ${d}${time ? " by " + time : ""}. Department: ${t.dept}.${link}` });
    };
    const t0 = todayTZ();
    if (isRec(t)) {
      const done = t.doneDates || {};
      for (const d of occ(t, addD(t0, -1), addD(t0, 45))) if (!done[d]) deadline(d, "due:" + d);
    } else if (!t.done && !t.tixpost) deadline(t.due, "due");
    if (isOwner) for (const s of Array.isArray(t.slots) ? t.slots : []) {
      if (!s || !s.d || !s.s || !s.e) continue;
      out.set(`slot:${s.d}:${s.s}-${s.e}`, { ...base, summary: `Task: ${t.title}`, transparency: "opaque",
        start: { dateTime: `${s.d}T${s.s}:00`, timeZone: TZ }, end: { dateTime: `${s.d}T${s.e}:00`, timeZone: TZ },
        description: `Time planned for this task. Deadline ${t.due}${t.time ? " by " + t.time : ""}.${link}` });
    }
    for (const x of Array.isArray(t.tickets) ? t.tickets : []) {
      if (!x || x.status !== "open" || !x.due) continue;
      const time = x.time || "18:00";
      out.set("tix:" + x.id, { ...base, summary: `Ticket to fix: ${t.title}`, transparency: "transparent",
        start: { dateTime: `${x.due}T${m2hm(Math.max(0, hm2m(time) - 30))}:00`, timeZone: TZ }, end: { dateTime: `${x.due}T${time}:00`, timeZone: TZ },
        description: `${x.text}${link}` });
    }
    return out;
  }
  // refs that belong to the past are left alone, so history is not deleted
  const refDate = (ref: string) => (ref.match(/(\d{4}-\d{2}-\d{2})/) || [])[1] || "";

  async function syncOne(t: Task | null, taskId: string, key: string) {
    const want = desired(t, key);
    const { data: have } = await admin.from("gcal_events").select("ref,event_id,hash").eq("task_id", taskId).eq("user_key", key);
    const old = new Map<string, { event_id: string; hash: string | null }>((have ?? []).map((r: any) => [String(r.ref), r]));
    const t0 = todayTZ(); let n = 0;
    for (const [ref, ev] of want) {
      const h = await hash(JSON.stringify(ev));
      const cur = old.get(ref);
      if (cur && cur.hash === h) continue;
      let id = cur?.event_id;
      if (id) {
        try { await g(key, `${CAL}/${encodeURIComponent(id)}?sendUpdates=none`, { method: "PUT", body: JSON.stringify(ev) }); }
        catch (e: any) { if (e.status === 404 || e.status === 410) id = undefined; else throw e; }
      }
      if (!id) { const r = await g(key, `${CAL}?sendUpdates=none`, { method: "POST", body: JSON.stringify(ev) }); id = r.id; }
      await admin.from("gcal_events").upsert({ task_id: taskId, user_key: key, ref, event_id: id, hash: h });
      n++;
    }
    for (const [ref, row] of old) {
      if (want.has(ref)) continue;
      const d = refDate(ref);
      if (t && d && d < addD(t0, -1) && !ref.startsWith("tix:")) continue;
      try { await g(key, `${CAL}/${encodeURIComponent(row.event_id)}?sendUpdates=none`, { method: "DELETE" }); }
      catch (e: any) { if (e.status !== 404 && e.status !== 410) throw e; }
      await admin.from("gcal_events").delete().eq("task_id", taskId).eq("user_key", key).eq("ref", ref);
      n++;
    }
    return n;
  }
  async function connectedKeys(keys: string[]) {
    const ks = [...new Set(keys.filter(Boolean))];
    if (!ks.length) return [] as string[];
    const { data } = await admin.from("gcal_tokens").select("user_key").in("user_key", ks);
    return (data ?? []).map((r) => r.user_key as string);
  }

  if (action === "status") {
    const { data } = await admin.from("gcal_tokens").select("google_email,connected_at,last_sync,last_error").eq("user_key", me.key).maybeSingle();
    return json({ ready: ready(), clientId: CLIENT_ID, connected: !!data, email: data?.google_email ?? null, lastSync: data?.last_sync ?? null, error: data?.last_error ?? null });
  }

  if (action === "statusAll") {
    if (!me.is_admin) return json({ error: "Only an admin can do this." }, 403);
    const { data } = await admin.from("gcal_tokens").select("user_key,google_email,last_sync");
    const shape = { set: SECRET.length > 0, length: SECRET.length, prefixOk: SECRET.startsWith("GOCSPX-"), oddChars: /[^A-Za-z0-9_-]/.test(SECRET), looksLikeId: SECRET.includes("googleusercontent") };
    return json({ ready: ready(), people: data ?? [], secret: shape });
  }

  if (!ready()) return json({ error: "Google Calendar is not fully set up yet. The admin needs to add the Google client secret in Supabase.", code: "setup" }, 400);

  if (action === "connect") {
    const code = String(body.code ?? "");
    if (!code) return json({ error: "Missing code." }, 400);
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: CLIENT_ID, client_secret: SECRET, redirect_uri: "postmessage", grant_type: "authorization_code" }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return json({ error: `Google refused the connection (${j.error_description || j.error || r.status}).` }, 400);
    if (!String(j.scope || "").includes("calendar")) return json({ error: "Calendar access was not ticked on Google's screen. Connect again and tick the calendar box.", code: "scope" }, 400);
    if (!j.refresh_token) {
      const { data: had } = await admin.from("gcal_tokens").select("user_key").eq("user_key", me.key).maybeSingle();
      if (!had) return json({ error: "Google did not give lasting access. Remove “HiveSchool dashboard” at myaccount.google.com/permissions, then connect again.", code: "norefresh" }, 400);
    }
    let email: string | null = null;
    try {
      const c = await fetch("https://www.googleapis.com/calendar/v3/calendars/primary", { headers: { Authorization: "Bearer " + j.access_token } });
      email = (await c.json())?.id ?? null;
    } catch { /* not needed */ }
    const row: Record<string, unknown> = { user_key: me.key, google_email: email, connected_at: new Date().toISOString(), last_error: null };
    if (j.refresh_token) row.refresh_token = j.refresh_token;
    await admin.from("gcal_tokens").upsert(row);
    access.set(me.key, j.access_token);
    return json({ ok: true, email });
  }

  if (action === "disconnect") {
    const { data: row } = await admin.from("gcal_tokens").select("refresh_token").eq("user_key", me.key).maybeSingle();
    if (row) {
      const { data: evs } = await admin.from("gcal_events").select("event_id").eq("user_key", me.key);
      for (const e of evs ?? []) { try { await g(me.key, `${CAL}/${encodeURIComponent(e.event_id)}?sendUpdates=none`, { method: "DELETE" }); } catch { /* already gone */ } }
      await fetch("https://oauth2.googleapis.com/revoke?token=" + encodeURIComponent(row.refresh_token), { method: "POST" }).catch(() => {});
    }
    await admin.from("gcal_events").delete().eq("user_key", me.key);
    await admin.from("gcal_tokens").delete().eq("user_key", me.key);
    return json({ ok: true });
  }

  if (action === "list") {
    const from = String(body.from ?? ""), days = Math.min(31, Math.max(1, Number(body.days) || 7));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return json({ error: "Bad date." }, 400);
    const items: unknown[] = []; let pageToken = "";
    try {
      for (let i = 0; i < 4; i++) {
        const qs = new URLSearchParams({ timeMin: new Date(from + "T00:00:00Z").toISOString(), timeMax: new Date(addD(from, days) + "T23:59:59Z").toISOString(), singleEvents: "true", orderBy: "startTime", maxResults: "250", timeZone: TZ });
        if (pageToken) qs.set("pageToken", pageToken);
        const p = await g(me.key, `${CAL}?${qs}`);
        for (const x of p.items ?? []) {
          if (x?.extendedProperties?.private?.ctd === "1") continue;
          items.push({ id: x.id, summary: x.summary, status: x.status, start: x.start, end: x.end, eventType: x.eventType, transparency: x.transparency, declined: (x.attendees || []).some((a: any) => a.self && a.responseStatus === "declined") });
        }
        if (!p.nextPageToken) break; pageToken = p.nextPageToken;
      }
    } catch (e: any) { return json({ error: e.message, code: e.code || "" }, e.code === "connect" ? 409 : 502); }
    return json({ items, timeZone: TZ });
  }

  if (action === "sync") {
    const id = String(body.id ?? "");
    if (!id) return json({ error: "Missing task." }, 400);
    const { data: row } = await admin.from("tasks").select("data").eq("id", id).maybeSingle();
    const t = (row?.data ?? null) as Task | null;
    const { data: mapped } = await admin.from("gcal_events").select("user_key").eq("task_id", id);
    const mappedKeys = (mapped ?? []).map((r) => r.user_key as string);
    if (t && !me.is_admin && ![t.by, t.owner, t.co].includes(me.key)) return json({ error: "Not your task." }, 403);
    if (!t && !me.is_admin && !mappedKeys.length) return json({ ok: true, changed: 0 });
    const keys = await connectedKeys([t?.owner, t?.co, ...mappedKeys]);
    let changed = 0; const errors: string[] = [];
    for (const k of keys) {
      try { changed += await syncOne(t, id, k); await admin.from("gcal_tokens").update({ last_sync: new Date().toISOString(), last_error: null }).eq("user_key", k); }
      catch (e: any) { errors.push(`${k}: ${e.message}`); await admin.from("gcal_tokens").update({ last_error: e.message }).eq("user_key", k); }
    }
    return json({ ok: !errors.length, changed, synced: keys, errors });
  }

  if (action === "syncMine") {
    const k = me.key;
    if (!(await connectedKeys([k])).length) return json({ ok: false, code: "connect", error: "Google Calendar is not connected." }, 409);
    const { data: mine } = await admin.from("tasks").select("id,data").or(`owner_key.eq.${k},co_key.eq.${k}`).limit(1000);
    const { data: mapped } = await admin.from("gcal_events").select("task_id").eq("user_key", k);
    const ids = new Set<string>([...(mine ?? []).map((r) => r.id as string), ...(mapped ?? []).map((r) => r.task_id as string)]);
    const byId = new Map((mine ?? []).map((r) => [r.id as string, r.data as Task]));
    let changed = 0; let err = "";
    for (const id of ids) {
      let t = byId.get(id) ?? null;
      if (!t) { const { data } = await admin.from("tasks").select("data").eq("id", id).maybeSingle(); t = (data?.data ?? null) as Task | null; }
      try { changed += await syncOne(t, id, k); }
      catch (e: any) { err = e.message; if (e.code === "connect") break; }
    }
    await admin.from("gcal_tokens").update({ last_sync: new Date().toISOString(), last_error: err || null }).eq("user_key", k);
    return json({ ok: !err, changed, tasks: ids.size, error: err || null });
  }

  return json({ error: "Unknown action." }, 400);
});
