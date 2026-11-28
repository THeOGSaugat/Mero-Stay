import { describe, expect, it } from "vitest";
import { listingImage, ratingLabel, starsOf } from "./listing-media";
import { buildReview, photoProblem, reviewPhotoStatusText } from "./reviews-display";
import { filtersFromSearchParams, searchPageHref, selectedAmenities, toApiQuery } from "./search";

const stay = { title: "Lake Room", listingType: { unitLabel: "night" } };

describe("Phase 15: real photos, with the illustrative image as the fallback (ADR 0021)", () => {
  it("uses the listing's own photo when it has one, never labelled illustrative", () => {
    expect(
      listingImage({ ...stay, photo: { id: "p", url: "/api/v1/listing-photos/p", position: 0 } }),
    ).toEqual({
      src: "/api/v1/listing-photos/p",
      alt: "Photo of Lake Room",
      illustrative: false,
    });
  });

  it("falls back to the per-type illustration, labelled as such", () => {
    const image = listingImage({ ...stay, photo: null });
    expect(image.illustrative).toBe(true);
    expect(image.alt).toMatch(/^Illustrative photo/);
  });
});

describe("Phase 15: ratings and reviews", () => {
  it("shows the API's average only when there are reviews", () => {
    expect(ratingLabel({ count: 2, average: "4.5" })).toBe("4.5 out of 5 · 2 reviews");
    expect(ratingLabel({ count: 1, average: "5.0" })).toBe("5.0 out of 5 · 1 review");
    expect(ratingLabel({ count: 0, average: null })).toBeNull();
    expect(ratingLabel(undefined)).toBeNull();
    expect(starsOf(4)).toBe("★★★★☆");
    expect(starsOf(9)).toBe("★★★★★");
  });

  it("a review needs 1–5 whole stars; texts are trimmed, optional and limited", () => {
    expect(buildReview({ rating: "5", title: "  Great  ", body: "" })).toEqual({
      ok: true,
      value: { rating: 5, title: "Great" },
    });
    expect(buildReview({ rating: "", title: "", body: "" })).toMatchObject({ ok: false });
    expect(buildReview({ rating: "6", title: "", body: "" })).toMatchObject({ ok: false });
    expect(buildReview({ rating: "4", title: "x".repeat(121), body: "" })).toMatchObject({
      ok: false,
    });
    expect(buildReview({ rating: "4", title: "", body: "x".repeat(2001) })).toMatchObject({
      ok: false,
    });
  });

  it("checks a photo's type and size before sending (the API checks the bytes again)", () => {
    expect(photoProblem({ type: "image/png", size: 1000 })).toBeNull();
    expect(photoProblem({ type: "image/webp", size: 5 * 1024 * 1024 })).toBeNull();
    expect(photoProblem({ type: "image/gif", size: 10 })).toMatch(/JPEG, PNG or WebP/);
    expect(photoProblem({ type: "image/jpeg", size: 5 * 1024 * 1024 + 1 })).toMatch(/5 MB/);
    expect(photoProblem({ type: "image/jpeg", size: 0 })).toMatch(/empty/);
  });

  it("tells the author where their photo stands", () => {
    expect(reviewPhotoStatusText("PENDING")).toMatch(/waiting for approval/);
    expect(reviewPhotoStatusText("APPROVED")).toMatch(/shown/);
    expect(reviewPhotoStatusText("REJECTED")).toMatch(/not approved/);
  });
});

describe("Phase 15: amenity filters in search (codes come from the API, never from code)", () => {
  it("reads every ticked box and comma lists, each code once", () => {
    const filters = filtersFromSearchParams({
      type: "x_type",
      amenity: ["a_one", "b_two", "a_one"],
    });
    expect(selectedAmenities(filters)).toEqual(["a_one", "b_two"]);
    expect(selectedAmenities(filtersFromSearchParams({ amenities: "c_three,a_one" }))).toEqual([
      "c_three",
      "a_one",
    ]);
  });

  it("sends them to the API as one list, and keeps them across pages", () => {
    const filters = filtersFromSearchParams({ amenity: ["a_one", "b_two"] });
    expect(toApiQuery(filters).query.get("amenities")).toBe("a_one,b_two");
    expect(searchPageHref(filters, 2)).toBe("/search?amenity=a_one&amenity=b_two&page=2");
  });

  it("drops invalid codes and says so", () => {
    const { query, problems } = toApiQuery(
      filtersFromSearchParams({ amenity: ["ok_code", "Bad Code!"] }),
    );
    expect(query.get("amenities")).toBe("ok_code");
    expect(problems).toContain("Some amenity filters were not valid.");
  });
});
