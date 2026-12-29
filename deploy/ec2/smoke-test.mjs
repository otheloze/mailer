// End-to-end check of a running server using a throwaway account, removed afterwards.
// Run on the server with the app's environment loaded, from the release folder:
//   node smoke-test.mjs [ip-to-connect-to] [ca-file]
// Sends two emails and one bounce, to Amazon's simulated inboxes. Never prints secrets.
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import https from "node:https";
const require = createRequire(process.cwd() + "/package.json");
const { createClient } = require("@supabase/supabase-js");
const { createServerClient } = require("@supabase/ssr");

const env = process.env, HOST = "mymailmarket.com", ip = process.argv[2], caFile = process.argv[3];
const agent = new https.Agent({
  keepAlive: true, ca: caFile ? readFileSync(caFile) : undefined,
  lookup: ip ? (h, o, cb) => (o.all ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4)) : undefined,
});
function call(path, { method = "GET", body, headers = {} } = {}) {
  const data = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  const t = Date.now();
  return new Promise((resolve, reject) => {
    const r = https.request({ host: HOST, path, method, agent, timeout: 40000, headers: { ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
      let text = ""; res.setEncoding("utf8"); res.on("data", (c) => (text += c));
      res.on("end", () => { let json = null; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, location: res.headers.location, text, json, ms: Date.now() - t }); });
    });
    r.on("timeout", () => r.destroy(new Error("timeout"))); r.on("error", reject); r.end(data);
  });
}
let failures = 0;
async function check(name, fn) {
  try { const note = await fn(); console.log("PASS", name, note ?? ""); return true; }
  catch (e) { failures++; console.log("FAIL", name, "-", String(e.message).slice(0, 220)); return false; }
}
const expect = (r, status) => { if (r.status !== status) throw new Error(`status ${r.status}, wanted ${status}: ${r.json?.error ?? r.location ?? ""}`); return r; };

