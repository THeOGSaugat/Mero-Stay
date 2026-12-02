/**
 * The safety guard of the demo seed and reset (dev only). They write and delete data, so they run
 * ONLY against a local database, or a hosted one the developer has named on purpose in
 * DEMO_SEED_DATABASE_HOST (its endpoint id, e.g. "ep-xxxx", or its full hostname). Anything else,
 * including any database nobody listed, is refused: an allow-list, so a production database cannot
 * be seeded by mistake. Pure; unit-tested.
 */

export class DemoSeedRefused extends Error {}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** A hostname without Neon's "-pooler" suffix, so the pooled and direct URLs of a branch match. */
function normaliseHost(host: string): string {
  const [first = "", ...rest] = host.toLowerCase().split(".");
  return [first.replace(/-pooler$/, ""), ...rest].join(".");
}

function hostIsAllowed(host: string, allowed: string): boolean {
  const actual = normaliseHost(host);
  const wanted = normaliseHost(allowed.trim());
  if (wanted.includes(".")) return actual === wanted;
  // An endpoint id alone: only the first label, and only on Neon.
  return actual.split(".")[0] === wanted && actual.endsWith(".neon.tech");
}

export interface DemoTarget {
  /** The URL to connect with (the direct one when given). Never printed. */
  url: string;
  /** Host and database name, safe to print. */
  label: string;
}

export function assertSafeDemoTarget(env: Record<string, string | undefined>): DemoTarget {
  if (env.NODE_ENV === "production") {
    throw new DemoSeedRefused("Refusing to run: NODE_ENV is production.");
  }
  if (env.PAYMENT_MODE === "production") {
    throw new DemoSeedRefused("Refusing to run: PAYMENT_MODE is production.");
  }
  const urls = [env.DATABASE_URL_UNPOOLED, env.DATABASE_URL].filter((u): u is string => !!u);
  if (urls.length === 0 || !env.DATABASE_URL) {
    throw new DemoSeedRefused("Refusing to run: DATABASE_URL is not set.");
  }
  const parsed = urls.map((url) => {
    try {
      return new URL(url);
    } catch {
      throw new DemoSeedRefused("Refusing to run: a database URL is not a valid URL.");
    }
  });
  for (const target of parsed) {
    const host = target.hostname.toLowerCase();
    const database = target.pathname.slice(1);
    if (/prod/i.test(host) || /prod/i.test(database)) {
      throw new DemoSeedRefused(`Refusing to run: "${host}/${database}" looks like production.`);
    }
    if (target.searchParams.has("host")) {
      throw new DemoSeedRefused("Refusing to run: a database URL overrides its host.");
    }
    if (LOCAL_HOSTS.has(host)) continue;
    const allowed = env.DEMO_SEED_DATABASE_HOST;
    if (!allowed || !hostIsAllowed(host, allowed)) {
      throw new DemoSeedRefused(
        `Refusing to run: "${host}" is not a local database and is not the one named in ` +
          "DEMO_SEED_DATABASE_HOST. Set that (in apps/api/.env) to your DEV database's host only.",
      );
    }
  }
  const distinct = new Set(parsed.map((u) => `${normaliseHost(u.hostname)}${u.pathname}`));
  if (distinct.size > 1) {
    throw new DemoSeedRefused(
      "Refusing to run: DATABASE_URL and DATABASE_URL_UNPOOLED point at different databases.",
    );
  }
  return { url: urls[0]!, label: `${parsed[0]!.hostname}${parsed[0]!.pathname}` };
}
