import { LaneManager } from '../lane-manager.js';
import { loadTemplates, templatesPath } from '../templates.js';
import type { LaneState } from '../types.js';

export interface CommandResult {
  ok: boolean;
  message: string;
  exit?: true;
}

export async function handleCommand(
  input: string,
  manager: LaneManager
): Promise<CommandResult | null> {
  if (!input.startsWith('/')) return null;

  const [cmd, ...rawArgs] = input.slice(1).split(/\s+/);
  const args = rawArgs.filter((s) => s.length > 0);

  switch (cmd) {
    case 'quit':
    case 'exit':
      return cmdQuit(cmd, args, manager);
    case 'new':
      // Keep quotes until we know a token is a value, not an option.
      // Backslashes in Windows paths are literal, not shell escapes.
      return cmdNew(input.slice('/new'.length).match(/"[^"]*"(?=\s|$)|\S+/g) ?? [], manager);
    case 'switch':
    case 'focus':
      return cmdSwitch(cmd, args, manager);
    case 'list':
    case 'ls':
      return cmdList(manager);
    case 'kill':
    case 'rm':
      return cmdKill(args, manager);
    case 'pause':
    case 'resume':
      return cmdPauseResume(cmd, args, manager);
    case 'bridge':
      return cmdMessage('bridge', input, manager);
    case 'status':
      return cmdStatus(manager);
    case 'templates':
      return cmdTemplates();
    case 'help':
      return cmdHelp();
    case 'send':
      return cmdMessage('send', input, manager);
    case 'restore':
      if (args.length) return { ok: false, message: 'Usage: /restore (restores all saved lanes)' };
      return cmdRestore(manager);
    default:
      return { ok: false, message: `Unknown command: /${cmd}. Try /help.` };
  }
}

async function cmdQuit(command: 'quit' | 'exit', args: string[], manager: LaneManager): Promise<CommandResult> {
  if (args.length > 1 || (args.length === 1 && args[0] !== '--discard')) {
    return { ok: false, message: `Usage: /${command} [--discard]` };
  }
  if (args.length === 0) {
    const queued = (): CommandResult | null => {
      const count = manager.getQueuedInputCount();
      return count > 0 ? {
        ok: false,
        message: `${count} ${count === 1 ? 'input' : 'inputs'} still queued. Resume affected lanes or wait.\n` +
          `Use /${command} --discard to quit without sending them.`,
      } : null;
    };
    const unsavedStops = (): CommandResult | null => {
      const count = manager.getUnsavedStopCount();
      return count > 0 ? {
        ok: false,
        message: `Unsaved stop for ${count} ${count === 1 ? 'lane' : 'lanes'}. Wait if the stop is saving; ` +
          'if it failed, fix storage and retry /kill --id <id>.\n' +
          `Use /${command} --discard to exit even if a stopped lane may reopen on restart.`,
      } : null;
    };
    const before = queued() ?? unsavedStops();
    if (before) return before;
    const saves = await manager.checkSavesForQuit();
    const after = queued() ?? unsavedStops();
    if (after) return after;
    if (saves.failed > 0) {
      return {
        ok: false,
        message: `Unsaved history in ${saves.failed} ${saves.failed === 1 ? 'lane' : 'lanes'}. Fix storage and retry /${command}.\n` +
          `Use /${command} --discard to quit even if saved history is stale.`,
      };
    }
    if (saves.pending > 0) {
      return {
        ok: false,
        message: `Lane history is still saving. Wait and retry /${command}, or use /${command} --discard.`,
      };
    }
  }
  return { ok: true, message: '', exit: true };
}

function cmdNew(args: string[], manager: LaneManager): CommandResult {
  if (args.length === 0) {
    return { ok: false, message: 'Usage: /new <name> [cwd] [--template <name>] [--model <alias>] [--bypass]' };
  }
  const name = args[0];
  if (name.startsWith('-')) return { ok: false, message: 'Enter a lane name before options: /new <name> [cwd] [options]' };
  if (name.includes('"')) return { ok: false, message: 'Use a single unquoted lane name.' };
  let cwd: string | undefined;
  let template: string | undefined;
  let model: string | undefined;
  let bypass = false;

  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    const isTemplate = a === '--template' || a === '-t';
    if (isTemplate || a === '--model' || a === '-m') {
      const raw = args[++i];
      const value = raw?.startsWith('"') ? /^"([^"]*)"$/.exec(raw)?.[1] : raw;
      if (!value?.trim() || raw.startsWith('-') || value.includes('"')) {
        return { ok: false, message: `Expected a ${isTemplate ? 'template name' : 'model alias'} after ${a}.` };
      }
      if (isTemplate) template = value;
      else model = value;
    } else if (a === '--bypass') bypass = true;
    else if (a === '--no-bypass') bypass = false;
    else if (a.startsWith('-')) {
      return { ok: false, message: `Unknown /new option: ${a}. Quote a directory starting with "-" or prefix it with ./.` };
    } else {
      const path = /^"([^"]+)"$/.exec(a)?.[1];
      if (cwd !== undefined || (path === undefined && a.includes('"'))) {
        return { ok: false, message: 'Use one directory. Quote paths with spaces: /new docs "My Project"' };
      }
      cwd = path ?? a;
    }
  }

  try {
    const lane = manager.createLane({ name, cwd, template, model, bypassPermissions: bypass });
    const bypassNote = bypass ? ' [permissions bypassed]' : '';
    return { ok: true, message: `Created lane "${lane.name}" at ${lane.cwd} (session ${lane.sessionId.slice(0, 8)})${bypassNote}` };
  } catch (err: any) {
    return { ok: false, message: err.message };
  }
}

