import { z } from "zod";
import { formatMinor, formatNepalTime, formatServiceDate } from "../../domain/money-format.js";

/**
 * Notification templates (Phase 16, ADR 0022): template name → payload schema → { subject, html,
 * text } for email and/or a ≤ 160-character SMS. Payloads are snapshotted when the event happens
 * (outbox.ts) and validated again here before sending; anything unexpected fails the row
 * permanently instead of sending a broken message.
 *
 * Emails: simple HTML with inline CSS (email clients ignore stylesheets) and a plain-text part.
 * Every value from the database is HTML-escaped. Customers never see commission; partners see the
 * guest by name only (ADR 0008).
 */

export const TEMPLATE_NAMES = [
  "booking_confirmation",
  "partner_booking_alert",
  "payment_receipt",
  "refund_processed",
  "admin_setup_link",
] as const;
export type TemplateName = (typeof TEMPLATE_NAMES)[number];

export const SMS_MAX_LENGTH = 160;

export class TemplateError extends Error {}

const minor = z.string().regex(/^\d{1,19}$/);
const money = {
  currency: z.string().regex(/^[A-Z]{3}$/),
  currencyExponent: z.number().int().min(0).max(6),
};
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

const bookedItem = z.object({
  title: z.string(),
  startDate: isoDate,
  endDate: isoDate.nullable(),
  quantity: z.number().int().min(1),
  unitLabel: z.string(),
  totalMinor: minor,
  paymentMethod: z.enum(["online", "pay_at_property"]),
});

