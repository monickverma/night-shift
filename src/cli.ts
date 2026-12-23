import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { loadConfig, loadDotEnv, type NightShiftConfig } from './config.js';
import { startDashboardServer } from './dashboard/server.js';
import { isKillSwitchActive } from './hooks/guardrails.js';
import { ShiftLogger } from './logging/shift-logger.js';
import {
  ALL_DELIVERY_CHANNELS,
  deliverMorningBriefing,
  getDeliveryChannelStatus,
} from './report/delivery.js';
import { generateMorningBriefing } from './report/morning-briefing.js';
import {
  answerMorningDecision,
  buildMorningDecisions,
  promoteDecisionsToAuthorityContract,
} from './report/morning-decisions.js';
import type { DeliveryBatchResult, DeliveryChannel, ExecutionMode, ShiftState } from './types.js';
import { verifyProofToRuntimeConformance } from './verification/conformance.js';
import {
  runExhaustiveModelCheck,
  verifyPlantedBugDetection,
} from './verification/model-checker.js';
import {
  clearAuthorityContract,
  loadAuthorityContract,
  lockAuthorityContract,
  scanPreShiftDecisions,
} from './workflows/authority-contract.js';
import {
  loadPersistedShift,
  resumeNightShift,
  runNightShift,
  verifyAnTTProofReceipt,
} from './workflows/orchestrator.js';

function getArgValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) {
    return undefined;
  }
  return args[idx + 1];
}

function parseExecutionModeFlag(args: readonly string[]): ExecutionMode | undefined {
  const raw = getArgValue(args, '--execution-mode');
  if (raw === 'parallel' || raw === 'sequential') {
    return raw;
  }
  if (raw !== undefined) {
    throw new Error(`Invalid --execution-mode "${raw}". Supported: parallel, sequential.`);
  }
  if (args.includes('--sequential')) {
    return 'sequential';
  }
  if (args.includes('--parallel')) {
    return 'parallel';
  }
  return undefined;
}

function parseChannelList(raw?: string): DeliveryChannel[] | undefined {
  if (!raw) {
    return undefined;
  }
  const valid = new Set<string>(ALL_DELIVERY_CHANNELS);
  const parsed = raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (parsed.length === 0) {
    return undefined;
  }
  const invalid = parsed.filter((entry) => !valid.has(entry));
  if (invalid.length > 0) {
    throw new Error(
      `Invalid delivery channel(s): ${invalid.join(', ')}. Supported: ${ALL_DELIVERY_CHANNELS.join(', ')}.`,
    );
  }
  return parsed as DeliveryChannel[];
}

function printDeliveryReceipt(receipt: DeliveryBatchResult): void {
  const modeLabel = receipt.dryRun ? ' (DRY RUN)' : '';
  console.log(`\n[DELIVER] Shift ${receipt.shiftId}${modeLabel}`);
  for (const res of receipt.results) {
    const statusTag = res.status.toUpperCase().padEnd(7);
    const extra = res.error ? ` — ${res.error}` : '';
    console.log(`  - ${res.channel.padEnd(7)} [${statusTag}] ${res.target}: ${res.detail}${extra}`);
  }
}

async function maybeDeliverBriefing(
  state: ShiftState,
  config: NightShiftConfig,
  args: readonly string[],
): Promise<void> {
  const dryRun = args.includes('--deliver-dry-run');
  const explicitDeliver = args.includes('--deliver') || dryRun;
  const autoDeliver =
    process.env.NIGHTSHIFT_AUTO_DELIVER === 'true' ||
    Boolean(config.reporting.delivery?.autoSendOnShiftComplete);

  if (!explicitDeliver && !autoDeliver) {
    return;
  }

  const logger = new ShiftLogger(path.resolve(process.cwd(), config.reporting.logFile));
  const channels = parseChannelList(getArgValue(args, '--channels'));
  const receipt = await deliverMorningBriefing(state, {
    config: config.reporting.delivery,
    channels,
    dryRun,
    outputDir: path.resolve(process.cwd(), config.reporting.outputDir),
    logger,
  });
  printDeliveryReceipt(receipt);
}

