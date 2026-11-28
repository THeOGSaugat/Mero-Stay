"use client";

import { useState } from "react";
import { describeAdminError } from "@/lib/admin-access";
import type { PublicReview } from "@/lib/api-types";
import { starsOf } from "@/lib/listing-media";
import { formatTimestamp } from "@/lib/partner-display";
import type { Paged } from "@/lib/partner-types";
import { Panel } from "../ui/data";
import {
  Alert,
  buttonPrimary,
  buttonSecondary,
  inputClass,
  labelClass,
  StatusPill,
} from "../ui/primitives";
import { AdminError, useAdminData, useAdminRequest } from "./admin-ui";

type AdminReview = Omit<PublicReview, "photo"> & {
  status: "PUBLISHED" | "HIDDEN";
  reviewerFullName: string;
  listing: { id: string; title: string };
  provider: { id: string; name: string };
  tripReference: string;
  photo: { id: string; url: string; status: string } | null;
  hiddenAt: string | null;
  hiddenReason: string | null;
};

interface ReviewPhotoRow {
  id: string;
  url: string;
  status: string;
  decisionNote: string | null;
  createdAt: string;
  review: AdminReview;
}

/**
 * Review moderation (Phase 15, ADR 0021): reviews publish at once; an admin can hide one with a
 * reason (final, audited). Review photos stay private until an admin approves them.
 */
export function AdminReviews() {
  return (
    <div className="space-y-6">
      <ReviewPhotoQueue />
      <ReviewList />
    </div>
  );
}

function ReviewList() {
  const [status, setStatus] = useState<"PUBLISHED" | "HIDDEN">("PUBLISHED");
  const { data, error, reload } = useAdminData<Paged<AdminReview>>(
    `/reviews?status=${status}&pageSize=50`,
  );
  return (
    <Panel title="Reviews">
      <div className="flex gap-2" role="group" aria-label="Show">
        {(["PUBLISHED", "HIDDEN"] as const).map((s) => (
          <button
            key={s}
            type="button"
            className={`rounded-full border px-3 py-1 text-sm ${status === s ? "border-primary bg-primary text-white" : "border-line text-primary"}`}
            aria-pressed={status === s}
            onClick={() => setStatus(s)}
          >
            {s === "PUBLISHED" ? "Published" : "Hidden"}
          </button>
        ))}
      </div>
      {error ? <AdminError view={error} /> : null}
      {data && data.data.length === 0 ? (
        <p className="mt-3 text-sm text-muted">No reviews.</p>
      ) : null}
      <ul className="mt-3 space-y-3">
        {data?.data.map((review) => (
          <ReviewCard key={review.id} review={review} onChanged={reload} />
        ))}
      </ul>
    </Panel>
  );
}

function ReviewCard({ review, onChanged }: { review: AdminReview; onChanged: () => void }) {
  const request = useAdminRequest();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function hide() {
    setBusy(true);
    setProblem(null);
    try {
      await request(`/reviews/${review.id}/hide`, {
        method: "POST",
        body: { reason: reason.trim() },
      });
      onChanged();
    } catch (err) {
      setProblem(describeAdminError(err));
      setBusy(false);
    }
  }

  return (
    <li className="rounded-card border border-line p-3" data-testid="admin-review">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="font-semibold text-primary">
          {review.listing.title} · {review.provider.name}
        </p>
        <StatusPill
          label={review.status === "HIDDEN" ? "Hidden" : "Published"}
          tone={review.status === "HIDDEN" ? "neutral" : "good"}
        />
      </div>
      <p className="text-accent-strong" aria-label={`${review.rating} out of 5`}>
        {starsOf(review.rating)}
      </p>
      {review.title ? <p className="font-medium text-ink">{review.title}</p> : null}
      {review.body ? <p className="whitespace-pre-line text-sm text-ink">{review.body}</p> : null}
      <p className="mt-1 text-xs text-muted">
        {review.reviewerFullName} · trip {review.tripReference} ·{" "}
        {formatTimestamp(review.createdAt)}
      </p>
      {review.status === "HIDDEN" ? (
        <p className="mt-1 text-sm text-ink">Hidden: {review.hiddenReason}</p>
      ) : (
        <form
          className="mt-2 flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void hide();
          }}
        >
          <label className={labelClass}>
            Why hide it
            <input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              minLength={3}
              maxLength={500}
              required
              className={inputClass}
            />
          </label>
          <button type="submit" className={buttonSecondary} disabled={busy}>
            Hide review
          </button>
        </form>
      )}
      {problem ? (
        <div className="mt-2">
          <Alert>{problem}</Alert>
        </div>
      ) : null}
    </li>
  );
}

