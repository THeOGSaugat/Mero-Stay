import type { Metadata } from "next";
import { Suspense } from "react";
import { AdminReviews } from "@/components/admin/reviews-admin-view";
import { PageHeading } from "@/components/ui/primitives";

export const metadata: Metadata = { title: "Reviews", robots: { index: false, follow: false } };

export default function AdminReviewsPage() {
  return (
    <>
      <PageHeading title="Reviews" />
      <Suspense fallback={<p className="text-sm text-muted">Loading…</p>}>
        <AdminReviews />
      </Suspense>
    </>
  );
}
