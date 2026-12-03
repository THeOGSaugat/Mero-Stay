import { describe, expect, it } from "vitest";
import {
  renderEmail,
  renderSms,
  SMS_MAX_LENGTH,
  TemplateError,
  type TemplatePayload,
} from "./templates.js";

const ctx = { webUrl: "https://merostay.com.np" };
const TRIP = "3f1c6d2e-9a8b-4c7d-8e6f-5a4b3c2d1e0f";

const item = {
  title: "Deluxe Lake View Room, Phewa View Hotel",
  startDate: "2026-12-13",
  endDate: "2026-12-15",
  quantity: 1,
  unitLabel: "night",
  totalMinor: "1243000",
  paymentMethod: "pay_at_property" as const,
};
const booking: TemplatePayload<"booking_confirmation"> = {
  tripId: TRIP,
  reference: "MS-DEMOANI2",
  customerName: "Anita Gurung",
  currency: "NPR",
  currencyExponent: 2,
  items: [
    item,
    {
      ...item,
      title: "Kathmandu to Pokhara Morning Bus",
      endDate: null,
      unitLabel: "seat",
      totalMinor: "135600",
      paymentMethod: "online",
    },
  ],
  totalMinor: "1378600",
};

describe("templates", () => {
  it("booking_confirmation: email with items, total, link; no commission", () => {
    const email = renderEmail("booking_confirmation", booking, ctx);
    expect(email.subject).toBe("Booking confirmed: MS-DEMOANI2");
    for (const part of [email.html, email.text]) {
      expect(part).toContain("Anita Gurung");
      expect(part).toContain("Rs. 13,786.00");
      expect(part).toContain("Sun, 13 Dec 2026 – Tue, 15 Dec 2026");
      expect(part).toContain(`https://merostay.com.np/trips/${TRIP}`);
      expect(part.toLowerCase()).not.toContain("commission");
    }
    expect(email.text).toContain("pay at the property");
    expect(email.html).toMatch(/^<!DOCTYPE html>/);
    expect(email.html).not.toMatch(/<style|<script|class=/); // inline CSS only
  });

  it("booking_confirmation SMS fits in 160 characters, also for long amounts and URLs", () => {
    const text = renderSms("booking_confirmation", booking, ctx);
    expect(text).toBe(
      "MeroStay: booking MS-DEMOANI2 confirmed, from 13 Dec 2026. Total Rs. 13,786.00. https://merostay.com.np/trips",
    );
    const huge = renderSms(
      "booking_confirmation",
      { ...booking, totalMinor: "9223372036854775807" },
      { webUrl: `https://${"x".repeat(80)}.example` },
    );
    expect(huge.length).toBeLessThanOrEqual(SMS_MAX_LENGTH);
    expect(huge).not.toContain("https://"); // the link is dropped rather than going over 160
  });

  it("escapes everything that comes from the database", () => {
    const evil = {
      ...booking,
      customerName: `<img src=x onerror="alert(1)">`,
      items: [{ ...item, title: "<b>Room</b> & 'Co'" }],
    };
    const { html } = renderEmail("booking_confirmation", evil, ctx);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain("&lt;b&gt;Room&lt;/b&gt; &amp; &#39;Co&#39;");
  });

  it("partner_booking_alert names the guest and the provider, with the items", () => {
    const email = renderEmail(
      "partner_booking_alert",
      {
        reference: "MS-DEMOANI2",
        providerName: "Lakeside Stays (Demo)",
        guestName: "Anita Gurung",
        currency: "NPR",
        currencyExponent: 2,
        items: [item],
        totalMinor: "1243000",
      },
      ctx,
    );
    expect(email.subject).toBe("New booking: MS-DEMOANI2");
    expect(email.text).toContain(
      "Lakeside Stays (Demo): you have a new confirmed booking from Anita Gurung.",
    );
    expect(email.text).toContain("Rs. 12,430.00");
  });

  it("payment_receipt and refund_processed show amount, gateway and Nepal time", () => {
    const receipt = renderEmail(
      "payment_receipt",
      {
        tripId: TRIP,
        reference: "MS-DEMOANI3",
        customerName: "Anita Gurung",
        paymentId: "11111111-2222-4333-8444-555555555555",
        gateway: "khalti",
        amountMinor: "1243000",
        currency: "NPR",
        currencyExponent: 2,
        paidAt: "2026-12-13T08:20:00.000Z",
      },
      ctx,
    );
    expect(receipt.subject).toBe("Payment received: Rs. 12,430.00 for MS-DEMOANI3");
    expect(receipt.text).toContain("Paid with: Khalti");
    expect(receipt.text).toContain("13 Dec 2026, 14:05 (Nepal time)");

    const refund = renderEmail(
      "refund_processed",
      {
        tripId: TRIP,
        reference: "MS-DEMOANI3",
        customerName: "Anita Gurung",
        refundId: "11111111-2222-4333-8444-666666666666",
        gateway: "esewa",
        amountMinor: "621500",
        currency: "NPR",
        currencyExponent: 2,
        itemTitle: "Deluxe Mountain Room",
        completedAt: "2026-12-13T08:20:00.000Z",
      },
      ctx,
    );
    expect(refund.subject).toBe("Refund sent: Rs. 6,215.00 for MS-DEMOANI3");
    expect(refund.text).toContain("Refunded to: eSewa");
    expect(refund.text).toContain("For: Deluxe Mountain Room");
  });

  it("admin_setup_link carries the full link and its expiry", () => {
    const setupPath = `/admin-setup#token=${"a".repeat(43)}`;
    const email = renderEmail(
      "admin_setup_link",
      { fullName: "New Admin", setupPath, expiresAt: "2026-12-14T08:20:00.000Z" },
      ctx,
    );
    expect(email.text).toContain(`Choose your password: https://merostay.com.np${setupPath}`);
    expect(email.text).toContain("14 Dec 2026, 14:05 (Nepal time)");
  });

  it("refuses an unknown template, a payload that does not fit, and SMS for email-only templates", () => {
    expect(() => renderEmail("welcome", {}, ctx)).toThrow(TemplateError);
    expect(() => renderEmail("booking_confirmation", { ...booking, totalMinor: 12 }, ctx)).toThrow(
      TemplateError,
    );
    expect(() =>
      renderEmail(
        "admin_setup_link",
        {
          fullName: "x",
          setupPath: "https://evil.example/",
          expiresAt: "2026-12-14T08:20:00.000Z",
        },
        ctx,
      ),
    ).toThrow(TemplateError);
    expect(() => renderSms("refund_processed", {}, ctx)).toThrow(TemplateError);
  });
});
