import { describe, expect, it } from "vitest";
import { formatAddress } from "./email";

describe("formatAddress", () => {
  it("quotes names and blocks header injection", () => {
    expect(formatAddress("", "a@b.com")).toBe("a@b.com");
    expect(formatAddress('Smith, "Al"', "a@b.com")).toBe('"Smith, \\"Al\\"" <a@b.com>');
    expect(formatAddress("Al\r\nBcc: x@y.com", "a@b.com")).toBe('"Al Bcc: x@y.com" <a@b.com>');
  });
  it("encodes accents and emoji in short words without splitting characters", () => {
    const name = "Café 🌸 ".repeat(12).trim();
    const words = formatAddress(name, "a@b.com").replace(" <a@b.com>", "").split(" ");
    expect(words.every((word) => word.length <= 75)).toBe(true);
    expect(words.map((word) => Buffer.from(word.slice(10, -2), "base64").toString("utf8")).join("")).toBe(name);
  });
});
