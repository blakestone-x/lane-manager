import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';
import {
  LaneConfig,
  LaneState,
  LaneStatus,
  LaneMessage,
  LaneTokenUsage,
  SavedLaneTokenUsage,
  LaneEvent,
  PersistedLane,
} from './types.js';
import type { LaneLimitNotice } from './rate-limit.js';
import { savedUsage } from './config.js';
import { ClaudeSession, ClaudeSessionEvent } from './claude-session.js';

interface LaneDeps {
  /** Optional path to a Claude Code executable; the Agent SDK's bundled runtime is the default. */
  claudeExecutable?: string;
}

type DispatchOutcome = 'sent' | 'failed';
export type SendOutcome = DispatchOutcome | 'queued';
type PendingInput = { text: string; outcome?: DispatchOutcome };

export class Lane extends EventEmitter {
  public readonly id: string;
  public name: string;
  public cwd: string;
  public systemPrompt?: string;
  public model?: string;
  public template?: string;
  public sessionId: string;
  public bypassPermissions: boolean;

  public status: LaneStatus = 'idle';
  public messages: LaneMessage[] = [];
  public tokens: LaneTokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
  public createdAt: number;
  public lastActivity: number | null;
  public errorMessage?: string;

  private deps: LaneDeps;
  private session: ClaudeSession | null = null;
  private pendingInputs: PendingInput[] = [];
  private resumeOnStart = false;
  private sessionEstablished = false;
  // Current-process arithmetic can count a known subtotal, but no future
  // turn supplies the missing historical portion of a cumulative measure.
  private unknownSavedUsage: (keyof LaneTokenUsage)[] = [];
  private paused = false;
  private rateLimits = new Map<string | null, LaneLimitNotice>();
  private toolNameByUseId: Map<string, string> = new Map();

  constructor(config: LaneConfig, deps: LaneDeps) {
    super();
    this.id = config.id;
    this.name = config.name;
    this.cwd = config.cwd;
    this.systemPrompt = config.systemPrompt;
    this.model = config.model;
    this.template = config.template;
    this.sessionId = config.sessionId;
    this.bypassPermissions = config.bypassPermissions;
    this.createdAt = Date.now();
    this.lastActivity = Date.now();
    this.deps = deps;
  }

  static fromPersisted(p: PersistedLane, deps: LaneDeps): Lane {
    // Only resume sessions Claude Code actually wrote to disk (at least one
    // completed turn). Anything else gets a fresh session id.
    const established = p.sessionEstablished === true && Boolean(p.config.sessionId);
    const config: LaneConfig = {
      id: p.config.id,
      name: p.config.name,
      cwd: p.config.cwd,
      systemPrompt: p.config.systemPrompt,
      model: p.config.model,
      template: p.config.template,
      sessionId: established ? p.config.sessionId : uuidv4(),
      bypassPermissions: p.config.bypassPermissions ?? false,
    };
    const lane = new Lane(config, deps);
    lane.messages = p.messages ?? [];
    // Numeric live counters retain every valid sibling, plus observed new usage.
    const usage = savedUsage(p.tokens);
    lane.tokens = {
      input: usage.input ?? 0,
      output: usage.output ?? 0,
      cacheRead: usage.cacheRead ?? 0,
      cacheWrite: usage.cacheWrite ?? 0,
      costUsd: usage.costUsd ?? 0,
    };
    lane.unknownSavedUsage = (Object.keys(usage) as (keyof LaneTokenUsage)[])
      .filter(key => usage[key] === null);
    lane.createdAt = p.createdAt ?? Date.now();
    // Restoring does not create transcript activity for a legacy save.
    lane.lastActivity = p.lastActivity ?? null;
    lane.resumeOnStart = established;
    lane.sessionEstablished = established;
    return lane;
  }

  toPersisted(): PersistedLane {
    const tokens: SavedLaneTokenUsage = { ...this.tokens };
    for (const key of this.unknownSavedUsage) tokens[key] = null;
    return {
      config: this.toConfig(),
      messages: this.messages,
      tokens,
      createdAt: this.createdAt,
      lastActivity: this.lastActivity,
      sessionEstablished: this.sessionEstablished,
    };
  }

  toConfig(): LaneConfig {
    return {
      id: this.id,
      name: this.name,
      cwd: this.cwd,
      systemPrompt: this.systemPrompt,
      model: this.model,
      template: this.template,
      sessionId: this.sessionId,
      bypassPermissions: this.bypassPermissions,
    };
  }

  getState(): LaneState {
    return {
      ...this.toConfig(),
      status: this.status,
      messages: this.messages,
      tokens: this.tokens,
      createdAt: this.createdAt,
      lastActivity: this.lastActivity,
      errorMessage: this.errorMessage,
      rateLimits: [...this.rateLimits.values()],
    };
  }

