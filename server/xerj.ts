import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { CLAUDE_PROJECTS_DIR, SESSIONS_DIR } from "./paths";
import { canonicalModel, readNewLinesStream, readSessionMeta } from "./journals";
import { computeModelImpacts } from "./ecologits";
import type { EcoSettings } from "./settings";

// XERJ search usage, measured from the session journals and estimated at
// report time. The ledger stores raw per-call measurements only, so the
// constants below can be re-tuned later and all history re-derives — the same
// design the plugin uses for impacts.

/** One measured XERJ search call, one line in xerj.jsonl. */
export interface XerjCall {
  /** action_id (Vibe) or tool_use id (Claude); with "#n" for multi-search commands. */
  id: string;
  ts: number;
  /** Canonical model of the session that ran the search. */
  model: string;
  /** True for backfilled history, which has no daily split. */
  history: boolean;
  source: "vibe" | "claude";
  via: "cli" | "mcp";
  /** Tokens the search returned to the agent (chars / 4). */
  returnedTokens: number;
  /** Cited files in the result. Zero means the search was no help. */
  hits: number;
  /** Tokens of cited files the agent opened right after (chars / 4). */
  followupTokens: number;
  /** How many of those follow-up opens matched a cited file. */
  followReads: number;
  rerank: boolean;
}

/** An MCP search intent whose result has not been read yet. */
export interface PendingIntent {
  tool: string;
  via: "cli" | "mcp";
  rerank: boolean;
  /** Claude only: the model of the assistant line that made the call. */
  model?: string;
  /** Claude CLI only: searches inside one bash command. */
  searches?: number;
}

/** A follow-up window waiting for the tool results after a search, as stored
 * in xerj-state.json so a window open at the end of a scan pass continues in
 * the next pass instead of being emitted with a partial follow-up. */
export interface StoredWindow {
  cited: string[];
  /** Tool results still watched. */
  left: number;
  followupTokens: number;
  followReads: number;
  openedAt: number;
  /** One base per search (a command with two searches has two). */
  bases: Array<Omit<XerjCall, "followupTokens" | "followReads">>;
}

export interface XerjState {
  offsets: Record<string, number>;
  pending: Record<string, PendingIntent>;
  windows: Record<string, StoredWindow>;
}

// Baseline of a file hunt without XERJ: a run of 3 or more read-only tool
// calls in a row (read_file, grep, find, cat, ...) in this machine's own Vibe
// journals, measured 2026-12-16 over 213 hunts. Result tokens are chars / 4
// (checked against real context growth: 3.6-3.9 chars per token, so chars / 4
// is about 10% low — it cancels in a difference anyway).
export const HUNT_BASELINE = {
  tokens: { low: 2650, mid: 7300, high: 18600 }, // p25 / median / p75
  calls: { low: 4, mid: 8, high: 16 }, // p25 / median / p75
} as const;
export const HUNT_SAMPLE_SIZE = 213;
export const HUNT_MEASURED_ON = "2026-12-16";

// Output tokens of one model turn that only reads: median of 1,103 read-only
// turns in the journals. The mean (1,359) is dominated by long reasoning we
// cannot say would have happened, so the median is the conservative pick.
export const OUTPUT_TOKENS_PER_AVOIDED_CALL = 225;

/** The baseline as sent to the client, so the UI shows the numbers, not text. */
export const XERJ_BASELINE_META = {
  huntTokens: HUNT_BASELINE.tokens,
  huntCalls: HUNT_BASELINE.calls,
  outputTokensPerCall: OUTPUT_TOKENS_PER_AVOIDED_CALL,
  sampleSize: HUNT_SAMPLE_SIZE,
  measuredOn: HUNT_MEASURED_ON,
};

// Only these XERJ tools are searches. xerj_map, xerj_plan, memory/brain tools,
// index budget, autoindex, --help and xerjctl.sh are not.
const SEARCH_TOOLS = new Set([
  "xerj_search",
  "xerj_code_search",
  "xerj_hybrid_search",
  "xerj_semantic_search",
  "xerj_vector_search",
]);

