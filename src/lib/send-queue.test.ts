// Runs the real migrations and queue functions in an in-memory Postgres; only SES is replaced.
import { readdirSync, readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { settleSend, stopSend } from "./campaign-sends";
import { recordMailEvent, type MailEvent } from "./mail-events";
import { classifySendError, runSendQueue } from "./send-queue";

let db: PGlite;
const USER = "00000000-0000-4000-8000-000000000001";
type Row = Record<string, unknown>;

/** The few Supabase client calls the queue makes, answered by the in-memory database. */
function client() {
  const run = async (sql: string, values: unknown[]) => { try { return { data: (await db.query<Row>(sql, values)).rows, error: null }; } catch (error) { return { data: null, error: { message: (error as Error).message } }; } };
  const from = (table: string) => {
    const values: unknown[] = []; const where: string[] = []; let head = "";
    const exec = () => run(`${head}${where.length ? ` where ${where.join(" and ")}` : ""}${head.startsWith("update") ? " returning *" : ""}`, values);
    const query = {
      select: (columns: string) => { if (!head) head = `select ${columns} from ${table}`; return query; },
      update: (row: Row) => { head = `update ${table} set ${Object.entries(row).map(([key, value]) => { values.push(value); return `${key} = $${values.length}`; }).join(", ")}`; return query; },
      eq: (key: string, value: unknown) => { values.push(value); where.push(`${key} = $${values.length}`); return query; },
      in: (key: string, list: unknown[]) => { where.push(`${key} in (${list.map((value) => { values.push(value); return `$${values.length}`; }).join(",")})`); return query; },
      maybeSingle: async () => { const { data, error } = await exec(); return { data: data?.[0] ?? null, error }; },
      then: (resolve: (value: unknown) => void) => { void exec().then(resolve); },
    };
    return query;
  };
  const rpc = async (name: string, args: Row = {}) => {
    const keys = Object.keys(args);
    const { data, error } = await run(`select * from public.${name}(${keys.map((key, i) => `${key} => $${i + 1}`).join(", ")})`, keys.map((key) => args[key]));
    const scalar = data?.length === 1 && Object.keys(data[0]).length === 1 && name in data[0];
    return { data: scalar ? data![0][name] : data, error };
  };
  return { from, rpc } as unknown as SupabaseClient;
}
const one = async (sql: string, values: unknown[] = []) => (await db.query<Row>(sql, values)).rows[0];
const statuses = async (table: string, where = "true") => Object.fromEntries((await db.query<{ status: string; n: number }>(`select status::text, count(*)::int n from ${table} where ${where} group by 1`)).rows.map((row) => [row.status, row.n]));

beforeAll(async () => {
  db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`create role anon; create role authenticated; create role service_role; create schema auth;
    create table auth.users (id uuid primary key default gen_random_uuid(), email text, raw_user_meta_data jsonb default '{}', raw_app_meta_data jsonb default '{}', created_at timestamptz default now());
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
    create function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
    create function auth.role() returns text language sql stable as $$ select 'service_role' $$;`);
  const dir = "supabase/migrations/";
  for (const file of readdirSync(dir).sort()) {
    if (file.startsWith("202612290003")) {
      // History that must survive the change of provider.
      await db.exec(`insert into auth.users (id, email) values ('${USER}', 'owner@example.com');
        insert into campaign_events (user_id, resend_event_id, event_type, occurred_at, payload) values
          ('${USER}', 'e1', 'contact.updated', now(), '{"email":"Left@Example.com","unsubscribed":true}'),
          ('${USER}', 'e2', 'email.bounced', now(), '{"to":["left@example.com"],"bounce":{"type":"Permanent"}}'),
          ('${USER}', 'e3', 'email.bounced', now(), '{"to":["full@example.com"],"bounce":{"type":"Transient"}}'),
          ('${USER}', 'e4', 'suppression.added', now(), '{"email":"gone@example.com","origin":"bounce"}');
        insert into campaigns (user_id, name, status, updated_at) values ('${USER}', 'stuck', 'sending', now() - interval '5 days');`);
      await db.exec(readFileSync(dir + file, "utf8"));
    }
    try { await db.exec(readFileSync(dir + file, "utf8")); } catch (error) { throw new Error(`${file}: ${(error as Error).message}`); }
  }
}, 60_000);
afterAll(() => db.close());

