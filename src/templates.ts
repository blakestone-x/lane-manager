import { readFileSync, statSync } from 'fs';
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
  let raw: Buffer;
  try {
    raw = readFileSync(TEMPLATES_FILE);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`Could not read ${TEMPLATES_FILE}`);
  }

  // Reject corrupt bytes instead of silently substituting characters in a prompt or path.
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    throw new Error(`Invalid UTF-8 in ${TEMPLATES_FILE}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // JSON.parse errors can contain fragments of a template's system prompt.
    throw new Error(`Invalid JSON in ${TEMPLATES_FILE}`);
  }
  if (!Array.isArray(parsed)) throw new Error(`Expected an array in ${TEMPLATES_FILE}`);
  return parsed.filter(isTemplate).map(normalize);
}

/** Select one unambiguous template before either checking it or starting a lane. */
export function selectTemplate(templates: LaneTemplate[], name: string): LaneTemplate | undefined {
  const matches = templates.filter(t => t.name === name);
  if (!matches.length) return undefined;
  if (matches.length > 1) throw new Error(`Duplicate template "${name}" in ${templatesPath()}`);
  const template = matches[0];
  if (template.systemPrompt !== undefined && typeof template.systemPrompt !== 'string') {
    throw new Error(`Template "${name}" needs a string systemPrompt or no systemPrompt`);
  }
  return template;
}

/** Inspect the default working directory without creating a lane or exposing its prompt. */
export function checkTemplate(name: string): { cwd: string; hasPrompt: boolean } {
  const template = selectTemplate(loadTemplates(), name);
  if (!template) throw new Error(`No valid template "${name}" in ${templatesPath()}`);
  const cwd = path.resolve(template.cwd);
  let directory: boolean;
  try {
    directory = statSync(cwd).isDirectory();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Template directory does not exist: ${cwd}`);
    }
    throw new Error(`Cannot inspect template directory: ${cwd}`);
  }
  if (!directory) throw new Error(`Template path is not a directory: ${cwd}`);
  return { cwd, hasPrompt: Boolean(template.systemPrompt) };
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
