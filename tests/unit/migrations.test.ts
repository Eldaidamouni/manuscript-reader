import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { migrateDatabase, migrationsFolder, openDatabase } from "../../src/server/database";
import { upgradeSnapshot, validateSnapshot } from "../../src/server/storage-sqlite";

type Journal = { entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[] };

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "reader-migrations-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

/**
 * A copy of the migrations with the journal cut after `last`, and with a later migration from another branch:
 * its "when" is larger than every migration here, as main's 0019 is larger than this branch's 0017 and 0018.
 */
async function folderWith(name: string, last: number | null, later: boolean) {
  const folder = join(root, name);
  await cp(migrationsFolder, folder, { recursive: true });
  const journalPath = join(folder, "meta/_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as Journal;
  const newest = Math.max(...journal.entries.map(({ when }) => when));
  if (last !== null) journal.entries = journal.entries.filter(({ idx }) => idx <= last);
  if (later) {
    journal.entries.push({ idx: 99, version: "6", when: newest + 300_000_000, tag: "0099_other_branch", breakpoints: true });
    await writeFile(join(folder, "0099_other_branch.sql"), "CREATE TABLE `other_branch` (`id` text PRIMARY KEY NOT NULL);");
  }
  await writeFile(journalPath, JSON.stringify(journal));
  return folder;
}

const recorded = (sqlite: Database.Database) =>
  (sqlite.prepare("SELECT created_at FROM __drizzle_migrations").all() as { created_at: number }[]).map(({ created_at }) => Number(created_at));
const columns = (sqlite: Database.Database, table: string) =>
  (sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(({ name }) => name);
const tables = (sqlite: Database.Database) =>
  (sqlite.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[]).map(({ name }) => name);

it("adds migrations that a later migration from another branch made Drizzle skip, and keeps the data", async () => {
  // A library that ran main first: everything up to 0016, then main's later migration.
  const main = await folderWith("main", 16, true);
  const directory = join(root, "data");
  await mkdir(directory);
  const old = new Database(join(directory, "library.sqlite"));
  migrate(drizzle(old), { migrationsFolder: main });
  old.prepare("INSERT INTO projects (id,name,csl_style,created_at,updated_at) VALUES ('p','Lp(a) review','ama',1,1)").run();
  old.close();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

  const current = openDatabase(directory);
  try {
    const sqlite = current.db.$client;
    expect(columns(sqlite, "project_papers")).toContain("left_out_at");
    expect(tables(sqlite)).toContain("project_syntheses");
    const journal = JSON.parse(await readFile(join(migrationsFolder, "meta/_journal.json"), "utf8")) as Journal;
    expect(recorded(sqlite)).toEqual(expect.arrayContaining(journal.entries.map(({ when }) => when)));
    // The other branch's migration stays recorded, and the project is untouched.
    expect(tables(sqlite)).toContain("other_branch");
    expect(sqlite.prepare("SELECT name FROM projects").all()).toEqual([{ name: "Lp(a) review" }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("0017_m46_left_out"));
  } finally {
    current.close();
  }
  // Opening it again changes nothing and says nothing.
  warn.mockClear();
  const again = openDatabase(directory);
  again.close();
  expect(warn).not.toHaveBeenCalled();
});

it("does not apply a migration again when a merge gave it a new time", async () => {
  // Main's merge of M53 once moved 0019 from 1797900000000 to 1797700000000, and its revert moved it back.
  const folder = await folderWith("retimed", 17, false);
  const journalPath = join(folder, "meta/_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as Journal;
  journal.entries[journal.entries.length - 1].when -= 50_000_000;
  await writeFile(journalPath, JSON.stringify(journal));
  const directory = join(root, "data");
  await mkdir(directory);
  const old = new Database(join(directory, "library.sqlite"));
  migrate(drizzle(old), { migrationsFolder: folder });
  old.close();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

  const current = openDatabase(directory);
  try {
    expect(columns(current.db.$client, "project_papers").filter((name) => name === "left_out_at")).toHaveLength(1);
    expect(tables(current.db.$client)).toContain("project_syntheses");
  } finally {
    current.close();
  }
  expect(warn).not.toHaveBeenCalled();
});

it("restores a backup from a library that ran the migrations in another order", async () => {
  const main = await folderWith("main", 16, true);
  const merged = await folderWith("merged", null, true);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  // The live library ran main, then the merged code; the backup was made while it still ran main.
  const live = new Database(join(root, "live.sqlite"));
  const backup = join(root, "backup.sqlite");
  const archived = new Database(backup);
  try {
    migrate(drizzle(live), { migrationsFolder: main });
    migrate(drizzle(archived), { migrationsFolder: main });
    archived.close();
    migrateDatabase(drizzle(live), merged);
    upgradeSnapshot(live, backup, merged);
    expect(() => validateSnapshot(live, backup, [])).not.toThrow();
    // A library that ran the merged code from the start matches it too.
    const fresh = join(root, "fresh.sqlite");
    const other = new Database(fresh);
    migrateDatabase(drizzle(other), merged);
    other.close();
    expect(() => validateSnapshot(live, fresh, [])).not.toThrow();
  } finally {
    live.close();
  }
});
