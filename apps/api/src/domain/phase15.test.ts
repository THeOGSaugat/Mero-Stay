import { describe, expect, it } from "vitest";
import { disallowedAmenities, effectiveAmenities, offersAll } from "./amenities.js";
import { nextPhotoPosition, planPhotoOrder, primaryFirst } from "./photos.js";
import { isValidRating, ratingSummary, reviewEligibility, reviewerDisplayName } from "./reviews.js";

describe("reviews: verified, once the service is over in Nepal time (owner decision 2026-11-28)", () => {
  const item = {
    status: "CONFIRMED",
    voided: false,
    startDate: "2026-11-20",
    endDate: "2026-11-22",
    hasReview: false,
  };

  it("a stay is reviewable from the day after its last night (check-out day)", () => {
    // Nights 20 and 21: the 21st is still the service; the 22nd (check-out) is over.
    expect(reviewEligibility(item, "2026-11-21")).toEqual({
      ok: false,
      refusal: "SERVICE_NOT_OVER",
    });
    expect(reviewEligibility(item, "2026-11-22")).toEqual({ ok: true });
  });

  it("a single-date item (bus, tour day) from the next day", () => {
    const bus = { ...item, startDate: "2026-11-20", endDate: null };
    expect(reviewEligibility(bus, "2026-11-20")).toEqual({
      ok: false,
      refusal: "SERVICE_NOT_OVER",
    });
    expect(reviewEligibility(bus, "2026-11-21")).toEqual({ ok: true });
  });

  it("never twice, never for a cancelled, voided, expired or unpaid booking", () => {
    expect(reviewEligibility({ ...item, hasReview: true }, "2026-12-01")).toMatchObject({
      refusal: "ALREADY_REVIEWED",
    });
    for (const status of ["CANCELLED", "EXPIRED", "PENDING", "NO_SHOW"]) {
      expect(reviewEligibility({ ...item, status }, "2026-12-01"), status).toMatchObject({
        refusal: "NOT_REVIEWABLE_STATUS",
      });
    }
    expect(reviewEligibility({ ...item, voided: true }, "2026-12-01")).toMatchObject({
      refusal: "NOT_REVIEWABLE_STATUS",
    });
    for (const status of ["IN_PROGRESS", "COMPLETED"]) {
      expect(reviewEligibility({ ...item, status }, "2026-12-01")).toEqual({ ok: true });
    }
  });

  it("whole stars from 1 to 5 only", () => {
    expect([1, 2, 3, 4, 5].every(isValidRating)).toBe(true);
    expect([0, 6, 4.5, -1, Number.NaN].some(isValidRating)).toBe(false);
  });

  it("the average is rounded half up to one decimal, from integers", () => {
    expect(ratingSummary(0, 0)).toEqual({ count: 0, average: null });
    expect(ratingSummary(1, 5)).toEqual({ count: 1, average: "5.0" });
    expect(ratingSummary(2, 9)).toEqual({ count: 2, average: "4.5" });
    expect(ratingSummary(3, 13)).toEqual({ count: 3, average: "4.3" }); // 4.333…
    expect(ratingSummary(3, 14)).toEqual({ count: 3, average: "4.7" }); // 4.666…
    expect(ratingSummary(4, 17)).toEqual({ count: 4, average: "4.3" }); // 4.25 → 4.3 (half up)
    expect(ratingSummary(8, 9)).toEqual({ count: 8, average: "1.1" }); // 1.125
    expect(() => ratingSummary(2, 11)).toThrow(RangeError);
    expect(() => ratingSummary(2, 1)).toThrow(RangeError);
  });

  it("reviewers appear as first name and last initial only", () => {
    expect(reviewerDisplayName("Sita Rai")).toBe("Sita R.");
    expect(reviewerDisplayName("  Ram  Bahadur  thapa ")).toBe("Ram T.");
    expect(reviewerDisplayName("Pema")).toBe("Pema");
    expect(reviewerDisplayName("   ")).toBe("Traveller");
  });
});

describe("amenities: the listing type's checklist only", () => {
  it("names the codes a type does not offer", () => {
    expect(disallowedAmenities(["a", "b", "b"], ["a", "c"])).toEqual(["b"]);
    expect(disallowedAmenities([], ["a"])).toEqual([]);
  });

  it("a room shows its own and its hotel's amenities, once each, in checklist order", () => {
    const own = [{ code: "x", name: "X", sortOrder: 30 }];
    const parent = [
      { code: "y", name: "Y", sortOrder: 10 },
      { code: "x", name: "X", sortOrder: 30 },
    ];
    expect(effectiveAmenities(own, parent).map((a) => a.code)).toEqual(["y", "x"]);
  });

  it("a filter needs every requested amenity", () => {
    expect(offersAll(["a", "b"], ["a"])).toBe(true);
    expect(offersAll(["a"], ["a", "b"])).toBe(false);
    expect(offersAll([], [])).toBe(true);
  });
});

describe("listing photos: gallery order, primary first", () => {
  it("appends at the end", () => {
    expect(nextPhotoPosition([])).toBe(0);
    expect(nextPhotoPosition([0, 1, 4])).toBe(5);
  });

  it("a new order names every photo exactly once", () => {
    expect(planPhotoOrder(["a", "b", "c"], ["c", "a", "b"])).toEqual({
      ok: true,
      positions: [
        { id: "c", position: 0 },
        { id: "a", position: 1 },
        { id: "b", position: 2 },
      ],
    });
    expect(planPhotoOrder(["a", "b"], ["a"])).toMatchObject({ ok: false });
    expect(planPhotoOrder(["a", "b"], ["a", "a"])).toMatchObject({ ok: false });
    expect(planPhotoOrder(["a", "b"], ["a", "z"])).toMatchObject({ ok: false });
  });

  it("making a photo primary moves it to the front", () => {
    expect(primaryFirst(["a", "b", "c"], "c")).toEqual(["c", "a", "b"]);
    expect(() => primaryFirst(["a"], "z")).toThrow(RangeError);
  });
});
