import { describe, expect, it } from "vitest";
import {
  campaignFingerprint, containsPrivateKey, extractLinks, healthProblem, htmlToText, impersonatedName, listProblem, reviewReasons, sampleAddresses, type PolicyCampaign,
} from "./sending-policy";

const base: PolicyCampaign = { subject: "June newsletter", from_name: "Bloom Florist", from_email: "mail@mymailmarket.com", reply_to: "hi@bloom.example", audience_id: "a", html: "<p>New bouquets are in store this week. Visit us on Saturday.</p>" };
const trusted = { hasApprovedCampaign: true, confirmedDomains: [] as string[] };
const reasons = (change: Partial<PolicyCampaign>) => reviewReasons({ ...base, ...change }, trusted);

describe("reviewReasons", () => {
  it("lets ordinary campaigns from known accounts through", () => {
    expect(reasons({})).toEqual([]);
    expect(reasons({ subject: "Free car wash this Friday", html: "<p>Bring your car. Your account manager is Ann.</p>" })).toEqual([]);
    expect(reasons({ html: "<p>We invest in local growers. Save 20% on gift boxes.</p>" })).toEqual([]);
  });
  it("holds the first campaign", () => {
    expect(reviewReasons(base, { hasApprovedCampaign: false, confirmedDomains: [] })).toEqual(["First campaign from this account"]);
  });
  // Shortened versions of campaigns that were really sent through the platform.
  it.each([
    ["fake partnership", "I recently learnt of your company&#39;s impressive expertise in international trade, with credibility confirmed by our European partners. This prompted me to reach out"],
    ["investment", "I am writing to express my interest in investing in your country and to seek the assistance of a trustworthy and reliable individual"],
    ["Korean investment", "투자 제안 (8억 달러) 자세한 내용은 문의해 주세요."],
    ["arms sale", "I was selling arms to the Ukraine Army, I am sending you this confidential message"],
    ["car advert", "inviting drivers and vehicle owners to participate in our vehicle advertising campaign and earn extra income"],
    ["loan", "Get a low interest loan today"],
  ])("holds %s wording", (_name, text) => { expect(reasons({ html: `<p>${text}</p>` }).length).toBeGreaterThan(0); });
  it("sees through lookalike letters, hidden characters and split words", () => {
    expect(reasons({ html: "<p>Get a low interest l<b></b>oan</p>" })).not.toEqual([]);
    expect(reasons({ html: "<p>Get a low interest l\u200boan</p>" })).not.toEqual([]);
    expect(reasons({ html: "<p>Get a low interest lоan</p>" })).not.toEqual([]); // Cyrillic о
  });
});

describe("impersonatedName", () => {
  it("spots well-known and official names", () => {
    expect(impersonatedName("ABB Electrification U.S.", [])).toBe("abb");
    expect(impersonatedName("PаyPal Support", [])).toBe("paypal"); // Cyrillic а
    expect(impersonatedName("Gatehouse Bank", [])).toBe("bank");
  });
  it("ignores names that only contain one, and owners of the matching domain", () => {
    expect(impersonatedName("Abbey Flowers", [])).toBeNull();
    expect(impersonatedName("Pineapple Studio", [])).toBeNull();
    expect(impersonatedName("ABB Electrification", ["news.abb.com"])).toBeNull();
    expect(impersonatedName("ABB Electrification", ["dlcpinc.com"])).toBe("abb");
  });
});

describe("content helpers", () => {
  it("changes the fingerprint when anything a reviewer saw changes", () => {
    const original = campaignFingerprint(base);
    expect(campaignFingerprint({ ...base })).toBe(original);
    for (const change of [{ subject: "x" }, { from_name: "x" }, { reply_to: "x" }, { audience_id: "x" }, { html: "x" }, { text_content: "x" }, { preview_text: "x" }]) expect(campaignFingerprint({ ...base, ...change })).not.toBe(original);
  });
  it("reads text and links", () => {
    expect(htmlToText("<style>p{}</style><p>Fish &amp; chips</p><p>&#39;Now&#x27;</p>")).toBe("Fish & chips 'Now'");
    expect(extractLinks(`<a href="https://a.example/x">a</a><a href='mailto:b@c.example'>b</a><a href="https://a.example/x">c</a>`)).toEqual(["https://a.example/x", "mailto:b@c.example"]);
  });
  it("finds private keys", () => {
    expect(containsPrivateKey({ ...base, html: "&quot;-----BEGIN PRIVATE KEY-----\\nMIIE" })).toBe(true);
    expect(containsPrivateKey(base)).toBe(false);
  });
});

describe("healthProblem", () => {
  const health = (sent: number, bounced: number, complained = 0) => healthProblem({ sent, delivered: 0, bounced, complained });
  it("waits for enough mail", () => { expect(health(99, 50, 5)).toBeNull(); });
  it("applies the bounce limit", () => { expect(health(1000, 50)).toBeNull(); expect(health(1000, 51)).toMatch(/5\.1% of recent emails bounced/); });
  it("applies the complaint limit but forgives one complaint", () => { expect(health(200, 0, 1)).toBeNull(); expect(health(2000, 0, 2)).toBeNull(); expect(health(1900, 0, 2)).toMatch(/reported as spam/); });
  it("still works when sent events are missing", () => { expect(healthProblem({ sent: 0, delivered: 90, bounced: 20, complained: 0 })).toMatch(/18\.2%/); });
});

describe("listProblem", () => {
  const list = (ok: number, invalid: number, unknown = 0, role = 0) => [
    ...Array(ok).fill({ email: "", verdict: "ok", reason: "" }), ...Array(invalid).fill({ email: "", verdict: "invalid", reason: "" }),
    ...Array(unknown).fill({ email: "", verdict: "unknown", reason: "" }), ...Array(role).fill({ email: "", verdict: "risky", reason: "Role address" })];
  it("blocks lists with too many bad addresses", () => { expect(listProblem(list(89, 11))).toMatch(/11%/); expect(listProblem(list(90, 10))).toBeNull(); });
  it("does not blame the list for failed lookups or role addresses", () => { expect(listProblem(list(10, 5, 500))).toBeNull(); expect(listProblem(list(60, 0, 0, 40))).toBeNull(); });
  it("samples without repeats", () => { const picked = sampleAddresses(Array.from({ length: 500 }, (_, i) => String(i)), 100); expect(new Set(picked).size).toBe(100); });
});
