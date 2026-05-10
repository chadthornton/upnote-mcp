/**
 * Read-only access to the Upnote SQLite database.
 *
 * Upnote stores notes in a local SQLite file under its container directory.
 * We open it with `readonly: true` so there is zero risk of corrupting the
 * live database while Upnote is running. Upnote uses WAL mode, so concurrent
 * reads from another process work fine.
 *
 * Schema notes (discovered by inspection — not all of these are documented):
 * - `notes.tagLinks` is a JSON array of tag titles WITHOUT the leading `#`.
 *   The `tags.title` column DOES include the `#`, so we strip it before
 *   matching.
 * - `notes.notebookLinks` is empty in real-world databases. The actual
 *   notebook → notes mapping lives in the `lists` table: a row with
 *   `id = "notebooks_<notebookId>"` whose `content` column is a JSON array
 *   of note IDs in display order.
 * - `trashed` and `deleted` are nullable INTEGERs treated as boolean flags.
 *   We filter `IS NULL OR = 0` for "live" notes.
 */
import { Database } from "bun:sqlite";
import { homedir } from "os";
import { join } from "path";
import { existsSync } from "fs";

export const DEFAULT_UPNOTE_DB_PATH = join(
  homedir(),
  "Library",
  "Containers",
  "com.getupnote.desktop",
  "Data",
  "Library",
  "Application Support",
  "UpNote",
  "upnote.sqlite3",
);

/**
 * Resolve the path to the Upnote SQLite DB. Honors `UPNOTE_DB_PATH` env var
 * for tests and non-default installations.
 */
export function resolveDbPath(): string {
  return process.env.UPNOTE_DB_PATH || DEFAULT_UPNOTE_DB_PATH;
}

export class UpnoteDbError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpnoteDbError";
  }
}

/**
 * Cached schema info. We introspect once on first use so a missing column
 * surfaces a clean error instead of crashing inside a query.
 */
interface NotesSchema {
  columns: Set<string>;
}

let cachedSchema: { path: string; schema: NotesSchema } | null = null;

function loadNotesSchema(db: Database): NotesSchema {
  const rows = db
    .query<{ name: string }, []>("PRAGMA table_info(notes)")
    .all();
  if (rows.length === 0) {
    throw new UpnoteDbError(
      "Upnote DB has no `notes` table — schema may have changed or DB is empty.",
    );
  }
  return { columns: new Set(rows.map((r) => r.name)) };
}

function requireColumns(schema: NotesSchema, required: readonly string[]): void {
  const missing = required.filter((c) => !schema.columns.has(c));
  if (missing.length > 0) {
    throw new UpnoteDbError(
      "Upnote `notes` table is missing expected columns: " +
        missing.join(", ") +
        ". Schema may have changed.",
    );
  }
}

/**
 * Open the DB read-only and run the given function with it. Always closes
 * the connection (even on error) and re-uses the schema cache across calls
 * for a given path.
 */
export function withDb<T>(fn: (db: Database, schema: NotesSchema) => T): T {
  const path = resolveDbPath();
  if (!existsSync(path)) {
    throw new UpnoteDbError(
      `Upnote SQLite DB not found at: ${path}. ` +
        `Set UPNOTE_DB_PATH if Upnote is installed in a non-default location, ` +
        `or open Upnote at least once to create the DB.`,
    );
  }
  const db = new Database(path, { readonly: true, create: false });
  try {
    let schema: NotesSchema;
    if (cachedSchema && cachedSchema.path === path) {
      schema = cachedSchema.schema;
    } else {
      schema = loadNotesSchema(db);
      cachedSchema = { path, schema };
    }
    return fn(db, schema);
  } finally {
    db.close();
  }
}

