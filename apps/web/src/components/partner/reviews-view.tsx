"use client";

import type { PublicReview } from "@/lib/api-types";
import { starsOf } from "@/lib/listing-media";
import type { Paged } from "@/lib/partner-types";
import { formatServiceDate } from "@/lib/trip-display";
import { Panel } from "../ui/data";
import { Alert, StatusPill } from "../ui/primitives";
import { PartnerError, usePartnerData } from "./partner-ui";

type PartnerReview = PublicReview & {
  status: "PUBLISHED" | "HIDDEN";
  listing: { id: string; title: string };
  tripReference: string;
};

/**
 * Reviews of the business's listings (Phase 15, ADR 0021): read-only. Guests who stayed write
 * them; only MeroStay can hide one (for example abusive content).
 */
export function PartnerReviews() {
  const { data, error } = usePartnerData<Paged<PartnerReview>>("/reviews?pageSize=50");
  return (
    <Panel title="Reviews">
      {error ? <PartnerError view={error} /> : null}
      {!data && !error ? <p className="text-sm text-muted">Loading reviews…</p> : null}
      {data && data.data.length === 0 ? <Alert tone="info">No reviews yet.</Alert> : null}
      <ul className="space-y-3">
        {data?.data.map((review) => (
          <li
            key={review.id}
            className="rounded-card border border-line p-3"
            data-testid="partner-review"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <p className="font-semibold text-primary">{review.listing.title}</p>
              {review.status === "HIDDEN" ? (
                <StatusPill label="Hidden by MeroStay" tone="neutral" />
              ) : null}
            </div>
            <p className="text-accent-strong" aria-label={`${review.rating} out of 5`}>
              {starsOf(review.rating)}
            </p>
            {review.title ? <p className="font-medium text-ink">{review.title}</p> : null}
            {review.body ? (
              <p className="whitespace-pre-line text-sm text-ink">{review.body}</p>
            ) : null}
            <p className="mt-1 text-xs text-muted">
              {review.reviewer} · trip {review.tripReference} · stayed{" "}
              {formatServiceDate(review.stayedOn)}
            </p>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
