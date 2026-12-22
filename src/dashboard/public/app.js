(function () {
  const LANES = [
    { id: 'sonar-remediation', label: 'Lane 1 · Sonar Debt & Security' },
    { id: 'flaky-coverage', label: 'Lane 2 · Flaky Tests & Coverage' },
    { id: 'dep-cve-upgrade', label: 'Lane 3 · Deps & CVE Upgrades' },
    { id: 'issue-to-pr', label: 'Lane 4 · GitHub Issues -> Draft PR' },
  ];

  let latestState = null;
  let selectedTaskId = null;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function statusBadgeClass(status) {
    if (status === 'passed') return 'badge badge-ok';
    if (status === 'needs_human' || status === 'skipped' || status === 'blocked_hook') return 'badge badge-warn';
    if (status === 'failed') return 'badge badge-danger';
    return 'badge badge-neutral';
  }

  function renderHeaderAndTelemetry(state) {
    document.getElementById('mode-badge').textContent = String(state.mode || 'demo').toUpperCase();
    const gateEl = document.getElementById('quality-gate-badge');
    const gate = state.sonarAfter?.qualityGate || 'OK';
    gateEl.textContent = `SONAR GATE: ${gate}`;
    gateEl.className = gate === 'OK' ? 'badge badge-ok' : 'badge badge-danger';

    const proofsBadge = document.getElementById('formal-proofs-badge');
    const fv = state.formalVerification;
    if (fv) {
      const statesText = Number(fv.statesExplored || 0).toLocaleString('en-US');
      const bugsCount = Number(fv.counterexamplesCount || 0);
      proofsBadge.textContent = `PROOFS: ${statesText} STATES · ${bugsCount} BUGS`;
      proofsBadge.className =
        fv.modelCheckPassed && bugsCount === 0 ? 'badge badge-ok' : 'badge badge-danger';
    } else {
      proofsBadge.textContent = 'PROOFS: PENDING';
      proofsBadge.className = 'badge badge-neutral';
    }

    const ksBtn = document.getElementById('kill-switch-toggle');
    const active = Boolean(state.killSwitchActive);
    ksBtn.textContent = active ? 'Kill Switch: ACTIVE' : 'Kill Switch: OFF';
    ksBtn.setAttribute('aria-pressed', String(active));
    ksBtn.classList.toggle('active', active);

    const passed = (state.tasks || []).filter((t) => t.status === 'passed').length;
    const human = (state.tasks || []).filter((t) => t.status === 'needs_human' || t.status === 'skipped').length;
    document.getElementById('metric-shift').textContent = state.shiftId || 'idle';
    document.getElementById('metric-passed').textContent = String(passed);
    document.getElementById('metric-human').textContent = String(human);
    document.getElementById('metric-hooks').textContent = String((state.hookInterceptions || []).length);
    document.getElementById('metric-budget').textContent =
      `$${Number(state.totalCostUsd || 0).toFixed(2)} / $${Number(state.budgetUsd || 15).toFixed(2)}`;
    document.getElementById('metric-coverage').textContent =
      `${state.sonarBefore?.coveragePercent ?? 0}% -> ${state.sonarAfter?.coveragePercent ?? 0}%`;
    document.getElementById('checkpoint-pill').textContent =
      `${(state.crashRecoveryEvents || []).length} checkpoint events`;
    document.getElementById('resume-badge').textContent =
      `${(state.skippedOnResumeSteps || []).length} skipped on resume`;
  }

  function renderInspector(task) {
    const container = document.getElementById('loop-inspector');
    const idLabel = document.getElementById('inspector-task-id');
    container.replaceChildren();

    if (!task) {
      idLabel.textContent = 'Select a task';
      container.appendChild(
        el('p', 'empty-state', 'Select any task card from the 4-lane matrix to inspect its Brain+Hands loop and verified diff.'),
      );
      return;
    }

    idLabel.textContent = task.taskId;
    const head = el('div', 'feed-item');
    head.appendChild(el('div', 'task-title', task.title));
    head.appendChild(el('p', 'task-summary', task.summary));
    if (task.failureReason) {
      head.appendChild(el('p', 'task-summary danger', `Stopped because: ${task.failureReason}`));
    }
    if (task.humanActionRequired) {
      head.appendChild(el('p', 'task-summary warn', `Human action: ${task.humanActionRequired}`));
    }
    container.appendChild(head);

    for (const step of task.loopTrace || []) {
      const item = el('div', 'feed-item');
      item.appendChild(el('div', 'mono-dim', `[iter ${step.iteration}] ${String(step.phase).toUpperCase()}`));
      item.appendChild(el('div', '', step.summary));
      if (step.detail) {
        item.appendChild(el('div', 'mono-dim', step.detail));
      }
      container.appendChild(item);
    }

    if (task.diffPreview) {
      container.appendChild(el('pre', 'code-block', task.diffPreview));
    }
  }

  function renderLanes(state) {
    const root = document.getElementById('lane-matrix');
    root.replaceChildren();
    const tasks = state.tasks || [];
    if (!selectedTaskId && tasks.length > 0) {
      selectedTaskId = tasks[0].taskId;
    }

    for (const lane of LANES) {
      const section = el('div', 'lane-section');
      const laneTasks = tasks.filter((t) => t.lane === lane.id);
      const row = el('div', 'lane-title-row');
      row.appendChild(el('span', 'lane-name', lane.label));
      row.appendChild(el('span', 'mono-dim', `${laneTasks.length} task(s)`));
      section.appendChild(row);

      if (laneTasks.length === 0) {
        section.appendChild(el('p', 'empty-state', 'Run `npm run demo` to populate this lane.'));
      } else {
        for (const task of laneTasks) {
          const btn = el('button', `task-btn${task.taskId === selectedTaskId ? ' selected' : ''}`);
          btn.type = 'button';
          const top = el('div', 'task-top');
          top.appendChild(el('span', 'task-title', task.title));
          top.appendChild(el('span', statusBadgeClass(task.status), task.status.replace('_', ' ')));
          btn.appendChild(top);
          btn.appendChild(el('p', 'task-summary', task.summary));
          btn.addEventListener('click', () => {
            selectedTaskId = task.taskId;
            renderLanes(latestState);
            renderInspector(task);
          });
          section.appendChild(btn);
        }
      }
      root.appendChild(section);
    }

    const activeTask = tasks.find((t) => t.taskId === selectedTaskId) || null;
    renderInspector(activeTask);
  }

  function renderHooks(state) {
    const feed = document.getElementById('hook-feed');
    feed.replaceChildren();
    const hooks = state.hookInterceptions || [];
    if (hooks.length === 0) {
      feed.appendChild(el('p', 'empty-state', 'No dangerous commands intercepted yet.'));
      return;
    }
    for (const hook of hooks) {
      const card = el('div', 'feed-item');
      card.appendChild(el('div', 'mono accent', `${hook.ruleId} · ${hook.lane}`));
      card.appendChild(el('pre', 'code-block', hook.command));
      card.appendChild(el('p', 'task-summary', hook.reason));
      card.appendChild(el('p', 'mono-dim', hook.recoveryAction || hook.suggestion));
      feed.appendChild(card);
    }
  }

  function renderCheckpoints(state) {
    const feed = document.getElementById('checkpoint-feed');
    feed.replaceChildren();
    const events = (state.crashRecoveryEvents || []).slice(-10).reverse();
    if (events.length === 0) {
      feed.appendChild(el('p', 'empty-state', 'No Omega checkpoints recorded yet.'));
      return;
    }
    for (const ev of events) {
      const card = el('div', 'feed-item');
      card.appendChild(el('div', 'mono-dim', `${ev.timestamp.slice(11, 19)} UTC · S${ev.superstep} · ${ev.kind}`));
      card.appendChild(el('div', '', ev.detail));
      feed.appendChild(card);
    }
  }

  function createProofStat(label, value, valueClass) {
    const stat = el('div', 'proof-stat');
    stat.appendChild(el('span', 'metric-label', label));
    stat.appendChild(el('span', `mono ${valueClass || ''}`.trim(), value));
    return stat;
  }

  function renderFormalVerification(state) {
    const feed = document.getElementById('formal-proofs-feed');
    const pill = document.getElementById('proofs-status-pill');
    feed.replaceChildren();
    const fv = state.formalVerification;
    if (!fv) {
      pill.textContent = 'Pending';
      feed.appendChild(
        el('p', 'empty-state', 'Run `npm run verify-proofs` or `npm run demo` to generate formal proof telemetry.'),
      );
      return;
    }

    const allOk = Boolean(fv.modelCheckPassed) && fv.counterexamplesCount === 0;
    pill.textContent = allOk ? 'VERIFIED' : 'FAILED';

    const grid = el('div', 'proof-stat-grid');
    grid.appendChild(
      createProofStat('States Explored', Number(fv.statesExplored || 0).toLocaleString('en-US'), 'ok'),
    );
    grid.appendChild(
      createProofStat('Transitions', Number(fv.transitionsChecked || 0).toLocaleString('en-US'), 'accent'),
    );
    grid.appendChild(
      createProofStat(
        'Invariants',
        `${fv.invariantsPassed}/${fv.invariantsTotal} · ${fv.counterexamplesCount} bugs`,
        allOk ? 'ok' : 'danger',
      ),
    );
    grid.appendChild(
      createProofStat(
        'Planted Bugs Caught',
        `${fv.plantedBugsCaught}/${fv.plantedBugsTotal}`,
        fv.plantedBugsCaught === fv.plantedBugsTotal ? 'ok' : 'danger',
      ),
    );
    feed.appendChild(grid);

    const anttCard = el('div', 'feed-item');
    const anttRow = el('div', 'proof-row');
    anttRow.appendChild(el('span', 'mono accent', 'Anthropic Rattle + AnTT'));
    const anttVerified = fv.anttProofStatus === 'verified';
    const anttDenom = Math.max(6, Number(fv.anttTheoremsProved || 0));
    const anttBadgeText = anttVerified
      ? `${fv.anttTheoremsProved}/${anttDenom} PROVED`
      : `PENDING (${fv.anttTheoremsProved}/6)`;
    anttRow.appendChild(
      el('span', anttVerified ? 'badge badge-ok' : 'badge badge-warn', anttBadgeText),
    );
    anttCard.appendChild(anttRow);
    if (fv.anttReceiptHash) {
      anttCard.appendChild(
        el('div', 'mono-dim', `Receipt SHA-256: ${String(fv.anttReceiptHash).slice(0, 24)}...`),
      );
    } else {
      anttCard.appendChild(
        el('div', 'mono-dim', 'Awaiting verification/rattle/proof-receipt.json'),
      );
    }
    feed.appendChild(anttCard);
  }

  function renderAll(state) {
    latestState = state;
    renderHeaderAndTelemetry(state);
    renderLanes(state);
    renderFormalVerification(state);
    renderHooks(state);
    renderCheckpoints(state);
  }

  function deliveryStatusBadge(status) {
    if (status === 'sent') return 'badge badge-ok';
    if (status === 'dry_run') return 'badge badge-neutral';
    if (status === 'failed') return 'badge badge-danger';
    return 'badge badge-warn';
  }

  function renderDeliveryStatus(data) {
    const channelFeed = document.getElementById('delivery-channels');
    const receiptFeed = document.getElementById('delivery-receipt-feed');
    const pill = document.getElementById('delivery-status-pill');
    if (!channelFeed || !receiptFeed || !pill) return;

    const channels = data.channels || [];
    const readyCount = channels.filter((c) => c.enabled && c.configured).length;
    pill.textContent = `${readyCount}/${channels.length} ready`;

    channelFeed.replaceChildren();
    for (const ch of channels) {
      const card = el('div', 'feed-item');
      const row = el('div', 'proof-row');
      row.appendChild(el('span', 'mono', ch.channel.toUpperCase()));
      const label = !ch.enabled ? 'DISABLED' : ch.configured ? 'READY' : 'UNCONFIGURED';
      const cls = !ch.enabled ? 'badge badge-neutral' : ch.configured ? 'badge badge-ok' : 'badge badge-warn';
      row.appendChild(el('span', cls, label));
      card.appendChild(row);
      card.appendChild(el('div', 'mono-dim', `${ch.provider} · ${ch.target}`));
      channelFeed.appendChild(card);
    }

    receiptFeed.replaceChildren();
    const receipt = data.latestReceipt;
    if (!receipt || !(receipt.results || []).length) {
      receiptFeed.appendChild(el('p', 'empty-state', 'No delivery receipts yet. Click Preview (Dry Run) to inspect payloads.'));
      return;
    }
    const header = el('div', 'mono-dim', `Last attempt: ${String(receipt.attemptedAt || '').slice(11, 19)} UTC${receipt.dryRun ? ' · DRY RUN' : ''}`);
    receiptFeed.appendChild(header);
    for (const res of receipt.results) {
      const card = el('div', 'feed-item');
      const row = el('div', 'proof-row');
      row.appendChild(el('span', 'mono', `${res.channel.toUpperCase()} (${res.provider || '—'})`));
      row.appendChild(el('span', deliveryStatusBadge(res.status), String(res.status).replace('_', ' ').toUpperCase()));
      card.appendChild(row);
      card.appendChild(el('div', 'mono-dim', res.error ? `${res.detail} — ${res.error}` : res.detail));
      receiptFeed.appendChild(card);
    }
  }

  async function refreshDeliveryStatus() {
    try {
      const res = await fetch('/api/delivery');
      if (res.ok) {
        renderDeliveryStatus(await res.json());
      }
    } catch {
      // Ignore transient dashboard polling errors
    }
  }

  async function triggerDelivery(dryRun) {
    const dryBtn = document.getElementById('deliver-dry-run-btn');
    const sendBtn = document.getElementById('deliver-now-btn');
    const pill = document.getElementById('delivery-status-pill');
    if (dryBtn) dryBtn.disabled = true;
    if (sendBtn) sendBtn.disabled = true;
    if (pill) pill.textContent = dryRun ? 'Building preview...' : 'Sending...';
    try {
      const res = await fetch('/api/deliver', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun }),
      });
      if (res.ok) {
        const data = await res.json();
        renderDeliveryStatus({ channels: data.channels, latestReceipt: data.receipt });
      } else if (pill) {
        pill.textContent = `Error (${res.status})`;
      }
    } catch {
      if (pill) pill.textContent = 'Network error';
    } finally {
      if (dryBtn) dryBtn.disabled = false;
      if (sendBtn) sendBtn.disabled = false;
    }
  }

  const dryRunBtn = document.getElementById('deliver-dry-run-btn');
  if (dryRunBtn) dryRunBtn.addEventListener('click', () => { void triggerDelivery(true); });
  const sendNowBtn = document.getElementById('deliver-now-btn');
  if (sendNowBtn) sendNowBtn.addEventListener('click', () => { void triggerDelivery(false); });

  document.getElementById('kill-switch-toggle').addEventListener('click', async () => {
    const res = await fetch('/api/kill-switch', { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      if (data.state) renderAll(data.state);
    }
  });

  fetch('/api/state')
    .then((res) => res.json())
    .then((state) => renderAll(state))
    .catch(() => {});

  void refreshDeliveryStatus();

  const stream = new EventSource('/api/events');
  stream.addEventListener('state', (event) => {
    try {
      renderAll(JSON.parse(event.data));
    } catch {
      // Ignore malformed SSE frame
    }
  });
})();