export const payloadSchemas = {
  booking_confirmation: z.object({
    tripId: z.uuid(),
    reference: z.string(),
    customerName: z.string(),
    ...money,
    items: z.array(bookedItem).min(1),
    totalMinor: minor,
  }),
  partner_booking_alert: z.object({
    reference: z.string(),
    providerName: z.string(),
    guestName: z.string(),
    ...money,
    items: z.array(bookedItem).min(1),
    totalMinor: minor,
  }),
  payment_receipt: z.object({
    tripId: z.uuid(),
    reference: z.string(),
    customerName: z.string(),
    paymentId: z.uuid(),
    gateway: z.string(),
    amountMinor: minor,
    ...money,
    paidAt: z.iso.datetime(),
  }),
  refund_processed: z.object({
    tripId: z.uuid(),
    reference: z.string(),
    customerName: z.string(),
    refundId: z.uuid(),
    gateway: z.string(),
    amountMinor: minor,
    ...money,
    itemTitle: z.string().nullable(),
    completedAt: z.iso.datetime(),
  }),
  admin_setup_link: z.object({
    fullName: z.string(),
    /** "/admin-setup#token=…" (the secret: this payload is erased once sent). */
    setupPath: z.string().regex(/^\/admin-setup#token=[A-Za-z0-9_-]{43}$/),
    expiresAt: z.iso.datetime(),
  }),
} satisfies Record<TemplateName, z.ZodType>;

export type TemplatePayload<T extends TemplateName> = z.infer<(typeof payloadSchemas)[T]>;

export interface RenderContext {
  /** The web app's origin, no trailing slash. */
  webUrl: string;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

// --------------------------------------------------------------------------------------------
// Building blocks

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Email content blocks; every string is escaped when rendered. */
type Block =
  | { kind: "p"; text: string }
  | { kind: "rows"; rows: [string, string][] }
  | { kind: "button"; label: string; url: string }
  | { kind: "small"; text: string };

const COLORS = {
  primary: "#1b4332",
  ink: "#1f2933",
  muted: "#52606d",
  line: "#e4e7eb",
  bg: "#f5f7f5",
};

function layout(title: string, blocks: Block[]): { html: string; text: string } {
  const html = blocks
    .map((b) => {
      switch (b.kind) {
        case "p":
          return `<p style="margin:0 0 16px;font-size:15px;line-height:1.5;color:${COLORS.ink}">${escapeHtml(b.text)}</p>`;
        case "small":
          return `<p style="margin:16px 0 0;font-size:13px;line-height:1.5;color:${COLORS.muted}">${escapeHtml(b.text)}</p>`;
        case "button":
          return `<p style="margin:8px 0 16px"><a href="${escapeHtml(b.url)}" style="display:inline-block;background:${COLORS.primary};color:#ffffff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:10px">${escapeHtml(b.label)}</a></p>`;
        case "rows":
          return `<table role="presentation" style="width:100%;border-collapse:collapse;margin:0 0 16px">${b.rows
            .map(
              ([k, v]) =>
                `<tr><td style="padding:8px 0;border-bottom:1px solid ${COLORS.line};font-size:14px;color:${COLORS.muted};vertical-align:top">${escapeHtml(k)}</td><td style="padding:8px 0 8px 12px;border-bottom:1px solid ${COLORS.line};font-size:14px;color:${COLORS.ink};text-align:right;vertical-align:top">${escapeHtml(v)}</td></tr>`,
            )
            .join("")}</table>`;
      }
    })
    .join("\n");
  const page = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:${COLORS.bg};font-family:Arial,Helvetica,sans-serif">
<div style="max-width:560px;margin:0 auto;padding:24px 16px">
<p style="margin:0 0 16px;font-size:20px;font-weight:700;color:${COLORS.primary}">MeroStay</p>
<div style="background:#ffffff;border:1px solid ${COLORS.line};border-radius:14px;padding:24px">
<h1 style="margin:0 0 16px;font-size:20px;color:${COLORS.primary}">${escapeHtml(title)}</h1>
${html}
</div>
<p style="margin:16px 0 0;font-size:12px;color:${COLORS.muted}">MeroStay · Nepal travel marketplace. You received this because of your MeroStay account.</p>
</div></body></html>`;

  const text = [
    title,
    "",
    ...blocks.map((b) => {
      switch (b.kind) {
        case "p":
        case "small":
          return `${b.text}\n`;
        case "button":
          return `${b.label}: ${b.url}\n`;
        case "rows":
          return `${b.rows.map(([k, v]) => `${k}: ${v}`).join("\n")}\n`;
      }
    }),
    "MeroStay · Nepal travel marketplace",
  ].join("\n");
  return { html: page, text };
}

type Item = z.infer<typeof bookedItem>;
type Money = { currency: string; currencyExponent: number };
const fmt = (m: Money, amount: string) => formatMinor(amount, m.currency, m.currencyExponent);

function when(item: Item): string {
  const start = formatServiceDate(item.startDate);
  return item.endDate ? `${start} – ${formatServiceDate(item.endDate)}` : start;
}

function itemRows(items: Item[], m: Money): [string, string][] {
  return items.map((item) => [
    `${item.title} (${item.quantity} × ${item.unitLabel})`,
    `${when(item)} · ${fmt(m, item.totalMinor)} · ${item.paymentMethod === "online" ? "paid online" : "pay at the property"}`,
  ]);
}

function gatewayLabel(gateway: string): string {
  if (gateway === "esewa") return "eSewa";
  if (gateway === "khalti") return "Khalti";
  if (gateway === "simulated") return "Test payment (simulated, no money moved)";
  return gateway;
}

function sms(text: string): string {
  if (text.length > SMS_MAX_LENGTH) throw new TemplateError("SMS longer than 160 characters");
  return text;
}

// --------------------------------------------------------------------------------------------
// Templates

const renderers: {
  [T in TemplateName]: {
    email: (p: TemplatePayload<T>, ctx: RenderContext) => RenderedEmail;
    sms?: (p: TemplatePayload<T>, ctx: RenderContext) => string;
  };
} = {
  booking_confirmation: {
    email: (p, ctx) => {
      const title = `Booking confirmed: ${p.reference}`;
      const body = layout(title, [
        { kind: "p", text: `Namaste ${p.customerName}, your booking is confirmed.` },
        { kind: "rows", rows: [...itemRows(p.items, p), ["Total", fmt(p, p.totalMinor)]] },
        { kind: "button", label: "View your trip", url: `${ctx.webUrl}/trips/${p.tripId}` },
        {
          kind: "small",
          text: "Items marked 'pay at the property' are paid to the provider when you arrive. Cancellation terms are shown on your trip.",
        },
      ]);
      return { subject: title, ...body };
    },
    sms: (p, ctx) => {
      const first = p.items.reduce((a, b) => (a.startDate <= b.startDate ? a : b));
      const base = `MeroStay: booking ${p.reference} confirmed, from ${formatServiceDate(first.startDate).replace(/^\w+, /, "")}. Total ${fmt(p, p.totalMinor)}.`;
      const withLink = `${base} ${ctx.webUrl}/trips`;
      return sms(withLink.length <= SMS_MAX_LENGTH ? withLink : base);
    },
  },
  partner_booking_alert: {
    email: (p) => {
      const title = `New booking: ${p.reference}`;
      const body = layout(title, [
        {
          kind: "p",
          text: `${p.providerName}: you have a new confirmed booking from ${p.guestName}.`,
        },
        { kind: "rows", rows: [...itemRows(p.items, p), ["Booking total", fmt(p, p.totalMinor)]] },
        { kind: "small", text: "See it under Bookings in your MeroStay partner dashboard." },
      ]);
      return { subject: title, ...body };
    },
  },
  payment_receipt: {
    email: (p, ctx) => {
      const title = `Payment received: ${fmt(p, p.amountMinor)}`;
      const body = layout(title, [
        { kind: "p", text: `Namaste ${p.customerName}, we received your payment. Thank you.` },
        {
          kind: "rows",
          rows: [
            ["Trip", p.reference],
            ["Amount", fmt(p, p.amountMinor)],
            ["Paid with", gatewayLabel(p.gateway)],
            ["Paid on", formatNepalTime(p.paidAt)],
            ["Receipt number", p.paymentId],
          ],
        },
        { kind: "button", label: "View your trip", url: `${ctx.webUrl}/trips/${p.tripId}` },
      ]);
      return { subject: `${title} for ${p.reference}`, ...body };
    },
  },
  refund_processed: {
    email: (p, ctx) => {
      const title = `Refund sent: ${fmt(p, p.amountMinor)}`;
      const body = layout(title, [
        { kind: "p", text: `Namaste ${p.customerName}, your refund has been processed.` },
        {
          kind: "rows",
          rows: [
            ["Trip", p.reference],
            ...(p.itemTitle ? ([["For", p.itemTitle]] as [string, string][]) : []),
            ["Amount", fmt(p, p.amountMinor)],
            ["Refunded to", gatewayLabel(p.gateway)],
            ["Processed on", formatNepalTime(p.completedAt)],
          ],
        },
        {
          kind: "small",
          text: "It can take a few days to appear in your account, depending on your wallet or bank.",
        },
        { kind: "button", label: "View your trip", url: `${ctx.webUrl}/trips/${p.tripId}` },
      ]);
      return { subject: `${title} for ${p.reference}`, ...body };
    },
  },
  admin_setup_link: {
    email: (p, ctx) => {
      const title = "Set up your MeroStay admin account";
      const body = layout(title, [
        {
          kind: "p",
          text: `Namaste ${p.fullName}, a MeroStay admin created an admin account for you. Choose your password with this link.`,
        },
        { kind: "button", label: "Choose your password", url: `${ctx.webUrl}${p.setupPath}` },
        {
          kind: "small",
          text: `The link works once and expires ${formatNepalTime(p.expiresAt)}. If you did not expect this email, ignore it; ask a MeroStay admin for a new link if it expired.`,
        },
      ]);
      return { subject: title, ...body };
    },
  },
};

function parsePayload<T extends TemplateName>(name: T, payload: unknown): TemplatePayload<T> {
  const parsed = payloadSchemas[name].safeParse(payload);
  if (!parsed.success) throw new TemplateError(`payload does not fit template ${name}`);
  return parsed.data as TemplatePayload<T>;
}

export function isTemplateName(value: string): value is TemplateName {
  return (TEMPLATE_NAMES as readonly string[]).includes(value);
}

export function renderEmail(name: string, payload: unknown, ctx: RenderContext): RenderedEmail {
  if (!isTemplateName(name)) throw new TemplateError(`unknown template ${name}`);
  const r = renderers[name] as { email: (p: unknown, c: RenderContext) => RenderedEmail };
  return r.email(parsePayload(name, payload), ctx);
}

export function renderSms(name: string, payload: unknown, ctx: RenderContext): string {
  if (!isTemplateName(name)) throw new TemplateError(`unknown template ${name}`);
  const r = renderers[name] as { sms?: (p: unknown, c: RenderContext) => string };
  if (!r.sms) throw new TemplateError(`template ${name} has no SMS`);
  return r.sms(parsePayload(name, payload), ctx);
}
