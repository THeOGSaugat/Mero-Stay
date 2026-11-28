import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Amenities are data (ADR 0021, like gap 22's listing types): their codes are seeded by migration
 * and never appear as string literals in API or web application code. A new amenity is a migration,
 * never a code change. Tests and sample data may name them.
 */
describe("no amenity codes in application code", () => {
  const appsRoot = join(__dirname, "..", "..", "..");
  const migrations = join(appsRoot, "api", "prisma", "migrations");
  const sql = readdirSync(migrations, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => readFileSync(join(migrations, e.name, "migration.sql"), "utf8"))
    .join("\n");
  const block = /INSERT INTO "amenities"[^;]*;/g;
  const codes = [
    ...new Set(
      [...sql.matchAll(block)].flatMap((m) =>
        [...m[0].matchAll(/\(\s*'([a-z_]+)'/g)].map((c) => c[1]!),
      ),
    ),
  ];

  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const path = join(dir, e.name);
      if (e.isDirectory())
        return /generated|testing|node_modules/.test(e.name) ? [] : sources(path);
      if (!/\.tsx?$/.test(e.name) || /\.test\.tsx?$/.test(e.name)) return [];
      return /\/db\/seed\.ts$/.test(path) ? [] : [path];
    });
  }
  const files = [
    ...sources(join(appsRoot, "api", "src")),
    ...sources(join(appsRoot, "web", "src")),
  ];

  it("reads the amenity codes from the migrations", () => {
    expect(codes.length).toBeGreaterThanOrEqual(20);
    expect(files.length).toBeGreaterThan(80);
  });

  it("no amenity code as a string literal in API or web code", () => {
    const hits = files.flatMap((file) => {
      const src = readFileSync(file, "utf8");
      return codes
        .filter((code) => new RegExp(`["'\`]${code}["'\`]`).test(src))
        .map((code) => `${relative(appsRoot, file)}: ${code}`);
    });
    expect(hits).toEqual([]);
  });
});
