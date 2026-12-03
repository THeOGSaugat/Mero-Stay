import { describe, expect, it } from "vitest";
import { formatMinor, formatNepalTime, formatServiceDate } from "./money-format.js";
import { NOTIFICATION_MAX_ATTEMPTS, retryDelayMs } from "./notification-retry.js";

describe("notification retries (owner decision 2026-12-02)", () => {
  it("waits 1 min, 5 min, 30 min, 2 h, then gives up after the 5th attempt", () => {
    expect([1, 2, 3, 4].map((n) => retryDelayMs(n, false))).toEqual([
      60_000, 300_000, 1_800_000, 7_200_000,
    ]);
    expect(retryDelayMs(NOTIFICATION_MAX_ATTEMPTS, false)).toBeNull();
    expect(retryDelayMs(9, false)).toBeNull();
  });

  it("never retries a permanent error", () => {
    expect(retryDelayMs(1, true)).toBeNull();
  });
});

describe("money and dates in messages", () => {
  it("formats like the web app: Nepali grouping for NPR, string arithmetic only", () => {
    expect(formatMinor("750000", "NPR", 2)).toBe("Rs. 7,500.00");
    expect(formatMinor("123456789", "NPR", 2)).toBe("Rs. 12,34,567.89");
    expect(formatMinor(5n, "NPR", 2)).toBe("Rs. 0.05");
    expect(formatMinor("123456789", "USD", 2)).toBe("USD 1,234,567.89");
    // The largest BIGINT: no precision lost.
    expect(formatMinor("9223372036854775807", "NPR", 2)).toBe("Rs. 92,23,37,20,36,85,47,758.07");
    expect(() => formatMinor("-1", "NPR", 2)).toThrow();
    expect(() => formatMinor("1.5", "NPR", 2)).toThrow();
  });

  it("shows calendar dates as they are and instants in Nepal time", () => {
    expect(formatServiceDate("2026-12-13")).toBe("Sun, 13 Dec 2026");
    // 08:20 UTC = 14:05 in Nepal (UTC+05:45).
    expect(formatNepalTime("2026-12-13T08:20:00.000Z")).toBe("13 Dec 2026, 14:05 (Nepal time)");
  });
});
