#!/usr/bin/env node
import { stat } from 'node:fs/promises';
import { Command, InvalidArgumentError, Option } from 'commander';
import { getGlobalConfig, ensureConfigDir, savedUsage, scanSavedLanes } from './config.js';
import type { PersistedLane } from './types.js';

function restoreMode({ config, sessionEstablished }: PersistedLane) {
  return sessionEstablished === true && config.sessionId ? 'resume' : 'fresh';
}

// Lane activity comes from Date.now(). Keep malformed dates out of both
// the recent ranking and the machine-readable inventory without dropping lanes.
function savedActivity({ lastActivity }: PersistedLane): number | null {
  return typeof lastActivity === 'number' && Number.isInteger(lastActivity) &&
    lastActivity >= 0 && Number.isFinite(new Date(lastActivity).getTime())
    ? lastActivity : null;
}

type CwdStatus = 'directory' | 'missing' | 'not-directory' | 'unavailable';

async function inspectCwd(cwd: string): Promise<CwdStatus> {
  try {
    return (await stat(cwd)).isDirectory() ? 'directory' : 'not-directory';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return 'missing';
    if (code === 'ENOTDIR') return 'not-directory';
    return 'unavailable';
  }
}

// Commander accepts the next option as a required value. Never swallow
// --list or --no-restore and accidentally proceed with interactive restore.
function launchValue(value: string): string {
  if (!value.trim() || value.startsWith('-')) {
    throw new InvalidArgumentError('Expected a nonblank value that does not start with a dash.');
  }
  return value;
}

