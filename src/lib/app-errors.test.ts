import { describe, expect, it } from "vitest";
import { groupAppErrors, toAppErrorRow } from "./app-errors";

describe("toAppErrorRow", () => {
  it("keeps the path without its query string and a short stack", () => {
    const error = Object.assign(new Error("boom"), { digest: "123" });
    error.stack = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const row = toAppErrorRow(error, { path: "/api/x?token=secret&email=a@b.com", method: "POST" }, { routePath: "/api/x" });
    expect(row).toMatchObject({ route: "/api/x", method: "POST", path: "/api/x", message: "boom", digest: "123" });
    expect(row.stack?.split("\n")).toHaveLength(8);
  });

  it("handles thrown non-errors", () => {
    expect(toAppErrorRow("bad", {}, {}).message).toBe("bad");
    expect(toAppErrorRow(42, {}, {}).message).toBe("Unknown error");
  });
});

describe("groupAppErrors", () => {
  it("groups by route and message, most frequent first, with the latest time", () => {
    const groups = groupAppErrors([
      { message: "a", route: "/x", created_at: "2026-12-01T10:00:00Z" },
      { message: "b", route: "/y", created_at: "2026-12-01T09:00:00Z" },
      { message: "a", route: "/x", created_at: "2026-12-01T11:00:00Z" },
      { message: "a", route: "/z", created_at: "2026-12-01T08:00:00Z" },
    ]);
    expect(groups[0]).toEqual({ message: "a", route: "/x", count: 2, lastSeen: "2026-12-01T11:00:00Z" });
    expect(groups).toHaveLength(3);
  });
});
