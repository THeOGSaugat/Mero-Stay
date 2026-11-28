"use client";

import { useState } from "react";
import { apiRequest, describeApiError } from "@/lib/api-client";
import type { TripItem } from "@/lib/api-types";
import { starsOf } from "@/lib/listing-media";
import {
  MAX_REVIEW_BODY,
  MAX_REVIEW_TITLE,
  buildReview,
  photoProblem,
  reviewPhotoStatusText,
  type ReviewState,
} from "@/lib/reviews-display";
import { useAuth } from "../auth/auth-provider";
import { Alert, buttonPrimary, buttonSecondary, inputClass, labelClass } from "../ui/primitives";

interface OwnReview {
  id: string;
  rating: number;
  photo: { id: string; url: string; status?: string } | null;
}

/**
 * Reviewing a booking that is over (Phase 15, ADR 0021): stars, an optional title and text, then
 * an optional photo (private until an admin approves it). The review is published at once and
 * cannot be edited; an admin can hide it.
 */
export function ReviewItem({
  tripId,
  item,
  state,
}: {
  tripId: string;
  item: TripItem;
  state: ReviewState;
}) {
  const { state: auth } = useAuth();
  const csrfToken = auth.status === "authenticated" ? auth.csrfToken : null;
  const [open, setOpen] = useState(false);
  const [rating, setRating] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [problems, setProblems] = useState<string[]>([]);
  const [review, setReview] = useState<OwnReview | null>(null);
  const existing = review ?? (state.review ? { ...state.review, photo: null } : null);

  async function submit() {
    const built = buildReview({ rating, title, body });
    if (!built.ok) {
      setProblems(built.problems);
      return;
    }
    setBusy(true);
    setProblems([]);
    try {
      const res = await apiRequest<{ data: OwnReview }>(
        `/trips/${encodeURIComponent(tripId)}/items/${encodeURIComponent(item.id)}/review`,
        { method: "POST", body: built.value, csrfToken },
      );
      setReview(res.data);
    } catch (err) {
      setProblems([describeApiError(err)]);
    } finally {
      setBusy(false);
    }
  }

  async function uploadPhoto(file: File) {
    if (!existing) return;
    const problem = photoProblem(file);
    if (problem) {
      setProblems([problem]);
      return;
    }
    setBusy(true);
    setProblems([]);
    try {
      const res = await apiRequest<{ data: OwnReview }>(
        `/reviews/${encodeURIComponent(existing.id)}/photo`,
        {
          method: "PUT",
          rawBody: { data: file, contentType: file.type },
          csrfToken,
        },
      );
      setReview(res.data);
    } catch (err) {
      setProblems([describeApiError(err)]);
    } finally {
      setBusy(false);
    }
  }

  if (existing) {
    return (
      <div className="space-y-2 text-sm" data-testid="item-review">
        <p className="text-ink">
          Your review: <span className="text-accent-strong">{starsOf(existing.rating)}</span>{" "}
          {existing.rating} out of 5
          {state.review?.status === "HIDDEN" ? " (hidden by MeroStay)" : ""}
        </p>
        {review?.photo ? (
          <p className="text-muted" data-testid="item-review-photo">
            {reviewPhotoStatusText(review.photo.status)}
          </p>
        ) : review ? (
          <label className={labelClass}>
            Add a photo (optional, JPEG/PNG/WebP up to 5 MB)
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              disabled={busy}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void uploadPhoto(file);
              }}
              className="mt-1 block text-sm"
            />
          </label>
        ) : null}
        {problems.length > 0 ? <Alert>{problems.join(" ")}</Alert> : null}
      </div>
    );
  }
  if (!state.reviewable) return null;
  if (!open) {
    return (
      <button
        type="button"
        className={buttonSecondary}
        onClick={() => setOpen(true)}
        data-testid="review-start"
      >
        Write a review
      </button>
    );
  }
  return (
    <form
      className="space-y-3 rounded-control border border-line bg-surface p-3 text-sm"
      aria-label={`Review ${item.listing.title}`}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <fieldset>
        <legend className="font-semibold text-primary">Your rating</legend>
        <div className="mt-1 flex flex-wrap gap-3">
          {[1, 2, 3, 4, 5].map((n) => (
            <label key={n} className="flex min-h-9 items-center gap-1">
              <input
                type="radio"
                name={`rating-${item.id}`}
                value={n}
                checked={rating === String(n)}
                onChange={() => setRating(String(n))}
                className="accent-primary"
              />
              {n} {n === 1 ? "star" : "stars"}
            </label>
          ))}
        </div>
      </fieldset>
      <label className={labelClass}>
        Title (optional)
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={MAX_REVIEW_TITLE}
          className={inputClass}
        />
      </label>
      <label className={labelClass}>
        Your review (optional)
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          maxLength={MAX_REVIEW_BODY}
          rows={4}
          className={inputClass}
        />
      </label>
      {problems.length > 0 ? <Alert>{problems.join(" ")}</Alert> : null}
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={buttonPrimary} disabled={busy} data-testid="review-submit">
          Publish review
        </button>
        <button
          type="button"
          className={buttonSecondary}
          onClick={() => setOpen(false)}
          disabled={busy}
        >
          Not now
        </button>
      </div>
      <p className="text-xs text-muted">
        Your review is published at once with your first name and last initial. It cannot be edited.
      </p>
    </form>
  );
}