async function main() {
  const program = new Command();
  program
    .name('lane-manager')
    .description('Multi-lane orchestrator tiling concurrent Claude Agent SDK sessions side-by-side')
    .version('0.2.0')
    .option('-m, --model <model>', 'default model alias for new lanes (sonnet, opus, etc.)', launchValue)
    .option('--no-restore', 'do not auto-restore saved lanes')
    .option('--check-template <name>', 'check a template and its directory without starting any lanes')
    .option('--list', 'list saved lanes and exit')
    .option('--summary', 'output only saved restore counts (requires --list --json)')
    .option('--explain-skips', 'explain skipped save counts on stderr (requires --list --summary --json)')
    .addOption(new Option('--restore-mode <mode>', 'filter the saved restore plan (requires --list)')
      .choices(['resume', 'fresh']))
    // Use Commander's optional-value parsing to leave following flags alone,
    // but require text on every occurrence, including repeated searches.
    .option('--find [text]', 'match names or directories ignoring case (requires text and --list; use --find=-term for a leading dash)')
    .on('option:find', (value: string | null) => {
      if (!value?.trim()) program.error('--find requires nonblank text; use --find=-term for a leading dash');
    })
    .option('--recent <count>', 'show up to N lanes by most recent saved activity (requires --list)')
    .option('--check-cwd', 'check the working directory of each displayed saved lane (requires --list)')
    .option('--details', 'show lane ID, restore plan and last saved activity (requires --list)')
    .option('--usage', 'include per-lane saved token and cost counters (requires --list)')
    .option('--json', 'print JSON with --list or --check-template')
    .option('--claude-bin <path>', 'run a specific Claude Code executable instead of the SDK bundled runtime', launchValue)
    .parse();

  if (program.args.length) {
    program.error('Unexpected positional argument. Use options only and quote values containing spaces.');
  }
  const opts = program.opts();

  if (opts.explainSkips && !opts.summary) program.error('--explain-skips requires --list --summary --json');
  if (opts.summary) {
    if (!opts.list || !opts.json) program.error('--summary requires --list --json');
    if (opts.restoreMode || opts.find !== undefined || opts.recent !== undefined ||
        opts.checkCwd || opts.details || opts.usage || opts.checkTemplate !== undefined) {
      program.error('--summary cannot be combined with filters, per-lane options or --check-template');
    }
    try {
      const { lanes, skipped, skipReasons } = await scanSavedLanes();
      const resume = lanes.reduce((count, lane) => count + (restoreMode(lane) === 'resume' ? 1 : 0), 0);
      // Opt-in portable report: do not serialize any lane fields.
      console.log(JSON.stringify({
        schemaVersion: 1, source: 'lane-manager', kind: 'saved-lane-summary',
        total: lanes.length, fresh: lanes.length - resume, resume, skipped,
      }));
      if (opts.explainSkips && skipped > 0) {
        const { duplicate, invalid, unreadable } = skipReasons;
        console.error(`Skipped files: ${duplicate} duplicate, ${invalid} invalid, ${unreadable} unreadable.`);
        if (duplicate) console.error('Duplicates: the matching autosave wins if valid; otherwise the first valid copy stays in the plan.');
        if (invalid) console.error('Invalid saves: check UTF-8, JSON, and saved lane metadata.');
        if (unreadable) console.error('Unreadable saves: check file access or whether saves moved.');
      }
    } catch {
      // An inventory-wide failure isn't an empty vault. Don't print local paths.
      program.error('Could not read saved lanes.');
    }
    return;
  }

  if (opts.restoreMode && !opts.list) program.error('--restore-mode requires --list');
  const query: string | undefined = opts.find?.toLowerCase();
  if (query !== undefined && !opts.list) program.error('--find requires --list');
  if (opts.recent !== undefined) {
    if (!opts.list) program.error('--recent requires --list');
    if (!/^[1-9][0-9]*$/.test(opts.recent) || !Number.isSafeInteger(Number(opts.recent))) {
      program.error('--recent requires a positive safe integer');
    }
  }
  if (opts.checkCwd && !opts.list) program.error('--check-cwd requires --list');
  if (opts.details && !opts.list) program.error('--details requires --list');
  if (opts.usage && !opts.list) program.error('--usage requires --list');
  if (opts.json && !opts.list && opts.checkTemplate === undefined) {
    program.error('--json requires --list or --check-template');
  }

  if (opts.checkTemplate !== undefined) {
    if (opts.list) program.error('--check-template cannot be combined with --list');
    const { checkTemplate } = await import('./templates.js');
    try {
      const { cwd, hasPrompt } = checkTemplate(opts.checkTemplate);
      if (opts.json) console.log(JSON.stringify({ cwd, hasPrompt }));
      else console.log(`Directory: ${cwd}\nSystem prompt: ${hasPrompt ? 'yes' : 'no'}`);
    } catch (err) {
      program.error(err instanceof Error ? err.message : 'Could not check template');
    }
    return;
  }

  if (opts.claudeBin) {
    process.env.CLAUDE_BIN = opts.claudeBin;
  }

  if (opts.list) {
    const { lanes: inventory, skipped } = await scanSavedLanes();
    const matching = inventory.filter(lane => {
      if (opts.restoreMode && restoreMode(lane) !== opts.restoreMode) return false;
      return query === undefined || lane.config.name.toLowerCase().includes(query)
        || lane.config.cwd.toLowerCase().includes(query);
    });
    // Stable sort retains filename order for ties and unknown timestamps.
    const activity = (lane: PersistedLane) => savedActivity(lane) ?? -1;
    const saved = opts.recent
      ? matching.slice().sort((a, b) => activity(b) - activity(a)).slice(0, Number(opts.recent))
      : matching;
    // Do not inspect paths from lanes excluded by search, mode or count.
    const cwdStatuses = opts.checkCwd ? await Promise.all(saved.map(lane => inspectCwd(lane.config.cwd))) : undefined;
    if (cwdStatuses?.some(status => status !== 'directory')) process.exitCode = 1;
    if (opts.json) {
      // Explicit fields only: never include messages, prompts or session IDs.
      const lanes = saved.map((lane, index) => ({
        ...(opts.details ? { id: lane.config.id } : {}),
        name: lane.config.name,
        cwd: lane.config.cwd,
        lastActivity: savedActivity(lane),
        restore: restoreMode(lane),
        ...(cwdStatuses ? { cwdStatus: cwdStatuses[index] } : {}),
        ...(opts.usage ? { usage: savedUsage(lane.tokens) } : {}),
      }));
      console.log(JSON.stringify({ lanes, skipped }));
      return;
    }
    if (skipped) console.error(`Skipped ${skipped} unreadable, invalid or duplicate lane file(s).`);
    if (saved.length === 0 && inventory.length) {
      if (query !== undefined) console.log('No saved lanes match the filters.');
      else console.log(`No saved lanes match restore mode: ${opts.restoreMode}.`);
    } else if (saved.length === 0 && !skipped) {
      console.log('No saved lanes.');
    } else {
      if (opts.usage && saved.length) console.log('Saved counters (not live billing; ? = unknown)');
      for (const [index, p] of saved.entries()) {
        console.log(`${p.config.name.padEnd(24)} ${p.config.cwd}`);
        if (opts.details) {
          const timestamp = savedActivity(p);
          const last = timestamp === null ? '?' : new Date(timestamp).toISOString();
          console.log(`  id=${p.config.id} restore=${restoreMode(p)} lastActivity=${last}`);
        }
        if (cwdStatuses) console.log(`  cwd=${cwdStatuses[index]}`);
        if (opts.usage) {
          const u = savedUsage(p.tokens);
          const cost = u.costUsd === null ? '?' : `$${u.costUsd.toFixed(4)}`;
          console.log(`  in=${u.input ?? '?'} out=${u.output ?? '?'} cacheR=${u.cacheRead ?? '?'} cacheW=${u.cacheWrite ?? '?'} cost=${cost}`);
        }
      }
    }
    return;
  }

  // Listing saved metadata never needs the UI or agent runtime.
  const { default: React } = await import('react');
  const { render } = await import('ink');
  const { LaneManager } = await import('./lane-manager.js');
  const { App } = await import('./ui/app.js');
  const config = getGlobalConfig();

  await ensureConfigDir();

  const manager = new LaneManager({
    claudeExecutable: config.claudeExecutable,
    defaultModel: opts.model || config.defaultModel,
  });

  let initialNotice: { ok: boolean; message: string } | undefined;
  if (opts.restore !== false) {
    const { cmdRestore } = await import('./commands/handler.js');
    const result = await cmdRestore(manager);
    if (!result.ok || result.restored > 0) {
      initialNotice = result;
    }
  }

  const { unmount, waitUntilExit } = render(React.createElement(App, { manager, initialNotice }));

  const closeForSignal = (code: number) => {
    process.exitCode ??= code;
    // Exit through Ink so it releases raw mode and resolves waitUntilExit.
    unmount();
  };
  const onInterrupt = () => closeForSignal(130);
  const onTerminate = () => closeForSignal(143);
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);

  try {
    await waitUntilExit();
  } finally {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onTerminate);
    manager.shutdownAll();
  }
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