const CHARS_PER_TOKEN = 4;
const tokensOf = (text: string): number => Math.ceil(text.length / CHARS_PER_TOKEN);

// A window survives at most this long across passes; follow-ups of a live
// turn arrive within minutes, so anything older is stale.
const WINDOW_MAX_AGE_MS = 60 * 60 * 1000;
const WINDOW_RESULTS = 5;
// Cap on pending intents, so a never-resolved intent cannot grow the map.
const PENDING_CAP = 64;

/** Matches of `xerj search` in a shell command: each one is one search. The
 * pattern needs a command start before `xerj`, so a heredoc line cannot match
 * (fails safe: undercounts). */
export function parseCliSearches(command: string): number {
  const matches = command.match(/(?:^|[;&|(]\s*)xerj\s+search\b/g);
  return matches ? matches.length : 0;
}

/** Cited paths in a XERJ result: CLI hits start with "─── <path>:<line>",
 * MCP hits carry "ax_path":"<relative path>" (whitespace-tolerant for pretty
 * JSON). Deduped. Paths are relative to the indexed folder, so they are only
 * used for follow-up matching. */
export function citedPaths(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/^─── (\S+?):\d+/gm)) found.add(match[1]);
  for (const match of text.matchAll(/"ax_path"\s*:\s*"([^"]+)"/g)) found.add(match[1]);
  return [...found];
}

// The live follow-up window: the stored fields plus the basename index.
interface WindowState extends StoredWindow {
  basenames: Set<string>;
}

function basenamesOf(cited: string[]): Set<string> {
  return new Set(cited.map((p) => p.split("/").pop() ?? "").filter((b) => b.length >= 4));
}

function openWindow(cited: string[], bases: StoredWindow["bases"], openedAt: number): WindowState {
  return {
    cited,
    left: WINDOW_RESULTS,
    followupTokens: 0,
    followReads: 0,
    openedAt,
    bases,
    basenames: basenamesOf(cited),
  };
}

/** Restore a stored window, or null when it is malformed or stale. */
function restoreWindow(stored: StoredWindow, now: number): WindowState | null {
  if (
    !Array.isArray(stored.cited) ||
    !Array.isArray(stored.bases) ||
    stored.bases.length === 0 ||
    typeof stored.left !== "number" ||
    now - stored.openedAt > WINDOW_MAX_AGE_MS
  ) {
    return null;
  }
  return { ...stored, basenames: basenamesOf(stored.cited) };
}

/** True when a read/bash result opened a cited file. Basename matching can
 * only add reading, which lowers the saving: conservative. */
function citesFile(window: WindowState, path: string | undefined, command: string | undefined): boolean {
  if (path && window.cited.some((cited) => path.endsWith(cited))) return true;
  if (!command) return false;
  return window.cited.some((cited) => {
    if (command.includes(cited)) return true;
    const basename = cited.split("/").pop() ?? "";
    return basename.length >= 4 && window.basenames.has(basename) && command.includes(basename);
  });
}

function capPending(pending: Record<string, PendingIntent>): void {
  const ids = Object.keys(pending);
  for (const id of ids.slice(0, Math.max(0, ids.length - PENDING_CAP))) delete pending[id];
}

export interface XerjScanOptions {
  offsets: Record<string, number>;
  pending: Record<string, PendingIntent>;
  /** Windows left open by the previous pass, keyed by session dir name. */
  windows: Record<string, StoredWindow>;
  defaultModel: string;
  /** Live model per session id, learned from Paseo on turn_ended. */
  modelOverrides?: ReadonlyMap<string, string>;
  /** Ids already in the ledger: duplicates are skipped. */
  knownIds: ReadonlySet<string>;
  /** Backfill: attribute Vibe records to the session start, marked history. */
  history: boolean;
}

export interface XerjScanResult {
  calls: XerjCall[];
  offsets: Record<string, number>;
  pending: Record<string, PendingIntent>;
  windows: Record<string, StoredWindow>;
}

/** Result text: MCP results carry content[].text (only used when non-empty);
 * built-in tool results carry structured_content fields. */