let audience: string;
let campaign: string;
let settled: [string, number][];
const admin = client();
const settle = (client: SupabaseClient, id: string) => settleSend(client, id, async (_user, key, sent) => { settled.push([key, sent]); return null; });
const allowance = async () => ({ enabled: true, perSecond: 14, max: 50_000, remaining: 50_000 });
const health = async () => null;
const sleep = async () => undefined;
const run = (deps: Parameters<typeof runSendQueue>[2] = {}) => runSendQueue(admin, Date.now() + 20_000, { settle, allowance, health, sleep, ...deps });

beforeEach(async () => {
  process.env.UNSUBSCRIBE_SECRET = "s".repeat(40);
  settled = [];
  await db.exec("delete from campaign_sends; delete from campaigns where name <> 'stuck'; delete from audiences; delete from contacts; delete from email_suppressions where source <> 'history'; delete from campaign_events where provider_event_id is not null;");
  audience = (await one("insert into audiences (user_id, name) values ($1, 'List') returning id", [USER])).id as string;
  campaign = (await one("insert into campaigns (user_id, audience_id, name, subject, html) values ($1, $2, 'News', 'Hi', '<p>Hi</p>') returning id", [USER, audience])).id as string;
});
async function contacts(count: number, name = "p") {
  await db.query(`with c as (insert into contacts (user_id, audience_id, email, status, consent_at) select $1, $2, $3 || i || '@example.com', 'subscribed', now() from generate_series(1, $4::int) i returning *)
    insert into contact_emails (user_id, contact_id, email, status, consent_at, is_primary) select user_id, id, email, status, consent_at, true from c`, [USER, audience, name, count]);
}
async function prepare(runAt = new Date(Date.now() - 1000), scheduled = false) {
  const { data, error } = await admin.rpc("prepare_campaign_send", { p_campaign_id: campaign, p_user_id: USER, p_run_at: runAt.toISOString(), p_from_address: "Bloom <mail@mymailmarket.com>", p_reply_to: null, p_subject: "Hi", p_html: '<a href="{{{UNSUBSCRIBE_URL}}}">Unsubscribe</a>', p_text: "Hi" });
  if (error) throw new Error(error.message);
  const row = data[0] as { send_id: string; recipient_count: number; replaced_send_id: string | null };
  await admin.rpc("activate_campaign_send", { p_send_id: row.send_id, p_scheduled: scheduled });
  return row;
}
const event = (type: string, queueId: string | null, email: string, suppress: MailEvent["suppress"] = null): MailEvent => ({ id: `${queueId}:${type}`, type, occurredAt: new Date().toISOString(), emails: [email], queueId, suppress, payload: {} });

describe("moving the history", () => {
  it("keeps opt-outs of deleted contacts and closes stuck campaigns", async () => {
    const rows = (await db.query<Row>("select email, reason from email_suppressions where source = 'history' order by email")).rows;
    expect(rows).toEqual([{ email: "gone@example.com", reason: "bounced" }, { email: "left@example.com", reason: "unsubscribed" }]);
    expect((await one("select status::text from campaigns where name = 'stuck'")).status).toBe("failed");
  });
  it("keeps the queue out of reach of customers", async () => {
    const row = await one(`select has_table_privilege('authenticated', 'email_queue', 'select') a, has_table_privilege('authenticated', 'campaign_sends', 'insert') b,
      has_table_privilege('authenticated', 'email_suppressions', 'delete') c, has_function_privilege('authenticated', 'stop_campaign_send(uuid,text,boolean)', 'execute') d`);
    expect(Object.values(row)).toEqual([false, false, false, false]);
  });
});

