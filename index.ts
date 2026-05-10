#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { exec } from "child_process";
import { promisify } from "util";
import {
  listNotebooks,
  listNotesInNotebook,
  readNote,
  searchNotes,
  UpnoteDbError,
} from "./sqlite.ts";

const execAsync = promisify(exec);

/**
 * Upnote MCP Server
 *
 * Provides tools to interact with Upnote using x-callback-url endpoints.
 * This allows AI assistants to create notes, open notebooks, search, and more.
 */

const server = new Server(
  {
    name: "upnote-mcp",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

/**
 * Helper function to execute x-callback-url commands
 */
async function executeUpnoteUrl(url: string): Promise<string> {
  try {
    // URL encode the entire URL to handle special characters
    const encodedUrl = url.replace(/ /g, "%20");

    // On macOS, use 'open' command to trigger the URL scheme
    await execAsync(`open "${encodedUrl}"`);

    return "Successfully executed Upnote command";
  } catch (error) {
    throw new Error(`Failed to execute Upnote command: ${error}`);
  }
}

/**
 * Helper to build URL with parameters
 */
function buildUrl(base: string, params: Record<string, any>): string {
  const url = new URL(base);
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.append(key, String(value));
    }
  });
  return url.toString();
}

// List available tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "upnote_create_note",
        description: "Create a new note in Upnote with optional title, content, and notebook assignment",
        inputSchema: {
          type: "object",
          properties: {
            title: {
              type: "string",
              description: "Title for the new note",
            },
            text: {
              type: "string",
              description: "Content of the note",
            },
            notebook: {
              type: "string",
              description: "Target notebook identifier (optional)",
            },
            markdown: {
              type: "boolean",
              description: "Whether to enable Markdown formatting (default: true)",
              default: true,
            },
            new_window: {
              type: "boolean",
              description: "Open note in new window",
              default: false,
            },
          },
        },
      },
      {
        name: "upnote_open_note",
        description: "Open an existing note by its ID",
        inputSchema: {
          type: "object",
          properties: {
            noteId: {
              type: "string",
              description: "The unique identifier of the note to open",
            },
            new_window: {
              type: "boolean",
              description: "Open note in new window",
              default: false,
            },
          },
          required: ["noteId"],
        },
      },
      {
        name: "upnote_create_notebook",
        description: "Create a new notebook in Upnote",
        inputSchema: {
          type: "object",
          properties: {
            title: {
              type: "string",
              description: "Name for the new notebook",
            },
          },
          required: ["title"],
        },
      },
      {
        name: "upnote_open_notebook",
        description: "View all notes in a specific notebook",
        inputSchema: {
          type: "object",
          properties: {
            notebookId: {
              type: "string",
              description: "Identifier of the notebook to display",
            },
          },
          required: ["notebookId"],
        },
      },
      {
        name: "upnote_view_tag",
        description: "View all notes with a specific tag",
        inputSchema: {
          type: "object",
          properties: {
            tag: {
              type: "string",
              description: "Tag name to filter notes",
            },
          },
          required: ["tag"],
        },
      },
      {
        name: "upnote_open_filter",
        description: "View notes using a custom filter",
        inputSchema: {
          type: "object",
          properties: {
            filterId: {
              type: "string",
              description: "Custom filter identifier",
            },
          },
          required: ["filterId"],
        },
      },
      {
        name: "upnote_view",
        description: "Dynamic view command for various Upnote sections (all notes, quick access, templates, trash, etc.)",
        inputSchema: {
          type: "object",
          properties: {
            mode: {
              type: "string",
              enum: [
                "all_notes",
                "quick_access",
                "templates",
                "trash",
                "notebooks",
                "tags",
                "filters",
                "all_notebooks",
                "all_tags",
              ],
              description: "View type to display",
            },
            noteId: {
              type: "string",
              description: "Opens specific note in editor",
            },
            notebookId: {
              type: "string",
              description: "Required when mode is 'notebooks'",
            },
            tagId: {
              type: "string",
              description: "Required when mode is 'tags'",
            },
            filterId: {
              type: "string",
              description: "Required when mode is 'filters'",
            },
            spaceId: {
              type: "string",
              description: "Space identifier (defaults to current space)",
            },
          },
        },
      },
      {
        name: "upnote_search",
        description: "Search for notes in Upnote",
        inputSchema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Search query string",
            },
            spaceId: {
              type: "string",
              description: "Space identifier to search within (optional)",
            },
          },
          required: ["query"],
        },
      },
      // ----- Read tools (SQLite-backed, read-only) ----------------------
      {
        name: "upnote_read_note",
        description:
          "Read a note's full contents (title, text, html, metadata) from the local Upnote SQLite DB. Provide either noteId or title. Read-only — does not modify the DB.",
        inputSchema: {
          type: "object",
          properties: {
            noteId: {
              type: "string",
              description: "The note's unique identifier (preferred)",
            },
            title: {
              type: "string",
              description:
                "Exact title (case-insensitive). If multiple notes match, returns the most recently updated.",
            },
            includeTrashed: {
              type: "boolean",
              description:
                "Include trashed/deleted notes in the search (default: false)",
              default: false,
            },
          },
        },
      },
      {
        name: "upnote_search_notes",
        description:
          "Substring search across note titles AND bodies in the local Upnote SQLite DB. Returns lightweight summaries (id, title, summary, updatedAt). Read-only counterpart to upnote_search (which only opens the UI).",
        inputSchema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Substring to match against title or body",
            },
            limit: {
              type: "number",
              description: "Max results to return (default 20, max 200)",
              default: 20,
            },
            includeTrashed: {
              type: "boolean",
              description:
                "Include trashed/deleted notes in results (default: false)",
              default: false,
            },
          },
          required: ["query"],
        },
      },
      {
        name: "upnote_list_notebooks",
        description:
          "List all notebooks (id, title, parent, timestamps) from the local Upnote SQLite DB. Read-only.",
        inputSchema: {
          type: "object",
          properties: {
            includeDeleted: {
              type: "boolean",
              description: "Include soft-deleted notebooks (default: false)",
              default: false,
            },
          },
        },
      },
      {
        name: "upnote_list_notes_in_notebook",
        description:
          "List notes in a specific notebook (id, title, summary, updatedAt). Read-only.",
        inputSchema: {
          type: "object",
          properties: {
            notebookId: {
              type: "string",
              description: "The notebook's unique identifier",
            },
            limit: {
              type: "number",
              description: "Max results to return (default 50, max 500)",
              default: 50,
            },
            includeTrashed: {
              type: "boolean",
              description:
                "Include trashed/deleted notes in results (default: false)",
              default: false,
            },
          },
          required: ["notebookId"],
        },
      },
    ],
  };
});

