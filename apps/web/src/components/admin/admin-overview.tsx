"use client";

import Link from "next/link";
import type { AdminProviderSummary } from "@/lib/admin-types";
import type { Paged } from "@/lib/partner-types";
import { Panel } from "../ui/data";
import { buttonPrimary } from "../ui/primitives";
import { useAdminData } from "./admin-ui";

/** /admin: what needs attention (providers waiting for verification) and the console's areas. */
export function AdminOverview() {
  const { data } = useAdminData<Paged<AdminProviderSummary>>(
    "/providers?status=PENDING_VERIFICATION&pageSize=1",
  );
  return (
    <div className="space-y-4">
      <Panel title="Waiting for verification">
        <p className="text-3xl font-bold text-primary" data-testid="pending-count">
          {data ? data.page.total : "…"}
        </p>
        <p className="mt-1 text-sm text-muted">providers asked to be verified</p>
        <Link
          href="/admin/providers?status=PENDING_VERIFICATION"
          className={`${buttonPrimary} mt-4`}
        >
          Review providers
        </Link>
      </Panel>
      <div className="grid gap-4 sm:grid-cols-3">
        {[
          {
            href: "/admin/invoices",
            title: "Invoices",
            text: "Commission invoices of every provider",
          },
          {
            href: "/admin/payouts",
            title: "Payouts",
            text: "Prepare, schedule and record bank transfers to providers",
          },
          {
            href: "/admin/listings",
            title: "Listings to review",
            text: "Approve or reject submitted listings",
          },
          {
            href: "/admin/late-payments",
            title: "Late payments",
            text: "Money that could not be applied",
          },
          {
            href: "/admin/refund-requests",
            title: "Refund requests",
            text: "Approve and make refunds (Khalti, or eSewa by hand)",
          },
          {
            href: "/admin/settlements",
            title: "Settlements",
            text: "Pay-at-property payments that do not match the invoices",
          },
          {
            href: "/admin/reviews",
            title: "Reviews",
            text: "Hide reviews and approve review photos",
          },
          { href: "/admin/admins", title: "Admins", text: "Add, suspend and reactivate admins" },
          { href: "/admin/audit-log", title: "Audit log", text: "Who changed what, and when" },
        ].map((card) => (
          <Link
            key={card.href}
            href={card.href}
            className="rounded-card border border-line bg-white p-4 shadow-card hover:border-primary-light focus-visible:outline-2 focus-visible:outline-accent-strong"
          >
            <span className="block font-semibold text-primary">{card.title}</span>
            <span className="mt-1 block text-sm text-muted">{card.text}</span>
          </Link>
        ))}
      </div>
    </div>
  );
}
