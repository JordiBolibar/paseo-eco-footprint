import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { SESSIONS_DIR } from "./paths";

export interface UsageTotals {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface SessionUsage {
  /** Session directory name under the unified logs root. */
  sessionId: string;
  /** Vibe model name, or the default model when the session records none. */
  model: string;
  usage: UsageTotals;
  /** Session start from meta.json, or the earliest journal file mtime. */
  startMs: number | null;
}

export interface ScanResult {
  /** Sessions with new usage records, one entry per session and model. */
  sessions: SessionUsage[];
  /** Byte offsets after this scan, to persist and pass to the next scan. */
  offsets: Record<string, number>;
}

export interface ScanOptions {
  /** Byte offset per journal file path, from the previous scan. */
  offsets: Record<string, number>;
  /** Model for sessions that do not record one. */
  defaultModel: string;
  /** Live model per session id, learned from Paseo on turn_ended. */
  modelOverrides?: ReadonlyMap<string, string>;
}

export function emptyUsage(): UsageTotals {
  return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

export function addUsage(target: UsageTotals, add: UsageTotals): void {
  target.inputTokens += add.inputTokens;
  target.cachedInputTokens += add.cachedInputTokens;
  target.outputTokens += add.outputTokens;
  target.totalTokens += add.totalTokens;
}

export function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

// The same underlying model can reach the ledger under several names: a
// config alias (mistral-vibe-cli-latest is mistral-medium-3.5 in
// ~/.vibe/config.toml), a dated checkpoint (mistral-large-4-0), or a name
// learned from Paseo. Map every known alias to one canonical name so the
// report shows a single row per model.
const MODEL_ALIASES: Record<string, string> = {
  "zai-glm-5-3": "glm-5-3",
  "zai-glm-5-2": "glm-5-2",
  "zai-glm-5": "glm-5",
  "zai-glm-latest": "glm-latest",
  "mistral-large-4-0": "mistral-large-4",
  "mistral-vibe-cli-latest": "mistral-medium-3.5",
  "devstral-small-latest": "devstral-small",
  // API-key twins (provider mistral-openai, alias *-api) of the
  // subscription models (provider mistral): same model behind the second
  // access type, merged so the consumption is not split over two rows.
  "mistral-large-4-api": "mistral-large-4",
  "mistral-medium-latest": "mistral-medium-3.5",
  "mistral-medium-latest-api": "mistral-medium-3.5",
};

// A trailing -YYYYMMDD is a dated checkpoint of the same model
// (claude-haiku-4-5-20251001 = claude-haiku-4-5). Only strip it when the
// three groups form a real calendar date.
const DATE_SUFFIX = /-(\d{4})(\d{2})(\d{2})$/;

/** The canonical name of a model: provider prefixes, dated checkpoints and
 * known aliases collapse into one. */
export function canonicalModel(model: string): string {
  let name = model.trim();
  // Provider-qualified names ("mistral-vibe/mistral-large-4-0"): the model
  // is the part after the last slash. A name that is only a prefix keeps
  // its original form.
  const slash = name.lastIndexOf("/");
  if (slash !== -1 && slash < name.length - 1) name = name.slice(slash + 1);
  const dated = DATE_SUFFIX.exec(name);
  if (dated) {
    const year = Number(dated[1]);
    const month = Number(dated[2]);
    const day = Number(dated[3]);
    // Round-trip through Date.UTC: rejects impossible dates like Feb 30.
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    ) {
      name = name.slice(0, dated.index);
    }
  }
  return MODEL_ALIASES[name] ?? name;
}

// Read files in chunks instead of one buffer: Claude Code session logs can
// be hundreds of megabytes.
const CHUNK_BYTES = 4 * 1024 * 1024;

// Extract the token usage of one journal record, or null for any other record.
// Every line is parsed as JSON: the same strings also appear inside stored
// tool outputs, so a text search would double-count.
function usageOfRecord(record: unknown): UsageTotals | null {
  if (typeof record !== "object" || record === null) return null;
  const payload = (record as { payload?: unknown }).payload;
  if (typeof payload !== "object" || payload === null) return null;
  const result = (payload as { result?: unknown }).result;
  if (typeof result !== "object" || result === null) return null;
  const outer = result as { type?: unknown; result?: unknown };
  if (outer.type !== "completion_succeeded") return null;
  if (typeof outer.result !== "object" || outer.result === null) return null;
  const usage = (outer.result as { usage?: unknown }).usage;
  if (typeof usage !== "object" || usage === null) return null;
  const fields = usage as Record<string, unknown>;
  return {
    inputTokens: numberOrZero(fields.input_tokens),
    cachedInputTokens: numberOrZero(fields.cached_input_tokens),
    outputTokens: numberOrZero(fields.output_tokens),
    totalTokens: numberOrZero(fields.total_tokens),
  };
}

// Read the file from `offset` and pass every complete new line to `onLine`
// as it is read, so huge files never sit in memory as a whole. Returns the
// byte offset after the complete lines. An incomplete last line stays
// unread, so a record written while we read is picked up on the next scan.
// Newlines are split at the byte level, which is safe in UTF-8: no
// multi-byte sequence contains 0x0A.
export async function readNewLinesStream(
  path: string,
  offset: number,
  onLine: (line: string) => void,
): Promise<number> {
  const handle = await open(path, "r");
  try {
    const size = (await handle.stat()).size;
    if (size === offset) return offset;
    // A file smaller than the offset was replaced: read it from the start.
    const start = offset >= 0 && offset < size ? offset : 0;
    let pending = Buffer.alloc(0);
    let position = start;
    while (position < size) {
      const want = Math.min(CHUNK_BYTES, size - position);
      const buffer = Buffer.alloc(want);
      // A read can return fewer bytes than asked for: only consume what
      // came back, and stop on zero so the loop cannot spin forever.
      const { bytesRead } = await handle.read(buffer, 0, want, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      pending = Buffer.concat([pending, buffer.subarray(0, bytesRead)]);
      let newlineAt = pending.indexOf(0x0a);
      while (newlineAt !== -1) {
        if (newlineAt > 0) onLine(pending.subarray(0, newlineAt).toString("utf8"));
        pending = pending.subarray(newlineAt + 1);
        newlineAt = pending.indexOf(0x0a);
      }
    }
    // Bytes after the last newline are the incomplete tail: not consumed.
    return position - pending.length;
  } finally {
    await handle.close();
  }
}

// Read the file from `offset` and return its complete new lines plus the
// byte offset after them. For files small enough to hold in memory.
export async function readNewLines(
  path: string,
  offset: number,
): Promise<{ lines: string[]; nextOffset: number }> {
  const lines: string[] = [];
  const nextOffset = await readNewLinesStream(path, offset, (line) => lines.push(line));
  return { lines, nextOffset };
}

export interface SessionMeta {
  model: string | null;
  startMs: number | null;
}

// Exported for the XERJ scan (server/xerj.ts), which resolves the session
// model the same way the usage scan does.
export async function readSessionMeta(sessionDir: string): Promise<SessionMeta> {
  try {
    const raw = await readFile(join(sessionDir, "meta.json"), "utf8");
    const meta = JSON.parse(raw) as {
      start_time?: unknown;
      config?: { active_model?: unknown } | null;
    };
    const startMs =
      typeof meta.start_time === "string" ? Date.parse(meta.start_time) : NaN;
    return {
      model:
        typeof meta.config?.active_model === "string"
          ? meta.config.active_model
          : null,
      startMs: Number.isFinite(startMs) ? startMs : null,
    };
  } catch {
    // No meta.json (child sessions) or unreadable: no model, no start time.
    return { model: null, startMs: null };
  }
}

/** Scan every session journal for usage records not read yet. */
export async function scanSessions(options: ScanOptions): Promise<ScanResult> {
  // Start from the previous offsets so a failed read of one file keeps its
  // old offset instead of re-reading that file from the start.
  const offsets: Record<string, number> = { ...options.offsets };
  const sessions = new Map<string, SessionUsage>();
  let dirNames: string[] = [];
  try {
    dirNames = await readdir(SESSIONS_DIR);
  } catch {
    // A failed scan keeps the previous offsets, so nothing is re-read.
    return { sessions: [], offsets: options.offsets };
  }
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
    let usage: UsageTotals | null = null;
    // Session start fallback: the earliest journal file mtime.
    let earliestMs: number | null = meta.startMs;
    for (const fileName of fileNames) {
      if (!fileName.endsWith(".jsonl")) continue;
      const path = join(journalDir, fileName);
      let mtimeMs: number | null = null;
      try {
        mtimeMs = (await stat(path)).mtimeMs;
      } catch {
        continue;
      }
      if (mtimeMs !== null && (earliestMs === null || mtimeMs < earliestMs)) {
        earliestMs = mtimeMs;
      }
      let read: { lines: string[]; nextOffset: number };
      try {
        read = await readNewLines(path, options.offsets[path] ?? 0);
      } catch {
        continue;
      }
      offsets[path] = read.nextOffset;
      for (const line of read.lines) {
        let record: unknown;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        const found = usageOfRecord(record);
        if (!found) continue;
        usage ??= emptyUsage();
        addUsage(usage, found);
      }
    }
    if (usage) {
      sessions.set(`${dirName}\u0000${model}`, {
        sessionId: dirName,
        model,
        usage,
        startMs: earliestMs,
      });
    }
  }
  return { sessions: [...sessions.values()], offsets };
}
