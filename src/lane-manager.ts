import { EventEmitter } from 'events';
import { isAbsolute, parse, resolve } from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { Lane, type SendOutcome } from './lane.js';
import { LaneConfig, LaneEvent, LaneState, LaneTokenUsage, PersistedLane } from './types.js';
import { saveLane, loadLane, listSavedLanes, deleteSavedLane } from './config.js';
import { expandHome, loadTemplates, selectTemplate, templatesPath } from './templates.js';

export interface LaneManagerOptions {
  claudeExecutable?: string;
  defaultModel?: string;
}

export class LaneManager extends EventEmitter {
  private lanes: Map<string, Lane> = new Map();
  private claudeExecutable?: string;
  private defaultModel?: string;
  // Also guard restores already in flight, or a stop that couldn't be saved.
  private stoppedIds = new Set<string>();
  private activeLaneId: string | null = null;

  constructor(options: LaneManagerOptions = {}) {
    super();
    this.claudeExecutable = options.claudeExecutable;
    this.defaultModel = options.defaultModel;
  }

  createLane(opts: {
    name: string;
    cwd?: string;
    systemPrompt?: string;
    model?: string;
    template?: string;
    bypassPermissions?: boolean;
  }): Lane {
    const id = this.generateId(opts.name);
    if (this.lanes.has(id) || this.stoppedIds.has(id)) {
      throw new Error(`Lane "${opts.name}" already exists`);
    }

    let template = opts.template;
    let cwd = opts.cwd;
    let systemPrompt = opts.systemPrompt;

    if (template) {
      const templates = loadTemplates();
      const tpl = selectTemplate(templates, template);
      if (!tpl) {
        const hint = templates.length > 0
          ? `Available: ${templates.map((t) => t.name).join(', ')}`
          : `No templates defined in ${templatesPath()}`;
        throw new Error(`Unknown template: ${template}. ${hint}`);
      }
      cwd = cwd ?? tpl.cwd;
      systemPrompt = systemPrompt ?? tpl.systemPrompt;
    }

    // Bind new lanes to their launch folder before the cwd reaches either the
    // session or autosave. A later CLI invocation may start somewhere else.
    const launchCwd = expandHome(cwd ?? process.cwd());
    // On Windows a lone root separator is absolute but still uses the
    // current drive; qualify it before saving as well.
    const onCurrentDrive = process.platform === 'win32' && parse(launchCwd).root.length === 1;
    const config: LaneConfig = {
      id,
      name: opts.name,
      cwd: isAbsolute(launchCwd) && !onCurrentDrive ? launchCwd : resolve(launchCwd),
      systemPrompt,
      model: opts.model ?? this.defaultModel,
      template,
      sessionId: uuidv4(),
      bypassPermissions: opts.bypassPermissions ?? false,
    };

    const lane = new Lane(config, { claudeExecutable: this.claudeExecutable });
    this.attachLane(lane);
    lane.start();
    return lane;
  }

  private attachLane(lane: Lane): void {
    lane.on('event', (event: LaneEvent) => {
      this.emit('event', event);
      // Persist on activity, but never on 'killed': killLane deletes the saved
      // state right after, and a racing save would resurrect the lane.
      const shouldSave =
        event.type === 'message' ||
        event.type === 'tokens' ||
        (event.type === 'status' && event.status !== 'killed');
      if (shouldSave) {
        this.persistLane(lane);
      }
    });
    this.lanes.set(lane.id, lane);
    if (!this.activeLaneId) this.activeLaneId = lane.id;
    this.emit('lanes-changed');
  }

  private persistLane(lane: Lane): void {
    saveLane(lane.toPersisted()).catch(() => {
      // best-effort persistence
    });
  }

  async restoreLane(id: string): Promise<Lane | null> {
    const persisted = await loadLane(id);
    if (!persisted || this.stoppedIds.has(persisted.config.id)) return null;
    // A concurrent restore or a differently named copy can point to the same worker.
    const existing = this.lanes.get(persisted.config.id);
    if (existing) return existing;
    return this.startRestoredLane(persisted);
  }

