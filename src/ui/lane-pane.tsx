import React from 'react';
import { Box, Text } from 'ink';
import Spinner from 'ink-spinner';
import TextInput from 'ink-text-input';
import wrapAnsi from 'wrap-ansi';
import { LaneState, LaneStatus, LaneMessage } from '../types.js';

const HEADER_HEIGHT = 4;
const INPUT_HEIGHT = 3;
export const MIN_LANE_PANE_HEIGHT = HEADER_HEIGHT + INPUT_HEIGHT;

interface Props {
  lane: LaneState;
  focused: boolean;
  width: number;
  height: number;
  inputValue: string;
  onInputChange: (v: string) => void;
  onInputSubmit: (v: string) => void;
}

export function LanePane({
  lane,
  focused,
  width,
  height,
  inputValue,
  onInputChange,
  onInputSubmit,
}: Props) {
  const statusColor = statusColorOf(lane.status);
  const borderColor = focused ? 'cyan' : 'gray';
  const borderStyle = focused ? 'double' : 'single';

  const bodyHeight = height - MIN_LANE_PANE_HEIGHT;
  const visible = bodyHeight > 2
    ? pickVisibleMessages(lane.messages, bodyHeight - 2, Math.max(1, width - 4))
    : [];

  return (
    <Box flexDirection="column" width={width} height={height}>
      <Box
        borderStyle={borderStyle}
        borderColor={borderColor}
        flexDirection="column"
        paddingX={1}
        width={width}
        height={HEADER_HEIGHT}
        overflow="hidden"
      >
        <Box>
          <Text wrap="truncate-end" bold color={focused ? 'cyan' : 'white'}>
            {lane.name}
          </Text>
          <Text dimColor> </Text>
          <Text color={statusColor}>
            {lane.status === 'running' || lane.status === 'starting' ? (
              <Spinner type="dots" />
            ) : (
              '●'
            )}{' '}
            {lane.status}
          </Text>
        </Box>
        <Box>
          <Text dimColor>{shortenPath(lane.cwd, width - 4)}</Text>
        </Box>
      </Box>

      {bodyHeight > 2 && (
        <Box
          flexDirection="column"
          borderStyle={borderStyle}
          borderColor={borderColor}
          paddingX={1}
          width={width}
          height={bodyHeight}
          overflow="hidden"
        >
          {visible.length === 0 ? (
            <Text dimColor italic>
              {lane.status === 'starting'
                ? 'Starting Claude Code session...'
                : 'No messages yet. Type below to chat.'}
            </Text>
          ) : (
            visible.map((message, i) => (
              <MessageBlock key={i} {...message} />
            ))
          )}
        </Box>
      )}

      <Box
        borderStyle={borderStyle}
        borderColor={focused ? 'cyan' : 'gray'}
        paddingX={1}
        width={width}
        height={INPUT_HEIGHT}
        overflow="hidden"
      >
        {focused ? (
          <>
            <Text color="cyan">› </Text>
            <TextInput
              value={inputValue}
              onChange={onInputChange}
              onSubmit={onInputSubmit}
              placeholder="message this lane..."
            />
          </>
        ) : (
          <Text dimColor>  (focus to chat — Tab / Ctrl+N)</Text>
        )}
      </Box>
    </Box>
  );
}

interface DisplayMessage {
  heading: string;
  color: string;
  body: string;
}

function MessageBlock({ heading, color, body }: DisplayMessage) {
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Box>
        <Text color={color} bold>{heading}</Text>
      </Box>
      <Box>
        <Text wrap="wrap">{body}</Text>
      </Box>
    </Box>
  );
}

function pickVisibleMessages(
  messages: LaneMessage[],
  bodyHeight: number,
  contentWidth: number
): DisplayMessage[] {
  // Count the same hard wrapping Ink uses, including explicit blank lines,
  // on the capped display text rather than the full saved transcript.
  const rows = (text: string) => text
    ? wrapAnsi(text, contentWidth, { trim: false, hard: true }).split('\n').length
    : 0;

  let used = 0;
  const picked: DisplayMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const { content, role, toolName } = messages[i];
    const heading = truncateForPane(`${prefixOf(role, toolName)} ${labelOf(role, toolName)}`, contentWidth * 4);
    const body = truncateForPane(content, contentWidth * 4);
    const cost = rows(heading) + rows(body) + 1; // block's bottom margin
    // Always show the newest message, even if only its beginning can fit.
    if (used + cost > bodyHeight && picked.length > 0) break;
    picked.push({ heading, body, color: roleColorOf(role) });
    used += cost;
  }
  return picked.reverse();
}

function truncateForPane(s: string, maxChars: number): string {
  if (s.length <= maxChars) return s;
  return s.slice(0, maxChars - 3) + '...';
}

function shortenPath(p: string, max: number): string {
  if (p.length <= max) return p;
  return '…' + p.slice(p.length - (max - 1));
}

function statusColorOf(s: LaneStatus): string {
  switch (s) {
    case 'running':
      return 'yellow';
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

function roleColorOf(role: string): string {
  switch (role) {
    case 'user':
      return 'cyan';
    case 'assistant':
      return 'green';
    case 'tool':
      return 'magenta';
    case 'system':
      return 'yellow';
    default:
      return 'white';
  }
}

function prefixOf(role: string, toolName?: string): string {
  switch (role) {
    case 'user':
      return '›';
    case 'assistant':
      return '◆';
    case 'tool':
      return toolName?.endsWith(':result') ? '◇' : '⚙';
    case 'system':
      return '!';
    default:
      return '·';
  }
}

function labelOf(role: string, toolName?: string): string {
  switch (role) {
    case 'user':
      return 'you';
    case 'assistant':
      return 'claude';
    case 'tool': {
      const t = toolName ?? 'tool';
      return t.endsWith(':result') ? `result(${t.replace(':result', '')})` : t;
    }
    case 'system':
      return 'system';
    default:
      return role;
  }
}
