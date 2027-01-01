import { describe, expect, it, vi } from "vitest";
import { checkEmails, isDisposableDomain, type DomainLookup, type DomainMail } from "./email-check";

describe("isDisposableDomain", () => {
  it("knows throwaway domains from the bundled public lists", () => {
    expect(isDisposableDomain("mailinator.com")).toBe(true);
    expect(isDisposableDomain("0-mail.com")).toBe(true);
    expect(isDisposableDomain("guerrillamail.info")).toBe(true);
  });

  it("matches subdomains of a throwaway domain", () => {
    expect(isDisposableDomain("abc.mailinator.com")).toBe(true);
  });

  it("does not flag every name under a shared registry suffix", () => {
    expect(isDisposableDomain("za.com")).toBe(true);
    expect(isDisposableDomain("acme.za.com")).toBe(false);
    expect(isDisposableDomain("myhome.ddns.net")).toBe(false);
  });

  it("never flags mainstream mailbox providers", () => {
    for (const domain of ["gmail.com", "yahoo.com", "outlook.com", "hotmail.com", "icloud.com", "aol.com", "proton.me", "gmx.com", "mail.com", "yandex.com", "zoho.com", "live.com"]) {
      expect(isDisposableDomain(domain), domain).toBe(false);
    }
  });
});

const fakeDns = (answers: Record<string, DomainMail>): DomainLookup => vi.fn(async (domain: string) => answers[domain] ?? "mail");

describe("checkEmails", () => {
  it("passes addresses whose domain accepts mail", async () => {
    const [result] = await checkEmails(["Jane@Example.com"], fakeDns({}));
    expect(result).toMatchObject({ email: "jane@example.com", verdict: "ok" });
  });

  it("rejects badly formatted addresses without a DNS lookup", async () => {
    const lookup = fakeDns({});
    const results = await checkEmails(["no-at-sign", "a@b", "two..dots@example.com", "x@-bad-.com", "@example.com"], lookup);
    expect(results.map((item) => item.verdict)).toEqual(["invalid", "invalid", "invalid", "invalid", "invalid"]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("rejects names Gmail does not allow, but not on other domains", async () => {
    const results = await checkEmails(["abc@gmail.com", "jane_doe@gmail.com", "j.a.n.e@gmail.com", "jane.doe+news@gmail.com", "abc@example.com"], fakeDns({}));
    expect(results.map((item) => item.verdict)).toEqual(["invalid", "invalid", "invalid", "ok", "ok"]);
  });

  it("flags misspelled provider domains and suggests the fix", async () => {
    const [result] = await checkEmails(["sam@gmial.com"], fakeDns({}));
    expect(result).toMatchObject({ verdict: "invalid", suggestion: "sam@gmail.com" });
  });

  it("marks domains that do not exist or cannot receive mail as undeliverable", async () => {
    const results = await checkEmails(["a@gone.example", "b@nomail.example"], fakeDns({ "gone.example": "no_domain", "nomail.example": "no_mail" }));
    expect(results.map((item) => [item.verdict, item.reason])).toEqual([["invalid", "Domain does not exist"], ["invalid", "Domain cannot receive email"]]);
  });

  it("marks throwaway domains and role addresses as risky", async () => {
    const results = await checkEmails(["temp@mailinator.com", "info@example.com", "info+news@example.com"], fakeDns({}));
    expect(results.map((item) => item.verdict)).toEqual(["risky", "risky", "risky"]);
  });

  it("reports unknown when the lookup fails, rather than calling the address bad", async () => {
    const [result] = await checkEmails(["a@flaky.example"], fakeDns({ "flaky.example": "error" }));
    expect(result.verdict).toBe("unknown");
  });

  it("looks each domain up once however many addresses share it", async () => {
    const lookup = fakeDns({});
    await checkEmails(["a@example.com", "b@example.com", "c@example.com", "d@other.com"], lookup);
    expect(lookup).toHaveBeenCalledTimes(2);
  });
});
