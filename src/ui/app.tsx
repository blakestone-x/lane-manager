import React, { useEffect, useLayoutEffect, useState, useCallback, useRef } from 'react';
import { Box, Text, measureElement, useInput, useApp, useStdout } from 'ink';
import type { DOMElement } from 'ink';
import TextInput from 'ink-text-input';
import { LaneManager } from '../lane-manager.js';
import { LanePane, MIN_LANE_PANE_HEIGHT } from './lane-pane.js';
import { StatusBar } from './status-bar.js';
import { LaneState, LaneTokenUsage } from '../types.js';
import { handleCommand } from '../commands/handler.js';

interface AppProps {
  manager: LaneManager;
  initialNotice?: { ok: boolean; message: string };
}

type InputMode = 'lane' | 'command';

const MIN_PANE_WIDTH = 40;
const MAX_VISIBLE_DEFAULT = 3;

export function App({ manager, initialNotice }: AppProps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [lanes, setLanes] = useState<LaneState[]>(manager.listLanes());
  const [activeId, setActiveId] = useState<string | null>(manager.getActiveLane()?.id ?? null);
  const [tokens, setTokens] = useState<LaneTokenUsage>(manager.getTotalTokens());
  const [laneInputs, setLaneInputs] = useState<Record<string, string>>({});
  const [commandInput, setCommandInput] = useState('');
  const [mode, setMode] = useState<InputMode>('lane');
  const [notice, setNotice] = useState<string | undefined>(initialNotice?.message);
  const failedSendLane = useRef<string | null>(null);
  const [noticeColor, setNoticeColor] = useState<string | undefined>(initialNotice?.ok === false ? 'red' : 'green');
  const [paneStart, setPaneStart] = useState(0);
  const [, forceRender] = useState(0);
  const termSizeRef = useRef({
    columns: stdout?.columns ?? 120,
    rows: stdout?.rows ?? 30,
  });

  const refreshLanes = useCallback(() => {
    setLanes(manager.listLanes());
    setActiveId(manager.getActiveLane()?.id ?? null);
    setTokens(manager.getTotalTokens());
  }, [manager]);

  useEffect(() => {
    const onEvent = () => {
      setLanes(manager.listLanes());
      setTokens(manager.getTotalTokens());
      forceRender((n) => n + 1);
    };
    const onLanesChanged = () => refreshLanes();
    const onActiveChanged = (id: string) => {
      setActiveId(id);
      refreshLanes();
    };
    manager.on('event', onEvent);
    manager.on('lanes-changed', onLanesChanged);
    manager.on('active-changed', onActiveChanged);
    return () => {
      manager.off('event', onEvent);
      manager.off('lanes-changed', onLanesChanged);
      manager.off('active-changed', onActiveChanged);
    };
  }, [manager, refreshLanes]);

  useEffect(() => {
    if (!stdout) return;
    const onResize = () => {
      termSizeRef.current = { columns: stdout.columns, rows: stdout.rows };
      forceRender((n) => n + 1);
    };
    stdout.on('resize', onResize);
    return () => {
      stdout.off('resize', onResize);
    };
  }, [stdout]);

  const openCommand = () => {
    setMode('command');
    setCommandInput('/');
  };

  useInput((inputChar, key) => {
    if (key.ctrl && inputChar === 'n') {
      cycleLane(1);
    } else if (key.ctrl && inputChar === 'p') {
      cycleLane(-1);
    } else if (key.tab && !key.shift) {
      cycleLane(1);
    } else if (key.tab && key.shift) {
      cycleLane(-1);
    } else if (key.escape) {
      if (mode === 'command') {
        setMode('lane');
        setCommandInput('');
      } else if (notice) {
        failedSendLane.current = null;
        setNotice(undefined);
      }
    } else if (!key.ctrl && !key.meta && inputChar === '/' && mode === 'lane' &&
               (activeId === null || paneHeight < MIN_LANE_PANE_HEIGHT)) {
      // No pane input is mounted; keep the command bar reachable.
      openCommand();
    }
  });

  const cycleLane = (dir: number) => {
    if (lanes.length === 0) return;
    const idx = lanes.findIndex((l) => l.id === activeId);
    const next = (idx + dir + lanes.length) % lanes.length;
    manager.setActiveLane(lanes[next].id);
  };

  const handleLaneChange = (laneId: string, value: string) => {
    // The pane owns this keystroke. Do not also stage it in the lane draft.
    if (value === '/' && !(laneInputs[laneId] ?? '')) {
      openCommand();
      return;
    }
    setLaneInputs(prev => ({ ...prev, [laneId]: value }));
  };

  const handleLaneSubmit = (laneId: string, value: string) => {
    if (!value.trim()) return;
    const clearDraft = () => setLaneInputs(prev => ({ ...prev, [laneId]: '' }));
    // A pasted slash-prefixed draft belongs to the pane. Only the
    // explicit command bar may run local commands.
    let accepted: boolean;
    try {
      accepted = manager.sendTo(laneId, value) !== 'failed';
    } catch {
      accepted = false;
    }
    if (!accepted) {
      failedSendLane.current = laneId;
      setNotice('Could not send. Draft kept; check the lane before retrying.');
      setNoticeColor('red');
      return;
    }
    // An accepted or locally queued submission belongs to the lane now.
    clearDraft();
    if (failedSendLane.current === laneId) {
      failedSendLane.current = null;
      setNotice(undefined);
    }
  };

  const handleCommandSubmit = async (value: string) => {
    if (!value.trim()) {
      setMode('lane');
      setCommandInput('');
      return;
    }
    setCommandInput('');
    setMode('lane');
    await runCommand(value);
  };

  const runCommand = async (value: string) => {
    const result = await handleCommand(value.trim(), manager);
    if (result?.exit) {
      exit();
      return;
    }
    if (result) {
      failedSendLane.current = null;
      setNotice(result.message);
      setNoticeColor(result.ok ? 'green' : 'red');
      refreshLanes();
    }
  };

  const termWidth = termSizeRef.current.columns;
  const termHeight = termSizeRef.current.rows;
  const visibleCount = computeVisibleCount(termWidth, lanes.length);
  const activeIndex = lanes.findIndex(lane => lane.id === activeId);
  // The viewport follows all focus changes, not just Tab. Clamp its old
  // start as lanes disappear or the terminal fits a different pane count.
  let visibleStart = Math.min(paneStart, lanes.length - visibleCount);
  if (activeIndex >= 0) {
    if (activeIndex < visibleStart) visibleStart = activeIndex;
    else if (activeIndex >= visibleStart + visibleCount) visibleStart = activeIndex - visibleCount + 1;
  }
  useEffect(() => {
    if (visibleStart !== paneStart) setPaneStart(visibleStart);
  }, [paneStart, visibleStart]);
  const visibleLanes = lanes.slice(visibleStart, visibleStart + visibleCount);
  const paneWidth =
    visibleLanes.length > 0
      ? Math.floor(termWidth / visibleLanes.length)
      : termWidth;
  const footer = useRef<DOMElement>(null);
  const [footerHeight, setFooterHeight] = useState(4);
  // Borders, wrapped notices, and the command bar all use terminal rows.
  // Measure the footer after layout rather than guessing their combined height.
  useLayoutEffect(() => {
    if (footer.current) {
      const height = measureElement(footer.current).height;
      if (height !== footerHeight) setFooterHeight(height);
    }
  });
  const paneHeight = Math.max(0, termHeight - footerHeight);
  const activeLaneState = lanes.find((lane) => lane.id === activeId);

  return (
    <Box flexDirection="column" width={termWidth} height={termHeight}>
      {paneHeight < MIN_LANE_PANE_HEIGHT ? null : lanes.length === 0 ? (
        <Box
          borderStyle="round"
          borderColor="cyan"
          padding={1}
          flexDirection="column"
          height={paneHeight}
          overflow="hidden"
        >
          <Text bold color="cyan">
            Lane Manager — multi-session Claude Code
          </Text>
          <Text> </Text>
          <Text>No lanes yet. Get started:</Text>
          <Text color="yellow">  /new my-lane                 lane in the current directory</Text>
          <Text color="yellow">  /new api ~/code/my-api       lane in another repo</Text>
          <Text color="yellow">  /templates         list lane templates</Text>
          <Text color="yellow">  /restore           reload saved lanes</Text>
          <Text color="yellow">  /help              all commands</Text>
          <Text> </Text>
          <Text dimColor>Press / to enter a command at any time.</Text>
        </Box>
      ) : (
        <Box>
          {visibleLanes.map((l) => (
            <LanePane
              key={l.id}
              lane={l}
              focused={l.id === activeId && mode === 'lane'}
              width={paneWidth}
              height={paneHeight}
              inputValue={laneInputs[l.id] ?? ''}
              onInputChange={(v) => handleLaneChange(l.id, v)}
              onInputSubmit={(v) => handleLaneSubmit(l.id, v)}
            />
          ))}
        </Box>
      )}

      <Box ref={footer} flexDirection="column" flexShrink={0}>
        <StatusBar
          lanes={lanes}
          activeName={activeLaneState?.name ?? null}
          tokens={tokens}
          activeLimits={activeLaneState?.rateLimits}
          activeQueued={activeLaneState?.rateLimits?.length ? manager.getActiveLane()?.getQueuedInputCount() ?? 0 : 0}
          notice={notice}
          noticeColor={noticeColor}
          visibleRange={paneHeight >= MIN_LANE_PANE_HEIGHT && lanes.length > 0 ? { start: visibleStart, count: visibleLanes.length } : null}
          mode={mode}
        />

        {mode === 'command' && (
          <Box borderStyle="single" borderColor="yellow" paddingX={1}>
            <Text color="yellow" bold>
              cmd ›{' '}
            </Text>
            <TextInput
              value={commandInput}
              onChange={setCommandInput}
              onSubmit={handleCommandSubmit}
            />
          </Box>
        )}
      </Box>
    </Box>
  );
}

function computeVisibleCount(termWidth: number, laneCount: number): number {
  if (laneCount === 0) return 0;
  const maxByWidth = Math.max(1, Math.floor(termWidth / MIN_PANE_WIDTH));
  return Math.min(MAX_VISIBLE_DEFAULT, maxByWidth, laneCount);
}
