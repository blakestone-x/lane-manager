import { createHash, randomUUID } from 'node:crypto';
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

// A stop belongs to the embedded lane ID, not a particular copy or display
// name. An empty directory is an atomic, idempotent marker, not another save.
function stopMarker(id: string): string {
  const key = createHash('sha256').update(JSON.stringify(id)).digest('hex');
  return path.join(LANES_DIR, '.stopped', key);
}

async function isStopped(id: string): Promise<boolean> {
  try {
    await fs.stat(stopMarker(id));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

export async function saveLane(lane: PersistedLane): Promise<void> {
  const id = lane.config.id;
  return queueWrite(id, async () => {
    if (await isStopped(id)) return;
    await ensureConfigDir();
    const file = path.join(LANES_DIR, `${id}.json`);
    // Never truncate the last good snapshot. Stage beside it for a single
    // rename; inventory ignores even a crash-left partial .tmp file.
    const data = JSON.stringify(lane, null, 2);
    const temp = path.join(LANES_DIR, `.save-${randomUUID()}.tmp`);
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(data, 'utf-8');
      } finally {
        await handle.close();
      }
      await fs.rename(temp, file);
    } catch (err) {
      await fs.unlink(temp).catch(() => {});
      throw err;
    }
  });
}

// Saved records may predate cache accounting or have invalid counters.
// Keep missing data distinct from measured zero and never spread raw records.
export function savedUsage(tokens: PersistedLane['tokens']) {
  const count = (n: number | null | undefined) =>
    typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
  return {
    input: count(tokens?.input),
    output: count(tokens?.output),
    cacheRead: count(tokens?.cacheRead),
    cacheWrite: count(tokens?.cacheWrite),
    costUsd: typeof tokens?.costUsd === 'number' && Number.isFinite(tokens.costUsd) && tokens.costUsd >= 0
      ? tokens.costUsd : null,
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
  if (!lane || typeof config?.id !== 'string' || !config.id.trim() ||
      typeof config.name !== 'string' || typeof config.cwd !== 'string') return null;
  // Both fresh and resumed lanes pass these options directly to the SDK.
  // Reject the copy rather than silently dropping its instructions or model.
  if ((config.model !== undefined && typeof config.model !== 'string') ||
      (config.systemPrompt !== undefined && typeof config.systemPrompt !== 'string')) return null;
  // Validate only IDs that restore would actually pass to resume. Legacy
  // saves without an ID and unestablished sessions still start fresh.
  if (lane.sessionEstablished === true && config.sessionId &&
      (typeof config.sessionId !== 'string' || !config.sessionId.trim())) return null;
  const { messages } = lane;
  if (messages != null && (!Array.isArray(messages) || !messages.every(m =>
    typeof m?.content === 'string' &&
    (m.role == null || typeof m.role === 'string') &&
    (m.toolName == null || typeof m.toolName === 'string')
  ))) return null;
  return lane;
}

type LaneReadFailure = 'invalid' | 'unreadable';

async function readLaneFile(
  filename: string,
  onFailure?: (reason: LaneReadFailure) => void,
): Promise<PersistedLane | null> {
  let data: Buffer;
  try {
    data = await fs.readFile(path.join(LANES_DIR, filename));
  } catch {
    onFailure?.('unreadable');
    return null;
  }

  try {
    const lane = parseSavedLane(data);
    if (lane) return lane;
  } catch {
    // Bad UTF-8 and malformed JSON are invalid, just like rejected metadata.
  }
  onFailure?.('invalid');
  return null;
}

export async function loadLane(id: string): Promise<PersistedLane | null> {
  const lane = await readLaneFile(`${id}.json`);
  // Like an unreadable save, an unreadable stop state must not start a lane.
  if (!lane || await isStopped(lane.config.id).catch(() => true)) return null;
  return lane;
}

/** Read-only inventory. Missing storage is empty; other directory errors are not. */
export async function scanSavedLanes(): Promise<{
  lanes: PersistedLane[];
  skipped: number;
  skipReasons: Record<LaneReadFailure | 'duplicate', number>;
}> {
  const skipReasons = { duplicate: 0, invalid: 0, unreadable: 0 };
  let files: string[];
  try {
    files = await fs.readdir(LANES_DIR);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { lanes: [], skipped: 0, skipReasons };
    throw err;
  }
  // Autosave commits to <id>.json. Prefer a valid matching file over backup
  // names so the newly saved state is visible after another restart.
  const selected = new Map<string, { lane: PersistedLane; canonical: boolean }>();
  const countReadFailure = (reason: LaneReadFailure) => { skipReasons[reason]++; };
  for (const f of files.sort()) {
    if (!f.endsWith('.json')) continue;
    const lane = await readLaneFile(f, countReadFailure);
    if (!lane) continue;
    const id = lane.config.id;
    const canonical = f === `${id}.json`;
    const previous = selected.get(id);
    if (previous) {
      skipReasons.duplicate++;
      if (canonical && !previous.canonical) selected.set(id, { lane, canonical });
      continue;
    }
    // Intentionally stopped copies aren't unreadable or duplicate warnings.
    if (await isStopped(id)) continue;
    selected.set(id, { lane, canonical });
  }
  // Map replacement keeps the ID's position on the original sorted scan.
  const lanes = Array.from(selected.values(), ({ lane }) => lane);
  const { duplicate, invalid, unreadable } = skipReasons;
  return { lanes, skipped: duplicate + invalid + unreadable, skipReasons };
}

export async function listSavedLanes(onUnavailableSaves?: (count: number) => void): Promise<PersistedLane[]> {
  await ensureConfigDir();
  // Bulk restore must distinguish failed reads from an empty inventory.
  // Benign duplicate copies aren't a restore failure.
  const { lanes, skipReasons } = await scanSavedLanes();
  onUnavailableSaves?.(skipReasons.invalid + skipReasons.unreadable);
  return lanes;
}

export async function deleteSavedLane(id: string): Promise<void> {
  await queueWrite(id, async () => {
    // Persist the stop before cleanup, even if only an alternate copy exists.
    await fs.mkdir(stopMarker(id), { recursive: true });
    // Only remove the matching canonical save. The marker remains authoritative
    // if cleanup fails, or a stale writer puts another copy back later.
    if (path.basename(id) === id && (await readLaneFile(`${id}.json`))?.config.id === id) {
      await fs.unlink(path.join(LANES_DIR, `${id}.json`)).catch(() => {});
    }
  });
}