// Handle tool execution
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  try {
    // Ensure args is defined
    const params = args || {};

    switch (name) {
      case "upnote_create_note": {
        const url = buildUrl("upnote://x-callback-url/note/new", params);
        const result = await executeUpnoteUrl(url);
        return {
          content: [
            {
              type: "text",
              text: `${result}. Note created with parameters: ${JSON.stringify(params)}`,
            },
          ],
        };
      }

      case "upnote_open_note": {
        const url = buildUrl("upnote://x-callback-url/openNote", params);
        const result = await executeUpnoteUrl(url);
        return {
          content: [
            {
              type: "text",
              text: `${result}. Opened note: ${params.noteId}`,
            },
          ],
        };
      }

      case "upnote_create_notebook": {
        const url = buildUrl("upnote://x-callback-url/notebook/new", params);
        const result = await executeUpnoteUrl(url);
        return {
          content: [
            {
              type: "text",
              text: `${result}. Notebook created: ${params.title}`,
            },
          ],
        };
      }

      case "upnote_open_notebook": {
        const url = buildUrl("upnote://x-callback-url/openNotebook", params);
        const result = await executeUpnoteUrl(url);
        return {
          content: [
            {
              type: "text",
              text: `${result}. Opened notebook: ${params.notebookId}`,
            },
          ],
        };
      }

      case "upnote_view_tag": {
        const url = buildUrl("upnote://x-callback-url/tag/view", params);
        const result = await executeUpnoteUrl(url);
        return {
          content: [
            {
              type: "text",
              text: `${result}. Viewing notes with tag: ${params.tag}`,
            },
          ],
        };
      }

      case "upnote_open_filter": {
        const url = buildUrl("upnote://x-callback-url/openFilter", params);
        const result = await executeUpnoteUrl(url);
        return {
          content: [
            {
              type: "text",
              text: `${result}. Opened filter: ${params.filterId}`,
            },
          ],
        };
      }

      case "upnote_view": {
        const url = buildUrl("upnote://x-callback-url/view", params);
        const result = await executeUpnoteUrl(url);
        return {
          content: [
            {
              type: "text",
              text: `${result}. View command executed with mode: ${params.mode || "default"}`,
            },
          ],
        };
      }

      case "upnote_search": {
        const searchParams: Record<string, any> = {
          action: "search",
          query: params.query,
        };
        if (params.spaceId) {
          searchParams.spaceId = params.spaceId;
        }
        const url = buildUrl("upnote://x-callback-url/view", searchParams);
        const result = await executeUpnoteUrl(url);
        return {
          content: [
            {
              type: "text",
              text: `${result}. Search executed for: "${params.query}"`,
            },
          ],
        };
      }

      // ----- Read tools (SQLite-backed) -----------------------------
      case "upnote_read_note": {
        const note = readNote({
          noteId: typeof params.noteId === "string" ? params.noteId : undefined,
          title: typeof params.title === "string" ? params.title : undefined,
          includeTrashed: !!params.includeTrashed,
        });
        if (note === null) {
          return {
            content: [
              {
                type: "text",
                text: `No note found for ${JSON.stringify({
                  noteId: params.noteId,
                  title: params.title,
                })}`,
              },
            ],
          };
        }
        return {
          content: [
            { type: "text", text: JSON.stringify(note, null, 2) },
          ],
        };
      }

      case "upnote_search_notes": {
        if (typeof params.query !== "string") {
          throw new Error("`query` (string) is required");
        }
        const results = searchNotes({
          query: params.query,
          limit: typeof params.limit === "number" ? params.limit : undefined,
          includeTrashed: !!params.includeTrashed,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ count: results.length, results }, null, 2),
            },
          ],
        };
      }

      case "upnote_list_notebooks": {
        const notebooks = listNotebooks({
          includeDeleted: !!params.includeDeleted,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { count: notebooks.length, notebooks },
                null,
                2,
              ),
            },
          ],
        };
      }

      case "upnote_list_notes_in_notebook": {
        if (typeof params.notebookId !== "string") {
          throw new Error("`notebookId` (string) is required");
        }
        const results = listNotesInNotebook({
          notebookId: params.notebookId,
          limit: typeof params.limit === "number" ? params.limit : undefined,
          includeTrashed: !!params.includeTrashed,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { count: results.length, notes: results },
                null,
                2,
              ),
            },
          ],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    const isDbError = error instanceof UpnoteDbError;
    const prefix = isDbError ? "Upnote DB error" : "Error";
    return {
      content: [
        {
          type: "text",
          text: `${prefix}: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
});

// Start the server
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Upnote MCP Server running on stdio");
}

main().catch((error) => {
  console.error("Fatal error in main():", error);
  process.exit(1);
});
