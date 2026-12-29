import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { checkCampaignSend, enforceSenderHealth } from "./sending-controls";
import { campaignFingerprint } from "./sending-policy";

type Row = Record<string, unknown>;

/** The few query-builder calls the controls use, over in-memory tables. */
function fakeAdmin(tables: Record<string, Row[]>, health = { sent: 0, delivered: 0, bounced: 0, complained: 0 }, broken: string[] = []) {
  const rpcCalls: Row[] = [];
  const from = (name: string) => {
    const filters: ((row: Row) => boolean)[] = [];
    let limit = Infinity;
    const result = () => broken.includes(name) ? { data: null, error: { message: `relation ${name} does not exist` } } : { data: (tables[name] ??= []).filter((row) => filters.every((f) => f(row))).slice(0, limit), error: null };
    const query = {
      select: () => query,
      eq: (key: string, value: unknown) => { filters.push((row) => row[key] === value); return query; },
      in: (key: string, values: unknown[]) => { filters.push((row) => values.includes(row[key])); return query; },
      not: (key: string) => { filters.push((row) => row[key] != null); return query; },
      limit: (count: number) => { limit = count; return query; },
      maybeSingle: async () => { const { data, error } = result(); return { data: data?.[0] ?? null, error }; },
      upsert: async (row: Row, options: { onConflict: string; ignoreDuplicates?: boolean }) => {
        const keys = options.onConflict.split(",");
        const existing = (tables[name] ??= []).find((item) => keys.every((key) => item[key] === row[key]));
        if (!existing) tables[name].push({ ...(name === "campaign_reviews" ? { status: "pending" } : {}), ...row });
        else if (!options.ignoreDuplicates) Object.assign(existing, row);
        return { error: null };
      },
      then: (resolve: (value: unknown) => void) => resolve(result()),
    };
    return query;
  };
  const client = { from, rpc: async (_name: string, args: Row) => { rpcCalls.push(args); return { data: [health], error: null }; } } as unknown as SupabaseClient;
  return { client, rpcCalls };
}

const campaign = { subject: "June news", from_name: "Bloom", from_email: "mail@mymailmarket.com", reply_to: null, audience_id: "a1", html: "<p>New bouquets are in.</p>", text_content: "" };
const input = { userId: "u1", campaignId: "c1", campaign, emails: ["a@example.com"], confirmedDomains: [] };
const lookup = async () => "mail" as const;
const stop = vi.fn(async () => true);
let tables: Record<string, Row[]>;
beforeEach(() => { tables = {}; stop.mockClear(); vi.spyOn(console, "error").mockImplementation(() => {}); });

describe("checkCampaignSend", () => {
  it("holds a first campaign, keeps one request, then lets the approved version out", async () => {
    const { client } = fakeAdmin(tables);
    expect((await checkCampaignSend(client, input, { lookup, stop }))?.code).toBe("review_pending");
    expect((await checkCampaignSend(client, input, { lookup, stop }))?.code).toBe("review_pending");
    expect(tables.campaign_reviews).toHaveLength(1);
    tables.campaign_reviews[0].status = "approved";
    expect(await checkCampaignSend(client, input, { lookup, stop })).toBeNull();
  });
  it("needs a new review when an approved campaign becomes suspicious", async () => {
    tables.campaign_reviews = [{ campaign_id: "c1", user_id: "u1", fingerprint: campaignFingerprint(campaign), status: "approved" }];
    const { client } = fakeAdmin(tables);
    const edited = { ...campaign, html: "<p>Earn extra income with a car wrap</p>" };
    expect((await checkCampaignSend(client, { ...input, campaign: edited }, { lookup, stop }))?.code).toBe("review_pending");
  });
  it("lets later ordinary campaigns out without review, but only on the approved account", async () => {
    tables.campaign_reviews = [{ campaign_id: "old", user_id: "u1", fingerprint: "f", status: "approved" }];
    const { client } = fakeAdmin(tables);
    expect(await checkCampaignSend(client, input, { lookup, stop })).toBeNull();
    expect((await checkCampaignSend(client, { ...input, userId: "u2" }, { lookup, stop }))?.code).toBe("review_pending");
  });
  it("explains a rejection", async () => {
    tables.campaign_reviews = [{ campaign_id: "c1", user_id: "u1", fingerprint: campaignFingerprint(campaign), status: "rejected", note: "Not your brand" }];
    expect(await checkCampaignSend(fakeAdmin(tables).client, input, { lookup, stop })).toMatchObject({ code: "review_rejected", error: expect.stringContaining("Not your brand") });
  });
  it("blocks private keys and poor lists even on approved accounts", async () => {
    tables.campaign_reviews = [{ campaign_id: "old", user_id: "u1", fingerprint: "f", status: "approved" }];
    const { client } = fakeAdmin(tables);
    expect((await checkCampaignSend(client, { ...input, campaign: { ...campaign, html: "-----BEGIN PRIVATE KEY-----" } }, { lookup, stop }))?.code).toBe("private_key");
    const emails = Array.from({ length: 100 }, (_, i) => `p${i}@${i < 20 ? "gone" : "good"}.example`);
    expect((await checkCampaignSend(client, { ...input, emails }, { stop, lookup: async (d) => (d.startsWith("gone") ? "no_domain" : "mail") }))?.code).toBe("poor_list");
  });
  it("sends nothing when the checks cannot run", async () => {
    for (const table of ["sending_controls", "campaign_reviews"]) expect(await checkCampaignSend(fakeAdmin({}, undefined, [table]).client, input, { lookup, stop })).toMatchObject({ code: "checks_unavailable", status: 503 });
  });
});

describe("enforceSenderHealth", () => {
  const poor = { sent: 1000, delivered: 800, bounced: 200, complained: 0 };
  it("pauses a poor sender, stops only its scheduled and running campaigns and stays paused", async () => {
    tables.campaign_sends = [{ id: "s1", user_id: "u1", status: "queued" }, { id: "s2", user_id: "u2", status: "queued" }, { id: "s3", user_id: "u1", status: "sending" }, { id: "s4", user_id: "u1", status: "sent" }];
    expect(await enforceSenderHealth(fakeAdmin(tables, poor).client, "u1", stop)).toMatch(/20\.0%/);
    expect(stop.mock.calls.map((call) => (call as unknown[])[1])).toEqual(["s1", "s3"]);
    expect(await checkCampaignSend(fakeAdmin(tables).client, input, { lookup, stop })).toMatchObject({ code: "sending_paused", status: 403 });
  });
  it("counts only from the time an administrator resumed the account", async () => {
    const since = new Date(Date.now() - 3_600_000).toISOString();
    tables.sending_controls = [{ user_id: "u1", paused_at: null, stats_since: since }];
    const { client, rpcCalls } = fakeAdmin(tables);
    expect(await enforceSenderHealth(client, "u1", stop)).toBeNull();
    expect(rpcCalls[0].p_since).toBe(since);
  });
});