describe("runSendQueue", () => {
  it("sends to everyone once, charges what was sent and finishes", async () => {
    await contacts(30);
    const { send_id } = await prepare();
    const send = vi.fn<(email: { to: string; headers?: Record<string, string>; fromName?: string | null; fromEmail: string }) => Promise<string>>(async () => "msg");
    expect(await run({ send })).toMatchObject({ sent: 30, finished: 1, more: false });
    expect(new Set(send.mock.calls.map(([email]) => email.to)).size).toBe(30);
    expect(send.mock.calls[0][0]).toMatchObject({ fromName: "Bloom ", fromEmail: "mail@mymailmarket.com", headers: { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } });
    expect(settled).toEqual([[`campaign-send:${send_id}`, 30]]);
    expect((await one("select status::text from campaigns where id = $1", [campaign])).status).toBe("sent");
    expect(await statuses("campaign_recipients")).toEqual({ sent: 30 });
    expect(await run({ send })).toMatchObject({ sent: 0 });
    expect(send).toHaveBeenCalledTimes(30);
  });
  it("skips blocked addresses, including someone who unsubscribes after queueing", async () => {
    await contacts(5);
    await db.exec("select suppress_email('p1@example.com', 'complained')");
    expect((await prepare()).recipient_count).toBe(4);
    await db.exec("select suppress_email('P2@example.com', 'unsubscribed')");
    const send = vi.fn<(email: { to: string }) => Promise<string>>(async () => "msg");
    await run({ send });
    expect(send.mock.calls.map(([email]) => email.to).sort()).toEqual(["p3@example.com", "p4@example.com", "p5@example.com"]);
    expect(settled[0][1]).toBe(3);
  });
  it("refuses an audience where everyone is blocked", async () => {
    await contacts(1, "left");
    await db.exec("update contact_emails set email = 'left@example.com'");
    await expect(prepare()).rejects.toThrow("NO_RECIPIENTS");
    expect((await one("select status::text from campaigns where id = $1", [campaign])).status).toBe("draft");
  });
  it("stops partway when the account is paused, and charges only what left", async () => {
    await contacts(40);
    await prepare();
    let calls = 0;
    await runSendQueue(admin, Date.now() + 20_000, { settle, allowance, health, send: async () => "msg", sleep: async () => { if (++calls === 2) throw new Error("end of run"); } }).catch(() => undefined);
    const stopped = await run({ send: async () => "msg", health: async () => "20% bounced" });
    expect(stopped).toMatchObject({ sent: 0, stopped: 1 });
    expect(await statuses("email_queue")).toEqual({ sent: 24, canceled: 16 });
    expect((await one("select status::text from campaigns where id = $1", [campaign])).status).toBe("canceled");
  });
  it("stops campaigns of suspended accounts", async () => {
    await contacts(2);
    await prepare();
    await db.query("insert into client_account_controls (user_id, status) values ($1, 'suspended') on conflict (user_id) do update set status = 'suspended'", [USER]);
    const send = vi.fn(async () => "msg");
    expect(await run({ send })).toMatchObject({ stopped: 1 });
    expect(send).not.toHaveBeenCalled();
    await db.exec("update client_account_controls set status = 'active'");
  });
  it("waits at the daily limit and continues later", async () => {
    await contacts(30);
    await prepare();
    expect(await run({ send: async () => "msg", allowance: async () => ({ enabled: true, perSecond: 1000, max: 200, remaining: 15 }) })).toMatchObject({ sent: 10, halted: "Daily SES limit reached" });
    expect(await statuses("email_queue")).toEqual({ sent: 10, pending: 20 });
    expect(await run({ send: async () => "msg" })).toMatchObject({ sent: 20, finished: 1 });
  });
  it("puts throttled emails back, fails refused ones and halts when SES is unavailable", async () => {
    await contacts(3);
    await prepare();
    let throttle = true;
    const send = async ({ to }: { to: string }) => {
      if (to === "p1@example.com") throw Object.assign(new Error("Email address is not verified."), { name: "MessageRejected", $metadata: { httpStatusCode: 400 } });
      if (to === "p2@example.com" && throttle) { throttle = false; throw Object.assign(new Error("Rate exceeded"), { name: "TooManyRequestsException", $metadata: { httpStatusCode: 429 } }); }
      return "msg";
    };
    expect(await run({ send })).toMatchObject({ sent: 2, failed: 1, finished: 1 });
    expect(settled[0][1]).toBe(2);
    expect(classifySendError(Object.assign(new Error("Daily message quota exceeded."), { name: "TooManyRequestsException" }))).toBe("halt");
    expect(classifySendError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))).toBe("halt");
    expect(classifySendError(Object.assign(new Error("oops"), { $metadata: { httpStatusCode: 503 } }))).toBe("halt");
    expect(classifySendError(Object.assign(new Error("timed out"), { name: "TimeoutError" }))).toBe("unclear");
  });
  it("never repeats emails that were in progress when the server stopped", async () => {
    await contacts(3);
    const { send_id } = await prepare();
    await admin.rpc("claim_email_batch", { p_send_id: send_id, p_limit: 2 });
    await db.exec("update email_queue set claimed_at = now() - interval '11 minutes' where status = 'sending'");
    expect(await run({ send: async () => "msg" })).toMatchObject({ sent: 1, finished: 1 });
    expect(await statuses("email_queue")).toEqual({ failed: 2, sent: 1 });
  });
  it("returns a half-prepared campaign to draft", async () => {
    await contacts(1);
    const { send_id } = await prepare();
    await db.query("update campaign_sends set status = 'preparing', created_at = now() - interval '20 minutes' where id = $1", [send_id]);
    await run();
    expect((await one("select status::text from campaigns where id = $1", [campaign])).status).toBe("draft");
  });
  it("two workers at once do not send twice", async () => {
    await contacts(40);
    await prepare();
    const send = vi.fn<(email: { to: string }) => Promise<string>>(async () => "msg");
    await Promise.all([run({ send }), run({ send })]);
    expect(send).toHaveBeenCalledTimes(40);
    expect(new Set(send.mock.calls.map(([email]) => email.to)).size).toBe(40);
  });
});

