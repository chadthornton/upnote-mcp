import { Database } from "bun:sqlite";
import { existsSync } from "fs";
import { homedir } from "os";
import { join } from "path";

/**
 * Read-only access to Upnote's local SQLite database.
 *
 * Upnote's x-callback-url API can only trigger actions in the app; it never
 * returns note content. The desktop app keeps a full local copy of the user's
 * notes in SQLite, so reading it directly lets an assistant search and read notes.
 *
 * The database is always opened read-only: writes stay with the Upnote app so
 * sync is never disturbed.
 */

const CANDIDATE_PATHS = [
  // Mac App Store build (sandboxed)
  join(homedir(), "Library/Containers/com.getupnote.desktop/Data/Library/Application Support/UpNote/upnote.sqlite3"),
  // Direct-download build
  join(homedir(), "Library/Application Support/UpNote/upnote.sqlite3"),
];

export function findDatabasePath(): string {
  const override = process.env.UPNOTE_DB_PATH;
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`UPNOTE_DB_PATH points to a missing file: ${override}`);
    }
    return override;
  }
  const found = CANDIDATE_PATHS.find((p) => existsSync(p));
  if (!found) {
    throw new Error(
      `Could not find Upnote's local database. Looked in:\n${CANDIDATE_PATHS.join("\n")}\n` +
        "Set UPNOTE_DB_PATH to the path of upnote.sqlite3."
    );
  }
  return found;
}

let db: Database | null = null;

function getDb(): Database {
  if (!db) {
    db = new Database(findDatabasePath(), { readonly: true });
  }
  return db;
}

export interface NoteSummary {
  id: string;
  title: string;
  notebooks: string[];
  updatedAt: string;
  createdAt: string;
  pinned: boolean;
  bookmarked: boolean;
  trashed: boolean;
  snippet: string;
}

export interface Note extends Omit<NoteSummary, "snippet"> {
  content: string;
}

export interface Notebook {
  id: string;
  title: string;
  parentId: string | null;
  noteCount: number;
}

interface NoteRow {
  id: string;
  title: string | null;
  text: string | null;
  html: string | null;
  updatedAt: number | null;
  createdAt: number | null;
  pinned: number | null;
  bookmarked: number | null;
  trashed: number | null;
}

// Note-to-notebook membership lives in two places: the JSON `notes` array on
// each notebook, and the `organizers` join table. Union both.
const MEMBERSHIP_CTE = `
  membership AS (
    SELECT j.value AS noteId, nb.id AS notebookId
      FROM notebooks nb, json_each(CASE WHEN json_valid(nb.notes) THEN nb.notes ELSE '[]' END) j
     WHERE nb.deleted = 0
    UNION
    SELECT o.noteId, o.notebookId
      FROM organizers o
     WHERE o.deleted = 0
  )`;

const NOTE_COLUMNS = `n.id, n.title, n.text, n.html, n.updatedAt, n.createdAt, n.pinned, n.bookmarked, n.trashed`;

function toIso(ms: number | null): string {
  return ms ? new Date(ms).toISOString() : "";
}

function noteTitle(row: NoteRow): string {
  if (row.title && row.title.trim()) return row.title.trim();
  const firstLine = (row.text ?? "").trim().split("\n")[0] ?? "";
  return firstLine.slice(0, 80) || "(untitled)";
}

function notebookTitlesFor(noteIds: string[]): Map<string, string[]> {
  const result = new Map<string, string[]>();
  if (noteIds.length === 0) return result;
  const placeholders = noteIds.map(() => "?").join(",");
  const rows = getDb()
    .query(
      `WITH ${MEMBERSHIP_CTE}
       SELECT m.noteId AS noteId, nb.title AS title
         FROM membership m JOIN notebooks nb ON nb.id = m.notebookId
        WHERE m.noteId IN (${placeholders})
        ORDER BY nb.title`
    )
    .all(...noteIds) as { noteId: string; title: string }[];
  for (const r of rows) {
    const list = result.get(r.noteId) ?? [];
    list.push(r.title);
    result.set(r.noteId, list);
  }
  return result;
}

function makeSnippet(text: string | null, query?: string, length = 200): string {
  const body = (text ?? "").replace(/\s+/g, " ").trim();
  if (!query) return body.slice(0, length);
  const idx = body.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return body.slice(0, length);
  const start = Math.max(0, idx - Math.floor(length / 3));
  const end = Math.min(body.length, start + length);
  return (start > 0 ? "…" : "") + body.slice(start, end) + (end < body.length ? "…" : "");
}

