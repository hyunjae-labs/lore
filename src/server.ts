import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v3";
import { getDb } from "./db/index.js";
import { fillCjkIndex } from "./db/cjk.js";
import { CONFIG } from "./config.js";
import { embedInOwnProcess } from "./embedder/index.js";
import { handleSearch } from "./tools/search.js";
import { handleGetContext } from "./tools/get-context.js";
import { handleIndex } from "./tools/index-tool.js";
import { handleListSessions } from "./tools/list-sessions.js";
import { handleStatus } from "./tools/status.js";
import { handleManageProjects } from "./tools/manage-projects.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ToolResult = any;

export async function startServer(version: string = "0.0.0"): Promise<void> {
  embedInOwnProcess();
  const db = getDb(CONFIG.dbPath);

  const server = new McpServer({
    name: "lore",
    version,
  });

  // search tool
  server.tool(
    "search",
    "Search through past Claude Code, OpenAI Codex CLI and Google Antigravity CLI (agy) conversations across all projects, by the words in them and by meaning. Use when the user asks about previous discussions, past decisions, or anything from a prior conversation. Each result shows the part of the passage that fits; get_context has all of it.",
    {
      query: z.string().describe("What to find, close to the user's own words, complete in itself."),
      other_queries: z.array(z.string()).max(7).optional().describe("The same question in 3 to 5 other wordings: the words that must have stood in the conversation (names of files, tools and errors, word stems), synonyms, English and the user's language. All are searched at once and merged into one list."),
      project: z.string().optional().describe("Folder path of a project (e.g., '/Users/me/my-app'), its dir_name, or a part of either."),
      session: z.string().optional().describe("session_id of one conversation, as list_sessions and search results show it."),
      branch: z.string().optional(),
      after: z.string().optional().describe("Date (2026-01-31, from midnight UTC) or time with its zone (2026-01-31T09:00:00+09:00)."),
      before: z.string().optional().describe("Same format as after. A date alone does not include that day."),
      limit: z.number().int().positive().optional(),
    },
    async (args): Promise<ToolResult> => {
      return handleSearch(db, {
        query: args.query,
        other_queries: args.other_queries,
        project: args.project,
        session: args.session,
        branch: args.branch,
        after: args.after,
        before: args.before,
        limit: args.limit,
      });
    }
  );

  // get_context tool
  server.tool(
    "get_context",
    "Open a search result: the whole passage, and what was said before and after it. Use ONLY after calling search, when its excerpt or the course of the conversation matters.",
    {
      chunk_id: z.number().int().positive(),
      direction: z.enum(["before", "after", "both"]).optional(),
      count: z.number().int().nonnegative().optional().describe("Passages on each side, 1 by default, at most 10. 0: only the passage itself."),
    },
    async (args): Promise<ToolResult> => {
      return handleGetContext(db, {
        chunk_id: args.chunk_id,
        direction: args.direction,
        count: args.count,
      });
    }
  );

  server.tool(
    "index",
    "Index Claude Code, Codex and Antigravity (agy) sessions for search. No params = index all non-excluded projects. Pass 'project' to index a specific project (even if excluded).",
    {
      mode: z.enum(["rebuild", "cancel"]).optional().describe("rebuild: read every transcript on disk again and replace those conversations; conversations whose transcript is gone are kept. cancel: stop running index."),
      project: z.string().optional().describe("dir_name of a project, as manage_projects lists it. A folder path (e.g., '/Users/me/my-app') reaches at most its Claude Code project."),
    },
    async (args): Promise<ToolResult> => {
      return handleIndex(db, {
        mode: args.mode,
        project: args.project,
      });
    }
  );

  // list_sessions tool
  server.tool(
    "list_sessions",
    "List all indexed Claude Code, Codex and Antigravity (agy) sessions. Use when the user wants to browse conversation history or find sessions by project/date.",
    {
      project: z.string().optional().describe("Folder path of a project (e.g., '/Users/me/my-app'), its dir_name, or a part of either."),
      limit: z.number().int().positive().optional(),
      sort: z.enum(["recent", "oldest"]).optional(),
    },
    async (args): Promise<ToolResult> => {
      return handleListSessions(db, {
        project: args.project,
        limit: args.limit,
        sort: args.sort,
      });
    }
  );

  // manage_projects tool
  server.tool(
    "manage_projects",
    "Manage which projects are indexed. All projects are indexed by default (opt-out model). Use 'list' to see all projects and their status. Use 'exclude' to stop indexing a project and delete its conversations from the index; those whose transcript is gone cannot be indexed again. Use 'include' to undo an exclusion.",
    {
      action: z.enum(["exclude", "include", "list"]),
      projects: z.array(z.string()).optional().describe("dir_names, as 'list' shows them. A folder path (e.g., '/Users/me/my-app') reaches at most its Claude Code project, not the codex- and agy- ones. Supports batch."),
    },
    async (args): Promise<ToolResult> => {
      return handleManageProjects(db, {
        action: args.action,
        projects: args.projects,
      });
    }
  );

  // status tool
  server.tool(
    "status",
    "Check the health and progress of lore indexing. Shows indexing status, session counts, DB size. Use this to monitor indexing progress after calling index. 'never_run' only means that this server has not started a run: db.total_sessions says how much is indexed.",
    {},
    async (): Promise<ToolResult> => {
      return handleStatus(db);
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);

  // After an update there is a new index to fill, once. Searches are answered meanwhile.
  void fillCjkIndex(db);
}