describe("scheduling", () => {
  it("waits for its time, can be replaced, and can be canceled", async () => {
    await contacts(2);
    const later = new Date(Date.now() + 3_600_000);
    const first = await prepare(later, true);
    expect(await one("select status::text, scheduled_at from campaigns where id = $1", [campaign])).toMatchObject({ status: "scheduled", scheduled_at: later });
    const send = vi.fn(async () => "msg");
    await run({ send });
    expect(send).not.toHaveBeenCalled();
    const second = await prepare(later, true);
    expect(second.replaced_send_id).toBe(first.send_id);
    expect(await statuses("campaign_sends")).toEqual({ canceled: 1, queued: 1 });
    expect(await stopSend(admin, second.send_id, "Canceled")).toBe(true);
    expect(await stopSend(admin, second.send_id, "Canceled")).toBe(false);
    expect((await one("select status::text from campaigns where id = $1", [campaign])).status).toBe("canceled");
    expect((await one("select status from scheduled_jobs where campaign_id = $1", [campaign])).status).toBe("canceled");
  });
});

describe("events", () => {
  it("move a recipient forward only, once each, and block bounced addresses", async () => {
    await contacts(2);
    await prepare();
    await run({ send: async () => "msg" });
    const rows = (await db.query<{ id: string; email: string }>("select id, email from email_queue order by email")).rows;
    const recipient = async (email: string) => (await one("select r.status from campaign_recipients r join contact_emails e on e.id = r.contact_email_id where e.email = $1", [email])).status;
    expect(await recordMailEvent(admin, event("email.opened", rows[0].id, rows[0].email))).toBe(USER);
    await recordMailEvent(admin, event("email.delivered", rows[0].id, rows[0].email));
    await recordMailEvent(admin, event("email.delivered", rows[0].id, rows[0].email));
    expect(await recipient("p1@example.com")).toBe("opened");
    expect((await one("select count(*)::int n from campaign_events where event_type = 'email.delivered'")).n).toBe(1);
    await recordMailEvent(admin, event("email.bounced", rows[1].id, rows[1].email, "bounced"));
    expect(await recipient("p2@example.com")).toBe("bounced");
    expect(await one("select e.status::text address, c.status::text contact from contact_emails e join contacts c on c.id = e.contact_id where e.email = 'p2@example.com'")).toEqual({ address: "bounced", contact: "bounced" });
    // Two more bounces come from the history above.
    expect(await one("select sent::int, bounced::int from sender_health($1, now() - interval '1 day')", [USER])).toEqual({ sent: 2, bounced: 3 });
    expect(await recordMailEvent(admin, event("email.complained", null, "other@example.com", "complained"))).toBeNull();
    expect((await one("select reason from email_suppressions where email = 'other@example.com'")).reason).toBe("complained");
  });
});

describe("free mailbox checks", () => {
  const claim = async (user: string, count: number) => (await one("select public.claim_free_mailbox_checks($1, $2, 50) n", [user, count])).n;
  it("stop at the allowance, can be returned, and need an active plan", async () => {
    const member = "00000000-0000-4000-8000-0000000000a1", visitor = "00000000-0000-4000-8000-0000000000a2";
    await db.exec(`insert into auth.users (id, email, raw_app_meta_data) values ('${member}', 'member@example.com', '{"role":"demo"}'), ('${visitor}', 'visitor@example.com', '{}')`);
    expect(await claim(member, 40)).toBe(40);
    expect(await claim(member, 40)).toBe(10);
    expect(await claim(member, 1)).toBe(0);
    await db.query("select public.return_free_mailbox_checks($1, 5)", [member]);
    expect(await claim(member, 40)).toBe(5);
    expect(await claim(visitor, 10)).toBe(0);
  });
});