  start(): void {
    if (this.session) return;
    this.rateLimits.clear();
    this.setStatus('starting');
    const session = new ClaudeSession({
      cwd: this.cwd,
      sessionId: this.sessionId,
      systemPrompt: this.systemPrompt,
      model: this.model,
      bypassPermissions: this.bypassPermissions,
      resume: this.resumeOnStart,
      claudeExecutable: this.deps.claudeExecutable,
    });
    this.session = session;
    session.on('event', (e: ClaudeSessionEvent) => {
      if (e.type !== 'rate_limit' || this.session === session) this.handleSessionEvent(e);
    });
    session.start();
  }

  private handleSessionEvent(e: ClaudeSessionEvent): void {
    switch (e.type) {
      case 'rate_limit': {
        const { status, bucket, resetMs, utilization } = e.signal;
        if (status === 'allowed') {
          if (bucket === null || !this.rateLimits.delete(bucket)) return;
        } else {
          const previous = this.rateLimits.get(bucket);
          if (previous?.status === status && previous.resetMs === resetMs && previous.utilization === utilization) return;
          this.rateLimits.delete(bucket);
          this.rateLimits.set(bucket, { status, bucket, resetMs, utilization });
        }
        this.emitEvent({ type: 'rate_limit', laneId: this.id });
        return;
      }

      case 'ready':
        this.setStatus(this.paused ? 'paused' : 'idle');
        this.flushPending();
        return;
      case 'assistant_text':
        this.addMessage({ role: 'assistant', content: e.text, timestamp: Date.now() });
        return;
      case 'tool_use':
        this.toolNameByUseId.set(e.id, e.toolName);
        this.emitEvent({ type: 'tool_use', laneId: this.id, toolName: e.toolName, input: e.input });
        this.addMessage({
          role: 'tool',
          content: formatToolCall(e.toolName, e.input),
          timestamp: Date.now(),
          toolName: e.toolName,
        });
        return;
      case 'tool_result': {
        const name = this.toolNameByUseId.get(e.toolUseId) ?? 'tool';
        this.toolNameByUseId.delete(e.toolUseId);
        this.emitEvent({ type: 'tool_result', laneId: this.id, toolName: name, output: e.output });
        this.addMessage({
          role: 'tool',
          content: truncate(e.output, 600),
          timestamp: Date.now(),
          toolName: `${name}:result`,
        });
        return;
      }
      case 'turn_complete':
        // Claude Code has written the session to disk; it is now resumable.
        this.sessionEstablished = true;
        this.resumeOnStart = true;
        this.tokens.input += e.usage.input;
        this.tokens.output += e.usage.output;
        this.tokens.cacheRead += e.usage.cacheRead;
        this.tokens.cacheWrite += e.usage.cacheWrite;
        this.tokens.costUsd += e.usage.costUsd;
        this.emitEvent({ type: 'tokens', laneId: this.id, tokens: { ...this.tokens } });
        if (e.error) {
          // The turn failed, but the operator's pause still holds the queue.
          this.setStatus(this.paused ? 'paused' : 'error', `Turn ended with ${e.error}`);
          this.addMessage({
            role: 'system',
            content: `Turn ended: ${e.error}`,
            timestamp: Date.now(),
          });
        } else {
          this.setStatus(this.paused ? 'paused' : 'idle');
        }
        this.flushPending();
        return;
      case 'stderr':
        if (/error|fatal|unauthor/i.test(e.line)) {
          this.addMessage({
            role: 'system',
            content: e.line.slice(0, 500),
            timestamp: Date.now(),
          });
        }
        return;
      case 'stream_end':
        this.session = null;
        // The reader already reported a thrown error. Intentional shutdown
        // needs no new transcript entry or failed-turn status.
        if (e.reason !== 'eof' || this.status === 'killed') return;
        this.setStatus('error', 'Claude session stream ended');
        if (e.pendingTurn) {
          // Local admission did not prove worker receipt or a completed turn.
          // Only inputs still in the lane queue are eligible for dispatch.
          this.addMessage({
            role: 'system',
            content: 'Session ended before this turn finished. Lane Manager did not resend the input.',
            timestamp: Date.now(),
          });
        }
        return;
      case 'exit':
        if (this.status !== 'killed') {
          this.setStatus('error', `claude exited (code=${e.code ?? 'null'})`);
        }
        this.session = null;
        return;
      case 'error':
        this.setStatus('error', e.message);
        this.addMessage({
          role: 'system',
          content: `ERROR: ${e.message}`,
          timestamp: Date.now(),
        });
        return;
    }
  }