const publicChecks = [
  ...["/", "/pricing", "/products", "/login", "/signup", "/contact", "/download", "/privacy", "/domains/buy", "/sitemap.xml", "/api/health"]
    .map((p) => check(`page ${p}`, async () => `${expect(await call(p), 200).ms}ms`)),
  check("script files load", async () => { const m = (await call("/login")).text.match(/\/_next\/static\/[^"\\]+\.js/); if (!m) throw new Error("no script found"); expect(await call(m[0]), 200); }),
  check("dashboard needs sign-in", async () => { const r = expect(await call("/dashboard"), 307); if (!/\/login$/.test(r.location)) throw new Error(r.location); if (/localhost|127\.0\.0\.1/.test(r.location)) throw new Error("internal address leaked: " + r.location); return r.location; }),
  check("lead data store is closed", async () => { const r = expect(await call("/lead-data"), 307); if (!/\/products$/.test(r.location)) throw new Error(r.location); if (/lead data/i.test((await call("/")).text + (await call("/products")).text)) throw new Error("still mentioned"); const o = await call("/api/lead-orders/checkout", { method: "POST", body: {} }); if (o.status === 200) throw new Error("checkout still works"); }),
  check("Truehost domain search", async () => { const r = expect(await call("/api/domains/search", { method: "POST", body: { domain: `mm-test-${randomBytes(4).toString("hex")}.com` } }), 200); return `${r.ms}ms`; }),
  check("background worker is not public", async () => { expect(await call("/api/internal/worker", { method: "POST" }), 404); }),
  check("background worker refuses a wrong key", async () => { const r = await fetch("http://127.0.0.1:3000/api/internal/worker", { method: "POST", headers: { authorization: "Bearer wrong" } }); if (r.status !== 404) throw new Error(`status ${r.status}`); }),
  check("unsubscribe refuses a forged link", async () => { expect(await call("/api/unsubscribe?t=YUBiLmM.0.x", { method: "POST" }), 400); expect(await call("/unsubscribe?t=YUBiLmM.0.x"), 200); }),
  check("Paystack webhook refuses bad signature", async () => { expect(await call("/api/webhooks/paystack", { method: "POST", body: { event: "charge.success" } }), 400); }),
  check("Paystack key works from this server", async () => { const r = await fetch("https://api.paystack.co/transaction?perPage=1", { headers: { authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}` } }); if (!r.ok) throw new Error(`status ${r.status}`); }),
  check("PayPal key works from this server", async () => {
    const base = env.PAYPAL_ENVIRONMENT === "live" ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com";
    const r = await fetch(base + "/v1/oauth2/token", { method: "POST", body: "grant_type=client_credentials", headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic " + Buffer.from(`${env.NEXT_PUBLIC_PAYPAL_CLIENT_ID || env.PAYPAL_CLIENT_ID}:${env.PAYPAL_CLIENT_SECRET}`).toString("base64") } });
    if (!r.ok) throw new Error(`status ${r.status}`); return env.PAYPAL_ENVIRONMENT;
  }),
  check("Hunter key works from this server", async () => { const r = await fetch("https://api.hunter.io/v2/account", { headers: { "x-api-key": env.HUNTER_API_KEY } }); if (!r.ok) throw new Error(`status ${r.status}`); }),
];

const admin = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const tag = randomBytes(5).toString("hex"), email = `success+mmtest${tag}@simulator.amazonses.com`, password = randomBytes(18).toString("base64url") + "aA1!";
const bouncing = `bounce+mmtest${tag}@simulator.amazonses.com`;
let userId, audienceId;
async function accountChecks() {
  try {
    const made = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (made.error) throw made.error; userId = made.data.user.id;
    const jar = new Map();
    const browser = createServerClient(env.NEXT_PUBLIC_SUPABASE_URL, env.NEXT_PUBLIC_SUPABASE_ANON_KEY, { cookies: { getAll: () => [...jar].map(([name, value]) => ({ name, value })), setAll: (c) => c.forEach(({ name, value }) => jar.set(name, value)) } });
    const signed = await browser.auth.signInWithPassword({ email, password }); if (signed.error) throw signed.error;
    const headers = { cookie: [...jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ") };
    await Promise.all(["/dashboard", "/contacts", "/audiences", "/campaigns", "/templates", "/analytics", "/scheduled", "/verify", "/settings", "/subscriptions"].map((p) => check(`signed in ${p}`, async () => `${expect(await call(p, { headers }), 200).ms}ms`)));
    await check("free email check", async () => { expect(await call("/api/emails/verify", { method: "POST", headers, body: { emails: ["someone@gmail.com"] } }), 200); });
    await check("create audience", async () => { const r = expect(await call("/api/audiences", { method: "POST", headers, body: { name: `EC2 test ${tag}` } }), 201); audienceId = r.json.audience.id; });
    await check("add contact", async () => { const r = await call("/api/contacts", { method: "POST", headers, body: { email, firstName: "Test", audienceId, consent: true, consentSource: "server migration test" } }); if (![200, 201].includes(r.status)) expect(r, 201); return r.json?.warning ?? ""; });
    await check("purchased lists are refused", async () => { expect(await call("/api/contacts", { method: "POST", headers, body: { email: `x${tag}@example.com`, audienceId, consent: true, consentSource: "Purchased list" } }), 400); });
    let campaignId;
    await check("send test email", async () => {
      const c = expect(await call("/api/campaigns", { method: "POST", headers, body: { name: "EC2 test", subject: "EC2 migration test", audience_id: audienceId, html: "<p>Server migration test.</p>" } }), 201); campaignId = c.json.campaign.id;
      const r = expect(await call(`/api/campaigns/${campaignId}/send`, { method: "POST", headers, body: { testEmail: email } }), 200); return `${r.ms}ms ${r.json.id}`;
    });
    await check("send a campaign: queue, worker, delivery and bounce events", async () => {
      const ok = (r) => { if (r.error) throw r.error; return r.data; };
      const pkg = ok(await admin.from("subscription_packages").select("id").limit(1).single());
      ok(await admin.from("client_subscriptions").insert({ user_id: userId, package_id: pkg.id, status: "active", expires_at: new Date(Date.now() + 3_600_000).toISOString() }));
      ok(await admin.from("credit_balances").upsert({ user_id: userId, email_sending: 10 }, { onConflict: "user_id" }));
      ok(await admin.from("profiles").upsert({ id: userId, company_name: "Test", email_footer: "1 Test Street" }, { onConflict: "id" }));
      expect(await call("/api/contacts", { method: "POST", headers, body: { email: bouncing, audienceId, consent: true, consentSource: "server migration test" } }), 201);
      expect(await call(`/api/campaigns/${campaignId}/send`, { method: "POST", headers, body: {} }), 409); // held for review
      ok(await admin.from("campaign_reviews").update({ status: "approved" }).eq("campaign_id", campaignId));
      const r = expect(await call(`/api/campaigns/${campaignId}/send`, { method: "POST", headers, body: {} }), 200);
      if (r.json.eligibleContacts !== 2) throw new Error(`queued for ${r.json.eligibleContacts}`);
      const start = Date.now(); let p;
      while (Date.now() - start < 50000) { await new Promise((done) => setTimeout(done, 3000)); p = (await call(`/api/campaigns/${campaignId}/progress`, { headers })).json; if (p.delivered === 1 && p.bounced === 1 && p.campaignStatus === "sent") break; }
      const { email_sending: left } = ok(await admin.from("credit_balances").select("email_sending").eq("user_id", userId).single());
      const status = ok(await admin.from("contact_emails").select("status").eq("user_id", userId).eq("email", bouncing).single()).status;
      if (!(p.delivered === 1 && p.bounced === 1 && left === 8 && status === "bounced")) throw new Error(JSON.stringify({ campaign: p.campaignStatus, delivered: p.delivered, bounced: p.bounced, credits: left, status }));
      return `${Date.now() - start}ms`;
    });
    if (audienceId) await check("delete audience and contact", async () => { expect(await call(`/api/audiences/${audienceId}`, { method: "DELETE", headers, body: { deleteContacts: true } }), 200); });
  } catch (e) { failures++; console.log("FAIL account test -", e.message); }
  finally {
    if (userId) await check("cleanup: account and its data removed", async () => {
      await admin.from("email_suppressions").delete().in("email", [email, bouncing]);
      const { error } = await admin.auth.admin.deleteUser(userId); if (error) throw error;
      const { count } = await admin.from("audiences").select("id", { count: "exact", head: true }).eq("user_id", userId);
      if (count) throw new Error(`${count} audience rows left`);
    });
  }
}
await Promise.all([...publicChecks, accountChecks()]);
console.log(failures ? `${failures} FAILED` : "ALL PASSED"); process.exit(failures ? 1 : 0);
