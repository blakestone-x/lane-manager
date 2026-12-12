#!/usr/bin/env node
import { Command } from 'commander';
import { getGlobalConfig, ensureConfigDir, scanSavedLanes } from './config.js';
import type { PersistedLane } from './types.js';

// Saved records may predate cache accounting or have invalid counters.
// Keep missing data distinct from measured zero and never spread raw records.
function savedUsage(tokens: PersistedLane['tokens']) {
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : null;
  return {
    input: count(tokens?.input),
    output: count(tokens?.output),
    cacheRead: count(tokens?.cacheRead),
    cacheWrite: count(tokens?.cacheWrite),
    costUsd: Number.isFinite(tokens?.costUsd) && tokens.costUsd >= 0 ? tokens.costUsd : null,
  };
}

async function main() {
  const program = new Command();
  program
    .name('lane-manager')
    .description('Multi-lane orchestrator tiling concurrent Claude Agent SDK sessions side-by-side')
    .version('0.2.0')
    .option('-m, --model <model>', 'default model alias for new lanes (sonnet, opus, etc.)')
    .option('--no-restore', 'do not auto-restore saved lanes')
    .option('--check-template <name>', 'check a template and its directory without starting any lanes')
    .option('--list', 'list saved lanes and exit')
    .option('--usage', 'include per-lane saved token and cost counters (requires --list)')
    .option('--json', 'print saved lane metadata as JSON (requires --list)')
    .option('--claude-bin <path>', 'run a specific Claude Code executable instead of the SDK bundled runtime')
    .parse();

  const opts = program.opts();

  if (opts.usage && !opts.list) program.error('--usage requires --list');
  if (opts.json && !opts.list) program.error('--json requires --list');

  if (opts.checkTemplate !== undefined) {
    if (opts.list) program.error('--check-template cannot be combined with --list');
    const { checkTemplate } = await import('./templates.js');
    try {
      const { cwd, hasPrompt } = checkTemplate(opts.checkTemplate);
      console.log(`Directory: ${cwd}\nSystem prompt: ${hasPrompt ? 'yes' : 'no'}`);
    } catch (err) {
      program.error(err instanceof Error ? err.message : 'Could not check template');
    }
    return;
  }

  if (opts.claudeBin) {
    process.env.CLAUDE_BIN = opts.claudeBin;
  }

  if (opts.list) {
    const { lanes: saved, skipped } = await scanSavedLanes();
    if (opts.json) {
      // Explicit fields only: never include messages, prompts or session IDs.
      const lanes = saved.map(({ config, lastActivity, sessionEstablished, tokens }) => ({
        name: config.name,
        cwd: config.cwd,
        lastActivity: Number.isFinite(lastActivity) ? lastActivity : null,
        restore: sessionEstablished === true && config.sessionId ? 'resume' : 'fresh',
        ...(opts.usage ? { usage: savedUsage(tokens) } : {}),
      }));
      console.log(JSON.stringify({ lanes, skipped }));
      return;
    }
    if (skipped) console.error(`Skipped ${skipped} unreadable, invalid or duplicate lane file(s).`);
    if (saved.length === 0 && !skipped) {
      console.log('No saved lanes.');
    } else {
      if (opts.usage && saved.length) console.log('Saved counters (not live billing; ? = unknown)');
      for (const p of saved) {
        console.log(`${p.config.name.padEnd(24)} ${p.config.cwd}`);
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

  let initialMessage: string | undefined;
  if (opts.restore !== false) {
    const count = await manager.restoreAll();
    if (count > 0) initialMessage = `Restored ${count} saved lane(s).`;
  }

  const { waitUntilExit } = render(React.createElement(App, { manager, initialMessage }));

  const shutdown = () => {
    manager.shutdownAll();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await waitUntilExit();
  manager.shutdownAll();
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