function resultText(result: unknown): string {
  if (typeof result !== "object" || result === null) return "";
  const r = result as { content?: unknown; structured_content?: unknown };
  if (Array.isArray(r.content) && r.content.length > 0) {
    return r.content
      .map((part) => (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
      .join("\n");
  }
  const sc = r.structured_content;
  if (typeof sc === "object" && sc !== null) {
    const s = sc as { content?: unknown; stdout?: unknown; stderr?: unknown };
    return [s.content, s.stdout, s.stderr]
      .filter((v): v is string => typeof v === "string")
      .join("\n");
  }
  return "";
}

function structuredOf(result: unknown): { path?: string; command?: string; content?: string; stdout?: string; stderr?: string } | null {
  if (typeof result !== "object" || result === null) return null;
  const sc = (result as { structured_content?: unknown }).structured_content;
  if (typeof sc !== "object" || sc === null) return null;
  const s = sc as Record<string, unknown>;
  return {
    path: typeof s.path === "string" ? s.path : undefined,
    command: typeof s.command === "string" ? s.command : undefined,
    content: typeof s.content === "string" ? s.content : undefined,
    stdout: typeof s.stdout === "string" ? s.stdout : undefined,
    stderr: typeof s.stderr === "string" ? s.stderr : undefined,
  };
}

/** Scan the Vibe journals for XERJ searches. Streaming with byte offsets; a
 * line is parsed when it mentions "xerj", falls inside an open follow-up
 * window, or a pending MCP intent is waiting for its result (MCP results
 * carry no "xerj" text). */
export async function scanXerjVibe(options: XerjScanOptions): Promise<XerjScanResult> {
  const offsets: Record<string, number> = { ...options.offsets };
  const pending = options.pending;
  const calls: XerjCall[] = [];
  // Ids already in the ledger plus ids emitted during this pass, so a
  // resumed session that replays records cannot be counted twice.
  const seenIds = new Set(options.knownIds);
  const liveWindows = new Map<string, WindowState>();
  const loggedUnknown = new Set<string>();
  let dirNames: string[] = [];
  try {
    dirNames = await readdir(SESSIONS_DIR);
  } catch {
    return { calls, offsets: options.offsets, pending, windows: options.windows };
  }
  // Windows of session dirs that no longer exist: emit what they collected
  // and drop them, so the state file cannot grow stale entries.
  for (const key of Object.keys(options.windows)) {
    if (dirNames.includes(key)) continue;
    const stored = options.windows[key];
    delete options.windows[key];
    const n = Math.max(1, stored.bases.length);
    for (const base of stored.bases) {
      if (!seenIds.has(base.id)) {
        seenIds.add(base.id);
        calls.push({ ...base, followupTokens: stored.followupTokens / n, followReads: stored.followReads / n });
      }
    }
  }
  const now = Date.now();
  for (const dirName of dirNames) {
    const sessionDir = join(SESSIONS_DIR, dirName);
    const journalDir = join(sessionDir, "journal");
    let fileNames: string[] = [];
    try {
      fileNames = await readdir(journalDir);
    } catch {
      continue;
    }
    const meta = await readSessionMeta(sessionDir);
    const model = canonicalModel(
      options.modelOverrides?.get(dirName) ?? meta.model ?? options.defaultModel,
    );
    let earliestMs: number | null = meta.startMs;
    // A window left open by a previous pass continues here.
    let window: WindowState | null = null;
    const storedWindow = options.windows[dirName];
    if (storedWindow) {
      window = restoreWindow(storedWindow, now);
      if (window) {
        liveWindows.set(dirName, window);
      } else {
        // Stale or malformed: emit what was collected, then drop.
        const n = Math.max(1, storedWindow.bases.length);
        for (const base of storedWindow.bases) {
          if (!seenIds.has(base.id)) {
            seenIds.add(base.id);
            calls.push({
              ...base,
              followupTokens: storedWindow.followupTokens / n,
              followReads: storedWindow.followReads / n,
            });
          }
        }
        delete options.windows[dirName];
      }
    }

    const closeWindow = (): void => {
      if (!window) return;
      // The follow-up reading is split evenly between the searches of the
      // same command; with one search (the common case) it is exact.
      const n = window.bases.length;
      for (const base of window.bases) {
        calls.push({
          ...base,
          followupTokens: window.followupTokens / n,
          followReads: window.followReads / n,
        });
      }
      liveWindows.delete(dirName);
      delete options.windows[dirName];
      window = null;
    };

    const emitSearches = (bases: StoredWindow["bases"], cited: string[]): void => {
      closeWindow();
      window = openWindow(cited, bases, now);
      liveWindows.set(dirName, window);
      options.windows[dirName] = window;
    };

    for (const fileName of fileNames.sort()) {
      if (!fileName.endsWith(".jsonl")) continue;
      const path = join(journalDir, fileName);
      try {
        const mtimeMs = (await stat(path)).mtimeMs;
        if (earliestMs === null || mtimeMs < earliestMs) earliestMs = mtimeMs;
      } catch {
        continue;
      }
      const handleLine = (line: string): void => {
        // Prefilter: parse lines that mention xerj, fall inside an open
        // window, or while an MCP intent waits for its result.
        if (!line.includes("xerj") && !window && Object.keys(pending).length === 0) return;
        let record: unknown;
        try {
          record = JSON.parse(line);
        } catch {
          return;
        }
        if (typeof record !== "object" || record === null) return;
        const r = record as { type?: unknown; payload?: unknown };
        const payload = (r.payload ?? {}) as Record<string, unknown>;
        const ts = options.history ? (earliestMs ?? now) : now;

        if (r.type === "action_intent") {
          const req = (payload.request ?? {}) as Record<string, unknown>;
          if (req.type !== "provided_tool_call") return;
          const call = (req.call ?? {}) as Record<string, unknown>;
          const group = typeof call.group_name === "string" ? call.group_name : "";
          const tool = typeof call.tool_name === "string" ? call.tool_name : typeof call.name === "string" ? call.name : "";
          // Accept both record shapes: group mcp_xerj* + tool xerj_search,
          // or a tool name that is itself the search tool.
          const searchTool = SEARCH_TOOLS.has(tool)
            ? tool
            : group.startsWith("mcp_xerj") && SEARCH_TOOLS.has(`xerj_${tool}`)
              ? `xerj_${tool}`
              : "";
          if (searchTool !== "") {
            const args = (call.arguments ?? {}) as Record<string, unknown>;
            const id = typeof payload.action_id === "string" ? payload.action_id : "";
            if (id !== "" && !seenIds.has(id)) {
              // Not added to seenIds here: the id joins seenIds when the
              // call is emitted, so a duplicated result still dedupes.
              pending[id] = { tool: searchTool, via: "mcp", rerank: args.rerank != null && args.rerank !== false };
              capPending(pending);
            }
          } else if ((group.includes("xerj") || tool.includes("xerj")) && !loggedUnknown.has(dirName)) {
            // The plan's post-release check: one log line per session for a
            // xerj call whose shape we do not recognize. Keyed on the
            // group/tool mentioning xerj, not the raw line: tool arguments
            // can contain the word too.
            console.error(`[eco-footprint] unknown xerj call shape in session ${dirName}: group=${group} tool=${tool}`);
            loggedUnknown.add(dirName);
          }
          return;
        }
        if (r.type !== "action_result") return;
        const id = typeof payload.action_id === "string" ? payload.action_id : "";
        // The state lives on the payload, not on the wrapped result.
        const state = typeof payload.state === "string" ? payload.state : "succeeded";
        const inner = (((payload.result ?? {}) as Record<string, unknown>).result ?? {}) as Record<string, unknown>;

        // A pending MCP search got its result.
        const pendingIntent = id !== "" ? pending[id] : undefined;
        if (pendingIntent && pendingIntent.via === "mcp") {
          delete pending[id];
          if (state !== "succeeded") return; // failed calls are not counted
          if (seenIds.has(id)) return;
          seenIds.add(id);
          const text = resultText(inner);
          const cited = citedPaths(text);
          emitSearches(
            [
              {
                id,
                ts,
                model,
                history: options.history,
                source: "vibe",
                via: "mcp",
                returnedTokens: tokensOf(text),
                hits: cited.length,
                rerank: pendingIntent.rerank,
              },
            ],
            cited,
          );
          return;
        }

        const sc = structuredOf(inner);
        // Only real tool results count against the follow-up window: hook and
        // completion records are also action_result lines but carry neither
        // structured_content nor a non-empty content array.
        const isToolResult =
          sc !== null || (Array.isArray(inner.content) && inner.content.length > 0);

        // A bash result with `xerj search` commands: one call per search,
        // the returned tokens split evenly.
        if (sc && sc.command !== undefined) {
          // A failed CLI search still counts as a search that saved nothing
          // (hits = 0), same as on the Claude side.
          const searches = parseCliSearches(sc.command);
          if (searches > 0 && id !== "" && !seenIds.has(id)) {
            const text = `${sc.stdout ?? ""}\n${sc.stderr ?? ""}`;
            const cited = citedPaths(text);
            const per = tokensOf(text) / searches;
            const bases: StoredWindow["bases"] = [];
            for (let i = 0; i < searches; i += 1) {
              const callId = searches > 1 ? `${id}#${i}` : id;
              if (seenIds.has(callId)) continue;
              seenIds.add(callId);
              bases.push({
                id: callId,
                ts,
                model,
                history: options.history,
                source: "vibe",
                via: "cli",
                returnedTokens: per,
                hits: cited.length,
                rerank: false,
              });
            }
            if (bases.length > 0) emitSearches(bases, cited);
            return;
          }
        }

        // Inside a follow-up window: every tool result counts against the
        // window; a read/bash result that opened a cited file adds to the
        // follow-up tokens; a write/edit result closes the window.
        if (window && isToolResult) {
          window.left -= 1;
          if (sc) {
            const isWrite = sc.path !== undefined && sc.content === undefined && sc.command === undefined;
            const isRead = sc.path !== undefined && sc.content !== undefined;
            const isBash = sc.command !== undefined;
            if (isWrite) {
              closeWindow();
              return;
            }
            if ((isRead || isBash) && citesFile(window, sc.path, sc.command)) {
              window.followupTokens += tokensOf(resultText(inner));
              window.followReads += 1;
            }
          }
          if (window.left <= 0) closeWindow();
        }
      };
      try {
        offsets[path] = await readNewLinesStream(path, options.offsets[path] ?? 0, handleLine);
      } catch {
        continue;
      }
    }
    // The window is not closed at the end of the session or the pass: it
    // stays in options.windows and continues in the next pass.
  }
  // Persist the still-open windows, without the derived basename index.
  for (const [dirName, window] of liveWindows) {
    const { basenames: _basenames, ...stored } = window;
    options.windows[dirName] = stored;
  }
  return { calls, offsets, pending, windows: options.windows };
}

/** Scan the Claude Code logs for XERJ searches. Same idea, different schema:
 * tool_use blocks on assistant lines, tool_result blocks on user lines,
 * joined by tool_use id, with real timestamps. Duplicates from resumed
 * sessions are dropped via the ledger id set. The follow-up window closes at
 * the end of each file: a resumed session copies its old messages into the
 * new file, so a call and its follow-ups live in the same file. */
export async function scanXerjClaude(
  options: Omit<XerjScanOptions, "defaultModel" | "modelOverrides" | "history" | "windows">,
): Promise<XerjScanResult> {
  const offsets: Record<string, number> = { ...options.offsets };
  const pending = options.pending;
  const calls: XerjCall[] = [];
  const seenIds = new Set(options.knownIds);
  // While a window is open, remember which tool_use ids are Read/Bash so
  // their results can be matched against the cited paths.
  let window: WindowState | null = null;
  let windowReads: Record<string, boolean> = {};

  const closeWindow = (): void => {
    if (!window) return;
    const n = window.bases.length;
    for (const base of window.bases) {
      calls.push({
        ...base,
        followupTokens: window.followupTokens / n,
        followReads: window.followReads / n,
      });
    }
    window = null;
    windowReads = {};
  };

  let projectDirs: string[] = [];
  try {
    projectDirs = await readdir(CLAUDE_PROJECTS_DIR);
  } catch {
    return { calls, offsets: options.offsets, pending, windows: {} };
  }
  const now = Date.now();
  for (const projectDir of projectDirs) {
    let fileNames: string[] = [];
    try {
      fileNames = await readdir(join(CLAUDE_PROJECTS_DIR, projectDir));
    } catch {
      continue;
    }
    for (const fileName of fileNames.sort()) {
      if (!fileName.endsWith(".jsonl")) continue;
      const path = join(CLAUDE_PROJECTS_DIR, projectDir, fileName);
      window = null; // a window never leaks into another session's file
      windowReads = {};
      const handleLine = (line: string): void => {
        if (!line.includes("xerj") && !window && Object.keys(pending).length === 0) return;
        let record: unknown;
        try {
          record = JSON.parse(line);
        } catch {
          return;
        }
        if (typeof record !== "object" || record === null) return;
        const r = record as {
          type?: unknown;
          timestamp?: unknown;
          message?: unknown;
        };
        const ts = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
        const message = (r.message ?? {}) as Record<string, unknown>;
        const content = Array.isArray(message.content) ? message.content : [];

        if (r.type === "assistant") {
          const rawModel = message.model;
          // Canonicalize first, like the usage scan: "anthropic/claude-..."
          // counts too.
          const model = typeof rawModel === "string" ? canonicalModel(rawModel) : "";
          if (!model.startsWith("claude")) return;
          for (const block of content) {
            if (typeof block !== "object" || block === null) continue;
            const b = block as { type?: unknown; id?: unknown; name?: unknown; input?: unknown };
            if (b.type !== "tool_use") continue;
            const id = typeof b.id === "string" ? b.id : "";
            if (id === "" || seenIds.has(id)) continue;
            const name = typeof b.name === "string" ? b.name : "";
            const input = (b.input ?? {}) as Record<string, unknown>;
            const mcpTool = name.startsWith("mcp__xerj__") ? name.slice("mcp__xerj__".length) : "";
            if (SEARCH_TOOLS.has(mcpTool)) {
              // Not added to seenIds here: the id joins seenIds when the
              // call is emitted, so a duplicated result still dedupes.
              pending[id] = { tool: mcpTool, via: "mcp", rerank: input.rerank != null && input.rerank !== false, model };
              capPending(pending);
              closeWindow();
              continue;
            }
            if (name === "Bash" && typeof input.command === "string") {
              const searches = parseCliSearches(input.command);
              if (searches > 0) {
                pending[id] = { tool: "xerj_search", via: "cli", rerank: false, model, searches };
                capPending(pending);
                closeWindow();
                continue;
              }
            }
            // While the window is open, remember Read/Bash calls to match.
            if (window) {
              if (name === "Read" && typeof input.file_path === "string") {
                windowReads[id] = citesFile(window, input.file_path, undefined);
              } else if (name === "Bash" && typeof input.command === "string") {
                windowReads[id] = citesFile(window, undefined, input.command);
              } else if (name === "Edit" || name === "Write" || name === "MultiEdit") {
                closeWindow();
              }
            }
          }
          return;
        }
        if (r.type !== "user") return;
        for (const block of content) {
          if (typeof block !== "object" || block === null) continue;
          const b = block as { type?: unknown; tool_use_id?: unknown; content?: unknown; is_error?: unknown };
          if (b.type !== "tool_result") continue;
          const id = typeof b.tool_use_id === "string" ? b.tool_use_id : "";
          const text = Array.isArray(b.content)
            ? b.content
                .map((part) => (typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
                .join("\n")
            : typeof b.content === "string"
              ? b.content
              : "";
          const intent = id !== "" ? pending[id] : undefined;
          if (intent) {
            delete pending[id];
            // A failed MCP call is not counted. A failed CLI search still
            // counts as a search that saved nothing (hits = 0).
            if (b.is_error === true && intent.via === "mcp") continue;
            if (seenIds.has(id)) continue;
            const searches = intent.searches ?? 1;
            const cited = citedPaths(text);
            const per = tokensOf(text) / searches;
            const model = intent.model ?? "";
            if (model === "") continue;
            const bases: StoredWindow["bases"] = [];
            for (let i = 0; i < searches; i += 1) {
              const callId = searches > 1 ? `${id}#${i}` : id;
              if (seenIds.has(callId)) continue;
              seenIds.add(callId);
              bases.push({
                id: callId,
                ts: Number.isFinite(ts) ? ts : now,
                model,
                history: false,
                source: "claude",
                via: intent.via,
                returnedTokens: per,
                hits: cited.length,
                rerank: intent.rerank,
              });
            }
            if (bases.length > 0) {
              closeWindow();
              window = openWindow(cited, bases, now);
            }
            continue;
          }
          if (window) {
            window.left -= 1;
            if (windowReads[id]) {
              window.followupTokens += tokensOf(text);
              window.followReads += 1;
            }
            delete windowReads[id];
            if (window.left <= 0) closeWindow();
          }
        }
      };
      try {
        offsets[path] = await readNewLinesStream(path, options.offsets[path] ?? 0, handleLine);
      } catch {
        continue;
      }
      closeWindow(); // end of file: the window does not leak into the next one
    }
  }
  closeWindow();
  return { calls, offsets, pending, windows: {} };
}

export interface Triple {
  low: number;
  mid: number;
  high: number;
}

export interface XerjEstimate {
  searches: number;
  withHits: number;
  returnedTokens: number;
  followupTokens: number;
  /** Estimated context tokens not read (input side). No energy attached. */
  savedContextTokens: Triple;
  /** Estimated model turns not needed. */
  avoidedCalls: Triple;
  /** EcoLogits energy (Wh) of the avoided turns' output tokens. */
  energyWh: Triple;
  /** CO2e (g, usage + embodied) of the avoided turns' output tokens. */
  gwpGco2eq: Triple;
}

export function emptyXerjEstimate(): XerjEstimate {
  const zero: Triple = { low: 0, mid: 0, high: 0 };
  return {
    searches: 0,
    withHits: 0,
    returnedTokens: 0,
    followupTokens: 0,
    savedContextTokens: { ...zero },
    avoidedCalls: { ...zero },
    energyWh: { ...zero },
    gwpGco2eq: { ...zero },
  };
}

/**
 * The savings estimate for a set of calls. Per search with hits:
 *   saved context = hunt baseline tokens - returned - follow-up reads
 *   avoided calls   = hunt baseline calls - 1 (the search) - follow-up reads
 *   energy/CO2e     = computeModelImpacts(model, avoidedCalls * 225 output tokens)
 * Only the avoided output tokens are valued: EcoLogits has no input-token
 * term and the footprint counts output tokens only, so crediting saved input
 * tokens would break that rule and overstate energy about 10x. Saved reading
 * is returned as tokens only.
 */
export function estimateXerj(
  calls: readonly XerjCall[],
  settings: EcoSettings,
  zone: string,
): XerjEstimate {
  const estimate = emptyXerjEstimate();
  const keys = ["low", "mid", "high"] as const;
  for (const call of calls) {
    estimate.searches += 1;
    estimate.returnedTokens += call.returnedTokens;
    estimate.followupTokens += call.followupTokens;
    if (call.hits === 0) continue;
    estimate.withHits += 1;
    for (const key of keys) {
      estimate.savedContextTokens[key] += Math.max(
        0,
        HUNT_BASELINE.tokens[key] - call.returnedTokens - call.followupTokens,
      );
      const avoidedCalls = Math.max(0, HUNT_BASELINE.calls[key] - 1 - call.followReads);
      estimate.avoidedCalls[key] += avoidedCalls;
      // Re-canonicalize at read time too: rows written before an alias was
      // added still merge into the same model, like the usage ledger.
      const impacts = computeModelImpacts(
        canonicalModel(call.model),
        avoidedCalls * OUTPUT_TOKENS_PER_AVOIDED_CALL,
        settings,
        zone,
      );
      estimate.energyWh[key] += impacts.energyWh;
      estimate.gwpGco2eq[key] += impacts.gwpGco2eq;
    }
  }
  return estimate;
}