function cmdSwitch(command: 'switch' | 'focus', args: string[], manager: LaneManager): CommandResult {
  const byId = args[0] === '--id';
  if (args.length !== (byId ? 2 : 1)) {
    return { ok: false, message: `Usage: /${command} <name> or /${command} --id <id>` };
  }
  const target = args[byId ? 1 : 0];
  const matches = matchingLanes(manager.listLanes(), target, byId);
  if (matches.length > 1) {
    return { ok: false, message: `Ambiguous lane. Check /list and use /${command} --id <id>.` };
  }
  if (!matches.length || !manager.setActiveLane(matches[0].id)) {
    return { ok: false, message: `Lane not found: ${target}` };
  }
  return { ok: true, message: `Switched to ${target}` };
}

function cmdList(manager: LaneManager): CommandResult {
  const lanes = manager.listLanes();
  if (lanes.length === 0) return { ok: true, message: 'No lanes. Create one with /new <name>' };
  const active = manager.getActiveLane();
  const lines = lanes.map((l) => {
    const marker = active && l.id === active.id ? '*' : ' ';
    return `${marker} ${l.name.padEnd(20)} id=${l.id} [${l.status.padEnd(8)}] ${l.cwd}`;
  });
  return { ok: true, message: lines.join('\n') };
}

function matchingLanes(lanes: LaneState[], target: string, byId: boolean): LaneState[] {
  return lanes.filter(lane => lane.id === target || (!byId && lane.name === target));
}

async function cmdKill(args: string[], manager: LaneManager): Promise<CommandResult> {
  const byId = args[0] === '--id';
  if (args.length !== (byId ? 2 : 1)) {
    return { ok: false, message: 'Usage: /kill <name> or /kill --id <id>' };
  }
  const target = byId ? args[1] : args[0];
  // A stop persists across restarts. Never guess between two names or
  // silently prefer an ID that also names a different lane.
  const matches = matchingLanes(manager.listLanes(), target, byId);
  if (matches.length > 1) {
    return { ok: false, message: 'Ambiguous lane. Check /list and use /kill --id <id>.' };
  }
  const missing = { ok: false, message: `Lane not found: ${target}` };
  const active = matches[0];
  if (!active && !byId) return missing;
  const id = active?.id ?? target;
  try {
    if (active) {
      return await manager.killLane(id) ? { ok: true, message: `Killed ${target}` } : missing;
    }
    return await manager.retrySavedStop(id) ? { ok: true, message: `Saved stop for ${id}` } : missing;
  } catch {
    return {
      ok: false,
      message: 'Could not save the stop. This lane may restore on restart. Check lane storage.' +
        (/\s/.test(id) ? '' : `\nAfter repair, retry /kill --id ${id} before quitting.`),
    };
  }
}