function ReviewPhotoQueue() {
  const { data, error, reload } = useAdminData<Paged<ReviewPhotoRow>>(
    "/review-photos?status=PENDING&pageSize=50",
  );
  return (
    <Panel title="Review photos to approve">
      {error ? <AdminError view={error} /> : null}
      {data && data.data.length === 0 ? (
        <p className="text-sm text-muted">No photos waiting.</p>
      ) : null}
      <ul className="space-y-3">
        {data?.data.map((photo) => (
          <PhotoCard key={photo.id} photo={photo} onChanged={reload} />
        ))}
      </ul>
    </Panel>
  );
}

function PhotoCard({ photo, onChanged }: { photo: ReviewPhotoRow; onChanged: () => void }) {
  const request = useAdminRequest();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function decide(decision: "approve" | "reject") {
    setBusy(true);
    setProblem(null);
    try {
      await request(`/review-photos/${photo.id}/${decision}`, {
        method: "POST",
        body: decision === "reject" ? { note: note.trim() } : {},
      });
      onChanged();
    } catch (err) {
      setProblem(describeAdminError(err));
      setBusy(false);
    }
  }

  return (
    <li
      className="flex flex-wrap gap-3 rounded-card border border-line p-3"
      data-testid="admin-review-photo"
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- private; the admin's session opens it */}
      <img
        src={photo.url}
        alt={`Photo for a review of ${photo.review.listing.title}`}
        className="h-32 w-48 rounded-control border border-line object-cover"
      />
      <div className="min-w-0 flex-1 space-y-2 text-sm">
        <p className="font-semibold text-primary">{photo.review.listing.title}</p>
        <p className="text-muted">
          {photo.review.reviewerFullName} · {formatTimestamp(photo.createdAt)}
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <button
            type="button"
            className={buttonPrimary}
            disabled={busy}
            onClick={() => void decide("approve")}
          >
            Approve photo
          </button>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void decide("reject");
            }}
          >
            <label className={labelClass}>
              Why not
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                minLength={3}
                maxLength={500}
                required
                className={inputClass}
              />
            </label>
            <button type="submit" className={buttonSecondary} disabled={busy}>
              Reject photo
            </button>
          </form>
        </div>
        {problem ? <Alert>{problem}</Alert> : null}
      </div>
    </li>
  );
}

interface AdminPhoto {
  id: string;
  url: string;
  position: number;
}

/** A listing's photos for an admin, with removal (a reason, audited). */
export function AdminListingPhotos({ listingId }: { listingId: string }) {
  const { data, error, reload } = useAdminData<{ data: AdminPhoto[] }>(
    `/listings/${listingId}/photos`,
  );
  const request = useAdminRequest();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (error) return <AdminError view={error} />;
  if (!data || data.data.length === 0) return null;

  async function remove(id: string) {
    setBusy(true);
    setProblem(null);
    try {
      await request(`/listing-photos/${id}/remove`, {
        method: "POST",
        body: { reason: reason.trim() },
      });
      reload();
    } catch (err) {
      setProblem(describeAdminError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="mt-3 text-sm">
      <summary className="cursor-pointer text-primary">Photos ({data.data.length})</summary>
      <label className={`${labelClass} mt-2 block`}>
        Reason for removing a photo (recorded)
        <input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          maxLength={500}
          className={inputClass}
        />
      </label>
      <ul className="mt-2 flex flex-wrap gap-3">
        {data.data.map((photo, i) => (
          <li key={photo.id} className="space-y-1">
            {/* eslint-disable-next-line @next/next/no-img-element -- admin view of a partner photo */}
            <img
              src={photo.url}
              alt={`Photo ${i + 1}`}
              className="h-24 w-36 rounded-control border border-line object-cover"
            />
            <button
              type="button"
              className={buttonSecondary}
              disabled={busy || reason.trim().length < 3}
              onClick={() => void remove(photo.id)}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
      {problem ? <Alert>{problem}</Alert> : null}
    </details>
  );
}