  getQueuedInputCount(): number {
    return this.pendingInputs.length;
  }

  send(userInput: string): SendOutcome {
    if (this.status === 'killed') return 'failed';
    this.addMessage({ role: 'user', content: userInput, timestamp: Date.now() });

    // Pausing keeps the queue local even after the worker exits. Only an
    // explicit resume may try to restart a paused lane.
    if (this.paused) {
      this.pendingInputs.push({ text: userInput });
      return 'queued';
    }

    if (!this.session) {
      const pending: PendingInput = { text: userInput };
      this.pendingInputs.push(pending);
      try {
        this.restart();
      } catch {
        // A failed send must not be replayed when an operator resumes later.
        // Retain older queued inputs that were never attempted.
        const index = this.pendingInputs.indexOf(pending);
        if (index !== -1) this.pendingInputs.splice(index, 1);
        return pending.outcome ?? 'failed';
      }
      // Readiness may fire during restart and drain this input immediately.
      return pending.outcome ?? 'queued';
    }

    if (this.pendingInputs.length > 0 || !this.session.isReady() || this.session.isRunning()) {
      const pending: PendingInput = { text: userInput };
      this.pendingInputs.push(pending);
      // An earlier rejection may have left the session idle with queued work.
      // Give the oldest pending message the next available turn.
      this.flushPending();
      return pending.outcome ?? 'queued';
    }

    return this.dispatch(this.session, userInput);
  }

  private dispatch(session: ClaudeSession, input: string): DispatchOutcome {
    try {
      session.sendUserMessage(input);
      this.setStatus('running');
      return 'sent';
    } catch (error) {
      this.setStatus('error', error instanceof Error ? error.message : String(error));
      return 'failed';
    }
  }

  private flushPending(): void {
    if (this.paused) return;
    if (!this.session || !this.session.isReady() || this.session.isRunning()) return;
    const next = this.pendingInputs.shift();
    if (!next?.text) return;
    next.outcome = this.dispatch(this.session, next.text);
  }

  pause(): void {
    this.paused = true;
    if (this.session?.isRunning()) this.session.interrupt();
    this.setStatus('paused');
  }

  private restart(): void {
    try {
      this.start();
    } catch (error) {
      // start() may have installed a session before throwing. Release only
      // that failed restart, so the operator can retry the existing lane.
      const failed = this.session;
      this.session = null;
      failed?.removeAllListeners('event');
      failed?.shutdown();
      this.setStatus('error', 'Could not restart the session');
      throw error;
    }
  }

  resume(): void {
    const wasPaused = this.paused;
    this.paused = false;
    if (!this.session) {
      try {
        this.restart();
      } catch (error) {
        // The failed launch is visible, but it did not release the pause
        // or give later sends permission to restart the session.
        this.paused = wasPaused;
        throw error;
      }
      return;
    }
    if (this.status === 'paused') {
      // Interrupt completion is asynchronous. Resuming can reopen the queue
      // before the old turn has finished.
      const status = !this.session.isReady() ? 'starting' : this.session.isRunning() ? 'running' : 'idle';
      this.setStatus(status);
    }
    this.flushPending();
  }

  kill(): void {
    this.paused = true;
    if (this.session) {
      this.session.shutdown();
      this.session = null;
    }
    this.setStatus('killed');
    this.removeAllListeners();
  }

  injectContext(fromLane: string, message: string): SendOutcome {
    const content = `(Context bridge from lane "${fromLane}"): ${message}`;
    this.addMessage({
      role: 'system',
      content: `[Bridge input from "${fromLane}"] ${message}`,
      timestamp: Date.now(),
    });
    return this.send(content);
  }

  private setStatus(status: LaneStatus, error?: string): void {
    this.status = status;
    this.errorMessage = error;
    this.emitEvent({ type: 'status', laneId: this.id, status, error });
  }

  private emitEvent(event: LaneEvent): void {
    this.emit('event', event);
  }

  private addMessage(msg: LaneMessage): void {
    this.messages.push(msg);
    this.lastActivity = Date.now();
    this.emitEvent({ type: 'message', laneId: this.id, message: msg });
  }
}

function formatToolCall(name: string, input: unknown): string {
  let preview: string;
  try {
    preview = JSON.stringify(input);
  } catch {
    preview = String(input);
  }
  const trimmed = preview.length > 140 ? preview.slice(0, 137) + '...' : preview;
  return `→ ${name}(${trimmed})`;
}

function truncate(s: string, n: number): string {
  if (s.length <= n) return s;
  return s.slice(0, n) + `\n... (${s.length - n} more chars)`;
}