function cmdPauseResume(command: 'pause' | 'resume', args: string[], manager: LaneManager): CommandResult {
  const byId = args[0] === '--id';
  const usage = { ok: false, message: `Usage: /${command} [name] or /${command} --id <id>` };
  if (byId ? args.length !== 2 : args.length > 1) return usage;
  const focused = args.length === 0 ? manager.getActiveLane() : null;
  const target = focused?.id ?? (byId ? args[1] : args[0]);
  if (!target) return usage;

  const missing = { ok: false, message: `Lane not found: ${target}` };
  let id = target;
  if (!focused) {
    const matches = matchingLanes(manager.listLanes(), target, byId);
    if (!matches.length) return missing;
    if (matches.length > 1) {
      return { ok: false, message: `Ambiguous lane. Check /list and use /${command} --id <id>.` };
    }
    id = matches[0].id;
  }

  if (command === 'pause') {
    if (!manager.pauseLane(id)) return missing;
  } else {
    try {
      if (!manager.resumeLane(id)) return missing;
    } catch {
      return { ok: false, message: 'Could not resume the lane. Check the launch setup and retry /resume.' };
    }
  }
  const action = command === 'pause' ? 'Paused' : 'Resumed';
  return { ok: true, message: `${action} ${focused?.name ?? target}` };
}

function cmdMessage(command: 'send' | 'bridge', input: string, manager: LaneManager): CommandResult {
  const bridge = command === 'bridge';
  const flag = bridge ? '--ids' : '--id';
  const args = bridge ? '<from> <to> <message>' : '<target> <message>';
  let rest = input.slice(command.length + 1).trim();
  const byId = /^\S+/.exec(rest)?.[0] === flag;
  if (byId) rest = rest.slice(flag.length).trimStart();

  // Parse only the endpoints. Keep line breaks and indentation in the body.
  const match = (bridge ? /^(\S+)\s+(\S+)\s+(.+)$/s : /^(\S+)\s+(.+)$/s).exec(rest);
  if (!match) return { ok: false, message: `Usage: /${command} [${flag}] ${args}` };
  const targets = match.slice(1, -1);
  const message = match[match.length - 1];

  // Resolve both ends before routing. A name can match multiple restored
  // lanes, or even a different lane's exact ID.
  const lanes = manager.listLanes();
  const ids: string[] = [];
  for (const target of targets) {
    const matches = matchingLanes(lanes, target, byId);
    if (!matches.length) return { ok: false, message: `Lane not found: ${target}` };
    if (matches.length > 1) {
      return { ok: false, message: `Ambiguous lane: ${target}. Check /list and use /${command} ${flag} ${args}.` };
    }
    ids.push(matches[0].id);
  }
  if (bridge) {
    const failure = { ok: false, message: `Could not bridge to ${targets[1]}. Check the lane before retrying.` };
    try {
      const outcome = manager.bridge(ids[0], ids[1], message);
      if (outcome === 'sent') return { ok: true, message: `Bridged ${targets[0]} → ${targets[1]}` };
      if (outcome === 'queued') return { ok: true, message: `Queued bridge for ${targets[1]}` };
      return failure;
    } catch {
      return failure;
    }
  }
  try {
    const outcome = manager.sendTo(ids[0], message);
    if (outcome === 'sent') return { ok: true, message: `Sent to ${targets[0]}` };
    if (outcome === 'queued') return { ok: true, message: `Queued for ${targets[0]}` };
    return { ok: false, message: `Could not send to ${targets[0]}. Check the lane before retrying.` };
  } catch (err: any) {
    return { ok: false, message: err.message };
  }
}

