import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { agent, createOmega, defineTeam, tool, type AgentWorkflow, type OmegaApp } from '@future-agi/omega-core';
import { InMemoryMemoryStore, createMemoryRecord } from '@future-agi/omega-memory';
import { evaluateGuardrailHook } from '../hooks/guardrails.js';
import { scanLocalSonarIssues } from '../sonar/client.js';

export interface NightShiftCrewBundle {
  readonly app: OmegaApp;
  readonly team: AgentWorkflow;
  readonly memory: InMemoryMemoryStore;
  readonly recordShiftLearning: (input: {
    readonly lane: string;
    readonly taskId: string;
    readonly summary: string;
    readonly outcome: string;
  }) => Promise<void>;
}

interface PersistedLearningEntry {
  readonly id: string;
  readonly lane: string;
  readonly taskId: string;
  readonly outcome: string;
  readonly summary: string;
  readonly recordedAt: string;
}

function loadExistingLearnings(memoryFile: string): PersistedLearningEntry[] {
  if (!fs.existsSync(memoryFile)) {
    return [];
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(memoryFile, 'utf8')) as {
      records?: PersistedLearningEntry[];
    };
    return Array.isArray(parsed.records) ? [...parsed.records] : [];
  } catch {
    return [];
  }
}

export function createNightShiftTeam(options?: {
  readonly memoryPath?: string;
  readonly model?: string;
  readonly killSwitchPath?: string;
}): NightShiftCrewBundle {
  const memoryFile = path.resolve(
    options?.memoryPath ?? path.join(process.cwd(), '.omega', 'checkpoints', 'shift-memory.json'),
  );
  const memory = new InMemoryMemoryStore();
  const persistedEntries: PersistedLearningEntry[] = loadExistingLearnings(memoryFile);
  let persistQueue: Promise<void> = Promise.resolve();
  const modelName = options?.model ?? 'echo';

  const scanSonarTool = tool({
    name: 'scan_sonar_issues',
    description: 'Scan a target directory for SonarQube bugs, vulnerabilities, and code smells.',
    inputSchema: {
      targetDir: 'string',
    },
    execute: async (input) => {
      const targetDir = typeof input.targetDir === 'string' ? input.targetDir : process.cwd();
      const issues = scanLocalSonarIssues(targetDir);
      return { issueCount: issues.length, issues: issues.map((i) => `${i.rule}@${i.component}:${i.line}`) };
    },
  });

  const checkGuardrailTool = tool({
    name: 'check_guardrail',
    description: 'Validate any shell or git command through Night Shift pre-execution guardrails.',
    inputSchema: {
      action: 'string',
      inWorktree: 'boolean',
    },
    execute: async (input) => {
      const action = typeof input.action === 'string' ? input.action : '';
      const inWorktree = input.inWorktree === true;
      const result = evaluateGuardrailHook(action, {
        inWorktree,
        killSwitchPath: options?.killSwitchPath,
      });
      return {
        allowed: result.allowed,
        ruleId: result.ruleId ?? null,
        reason: result.reason ?? null,
        suggestion: result.suggestion ?? null,
      };
    },
  });

  const scoutAgent = agent({
    id: 'nightshift-scout',
    name: 'Scout',
    model: modelName,
    description: 'Triages SonarQube findings, flaky tests, CVEs, and GitHub issues.',
    instructions:
      'Inspect incoming engineering backlog across all 4 lanes, prioritize deterministic high-signal fixes, and hand off bounded tasks to Solver.',
    tools: [scanSonarTool],
  });

  const solverAgent = agent({
    id: 'nightshift-solver',
    name: 'Solver',
    model: modelName,
    description: 'Delegates code changes inside isolated worktrees to supervised Tirion workers.',
    instructions:
      'Check every mutating action with check_guardrail before execution, apply minimal fixes in isolated git worktrees, and preserve strict test discipline.',
    tools: [checkGuardrailTool],
  });

  const verifierAgent = agent({
    id: 'nightshift-verifier',
    name: 'Verifier',
    model: modelName,
    description: 'Enforces build, test, and SonarQube Quality Gate admission before any draft PR is emitted.',
    instructions:
      'Reject any task lacking mechanical proof (tests green + SonarQube Quality Gate OK) and emit an honest morning briefing verdict.',
    tools: [scanSonarTool],
  });

  const team = defineTeam({
    id: 'night-shift-crew',
    name: 'Night Shift Crew',
    description: 'Scout -> Solver -> Verifier overnight engineering team',
    agents: [scoutAgent, solverAgent, verifierAgent],
    handoff: 'input-and-previous',
    protocol: 'handoff-review',
  });

  const app = createOmega({
    agents: [scoutAgent, solverAgent, verifierAgent],
    tools: [scanSonarTool, checkGuardrailTool],
    memory,
  });

  return {
    app,
    team,
    memory,
    async recordShiftLearning(input) {
      const executeWrite = async (): Promise<void> => {
        const record = createMemoryRecord({
          scope: 'workspace',
          workspaceId: 'night-shift',
          kind: 'episodic',
          content: `[${input.lane}/${input.taskId}] ${input.outcome}: ${input.summary}`,
          importance: 0.75,
          tags: ['night-shift', input.lane, input.outcome],
        });
        await memory.put(record);
        persistedEntries.push({
          id: record.id,
          lane: input.lane,
          taskId: input.taskId,
          outcome: input.outcome,
          summary: input.summary,
          recordedAt: new Date().toISOString(),
        });
        fs.mkdirSync(path.dirname(memoryFile), { recursive: true });
        const tmp = `${memoryFile}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ records: persistedEntries }, null, 2), 'utf8');
        fs.renameSync(tmp, memoryFile);
      };
      const next = persistQueue.then(executeWrite, executeWrite);
      persistQueue = next.then(
        () => undefined,
        () => undefined,
      );
      await next;
    },
  };
}
