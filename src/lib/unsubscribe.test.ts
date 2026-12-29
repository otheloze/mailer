import { beforeAll, describe, expect, it } from "vitest";
import { personalizeCampaign, readUnsubscribeToken, unsubscribeToken } from "./unsubscribe";

beforeAll(() => { process.env.UNSUBSCRIBE_SECRET = "s".repeat(40); process.env.NEXT_PUBLIC_APP_URL = "https://mymailmarket.com/"; });

describe("unsubscribe links", () => {
  it("round-trip the address and refuse any change", () => {
    const token = unsubscribeToken("Ann+News@Example.com", "3f0e8b0c-2222-4333-8444-555566667777");
    expect(readUnsubscribeToken(token)).toEqual({ email: "ann+news@example.com", queueId: "3f0e8b0c-2222-4333-8444-555566667777" });
    const [, id, mac] = token.split(".");
    expect(readUnsubscribeToken(`${Buffer.from("victim@example.com").toString("base64url")}.${id}.${mac}`)).toBeNull();
    for (const bad of ["", "a.b", "a.b.c", `${token}x`, null]) expect(readUnsubscribeToken(bad)).toBeNull();
  });
  it("fills both placeholder forms and adds one-click headers", () => {
    for (const name of ["UNSUBSCRIBE_URL", "OLD_UNSUBSCRIBE_URL"]) {
      const out = personalizeCampaign({ html: `<a href="{{{${name}}}}" style="x">Unsubscribe</a>`, text: "Hi" }, "a@example.com");
      expect(out.html).toMatch(/^<a ses:no-track href="https:\/\/mymailmarket\.com\/unsubscribe\?t=[\w.-]+" style="x">/);
      expect(out.text).toMatch(/^Hi\n\nUnsubscribe: https:\/\/mymailmarket\.com\/unsubscribe\?t=/);
      expect(out.headers["List-Unsubscribe"]).toMatch(/^<https:\/\/mymailmarket\.com\/api\/unsubscribe\?t=[\w.-]+>$/);
      expect(out.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    }
  });
});
