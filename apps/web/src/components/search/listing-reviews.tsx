import Link from "next/link";
import type { PublicReview, RatingSummary } from "@/lib/api-types";
import { ratingLabel, starsOf } from "@/lib/listing-media";
import { formatServiceDate } from "@/lib/trip-display";
import { serverApi } from "@/lib/server-api";

interface ReviewPage {
  data: PublicReview[];
  page: { page: number; pageSize: number; total: number; totalPages: number };
  rating: RatingSummary;
}

/**
 * A listing's verified reviews (Phase 15, ADR 0021): only customers whose booking is over can
 * write one; reviewers appear as first name and last initial. A photo shows only once an admin
 * approved it. Server-rendered, paginated (?reviewsPage=).
 */
export async function ListingReviews({ listingId, page }: { listingId: string; page: number }) {
  const result = await serverApi<ReviewPage>(
    `/listings/${listingId}/reviews?page=${page}&pageSize=5`,
  );
  if (!result.ok) return null;
  const { data, rating } = result.data;
  const pages = result.data.page.totalPages;
  const label = ratingLabel(rating);
  return (
    <section aria-labelledby="reviews-heading" id="reviews">
      <h2 id="reviews-heading" className="font-display text-xl font-semibold text-primary">
        Reviews
      </h2>
      <p className="mt-1 text-sm text-muted" data-testid="listing-reviews-summary">
        {label ?? "No reviews yet. Only guests whose booking is over can review."}
      </p>
      {data.length > 0 ? (
        <ul className="mt-3 space-y-3">
          {data.map((review) => (
            <li
              key={review.id}
              className="rounded-card border border-line bg-white p-4 shadow-card"
              data-testid="listing-review"
            >
              <p className="text-accent-strong" aria-label={`${review.rating} out of 5`}>
                {starsOf(review.rating)}
              </p>
              {review.title ? (
                <h3 className="mt-1 font-semibold text-primary">{review.title}</h3>
              ) : null}
              {review.body ? (
                <p className="mt-1 whitespace-pre-line text-ink">{review.body}</p>
              ) : null}
              {review.photo ? (
                // eslint-disable-next-line @next/next/no-img-element -- an approved guest photo, served as stored
                <img
                  src={review.photo.url}
                  alt={`Photo from ${review.reviewer}'s review`}
                  loading="lazy"
                  className="mt-2 max-h-48 rounded-control border border-line object-cover"
                />
              ) : null}
              <p className="mt-2 text-xs text-muted">
                {review.reviewer} · stayed {formatServiceDate(review.stayedOn)}
              </p>
            </li>
          ))}
        </ul>
      ) : null}
      {pages > 1 ? (
        <nav
          aria-label="Review pages"
          className="mt-3 flex items-center justify-between gap-3 text-sm"
        >
          {page > 1 ? (
            <Link href={`?reviewsPage=${page - 1}#reviews`} className="text-primary underline">
              Newer reviews
            </Link>
          ) : (
            <span />
          )}
          <span className="text-muted">
            Page {page} of {pages}
          </span>
          {page < pages ? (
            <Link href={`?reviewsPage=${page + 1}#reviews`} className="text-primary underline">
              Older reviews
            </Link>
          ) : (
            <span />
          )}
        </nav>
      ) : null}
    </section>
  );
}