function toSummaries(rows: NoteRow[], query?: string): NoteSummary[] {
  const notebooks = notebookTitlesFor(rows.map((r) => r.id));
  return rows.map((r) => ({
    id: r.id,
    title: noteTitle(r),
    notebooks: notebooks.get(r.id) ?? [],
    updatedAt: toIso(r.updatedAt),
    createdAt: toIso(r.createdAt),
    pinned: !!r.pinned,
    bookmarked: !!r.bookmarked,
    trashed: !!r.trashed,
    snippet: makeSnippet(r.text, query),
  }));
}

function clampLimit(limit: unknown, fallback: number): number {
  const n = Number(limit);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), 200);
}

function clampOffset(offset: unknown): number {
  const n = Number(offset);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function listNotebooks(): Notebook[] {
  const rows = getDb()
    .query(
      `WITH ${MEMBERSHIP_CTE}
       SELECT nb.id, nb.title, nb.parent,
              (SELECT count(*) FROM membership m JOIN notes n ON n.id = m.noteId
                WHERE m.notebookId = nb.id AND n.deleted = 0 AND n.trashed = 0) AS noteCount
         FROM notebooks nb
        WHERE nb.deleted = 0
        ORDER BY nb.title COLLATE NOCASE`
    )
    .all() as { id: string; title: string; parent: string | null; noteCount: number }[];
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    parentId: r.parent || null,
    noteCount: r.noteCount,
  }));
}

export interface ListNotesOptions {
  notebookId?: string;
  includeTrashed?: boolean;
  limit?: number;
  offset?: number;
}

export function listNotes(opts: ListNotesOptions = {}): NoteSummary[] {
  const where = ["n.deleted = 0"];
  const params: (string | number)[] = [];
  if (!opts.includeTrashed) where.push("n.trashed = 0");
  if (opts.notebookId) {
    where.push("n.id IN (SELECT noteId FROM membership WHERE notebookId = ?)");
    params.push(opts.notebookId);
  }
  params.push(clampLimit(opts.limit, 50), clampOffset(opts.offset));
  const rows = getDb()
    .query(
      `WITH ${MEMBERSHIP_CTE}
       SELECT ${NOTE_COLUMNS} FROM notes n
        WHERE ${where.join(" AND ")}
        ORDER BY n.updatedAt DESC
        LIMIT ? OFFSET ?`
    )
    .all(...params) as NoteRow[];
  return toSummaries(rows);
}

export interface SearchNotesOptions {
  query: string;
  notebookId?: string;
  includeTrashed?: boolean;
  limit?: number;
}

/**
 * Case-insensitive substring search over note titles and plain-text bodies.
 * Every whitespace-separated word must appear somewhere in the note.
 */
export function searchNotes(opts: SearchNotesOptions): NoteSummary[] {
  const words = opts.query.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) throw new Error("query must not be empty");

  const where = ["n.deleted = 0"];
  const params: (string | number)[] = [];
  if (!opts.includeTrashed) where.push("n.trashed = 0");
  for (const word of words) {
    // instr(lower(...)) instead of LIKE so % and _ in the query are literal.
    where.push(
      "(instr(lower(coalesce(n.title, '')), lower(?)) > 0 OR instr(lower(coalesce(n.text, '')), lower(?)) > 0)"
    );
    params.push(word, word);
  }
  if (opts.notebookId) {
    where.push("n.id IN (SELECT noteId FROM membership WHERE notebookId = ?)");
    params.push(opts.notebookId);
  }
  params.push(clampLimit(opts.limit, 20));
  const rows = getDb()
    .query(
      `WITH ${MEMBERSHIP_CTE}
       SELECT ${NOTE_COLUMNS} FROM notes n
        WHERE ${where.join(" AND ")}
        ORDER BY n.updatedAt DESC
        LIMIT ?`
    )
    .all(...params) as NoteRow[];
  return toSummaries(rows, words[0]);
}

export function getNote(noteId: string, format: "text" | "html" = "text"): Note {
  const row = getDb()
    .query(`SELECT ${NOTE_COLUMNS} FROM notes n WHERE n.id = ? AND n.deleted = 0`)
    .get(noteId) as NoteRow | null;
  if (!row) throw new Error(`Note not found: ${noteId}`);
  const notebooks = notebookTitlesFor([row.id]);
  return {
    id: row.id,
    title: noteTitle(row),
    notebooks: notebooks.get(row.id) ?? [],
    updatedAt: toIso(row.updatedAt),
    createdAt: toIso(row.createdAt),
    pinned: !!row.pinned,
    bookmarked: !!row.bookmarked,
    trashed: !!row.trashed,
    content: (format === "html" ? row.html : row.text) ?? "",
  };
}
