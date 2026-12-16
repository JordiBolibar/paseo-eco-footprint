import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { DATA_DIR, LEDGER_FILE, OFFSETS_FILE, XERJ_LEDGER_FILE, XERJ_STATE_FILE } from "./paths";
import type { UsageTotals } from "./journals";
import type { XerjCall, XerjState } from "./xerj";

export interface LedgerEntry {
  /** When the usage was recorded. Backfill entries use the session start. */
  ts: number;
  /** Vibe model name, or the default model when the session records none. */
  model: string;
  /** True for backfilled history, which has no daily split. */
  history: boolean;
  usage: UsageTotals;
}

export async function ensureDataDir(): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
}

export async function appendLedger(entries: LedgerEntry[]): Promise<void> {
  if (entries.length === 0) return;
  const text = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  await appendFile(LEDGER_FILE, text, "utf8");
}

function parseEntry(value: unknown): LedgerEntry | null {
  if (typeof value !== "object" || value === null) return null;
  const entry = value as Record<string, unknown>;
  if (typeof entry.ts !== "number" || !Number.isFinite(entry.ts)) return null;
  if (typeof entry.model !== "string" || entry.model === "") return null;
  if (typeof entry.history !== "boolean") return null;
  const usage = entry.usage;
  if (typeof usage !== "object" || usage === null) return null;
  const fields = usage as Record<string, unknown>;
  const numbers = [fields.inputTokens, fields.cachedInputTokens, fields.outputTokens, fields.totalTokens];
  if (numbers.some((n) => typeof n !== "number" || !Number.isFinite(n))) return null;
  return {
    ts: entry.ts,
    model: entry.model,
    history: entry.history,
    usage: {
      inputTokens: fields.inputTokens as number,
      cachedInputTokens: fields.cachedInputTokens as number,
      outputTokens: fields.outputTokens as number,
      totalTokens: fields.totalTokens as number,
    },
  };
}

export async function readLedger(): Promise<LedgerEntry[]> {
  let raw: string;
  try {
    raw = await readFile(LEDGER_FILE, "utf8");
  } catch {
    return [];
  }
  const entries: LedgerEntry[] = [];
  for (const line of raw.split("\n")) {
    if (line === "") continue;
    try {
      const entry = parseEntry(JSON.parse(line));
      if (entry) entries.push(entry);
    } catch {
      // A line cut short by a concurrent append: skipped, not an error.
    }
  }
  return entries;
}

export async function loadOffsets(): Promise<Record<string, number> | null> {
  try {
    const parsed = JSON.parse(await readFile(OFFSETS_FILE, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const offsets: Record<string, number> = {};
    for (const [path, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        offsets[path] = value;
      }
    }
    return offsets;
  } catch {
    return null;
  }
}

export async function saveOffsets(offsets: Record<string, number>): Promise<void> {
  const tmp = `${OFFSETS_FILE}.tmp`;
  await writeFile(tmp, JSON.stringify(offsets), "utf8");
  await rename(tmp, OFFSETS_FILE);
}

// The XERJ scan has its own ledger and state file, so a failure there can
// never touch the usage capture.

export async function appendXerjLedger(calls: XerjCall[]): Promise<void> {
  if (calls.length === 0) return;
  const text = `${calls.map((call) => JSON.stringify(call)).join("\n")}\n`;
  await appendFile(XERJ_LEDGER_FILE, text, "utf8");
}

/** Tolerant read of xerj.jsonl: a line cut short by a concurrent append is
 * skipped, not an error. */
export async function readXerjLedger(): Promise<XerjCall[]> {
  let raw: string;
  try {
    raw = await readFile(XERJ_LEDGER_FILE, "utf8");
  } catch {
    return [];
  }
  const calls: XerjCall[] = [];
  for (const line of raw.split("\n")) {
    if (line === "") continue;
    try {
      const value = JSON.parse(line) as Partial<XerjCall>;
      if (
        typeof value.id === "string" &&
        value.id !== "" &&
        typeof value.ts === "number" &&
        Number.isFinite(value.ts) &&
        typeof value.model === "string" &&
        typeof value.history === "boolean" &&
        (value.source === "vibe" || value.source === "claude") &&
        (value.via === "cli" || value.via === "mcp") &&
        typeof value.returnedTokens === "number" &&
        typeof value.hits === "number" &&
        typeof value.followupTokens === "number" &&
        typeof value.followReads === "number" &&
        typeof value.rerank === "boolean"
      ) {
        calls.push(value as XerjCall);
      }
    } catch {
      // Skipped, not an error.
    }
  }
  return calls;
}

export async function loadXerjState(): Promise<XerjState | null> {
  try {
    const parsed = JSON.parse(await readFile(XERJ_STATE_FILE, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const state = parsed as Record<string, unknown>;
    const offsets: Record<string, number> = {};
    if (typeof state.offsets === "object" && state.offsets !== null) {
      for (const [path, value] of Object.entries(state.offsets as Record<string, unknown>)) {
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) offsets[path] = value;
      }
    }
    const pending: XerjState["pending"] = {};
    if (typeof state.pending === "object" && state.pending !== null) {
      for (const [id, value] of Object.entries(state.pending as Record<string, unknown>)) {
        if (typeof value === "object" && value !== null) {
          const p = value as Record<string, unknown>;
          if (
            typeof p.tool === "string" &&
            (p.via === "cli" || p.via === "mcp") &&
            typeof p.rerank === "boolean"
          ) {
            pending[id] = {
              tool: p.tool,
              via: p.via,
              rerank: p.rerank,
              ...(typeof p.model === "string" ? { model: p.model } : {}),
              ...(typeof p.searches === "number" ? { searches: p.searches } : {}),
            };
          }
        }
      }
    }
    const windows: XerjState["windows"] = {};
    if (typeof state.windows === "object" && state.windows !== null) {
      for (const [dir, value] of Object.entries(state.windows as Record<string, unknown>)) {
        if (typeof value === "object" && value !== null) {
          const w = value as Record<string, unknown>;
          if (
            Array.isArray(w.cited) &&
            w.cited.every((c) => typeof c === "string") &&
            Array.isArray(w.bases) &&
            typeof w.left === "number" &&
            typeof w.openedAt === "number"
          ) {
            windows[dir] = w as unknown as XerjState["windows"][string];
          }
        }
      }
    }
    return { offsets, pending, windows };
  } catch {
    return null;
  }
}

export async function saveXerjState(state: XerjState): Promise<void> {
  const tmp = `${XERJ_STATE_FILE}.tmp`;
  await writeFile(tmp, JSON.stringify(state), "utf8");
  await rename(tmp, XERJ_STATE_FILE);
}
