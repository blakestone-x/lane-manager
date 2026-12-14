import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { GlobalConfig, PersistedLane } from './types.js';

const CONFIG_DIR = path.join(os.homedir(), '.lane-manager');
const LANES_DIR = path.join(CONFIG_DIR, 'lanes');

export function getGlobalConfig(): GlobalConfig {
  return {
    defaultModel: process.env.LANE_MANAGER_MODEL,
    // Optional override; by default the Agent SDK runs its own bundled
    // Claude Code executable.
    claudeExecutable: process.env.CLAUDE_BIN || undefined,
    configDir: CONFIG_DIR,
    lanesDir: LANES_DIR,
  };
}

export async function ensureConfigDir(): Promise<void> {
  await fs.mkdir(CONFIG_DIR, { recursive: true });
  await fs.mkdir(LANES_DIR, { recursive: true });
}

// Activity saves are fire-and-forget. Order them with /kill for the same
// lane, without blocking other lanes or letting one failed save stall removal.
const pendingWrites = new Map<string, Promise<void>>();

async function queueWrite(id: string, write: () => Promise<void>): Promise<void> {
  const previous = pendingWrites.get(id) ?? Promise.resolve();
  const current = previous.then(write, write);
  pendingWrites.set(id, current);
  try {
    await current;
  } finally {
    if (pendingWrites.get(id) === current) pendingWrites.delete(id);
  }
}

export async function saveLane(lane: PersistedLane): Promise<void> {
  const id = lane.config.id;
  return queueWrite(id, async () => {
    await ensureConfigDir();
    const file = path.join(LANES_DIR, `${id}.json`);
    await fs.writeFile(file, JSON.stringify(lane, null, 2), 'utf-8');
  });
}

// Saved records may predate cache accounting or have invalid counters.
// Keep missing data distinct from measured zero and never spread raw records.
export function savedUsage(tokens: PersistedLane['tokens']) {
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : null;
  return {
    input: count(tokens?.input),
    output: count(tokens?.output),
    cacheRead: count(tokens?.cacheRead),
    cacheWrite: count(tokens?.cacheWrite),
    costUsd: Number.isFinite(tokens?.costUsd) && tokens.costUsd >= 0 ? tokens.costUsd : null,
  };
}

// Check the transcript before it can claim a lane ID or reach the pane.
// Older saves may lack a transcript or role, but the pane always reads
// content.length and formats tool names as strings.
function parseSavedLane(data: Buffer): PersistedLane | null {
  // Accept a leading UTF-8 BOM, but never silently replace damaged bytes
  // in a transcript or path before choosing which copy to restore.
  const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  const lane = JSON.parse(text) as PersistedLane | null;
  const config = lane?.config;
  if (!lane || typeof config?.id !== 'string' || typeof config.name !== 'string' ||
      typeof config.cwd !== 'string') return null;
  const { messages } = lane;
  if (messages != null && (!Array.isArray(messages) || !messages.every(m =>
    typeof m?.content === 'string' &&
    (m.role == null || typeof m.role === 'string') &&
    (m.toolName == null || typeof m.toolName === 'string')
  ))) return null;
  return lane;
}

export async function loadLane(id: string): Promise<PersistedLane | null> {
  try {
    const file = path.join(LANES_DIR, `${id}.json`);
    const data = await fs.readFile(file);
    return parseSavedLane(data);
  } catch {
    return null;
  }
}

/** Read-only inventory. Missing storage is empty; other directory errors are not. */
export async function scanSavedLanes(): Promise<{ lanes: PersistedLane[]; skipped: number }> {
  let files: string[];
  try {
    files = await fs.readdir(LANES_DIR);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { lanes: [], skipped: 0 };
    throw err;
  }
  const lanes: PersistedLane[] = [];
  // restoreAll keeps the first valid save per ID in sorted filename order.
  // A copy must not add another lane (or its usage) to the restore plan.
  const seen = new Set<string>();
  let skipped = 0;
  for (const f of files.sort()) {
    if (!f.endsWith('.json')) continue;
    try {
      const data = await fs.readFile(path.join(LANES_DIR, f));
      const lane = parseSavedLane(data);
      if (!lane || seen.has(lane.config.id)) {
        skipped++;
        continue;
      }
      seen.add(lane.config.id);
      lanes.push(lane);
    } catch {
      skipped++;
    }
  }
  return { lanes, skipped };
}

export async function listSavedLanes(): Promise<PersistedLane[]> {
  await ensureConfigDir();
  try {
    return (await scanSavedLanes()).lanes;
  } catch {
    return [];
  }
}

export async function deleteSavedLane(id: string): Promise<void> {
  try {
    await queueWrite(id, () => fs.unlink(path.join(LANES_DIR, `${id}.json`)));
  } catch {
    // ignore
  }
}