async function runDeliverCommand(args: readonly string[], config: NightShiftConfig): Promise<void> {
  if (args.includes('--status')) {
    const statuses = getDeliveryChannelStatus(config.reporting.delivery);
    console.log('\n[DELIVER] Morning Report Delivery Channels');
    for (const s of statuses) {
      const readiness = s.enabled && s.configured ? 'READY' : s.enabled ? 'UNCONFIGURED' : 'DISABLED';
      console.log(`  - ${s.channel.padEnd(7)} [${readiness}] provider=${s.provider} target=${s.target}`);
    }
    return;
  }

  const persisted = loadPersistedShift(config.authority.checkpointDir, getArgValue(args, '--shift-id'));
  if (!persisted) {
    throw new Error('No shift state found. Run `npm run demo` first.');
  }

  const channels = parseChannelList(getArgValue(args, '--channels'));
  const dryRun = args.includes('--dry-run');
  const logger = new ShiftLogger(path.resolve(process.cwd(), config.reporting.logFile));
  const receipt = await deliverMorningBriefing(persisted.state, {
    config: config.reporting.delivery,
    channels,
    dryRun,
    outputDir: path.resolve(process.cwd(), config.reporting.outputDir),
    logger,
  });
  printDeliveryReceipt(receipt);
  console.log(`  - Receipts saved: ${path.resolve(process.cwd(), config.reporting.outputDir, 'delivery-receipts.json')}`);

  if (!receipt.allSucceeded) {
    throw new Error('One or more Morning Report delivery channels failed.');
  }
}

