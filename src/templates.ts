import { readFileSync } from 'fs';
import path from 'path';
import os from 'os';
import { LaneTemplate } from './types.js';

const TEMPLATES_FILE = path.join(os.homedir(), '.lane-manager', 'templates.json');

export function templatesPath(): string {
  return TEMPLATES_FILE;
}

/**
 * Loads user-defined lane templates from ~/.lane-manager/templates.json.
 * The file is a JSON array of objects: { name, cwd, systemPrompt?, description? }.
 * Read on each /templates or /new --template, not on every render.
 * This keeps long-running sessions current without a watcher or stale prompts.
 */
export function loadTemplates(): LaneTemplate[] {
  let raw: string;
  try {
    raw = readFileSync(TEMPLATES_FILE, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`Could not read ${TEMPLATES_FILE}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    // JSON.parse errors can contain fragments of a template's system prompt.
    throw new Error(`Invalid JSON in ${TEMPLATES_FILE}`);
  }
  if (!Array.isArray(parsed)) throw new Error(`Expected an array in ${TEMPLATES_FILE}`);
  return parsed.filter(isTemplate).map(normalize);
}

function isTemplate(t: any): t is LaneTemplate {
  return (
    t !== null &&
    typeof t === 'object' &&
    typeof t.name === 'string' &&
    t.name.length > 0 &&
    typeof t.cwd === 'string' &&
    t.cwd.length > 0
  );
}

function normalize(t: LaneTemplate): LaneTemplate {
  return { ...t, cwd: expandHome(t.cwd) };
}

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}
