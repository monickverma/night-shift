import fs from 'node:fs';
import path from 'node:path';
import type {
  CrashRecoveryEvent,
  DeliveryBatchResult,
  DeliveryStatus,
  FormalVerificationSummary,
  HookInterception,
  LaneTaskResult,
  ShiftState,
} from '../types.js';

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

function renderTaskCardHtml(task: LaneTaskResult): string {
  const statusClass = task.status === 'passed' ? 'badge-ok' : 'badge-warn';
  const diffBlock = task.diffPreview
    ? `<details class="diff-box"><summary>Inspect verified diff (${escapeHtml(task.branch ?? task.taskId)})</summary><pre><code>${escapeHtml(task.diffPreview)}</code></pre></details>`
    : '';
  const loopSteps = task.loopTrace
    .map(
      (step) =>
        `<li><span class="pill">${escapeHtml(step.phase)}</span> ${escapeHtml(step.summary)}</li>`,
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
        <span>Iterations: <strong>${task.iterations}</strong></span>
        <span>Cost: <strong>$${task.estimatedCostUsd.toFixed(2)}</strong></span>
        ${task.prUrl ? `<a class="pr-link" href="${escapeHtml(task.prUrl)}" target="_blank" rel="noopener noreferrer">Open Draft PR</a>` : ''}
      </div>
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
    .map(
      (task) => `
      <article class="card honest-card">
        <div class="card-head">
          <div>
            <span class="lane-tag">${escapeHtml(task.lane)}</span>
            <h3>${escapeHtml(task.title)}</h3>
          </div>
          <span class="badge badge-danger">${escapeHtml(task.status.replace('_', ' '))}</span>
        </div>
        <p class="summary">${escapeHtml(task.summary)}</p>
        <p class="detail-line"><strong>Why we stopped:</strong> ${escapeHtml(task.failureReason ?? 'Did not pass mechanical verification.')}</p>
        <p class="detail-line"><strong>Decision needed from you:</strong> ${escapeHtml(task.humanActionRequired ?? 'Review logs and decide next step.')}</p>
      </article>`,
    )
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
  if (fv.anttProofStatus === 'verified') {
    const denom = Math.max(6, fv.anttTheoremsProved);
    return `${fv.anttTheoremsProved}/${denom} proved`;
  }
  return `Pending (${fv.anttTheoremsProved}/6 proved)`;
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
        <p class="detail-line">Injects 4 concrete protocol bugs (shared-object early free, missing checkpoint dedup, kill-switch bypass, unverified PR admission) and proves the checker produces minimal counterexamples for every mutant.</p>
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
  <style>
    :root {
      --bg: #08080a;
      --surface: #121216;
      --surface-2: #18181f;
      --border: #26262d;
      --text: #ececf1;
      --muted: #9898a6;
      --accent: #ac9aff;
      --ok: #34d399;
      --warn: #fbbf24;
      --danger: #f87171;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif;
      line-height: 1.55;
      padding: 2rem 1.25rem 4rem;
    }
    .container { max-width: 1080px; margin: 0 auto; }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-start;
      gap: 1rem;
      padding-bottom: 1.5rem;
      border-bottom: 1px solid var(--border);
    }
    .eyebrow {
      font-family: ui-monospace, "Cascadia Code", Consolas, monospace;
      color: var(--accent);
      font-size: 0.8rem;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }
    h1 { margin: 0.35rem 0 0.25rem; font-size: 1.9rem; letter-spacing: -0.02em; }
    h2 { margin: 2.5rem 0 1rem; font-size: 1.25rem; letter-spacing: -0.01em; border-bottom: 1px solid var(--border); padding-bottom: 0.5rem; }
    h3 { margin: 0.25rem 0 0; font-size: 1.02rem; }
    .subtitle { color: var(--muted); margin: 0; font-size: 0.95rem; }
    .audio-panel { display: flex; flex-direction: column; align-items: flex-end; gap: 0.5rem; }
    .btn-audio {
      min-height: 44px;
      padding: 0.65rem 1.15rem;
      background: var(--accent);
      color: #0b0914;
      font-weight: 600;
      border: none;
      border-radius: 8px;
      cursor: pointer;
      font-size: 0.92rem;
    }
    .btn-audio:hover { opacity: 0.92; }
    .btn-audio:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
    .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 0.85rem; margin-top: 1.5rem; }
    .kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 1rem; }
    .kpi-label { color: var(--muted); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.05em; }
    .kpi-value { font-family: ui-monospace, Consolas, monospace; font-size: 1.45rem; font-weight: 700; margin-top: 0.35rem; }
    .ok { color: var(--ok); }
    .warn { color: var(--warn); }
    .danger { color: var(--danger); }
    .accent { color: var(--accent); }
    .card-grid { display: grid; gap: 1rem; }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 1.15rem 1.25rem; }
    .honest-card { border-left: 3px solid var(--danger); }
    .hook-card { border-left: 3px solid var(--accent); }
    .proof-card { border-left: 3px solid var(--ok); }
    .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 0.75rem; flex-wrap: wrap; }
    .lane-tag { font-family: ui-monospace, Consolas, monospace; font-size: 0.75rem; color: var(--accent); }
    .badge { font-family: ui-monospace, Consolas, monospace; font-size: 0.75rem; padding: 0.2rem 0.55rem; border-radius: 999px; text-transform: uppercase; border: 1px solid var(--border); }
    .badge-ok { color: var(--ok); border-color: rgba(52, 211, 153, 0.35); background: rgba(52, 211, 153, 0.08); }
    .badge-warn { color: var(--warn); border-color: rgba(251, 191, 36, 0.35); background: rgba(251, 191, 36, 0.08); }
    .badge-danger { color: var(--danger); border-color: rgba(248, 113, 113, 0.35); background: rgba(248, 113, 113, 0.08); }
    .badge-violet { color: var(--accent); border-color: rgba(172, 154, 255, 0.4); background: rgba(172, 154, 255, 0.1); }
    .summary { margin: 0.65rem 0; color: var(--text); }
    .detail-line { margin: 0.35rem 0; color: var(--muted); font-size: 0.92rem; }
    .meta-row { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; font-size: 0.85rem; color: var(--muted); margin-top: 0.75rem; }
    .pr-link { color: var(--accent); text-decoration: none; font-weight: 600; }
    .pr-link:hover { text-decoration: underline; }
    .blocked-cmd { background: var(--surface-2); border: 1px solid var(--border); border-radius: 6px; padding: 0.55rem 0.75rem; font-family: ui-monospace, Consolas, monospace; color: var(--danger); overflow-x: auto; }
    details { margin-top: 0.75rem; }
    summary { cursor: pointer; color: var(--accent); font-size: 0.88rem; }
    pre { background: #0b0b0e; border: 1px solid var(--border); border-radius: 8px; padding: 0.85rem; overflow-x: auto; font-size: 0.82rem; line-height: 1.45; }
    .loop-list { margin: 0.5rem 0 0; padding-left: 1.25rem; color: var(--muted); font-size: 0.88rem; }
    .pill { display: inline-block; font-family: ui-monospace, Consolas, monospace; font-size: 0.72rem; padding: 0.1rem 0.45rem; border-radius: 4px; background: var(--surface-2); border: 1px solid var(--border); color: var(--text); margin-right: 0.35rem; }
    .table-wrap { overflow-x: auto; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; }
    table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
    th, td { text-align: left; padding: 0.7rem 0.9rem; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; font-size: 0.78rem; text-transform: uppercase; }
    .mono-dim { font-family: ui-monospace, Consolas, monospace; color: var(--muted); font-size: 0.82rem; }
    .empty-note { color: var(--muted); font-style: italic; }
    #standup-transcript { margin-top: 0.85rem; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 0.85rem 1rem; color: var(--muted); font-size: 0.9rem; }
  </style>
</head>
<body>
  <main class="container">
    <header>
      <div>
        <div class="eyebrow">Night Shift &bull; Morning Briefing &bull; ${escapeHtml(state.mode.toUpperCase())} MODE</div>
        <h1>Overnight Engineering Report</h1>
        <p class="subtitle">Shift <code>${escapeHtml(state.shiftId)}</code> &bull; Draft PRs only &bull; Zero auto-merges to <code>main</code></p>
      </div>
      <div class="audio-panel">
        <button id="play-standup-btn" class="btn-audio" type="button">Play 30-Second Morning Standup Audio</button>
        <span id="audio-status" class="mono-dim">Browser Web Speech voice briefing ready</span>
      </div>
    </header>

    <details id="standup-transcript">
      <summary>Read 30-second spoken standup script</summary>
      <p id="standup-text">${escapeHtml(standupScript)}</p>
    </details>

    <section class="kpi-grid" aria-label="Shift summary metrics">
      <div class="kpi"><div class="kpi-label">Shift Duration</div><div class="kpi-value">${escapeHtml(duration)}</div></div>
      <div class="kpi"><div class="kpi-label">Verified Draft PRs</div><div class="kpi-value ok">${passedTasks.length}</div></div>
      <div class="kpi"><div class="kpi-label">Needs Human</div><div class="kpi-value warn">${honestTasks.length}</div></div>
      <div class="kpi"><div class="kpi-label">Hooks Blocked</div><div class="kpi-value accent">${state.hookInterceptions.length}</div></div>
      <div class="kpi"><div class="kpi-label">Sonar Quality Gate</div><div class="kpi-value ${state.sonarAfter.qualityGate === 'OK' ? 'ok' : 'danger'}">${escapeHtml(state.sonarAfter.qualityGate)}</div></div>
      <div class="kpi"><div class="kpi-label">Est. Dev Hours Saved</div><div class="kpi-value">${state.estimatedDevHoursSaved}h</div></div>
      <div class="kpi"><div class="kpi-label">Total Shift Cost</div><div class="kpi-value">$${state.totalCostUsd.toFixed(2)}</div></div>
    </section>

    <section>
      <h2>SonarQube Before vs. After Delta</h2>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Metric</th><th>Before Shift</th><th>After Shift</th><th>Delta</th></tr></thead>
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
    ${renderDeliveryReceiptsHtml(state.delivery)}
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

  appendFormalVerificationMarkdown(lines, state.formalVerification);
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
  const html = renderMorningBriefingHtml(state, standupScript);
  const md = renderMorningBriefingMarkdown(state, standupScript);
  const json = JSON.stringify({ ...state, standupScript }, null, 2);

  const htmlPath = path.join(outDir, 'morning-briefing.html');
  const mdPath = path.join(outDir, 'morning-briefing.md');
  const jsonPath = path.join(outDir, 'morning-briefing.json');

  writeFileAtomic(htmlPath, html);
  writeFileAtomic(mdPath, md);
  writeFileAtomic(jsonPath, json);

  return { htmlPath, mdPath, jsonPath, standupScript };
}
