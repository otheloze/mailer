import { promises as dns } from "node:dns";
import { DISPOSABLE_DOMAIN_LIST } from "./disposable-domains.generated";

/**
 * Free, local email checks: syntax, whether the domain can receive mail (DNS MX / A records),
 * throwaway domains, role addresses and common domain typos. No paid verification service is used,
 * so it cannot tell whether a specific mailbox exists — only whether the address could work.
 */

export type EmailVerdict = "ok" | "risky" | "invalid" | "unknown";
export type EmailCheck = { email: string; verdict: EmailVerdict; reason: string; suggestion?: string };

/** What a DNS lookup says about a domain's ability to receive mail. */
export type DomainMail = "mail" | "no_mail" | "no_domain" | "error";
export type DomainLookup = (domain: string) => Promise<DomainMail>;

const LOCAL_PART = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;
const DOMAIN_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

const ROLE_PREFIXES = new Set([
  "admin", "administrator", "billing", "contact", "enquiries", "help", "hello", "hr", "info", "inquiries", "jobs",
  "mail", "marketing", "news", "newsletter", "no-reply", "noreply", "do-not-reply", "donotreply", "office", "postmaster",
  "sales", "security", "support", "team", "webmaster", "abuse",
]);

// A few well-known throwaway services, kept here so they are caught even if the generated list is refreshed without them.
const EXTRA_DISPOSABLE_DOMAINS = [
  "10minutemail.com", "20minutemail.com", "33mail.com", "dispostable.com", "emailondeck.com", "fakeinbox.com",
  "getairmail.com", "getnada.com", "guerrillamail.com", "guerrillamail.net", "guerrillamailblock.com", "maildrop.cc",
  "mailinator.com", "mailnesia.com", "mintemail.com", "mohmal.com", "mytemp.email", "nada.email", "sharklasers.com",
  "spamgourmet.com", "temp-mail.org", "tempmail.com", "tempmail.net", "tempmailo.com", "tempr.email", "throwawaymail.com",
  "trashmail.com", "yopmail.com", "yopmail.net", "burnermail.io", "inboxkitten.com", "mailpoof.com", "moakt.com",
];

let disposableDomains: Set<string> | null = null;

// Listed domains whose subdomains belong to unrelated people (subdomain registries, dynamic DNS),
// so a match on them as a parent says nothing about the address. They still match exactly.
const SHARED_SUFFIXES = new Set(["co.cc", "edu.com", "edu.net", "gob.re", "or.ru", "usa.cc", "ddns.net", "za.com"]);

/**
 * True when the domain, or any parent domain of it, is a known throwaway service (~110,000 domains,
 * refreshed with `node scripts/update-disposable-domains.mjs`). The set is built on first use.
 */
export function isDisposableDomain(domain: string) {
  disposableDomains ??= new Set([...DISPOSABLE_DOMAIN_LIST.split("\n"), ...EXTRA_DISPOSABLE_DOMAINS]);
  const labels = domain.toLowerCase().split(".");
  if (disposableDomains.has(labels.join("."))) return true;
  for (let start = 1; start <= labels.length - 2; start++) {
    const parent = labels.slice(start).join(".");
    if (disposableDomains.has(parent) && !SHARED_SUFFIXES.has(parent)) return true;
  }
  return false;
}

/** Misspellings of popular mailbox providers, mapped to the domain that was almost certainly meant. */
const DOMAIN_TYPOS: Record<string, string> = {
  "gmial.com": "gmail.com", "gmai.com": "gmail.com", "gamil.com": "gmail.com", "gmail.co": "gmail.com", "gmail.con": "gmail.com",
  "gmail.cm": "gmail.com", "gmaill.com": "gmail.com", "gnail.com": "gmail.com", "gmal.com": "gmail.com", "gmail.om": "gmail.com",
  "yaho.com": "yahoo.com", "yahooo.com": "yahoo.com", "yahoo.co": "yahoo.com", "yahoo.con": "yahoo.com", "yhoo.com": "yahoo.com",
  "hotmial.com": "hotmail.com", "hotmai.com": "hotmail.com", "hotmail.co": "hotmail.com", "hotmail.con": "hotmail.com", "hotmal.com": "hotmail.com",
  "outlok.com": "outlook.com", "outllook.com": "outlook.com", "outlook.co": "outlook.com", "outlook.con": "outlook.com",
  "iclod.com": "icloud.com", "icloud.co": "icloud.com", "icoud.com": "icloud.com", "aol.co": "aol.com", "aol.con": "aol.com",
};