function runVerifyProofsCommand(): void {
  const modelReport = runExhaustiveModelCheck();
  const plantedReport = verifyPlantedBugDetection();
  const antt = verifyAnTTProofReceipt(process.cwd());
  const conformance = verifyProofToRuntimeConformance(process.cwd());
  const invariantsPassed = modelReport.invariants.filter((inv) => inv.passed).length;
  const plantedCaught = plantedReport.results.filter((res) => res.caught).length;

  console.log('\n[VERIFY-PROOFS] Night Shift Formal Mathematical Verification');
  console.log('------------------------------------------------------------');
  console.log(
    `  Exhaustive BFS Model Check : ${modelReport.passed ? 'PASS' : modelReport.truncated ? 'TRUNCATED' : 'FAIL'} ` +
      `(${modelReport.statesExplored.toLocaleString('en-US')} states, ` +
      `${modelReport.transitionsChecked.toLocaleString('en-US')} transitions, ` +
      `${invariantsPassed}/${modelReport.invariants.length} invariants, ` +
      `${modelReport.counterexamples.length} counterexamples, ` +
      `truncated=${modelReport.truncated}, ${modelReport.durationMs}ms)`,
  );
  for (const inv of modelReport.invariants) {
    console.log(`    - [${inv.passed ? 'OK' : 'FAIL'}] ${inv.id} (violations=${inv.violations})`);
  }

  console.log(
    `  Planted-Bug Mutation Audit : ${plantedReport.allCaught ? 'PASS' : 'FAIL'} ` +
      `(${plantedCaught}/${plantedReport.results.length} caught)`,
  );
  for (const bug of plantedReport.results) {
    console.log(
      `    - [${bug.caught ? 'CAUGHT' : 'ESCAPED'}] ${bug.bugId} ` +
        `(${bug.statesBeforeCounterexample} states, ${bug.trace.length}-step counterexample)`,
    );
  }

  if (antt.present && antt.valid) {
    console.log(
      `  Anthropic Rattle + AnTT    : VERIFIED (${antt.theoremsProved} theorems proved, ` +
        `SHA-256=${antt.receiptHash?.slice(0, 16)}...)`,
    );
  } else if (antt.present) {
    console.log(`  Anthropic Rattle + AnTT    : INVALID (${antt.error ?? 'receipt verification failed'})`);
  } else {
    console.log('  Anthropic Rattle + AnTT    : PENDING (verification/rattle/proof-receipt.json not yet present)');
  }

  const triageCheck = conformance.runtimeTriageCheck ?? { checked: 0, mismatches: 0 };
  console.log(
    `  Proof-to-Runtime Witness   : ${conformance.valid ? 'VERIFIED' : 'INVALID'} ` +
      `(${conformance.counts.total.toLocaleString('en-US')} tuples, ` +
      `mismatches=${conformance.mismatches}, ` +
      `liveHookCheck=${conformance.runtimeHookCheck.checked - conformance.runtimeHookCheck.mismatches}/${conformance.counts.guardrail}, ` +
      `liveTriageCheck=${triageCheck.checked - triageCheck.mismatches}/${triageCheck.checked})`,
  );
  if (conformance.liveAnTT) {
    const check = conformance.liveAnTT;
    console.log(`  Live AnTT recheck          : ${check.passed ? 'PASS' : 'FAILED'} (exit=${check.exitCode}, ${check.durationMs}ms)`);
  }
  console.log(
    `    - guardrail=${conformance.counts.guardrail} cleanup=${conformance.counts.cleanup} ` +
      `crashSeq=${conformance.counts.crashRecovery} crashPar=${conformance.counts.crashRecoveryParallel} ` +
      `admission=${conformance.counts.admission} budget=${conformance.counts.budget} ` +
      `reviewGate=${conformance.counts.reviewGate} authority=${conformance.counts.authorityDispatch} ` +
      `sonarTriage=${conformance.counts.sonarTriage}`,
  );
  console.log(
    `    - SHA-256 theorems=${conformance.bindings.theoremsSha256.slice(0, 12)}... ` +
      `rtl=${conformance.bindings.kernelSpecSha256.slice(0, 12)}... ` +
      `kernel=${conformance.bindings.verifiedKernelSha256.slice(0, 12)}...`,
  );
  if (!conformance.valid && conformance.error) {
    console.log(`    - ERROR: ${conformance.error}`);
  }

  const failures: string[] = [];
  if (!modelReport.passed) {
    failures.push(
      modelReport.truncated
        ? `Exhaustive model check truncated at maxStates (${modelReport.statesExplored} explored).`
        : `Exhaustive model check failed with ${modelReport.counterexamples.length} counterexample(s).`,
    );
  }
  if (!plantedReport.allCaught) {
    failures.push(`Planted-bug audit escaped (${plantedCaught}/${plantedReport.results.length} caught).`);
  }
  if (antt.present && !antt.valid) {
    failures.push(`AnTT proof receipt invalid: ${antt.error ?? 'unknown error'}`);
  }
  if (!conformance.valid) {
    failures.push(`Proof-to-runtime conformance failed: ${conformance.error ?? 'unknown error'}`);
  }
  if (failures.length > 0) {
    throw new Error(failures.join(' '));
  }
}

