import { createHash } from "node:crypto";
import type { EmailCheck } from "./email-check";

/** Rules that decide whether a campaign may be sent. Pure functions: storage lives in sending-controls.ts. */

export type PolicyCampaign = {
  subject: string;
  preview_text?: string | null;
  from_name?: string | null;
  from_email?: string | null;
  reply_to?: string | null;
  audience_id?: string | null;
  html: string;
  text_content?: string | null;
};

// Accounts are judged on the last 30 days, once enough mail has gone out for the rates to mean something.
export const HEALTH_WINDOW_DAYS = 30;
export const MIN_SENT_FOR_HEALTH = 100;
export const MAX_BOUNCE_RATE = 0.05;
export const MAX_COMPLAINT_RATE = 0.001;
// One complaint can be a misclick, so a single one never pauses an account.
export const MIN_COMPLAINTS = 2;

export const LIST_CHECK_MIN = 50;
export const LIST_CHECK_SAMPLE = 2000;
export const MAX_BAD_ADDRESS_RATE = 0.1;

/** Identifies the exact version of a campaign that a reviewer approved. */
export function campaignFingerprint(campaign: PolicyCampaign) {
  const parts = [campaign.subject, campaign.preview_text, campaign.from_name, campaign.from_email, campaign.reply_to, campaign.audience_id, campaign.html, campaign.text_content];
  return createHash("sha256").update(JSON.stringify(parts.map((part) => part ?? ""))).digest("hex");
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Readable text of an email, for checks and for the reviewer. */
export function htmlToText(html: string) {
  return html
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, " ")
    // Inline tags can split a word ("lo<b></b>an"), so only block-level tags become spaces.
    .replace(/<\/?(?:b|i|u|em|strong|span|font|a|small|sub|sup)\b[^>]*>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
      if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? whole;
      const point = /^#x/i.test(code) ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : " ";
    })
    .replace(/\s+/g, " ")
    .trim();
}

