/**
 * pi-search-tool — Web search and content fetch extension for pi
 *
 * Provides two tools:
 * - search: Search using SearXNG by default, or Brave when configured
 * - fetch: Fetch and extract content from a URL using `search-headless fetch`
 *
 * Both tools run synchronously and return markdown-formatted results.
 */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const execFileAsync = promisify(execFile);

// ── Constants ──────────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 65000; // CLI's 60-second budget plus time to report it.
const MAX_TIMEOUT_MS = 120000; // 2 minutes

// ── Types (matching search-headless JSON structure) ────────────────────

type CommandStatus = "ok" | "partial" | "blocked" | "timeout" | "error";
type SearchEngine = "brave" | "searxng";
type FetchMethod = "http" | "browser";

interface ToolError {
  code: string;
  message: string;
  recoverable: boolean;
  details?: Record<string, unknown>;
}

interface FetchedContent {
  url: string;
  status: CommandStatus;
  title?: string;
  siteName?: string;
  byline?: string;
  publishedTime?: string;
  excerpt?: string;
  text?: string;
  method?: FetchMethod;
  truncated?: boolean;
  textLength?: number;
  errors: ToolError[];
}

interface SearchResult {
  rank: number;
  title: string;
  url: string;
  displayUrl?: string;
  snippet?: string;
  fetched?: FetchedContent;
}

interface SearchResponse {
  query: string;
  engine: SearchEngine;
  status: CommandStatus;
  results: SearchResult[];
  errors: ToolError[];
}

// Extension-specific details for UI rendering
interface SearchDetails {
  query: string;
  limit: number;
  engine: SearchEngine;
  status: CommandStatus;
  resultCount: number;
  resultTitles?: string[];
  hasErrors: boolean;
  errors: ToolError[];
}

interface FetchDetails {
  url: string;
  maxChars: number;
  status: CommandStatus;
  title?: string;
  siteName?: string;
  byline?: string;
  publishedTime?: string;
  textLength?: number;
  truncated?: boolean;
  method?: FetchMethod;
  hasErrors: boolean;
  errors: ToolError[];
}

// ── Helper Functions ──────────────────────────────────────────────────

/** Only user settings may choose where authentication credentials are sent.
 * Project settings cannot override the endpoint. Reloaded on each search.
 */
function searchSettings(): { engine: SearchEngine; url?: string } {
  let settings: any;
  try {
    settings = JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf-8"));
  } catch (error: any) {
    if (error.code !== "ENOENT") throw new Error("Cannot read Pi settings.json. Check its permissions and JSON syntax.");
    settings = {};
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("Pi settings.json must contain a JSON object.");
  }
  const config = settings.searchTool ?? {};
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("searchTool in Pi settings.json must be an object.");
  }
  const engine = config.engine ?? "searxng";
  if (engine !== "brave" && engine !== "searxng") {
    throw new Error("searchTool.engine must be searxng or brave.");
  }
  if (engine === "brave") return { engine };
  const value = config.searxngUrl ?? process.env.SEARXNG_URL;
  const invalid = () => new Error("Set searchTool.searxngUrl in user Pi settings.json to your SearXNG HTTPS base URL, without credentials, query parameters, or fragments.");
  if (typeof value !== "string" || !value.trim()) throw invalid();
  let url: URL;
  try { url = new URL(value); } catch { throw invalid(); }
  const testHttp = process.env.SEARCH_HEADLESS_ALLOW_PRIVATE_URLS_FOR_TESTS === "1"
    && url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !testHttp) || url.username || url.password || url.search || url.hash) throw invalid();
  return { engine, url: url.href };
}

/**
 * Resolve the path to the search-headless binary.
 *
 * search-headless is one executable with `search` and `fetch` subcommands; it
 * used to install two separate commands, `search-web` and `fetch-content`.
 */
async function remoteRequest(tool: "search" | "fetch", params: object, signal?: AbortSignal): Promise<string> {
  const base = new URL(process.env.SEARCH_HEADLESS_API_URL!);
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new Error("SEARCH_HEADLESS_API_URL must be an HTTPS base URL without credentials, query, or fragment.");
  }
  const token = process.env.SEARCH_HEADLESS_API_TOKEN;
  if (!token) throw new Error("Set SEARCH_HEADLESS_API_TOKEN to use the remote service.");
  base.pathname = `${base.pathname.replace(/\/$/, "")}/v1/${tool}`;
  const timeout = AbortSignal.timeout(DEFAULT_TIMEOUT_MS);
  const response = await fetch(base, { method: "POST", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(params) });
  if (!response.ok) throw new Error(`Search service returned HTTP ${response.status}`);
  return response.text();
}

