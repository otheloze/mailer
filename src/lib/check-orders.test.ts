import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, expect, it } from "vitest";

const user = "00000000-0000-0000-0000-000000000001";
const db = new PGlite();
const one = async <T>(sql: string) => Object.values((await db.query(sql)).rows[0] as object)[0] as T;
const claim = (count: number) => one(`select claim_mailbox_checks('${user}', ${count}, 50)`);
const pay = (amount: number, currency = "NGN") => one(`select mark_mailbox_order_paid('paystack', 'ref-1', ${amount}, '${currency}')`);

beforeAll(async () => {
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth; create table auth.users (id uuid primary key);
    create function public.user_has_full_access(p uuid) returns boolean language sql as 'select true';
    insert into auth.users values ('${user}');
  `);
  for (const name of ["202701010001_mailbox_checks", "202701010002_mailbox_check_packs", "202701010002_mailbox_check_packs"]) {
    await db.exec(readFileSync(`supabase/migrations/${name}.sql`, "utf8"));
  }
  await db.exec(`insert into mailbox_check_orders (user_id, checks, amount_minor, currency, payment_provider, provider_reference) values ('${user}', 500, 960000, 'NGN', 'paystack', 'ref-1')`);
}, 60_000);

describe("mailbox check packs in the database", () => {
  it("adds nothing for a wrong amount or currency", async () => {
    expect(await pay(100)).toBe("mismatch");
    expect(await pay(960000, "USD")).toBe("mismatch");
    expect(await claim(60)).toEqual({ free: 50, paid: 0 });
  });
  it("adds a paid pack only once, then spends and returns checks", async () => {
    expect(await pay(960000)).toBe("paid");
    expect(await pay(960000)).toBe("paid");
    expect(await one("select paid from mailbox_check_allowance")).toBe(500);
    expect(await claim(600)).toEqual({ free: 0, paid: 500 });
    await db.exec(`select return_mailbox_checks('${user}', 2, 3)`);
    expect(await claim(10)).toEqual({ free: 2, paid: 3 });
  });
});