/** Every web or email link in the message, so a reviewer can see where it leads. */
export function extractLinks(html: string) {
  return [...new Set([...html.matchAll(/href\s*=\s*["']?((?:https?:|mailto:)[^"'\s>]+)/gi)].map((match) => match[1]))];
}

// Cyrillic and Greek letters commonly swapped in to dodge word filters.
const LOOKALIKES: Record<string, string> = {
  а: "a", е: "e", о: "o", р: "p", с: "c", х: "x", у: "y", і: "i", ѕ: "s", ј: "j", к: "k", м: "m", т: "t", в: "b", н: "h",
  α: "a", ε: "e", ο: "o", ρ: "p", ι: "i", κ: "k", ν: "v", τ: "t",
};

function normalize(value: string) {
  return value
    .replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, "")
    .normalize("NFKD").replace(/[\u0300-\u036f]/g, "").normalize("NFKC")
    .toLowerCase()
    .replace(/[\u0370-\u04ff]/g, (letter) => LOOKALIKES[letter] ?? letter)
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ");
}

// Names often impersonated. A match only holds the campaign for review; it never blocks it outright.
const PROTECTED_NAMES = [
  "abb", "adobe", "airbnb", "alibaba", "aliexpress", "amazon", "american express", "amex", "apple", "bank of america", "barclays",
  "binance", "bbva", "bp", "chase", "chevron", "citibank", "citi", "coca cola", "coca-cola", "coinbase", "costco", "dhl", "dropbox", "ebay",
  "exxon", "exxonmobil", "facebook", "fedex", "general electric", "gmail", "google", "hsbc", "icloud", "instagram", "jpmorgan", "kronik energy",
  "linkedin", "lloyds", "mastercard", "metamask", "microsoft", "monster energy", "mpesa", "m-pesa", "natwest", "netflix", "office 365", "outlook",
  "paypal", "paystack", "pepsi", "red bull", "royal mail", "samsung", "santander", "shopify", "siemens", "standard chartered", "stripe", "tesla",
  "tiktok", "united nations", "ups", "usps", "visa", "walmart", "wells fargo", "western union", "whatsapp", "world bank", "yahoo",
];
const OFFICIAL_WORDS = /\b(bank|banc|banco|banque|credit union|federal reserve|treasury|revenue service|irs|hmrc|customs|embassy|ministry|police|interpol|fbi|court|government)\b/;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The well-known name a sender appears to use, unless the account has a confirmed domain matching it. */
export function impersonatedName(fromName: string, confirmedDomains: Iterable<string>) {
  const name = normalize(fromName).trim();
  const domains = [...confirmedDomains].map((domain) => domain.toLowerCase().split("."));
  for (const known of PROTECTED_NAMES) {
    if (!new RegExp(`(^|[^a-z0-9])${escapeRegExp(known)}($|[^a-z0-9])`).test(name)) continue;
    const label = known.replace(/[^a-z0-9]/g, "");
    if (!domains.some((labels) => labels.includes(label))) return known;
  }
  return OFFICIAL_WORDS.exec(name)?.[0] ?? null;
}

const SCAM_WORDING: { reason: string; patterns: RegExp[] }[] = [
  { reason: "Mentions an investment or partnership offer often used in scams", patterns: [
    /\binvest(ing|ment)?\b.{0,60}\b(your country|foreign|overseas|proposal|opportunity|guarantee|returns?)\b/,
    /\b(trustworthy|reliable|honest|sincere)\b.{0,40}\b(individual|person|partner)\b/,
    /\b(reach out|contact(ing)? you)\b.{0,120}\b(business )?(partnership|proposal)\b/,
    /\b(credibility|profile|contact|email)\b.{0,60}\b(confirmed by|from the internet|from the corporation|online directory)/,
    /투자\s*(제안|파트너)|해외\s*투자/, /投资(提案|合作|机会)/,
  ] },
  { reason: "Offers a loan or quick funding", patterns: [
    /\b(low[- ]interest|guaranteed|instant|unsecured|easy|quick|business|personal)\b.{0,20}\bloans?\b/,
    /\bloans?\b.{0,40}\b(no collateral|without collateral|no credit check|bad credit|interest rate|approv)/,
    /\d+(\.\d+)?\s?%\s*(annual )?interest/,
  ] },
  { reason: "Looks like an advance-fee message (inheritance, funds or secret deal)", patterns: [
    /\b(next of kin|inheritance|unclaimed (fund|asset|money)|late (husband|father|client)|beneficiary)\b/,
    /\b(million|billion)\b.{0,20}\b(dollars|usd|euros?|pounds)\b/, /(\$|usd|€|£)\s?\d[\d.,]*\s?(million|billion|m\b|bn\b)/, /\d+\s*억\s*(달러|원)/,
    /\b(strictly|highly|utmost|this) confiden(tial|ce|tiality)\b/, /\b(selling|sold) (arms|weapons|gold)\b/,
    /\b(western union|moneygram|wire transfer|gift cards?|cashier'?s che(ck|que))\b/,
  ] },
  { reason: "Looks like a car-advert or easy-income job offer", patterns: [
    /\b(vehicle|car|auto|truck)\b.{0,30}\b(wrap|advert(ising|isement)?|decal|sticker)/,
    /\b(earn|make|receive)\b.{0,30}\b(extra (income|money|cash)|(\$|usd)\s?\d+.{0,12}(week|day))/,
    /\b(mystery shopper|work from home|reshipping|payment processor needed)\b/,
  ] },
  { reason: "Asks people to confirm an account, password or payment", patterns: [
    /\b(verify|confirm|update|unlock|restore)\b.{0,20}\b(your )?(account|password|identity|billing|payment (details|information)|wallet)\b/,
    /\b(account|mailbox)\b.{0,40}\b(suspended|locked|deactivated|limited)\b/, /\b(seed|recovery) phrase\b/,
  ] },
  { reason: "Mentions winnings or a prize", patterns: [/\b(you('ve| have)? won|lottery|sweepstakes|claim your (prize|reward|winnings))\b/] },
];

export function campaignText(campaign: PolicyCampaign) {
  return [campaign.subject, campaign.preview_text ?? "", htmlToText(campaign.html), campaign.text_content ?? ""].join(" \n ");
}

/** Why a person should look at this campaign before it goes out. Empty means it can be sent. */
export function reviewReasons(campaign: PolicyCampaign, account: { hasApprovedCampaign: boolean; confirmedDomains: Iterable<string> }) {
  const reasons: string[] = [];
  if (!account.hasApprovedCampaign) reasons.push("First campaign from this account");
  const name = impersonatedName(campaign.from_name ?? "", account.confirmedDomains);
  if (name) reasons.push(`Sender name uses "${name}"`);
  const text = normalize(campaignText(campaign));
  for (const rule of SCAM_WORDING) if (rule.patterns.some((pattern) => pattern.test(text))) reasons.push(rule.reason);
  return reasons;
}

/** True when the message contains a private key, which would be exposed to every recipient. */
export function containsPrivateKey(campaign: PolicyCampaign) {
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(`${campaignText(campaign)} ${campaign.html}`);
}

export type SenderHealth = { sent: number; delivered: number; bounced: number; complained: number };

/** Why an account's recent results are too poor to keep sending, or null when they are fine. */
export function healthProblem(health: SenderHealth) {
  // Some providers skip or delay "sent" events, so use whichever total is higher.
  const sent = Math.max(health.sent, health.delivered + health.bounced);
  if (sent < MIN_SENT_FOR_HEALTH) return null;
  const percent = (part: number, digits: number) => `${((part / sent) * 100).toFixed(digits)}%`;
  if (health.bounced / sent > MAX_BOUNCE_RATE) return `${percent(health.bounced, 1)} of recent emails bounced (limit ${MAX_BOUNCE_RATE * 100}%)`;
  if (health.complained >= MIN_COMPLAINTS && health.complained / sent > MAX_COMPLAINT_RATE) return `${percent(health.complained, 2)} of recent emails were reported as spam (limit ${MAX_COMPLAINT_RATE * 100}%)`;
  return null;
}

/** A random selection, so a large list can be judged without looking up every address. */
export function sampleAddresses(emails: string[], size = LIST_CHECK_SAMPLE, random: () => number = Math.random) {
  if (emails.length <= size) return emails;
  const pool = [...emails];
  for (let i = 0; i < size; i++) {
    const j = i + Math.floor(random() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, size);
}

/** Why a list is too poor to mail, or null. Addresses whose lookup failed are left out of the count. */
export function listProblem(checks: EmailCheck[]) {
  const known = checks.filter((check) => check.verdict !== "unknown");
  if (known.length < LIST_CHECK_MIN) return null;
  const bad = known.filter((check) => check.verdict === "invalid" || /disposable/i.test(check.reason)).length;
  const rate = bad / known.length;
  if (rate <= MAX_BAD_ADDRESS_RATE) return null;
  return `About ${Math.round(rate * 100)}% of the addresses in this audience cannot receive email. Remove them with Verify emails, then send again.`;
}

/** True when the stated source of a contact's consent is a purchased, rented or scraped list. */
export function isBoughtList(consentSource: string) {
  return /\b(purchased|bought|buying|rented|scraped?|scraping|harvested|lead (data|list|pack)s?|(data ?base|list) (seller|vendor|broker))\b/i.test(consentSource);
}
