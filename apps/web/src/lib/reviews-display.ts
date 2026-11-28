/**
 * Reviews and photos in the web app (Phase 15, ADR 0021). Pure: limits mirror the API (which
 * checks again), so the forms can say what is wrong before sending.
 */

export const MAX_REVIEW_TITLE = 120;
export const MAX_REVIEW_BODY = 2000;
export const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

export interface ReviewState {
  itemId: string;
  reviewable: boolean;
  review: { id: string; rating: number; status: string } | null;
}

/** A review body for POST …/review: whole stars 1–5, trimmed optional texts; or the problems. */
export function buildReview(input: {
  rating: string;
  title: string;
  body: string;
}):
  | { ok: true; value: { rating: number; title?: string; body?: string } }
  | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const rating = Number(input.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) problems.push("Choose 1 to 5 stars.");
  const title = input.title.trim();
  const body = input.body.trim();
  if (title.length > MAX_REVIEW_TITLE)
    problems.push(`The title can be at most ${MAX_REVIEW_TITLE} characters.`);
  if (body.length > MAX_REVIEW_BODY)
    problems.push(`The review can be at most ${MAX_REVIEW_BODY} characters.`);
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    value: { rating, ...(title ? { title } : {}), ...(body ? { body } : {}) },
  };
}

/** Why a chosen file cannot be uploaded as a photo (null = fine). The API checks the bytes too. */
export function photoProblem(file: { type: string; size: number }): string | null {
  if (!(PHOTO_TYPES as readonly string[]).includes(file.type))
    return "Choose a JPEG, PNG or WebP image.";
  if (file.size === 0) return "The file is empty.";
  if (file.size > MAX_PHOTO_BYTES) return "Photos can be at most 5 MB.";
  return null;
}

/** What the author sees about their review photo's state. */
export function reviewPhotoStatusText(status: string | undefined): string {
  if (status === "APPROVED") return "Your photo is shown with your review.";
  if (status === "REJECTED") return "Your photo was not approved and is not shown.";
  return "Your photo is waiting for approval; until then only you can see it.";
}