  private startRestoredLane(persisted: PersistedLane): Lane {
    const lane = Lane.fromPersisted(persisted, { claudeExecutable: this.claudeExecutable });
    // Startup can emit "starting" before throwing. Defer any launch-time
    // snapshot until success, then autosave later activity normally.
    let dirty = false;
    const markDirty = () => { dirty = true; };
    lane.on('event', markDirty);
    try {
      lane.start();
    } catch (error) {
      lane.kill();
      throw error;
    } finally {
      lane.off('event', markDirty);
    }
    this.attachLane(lane);
    if (dirty) this.persistLane(lane);
    return lane;
  }

  async restoreAll(
    onLaunchFailure?: () => void,
    onUnavailableSaves?: (count: number) => void,
  ): Promise<number> {
    const all = await listSavedLanes(onUnavailableSaves);
    let count = 0;
    for (const p of all) {
      if (!this.lanes.has(p.config.id) && !this.stoppedIds.has(p.config.id)) {
        try {
          this.startRestoredLane(p);
          count++;
        } catch {
          // One bad launch must not prevent the other saved lanes from opening.
          onLaunchFailure?.();
        }
      }
    }
    return count;
  }

  async killLane(idOrName: string): Promise<boolean> {
    const lane = this.findLane(idOrName);
    if (!lane) return false;
    this.stoppedIds.add(lane.id);
    lane.kill();
    this.forgetLane(lane);
    await deleteSavedLane(lane.id);
    return true;
  }

  private forgetLane(lane: Lane): void {
    this.lanes.delete(lane.id);
    if (this.activeLaneId === lane.id) {
      const remaining = Array.from(this.lanes.keys());
      this.activeLaneId = remaining[0] ?? null;
    }
    this.emit('lanes-changed');
  }

  pauseLane(idOrName: string): boolean {
    const lane = this.findLane(idOrName);
    if (!lane) return false;
    lane.pause();
    return true;
  }

  resumeLane(idOrName: string): boolean {
    const lane = this.findLane(idOrName);
    if (!lane) return false;
    lane.resume();
    return true;
  }

  setActiveLane(idOrName: string): boolean {
    const lane = this.findLane(idOrName);
    if (!lane) return false;
    this.activeLaneId = lane.id;
    this.emit('active-changed', lane.id);
    return true;
  }

  getActiveLane(): Lane | null {
    if (!this.activeLaneId) return null;
    return this.lanes.get(this.activeLaneId) ?? null;
  }

  getLane(idOrName: string): Lane | null {
    return this.findLane(idOrName);
  }

  listLanes(): LaneState[] {
    return Array.from(this.lanes.values()).map((l) => l.getState());
  }

  getTotalTokens(): LaneTokenUsage {
    const total: LaneTokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
    for (const lane of this.lanes.values()) {
      total.input += lane.tokens.input;
      total.output += lane.tokens.output;
      total.cacheRead += lane.tokens.cacheRead;
      total.cacheWrite += lane.tokens.cacheWrite;
      total.costUsd += lane.tokens.costUsd;
    }
    return total;
  }

  bridge(fromName: string, toName: string, message: string): boolean {
    const from = this.findLane(fromName);
    const to = this.findLane(toName);
    if (!from || !to) return false;
    to.injectContext(from.name, message);
    return true;
  }

  sendToActive(input: string): void {
    const lane = this.getActiveLane();
    if (!lane) throw new Error('No active lane. Create one with /new <name>');
    lane.send(input);
  }

  sendTo(idOrName: string, input: string): SendOutcome {
    const lane = this.findLane(idOrName);
    if (!lane) throw new Error(`Lane not found: ${idOrName}`);
    return lane.send(input);
  }

  shutdownAll(): void {
    for (const lane of this.lanes.values()) {
      lane.kill();
    }
    this.lanes.clear();
  }

  private findLane(idOrName: string): Lane | null {
    const byId = this.lanes.get(idOrName);
    if (byId) return byId;
    for (const lane of this.lanes.values()) {
      if (lane.name === idOrName) return lane;
    }
    return null;
  }

  private generateId(name: string): string {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    return `${slug}-${Date.now().toString(36)}`;
  }
}