async function runPullThePlugCommand(): Promise<void> {
  const config = loadConfig();
  const shiftId = `shift-plug-${Date.now().toString(36)}`;
  const checkpointDir = path.resolve(process.cwd(), config.authority.checkpointDir);
  const tsxCli = path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');

  console.log(`\n[PULL-THE-PLUG] 1/3 Launching child Night Shift worker (${shiftId}, deterministic sequential mode) with mid-shift SIGKILL after lane-flaky...`);
  const firstRun = spawnSync(
    process.execPath,
    [
      tsxCli,
      'src/cli.ts',
      'run',
      '--demo',
      '--execution-mode',
      'sequential',
      '--shift-id',
      shiftId,
      '--crash-after-step',
      'lane-flaky',
    ],
    {
      cwd: process.cwd(),
      stdio: 'inherit',
    },
  );

  if (firstRun.status !== 137) {
    throw new Error(`Expected simulated SIGKILL exit code 137, got ${String(firstRun.status)}`);
  }

  const crashedBundle = loadPersistedShift(checkpointDir, shiftId);
  if (!crashedBundle?.latestCheckpoint) {
    throw new Error('Checkpoint missing after simulated SIGKILL!');
  }

  console.log(
    `\n[PULL-THE-PLUG] 2/3 Process terminated (exit 137). Disk checkpoint verified: completed=[${crashedBundle.latestCheckpoint.completedNodeIds.join(', ')}].`,
  );
  console.log('[PULL-THE-PLUG] 3/3 Resuming in a fresh process from Omega disk checkpoint...');

  const resumed = await resumeNightShift(shiftId, { mode: 'demo' });
  const briefing = generateMorningBriefing(resumed.state, config.reporting.outputDir);

  const sonarRuns = resumed.executedStepCounts['lane-sonar'] ?? 0;
  const flakyRuns = resumed.executedStepCounts['lane-flaky'] ?? 0;
  if (sonarRuns !== 1 || flakyRuns !== 1) {
    throw new Error(
      `Duplicate execution detected after resume! lane-sonar=${sonarRuns}, lane-flaky=${flakyRuns}`,
    );
  }

  console.log('\n[PULL-THE-PLUG] PASS: Zero repeated finished work verified!');
  console.log(`  - lane-sonar executions : ${sonarRuns} (skipped on resume)`);
  console.log(`  - lane-flaky executions : ${flakyRuns} (skipped on resume)`);
  console.log(`  - lane-deps executions  : ${resumed.executedStepCounts['lane-deps'] ?? 0}`);
  console.log(`  - lane-issues executions: ${resumed.executedStepCounts['lane-issues'] ?? 0}`);
  console.log(`  - Morning Briefing HTML : ${briefing.htmlPath}`);
}