/** For tests — drop the cached schema so a different fixture DB can re-introspect. */
export function _resetSchemaCache(): void {
  cachedSchema = null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function safeJsonArray(value: unknown): string[] {
  if (typeof value !== "string" || value.length === 0) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function notLiveClause(includeTrashed: boolean): string {
  if (includeTrashed) return "1=1";
  return "(trashed IS NULL OR trashed = 0) AND (deleted IS NULL OR deleted = 0)";
}

// ---------------------------------------------------------------------------
// Public read API
// ---------------------------------------------------------------------------

export interface NoteRecord {
  id: string;
  title: string | null;
  text: string | null;
  html: string | null;
  summary: string | null;
  updatedAt: number | null;
  createdAt: number | null;
  bookmarked: boolean;
  pinned: boolean;
  trashed: boolean;
  deleted: boolean;
  notebookLinks: string[];
  tagLinks: string[];
}

export interface NoteSummary {
  id: string;
  title: string | null;
  summary: string | null;
  updatedAt: number | null;
}

export interface NotebookRecord {
  id: string;
  title: string | null;
  parent: string | null;
  updatedAt: number | null;
  createdAt: number | null;
  deleted: boolean;
}

export interface ReadNoteOptions {
  noteId?: string;
  title?: string;
  includeTrashed?: boolean;
}

const NOTE_COLUMNS = [
  "id",
  "title",
  "text",
  "html",
  "summary",
  "updatedAt",
  "createdAt",
  "bookmarked",
  "pinned",
  "trashed",
  "deleted",
  "notebookLinks",
  "tagLinks",
] as const;

interface RawNoteRow {
  id: string;
  title: string | null;
  text: string | null;
  html: string | null;
  summary: string | null;
  updatedAt: number | null;
  createdAt: number | null;
  bookmarked: number | null;
  pinned: number | null;
  trashed: number | null;
  deleted: number | null;
  notebookLinks: string | null;
  tagLinks: string | null;
}

function toNoteRecord(row: RawNoteRow): NoteRecord {
  return {
    id: row.id,
    title: row.title,
    text: row.text,
    html: row.html,
    summary: row.summary,
    updatedAt: row.updatedAt,
    createdAt: row.createdAt,
    bookmarked: !!row.bookmarked,
    pinned: !!row.pinned,
    trashed: !!row.trashed,
    deleted: !!row.deleted,
    notebookLinks: safeJsonArray(row.notebookLinks),
    tagLinks: safeJsonArray(row.tagLinks),
  };
}

/**
 * Read a single note by ID (preferred) or by exact title match.
 */
export function readNote(opts: ReadNoteOptions): NoteRecord | null {
  const includeTrashed = !!opts.includeTrashed;
  if (!opts.noteId && !opts.title) {
    throw new UpnoteDbError("readNote requires either `noteId` or `title`.");
  }
  return withDb((db, schema) => {
    requireColumns(schema, NOTE_COLUMNS);
    const cols = NOTE_COLUMNS.join(", ");
    const live = notLiveClause(includeTrashed);
    if (opts.noteId) {
      const stmt = db.query<RawNoteRow, [string]>(
        `SELECT ${cols} FROM notes WHERE id = ? AND ${live} LIMIT 1`,
      );
      const row = stmt.get(opts.noteId);
      return row ? toNoteRecord(row) : null;
    }
    // Title path: case-insensitive exact match (Upnote titles tend to be unique
    // per use; if multiple match we return the most-recently-updated one).
    const stmt = db.query<RawNoteRow, [string]>(
      `SELECT ${cols} FROM notes
        WHERE lower(title) = lower(?) AND ${live}
        ORDER BY updatedAt DESC
        LIMIT 1`,
    );
    const row = stmt.get(opts.title!);
    return row ? toNoteRecord(row) : null;
  });
}

export interface SearchOptions {
  query: string;
  limit?: number;
  includeTrashed?: boolean;
}

/**
 * Substring search across title and body (case-insensitive via LIKE).
 * Returns lightweight summaries; call readNote for the full body.
 */
export function searchNotes(opts: SearchOptions): NoteSummary[] {
  if (typeof opts.query !== "string" || opts.query.length === 0) {
    throw new UpnoteDbError("searchNotes requires a non-empty `query`.");
  }
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 200));
  const includeTrashed = !!opts.includeTrashed;
  return withDb((db, schema) => {
    requireColumns(schema, ["id", "title", "summary", "updatedAt", "text"]);
    const live = notLiveClause(includeTrashed);
    const like = `%${opts.query}%`;
    const stmt = db.query<NoteSummary, [string, string, number]>(
      `SELECT id, title, summary, updatedAt
         FROM notes
        WHERE (title LIKE ? OR text LIKE ?) AND ${live}
        ORDER BY updatedAt DESC
        LIMIT ?`,
    );
    return stmt.all(like, like, limit);
  });
}

interface RawNotebookRow {
  id: string;
  title: string | null;
  parent: string | null;
  updatedAt: number | null;
  createdAt: number | null;
  deleted: number | null;
}

/**
 * List all notebooks (excluding deleted by default).
 */
export function listNotebooks(opts: { includeDeleted?: boolean } = {}): NotebookRecord[] {
  const includeDeleted = !!opts.includeDeleted;
  return withDb((db) => {
    const where = includeDeleted ? "1=1" : "(deleted IS NULL OR deleted = 0)";
    const rows = db
      .query<RawNotebookRow, []>(
        `SELECT id, title, parent, updatedAt, createdAt, deleted
           FROM notebooks
          WHERE ${where}
          ORDER BY title COLLATE NOCASE ASC`,
      )
      .all();
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      parent: r.parent,
      updatedAt: r.updatedAt,
      createdAt: r.createdAt,
      deleted: !!r.deleted,
    }));
  });
}

export interface ListNotesInNotebookOptions {
  notebookId: string;
  limit?: number;
  includeTrashed?: boolean;
}

/**
 * List notes in a notebook.
 *
 * The notebook → notes mapping is NOT in `notes.notebookLinks` (always empty
 * in real DBs). It lives in the `lists` table at id = "notebooks_<id>", whose
 * `content` is a JSON array of note IDs in display order.
 */
export function listNotesInNotebook(opts: ListNotesInNotebookOptions): NoteSummary[] {
  if (typeof opts.notebookId !== "string" || opts.notebookId.length === 0) {
    throw new UpnoteDbError("listNotesInNotebook requires `notebookId`.");
  }
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 500));
  const includeTrashed = !!opts.includeTrashed;
  return withDb((db, schema) => {
    requireColumns(schema, ["id", "title", "summary", "updatedAt"]);
    const listRow = db
      .query<{ content: string | null }, [string]>(
        "SELECT content FROM lists WHERE id = ? LIMIT 1",
      )
      .get(`notebooks_${opts.notebookId}`);
    const noteIds = listRow ? safeJsonArray(listRow.content) : [];
    if (noteIds.length === 0) return [];
    const live = notLiveClause(includeTrashed);
    // Use a dynamically-sized IN (?, ?, ...) — safe because the placeholders
    // are generated by us, not interpolated from user input.
    const placeholders = noteIds.map(() => "?").join(",");
    const stmt = db.query<NoteSummary, string[]>(
      `SELECT id, title, summary, updatedAt
         FROM notes
        WHERE id IN (${placeholders}) AND ${live}
        ORDER BY updatedAt DESC
        LIMIT ${limit}`,
    );
    return stmt.all(...noteIds);
  });
}
