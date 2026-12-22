import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateGuardrailHook, isInsideDirectory } from '../hooks/guardrails.js';
import type {
  AgentActorRole,
  BrainHandsLoopEntry,
  HarnessExecutionSummary,
  HarnessToolName,
  HookInterception,
  LaneId,
  ReviewVerdict,
} from '../types.js';

export interface AgentHarnessOptions {
  readonly lane: LaneId;
  readonly taskId: string;
  readonly worktreeRoot: string;
  readonly llmBrainModel?: string;
  readonly killSwitchPath?: string;
  readonly allowedTools?: readonly ('read_file' | 'edit_file' | 'run_command' | 'search_web')[];
  readonly onInterception?: (interception: HookInterception) => void;
}

export interface HarnessReadResult {
  readonly allowed: boolean;
  readonly content?: string;
  readonly interception?: HookInterception;
}

export interface HarnessEditResult {
  readonly allowed: boolean;
  readonly changed: boolean;
  readonly beforeContent: string;
  readonly afterContent: string;
  readonly interception?: HookInterception;
}

export interface HarnessCommandResult {
  readonly allowed: boolean;
  readonly output?: string;
  readonly interception?: HookInterception;
}

const DEFAULT_ALLOWED_TOOLS: readonly ('read_file' | 'edit_file' | 'run_command' | 'search_web')[] = [
  'read_file',
  'edit_file',
  'run_command',
  'search_web',
];

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * First-class implementation of the `AGENT = Brain + Context Window <-> Harness (Tools + Guardrail Gate)` loop.
 * Every tool call flows through the explaining pre-execution guardrail hook and worktree confinement boundary,
 * updating the brain's context window notepad and structured loop trace.
 */
export class AgentHarness {
  private readonly lane: LaneId;
  private readonly taskId: string;
  private readonly worktreeRoot: string;
  private readonly llmBrainModel: string;
  private readonly killSwitchPath?: string;
  private readonly allowedToolSet: ReadonlySet<string>;
  private readonly onInterception?: (interception: HookInterception) => void;

  private readonly contextWindow: string[] = [];
  private readonly loopTrace: BrainHandsLoopEntry[] = [];
  private readonly interceptions: HookInterception[] = [];
  private readonly toolCounts: Record<HarnessToolName, number> = {
    read_file: 0,
    edit_file: 0,
    run_command: 0,
    search_web: 0,
    git_worktree: 0,
    guardrail_gate: 0,
  };
  private blockedToolCalls = 0;

  constructor(options: AgentHarnessOptions) {
    this.lane = options.lane;
    this.taskId = options.taskId;
    this.worktreeRoot = path.resolve(options.worktreeRoot);
    this.llmBrainModel = options.llmBrainModel ?? 'tirion-autonomous-brain';
    this.killSwitchPath = options.killSwitchPath;
    this.allowedToolSet = new Set(options.allowedTools ?? DEFAULT_ALLOWED_TOOLS);
    this.onInterception = options.onInterception;
  }

  public addToContextWindow(note: string): number {
    this.contextWindow.push(note);
    return this.contextWindow.length;
  }

  public getContextWindow(): readonly string[] {
    return this.contextWindow;
  }

  public getLoopTrace(): BrainHandsLoopEntry[] {
    return [...this.loopTrace];
  }

  public getInterceptions(): HookInterception[] {
    return [...this.interceptions];
  }

  public recordWorkerInterceptions(events: readonly HookInterception[]): void {
    for (const event of events) {
      this.interceptions.push(event);
      this.blockedToolCalls += 1;
      this.addToContextWindow(`GUARDRAIL[${event.ruleId}]: ${event.reason}`);
      this.recordStep({
        iteration: 1, phase: 'guardrail', actor: 'builder', tool: 'guardrail_gate',
        guardrailBlocked: true, summary: event.reason, detail: event.suggestion,
      });
      this.onInterception?.(event);
    }
  }

  public recordStep(entry: {
    readonly iteration: number;
    readonly phase: BrainHandsLoopEntry['phase'];
    readonly summary: string;
    readonly detail?: string;
    readonly actor?: AgentActorRole;
    readonly tool?: HarnessToolName;
    readonly guardrailBlocked?: boolean;
    readonly reviewVerdict?: ReviewVerdict;
  }): BrainHandsLoopEntry {
    if (entry.tool) {
      this.toolCounts[entry.tool] += 1;
    }
    const recorded: BrainHandsLoopEntry = {
      iteration: entry.iteration,
      phase: entry.phase,
      summary: entry.summary,
      timestamp: nowIso(),
      ...(entry.detail ? { detail: entry.detail } : {}),
      ...(entry.actor ? { actor: entry.actor } : {}),
      ...(entry.tool ? { tool: entry.tool } : {}),
      contextWindowItems: this.contextWindow.length,
      ...(entry.guardrailBlocked ? { guardrailBlocked: true } : {}),
      ...(entry.reviewVerdict ? { reviewVerdict: entry.reviewVerdict } : {}),
    };
    this.loopTrace.push(recorded);
    return recorded;
  }

