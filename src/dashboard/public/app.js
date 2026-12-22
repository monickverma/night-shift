(function () {
  const LANES = [
    { id: 'sonar-remediation', label: 'Lane 1 · Sonar Debt & Security' },
    { id: 'flaky-coverage', label: 'Lane 2 · Flaky Tests & Coverage' },
    { id: 'dep-cve-upgrade', label: 'Lane 3 · Deps & CVE Upgrades' },
    { id: 'issue-to-pr', label: 'Lane 4 · GitHub Issues -> Draft PR' },
  ];
  const MAX_TERMINAL_NODES = 300;
  const TAB_ORDER = ['timeline', 'diff', 'hooks', 'directives'];

  let latestState = null;
  let latestRun = { status: 'idle', phase: 'Idle — ready for next shift', progressPercent: 0 };
  let selectedTaskId = null;
  let selectedThread = null;
  let activeTab = 'timeline';
  let autoScroll = true;
  let logStream = null;
  let renderedLogCount = 0;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function isSafeHttpUrl(url) {
    return typeof url === 'string' && (url.startsWith('https://') || url.startsWith('http://'));
  }

  function statusBadgeClass(status) {
    if (status === 'passed' || status === 'completed') return 'badge badge-ok';
    if (status === 'needs_human' || status === 'skipped' || status === 'blocked_hook' || status === 'halted' || status === 'queued') {
      return 'badge badge-warn';
    }
    if (status === 'running' || status === 'dispatched') return 'badge badge-neutral';
    if (status === 'failed') return 'badge badge-danger';
    return 'badge badge-neutral';
  }

  function setFeedback(id, text, tone) {
    const node = document.getElementById(id);
    if (!node) return;
    if (!text) {
      node.hidden = true;
      node.textContent = '';
      node.className = 'control-feedback';
      return;
    }
    node.hidden = false;
    node.textContent = text;
    node.className = tone ? `control-feedback ${tone}` : 'control-feedback';
  }

  function updatePulseDot() {
    const dot = document.getElementById('live-dot');
    if (!dot) return;
    dot.className = 'pulse-dot';
    if (latestState?.killSwitchActive) {
      dot.classList.add('halted');
    } else if (latestRun.status === 'running') {
      dot.classList.add('running');
    }
  }

  function renderRunControls(run) {
    latestRun = run || latestRun;
    const active = latestRun.status === 'running';
    const ksActive = Boolean(latestState?.killSwitchActive);
    const disableTriggers = active || ksActive;

    for (const id of ['btn-run-demo', 'btn-run-live', 'btn-pull-plug']) {
      const btn = document.getElementById(id);
      if (btn) btn.disabled = disableTriggers;
    }

    const badge = document.getElementById('run-state-badge');
    if (badge) {
      badge.textContent = String(latestRun.status || 'idle').toUpperCase();
      badge.className = statusBadgeClass(latestRun.status);
    }

    const phaseEl = document.getElementById('run-phase-text');
    if (phaseEl) {
      phaseEl.textContent = ksActive && !active
        ? 'Kill switch is active — turn it off to launch shifts.'
        : latestRun.phase || 'Idle — ready for next shift';
    }

    const pct = Math.max(0, Math.min(100, Number(latestRun.progressPercent || 0)));
    const pctEl = document.getElementById('run-progress-pct');
    const bar = document.getElementById('run-progressbar');
    const fill = document.getElementById('run-progress-fill');
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (bar) bar.setAttribute('aria-valuenow', String(pct));
    if (fill) {
      fill.style.width = `${pct}%`;
      fill.className = 'progress-fill';
      if (latestRun.status === 'failed') fill.classList.add('failed');
      if (latestRun.status === 'halted') fill.classList.add('halted');
    }

    updatePulseDot();
    updateSteerAvailability();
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
      proofsBadge.className = fv.modelCheckPassed && bugsCount === 0 ? 'badge badge-ok' : 'badge badge-danger';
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

  function syncTaskFilterOptions(tasks) {
    const select = document.getElementById('log-task-filter');
    if (!select) return;
    const previous = select.value;
    select.replaceChildren(el('option', '', 'All tasks'));
    select.firstChild.value = 'all';
    for (const task of tasks) {
      const opt = el('option', '', task.taskId);
      opt.value = task.taskId;
      select.appendChild(opt);
    }
    const stillExists = Array.from(select.options).some((o) => o.value === previous);
    select.value = stillExists ? previous : 'all';
  }

  function renderInspectorMeta(task, thread) {
    const badges = document.getElementById('inspector-meta-badges');
    const dirCount = document.getElementById('directives-count-pill');
    if (dirCount) {
      dirCount.textContent = String(thread?.directives ? thread.directives.length : 0);
    }
    if (!badges) return;
    badges.replaceChildren();
    if (!task) return;
    badges.appendChild(el('span', statusBadgeClass(task.status), task.status.replace('_', ' ').toUpperCase()));
    if (task.branch) {
      badges.appendChild(el('span', 'badge badge-neutral', task.branch));
    }
  }

  function renderTimelineTab(container, task, loopTrace) {
    const head = el('div', 'feed-item');
    head.appendChild(el('div', 'task-title', task.title));
    head.appendChild(el('p', 'task-summary', task.summary));
    const meta = el('div', 'task-meta-row');
    meta.appendChild(el('span', '', `iter: ${task.iterations ?? 1}`));
    meta.appendChild(el('span', '', `duration: ${task.durationMs ?? 0}ms`));
    meta.appendChild(el('span', '', `cost: $${Number(task.estimatedCostUsd || 0).toFixed(2)}`));
    if (isSafeHttpUrl(task.prUrl)) {
      const link = el('a', 'link-inline', task.prDraft ? 'Draft PR ->' : 'PR ->');
      link.href = task.prUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      meta.appendChild(link);
    }
    head.appendChild(meta);
    if (task.failureReason) {
      head.appendChild(el('p', 'task-summary danger', `Stopped because: ${task.failureReason}`));
    }
    if (task.humanActionRequired) {
      head.appendChild(el('p', 'task-summary warn', `Human action: ${task.humanActionRequired}`));
    }
    container.appendChild(head);

    for (const step of loopTrace) {
      const phase = String(step.phase || 'execute');
      const card = el('div', `feed-item timeline-step phase-${phase}`);
      const top = el('div', 'proof-row');
      top.appendChild(el('span', `phase-chip ${phase}`, `[iter ${step.iteration}] ${phase.toUpperCase()}`));
      top.appendChild(el('span', 'mono-dim', String(step.timestamp || '').slice(11, 19)));
      card.appendChild(top);
      card.appendChild(el('div', '', step.summary));
      if (step.detail) {
        card.appendChild(el('div', 'mono-dim', step.detail));
      }
      container.appendChild(card);
    }
  }

  function renderDiffTab(container, task, thread) {
    const wt = thread?.worktree || {
      branch: task.branch,
      worktreePath: task.worktreePath,
      confined: false,
      diffSource: task.diffPreview ? 'snapshot' : 'none',
      diffPreview: task.diffPreview || '',
    };

    const meta = el('div', 'feed-item diff-meta');
    meta.appendChild(el('span', 'mono', wt.branch || 'No worktree branch assigned'));
    const badges = el('div', 'inspector-badges');
    badges.appendChild(el('span', wt.confined ? 'badge badge-ok' : 'badge badge-neutral', wt.confined ? 'CONFINED WORKTREE' : 'SNAPSHOT ONLY'));
    badges.appendChild(el('span', 'badge badge-neutral', wt.diffSource === 'live_git' ? 'LIVE GIT DIFF' : wt.diffSource === 'snapshot' ? 'DIFF SNAPSHOT' : 'NO DIFF'));
    meta.appendChild(badges);
    container.appendChild(meta);

    if (!wt.diffPreview) {
      container.appendChild(el('p', 'empty-state', 'No diff preview recorded for this task yet.'));
      return;
    }

    const diffBox = el('div', 'diff-view');
    for (const line of String(wt.diffPreview).split('\n')) {
      let cls = 'diff-line';
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
        cls = 'diff-line meta';
      } else if (line.startsWith('@@')) {
        cls = 'diff-line hunk';
      } else if (line.startsWith('+')) {
        cls = 'diff-line add';
      } else if (line.startsWith('-')) {
        cls = 'diff-line del';
      }
      diffBox.appendChild(el('div', cls, line));
    }
    container.appendChild(diffBox);
  }

  function renderThreadHooksTab(container, hooks) {
    if (hooks.length === 0) {
      container.appendChild(el('p', 'empty-state', 'No guardrail interceptions recorded for this thread.'));
      return;
    }
    for (const hook of hooks) {
      const card = el('div', 'feed-item');
      card.appendChild(el('div', 'mono accent', `${hook.ruleId} · ${String(hook.timestamp || '').slice(11, 19)} UTC`));
      card.appendChild(el('pre', 'code-block', hook.command));
      card.appendChild(el('p', 'task-summary', hook.reason));
      card.appendChild(el('p', 'mono-dim', hook.recoveryAction || hook.suggestion));
      container.appendChild(card);
    }
  }

  function renderDirectivesTab(container, directives) {
    if (directives.length === 0) {
      container.appendChild(el('p', 'empty-state', 'No steering directives sent yet. Use the composer below to queue or run a scoped follow-up.'));
      return;
    }
    for (const dir of directives.slice().reverse()) {
      const card = el('div', 'feed-item');
      const top = el('div', 'proof-row');
      top.appendChild(el('span', 'mono-dim', `${dir.id} · ${String(dir.createdAt || '').slice(11, 19)} UTC`));
      top.appendChild(el('span', statusBadgeClass(dir.status), String(dir.status).replace('_', ' ').toUpperCase()));
      card.appendChild(top);
      card.appendChild(el('div', '', dir.instruction));
      if (dir.guardrailRuleId) {
        card.appendChild(el('p', 'task-summary warn', `Blocked by ${dir.guardrailRuleId}: ${dir.guardrailReason || ''}`));
      }
      if (dir.dispatchError) {
        card.appendChild(el('p', 'task-summary danger', dir.dispatchError));
      }
      if (dir.dispatchOutput) {
        card.appendChild(el('pre', 'code-block', dir.dispatchOutput));
      }
      container.appendChild(card);
    }
  }

  function renderInspector(task) {
    const container = document.getElementById('loop-inspector');
    const idLabel = document.getElementById('inspector-task-id');
    container.replaceChildren();
    container.setAttribute('aria-labelledby', `tab-${activeTab}`);

    if (!task) {
      idLabel.textContent = 'Select a task';
      renderInspectorMeta(null, null);
      container.appendChild(
        el('p', 'empty-state', 'Select any task card from the 4-lane matrix to inspect its Brain+Hands loop, worktree diff, hooks, and steering directives.'),
      );
      updateSteerAvailability();
      return;
    }

    const thread = selectedThread && selectedThread.task?.taskId === task.taskId ? selectedThread : null;
    idLabel.textContent = task.taskId;
    renderInspectorMeta(task, thread);

    if (activeTab === 'diff') {
      renderDiffTab(container, task, thread);
    } else if (activeTab === 'hooks') {
      renderThreadHooksTab(container, thread?.hookInterceptions || task.hookInterceptions || []);
    } else if (activeTab === 'directives') {
      renderDirectivesTab(container, thread?.directives || []);
    } else {
      renderTimelineTab(container, task, thread?.loopTrace || task.loopTrace || []);
    }
    updateSteerAvailability();
  }

  function updateSteerAvailability() {
    const input = document.getElementById('steer-input');
    const modeSelect = document.getElementById('steer-dispatch-mode');
    const submitBtn = document.getElementById('steer-submit-btn');
    const hint = document.getElementById('steer-target-hint');
    if (!input || !modeSelect || !submitBtn || !hint) return;

    const ksActive = Boolean(latestState?.killSwitchActive);
    const hasTask = Boolean(selectedTaskId && (latestState?.tasks || []).some((t) => t.taskId === selectedTaskId));
    const confined = Boolean(selectedThread?.task?.taskId === selectedTaskId && selectedThread?.worktree?.confined);
    const dispatchOpt = modeSelect.querySelector('option[value="dispatch"]');

    if (dispatchOpt) {
      const canDispatch = confined && latestRun.status !== 'running' && !ksActive;
      dispatchOpt.disabled = !canDispatch;
      if (!canDispatch && modeSelect.value === 'dispatch') {
        modeSelect.value = 'queue';
      }
    }

    const disabled = !hasTask || ksActive;
    input.disabled = disabled;
    modeSelect.disabled = disabled;
    submitBtn.disabled = disabled;

    if (ksActive) {
      hint.textContent = 'Locked: Kill Switch ACTIVE';
    } else if (!hasTask) {
      hint.textContent = 'No thread selected';
    } else {
      hint.textContent = `Target: ${selectedTaskId}${confined ? ' (worktree ready)' : ' (queue only)'}`;
    }
  }

  async function fetchThreadDetail(taskId) {
    if (!taskId) return;
    try {
      const res = await fetch(`/api/threads/${encodeURIComponent(taskId)}`);
      if (!res.ok) return;
      const detail = await res.json();
      if (detail.task?.taskId === selectedTaskId) {
        selectedThread = detail;
        renderInspector(detail.task);
      }
    } catch {
      // Preserve snapshot view if transient request fails
    }
  }

  function selectTask(task) {
    selectedTaskId = task.taskId;
    selectedThread = null;
    setFeedback('steer-feedback', '', '');
    renderLanes(latestState);
    void fetchThreadDetail(task.taskId);
  }

  function renderLanes(state) {
    const root = document.getElementById('lane-matrix');
    root.replaceChildren();
    const tasks = state.tasks || [];
    syncTaskFilterOptions(tasks);

    if (!selectedTaskId && tasks.length > 0) {
      selectedTaskId = tasks[0].taskId;
      void fetchThreadDetail(selectedTaskId);
    }

    for (const lane of LANES) {
      const section = el('div', 'lane-section');
      const laneTasks = tasks.filter((t) => t.lane === lane.id);
      const row = el('div', 'lane-title-row');
      row.appendChild(el('span', 'lane-name', lane.label));
      row.appendChild(el('span', 'mono-dim', `${laneTasks.length} task(s)`));
      section.appendChild(row);

      if (laneTasks.length === 0) {
        section.appendChild(el('p', 'empty-state', 'Click "Run Demo Shift" above to populate this lane.'));
      } else {
        for (const task of laneTasks) {
          const btn = el('button', `task-btn${task.taskId === selectedTaskId ? ' selected' : ''}`);
          btn.type = 'button';
          const top = el('div', 'task-top');
          top.appendChild(el('span', 'task-title', task.title));
          top.appendChild(el('span', statusBadgeClass(task.status), task.status.replace('_', ' ')));
          btn.appendChild(top);
          btn.appendChild(el('p', 'task-summary', task.summary));
          const meta = el('div', 'task-meta-row');
          meta.appendChild(el('span', '', task.taskId));
          if ((task.hookInterceptions || []).length > 0) {
            meta.appendChild(el('span', 'accent', `${task.hookInterceptions.length} hook(s)`));
          }
          meta.appendChild(el('span', '', `$${Number(task.estimatedCostUsd || 0).toFixed(2)}`));
          btn.appendChild(meta);
          btn.addEventListener('click', () => selectTask(task));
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
        el('p', 'empty-state', 'Run `npm run verify-proofs` or click Run Demo Shift to generate formal proof telemetry.'),
      );
      return;
    }

    const allOk = Boolean(fv.modelCheckPassed) && fv.counterexamplesCount === 0;
    pill.textContent = allOk ? 'VERIFIED' : 'FAILED';

    const grid = el('div', 'proof-stat-grid');
    grid.appendChild(createProofStat('States Explored', Number(fv.statesExplored || 0).toLocaleString('en-US'), 'ok'));
    grid.appendChild(createProofStat('Transitions', Number(fv.transitionsChecked || 0).toLocaleString('en-US'), 'accent'));
    grid.appendChild(
      createProofStat('Invariants', `${fv.invariantsPassed}/${fv.invariantsTotal} · ${fv.counterexamplesCount} bugs`, allOk ? 'ok' : 'danger'),
    );
    grid.appendChild(
      createProofStat('Planted Bugs Caught', `${fv.plantedBugsCaught}/${fv.plantedBugsTotal}`, fv.plantedBugsCaught === fv.plantedBugsTotal ? 'ok' : 'danger'),
    );
    feed.appendChild(grid);

    const anttCard = el('div', 'feed-item');
    const anttRow = el('div', 'proof-row');
    anttRow.appendChild(el('span', 'mono accent', 'Anthropic Rattle + AnTT'));
    const anttVerified = fv.anttProofStatus === 'verified';
    const anttDenom = Math.max(6, Number(fv.anttTheoremsProved || 0));
    anttRow.appendChild(
      el('span', anttVerified ? 'badge badge-ok' : 'badge badge-warn', anttVerified ? `${fv.anttTheoremsProved}/${anttDenom} PROVED` : `PENDING (${fv.anttTheoremsProved}/6)`),
    );
    anttCard.appendChild(anttRow);
    anttCard.appendChild(
      el('div', 'mono-dim', fv.anttReceiptHash ? `Receipt SHA-256: ${String(fv.anttReceiptHash).slice(0, 24)}...` : 'Awaiting verification/rattle/proof-receipt.json'),
    );
    feed.appendChild(anttCard);
  }

  function renderAll(state) {
    latestState = state;
    renderHeaderAndTelemetry(state);
    renderLanes(state);
    renderFormalVerification(state);
    renderHooks(state);
    renderCheckpoints(state);
    renderRunControls(latestRun);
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
    receiptFeed.appendChild(
      el('div', 'mono-dim', `Last attempt: ${String(receipt.attemptedAt || '').slice(11, 19)} UTC${receipt.dryRun ? ' · DRY RUN' : ''}`),
    );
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

  function appendTerminalLine(entry) {
    const screen = document.getElementById('terminal-output');
    const countEl = document.getElementById('terminal-line-count');
    if (!screen) return;

    const row = el('div', 'log-row');
    row.appendChild(el('span', 'log-ts', String(entry.timestamp || '').slice(11, 19) || '--:--:--'));
    const lvl = String(entry.level || 'INFO');
    row.appendChild(el('span', `log-lvl ${lvl}`, entry.source === 'stderr' ? 'STDERR' : lvl));

    const body = el('span', 'log-text');
    if (entry.lane) {
      body.appendChild(el('span', 'log-tag', `[${entry.lane}]`));
    }
    if (entry.taskId) {
      body.appendChild(el('span', 'log-tag', `(${entry.taskId})`));
    }
    body.appendChild(document.createTextNode(String(entry.text || '')));
    row.appendChild(body);

    screen.appendChild(row);
    renderedLogCount += 1;
    while (screen.childNodes.length > MAX_TERMINAL_NODES) {
      screen.removeChild(screen.firstChild);
    }
    if (countEl) {
      countEl.textContent = `${screen.childNodes.length} lines`;
    }
    if (autoScroll) {
      screen.scrollTop = screen.scrollHeight;
    }
  }

  function connectLogStream() {
    if (logStream) {
      logStream.close();
    }
    const lane = document.getElementById('log-lane-filter')?.value || 'all';
    const taskId = document.getElementById('log-task-filter')?.value || 'all';
    const params = new URLSearchParams();
    if (lane !== 'all') params.set('lane', lane);
    if (taskId !== 'all') params.set('taskId', taskId);
    params.set('limit', '150');

    const statusBadge = document.getElementById('terminal-stream-status');
    const screen = document.getElementById('terminal-output');
    if (screen) {
      screen.replaceChildren();
      renderedLogCount = 0;
    }
    if (statusBadge) {
      statusBadge.textContent = 'CONNECTING';
      statusBadge.className = 'badge badge-neutral';
    }

    logStream = new EventSource(`/api/stream/logs?${params.toString()}`);
    logStream.addEventListener('snapshot', (event) => {
      if (statusBadge) {
        statusBadge.textContent = 'LIVE SSE';
        statusBadge.className = 'badge badge-ok';
      }
      try {
        const data = JSON.parse(event.data);
        const lines = data.lines || [];
        if (lines.length === 0 && screen) {
          screen.appendChild(el('p', 'empty-state', 'No matching log lines yet. Trigger a shift or clear filters to stream live output.'));
          return;
        }
        for (const line of lines) {
          appendTerminalLine(line);
        }
      } catch {
        // Ignore malformed snapshot frame
      }
    });
    logStream.addEventListener('log', (event) => {
      try {
        if (renderedLogCount === 0 && screen && screen.querySelector('.empty-state')) {
          screen.replaceChildren();
        }
        appendTerminalLine(JSON.parse(event.data));
      } catch {
        // Ignore malformed log frame
      }
    });
    logStream.onerror = () => {
      if (statusBadge) {
        statusBadge.textContent = 'RECONNECTING';
        statusBadge.className = 'badge badge-warn';
      }
    };
  }

  async function triggerShiftAction(endpoint, body, label) {
    setFeedback('run-feedback', `Launching ${label}...`, '');
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.run) {
        renderRunControls(data.run);
        setFeedback('run-feedback', `${label} started (${data.run.runId}). Streaming output below.`, 'ok');
      } else {
        setFeedback('run-feedback', data.error || `Request failed (${res.status})`, res.status === 423 ? 'danger' : 'warn');
        if (data.activeRun) renderRunControls(data.activeRun);
      }
    } catch {
      setFeedback('run-feedback', 'Network error while contacting Night Shift server.', 'danger');
    }
  }

  async function submitSteeringDirective(event) {
    event.preventDefault();
    if (!selectedTaskId) return;
    const input = document.getElementById('steer-input');
    const modeSelect = document.getElementById('steer-dispatch-mode');
    const submitBtn = document.getElementById('steer-submit-btn');
    const instruction = (input?.value || '').trim();
    if (!instruction) {
      setFeedback('steer-feedback', 'Enter a steering instruction before sending.', 'warn');
      return;
    }
    const dispatch = modeSelect?.value === 'dispatch';
    if (submitBtn) submitBtn.disabled = true;
    setFeedback('steer-feedback', dispatch ? 'Checking guardrails & dispatching worker...' : 'Checking guardrails & queueing directive...', '');

    try {
      const res = await fetch(`/api/threads/${encodeURIComponent(selectedTaskId)}/steer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction, dispatch }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.directive) {
        if (input) input.value = '';
        const tone = data.directive.status === 'failed' ? 'danger' : 'ok';
        const msg = dispatch
          ? `Directive ${data.directive.id} finished (${data.directive.status}).`
          : `Directive ${data.directive.id} queued for next cycle.`;
        setFeedback('steer-feedback', msg, tone);
        activeTab = 'directives';
        setActiveTabUI('directives');
        await fetchThreadDetail(selectedTaskId);
      } else {
        setFeedback('steer-feedback', data.error || `Directive rejected (${res.status}).`, res.status === 403 || res.status === 423 ? 'danger' : 'warn');
        await fetchThreadDetail(selectedTaskId);
      }
    } catch {
      setFeedback('steer-feedback', 'Network error while sending directive.', 'danger');
    } finally {
      updateSteerAvailability();
    }
  }

  function setActiveTabUI(tabName) {
    activeTab = tabName;
    for (const name of TAB_ORDER) {
      const btn = document.getElementById(`tab-${name}`);
      if (!btn) continue;
      const isSelected = name === tabName;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-selected', String(isSelected));
    }
    const task = (latestState?.tasks || []).find((t) => t.taskId === selectedTaskId) || null;
    renderInspector(task);
  }

  function bindTabs() {
    for (const name of TAB_ORDER) {
      const btn = document.getElementById(`tab-${name}`);
      if (!btn) continue;
      btn.addEventListener('click', () => setActiveTabUI(name));
      btn.addEventListener('keydown', (e) => {
        const idx = TAB_ORDER.indexOf(name);
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          const next = TAB_ORDER[(idx + 1) % TAB_ORDER.length];
          setActiveTabUI(next);
          document.getElementById(`tab-${next}`)?.focus();
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          const prev = TAB_ORDER[(idx - 1 + TAB_ORDER.length) % TAB_ORDER.length];
          setActiveTabUI(prev);
          document.getElementById(`tab-${prev}`)?.focus();
        }
      });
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

  bindTabs();

  document.getElementById('btn-run-demo')?.addEventListener('click', () => {
    void triggerShiftAction('/api/shifts/start', { mode: 'demo' }, 'Demo shift');
  });
  document.getElementById('btn-run-live')?.addEventListener('click', () => {
    void triggerShiftAction('/api/shifts/start', { mode: 'live' }, 'Live shift');
  });
  document.getElementById('btn-pull-plug')?.addEventListener('click', () => {
    void triggerShiftAction('/api/shifts/pull-the-plug', null, 'Pull-the-Plug SIGKILL test');
  });

  document.getElementById('steer-form')?.addEventListener('submit', (e) => {
    void submitSteeringDirective(e);
  });
  document.getElementById('steer-input')?.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('steer-form')?.requestSubmit();
    }
  });

  document.getElementById('log-lane-filter')?.addEventListener('change', () => connectLogStream());
  document.getElementById('log-task-filter')?.addEventListener('change', () => connectLogStream());
  document.getElementById('log-match-selected-btn')?.addEventListener('click', () => {
    const taskSel = document.getElementById('log-task-filter');
    if (taskSel && selectedTaskId) {
      taskSel.value = selectedTaskId;
      connectLogStream();
    }
  });
  document.getElementById('log-autoscroll-toggle')?.addEventListener('click', (e) => {
    autoScroll = !autoScroll;
    const btn = e.currentTarget;
    btn.textContent = autoScroll ? 'Auto-scroll: ON' : 'Auto-scroll: OFF';
    btn.setAttribute('aria-pressed', String(autoScroll));
    btn.classList.toggle('active-toggle', autoScroll);
  });
  document.getElementById('log-expand-btn')?.addEventListener('click', (e) => {
    const screen = document.getElementById('terminal-output');
    if (!screen) return;
    const expanded = screen.classList.toggle('expanded');
    const btn = e.currentTarget;
    btn.textContent = expanded ? 'Collapse' : 'Expand';
    btn.setAttribute('aria-pressed', String(expanded));
  });
  document.getElementById('log-clear-btn')?.addEventListener('click', () => {
    const screen = document.getElementById('terminal-output');
    const countEl = document.getElementById('terminal-line-count');
    if (screen) screen.replaceChildren();
    renderedLogCount = 0;
    if (countEl) countEl.textContent = '0 lines';
  });

  document.getElementById('deliver-dry-run-btn')?.addEventListener('click', () => { void triggerDelivery(true); });
  document.getElementById('deliver-now-btn')?.addEventListener('click', () => { void triggerDelivery(false); });

  document.getElementById('kill-switch-toggle')?.addEventListener('click', async () => {
    const res = await fetch('/api/kill-switch', { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      if (data.run) renderRunControls(data.run);
      if (data.state) renderAll(data.state);
      setFeedback(
        'run-feedback',
        data.killSwitchActive ? 'Kill switch ACTIVATED — autonomous runs halted.' : 'Kill switch cleared — ready to launch.',
        data.killSwitchActive ? 'danger' : 'ok',
      );
    }
  });

  fetch('/api/state')
    .then((res) => res.json())
    .then((state) => renderAll(state))
    .catch(() => {});

  fetch('/api/shifts/status')
    .then((res) => res.json())
    .then((data) => {
      if (data.run) renderRunControls(data.run);
    })
    .catch(() => {});

  void refreshDeliveryStatus();
  connectLogStream();

  const stream = new EventSource('/api/events');
  stream.addEventListener('state', (event) => {
    try {
      renderAll(JSON.parse(event.data));
    } catch {
      // Ignore malformed SSE frame
    }
  });
  stream.addEventListener('run', (event) => {
    try {
      renderRunControls(JSON.parse(event.data));
    } catch {
      // Ignore malformed run SSE frame
    }
  });
  stream.onerror = () => {
    const dot = document.getElementById('live-dot');
    if (dot && !latestState?.killSwitchActive) {
      dot.className = 'pulse-dot reconnecting';
    }
  };
})();
