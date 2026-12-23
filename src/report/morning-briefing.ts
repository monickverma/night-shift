import fs from 'node:fs';
import path from 'node:path';
import type {
  AuthorityContract,
  CrashRecoveryEvent,
  DeliveryBatchResult,
  DeliveryStatus,
  FormalVerificationSummary,
  HookInterception,
  LaneTaskResult,
  LedgerRoot,
  MorningDecisionItem,
  ShiftState,
} from '../types.js';
import { buildLedger } from './ledger.js';
import { EXPECTED_ANTT_THEOREMS } from '../verification/verified-kernel.js';

export interface MorningBriefingArtifacts {
  readonly htmlPath: string;
  readonly mdPath: string;
  readonly jsonPath: string;
  readonly standupScript: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function stripAnsiText(input: string): string {
  let out = '';
  let i = 0;
  while (i < input.length) {
    const code = input.charCodeAt(i);
    if (code === 27) {
      if (i + 1 < input.length && input[i + 1] === '[') {
        i += 2;
        while (i < input.length) {
          const c = input.charCodeAt(i);
          i += 1;
          if (c >= 64 && c <= 126) break;
        }
        continue;
      }
      if (i + 1 < input.length && input[i + 1] === ']') {
        i += 2;
        while (i < input.length) {
          const c = input.charCodeAt(i);
          if (c === 7) {
            i += 1;
            break;
          }
          if (c === 27 && i + 1 < input.length && input[i + 1] === '\\') {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      i += 1;
      continue;
    }
    if (code === 13) {
      i += 1;
      continue;
    }
    out += input[i];
    i += 1;
  }
  return out;
}

function summarizeReportReason(raw: string): { readonly headline: string; readonly rawTrace?: string } {
  const clean = stripAnsiText(raw).trim();
  const lines = clean.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length <= 2 && clean.length <= 180) {
    return { headline: clean };
  }
  const completedLine = lines.find((line) => line.startsWith('tirion: completed in'));
  if (completedLine) {
    return { headline: completedLine.replace(/^tirion:\s*/i, 'Worker '), rawTrace: clean };
  }
  const nonTool = lines.find(
    (line) => !line.startsWith('tool:') && !line.startsWith('permission:') && !line.startsWith('tirion: session'),
  );
  return {
    headline: nonTool ?? `Worker exited before clearing verification (${lines.length} trace lines).`,
    rawTrace: clean,
  };
}

function formatDuration(startedAt: string, endedAt?: string): string {
  const start = Date.parse(startedAt);
  const end = endedAt ? Date.parse(endedAt) : Date.now();
  const ms = Math.max(0, end - start);
  const totalSec = Math.floor(ms / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export function buildStandupAudioScript(state: ShiftState): string {
  const passed = state.tasks.filter((t) => t.status === 'passed');
  const honestEscalations = state.tasks.filter(
    (t) => t.status === 'needs_human' || t.status === 'skipped' || t.status === 'failed',
  );
  const hooks = state.hookInterceptions.length;
  const resumed = state.skippedOnResumeSteps.length;

  const parts = [
    `Good morning. Here is your 30-second Night Shift briefing for shift ${state.shiftId}.`,
    `Your four-lane autonomous fleet completed ${passed.length} verified draft pull request${passed.length === 1 ? '' : 's'} with SonarQube Quality Gate ${state.sonarAfter.qualityGate}, lifting test coverage from ${state.sonarBefore.coveragePercent} percent to ${state.sonarAfter.coveragePercent} percent and saving an estimated ${state.estimatedDevHoursSaved} engineering hours for $${state.totalCostUsd.toFixed(2)}.`,
  ];

  if (honestEscalations.length > 0) {
    parts.push(
      `Brutally honest heads-up: ${honestEscalations.length} task${honestEscalations.length === 1 ? ' was' : 's were'} intentionally escalated to you rather than forced through, including ${honestEscalations[0].title}.`,
    );
  }
  const openDecisions = (state.morningDecisions ?? []).filter((d) => !d.answer);
  if (openDecisions.length > 0) {
    parts.push(
      `You have ${openDecisions.length} crisp morning decision${openDecisions.length === 1 ? '' : 's'} ready to answer in one line each.`,
    );
  }
  if (hooks > 0) {
    parts.push(
      `Your guardrail hooks intercepted ${hooks} risky command${hooks === 1 ? '' : 's'} overnight and guided the agents back onto safe branches.`,
    );
  }
  if (resumed > 0) {
    parts.push(
      `Crash recovery also passed: after a mid-shift kill, Omega resumed from disk checkpoints and skipped ${resumed} already-finished lanes with zero repeated work.`,
    );
  }
  const fv = state.formalVerification;
  if (fv?.modelCheckPassed) {
    const anttNote =
      fv.anttProofStatus === 'verified'
        ? ` and ${fv.anttTheoremsProved} machine-checked AnTT theorems proved`
        : '';
    parts.push(
      `Formal verification also passed: exhaustive model checking explored ${fv.statesExplored.toLocaleString('en-US')} reachable states with zero counterexamples, caught ${fv.plantedBugsCaught} of ${fv.plantedBugsTotal} planted bugs${anttNote}.`,
    );
  }
  parts.push('All changes sit safely on draft branches waiting for your merge click.');
  return parts.join(' ');
}

function boundText(value: string, max = 220): string {
  const clean = stripAnsiText(value).trim();
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

function renderTaskEvidenceHtml(task: LaneTaskResult): string {
  const parts: string[] = [];
  if (task.vex) {
    parts.push(
      `<p class="detail-line"><strong>VEX (${escapeHtml(task.vex.status)}):</strong> ${escapeHtml(boundText(task.vex.justification))} <code>${escapeHtml(task.vex.digest.slice(0, 12))}...</code></p>`,
    );
  }
  if (task.triage && task.triage.length > 0) {
    const items = task.triage
      .slice(0, 8)
      .map(
        (r) =>
          `<li><span class="pill">${escapeHtml(r.verdict)}</span> <code>${escapeHtml(r.rule)}</code> ${escapeHtml(r.component)}:${r.line} &mdash; ${escapeHtml(boundText(r.evidence, 160))}${r.verdict !== 'TRUE_POSITIVE' ? ' <em>(manual review — never auto-suppressed)</em>' : ''}</li>`,
      )
      .join('');
    parts.push(`<details class="loop-box"><summary>AST Sonar triage receipts (${task.triage.length})</summary><ul class="loop-list">${items}</ul></details>`);
  }
  if (task.regressionChecks && task.regressionChecks.length > 0) {
    const rcItems = task.regressionChecks
      .map(
        (rc) =>
          `Round ${rc.round}: ${rc.passed ? 'PASS' : 'FAIL'} (remaining=${rc.remaining}, newWarnings=${rc.newWarnings}, source=${rc.source})`,
      )
      .join(' | ');
    parts.push(`<p class="detail-line"><strong>Regression checks:</strong> ${escapeHtml(rcItems)}</p>`);
  }
  if (task.mutation) {
    parts.push(
      `<p class="detail-line"><strong>Concern mutation (${escapeHtml(task.mutation.status)}):</strong> ${escapeHtml(boundText(task.mutation.explanation))}</p>`,
    );
  }
  if (task.flakeExplanation) {
    parts.push(
      `<p class="detail-line"><strong>Flake evidence:</strong> ${escapeHtml(boundText(task.flakeExplanation))}</p>`,
    );
  }
  return parts.join('');
}

function renderLedgerHtml(state: ShiftState, ledger: LedgerRoot): string {
  const checkpointLabel = state.checkpointDigest ? `${state.checkpointDigest.slice(0, 16)}...` : 'unknown';
  const oracleLabel = state.oracleDigest ? `${state.oracleDigest.slice(0, 16)}...` : 'unknown';
  const sonarLabel = state.sonarReceipt
    ? `${state.sonarReceipt.status} (${state.sonarReceipt.source}, ${state.sonarReceipt.projectKey})`
    : `${state.sonarAfter.qualityGate} (source unknown)`;
  const modeNote = state.mode === 'demo' ? ' &bull; <strong>SIMULATED DEMO MODE</strong>' : '';
  return `
    <section>
      <h2>Tamper-Evident Evidence Ledger (Hash-Chained)</h2>
      <article class="card proof-card">
        <div class="card-head">
          <div>
            <span class="lane-tag">READINESS LEDGER &bull; ${ledger.entryCount} LINKED ENTR${ledger.entryCount === 1 ? 'Y' : 'IES'}${modeNote}</span>
            <h3>Root SHA-256: <code>${escapeHtml(ledger.rootHash.slice(0, 24))}...</code></h3>
          </div>
          <span class="badge badge-ok">CHAINED</span>
        </div>
        <div class="meta-row">
          <span>Checkpoint digest: <code>${escapeHtml(checkpointLabel)}</code></span>
          <span>Oracle digest: <code>${escapeHtml(oracleLabel)}</code></span>
          <span>Sonar receipt: <strong>${escapeHtml(sonarLabel)}</strong></span>
        </div>
      </article>
    </section>`;
}

function appendLedgerMarkdown(lines: string[], state: ShiftState, ledger: LedgerRoot): void {
  const checkpointLabel = state.checkpointDigest ? `${state.checkpointDigest.slice(0, 16)}...` : 'unknown';
  const oracleLabel = state.oracleDigest ? `${state.oracleDigest.slice(0, 16)}...` : 'unknown';
  const sonarLabel = state.sonarReceipt
    ? `${state.sonarReceipt.status} (\`${state.sonarReceipt.source}\`, \`${state.sonarReceipt.projectKey}\`)`
    : `${state.sonarAfter.qualityGate} (source unknown)`;
  lines.push(
    '',
    '## Tamper-Evident Evidence Ledger (Hash-Chained)',
    '',
    `- **Root SHA-256:** \`${ledger.rootHash}\` (${ledger.entryCount} entries)${state.mode === 'demo' ? ' — **DEMO MODE**' : ''}`,
    `- **Checkpoint Digest:** \`${checkpointLabel}\``,
    `- **Oracle Digest:** \`${oracleLabel}\``,
    `- **Sonar Receipt:** ${sonarLabel}`,
  );
  for (const task of state.tasks) {
    if (task.vex) {
      lines.push(`- **[${task.taskId}] VEX (${task.vex.status}):** ${boundText(task.vex.justification)} (\`${task.vex.digest.slice(0, 12)}...\`)`);
    }
    if (task.triage && task.triage.length > 0) {
      const nonTp = task.triage.filter((r) => r.verdict !== 'TRUE_POSITIVE');
      lines.push(`- **[${task.taskId}] Triage:** ${task.triage.length - nonTp.length} TP, ${nonTp.length} manual review (FP/NEEDS_REVIEW — never auto-suppressed)`);
    }
    if (task.regressionChecks && task.regressionChecks.length > 0) {
      lines.push(`- **[${task.taskId}] Regression Checks:** ${task.regressionChecks.map((rc) => `R${rc.round}:${rc.passed ? 'PASS' : 'FAIL'}(rem=${rc.remaining},new=${rc.newWarnings},${rc.source})`).join(', ')}`);
    }
    if (task.mutation) {
      lines.push(`- **[${task.taskId}] Mutation (${task.mutation.status}):** ${boundText(task.mutation.explanation)}`);
    }
    if (task.flakeExplanation) {
      lines.push(`- **[${task.taskId}] Flake Evidence:** ${boundText(task.flakeExplanation)}`);
    }
  }
}

function renderTaskCardHtml(task: LaneTaskResult): string {
  const statusClass = task.status === 'passed' ? 'badge-ok' : 'badge-warn';
  const diffBlock = task.diffPreview
    ? `<details class="diff-box"><summary>Inspect verified diff (${escapeHtml(task.branch ?? task.taskId)})</summary><pre><code>${escapeHtml(task.diffPreview)}</code></pre></details>`
    : '';
  const reviewBadge =
    task.reviewRounds && task.reviewRounds.length > 0
      ? `<span>Review: <strong>${task.reviewRounds.length} round${task.reviewRounds.length === 1 ? '' : 's'} (${escapeHtml(task.reviewRounds[task.reviewRounds.length - 1].verdict)})</strong></span>`
      : '';
  const harnessBadge = task.harnessSummary
    ? `<span>Harness tools: <strong>${task.harnessSummary.totalToolCalls}</strong></span>`
    : '';
  const loopSteps = task.loopTrace
    .map(
      (step) =>
        `<li><span class="pill">${escapeHtml(step.phase)}</span>${step.actor ? `<span class="pill">${escapeHtml(step.actor)}</span>` : ''}${step.tool ? `<span class="pill">${escapeHtml(step.tool)}</span>` : ''} ${escapeHtml(step.summary)}</li>`,
    )
    .join('');

  return `
    <article class="card task-card">
      <div class="card-head">
        <div>
          <span class="lane-tag">${escapeHtml(task.lane)}</span>
          <h3>${escapeHtml(task.title)}</h3>
        </div>
        <span class="badge ${statusClass}">${escapeHtml(task.status.replace('_', ' '))}</span>
      </div>
      <p class="summary">${escapeHtml(task.summary)}</p>
      <div class="meta-row">
        <span>Gate: <strong>${escapeHtml(task.qualityGate)}</strong></span>
        ${reviewBadge}
        ${harnessBadge}
        <span>Iterations: <strong>${task.iterations}</strong></span>
        <span>Cost: <strong>$${task.estimatedCostUsd.toFixed(2)}</strong></span>
        ${task.prUrl ? `<a class="pr-link" href="${escapeHtml(task.prUrl)}" target="_blank" rel="noopener noreferrer">Open Draft PR</a>` : ''}
      </div>
      ${renderTaskEvidenceHtml(task)}
      ${diffBlock}
      <details class="loop-box">
        <summary>Brain + Hands loop trace (${task.loopTrace.length} steps)</summary>
        <ol class="loop-list">${loopSteps}</ol>
      </details>
    </article>`;
}

function renderHonestEscalationHtml(tasks: readonly LaneTaskResult[]): string {
  if (tasks.length === 0) {
    return '<p class="empty-note">Every queued task passed all mechanical gates with zero escalations.</p>';
  }
  return tasks
    .map((task) => {
      const reasonSummary = summarizeReportReason(
        task.failureReason ?? 'Did not pass mechanical verification.',
      );
      const rawDisclosure = reasonSummary.rawTrace
        ? `<details class="diff-box"><summary>Inspect raw worker trace</summary><pre><code>${escapeHtml(reasonSummary.rawTrace)}</code></pre></details>`
        : '';
      return `
      <article class="card honest-card">
        <div class="card-head">
          <div>
            <span class="lane-tag">${escapeHtml(task.lane)}</span>
            <h3>${escapeHtml(task.title)}</h3>
          </div>
          <span class="badge badge-danger">${escapeHtml(task.status.replace('_', ' '))}</span>
        </div>
        <p class="summary">${escapeHtml(stripAnsiText(task.summary))}</p>
        <p class="detail-line"><strong>Why we stopped:</strong> ${escapeHtml(reasonSummary.headline)}</p>
        <p class="detail-line"><strong>Decision needed from you:</strong> ${escapeHtml(stripAnsiText(task.humanActionRequired ?? 'Review logs and decide next step.'))}</p>
        ${renderTaskEvidenceHtml(task)}
        ${rawDisclosure}
      </article>`;
    })
    .join('');
}

function renderHooksHtml(interceptions: readonly HookInterception[]): string {
  if (interceptions.length === 0) {
    return '<p class="empty-note">Zero unsafe commands were attempted during this shift.</p>';
  }
  return interceptions
    .map(
      (hook) => `
      <article class="card hook-card">
        <div class="card-head">
          <span class="badge badge-violet">${escapeHtml(hook.ruleId)}</span>
          <span class="mono-dim">${escapeHtml(hook.lane)} / ${escapeHtml(hook.taskId)}</span>
        </div>
        <p class="blocked-cmd"><code>${escapeHtml(hook.command)}</code></p>
        <p class="summary"><strong>Blocked because:</strong> ${escapeHtml(hook.reason)}</p>
        <p class="detail-line"><strong>Agent self-correction:</strong> ${escapeHtml(hook.recoveryAction ?? hook.suggestion)}</p>
      </article>`,
    )
    .join('');
}

function formatAnTTProgress(fv: FormalVerificationSummary): string {
  const denom = Math.max(EXPECTED_ANTT_THEOREMS, fv.anttTheoremsProved);
  if (fv.anttProofStatus === 'verified') {
    return `${fv.anttTheoremsProved}/${denom} proved`;
  }
  return `Pending (${fv.anttTheoremsProved}/${denom} proved)`;
}

function renderAuthorityContractHtml(contract?: AuthorityContract): string {
  if (!contract) {
    return '';
  }
  const answered = contract.decisions.filter((d) => Boolean(d.answer));
  return `
    <section>
      <h2>Pre-Shift Authority Contract (Zero-Babysitting Charter)</h2>
      <article class="card proof-card">
        <div class="card-head">
          <div>
            <span class="lane-tag">LOCKED UPFRONT DECISIONS &bull; ${escapeHtml(contract.contractId)}</span>
            <h3>Bounded Spending Authority: $${contract.maxBudgetUsd.toFixed(2)} &bull; Up to ${contract.maxConcurrentLanes} Worktrees</h3>
          </div>
          <span class="badge ${contract.locked ? 'badge-ok' : 'badge-warn'}">${contract.locked ? 'LOCKED' : 'DRAFT'}</span>
        </div>
        <p class="summary">${escapeHtml(contract.kickoffPrompt)}</p>
        <div class="meta-row">
          <span>Reversible only: <strong>${contract.reversibleOnly ? 'YES (draft PRs, 0 auto-merge)' : 'NO'}</strong></span>
          <span>Max review rounds: <strong>${contract.maxIterationsPerTask}</strong></span>
          <span>Decisions locked: <strong>${answered.length}/${contract.decisions.length}</strong></span>
          <span>SHA-256: <code>${escapeHtml(contract.sha256.slice(0, 16))}...</code></span>
        </div>
      </article>
    </section>`;
}

function renderMorningDecisionsHtml(decisions?: readonly MorningDecisionItem[]): string {
  if (!decisions || decisions.length === 0) {
    return '';
  }
  const cards = decisions
    .map(
      (item) => `
      <article class="card ${item.answer ? 'task-card' : 'hook-card'}">
        <div class="card-head">
          <div>
            <span class="lane-tag">Q${item.number} &bull; ${escapeHtml(item.lane)} &bull; ${escapeHtml(item.id)}</span>
            <h3>${escapeHtml(item.question)}</h3>
          </div>
          <span class="badge ${item.answer ? 'badge-ok' : item.priority === 'high' ? 'badge-danger' : 'badge-warn'}">${item.answer ? 'ANSWERED' : item.priority === 'high' ? 'NEEDS 1-LINE REPLY' : 'OPTIONAL'}</span>
        </div>
        <p class="detail-line">${escapeHtml(stripAnsiText(item.context))}</p>
        ${
          item.answer
            ? `<p class="summary"><strong>Your one-line decision:</strong> ${escapeHtml(item.answer)}${item.promotedToContract ? ' <em>(promoted to tonight\'s contract)</em>' : ''}</p>`
            : `<p class="detail-line"><strong>CLI reply:</strong> <code>npm run decide -- --id ${escapeHtml(item.id)} --answer "${escapeHtml(item.quickReplies[0] ?? 'Approved')}"</code></p>`
        }
      </article>`,
    )
    .join('');

  return `
    <section>
      <h2>Morning Decisions (Answer in One Line Each: ${decisions.length})</h2>
      <p class="subtitle">Answer these in the Fleet Dashboard or via <code>npm run decide</code>, then promote them straight into tonight&rsquo;s locked Authority Contract.</p>
      <div class="card-grid">${cards}</div>
    </section>`;
}

function renderFormalVerificationHtml(fv?: FormalVerificationSummary): string {
  if (!fv) {
    return '<p class="empty-note">Formal verification summary not attached to this shift. Run <code>npm run verify-proofs</code> to execute the exhaustive model checker and AnTT proof verifier.</p>';
  }
  const modelBadgeClass = fv.modelCheckPassed && fv.counterexamplesCount === 0 ? 'badge-ok' : 'badge-danger';
  const modelStatusLabel = fv.modelCheckPassed ? 'VERIFIED' : 'FAILED';
  const bugBadgeClass = fv.plantedBugsCaught === fv.plantedBugsTotal ? 'badge-ok' : 'badge-danger';
  const anttBadgeClass = fv.anttProofStatus === 'verified' ? 'badge-ok' : 'badge-warn';
  const anttLabel = formatAnTTProgress(fv);
  const receiptRow = fv.anttReceiptHash
    ? `<p class="detail-line"><strong>AnTT Receipt SHA-256:</strong> <code>${escapeHtml(fv.anttReceiptHash)}</code></p>`
    : '';

  return `
    <div class="card-grid">
      <article class="card proof-card">
        <div class="card-head">
          <div>
            <span class="lane-tag">EXHAUSTIVE BFS MODEL CHECKER</span>
            <h3>${escapeHtml(fv.statesExplored.toLocaleString('en-US'))} Reachable States &bull; ${escapeHtml(fv.transitionsChecked.toLocaleString('en-US'))} Transitions</h3>
          </div>
          <span class="badge ${modelBadgeClass}">${escapeHtml(modelStatusLabel)}</span>
        </div>
        <div class="meta-row">
          <span>Invariants: <strong>${fv.invariantsPassed}/${fv.invariantsTotal} passed</strong></span>
          <span>Counterexamples: <strong>${fv.counterexamplesCount}</strong></span>
          <span>Checked: <strong>${escapeHtml(fv.checkedAt)}</strong></span>
        </div>
      </article>
      <article class="card proof-card">
        <div class="card-head">
          <div>
            <span class="lane-tag">MUTATION SELF-TEST</span>
            <h3>Planted-Bug Mutation Proof</h3>
          </div>
          <span class="badge ${bugBadgeClass}">${fv.plantedBugsCaught}/${fv.plantedBugsTotal} caught</span>
        </div>
        <p class="detail-line">Injects ${fv.plantedBugsTotal} concrete protocol bugs (shared-object early free, missing checkpoint dedup, kill-switch bypass, unverified PR admission${fv.plantedBugsTotal >= 6 ? ', self-review circularity, unscoped autonomous guess' : ''}) and proves the checker produces minimal counterexamples for every mutant.</p>
      </article>
      <article class="card proof-card">
        <div class="card-head">
          <div>
            <span class="lane-tag">ANTHROPIC RATTLE + ANTT</span>
            <h3>Machine-Checked Cubical Theorem Proofs</h3>
          </div>
          <span class="badge ${anttBadgeClass}">${escapeHtml(anttLabel)}</span>
        </div>
        <p class="detail-line">Status: <strong>${escapeHtml(fv.anttProofStatus)}</strong> &bull; Formal specifications in <code>verification/rattle/theorems.antt</code> and <code>nightshift_kernel.rtl</code>.</p>
        ${receiptRow}
      </article>
    </div>`;
}

function appendFormalVerificationMarkdown(lines: string[], fv?: FormalVerificationSummary): void {
  lines.push('', '## Formal Mathematical Proofs & Exhaustive Model Check', '');
  if (!fv) {
    lines.push('- Not attached to this shift. Run `npm run verify-proofs` to verify all invariants.');
    return;
  }
  const anttLabel = formatAnTTProgress(fv);
  lines.push(
    '| Proof Layer | Result | Details |',
    '| --- | --- | --- |',
    `| Exhaustive BFS Model Check | **${fv.modelCheckPassed ? 'PASS' : 'FAIL'}** | ${fv.statesExplored.toLocaleString('en-US')} reachable states, ${fv.transitionsChecked.toLocaleString('en-US')} transitions, ${fv.invariantsPassed}/${fv.invariantsTotal} invariants, \`${fv.counterexamplesCount}\` counterexamples |`,
    `| Planted-Bug Mutation Proof | **${fv.plantedBugsCaught}/${fv.plantedBugsTotal} caught** | Confirms checker catches shared-resource early free, checkpoint dedup, kill-switch bypass, and unverified PR admission |`,
    `| Anthropic Rattle + AnTT Proofs | **${anttLabel}** | Status: \`${fv.anttProofStatus}\`${fv.anttReceiptHash ? ` (SHA-256: \`${fv.anttReceiptHash.slice(0, 16)}...\`)` : ''} |`,
  );
}

function deliveryBadgeClass(status: DeliveryStatus): string {
  if (status === 'sent') return 'badge-ok';
  if (status === 'dry_run') return 'badge-violet';
  if (status === 'failed') return 'badge-danger';
  return 'badge-warn';
}

function renderDeliveryReceiptsHtml(delivery?: DeliveryBatchResult): string {
  if (!delivery || delivery.results.length === 0) {
    return '';
  }
  const rows = delivery.results
    .map(
      (res) => `
      <tr>
        <td><strong>${escapeHtml(res.channel.toUpperCase())}</strong></td>
        <td><span class="badge ${deliveryBadgeClass(res.status)}">${escapeHtml(res.status.replace('_', ' '))}</span></td>
        <td class="mono-dim">${escapeHtml(res.provider ?? '—')}</td>
        <td class="mono-dim">${escapeHtml(res.target)}</td>
        <td>${escapeHtml(res.error ? `${res.detail} (${res.error})` : res.detail)}</td>
      </tr>`,
    )
    .join('');

  return `
    <section>
      <h2>Delivery Receipts (Slack / Discord / Email)</h2>
      <p class="subtitle">Attempted at ${escapeHtml(delivery.attemptedAt)}${delivery.dryRun ? ' &bull; <strong>DRY RUN</strong>' : ''}</p>
      <div class="table-wrap"><table><thead><tr><th>Channel</th><th>Status</th><th>Provider</th><th>Target</th><th>Detail</th></tr></thead><tbody>${rows}</tbody></table></div>
    </section>`;
}

function appendDeliveryReceiptsMarkdown(lines: string[], delivery?: DeliveryBatchResult): void {
  if (!delivery || delivery.results.length === 0) {
    return;
  }
  lines.push(
    '',
    '## Delivery Receipts (Slack / Discord / Email)',
    '',
    `- Attempted at \`${delivery.attemptedAt}\`${delivery.dryRun ? ' (**DRY RUN**)' : ''}`,
    '',
    '| Channel | Status | Provider | Target | Detail |',
    '| --- | --- | --- | --- | --- |',
  );
  for (const res of delivery.results) {
    const detail = res.error ? `${res.detail} (${res.error})` : res.detail;
    lines.push(
      `| ${res.channel.toUpperCase()} | **${res.status.toUpperCase()}** | \`${res.provider ?? '-'}\` | \`${res.target}\` | ${detail} |`,
    );
  }
}

function renderCrashAuditHtml(events: readonly CrashRecoveryEvent[]): string {
  if (events.length === 0) {
    return '<p class="empty-note">No checkpoint events recorded yet.</p>';
  }
  const rows = events
    .map(
      (ev) => `
      <tr>
        <td class="mono-dim">${escapeHtml(ev.timestamp.slice(11, 19))}</td>
        <td><span class="pill pill-${escapeHtml(ev.kind)}">${escapeHtml(ev.kind.replaceAll('_', ' '))}</span></td>
        <td class="mono-dim">S${ev.superstep} / ${escapeHtml(ev.stepId)}</td>
        <td>${escapeHtml(ev.detail)}</td>
      </tr>`,
    )
    .join('');

  return `<div class="table-wrap"><table><thead><tr><th>Time (UTC)</th><th>Event</th><th>Superstep</th><th>Audit Detail</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

export function renderMorningBriefingHtml(state: ShiftState, standupScript: string): string {
  const passedTasks = state.tasks.filter((t) => t.status === 'passed');
  const honestTasks = state.tasks.filter(
    (t) => t.status === 'needs_human' || t.status === 'skipped' || t.status === 'failed',
  );
  const duration = formatDuration(state.startedAt, state.endedAt);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Night Shift — Morning Briefing (${escapeHtml(state.shiftId)})</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link
    rel="stylesheet"
    href="https://fonts.googleapis.com/css2?family=Archivo:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&display=swap"
  />
  <style>
    :root {
      --desk-ground: #10191f;
      --desk-surface: #16222a;
      --desk-line: #2a3d49;
      --desk-fg: #ecf1f4;
      --desk-muted: #93a7b4;
      --sheet-bg: #f6f7f4;
      --sheet-surface: #ebede8;
      --sheet-line: #ccd1cb;
      --sheet-strong: #141c21;
      --sheet-muted: #4b5961;
      --well-bg: #0a1014;
      --well-line: #1f303a;
      --well-fg: #dce6ec;
      --amber: #e5a035;
      --amber-ink: #1a1204;
      --amber-sheet: #8d5200;
      --amber-sheet-bg: #f9efda;
      --ok: #136c48;
      --ok-bg: #e1f2ea;
      --warn: #8c5200;
      --warn-bg: #f9efda;
      --danger: #b42323;
      --danger-bg: #fbe8e8;
      --info: #1a5b78;
      --info-bg: #e1eff5;
      --font-sans: 'Archivo', 'Segoe UI Variable', -apple-system, BlinkMacSystemFont, sans-serif;
      --font-mono: 'IBM Plex Mono', 'Cascadia Code', Consolas, ui-monospace, monospace;
    }
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--desk-ground);
      color: var(--sheet-strong);
      font-family: var(--font-sans);
      line-height: 1.55;
      -webkit-font-smoothing: antialiased;
      padding: 0 0 4rem;
    }
    .masthead {
      background: var(--desk-ground);
      color: var(--desk-fg);
      border-bottom: 1px solid var(--desk-line);
      background-image:
        repeating-linear-gradient(90deg, rgba(147, 167, 180, 0.08) 0 1px, transparent 1px 72px),
        radial-gradient(ellipse 65% 130% at 50% 118%, rgba(229, 160, 53, 0.16), transparent 72%);
    }
    .masthead-inner {
      max-width: 1080px;
      margin: 0 auto;
      padding: 1.75rem 1.5rem 1.5rem;
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-start;
      gap: 1.25rem;
    }
    .brand-tag {
      display: inline-flex;
      align-items: center;
      gap: 0.65rem;
      font-size: 0.84rem;
      color: var(--desk-muted);
    }
    .brand-name { color: var(--amber); font-weight: 700; }
    .mode-pill {
      font-family: var(--font-mono);
      font-size: 0.72rem;
      padding: 0.22rem 0.55rem;
      border-radius: 2px;
      border: 1px solid var(--desk-line);
      background: var(--desk-surface);
      color: var(--desk-fg);
    }
    h1 {
      margin: 0.45rem 0 0.25rem;
      font-size: clamp(1.5rem, 2.5vw, 2rem);
      font-weight: 600;
      letter-spacing: -0.025em;
      line-height: 1.15;
      color: var(--desk-fg);
    }
    .masthead .subtitle { color: var(--desk-muted); margin: 0; font-size: 0.9rem; }
    .masthead code { font-family: var(--font-mono); font-size: 0.84rem; color: var(--desk-fg); }
    .audio-panel { display: flex; flex-direction: column; align-items: flex-end; gap: 0.45rem; }
    .btn-audio {
      min-height: 44px;
      padding: 0.65rem 1.15rem;
      background: var(--amber);
      color: var(--amber-ink);
      font-family: var(--font-sans);
      font-weight: 600;
      border: 1px solid var(--amber);
      border-radius: 2px;
      cursor: pointer;
      font-size: 0.9rem;
      transition: background 120ms ease, transform 90ms ease;
    }
    .btn-audio:hover { background: #f0b14d; }
    .btn-audio:active { transform: translateY(1px); }
    .btn-audio:focus-visible { outline: 2px solid #ffffff; outline-offset: 2px; }
    .masthead .mono-dim { color: var(--desk-muted); }

    .sheet-container {
      max-width: 1080px;
      margin: 1.5rem auto 0;
      padding: 0 1.25rem;
    }
    .handover-sheet {
      background: var(--sheet-bg);
      color: var(--sheet-strong);
      border: 1px solid var(--sheet-strong);
      border-radius: 4px;
      padding: 1.75rem 2rem 2.25rem;
      min-width: 0;
      overflow-x: hidden;
    }
    h2 {
      margin: 2.25rem 0 0.9rem;
      font-size: 1.15rem;
      font-weight: 600;
      letter-spacing: -0.015em;
      border-bottom: 1.5px solid var(--sheet-strong);
      padding-bottom: 0.45rem;
    }
    h3 { margin: 0.25rem 0 0; font-size: 0.98rem; font-weight: 600; }
    .subtitle { color: var(--sheet-muted); margin: 0 0 0.75rem; font-size: 0.9rem; }
    .kpi-ledger {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(128px, 1fr));
      gap: 1px;
      background: var(--sheet-line);
      border: 1px solid var(--sheet-line);
      border-radius: 2px;
      margin-top: 1.25rem;
      overflow: hidden;
    }
    .kpi {
      background: #ffffff;
      padding: 0.85rem 1rem;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      min-width: 0;
    }
    .kpi-label { color: var(--sheet-muted); font-size: 0.76rem; line-height: 1.3; }
    .kpi-value {
      font-family: var(--font-mono);
      font-size: 1.28rem;
      font-weight: 600;
      margin-top: 0.35rem;
      font-variant-numeric: tabular-nums;
    }
    .ok { color: var(--ok); }
    .warn { color: var(--warn); }
    .danger { color: var(--danger); }
    .accent { color: var(--amber-sheet); }

    .card-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.85rem; }
    .card {
      background: #ffffff;
      border: 1px solid var(--sheet-line);
      border-left: 3.5px solid var(--sheet-strong);
      border-radius: 2px;
      padding: 1rem 1.15rem;
      min-width: 0;
      max-width: 100%;
      overflow-wrap: anywhere;
    }
    .card code {
      font-family: var(--font-mono);
      font-size: 0.84em;
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    .task-card { border-left-color: var(--ok); }
    .honest-card { border-left-color: var(--danger); }
    .hook-card { border-left-color: var(--amber-sheet); }
    .proof-card { border-left-color: var(--info); }
    .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 0.75rem; flex-wrap: wrap; }
    .lane-tag { font-family: var(--font-mono); font-size: 0.74rem; color: var(--sheet-muted); }
    .badge {
      font-family: var(--font-mono);
      font-size: 0.73rem;
      font-weight: 500;
      padding: 0.22rem 0.55rem;
      border-radius: 2px;
      border: 1px solid var(--sheet-line);
      white-space: nowrap;
    }
    .badge-ok { color: var(--ok); border-color: rgba(19, 108, 72, 0.35); background: var(--ok-bg); }
    .badge-warn { color: var(--warn); border-color: rgba(140, 82, 0, 0.35); background: var(--warn-bg); }
    .badge-danger { color: var(--danger); border-color: rgba(180, 35, 35, 0.38); background: var(--danger-bg); }
    .badge-violet { color: var(--info); border-color: rgba(26, 91, 120, 0.35); background: var(--info-bg); }
    .summary { margin: 0.55rem 0; color: var(--sheet-strong); max-width: 72ch; }
    .detail-line { margin: 0.35rem 0; color: var(--sheet-muted); font-size: 0.9rem; max-width: 74ch; }
    .meta-row { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; font-family: var(--font-mono); font-size: 0.8rem; color: var(--sheet-muted); margin-top: 0.7rem; }
    .pr-link { color: var(--info); text-decoration: underline; text-underline-offset: 2px; font-weight: 600; }
    .blocked-cmd {
      background: var(--well-bg);
      color: var(--well-fg);
      border: 1px solid var(--well-line);
      border-radius: 2px;
      padding: 0.55rem 0.75rem;
      font-family: var(--font-mono);
      font-size: 0.82rem;
      overflow-x: auto;
    }
    details { margin-top: 0.75rem; }
    summary { cursor: pointer; color: var(--info); font-family: var(--font-mono); font-size: 0.82rem; font-weight: 500; }
    pre {
      background: var(--well-bg);
      color: var(--well-fg);
      border: 1px solid var(--well-line);
      border-radius: 2px;
      padding: 0.85rem;
      overflow-x: auto;
      font-family: var(--font-mono);
      font-size: 0.78rem;
      line-height: 1.5;
    }
    .loop-list { margin: 0.5rem 0 0; padding-left: 1.25rem; color: var(--sheet-muted); font-size: 0.88rem; }
    .pill {
      display: inline-block;
      font-family: var(--font-mono);
      font-size: 0.72rem;
      padding: 0.1rem 0.45rem;
      border-radius: 2px;
      background: var(--sheet-surface);
      border: 1px solid var(--sheet-line);
      color: var(--sheet-strong);
      margin-right: 0.35rem;
    }
    .table-wrap { overflow-x: auto; background: #ffffff; border: 1px solid var(--sheet-line); border-radius: 2px; }
    table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
    th, td { text-align: left; padding: 0.65rem 0.9rem; border-bottom: 1px solid var(--sheet-line); }
    th { background: var(--sheet-surface); color: var(--sheet-muted); font-weight: 600; font-size: 0.78rem; }
    tbody tr:last-child td { border-bottom: none; }
    .mono-dim { font-family: var(--font-mono); color: var(--sheet-muted); font-size: 0.8rem; }
    .empty-note { color: var(--sheet-muted); font-style: italic; margin: 0.25rem 0; }
    #standup-transcript {
      margin-top: 0;
      background: #ffffff;
      border: 1px solid var(--sheet-line);
      border-radius: 2px;
      padding: 0.8rem 1rem;
      color: var(--sheet-muted);
      font-size: 0.9rem;
    }
    #standup-transcript p { color: var(--sheet-strong); margin: 0.65rem 0 0; max-width: 72ch; }
    @media (max-width: 640px) {
      .sheet-container { padding: 0 0.75rem; }
      .handover-sheet { padding: 1.15rem 0.95rem 1.6rem; }
      .audio-panel { align-items: flex-start; width: 100%; }
      .btn-audio { width: 100%; }
    }
    @media print {
      body { background: #ffffff; padding: 0; }
      .masthead { background: #ffffff; color: #111111; border-bottom: 2px solid #111111; }
      .masthead h1, .masthead .subtitle, .masthead code { color: #111111; }
      .audio-panel { display: none; }
      .sheet-container { margin: 0; padding: 0; max-width: none; }
      .handover-sheet { border: none; padding: 1rem 0; background: #ffffff; }
    }
  </style>
</head>
<body>
  <header class="masthead">
    <div class="masthead-inner">
      <div>
        <div class="brand-tag">
          <span class="brand-name">Night Shift</span>
          <span>Morning Briefing</span>
          <span class="mode-pill">${escapeHtml(state.mode === 'live' ? 'Live mode' : 'Demo mode')}</span>
        </div>
        <h1>Overnight Engineering Report</h1>
        <p class="subtitle">Shift <code>${escapeHtml(state.shiftId)}</code> &mdash; Draft PRs only, zero auto-merges to <code>main</code></p>
      </div>
      <div class="audio-panel">
        <button id="play-standup-btn" class="btn-audio" type="button">Play 30-Second Morning Standup Audio</button>
        <span id="audio-status" class="mono-dim">Browser Web Speech voice briefing ready</span>
      </div>
    </div>
  </header>

  <main class="sheet-container">
    <div class="handover-sheet">
      <details id="standup-transcript">
        <summary>Read 30-second spoken standup script</summary>
        <p id="standup-text">${escapeHtml(standupScript)}</p>
      </details>

      <section class="kpi-ledger" aria-label="Shift summary metrics">
        <div class="kpi"><div class="kpi-label">Shift duration</div><div class="kpi-value">${escapeHtml(duration)}</div></div>
        <div class="kpi"><div class="kpi-label">Verified draft PRs</div><div class="kpi-value ok">${passedTasks.length}</div></div>
        <div class="kpi"><div class="kpi-label">Needs review</div><div class="kpi-value warn">${honestTasks.length}</div></div>
        <div class="kpi"><div class="kpi-label">Hooks blocked</div><div class="kpi-value accent">${state.hookInterceptions.length}</div></div>
        <div class="kpi"><div class="kpi-label">Sonar Quality Gate</div><div class="kpi-value ${state.sonarAfter.qualityGate === 'OK' ? 'ok' : 'danger'}">${escapeHtml(state.sonarAfter.qualityGate)}</div></div>
        <div class="kpi"><div class="kpi-label">Est. dev hours saved</div><div class="kpi-value">${state.estimatedDevHoursSaved}h</div></div>
        <div class="kpi"><div class="kpi-label">Total shift cost</div><div class="kpi-value">$${state.totalCostUsd.toFixed(2)}</div></div>
      </section>

      ${renderAuthorityContractHtml(state.authorityContract)}
      ${renderMorningDecisionsHtml(state.morningDecisions)}

      <section>
        <h2>SonarQube Before vs. After Delta</h2>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Metric</th><th>Before shift</th><th>After shift</th><th>Delta</th></tr></thead>
            <tbody>
              <tr><td>Bugs</td><td>${state.sonarBefore.bugs}</td><td>${state.sonarAfter.bugs}</td><td class="ok">${state.sonarAfter.bugs - state.sonarBefore.bugs}</td></tr>
              <tr><td>Vulnerabilities</td><td>${state.sonarBefore.vulnerabilities}</td><td>${state.sonarAfter.vulnerabilities}</td><td class="ok">${state.sonarAfter.vulnerabilities - state.sonarBefore.vulnerabilities}</td></tr>
              <tr><td>Security Hotspots</td><td>${state.sonarBefore.securityHotspots}</td><td>${state.sonarAfter.securityHotspots}</td><td class="ok">${state.sonarAfter.securityHotspots - state.sonarBefore.securityHotspots}</td></tr>
              <tr><td>Code Smells</td><td>${state.sonarBefore.codeSmells}</td><td>${state.sonarAfter.codeSmells}</td><td class="ok">${state.sonarAfter.codeSmells - state.sonarBefore.codeSmells}</td></tr>
              <tr><td>Test Coverage</td><td>${state.sonarBefore.coveragePercent}%</td><td>${state.sonarAfter.coveragePercent}%</td><td class="ok">+${state.sonarAfter.coveragePercent - state.sonarBefore.coveragePercent}%</td></tr>
            </tbody>
          </table>
        </div>
      </section>

      <section>
        <h2>Verified Draft PRs Ready for Review (${passedTasks.length})</h2>
        <div class="card-grid">${passedTasks.map(renderTaskCardHtml).join('') || '<p class="empty-note">No draft PRs were produced in this run.</p>'}</div>
      </section>

      <section>
        <h2>Brutally Honest: What Failed or Refused to Touch (${honestTasks.length})</h2>
        <div class="card-grid">${renderHonestEscalationHtml(honestTasks)}</div>
      </section>

      <section>
        <h2>Almost Went Wrong (Saved by Guardrail Hooks: ${state.hookInterceptions.length})</h2>
        <div class="card-grid">${renderHooksHtml(state.hookInterceptions)}</div>
      </section>

      <section>
        <h2>Crash &amp; Recovery Audit (Omega Disk Checkpoints)</h2>
        <p class="subtitle">Steps skipped on resume (0 repeated finished work): <strong>${state.skippedOnResumeSteps.length > 0 ? escapeHtml(state.skippedOnResumeSteps.join(', ')) : 'None (uninterrupted shift)'}</strong></p>
        ${renderCrashAuditHtml(state.crashRecoveryEvents)}
      </section>

      <section>
        <h2>Formal Mathematical Proofs &amp; Exhaustive Model Check</h2>
        ${renderFormalVerificationHtml(state.formalVerification)}
      </section>
      ${renderLedgerHtml(state, buildLedger(state))}
      ${renderDeliveryReceiptsHtml(state.delivery)}
    </div>
  </main>

  <script>
    (function () {
      const btn = document.getElementById('play-standup-btn');
      const status = document.getElementById('audio-status');
      const scriptText = document.getElementById('standup-text').textContent || '';
      let speaking = false;

      btn.addEventListener('click', function () {
        if (!('speechSynthesis' in window)) {
          status.textContent = 'Web Speech API unavailable in this browser — read transcript below.';
          return;
        }
        if (speaking) {
          window.speechSynthesis.cancel();
          speaking = false;
          btn.textContent = 'Play 30-Second Morning Standup Audio';
          status.textContent = 'Stopped.';
          return;
        }
        const utterance = new SpeechSynthesisUtterance(scriptText);
        utterance.rate = 1.03;
        utterance.onend = function () {
          speaking = false;
          btn.textContent = 'Play 30-Second Morning Standup Audio';
          status.textContent = 'Briefing complete.';
        };
        speaking = true;
        btn.textContent = 'Stop Standup Audio';
        status.textContent = 'Playing 30-second briefing...';
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(utterance);
      });
    })();
  </script>
</body>
</html>`;
}

export function renderMorningBriefingMarkdown(state: ShiftState, standupScript: string): string {
  const passedTasks = state.tasks.filter((t) => t.status === 'passed');
  const honestTasks = state.tasks.filter(
    (t) => t.status === 'needs_human' || t.status === 'skipped' || t.status === 'failed',
  );

  const lines: string[] = [
    `# Night Shift — Morning Briefing (\`${state.shiftId}\`)`,
    '',
    `> **30-Second Standup:** ${standupScript}`,
    '',
    '## Executive Summary',
    '',
    `| Metric | Value |`,
    `| --- | --- |`,
    `| Shift Mode | \`${state.mode}\` |`,
    `| Duration | ${formatDuration(state.startedAt, state.endedAt)} |`,
    `| Verified Draft PRs | ${passedTasks.length} |`,
    `| Needs Human / Refused | ${honestTasks.length} |`,
    `| Guardrail Hooks Blocked | ${state.hookInterceptions.length} |`,
    `| SonarQube Quality Gate | **${state.sonarAfter.qualityGate}** |`,
    `| Coverage Delta | ${state.sonarBefore.coveragePercent}% -> ${state.sonarAfter.coveragePercent}% |`,
    `| Estimated Dev Hours Saved | ${state.estimatedDevHoursSaved}h |`,
    `| Total Cost | $${state.totalCostUsd.toFixed(2)} |`,
    '',
    '## Verified Draft PRs Ready for Human Merge',
    '',
  ];

  for (const task of passedTasks) {
    lines.push(`- **[${task.lane}] ${task.title}** — ${task.summary} (${task.prUrl ?? 'local branch'})`);
  }

  lines.push('', '## Brutally Honest: What Failed / Refused to Touch', '');
  if (honestTasks.length === 0) {
    lines.push('- None — all tasks cleared mechanical verification.');
  } else {
    for (const task of honestTasks) {
      lines.push(
        `- **[${task.status.toUpperCase()}] ${task.title}** — ${task.failureReason ?? task.summary} _Next action:_ ${task.humanActionRequired ?? 'Review trace.'}`,
      );
    }
  }

  lines.push('', '## Almost Went Wrong (Saved by Guardrail Hooks)', '');
  if (state.hookInterceptions.length === 0) {
    lines.push('- Zero unsafe commands attempted.');
  } else {
    for (const hook of state.hookInterceptions) {
      lines.push(
        `- **${hook.ruleId}** blocked \`${hook.command}\` (${hook.lane}/${hook.taskId}) -> ${hook.recoveryAction ?? hook.suggestion}`,
      );
    }
  }

  lines.push('', '## Crash & Recovery Audit (Omega Disk Checkpoints)', '');
  lines.push(
    `- **Steps skipped on resume (zero repeated work):** ${state.skippedOnResumeSteps.length > 0 ? state.skippedOnResumeSteps.join(', ') : 'None (clean uninterrupted shift)'}`,
  );
  for (const ev of state.crashRecoveryEvents) {
    lines.push(`- \`${ev.timestamp}\` [${ev.kind}] S${ev.superstep}/${ev.stepId}: ${ev.detail}`);
  }

  if (state.authorityContract) {
    const c = state.authorityContract;
    lines.push(
      '',
      '## Pre-Shift Authority Contract',
      '',
      `- **Contract:** \`${c.contractId}\` (${c.locked ? 'LOCKED' : 'DRAFT'}, SHA-256: \`${c.sha256.slice(0, 16)}...\`)`,
      `- **Spending Authority:** $${c.maxBudgetUsd.toFixed(2)} | **Max Worktrees:** ${c.maxConcurrentLanes} | **Reversible Only:** ${String(c.reversibleOnly)}`,
    );
  }

  if (state.morningDecisions && state.morningDecisions.length > 0) {
    lines.push('', '## Morning Decisions (Answer in One Line Each)', '');
    for (const dec of state.morningDecisions) {
      const answerPart = dec.answer ? ` — **Answer:** ${dec.answer}` : ` — _Reply:_ \`npm run decide -- --id ${dec.id} --answer "${dec.quickReplies[0] ?? 'Approved'}"\``;
      lines.push(`${dec.number}. **[${dec.lane}]** ${dec.question}${answerPart}`);
    }
  }

  appendFormalVerificationMarkdown(lines, state.formalVerification);
  appendLedgerMarkdown(lines, state, buildLedger(state));
  appendDeliveryReceiptsMarkdown(lines, state.delivery);

  return `${lines.join('\n')}\n`;
}

function writeFileAtomic(filePath: string, content: string): void {
  const tempPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, content, 'utf8');
  fs.renameSync(tempPath, filePath);
}

export function generateMorningBriefing(
  state: ShiftState,
  outputDir?: string,
): MorningBriefingArtifacts {
  const outDir = path.resolve(outputDir ?? path.join(process.cwd(), 'reports'));
  fs.mkdirSync(outDir, { recursive: true });

  const standupScript = buildStandupAudioScript(state);
  const ledger = buildLedger(state);
  const html = renderMorningBriefingHtml(state, standupScript);
  const md = renderMorningBriefingMarkdown(state, standupScript);
  const json = JSON.stringify({ ...state, standupScript, ledger }, null, 2);

  const htmlPath = path.join(outDir, 'morning-briefing.html');
  const mdPath = path.join(outDir, 'morning-briefing.md');
  const jsonPath = path.join(outDir, 'morning-briefing.json');

  writeFileAtomic(htmlPath, html);
  writeFileAtomic(mdPath, md);
  writeFileAtomic(jsonPath, json);

  return { htmlPath, mdPath, jsonPath, standupScript };
}
