import type { Metadata } from "next";
import { Suspense } from "react";
import { PartnerReviews } from "@/components/partner/reviews-view";
import { PageHeading } from "@/components/ui/primitives";

export const metadata: Metadata = { title: "Reviews" };

export default function PartnerReviewsPage() {
  return (
    <>
      <PageHeading title="Reviews" />
      <Suspense fallback={<p className="text-sm text-muted">Loading…</p>}>
        <PartnerReviews />
      </Suspense>
    </>
  );
}