async function resolveSearchHeadless(): Promise<string> {
  try {
    const { stdout } = await execFileAsync("which", ["search-headless"]);
    return stdout.trim();
  } catch {
    throw new Error(
      "Command 'search-headless' not found. Install it and add it to PATH: " +
      "https://github.com/jandrikus/search-headless#install-on-a-machine"
    );
  }
}

/**
 * Run search-headless with an argument vector and return stdout.
 *
 * No shell is involved: the query and the URL come from the model, and a shell
 * would run whatever `$(...)` or backticks they happened to contain.
 *
 * A non-zero exit is not on its own a failure to report. search-headless exits
 * 1 for `blocked`, `timeout` and `error` and still prints the whole structured
 * result, so anything on stdout is handed back for the caller to parse; the
 * status inside it says what went wrong. Only an exit that produced nothing to
 * parse - bad arguments, a missing binary - throws.
 */
async function runSearchHeadless(
  bin: string,
  args: string[],
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  const clampedTimeout = Math.min(timeoutMs, MAX_TIMEOUT_MS);

  try {
    return await execFileAsync(bin, args, {
      timeout: clampedTimeout,
      maxBuffer: 10 * 1024 * 1024, // 10MB buffer
      encoding: "utf-8",
    });
  } catch (error: any) {
    // Covers both a reported failure and a timeout that produced partial output.
    if (error.stdout) {
      return { stdout: error.stdout, stderr: error.stderr || "" };
    }
    throw new Error(
      `Command failed: ${error.message}\n` +
      (error.stderr ? `stderr: ${error.stderr}` : "")
    );
  }
}

// ── JSON to Markdown Conversion ──────────────────────────────────────

/**
 * Convert SearchResponse JSON to markdown (similar to `search --format markdown`)
 */
function searchResponseToMarkdown(response: SearchResponse): string {
  const lines: string[] = [`# Search results for \`${response.query}\``, ""];
  if (response.status === "ok" && response.results.length === 0) {
    lines.push(`${response.engine === "searxng" ? "SearXNG" : "Brave"} reported no matching results.`, "");
  }
  
  for (const result of response.results) {
    lines.push(`${result.rank}. [${result.title}](${result.url})`);
    if (result.displayUrl) lines.push(`   - URL: ${result.displayUrl}`);
    if (result.snippet) lines.push(`   - Snippet: ${result.snippet}`);
    if (result.fetched?.text) {
      lines.push("", "   ## Fetched content", "");
      // Indent fetched content
      const indented = result.fetched.text.split("\n").map(l => `   ${l}`).join("\n");
      lines.push(indented);
    }
    lines.push("");
  }
  
  if (response.errors.length > 0) {
    lines.push(response.status === "partial" ? "## Warnings" : "## Errors", "");
    for (const error of response.errors) {
      lines.push(`- ${error.code}: ${error.message}`);
      if (error.details?.pageUrl) lines.push(`  Page: ${error.details.pageUrl}`);
      if (error.details?.webSnippetCount !== undefined) {
        lines.push(`  Result containers: ${error.details.webSnippetCount}; result links: ${error.details.resultLinkCount}`);
      }
    }
  }
  
  return lines.join("\n").trim() + "\n";
}

/**
 * Convert FetchedContent JSON to markdown (similar to `fetch --format markdown`)
 */
function fetchedContentToMarkdown(content: FetchedContent): string {
  const lines: string[] = [];
  
  // Title
  if (content.title) {
    lines.push(`# ${content.title}`);
  } else {
    lines.push(`# ${content.url}`);
  }
  lines.push("");
  
  // URL
  lines.push(`URL: ${content.url}`);
  lines.push("");
  
  // Excerpt
  if (content.excerpt) {
    lines.push(`> ${content.excerpt}`);
    lines.push("");
  }
  
  // Content
  if (content.text) {
    lines.push(content.text);
    lines.push("");
  }
  
  // Errors
  if (content.errors.length > 0) {
    lines.push("## Errors", "");
    for (const error of content.errors) {
      lines.push(`- ${error.code}: ${error.message}`);
    }
  }
  
  return lines.join("\n").trim() + "\n";
}