async function runOvernightLoop(args: readonly string[]): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const durationHours = Number(getArgValue(args, '--duration-hours') ?? '6.25');
  const intervalMinutes = Number(getArgValue(args, '--interval-minutes') ?? '15');
  if (!Number.isFinite(durationHours) || durationHours <= 0) {
    throw new Error(`Invalid --duration-hours value: must be a positive finite number.`);
  }
  if (!Number.isFinite(intervalMinutes) || intervalMinutes <= 0) {
    throw new Error(`Invalid --interval-minutes value: must be a positive finite number.`);
  }
  const repoRootArg = getArgValue(args, '--repo-root');
  const targetArg = getArgValue(args, '--target');
  const deliverMode = getArgValue(args, '--deliver-mode') ?? 'final';
  if (deliverMode !== 'final' && deliverMode !== 'cycle' && deliverMode !== 'off') {
    throw new Error(`Invalid --deliver-mode "${deliverMode}". Supported: final, cycle, off.`);
  }
  const hasLiveCreds = Boolean(
    process.env.GEMINI_API_KEY || process.env.OPENROUTER_API_KEY || process.env.OPENAI_API_KEY || process.env.SONAR_TOKEN,
  );
  const mode = args.includes('--demo') ? 'demo' : args.includes('--live') || hasLiveCreds ? 'live' : 'demo';
  const endAtMs = Date.now() + durationHours * 3_600_000;
  const logger = new ShiftLogger(path.resolve(process.cwd(), config.reporting.logFile));

  logger.info(
    'overnight_schedule_start',
    `Starting unattended Night Shift run for ${durationHours}h (cycle every ${intervalMinutes}m, mode=${mode}, deliverMode=${deliverMode}${repoRootArg ? `, repoRoot=${repoRootArg}` : ''})`,
  );

  let cycle = 0;
  let lastState: ShiftState | undefined;
  while (Date.now() < endAtMs) {
    if (isKillSwitchActive(config.authority.killSwitchPath)) {
      logger.warn('overnight_halted', 'Kill switch active — stopping overnight loop gracefully.');
      break;
    }
    cycle += 1;
    const shiftId = `shift-overnight-c${cycle}-${Date.now().toString(36)}`;
    logger.info('overnight_cycle_start', `Starting overnight cycle #${cycle} (${shiftId})`);
    try {
      const executionMode = parseExecutionModeFlag(args);
      const bundle = await runNightShift({
        shiftId,
        mode,
        executionMode,
        ...(repoRootArg ? { repoRoot: path.resolve(repoRootArg) } : {}),
        ...(targetArg ? { targetDir: path.resolve(targetArg) } : {}),
      });
      lastState = bundle.state;
      generateMorningBriefing(bundle.state, config.reporting.outputDir);
      if (deliverMode === 'cycle') {
        try {
          await maybeDeliverBriefing(bundle.state, config, args);
        } catch (deliveryErr) {
          logger.warn(
            'overnight_delivery_error',
            `Morning report delivery failed in cycle #${cycle}: ${deliveryErr instanceof Error ? deliveryErr.message : String(deliveryErr)}`,
          );
        }
      }
      logger.info(
        'overnight_cycle_done',
        `Completed cycle #${cycle}; remaining=${Math.max(0, Math.round((endAtMs - Date.now()) / 60000))}m`,
      );
    } catch (err) {
      logger.error(
        'overnight_cycle_error',
        `Cycle #${cycle} encountered a recoverable error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const waitMs = Math.min(intervalMinutes * 60_000, Math.max(0, endAtMs - Date.now()));
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  if (deliverMode === 'final' && lastState) {
    try {
      await maybeDeliverBriefing(lastState, config, args);
    } catch (deliveryErr) {
      logger.warn(
        'overnight_delivery_error',
        `Final Morning Report delivery failed: ${deliveryErr instanceof Error ? deliveryErr.message : String(deliveryErr)}`,
      );
    }
  }

  logger.info('overnight_schedule_complete', `Completed unattended Night Shift run across ${cycle} cycle(s).`);
}

function parseKeyValAnswers(args: readonly string[]): Record<string, string> {
  const answers: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--answer' && i + 1 < args.length) {
      const pair = args[i + 1];
      const eqIdx = pair.indexOf('=');
      if (eqIdx > 0) {
        answers[pair.slice(0, eqIdx).trim()] = pair.slice(eqIdx + 1).trim();
      }
      i += 1;
    }
  }
  return answers;
}

function runKickoffCommand(args: readonly string[], config: NightShiftConfig): void {
  const mode = args.includes('--live') ? 'live' : 'demo';
  if (args.includes('--clear')) {
    const removed = clearAuthorityContract(process.cwd(), mode);
    console.log(removed ? `[KICKOFF] Cleared the ${mode} authority contract.` : '[KICKOFF] No saved contract to clear.');
    return;
  }

  if (args.includes('--show')) {
    const existing = loadAuthorityContract(process.cwd(), mode);
    if (!existing) {
      const pending = scanPreShiftDecisions({ repoRoot: process.cwd(), mode, config });
      console.log(`\n[KICKOFF] No locked contract yet. ${pending.length} upfront decision(s) detected:`);
      for (const q of pending) {
        console.log(`  - [${q.id}] (${q.lane}) ${q.prompt}`);
        console.log(`    Default: ${q.defaultAnswer}`);
      }
      return;
    }
    console.log(JSON.stringify(existing, null, 2));
    return;
  }

  const budgetArg = getArgValue(args, '--budget');
  const maxBudgetUsd = budgetArg ? Number(budgetArg) : undefined;
  const maxConcurrentArg = getArgValue(args, '--max-lanes');
  const maxConcurrentLanes = maxConcurrentArg ? Number(maxConcurrentArg) : undefined;
  const answers = parseKeyValAnswers(args);

  const contract = lockAuthorityContract({
    repoRoot: process.cwd(),
    mode,
    config,
    maxBudgetUsd,
    ...(maxConcurrentLanes && Number.isFinite(maxConcurrentLanes) ? { maxConcurrentLanes } : {}),
    answers,
    locked: true,
  });

  console.log(`\n[KICKOFF] Pre-Shift Authority Contract LOCKED (${contract.contractId})`);
  console.log(`  - Spending Authority : $${contract.maxBudgetUsd.toFixed(2)} (reversible draft PRs only, 0 auto-merge)`);
  console.log(`  - Parallel Worktrees : up to ${contract.maxConcurrentLanes} isolated lanes`);
  console.log(`  - Max Review Rounds  : ${contract.maxIterationsPerTask} (independent reviewer != builder)`);
  console.log(`  - Contract SHA-256   : ${contract.sha256.slice(0, 16)}...`);
  console.log(`  - Decisions Locked   : ${contract.decisions.length}`);
  for (const d of contract.decisions) {
    console.log(`      • [${d.id}] ${d.answer ?? d.defaultAnswer}`);
  }
}

function runDecideCommand(args: readonly string[], config: NightShiftConfig): void {
  const persisted = loadPersistedShift(config.authority.checkpointDir, getArgValue(args, '--shift-id'));
  if (!persisted) {
    throw new Error('No shift state found. Run `npm run demo` first.');
  }

  const id = getArgValue(args, '--id');
  const answer = getArgValue(args, '--answer');
  if (id && answer) {
    const res = answerMorningDecision({
      repoRoot: process.cwd(),
      shiftId: persisted.shiftId,
      decisionId: id,
      answer,
      state: persisted.state,
    });
    console.log(`[DECIDE] Recorded 1-line answer for "${res.updated.id}": ${res.updated.answer}`);
  }

  if (args.includes('--promote')) {
    const promoted = promoteDecisionsToAuthorityContract({
      repoRoot: process.cwd(),
      state: persisted.state,
      config,
    });
    console.log(
      `[DECIDE] Promoted ${promoted.promotedCount} answered decision(s) into locked Authority Contract ${promoted.contract.contractId} (${promoted.contract.sha256.slice(0, 16)}...).`,
    );
    return;
  }

  const decisions = buildMorningDecisions(persisted.state, process.cwd());
  console.log(`\n[DECIDE] Morning Decisions for ${persisted.shiftId} (${decisions.length} total):`);
  for (const d of decisions) {
    const tag = d.answer ? `[ANSWERED${d.promotedToContract ? '/PROMOTED' : ''}]` : `[${d.priority.toUpperCase()}]`;
    console.log(`  Q${d.number} ${tag} (${d.id}) ${d.question}`);
    if (d.answer) {
      console.log(`     -> ${d.answer}`);
    } else {
      console.log(`     Quick reply: npm run decide -- --id ${d.id} --answer "${d.quickReplies[0] ?? 'Approved'}"`);
    }
  }
}

async function main(): Promise<void> {
  loadDotEnv();
  const args = process.argv.slice(2);
  const cmd = args[0] ?? 'help';
  const config = loadConfig();

  switch (cmd) {
    case 'run': {
      const mode = args.includes('--demo') ? 'demo' : 'live';
      const repoRootArg = getArgValue(args, '--repo-root');
      const bundle = await runNightShift({
        mode,
        executionMode: parseExecutionModeFlag(args),
        shiftId: getArgValue(args, '--shift-id'),
        ...(repoRootArg ? { repoRoot: path.resolve(repoRootArg) } : {}),
        targetDir: getArgValue(args, '--target'),
        crashAfterStep: getArgValue(args, '--crash-after-step'),
      });
      const briefing = generateMorningBriefing(bundle.state, config.reporting.outputDir);
      console.log(`Shift ${bundle.shiftId} finished (${bundle.state.status}, ${bundle.state.executionMode ?? 'parallel'}). Briefing: ${briefing.htmlPath}`);
      await maybeDeliverBriefing(bundle.state, config, args);
      break;
    }
    case 'demo': {
      const executionMode = parseExecutionModeFlag(args);
      const bundle = await runNightShift({ mode: 'demo', executionMode });
      const briefing = generateMorningBriefing(bundle.state, config.reporting.outputDir);
      console.log(`\nDemo shift ${bundle.shiftId} completed (${bundle.state.executionMode ?? 'parallel'}, maxConcurrency=${bundle.state.maxConcurrentLanes ?? config.authority.maxConcurrentLanes})!`);
      console.log(`  - Verified Draft PRs : ${bundle.state.tasks.filter((t) => t.status === 'passed').length}`);
      console.log(`  - Escalated/Refused  : ${bundle.state.tasks.filter((t) => t.status === 'needs_human' || t.status === 'skipped').length}`);
      console.log(`  - Hooks Blocked      : ${bundle.state.hookInterceptions.length}`);
      console.log(`  - Sonar Quality Gate : ${bundle.state.sonarAfter.qualityGate}`);
      console.log(`  - Morning Briefing   : ${briefing.htmlPath}`);
      await maybeDeliverBriefing(bundle.state, config, args);
      break;
    }
    case 'resume': {
      const mode = args.includes('--live') ? 'live' : args.includes('--demo') ? 'demo' : undefined;
      const bundle = await resumeNightShift(getArgValue(args, '--shift-id'), {
        mode,
        executionMode: parseExecutionModeFlag(args),
      });
      const briefing = generateMorningBriefing(bundle.state, config.reporting.outputDir);
      console.log(`Resumed shift ${bundle.shiftId} cleanly. Briefing: ${briefing.htmlPath}`);
      await maybeDeliverBriefing(bundle.state, config, args);
      break;
    }
    case 'pull-the-plug':
    case 'simulate-crash': {
      await runPullThePlugCommand();
      break;
    }
    case 'overnight': {
      await runOvernightLoop(args);
      break;
    }
    case 'report': {
      const persisted = loadPersistedShift(config.authority.checkpointDir, getArgValue(args, '--shift-id'));
      if (!persisted) {
        throw new Error('No shift state found. Run `npm run demo` first.');
      }
      const reportState = {
        ...persisted.state,
        morningDecisions: buildMorningDecisions(persisted.state),
      };
      const briefing = generateMorningBriefing(reportState, config.reporting.outputDir);
      console.log(`Generated Morning Briefing:\n  HTML: ${briefing.htmlPath}\n  MD  : ${briefing.mdPath}\n  JSON: ${briefing.jsonPath}`);
      await maybeDeliverBriefing(reportState, config, args);
      break;
    }
    case 'deliver': {
      await runDeliverCommand(args, config);
      break;
    }
    case 'status': {
      const persisted = loadPersistedShift(config.authority.checkpointDir, getArgValue(args, '--shift-id'));
      if (!persisted) {
        console.log('No Night Shift checkpoints recorded yet.');
        return;
      }
      console.log(JSON.stringify({
        shiftId: persisted.shiftId,
        status: persisted.state.status,
        completedSteps: persisted.state.completedSteps,
        skippedOnResumeSteps: persisted.state.skippedOnResumeSteps,
        tasks: persisted.state.tasks.map((t) => ({ id: t.taskId, lane: t.lane, status: t.status })),
        qualityGate: persisted.state.sonarAfter.qualityGate,
      }, null, 2));
      break;
    }
    case 'kickoff': {
      runKickoffCommand(args, config);
      break;
    }
    case 'decide': {
      runDecideCommand(args, config);
      break;
    }
    case 'verify-proofs': {
      runVerifyProofsCommand();
      break;
    }
    case 'dashboard': {
      const port = Number(getArgValue(args, '--port') ?? config.dashboard.port);
      const handle = await startDashboardServer({
        port,
        host: config.dashboard.host,
        checkpointDir: config.authority.checkpointDir,
        reportsDir: config.reporting.outputDir,
        killSwitchPath: config.authority.killSwitchPath,
        budgetUsd: config.authority.maxBudgetUsd,
      });
      console.log(`Night Shift Columbia Fleet Dashboard running at ${handle.url}`);
      console.log(`Morning Briefing URL: ${handle.url}/report`);
      break;
    }
    default: {
      console.log('Usage: nightshift <kickoff|run|demo|resume|pull-the-plug|overnight|verify-proofs|status|report|decide|deliver|dashboard>');
    }
  }
}

main().catch((err: unknown) => {
  console.error('[nightshift] Error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