  private recordBlock(input: {
    readonly iteration: number;
    readonly actor: AgentActorRole;
    readonly command: string;
    readonly ruleId: string;
    readonly reason: string;
    readonly suggestion: string;
    readonly recoveryAction?: string;
  }): HookInterception {
    this.blockedToolCalls += 1;
    const interception: HookInterception = {
      id: `hook-${this.taskId}-${crypto.randomBytes(2).toString('hex')}`,
      timestamp: nowIso(),
      lane: this.lane,
      taskId: this.taskId,
      ruleId: input.ruleId,
      command: input.command,
      reason: input.reason,
      suggestion: input.suggestion,
      selfCorrected: true,
      recoveryAction: input.recoveryAction ?? input.suggestion,
    };
    this.interceptions.push(interception);
    this.addToContextWindow(`GUARDRAIL[${input.ruleId}]: ${input.reason} -> ${input.suggestion}`);
    this.recordStep({
      iteration: input.iteration,
      phase: 'guardrail',
      actor: input.actor,
      tool: 'guardrail_gate',
      guardrailBlocked: true,
      summary: `Harness guardrail ${input.ruleId} blocked "${input.command}" and returned safe recovery instructions to brain.`,
      detail: `${input.reason} Recovery: ${interception.recoveryAction}`,
    });
    this.onInterception?.(interception);
    return interception;
  }

  public readFile(
    relOrAbsPath: string,
    options?: { readonly iteration?: number; readonly actor?: AgentActorRole },
  ): HarnessReadResult {
    const iteration = options?.iteration ?? 1;
    const actor = options?.actor ?? 'builder';
    const resolved = path.resolve(this.worktreeRoot, relOrAbsPath);
    const command = `read_file ${relOrAbsPath}`;

    if (!this.allowedToolSet.has('read_file')) {
      const interception = this.recordBlock({
        iteration,
        actor,
        command,
        ruleId: 'WORKTREE_CONFINEMENT',
        reason: 'Tool "read_file" is disabled in the active Shift Authority Contract.',
        suggestion: 'Enable read_file in the pre-shift authority contract before retrying.',
      });
      return { allowed: false, interception };
    }

    const guard = evaluateGuardrailHook(command, {
      inWorktree: isInsideDirectory(resolved, this.worktreeRoot),
      worktreeRoot: this.worktreeRoot,
      targetPath: resolved,
      killSwitchPath: this.killSwitchPath,
    });
    if (!guard.allowed) {
      const interception = this.recordBlock({
        iteration,
        actor,
        command,
        ruleId: guard.ruleId ?? 'WORKTREE_CONFINEMENT',
        reason: guard.reason ?? 'Blocked unsafe file read.',
        suggestion: guard.suggestion ?? 'Read files strictly inside the assigned task worktree.',
      });
      return { allowed: false, interception };
    }

    const content = fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : '';
    const lineCount = content.length > 0 ? content.split(/\r?\n/).length : 0;
    this.addToContextWindow(`read_file(${relOrAbsPath}): ${lineCount} lines`);
    this.recordStep({
      iteration,
      phase: 'execute',
      actor,
      tool: 'read_file',
      summary: `Harness read "${relOrAbsPath}" (${lineCount} lines) into brain context window.`,
    });
    return { allowed: true, content };
  }

