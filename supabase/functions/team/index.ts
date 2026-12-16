// Company task dashboard: server-side actions that need the service role.
//   createPerson, resetPassword, removePerson, restorePerson  (admin only)
//   setPhone                                                   (any team member, for themselves)
//   slackTest (admin: check the token and DM yourself)
//   notify                                                     (Slack DM for a task; allocator or admin)
import { createClient } from "npm:@supabase/supabase-js@2.120.0";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const DOMAIN = "hiveschool.co";
// One-time starting password: shown once to the admin, and the person must change it at first sign-in.
function tempPassword() {
  const words = "maple river cedar orbit lumen amber delta harbor quartz meadow falcon cobalt".split(" ");
  const b = new Uint32Array(3); crypto.getRandomValues(b);
  return `${words[b[0] % words.length]}-${words[b[1] % words.length]}-${1000 + (b[2] % 9000)}`;
}
const APP_URL = Deno.env.get("APP_URL") ?? "";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: who } = await admin.auth.getUser(token);
  if (!who?.user) return json({ error: "Please sign in again." }, 401);
  const { data: me } = await admin.from("people").select("*").eq("user_id", who.user.id).eq("gone", false).maybeSingle();
  if (!me) return json({ error: "Your login is not linked to anyone on the team." }, 403);

  let body: Record<string, any> = {};
  try { body = await req.json(); } catch { return json({ error: "Bad request." }, 400); }
  const action = String(body.action ?? "");

  const needAdmin = ["createPerson", "resetPassword", "removePerson", "restorePerson"];
  if (needAdmin.includes(action) && !me.is_admin) return json({ error: "Only an admin can do this." }, 403);

  if (action === "createPerson") {
    const name = String(body.name ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
    if (!name) return json({ error: "Name is required." }, 400);
    const base = name.toLowerCase().replace(/[^a-z0-9]/g, "") || "person";
    let key = base;
    for (let i = 2; ; i++) {
      const { data } = await admin.from("people").select("key").eq("key", key).maybeSingle();
      if (!data) break;
      key = base + i;
    }
    const email = String(body.email ?? "").trim().toLowerCase() || `${key}@${DOMAIN}`;
    const password = tempPassword();
    const { data: created, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: { name } });
    if (error) return json({ error: `Could not create the login: ${error.message}` }, 400);
    const row = {
      key, name, email, user_id: created.user.id,
      role: String(body.role ?? "").slice(0, 60),
      slack_id: String(body.slack ?? "").toUpperCase().slice(0, 20),
      depts: Array.isArray(body.depts) ? body.depts.map(String) : [],
      must_change: true,
      sort: 1000,
    };
    const { error: e2 } = await admin.from("people").insert(row);
    if (e2) { await admin.auth.admin.deleteUser(created.user.id); return json({ error: e2.message }, 400); }
    return json({ ok: true, key, email, password });
  }

  if (action === "resetPassword") {
    const { data: p } = await admin.from("people").select("*").eq("key", String(body.key)).maybeSingle();
    if (!p?.user_id) return json({ error: "That person has no login." }, 400);
    const password = tempPassword();
    const { error } = await admin.auth.admin.updateUserById(p.user_id, { password });
    if (error) return json({ error: error.message }, 400);
    await admin.from("people").update({ must_change: true }).eq("key", p.key);
    return json({ ok: true, email: p.email, password });
  }

  if (action === "removePerson" || action === "restorePerson") {
    const { data: p } = await admin.from("people").select("*").eq("key", String(body.key)).maybeSingle();
    if (!p) return json({ error: "No such person." }, 400);
    if (p.user_id === who.user.id) return json({ error: "You cannot remove yourself." }, 400);
    const gone = action === "removePerson";
    const upd = gone ? { gone: true, was: p.depts, depts: [] } : { gone: false, depts: p.was?.length ? p.was : p.depts, was: [] };
    const { error } = await admin.from("people").update(upd).eq("key", p.key);
    if (error) return json({ error: error.message }, 400);
    if (p.user_id) await admin.auth.admin.updateUserById(p.user_id, { ban_duration: gone ? "876000h" : "none" });
    return json({ ok: true });
  }

  if (action === "setPhone") {
    const raw = String(body.phone ?? "").replace(/[\s()-]/g, "");
    const phone = raw.startsWith("+") ? raw : raw.length === 10 ? "+91" + raw : raw;
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) return json({ error: "Enter a mobile number with country code, like +91 98765 43210." }, 400);
    const { error } = await admin.auth.admin.updateUserById(who.user.id, { phone: phone.slice(1), phone_confirm: true });
    if (error) return json({ error: error.message.includes("already") ? "That number is already used by another login." : error.message }, 400);
    await admin.from("people").update({ phone }).eq("user_id", who.user.id);
    return json({ ok: true, phone });
  }

  if (action === "slackTest") {
    if (!me.is_admin) return json({ error: "Only an admin can do this." }, 403);
    const tk = (Deno.env.get("SLACK_BOT_TOKEN") ?? "").trim();
    if (!tk) return json({ ok: false, error: "There is no SLACK_BOT_TOKEN saved in Supabase yet." });
    if (!tk.startsWith("xoxb-")) return json({ ok: false, error: "The saved SLACK_BOT_TOKEN does not start with xoxb-. Copy the Bot User OAuth Token, not another token." });
    const a = await fetch("https://slack.com/api/auth.test", { method: "POST", headers: { Authorization: `Bearer ${tk}` } }).then((r) => r.json()).catch(() => ({}));
    if (!a.ok) return json({ ok: false, error: `Slack did not accept the token (${a.error ?? "no answer"}).` });
    if (!me.slack_id) return json({ ok: false, error: `The token works (workspace ${a.team}), but you have no Slack member ID saved, so there is nobody to message.` });
    const r = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST", headers: { Authorization: `Bearer ${tk}`, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel: me.slack_id, text: `Test from the HiveSchool task dashboard. Slack is connected, and people will get a message here when they are given a task.` }),
    }).then((x) => x.json()).catch(() => ({}));
    if (!r.ok) return json({ ok: false, error: `The token works (workspace ${a.team}), but the message failed: ${r.error ?? "no answer"}.` });
    return json({ ok: true, team: a.team, bot: a.user });
  }

  if (action === "notify") {
    const tokenSlack = (Deno.env.get("SLACK_BOT_TOKEN") ?? "").trim();
    const { data: t } = await admin.from("tasks").select("data").eq("id", String(body.id)).maybeSingle();
    if (!t) return json({ error: "Task not found." }, 404);
    const d = t.data as Record<string, any>;
    if (d.by !== me.key && !me.is_admin) return json({ error: "Only the person who allocated the task can message about it." }, 403);
    const co = !!body.co;
    const toKey = co ? d.co : d.owner;
    const { data: people } = await admin.from("people").select("key,name,slack_id");
    const P = Object.fromEntries((people ?? []).map((x) => [x.key, x]));
    const to = P[toKey];
    if (!to?.slack_id) return json({ status: "none" });
    if (!tokenSlack) return json({ status: "failed", error: "Slack is not set up for the dashboard yet. Ask the admin to add the Slack bot token." });
    const nm = (k: string) => P[k]?.name ?? "Someone";
    const lines = [co
      ? `*${nm(d.by)}* has made you co-owner of a task on the Company task dashboard. The main owner is *${nm(d.owner)}*.`
      : `*${nm(d.by)}* has allocated you a task on the Company task dashboard.`, "", `*${d.title}*`];
    if (!co && d.co && P[d.co]) lines.push(`Co-owner: ${nm(d.co)}`);
    if (d.notes) lines.push(String(d.notes));
    if (body.groupSize > 1) lines.push("", `This is a team task: ${body.groupSize} people each have their own copy.`);
    lines.push("", `Department: ${d.dept}`, String(body.when ?? `Deadline: ${d.due}`));
    const link = APP_URL || (typeof body.url === "string" && body.url.startsWith("https://") ? body.url.slice(0, 200) : "");
    if (link) lines.push("", `Open the dashboard: ${link}`);
    const r = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { "Authorization": `Bearer ${tokenSlack}`, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel: to.slack_id, text: lines.join("\n"), unfurl_links: false }),
    });
    const out = await r.json().catch(() => ({}));
    const status = out.ok ? "sent" : "failed";
    if (!co) await admin.from("tasks").update({ data: { ...d, slack: status } }).eq("id", String(body.id));
    return json({ status, error: out.ok ? undefined : `Slack said: ${out.error ?? r.status}` });
  }

  return json({ error: "Unknown action." }, 400);
});