/**
 * Whether a status carries something the model can use.
 *
 * Mirrors the CLI's exit codes: `ok` and `partial` exit 0, everything else
 * exits 1.
 */
function isUsable(status: CommandStatus): boolean {
  return status === "ok" || status === "partial";
}

/**
 * Format file size in human-readable format
 */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} chars`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}k chars`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}M chars`;
}

// ── Extension Registration ─────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  // Register the search tool
  pi.registerTool({
    name: "search",
    label: "Search",
    description:
      "Search the internet using one or more query terms. Returns titles, URLs, and snippets. " +
      "Use for initial discovery before fetching full content. Reads one results page unless paginate is true.",
    promptSnippet: "Search the internet with one or more query terms",
    promptGuidelines: [
      "Use search to find relevant web pages before fetching their content.",
      "Provide clear, specific search terms for better results.",
      "Results include titles, URLs, and snippets. Use fetch to read full content.",
      "Search uses SearXNG by default, or Brave if configured in user Pi settings. There is no automatic fallback between them.",
      "Bot challenges are reported, never solved.",
      "Set paginate to true only when you need results beyond the first page.",
      "Brave searches share a cooldown after a challenge. Do not retry until the reported wait has elapsed.",
    ],
    parameters: Type.Object({
      query: Type.String({
        description:
          "The search query. Can be a question, keywords, or phrase. " +
          "Examples: 'best practices for REST API design', 'TypeScript generics tutorial'",
      }),
      limit: Type.Optional(
        Type.Integer({
          description: "Maximum number of results to return (default: 10, max: 20). Does not enable pagination.",
          minimum: 1,
          maximum: 20,
        }),
      ),
      paginate: Type.Optional(Type.Boolean({
        description: "Follow additional result pages until the limit is reached (default: false). Sends extra requests.",
      })),
    }),
    async execute(toolCallId: string, params: { query: string; limit?: number; paginate?: boolean }, signal: any, onUpdate: any, ctx: any) {
      const { query, limit = 10, paginate = false } = params;
      const limitArg = Math.min(Math.max(1, Math.floor(limit)), 20);
      let engine: SearchEngine = "searxng";

      try {
        let stdout: string;
        if (process.env.SEARCH_HEADLESS_API_URL) {
          stdout = await remoteRequest("search", { query, limit: limitArg, paginate }, signal);
        } else {
        const settings = searchSettings();
        engine = settings.engine;
        const bin = await resolveSearchHeadless();

        // `--` keeps a query that starts with a dash from being read as a flag.
        ({ stdout } = await runSearchHeadless(bin, [
          "search",
          "--engine",
          engine,
          ...(settings.url ? ["--searxng-url", settings.url] : []),
          "--limit",
          String(limitArg),
          ...(paginate ? ["--paginate"] : []),
          "--format",
          "json",
          "--",
          query,
        ]));
        }

        // Parse JSON response
        let response: SearchResponse;
        try {
          response = JSON.parse(stdout);
        } catch (parseError: any) {
          throw new Error(`Failed to parse search response: ${parseError.message}`);
        }

        // Convert to markdown for LLM display
        const markdown = searchResponseToMarkdown(response);

        // Extract structured details for UI
        const details: SearchDetails = {
          query: response.query,
          limit: limitArg,
          engine: response.engine,
          status: response.status,
          resultCount: response.results.length,
          resultTitles: response.results.map(result => result.title),
          hasErrors: response.errors.length > 0,
          errors: response.errors,
        };

        return {
          content: [
            {
              type: "text" as const,
              text: markdown || "No results found.",
            },
          ],
          details,
          // `partial` still carries usable results; blocked, timeout and error
          // do not, and the model should treat them as a failed call.
          isError: !isUsable(response.status),
        };
      } catch (error: any) {
        const details: SearchDetails = {
          query,
          limit: limitArg,
          engine,
          status: "error",
          resultCount: 0,
          hasErrors: true,
          errors: [{ code: "execution_error", message: error.message, recoverable: false }],
        };

        return {
          content: [
            {
              type: "text" as const,
              text: `Search failed: ${error.message}`,
            },
          ],
          details,
          isError: true,
        };
      }
    },
    renderCall(args: { query: string; limit?: number }, theme: any, context: any) {
      const queryPreview = args.query.length > 60 ? args.query.slice(0, 60) + "..." : args.query;
      let text = `${theme.fg("accent", "🔍")} ${theme.fg("toolTitle", theme.bold("search"))} — ${theme.fg("text", queryPreview)}`;
      if (context.executionStarted && !context.argsComplete) {
        text += `\n${theme.fg("dim", "  Searching...")}`;
      }
      return new Text(text, 0, 0);
    },
    renderResult(result: any, options: { expanded: boolean; isPartial: boolean }, theme: any, context: any) {
      const details = result.details as SearchDetails | undefined;
      if (options.isPartial && !details) return new Text(theme.fg("dim", "Searching..."), 0, 0);

      const isError = details ? !isUsable(details.status) : Boolean(result.isError);
      const warningCount = !isError ? details?.errors?.length ?? 0 : 0;
      let text = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
      if (details?.engine) text += ` ${theme.fg("accent", `[${details.engine}]`)}`;
      if (details && (!isError || details.resultCount > 0)) {
        text += ` ${theme.fg("dim", `${details.resultCount} ${details.resultCount === 1 ? "result" : "results"}`)}`;
      }
      if (warningCount > 0) {
        text += ` · ${theme.fg("warning", `${warningCount} ${warningCount === 1 ? "warning" : "warnings"}`)}`;
      } else if (details?.status === "partial") {
        text += ` · ${theme.fg("warning", "partial")}`;
      }
      if (isError) {
        const message = details?.errors?.[0]?.message ?? result.content?.[0]?.text;
        if (message) text += `\n${theme.fg("error", message)}`;
      }

      if (options.expanded && result.content?.[0]?.text) {
        const container = new Box(1, 1, (t: string) => theme.bg("customMessageBg", t));
        container.addChild(new Text(text, 0, 0));
        container.addChild(new Spacer(1));
        container.addChild(new Markdown(result.content[0].text, 0, 0, getMarkdownTheme()));
        return container;
      }

      // Older session entries have no resultTitles. Recover their link titles
      // rather than showing the query and warning text again.
      const titles: string[] = details?.resultTitles ?? Array.from(
        (result.content?.[0]?.text ?? "").matchAll(/^\d+\. \[(.*)\]\(/gm),
        (match: RegExpMatchArray) => match[1],
      );
      for (const title of titles.slice(0, 3)) {
        const plain = stripVTControlCharacters(title).replace(/\s+/g, " ").trim();
        text += `\n  ${theme.fg("dim", plain)}`;
      }
      const remaining = (details?.resultCount ?? titles.length) - Math.min(titles.length, 3);
      if (remaining > 0) text += `\n  ${theme.fg("muted", `... ${remaining} more results`)}`;
      return new Text(text, 0, 0);
    },
  });

  // Register the fetch tool
  pi.registerTool({
    name: "fetch",
    label: "Fetch",
    description:
      "Fetch the full content of a URL. Tries HTTP + Readability first and falls " +
      "back to a real browser render for pages written by script. " +
      "Use after search to read primary sources in depth.",
    promptSnippet: "Fetch full content of a URL",
    promptGuidelines: [
      "Use fetch to read the full content of URLs found via search.",
      "Extracts clean, readable content from web pages.",
      "Handles JavaScript-rendered pages automatically.",
      "Returns markdown-formatted content for easy reading.",
    ],
    parameters: Type.Object({
      url: Type.String({
        description:
          "The URL to fetch. Must be a valid HTTP/HTTPS URL. " +
          "Example: 'https://example.com/article'",
      }),
      maxChars: Type.Optional(
        Type.Number({
          description: "Maximum characters to return (default: 50000)",
          minimum: 1000,
          maximum: 200000,
        }),
      ),
    }),
    async execute(toolCallId: string, params: { url: string; maxChars?: number }, signal: any, onUpdate: any, ctx: any) {
      const { url, maxChars = 50000 } = params;
      const maxCharsArg = Math.min(Math.max(1000, maxChars), 200000);

      // Validate URL format
      try {
        new URL(url);
      } catch {
        const details: FetchDetails = {
          url,
          maxChars: maxCharsArg,
          status: "error",
          hasErrors: true,
          errors: [{ code: "invalid_url", message: "Invalid URL format", recoverable: false }],
        };

        return {
          content: [
            {
              type: "text" as const,
              text: `Invalid URL: ${url}. Please provide a valid HTTP/HTTPS URL.`,
            },
          ],
          details,
          isError: true,
        };
      }

      try {
        const stdout = process.env.SEARCH_HEADLESS_API_URL
          ? await remoteRequest("fetch", { url, maxChars: maxCharsArg }, signal)
          : (await runSearchHeadless(await resolveSearchHeadless(), [
          "fetch",
          "--max-chars",
          String(maxCharsArg),
          "--format",
          "json",
          "--",
          url,
        ])).stdout;

        // Parse JSON response
        let response: FetchedContent;
        try {
          response = JSON.parse(stdout);
        } catch (parseError: any) {
          throw new Error(`Failed to parse fetch response: ${parseError.message}`);
        }

        // Convert to markdown for LLM display
        const markdown = fetchedContentToMarkdown(response);

        // Extract structured details for UI
        const details: FetchDetails = {
          url: response.url,
          maxChars: maxCharsArg,
          status: response.status,
          title: response.title,
          siteName: response.siteName,
          byline: response.byline,
          publishedTime: response.publishedTime,
          textLength: response.textLength || response.text?.length,
          truncated: response.truncated,
          method: response.method,
          hasErrors: response.errors.length > 0,
          errors: response.errors,
        };

        return {
          content: [
            {
              type: "text" as const,
              text: markdown || "No content extracted.",
            },
          ],
          details,
          isError: !isUsable(response.status),
        };
      } catch (error: any) {
        const details: FetchDetails = {
          url,
          maxChars: maxCharsArg,
          status: "error",
          hasErrors: true,
          errors: [{ code: "execution_error", message: error.message, recoverable: false }],
        };

        return {
          content: [
            {
              type: "text" as const,
              text: `Fetch failed: ${error.message}`,
            },
          ],
          details,
          isError: true,
        };
      }
    },
    renderCall(args: { url: string; maxChars?: number }, theme: any, context: any) {
      const urlPreview = args.url.length > 60 ? args.url.slice(0, 60) + "..." : args.url;
      let text = `${theme.fg("accent", "📄")} ${theme.fg("toolTitle", theme.bold("fetch"))} — ${theme.fg("text", urlPreview)}`;
      if (context.executionStarted && !context.argsComplete) {
        text += `\n${theme.fg("dim", "  Fetching...")}`;
      }
      return new Text(text, 0, 0);
    },
    renderResult(result: any, options: { expanded: boolean; isPartial: boolean }, theme: any, context: any) {
      const details = result.details as FetchDetails | undefined;
      const mdTheme = getMarkdownTheme();
      const isError = details?.status === "error" || details?.hasErrors;
      const icon = isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
      
      // Only show status/result, not the URL (renderCall already shows it)
      let text = `${icon}`;
      if (details?.title) {
        text += ` — ${theme.fg("accent", details.title)}`;
      }
      if (details?.textLength) {
        text += ` — ${theme.fg("dim", formatSize(details.textLength))}`;
      }
      if (details?.truncated) {
        text += ` ${theme.fg("warning", "[truncated]")}`;
      }
      if (details?.method) {
        text += ` ${theme.fg("dim", `(${details.method})`)}`;
      }

      // Show errors on new line if any
      if (isError && details?.errors?.length) {
        const errorMsg = details.errors[0].message;
        text += `\n${theme.fg("error", errorMsg)}`;
      }

      // Show metadata on new line in collapsed view
      if (!options.expanded && details?.siteName) {
        const meta: string[] = [];
        if (details.siteName) meta.push(details.siteName);
        if (details.byline) meta.push(details.byline);
        if (details.publishedTime) meta.push(details.publishedTime);
        if (meta.length > 0) {
          text += `\n${theme.fg("dim", meta.join(" • "))}`;
        }
      }

      if (options.expanded && result.content?.[0]?.text) {
        const container = new Box(1, 1, (t: string) => theme.bg("customMessageBg", t));
        container.addChild(new Text(text, 0, 0));
        container.addChild(new Spacer(1));
        container.addChild(new Markdown(result.content[0].text, 0, 0, mdTheme));
        return container;
      }

      // Collapsed: show first few lines of content (no extra Box wrapper)
      if (result.content?.[0]?.text && !isError) {
        const lines = result.content[0].text.split("\n");
        const preview = lines.slice(0, 8).join("\n");
        text += `\n${theme.fg("dim", preview)}`;
        if (lines.length > 8) {
          text += `\n${theme.fg("muted", `... (${lines.length - 8} more lines)`)}`;
        }
      }

      return new Text(text, 0, 0);
    },
  });
}
