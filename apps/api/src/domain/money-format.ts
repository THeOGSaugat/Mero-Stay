/**
 * Money as text for emails and SMS (Phase 16), the same as the web app shows it
 * (apps/web/src/lib/money.ts): NPR as "Rs. 1,155.00" with Nepali grouping ("Rs. 12,34,567.00"),
 * any other currency as "USD 1,234.50". String operations on minor units only: no floats.
 */
export function formatMinor(minor: string | bigint, currency: string, exponent: number): string {
  const digits = typeof minor === "bigint" ? minor.toString() : minor;
  if (!/^\d+$/.test(digits)) throw new TypeError("not a minor-unit amount");
  if (!Number.isInteger(exponent) || exponent < 0 || exponent > 6) {
    throw new RangeError("invalid currency exponent");
  }
  const padded = digits.padStart(exponent + 1, "0");
  const integer = (exponent === 0 ? padded : padded.slice(0, -exponent)).replace(/^0+(?=\d)/, "");
  const fraction = exponent === 0 ? "" : padded.slice(-exponent);
  const grouped =
    currency === "NPR" ? groupNepali(integer) : integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const amount = fraction ? `${grouped}.${fraction}` : grouped;
  return currency === "NPR" ? `Rs. ${amount}` : `${currency} ${amount}`;
}

function groupNepali(digits: string): string {
  if (digits.length <= 3) return digits;
  const last3 = digits.slice(-3);
  let rest = digits.slice(0, -3);
  const pairs: string[] = [];
  while (rest.length > 2) {
    pairs.unshift(rest.slice(-2));
    rest = rest.slice(0, -2);
  }
  if (rest) pairs.unshift(rest);
  return `${pairs.join(",")},${last3}`;
}

/** "2026-12-13" → "Sun, 13 Dec 2026" (a calendar date: no time zone shift). */
export function formatServiceDate(isoDate: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${isoDate}T00:00:00Z`));
}

/** An instant in Nepal time: "13 Dec 2026, 14:05 (Nepal time)". */
export function formatNepalTime(iso: string): string {
  const text = new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "Asia/Kathmandu",
  }).format(new Date(iso));
  return `${text} (Nepal time)`;
}
