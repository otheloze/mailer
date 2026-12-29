// Checks the sending controls on a running server with a throwaway customer, removed afterwards.
// Sends no email: the campaign is never approved. Usage is the same as smoke-test.mjs.
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import https from "node:https";
const require = createRequire(process.cwd() + "/package.json");
const { createClient } = require("@supabase/supabase-js");
const { createServerClient } = require("@supabase/ssr");
const env = process.env, HOST = "mymailmarket.com", ip = process.argv[2], caFile = process.argv[3];
const agent = new https.Agent({ ca: caFile ? readFileSync(caFile) : undefined, lookup: ip ? (h, o, cb) => (o.all ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4)) : undefined });
let cookie = "";
const call = (path, method = "GET", body) => new Promise((resolve, reject) => {
  const data = body ? JSON.stringify(body) : undefined;
  const r = https.request({ host: HOST, path, method, agent, timeout: 40000, headers: { cookie, ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}) } }, (res) => { let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => { let j = {}; try { j = JSON.parse(t); } catch {} resolve({ status: res.statusCode, ...j }); }); });
  r.on("timeout", () => r.destroy(new Error("timeout"))); r.on("error", reject); r.end(data);
});
let failures = 0;
const check = (name, good, detail = "") => { if (!good) failures++; console.log(good ? "PASS" : "FAIL", name, detail); };
const ok = (r) => { if (r.error) throw new Error(r.error.message); return r.data; };
const admin = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const tag = randomBytes(5).toString("hex"), email = `success+mmctl${tag}@simulator.amazonses.com`, password = randomBytes(18).toString("base64url") + "aA1!";
let userId;
try {
  userId = ok(await admin.auth.admin.createUser({ email, password, email_confirm: true })).user.id;
  const jar = new Map();
  const browser = createServerClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_ANON_KEY, { cookies: { getAll: () => [...jar].map(([name, value]) => ({ name, value })), setAll: (c) => c.forEach(({ name, value }) => jar.set(name, value)) } });
  ok(await browser.auth.signInWithPassword({ email, password }));
  cookie = [...jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
  const pkg = ok(await admin.from("subscription_packages").select("id").limit(1).single());
  ok(await admin.from("client_subscriptions").insert({ user_id: userId, package_id: pkg.id, status: "active", expires_at: new Date(Date.now() + 3_600_000).toISOString() }));
  ok(await admin.from("profiles").upsert({ id: userId, company_name: "Test", email_footer: "1 Test Street" }, { onConflict: "id" }));
  const audience = ok(await admin.from("audiences").insert({ user_id: userId, name: `Controls ${tag}` }).select("id").single());
  const contact = ok(await admin.from("contacts").insert({ user_id: userId, audience_id: audience.id, email, status: "subscribed", consent_at: new Date().toISOString(), consent_source: "test" }).select("id").single());
  const { count } = await admin.from("contact_emails").select("id", { count: "exact", head: true }).eq("contact_id", contact.id);
  if (!count) ok(await admin.from("contact_emails").insert({ user_id: userId, contact_id: contact.id, email, status: "subscribed", is_primary: true, consent_at: new Date().toISOString(), consent_source: "test" }));
  const make = async (change) => { const r = await call("/api/campaigns", "POST", { name: "Controls test", subject: "Hello", audience_id: audience.id, html: "<p>Our new menu is ready.</p>", ...change }); if (!r.campaign) throw new Error(`campaign: ${r.status} ${r.error}`); return r.campaign.id; };

  const first = await make({});
  let r = await call(`/api/campaigns/${first}/send`, "POST", {});
  check("first campaign is held", r.status === 409 && r.code === "review_pending", `${r.status} ${r.code ?? r.error}`);
  r = await call(`/api/campaigns/${first}/send`, "POST", {});
  let rows = ok(await admin.from("campaign_reviews").select("reasons,status,recipients").eq("user_id", userId));
  check("asking twice keeps one request", rows.length === 1 && rows[0].status === "pending" && rows[0].recipients === 1, JSON.stringify(rows));
  const scam = await make({ from_name: "PayPal Support", html: "<p>Get a low interest loan today.</p>" });
  await call(`/api/campaigns/${scam}/send`, "POST", {});
  rows = ok(await admin.from("campaign_reviews").select("reasons").eq("campaign_id", scam));
  check("fake sender name and loan wording are flagged", rows[0]?.reasons.length === 3, JSON.stringify(rows[0]?.reasons));
  const key = await make({ html: "<p>-----BEGIN PRIVATE KEY-----</p>" });
  r = await call(`/api/campaigns/${key}/send`, "POST", {});
  check("private key is blocked", r.status === 400 && r.code === "private_key", `${r.status} ${r.code}`);
  ok(await admin.from("campaign_reviews").update({ status: "rejected", note: "Test note" }).eq("campaign_id", first).select("id"));
  r = await call(`/api/campaigns/${first}/send`, "POST", {});
  check("rejection and its reason are shown", r.code === "review_rejected" && r.error.includes("Test note"), r.code);
  ok(await admin.from("campaign_events").insert([...Array(110)].map((_, i) => ({ user_id: userId, campaign_id: first, provider_event_id: `mmctl-${tag}-${i}`, event_type: i < 100 ? "email.sent" : "email.bounced", occurred_at: new Date().toISOString() }))).select("id"));
  r = await call(`/api/campaigns/${scam}/send`, "POST", {});
  check("10% bounces pauses the account", r.status === 403 && r.code === "sending_paused", r.error);
  const states = ok(await admin.from("campaigns").select("status").eq("user_id", userId));
  check("every campaign is still a draft", states.length === 3 && states.every((c) => c.status === "draft"));
  const [list, act] = [await call("/api/admin/sending-controls"), await call("/api/admin/sending-controls", "POST", { action: "resume", userId })];
  check("customers cannot use the admin controls", list.status === 403 && act.status === 403, `${list.status} ${act.status}`);
} catch (e) { failures++; console.log("FAIL", e.message); }
finally {
  if (userId) {
    const { error } = await admin.auth.admin.deleteUser(userId);
    const left = await Promise.all(["campaigns", "campaign_reviews", "sending_controls", "campaign_events", "contacts", "client_subscriptions"].map(async (t) => (await admin.from(t).select("user_id", { count: "exact", head: true }).eq("user_id", userId)).count));
    check("cleanup: account and its data removed", !error && left.every((n) => n === 0), error?.message ?? "");
  }
}
console.log(failures ? `${failures} FAILED` : "ALL PASSED"); process.exit(failures ? 1 : 0);
