#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { exec } from "child_process";
import { promisify } from "util";
import { getNote, listNotebooks, listNotes, searchNotes } from "./notes-db";

const execAsync = promisify(exec);

/**
 * Upnote MCP Server
 *
 * Provides tools to interact with Upnote using x-callback-url endpoints.
 * This allows AI assistants to create notes, open notebooks, search, and more.
 *
 * Read tools (list/search/get) query Upnote's local SQLite database read-only,
 * since the x-callback-url API cannot return note content.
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

function jsonResult(data: unknown) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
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
      {
        name: "upnote_list_notebooks",
        description: "List all notebooks with their IDs, parent notebook and number of notes. Reads Upnote's local database (read-only).",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      {
        name: "upnote_list_notes",
        description: "List notes, most recently updated first, optionally within one notebook. Returns ID, title, notebooks, dates and a short snippet. Reads Upnote's local database (read-only).",
        inputSchema: {
          type: "object",
          properties: {
            notebookId: {
              type: "string",
              description: "Only list notes in this notebook (ID from upnote_list_notebooks)",
            },
            includeTrashed: {
              type: "boolean",
              description: "Include notes in the trash",
              default: false,
            },
            limit: {
              type: "number",
              description: "Maximum number of notes to return (default 50, max 200)",
              default: 50,
            },
            offset: {
              type: "number",
              description: "Number of notes to skip, for paging",
              default: 0,
            },
          },
        },
      },
      {
        name: "upnote_search_notes",
        description: "Search note titles and content and return matching notes with a snippet around the match. Every word in the query must appear in the note (case-insensitive). Reads Upnote's local database (read-only). Use upnote_get_note to read a full note.",
        inputSchema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Words to search for",
            },
            notebookId: {
              type: "string",
              description: "Only search within this notebook",
            },
            includeTrashed: {
              type: "boolean",
              description: "Include notes in the trash",
              default: false,
            },
            limit: {
              type: "number",
              description: "Maximum number of results (default 20, max 200)",
              default: 20,
            },
          },
          required: ["query"],
        },
      },
      {
        name: "upnote_get_note",
        description: "Read the full content of a note by its ID. Reads Upnote's local database (read-only).",
        inputSchema: {
          type: "object",
          properties: {
            noteId: {
              type: "string",
              description: "The unique identifier of the note",
            },
            format: {
              type: "string",
              enum: ["text", "html"],
              description: "Return plain text (default) or the note's HTML",
              default: "text",
            },
          },
          required: ["noteId"],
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

      case "upnote_list_notebooks": {
        return jsonResult(listNotebooks());
      }

      case "upnote_list_notes": {
        return jsonResult(
          listNotes({
            notebookId: params.notebookId as string | undefined,
            includeTrashed: params.includeTrashed === true,
            limit: params.limit as number | undefined,
            offset: params.offset as number | undefined,
          })
        );
      }

      case "upnote_search_notes": {
        if (typeof params.query !== "string") {
          throw new Error("query is required");
        }
        return jsonResult(
          searchNotes({
            query: params.query,
            notebookId: params.notebookId as string | undefined,
            includeTrashed: params.includeTrashed === true,
            limit: params.limit as number | undefined,
          })
        );
      }

      case "upnote_get_note": {
        if (typeof params.noteId !== "string") {
          throw new Error("noteId is required");
        }
        const format = params.format === "html" ? "html" : "text";
        return jsonResult(getNote(params.noteId, format));
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    return {
      content: [
        {
          type: "text",
          text: `Error: ${error instanceof Error ? error.message : String(error)}`,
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