/** Checks the parts of an address that need no network: syntax, typos, throwaway domains and role prefixes. */
export function checkEmailOffline(raw: string): EmailCheck | { email: string; domain: string; flags: Omit<EmailCheck, "email" | "verdict"> | null } {
  const email = raw.trim().toLowerCase();
  const at = email.lastIndexOf("@");
  if (at < 1 || at === email.length - 1) return { email, verdict: "invalid", reason: "Not a valid email address" };
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const labels = domain.split(".");
  if (email.length > 254 || local.length > 64 || !LOCAL_PART.test(local)
    || labels.length < 2 || !labels.every((label) => DOMAIN_LABEL.test(label)) || !/^[a-z]{2,63}$/i.test(labels[labels.length - 1])) {
    return { email, verdict: "invalid", reason: "Not a valid email address" };
  }
  // Google has never given out Gmail names outside these rules, so such an address always bounces.
  if ((domain === "gmail.com" || domain === "googlemail.com") && !/^[a-z0-9]{6,30}$/.test(local.split("+")[0].replace(/\./g, ""))) {
    return { email, verdict: "invalid", reason: "Not a possible Gmail address" };
  }
  const typo = DOMAIN_TYPOS[domain];
  if (typo) return { email, verdict: "invalid", reason: `Domain looks misspelled`, suggestion: `${local}@${typo}` };
  if (isDisposableDomain(domain)) return { email, verdict: "risky", reason: "Throwaway (disposable) email domain" };
  const flags = ROLE_PREFIXES.has(local.split("+")[0]) ? { reason: "Role address (shared inbox), often lower engagement" } : null;
  return { email, domain, flags };
}

/** Real DNS lookup: an MX record (or, failing that, an A/AAAA record) means the domain can receive mail. */
export const dnsDomainLookup: DomainLookup = async (domain) => {
  try {
    const records = await withTimeout(dns.resolveMx(domain), 8000);
    // A "null MX" (RFC 7505) of "." explicitly says the domain accepts no mail.
    if (records.length && records.every((record) => record.exchange === "" || record.exchange === ".")) return "no_mail";
    if (records.length) return "mail";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOTFOUND" || code === "ENXDOMAIN") return "no_domain";
    if (code !== "ENODATA") return "error";
  }
  // No MX record: mail falls back to the domain's own address (RFC 5321 implicit MX).
  try {
    const addresses = await withTimeout(dns.resolve4(domain).catch(() => dns.resolve6(domain)), 8000);
    return addresses.length ? "mail" : "no_mail";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOTFOUND" || code === "ENODATA") return "no_mail";
    return "error";
  }
};

/** Checks many addresses, looking each domain up only once and a few at a time. */
export async function checkEmails(emails: string[], lookup: DomainLookup = dnsDomainLookup, concurrency = 8): Promise<EmailCheck[]> {
  const offline = emails.map(checkEmailOffline);
  const domains = [...new Set(offline.flatMap((item) => ("domain" in item ? [item.domain] : [])))];
  const domainResults = new Map<string, DomainMail>();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, domains.length) }, async () => {
    while (next < domains.length) {
      const domain = domains[next++];
      domainResults.set(domain, await lookup(domain).catch(() => "error" as const));
    }
  }));
  return offline.map((item) => {
    if (!("domain" in item)) return item;
    const mail = domainResults.get(item.domain);
    if (mail === "no_domain") return { email: item.email, verdict: "invalid", reason: "Domain does not exist" };
    if (mail === "no_mail") return { email: item.email, verdict: "invalid", reason: "Domain cannot receive email" };
    if (mail === "error") return { email: item.email, verdict: "unknown", reason: "Could not look up the domain, try again later" };
    if (item.flags) return { email: item.email, verdict: "risky", reason: item.flags.reason };
    return { email: item.email, verdict: "ok", reason: "Domain accepts email, mailbox not confirmed" };
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error("DNS timeout"), { code: "ETIMEOUT" })), ms);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}
