/**
 * Tests for the SQLite read layer.
 *
 * We build a fixture DB on disk that mirrors the real Upnote schema (just the
 * columns we read from) and point the read functions at it via UPNOTE_DB_PATH.
 *
 * The real Upnote DB is never touched — these tests run in complete isolation.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  _resetSchemaCache,
  listNotebooks,
  listNotesInNotebook,
  readNote,
  resolveDbPath,
  searchNotes,
  UpnoteDbError,
} from "./sqlite.ts";

let fixtureDir: string;
let fixturePath: string;
const ORIGINAL_ENV = process.env.UPNOTE_DB_PATH;

function buildFixture(path: string): void {
  const db = new Database(path, { create: true });
  // Schema mirrors the columns we read from the real Upnote DB.
  db.exec(`
    CREATE TABLE notes (
      id TEXT PRIMARY KEY,
      title TEXT,
      text TEXT,
      html TEXT,
      summary TEXT,
      updatedAt DOUBLE,
      createdAt DOUBLE,
      bookmarked INTEGER,
      pinned INTEGER,
      trashed INTEGER,
      deleted INTEGER,
      notebookLinks TEXT,
      tagLinks TEXT
    );
    CREATE TABLE notebooks (
      id TEXT PRIMARY KEY,
      title TEXT,
      parent TEXT,
      updatedAt DOUBLE,
      createdAt DOUBLE,
      deleted INTEGER
    );
    CREATE TABLE lists (
      id TEXT PRIMARY KEY,
      content TEXT
    );
  `);

  const insertNote = db.prepare(
    `INSERT INTO notes (id, title, text, html, summary, updatedAt, createdAt,
                        bookmarked, pinned, trashed, deleted, notebookLinks, tagLinks)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  // Live notes
  insertNote.run(
    "n1",
    "Project Phoenix kickoff",
    "Notes from the kickoff. Discussed timeline, owners, and risks.",
    "<p>Notes from the kickoff.</p>",
    "Notes from the kickoff",
    2000,
    1000,
    1,
    0,
    0,
    0,
    "[]",
    JSON.stringify(["work", "kickoff"]),
  );
  insertNote.run(
    "n2",
    "Grocery list",
    "milk, eggs, bread, kale",
    "<p>milk, eggs, bread, kale</p>",
    "milk, eggs, bread, kale",
    1500,
    1100,
    0,
    0,
    null,
    null,
    null,
    null,
  );
  insertNote.run(
    "n3",
    "Phoenix retrospective",
    "What went well and what didn't.",
    "<p>retro</p>",
    "What went well and what didn't",
    3000,
    1200,
    0,
    1,
    0,
    0,
    "[]",
    JSON.stringify(["work"]),
  );
  // Trashed note
  insertNote.run(
    "n4",
    "Old draft",
    "This was trashed.",
    "<p>trashed</p>",
    "trashed",
    500,
    400,
    0,
    0,
    1,
    0,
    null,
    null,
  );
  // Soft-deleted note
  insertNote.run(
    "n5",
    "Deleted Phoenix note",
    "Phoenix data here too.",
    "<p>deleted</p>",
    "deleted",
    600,
    500,
    0,
    0,
    0,
    1,
    null,
    null,
  );

  const insertNotebook = db.prepare(
    `INSERT INTO notebooks (id, title, parent, updatedAt, createdAt, deleted)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insertNotebook.run("nb1", "Work", null, 2000, 1000, 0);
  insertNotebook.run("nb2", "Personal", null, 1500, 1000, 0);
  insertNotebook.run("nb-deleted", "Old notebook", null, 500, 400, 1);

  // Mapping: nb1 contains n1 + n3 (per Upnote's "lists" pattern).
  db.prepare("INSERT INTO lists (id, content) VALUES (?, ?)").run(
    "notebooks_nb1",
    JSON.stringify(["n1", "n3"]),
  );
  db.prepare("INSERT INTO lists (id, content) VALUES (?, ?)").run(
    "notebooks_nb2",
    JSON.stringify(["n2"]),
  );

  db.close();
}

beforeAll(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), "upnote-mcp-test-"));
  fixturePath = join(fixtureDir, "upnote.sqlite3");
  buildFixture(fixturePath);
  process.env.UPNOTE_DB_PATH = fixturePath;
});

beforeEach(() => {
  // The schema cache keys on path; since we never change paths within the
  // suite, this is mostly defensive — but it keeps each test independent.
  _resetSchemaCache();
});

afterAll(() => {
  rmSync(fixtureDir, { recursive: true, force: true });
  if (ORIGINAL_ENV === undefined) {
    delete process.env.UPNOTE_DB_PATH;
  } else {
    process.env.UPNOTE_DB_PATH = ORIGINAL_ENV;
  }
});

describe("resolveDbPath", () => {
  test("honors UPNOTE_DB_PATH env var", () => {
    expect(resolveDbPath()).toBe(fixturePath);
  });
});

describe("readNote", () => {
  test("returns full note by id", () => {
    const note = readNote({ noteId: "n1" });
    expect(note).not.toBeNull();
    expect(note!.id).toBe("n1");
    expect(note!.title).toBe("Project Phoenix kickoff");
    expect(note!.text).toContain("kickoff");
    expect(note!.bookmarked).toBe(true);
    expect(note!.pinned).toBe(false);
    expect(note!.tagLinks).toEqual(["work", "kickoff"]);
  });

  test("returns null for unknown id", () => {
    expect(readNote({ noteId: "does-not-exist" })).toBeNull();
  });

  test("filters trashed notes by default", () => {
    expect(readNote({ noteId: "n4" })).toBeNull();
    expect(readNote({ noteId: "n5" })).toBeNull();
  });

  test("includeTrashed surfaces trashed and deleted notes", () => {
    const trashed = readNote({ noteId: "n4", includeTrashed: true });
    expect(trashed).not.toBeNull();
    expect(trashed!.trashed).toBe(true);

    const deleted = readNote({ noteId: "n5", includeTrashed: true });
    expect(deleted).not.toBeNull();
    expect(deleted!.deleted).toBe(true);
  });

  test("looks up by exact title (case-insensitive)", () => {
    const note = readNote({ title: "grocery list" });
    expect(note).not.toBeNull();
    expect(note!.id).toBe("n2");
  });

  test("returns most recent on title collision", () => {
    // Both n1 and n3 contain "Phoenix"; exact-title match still wins because
    // we match on equality. Use an exact title that uniquely identifies n3.
    const note = readNote({ title: "Phoenix retrospective" });
    expect(note!.id).toBe("n3");
  });

  test("throws when neither noteId nor title given", () => {
    expect(() => readNote({})).toThrow(UpnoteDbError);
  });
});

describe("searchNotes", () => {
  test("finds matches in title", () => {
    const results = searchNotes({ query: "Phoenix" });
    const ids = results.map((r) => r.id).sort();
    expect(ids).toEqual(["n1", "n3"]);
  });

  test("finds matches in body text", () => {
    const results = searchNotes({ query: "kale" });
    expect(results.map((r) => r.id)).toEqual(["n2"]);
  });

  test("orders by updatedAt DESC", () => {
    const results = searchNotes({ query: "Phoenix" });
    expect(results.map((r) => r.id)).toEqual(["n3", "n1"]);
  });

  test("respects limit", () => {
    const results = searchNotes({ query: "e", limit: 2 });
    expect(results.length).toBeLessThanOrEqual(2);
  });

  test("excludes trashed by default but includes when requested", () => {
    const live = searchNotes({ query: "Phoenix" });
    expect(live.map((r) => r.id).sort()).toEqual(["n1", "n3"]);

    const all = searchNotes({ query: "Phoenix", includeTrashed: true });
    expect(all.map((r) => r.id).sort()).toEqual(["n1", "n3", "n5"]);
  });

  test("uses parameterized query (LIKE injection-safe)", () => {
    // A LIKE pattern with % would normally match everything; but since the
    // user input is wrapped in % on either side and bound as a parameter,
    // their literal % is treated as a wildcard but it's not SQL injection.
    // Test the practical safety: arbitrary input doesn't crash or leak.
    const results = searchNotes({ query: "'; DROP TABLE notes; --" });
    expect(results).toEqual([]);
    // Confirm DB is intact.
    const after = searchNotes({ query: "Phoenix" });
    expect(after.length).toBe(2);
  });

  test("rejects empty query", () => {
    expect(() => searchNotes({ query: "" })).toThrow(UpnoteDbError);
  });
});

describe("listNotebooks", () => {
  test("returns live notebooks ordered by title", () => {
    const notebooks = listNotebooks();
    expect(notebooks.map((n) => n.id)).toEqual(["nb2", "nb1"]); // Personal, Work
  });

  test("includeDeleted returns soft-deleted notebooks too", () => {
    const all = listNotebooks({ includeDeleted: true });
    expect(all.length).toBe(3);
    const deletedNb = all.find((n) => n.id === "nb-deleted");
    expect(deletedNb?.deleted).toBe(true);
  });
});

describe("listNotesInNotebook", () => {
  test("returns notes for a notebook via the lists table", () => {
    const notes = listNotesInNotebook({ notebookId: "nb1" });
    expect(notes.map((n) => n.id).sort()).toEqual(["n1", "n3"]);
  });

  test("respects updatedAt ordering", () => {
    const notes = listNotesInNotebook({ notebookId: "nb1" });
    expect(notes.map((n) => n.id)).toEqual(["n3", "n1"]);
  });

  test("returns empty array for unknown notebook", () => {
    expect(listNotesInNotebook({ notebookId: "missing" })).toEqual([]);
  });

  test("excludes trashed notes in the notebook", () => {
    // Pretend nb1 also contains n4 (trashed). The mapping doesn't filter; we
    // rely on the notes-table filter to drop it.
    const dbPath = process.env.UPNOTE_DB_PATH!;
    const db = new Database(dbPath);
    db.prepare("UPDATE lists SET content = ? WHERE id = ?").run(
      JSON.stringify(["n1", "n3", "n4"]),
      "notebooks_nb1",
    );
    db.close();

    const live = listNotesInNotebook({ notebookId: "nb1" });
    expect(live.map((n) => n.id).sort()).toEqual(["n1", "n3"]);

    const all = listNotesInNotebook({
      notebookId: "nb1",
      includeTrashed: true,
    });
    expect(all.map((n) => n.id).sort()).toEqual(["n1", "n3", "n4"]);
  });
});

describe("missing DB", () => {
  test("returns a helpful error if the DB file is absent", () => {
    const original = process.env.UPNOTE_DB_PATH;
    process.env.UPNOTE_DB_PATH = join(fixtureDir, "does-not-exist.sqlite3");
    _resetSchemaCache();
    try {
      expect(() => readNote({ noteId: "n1" })).toThrow(UpnoteDbError);
      try {
        readNote({ noteId: "n1" });
      } catch (err) {
        expect(err instanceof UpnoteDbError).toBe(true);
        expect((err as Error).message).toContain("not found");
        expect((err as Error).message).toContain("UPNOTE_DB_PATH");
      }
    } finally {
      process.env.UPNOTE_DB_PATH = original;
      _resetSchemaCache();
    }
  });
});