function cmdStatus(manager: LaneManager): CommandResult {
  const lanes = manager.listLanes();
  const tokens = manager.getTotalTokens();
  const byStatus: Record<string, number> = {};
  for (const l of lanes) byStatus[l.status] = (byStatus[l.status] ?? 0) + 1;
  const statusLine = Object.entries(byStatus).map(([k, v]) => `${k}:${v}`).join(' ');
  const tokenLine = `tokens: in=${tokens.input} out=${tokens.output} cacheR=${tokens.cacheRead} cacheW=${tokens.cacheWrite} cost=$${tokens.costUsd.toFixed(4)}`;
  return { ok: true, message: `${lanes.length} lanes | ${statusLine}\n${tokenLine}` };
}

function cmdTemplates(): CommandResult {
  let templates;
  try {
    templates = loadTemplates();
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'Could not load templates' };
  }
  if (templates.length === 0) {
    return {
      ok: true,
      message:
        `No templates defined. Create ${templatesPath()} with entries like:\n` +
        `  [{ "name": "api", "cwd": "~/code/my-api", "systemPrompt": "...", "description": "..." }]`,
    };
  }
  const lines = templates.map((t) => {
    const label = typeof t.description === 'string' && t.description.trim() ? t.description : t.cwd;
    return `  ${t.name.padEnd(14)} ${label}`;
  });
  return { ok: true, message: `Templates:\n${lines.join('\n')}` };
}

export async function cmdRestore(manager: LaneManager): Promise<CommandResult & { restored: number }> {
  let failed = 0;
  let unavailable = 0;
  let restored: number;
  try {
    restored = await manager.restoreAll(() => { failed++; }, count => { unavailable = count; });
  } catch {
    return { ok: false, restored: 0, message: 'Could not read saved lanes. Check lane storage.' };
  }
  let message = `Restored ${restored} lane(s) from disk`;
  if (failed) {
    message += `; could not start ${failed} saved lane(s). Saves kept for /restore retry.`;
  }
  if (unavailable) {
    message += `\nSkipped ${unavailable} unreadable or invalid save file(s).` +
      '\nInspect with lm --list --summary --json --explain-skips' +
      '\nAfter repairing the saves, retry /restore.';
  }
  return { ok: failed === 0 && unavailable === 0, restored, message };
}

function cmdHelp(): CommandResult {
  const msg = `
Commands:
  /new <name> [cwd] [--template <name>] [--model <alias>] [--bypass]   Spawn a new lane
  /new docs "My Project"           Quote a working directory with spaces
  /switch <name> or --id <id>       Focus a lane (alias: /focus)
  /list (or /ls)                   List all lanes
  /kill <name>                     Stop and remove a lane
  /kill --id <id>                  Stop by exact lane ID from /list
  /pause [name]                    Pause a lane (default: focused)
  /pause --id <id>                 Pause by exact lane ID
  /resume [name]                   Resume a paused lane (default: focused)
  /resume --id <id>                Resume by exact lane ID
  /bridge <from> <to> <message>    Inject context from one lane to another
  /bridge --ids <from> <to> <msg>  Bridge by exact lane IDs from /list
  /send <name> <message>           Send a message to a specific lane
  /send --id <id> <message>        Send by exact lane ID from /list
  /status                          Overview of all lanes + tokens
  /templates                       List lane templates (~/.lane-manager/templates.json)
  /restore                         Restore all saved lanes
  /help                            Show this help
  /quit [--discard] (or /exit)     Exit; --discard can lose queued input or unsaved history
                                   and allow an unsaved stop's lane to reopen on restart

Lanes run with Claude Code's normal permission rules. --bypass starts a lane
with --dangerously-skip-permissions semantics: no permission checks at all.

Chat in the focused lane by typing into its pane. Tab / Ctrl+N switch panes.
Press / to open the command bar at any time. ESC cancels the command bar.
`.trim();
  return { ok: true, message: msg };
}