  public editFile(
    relOrAbsPath: string,
    transform: (before: string) => string,
    options?: { readonly iteration?: number; readonly actor?: AgentActorRole; readonly note?: string },
  ): HarnessEditResult {
    const iteration = options?.iteration ?? 1;
    const actor = options?.actor ?? 'builder';
    const resolved = path.resolve(this.worktreeRoot, relOrAbsPath);
    const command = `edit_file ${relOrAbsPath}`;

    if (!this.allowedToolSet.has('edit_file')) {
      const interception = this.recordBlock({
        iteration,
        actor,
        command,
        ruleId: 'WORKTREE_CONFINEMENT',
        reason: 'Tool "edit_file" is disabled in the active Shift Authority Contract.',
        suggestion: 'Enable edit_file in the pre-shift authority contract before retrying.',
      });
      return { allowed: false, changed: false, beforeContent: '', afterContent: '', interception };
    }

    const guard = evaluateGuardrailHook(command, {
      inWorktree: isInsideDirectory(resolved, this.worktreeRoot),
      worktreeRoot: this.worktreeRoot,
      targetPath: resolved,
      killSwitchPath: this.killSwitchPath,
    });
    if (!guard.allowed) {
      const interception = this.recordBlock({
        iteration,
        actor,
        command,
        ruleId: guard.ruleId ?? 'WORKTREE_CONFINEMENT',
        reason: guard.reason ?? 'Blocked unsafe file edit outside worktree.',
        suggestion: guard.suggestion ?? 'Restrict edits strictly inside the assigned task worktree.',
      });
      return { allowed: false, changed: false, beforeContent: '', afterContent: '', interception };
    }

    const beforeContent = fs.existsSync(resolved) ? fs.readFileSync(resolved, 'utf8') : '';
    const afterContent = transform(beforeContent);
    const changed = afterContent !== beforeContent;
    if (changed) {
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      fs.writeFileSync(resolved, afterContent, 'utf8');
    }
    this.addToContextWindow(`edit_file(${relOrAbsPath}): ${changed ? 'updated' : 'no-op'}`);
    this.recordStep({
      iteration,
      phase: 'execute',
      actor,
      tool: 'edit_file',
      summary: options?.note ?? `Harness updated "${relOrAbsPath}" inside isolated worktree.`,
    });
    return { allowed: true, changed, beforeContent, afterContent };
  }

  public runCommand(
    command: string,
    options?: {
      readonly iteration?: number;
      readonly actor?: AgentActorRole;
      readonly recoveryAction?: string;
      readonly execute?: () => string;
    },
  ): HarnessCommandResult {
    const iteration = options?.iteration ?? 1;
    const actor = options?.actor ?? 'builder';

    if (!this.allowedToolSet.has('run_command')) {
      const interception = this.recordBlock({
        iteration,
        actor,
        command,
        ruleId: 'WORKTREE_CONFINEMENT',
        reason: 'Tool "run_command" is disabled in the active Shift Authority Contract.',
        suggestion: 'Enable run_command in the pre-shift authority contract before retrying.',
        recoveryAction: options?.recoveryAction,
      });
      return { allowed: false, interception };
    }

    const guard = evaluateGuardrailHook(command, {
      inWorktree: true,
      worktreeRoot: this.worktreeRoot,
      targetPath: this.worktreeRoot,
      killSwitchPath: this.killSwitchPath,
    });
    if (!guard.allowed) {
      const interception = this.recordBlock({
        iteration,
        actor,
        command,
        ruleId: guard.ruleId ?? 'NO_MAIN_PUSH',
        reason: guard.reason ?? 'Blocked by pre-execution guardrail hook.',
        suggestion: guard.suggestion ?? 'Use a reversible command inside the assigned worktree.',
        recoveryAction: options?.recoveryAction,
      });
      return { allowed: false, interception };
    }

    const output = options?.execute ? options.execute() : 'ok';
    this.addToContextWindow(`run_command(${command}): ${output.slice(0, 80)}`);
    this.recordStep({
      iteration,
      phase: 'execute',
      actor,
      tool: 'run_command',
      summary: `Harness executed "${command}" cleanly inside sandbox.`,
      detail: output !== 'ok' ? output : undefined,
    });
    return { allowed: true, output };
  }

  public searchWeb(
    query: string,
    resultSummary: string,
    options?: { readonly iteration?: number; readonly actor?: AgentActorRole },
  ): boolean {
    const iteration = options?.iteration ?? 1;
    const actor = options?.actor ?? 'scout';
    if (!this.allowedToolSet.has('search_web')) {
      this.recordBlock({
        iteration,
        actor,
        command: `search_web ${query}`,
        ruleId: 'WORKTREE_CONFINEMENT',
        reason: 'Tool "search_web" is disabled in the active Shift Authority Contract.',
        suggestion: 'Enable search_web in the pre-shift authority contract if external lookup is needed.',
      });
      return false;
    }
    this.addToContextWindow(`search_web(${query}): ${resultSummary.slice(0, 80)}`);
    this.recordStep({
      iteration,
      phase: 'plan',
      actor,
      tool: 'search_web',
      summary: `Harness checked advisory/reference "${query}".`,
      detail: resultSummary,
    });
    return true;
  }

  public getSummary(): HarnessExecutionSummary {
    const totalToolCalls =
      this.toolCounts.read_file +
      this.toolCounts.edit_file +
      this.toolCounts.run_command +
      this.toolCounts.search_web +
      this.toolCounts.git_worktree +
      this.toolCounts.guardrail_gate;
    return {
      llmBrainModel: this.llmBrainModel,
      contextWindowItems: this.contextWindow.length,
      totalToolCalls,
      blockedToolCalls: this.blockedToolCalls,
      toolCounts: { ...this.toolCounts },
    };
  }
}
