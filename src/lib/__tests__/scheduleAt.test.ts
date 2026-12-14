import { describe, expect, it } from "vitest";
import { parseExactTime } from "@/lib/schedule";

describe("parseExactTime", () => {
  const now = new Date("2026-12-15T00:00:00Z");
  it("accepts a future time within 60 days", () => {
    const r = parseExactTime("2026-12-16T09:00:00+00:00", now);
    expect(r).toBeInstanceOf(Date);
    expect((r as Date).toISOString()).toBe("2026-12-16T09:00:00.000Z");
  });
  it("rejects missing, past and far-future times", () => {
    expect(typeof parseExactTime(undefined, now)).toBe("string");
    expect(typeof parseExactTime("2026-12-14T09:00:00Z", now)).toBe("string");
    expect(typeof parseExactTime("2027-06-01T09:00:00Z", now)).toBe("string");
  });
});
