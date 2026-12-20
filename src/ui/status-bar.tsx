import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import { LaneState, LaneTokenUsage } from '../types.js';
import { summarizeLimits, type LaneLimitNotice } from '../rate-limit.js';

interface Props {
  lanes: LaneState[];
  activeName: string | null;
  tokens: LaneTokenUsage;
  activeLimits?: readonly LaneLimitNotice[];
  activeQueued: number;
  notice?: string;
  noticeColor?: string;
  visibleRange: { start: number; count: number } | null;
  mode: 'lane' | 'command';
}

export function StatusBar({
  lanes,
  activeName,
  tokens,
  activeLimits,
  activeQueued,
  notice,
  noticeColor,
  visibleRange,
  mode,
}: Props) {
  const [, tick] = useState(0);
  const now = Date.now();
  const nextReset = Math.min(...(activeLimits ?? []).map(n => n.resetMs ?? Infinity).filter(t => t > now));
  useEffect(() => {
    if (!Number.isFinite(nextReset)) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const remaining = nextReset - Date.now();
      if (remaining <= 0) tick(n => n + 1);
      else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [nextReset]);
  const limit = summarizeLimits(activeLimits ?? [], now, activeQueued);
  const counts = lanes.reduce((acc, l) => {
    acc[l.status] = (acc[l.status] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);

  const failedSaves = lanes.filter(lane => lane.saveFailed).length;
  const visibleLabel = visibleRange
    ? `panes ${visibleRange.start + 1}-${visibleRange.start + visibleRange.count}/${lanes.length}`
    : null;

  return (
    <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1}>
      <Box>
        <Text bold color="cyan">
          Lane Manager
        </Text>
        <Text dimColor> │ </Text>
        <Text>{lanes.length} lanes</Text>
        {visibleLabel && (
          <>
            <Text dimColor> │ </Text>
            <Text dimColor>{visibleLabel}</Text>
          </>
        )}
        <Text dimColor> │ </Text>
        {Object.entries(counts).map(([status, n]) => (
          <React.Fragment key={status}>
            <Text color={statusColor(status)}>
              {status}:{n}
            </Text>
            <Text> </Text>
          </React.Fragment>
        ))}
        <Text dimColor>│ focus: </Text>
        <Text color="cyan">{activeName || '(none)'}</Text>
        <Text dimColor>
          {' '}
          │ tok {tokens.input}in/{tokens.output}out
          {tokens.costUsd > 0 ? ` $${tokens.costUsd.toFixed(4)}` : ''}
        </Text>
      </Box>
      <Box>
        <Text dimColor>
          {mode === 'command'
            ? 'ESC cancel │ Enter run'
            : `${notice ? 'ESC dismiss notice │ ' : ''}Tab switch │ / command │ Enter send │ Ctrl+C quit`}
        </Text>
      </Box>
      {limit && <Text color="yellow">{limit}</Text>}
      {failedSaves > 0 && (
        <Box>
          <Text color="yellow">Autosave failed for {failedSaves} lane(s). Saved history may be stale.</Text>
        </Box>
      )}
      {notice && (
        <Box>
          <Text color={noticeColor || 'yellow'}>{notice}</Text>
        </Box>
      )}
    </Box>
  );
}

function statusColor(s: string): string {
  switch (s) {
    case 'running':
    case 'starting':
      return 'yellow';
    case 'idle':
      return 'green';
    case 'paused':
      return 'blue';
    case 'error':
      return 'red';
    case 'killed':
      return 'gray';
    default:
      return 'white';
  }
}
