(function () {
  const LANES = [
    { id: 'sonar-remediation', label: 'Lane 1: Sonar Debt & Security' },
    { id: 'flaky-coverage', label: 'Lane 2: Flaky Tests & Coverage' },
    { id: 'dep-cve-upgrade', label: 'Lane 3: Dependency & CVE Upgrades' },
    { id: 'issue-to-pr', label: 'Lane 4: GitHub Issues to Draft PR' },
  ];
  const MAX_TERMINAL_NODES = 300;
  const TAB_ORDER = ['timeline', 'loop', 'diff', 'hooks', 'directives'];
  const PAGE_SIZE = 10;
  const STORAGE_SHIFT_KEY = 'nightshift.selectedShiftId';

  let liveState = null;
  let activeState = null;
  let viewingShiftId = null;
  let latestRun = { status: 'idle', phase: 'Idle, ready for next shift', progressPercent: 0 };
  let selectedTaskId = null;
  let selectedThread = null;
  let activeTab = 'timeline';
  let autoScroll = true;
  let logStream = null;
  let renderedLogCount = 0;

  let historyItems = [];
  let historyGroup = 'all';
  let historyPage = 0;
  let hooksPage = 0;
  let checkpointsPage = 0;

  /** @type {{ panel: string, mode: string }} */
  let focusMode = { panel: '', mode: '' }; // panel: 'inspector' | 'terminal', mode: 'dock' | 'full'

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function isSafeHttpUrl(url) {
    return typeof url === 'string' && (url.startsWith('https://') || url.startsWith('http://'));
  }

  // Safe linear-time ANSI escape stripper (no regex backtracking)
  function stripAnsi(input) {
    const text = String(input || '');
    let out = '';
    let i = 0;
    while (i < text.length) {
      const code = text.charCodeAt(i);
      if (code === 27) {
        if (i + 1 < text.length && text[i + 1] === '[') {
          i += 2;
          while (i < text.length) {
            const c = text.charCodeAt(i);
            i += 1;
            if (c >= 64 && c <= 126) break;
          }
          continue;
        }
        if (i + 1 < text.length && text[i + 1] === ']') {
          i += 2;
          while (i < text.length) {
            const c = text.charCodeAt(i);
            if (c === 7) {
              i += 1;
              break;
            }
            if (c === 27 && i + 1 < text.length && text[i + 1] === '\\') {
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
      out += text[i];
      i += 1;
    }
    return out;
  }

  function formatStatusLabel(status) {
    switch (status) {
      case 'passed':
        return 'Verified';
      case 'completed':
        return 'Completed';
      case 'needs_human':
        return 'Needs review';
      case 'skipped':
        return 'Skipped';
      case 'blocked_hook':
        return 'Blocked by guardrail';
      case 'halted':
        return 'Halted';
      case 'queued':
        return 'Queued';
      case 'running':
        return 'Running';
      case 'dispatched':
        return 'Dispatched';
      case 'failed':
        return 'Failed';
      case 'idle':
        return 'Idle';
      case 'sent':
        return 'Sent';
      case 'dry_run':
        return 'Preview ready';
      default:
        return String(status || 'Unknown').replaceAll('_', ' ');
    }
  }

  function chipClassForConsole(status) {
    if (status === 'passed' || status === 'completed' || status === 'sent') return 'status-chip chip-ok';
    if (status === 'needs_human' || status === 'skipped' || status === 'blocked_hook' || status === 'halted' || status === 'queued') {
      return 'status-chip chip-warn';
    }
    if (status === 'running' || status === 'dispatched') return 'status-chip chip-info';
    if (status === 'failed') return 'status-chip chip-bad';
    return 'status-chip chip-console';
  }

  function chipClassForSheet(status) {
    if (status === 'passed' || status === 'completed' || status === 'sent') return 'status-chip chip-sheet-ok';
    if (status === 'needs_human' || status === 'skipped' || status === 'blocked_hook' || status === 'halted' || status === 'queued') {
      return 'status-chip chip-sheet-warn';
    }
    if (status === 'running' || status === 'dispatched' || status === 'dry_run') return 'status-chip chip-sheet-info';
    if (status === 'failed') return 'status-chip chip-sheet-bad';
    return 'status-chip chip-sheet-neutral';
  }

  function railClassForTask(status) {
    if (status === 'passed' || status === 'completed') return 'rail-ok';
    if (status === 'needs_human' || status === 'skipped' || status === 'blocked_hook' || status === 'halted') return 'rail-warn';
    if (status === 'failed') return 'rail-bad';
    return 'rail-info';
  }

  function summarizeFailureReason(rawReason) {
    const clean = stripAnsi(rawReason).trim();
    if (!clean) return { headline: '', raw: '' };
    const lines = clean.split('\n').map((line) => line.trim()).filter(Boolean);
    if (lines.length <= 2 && clean.length <= 180) {
      return { headline: clean, raw: '' };
    }
    const completedLine = lines.find((line) => line.startsWith('tirion: completed in'));
    if (completedLine) {
      return {
        headline: completedLine.replace(/^tirion:\s*/i, 'Worker '),
        raw: clean,
      };
    }
    const nonTool = lines.find((line) => !line.startsWith('tool:') && !line.startsWith('permission:') && !line.startsWith('tirion: session'));
    return {
      headline: nonTool || `Worker exited before clearing verification (${lines.length} trace lines).`,
      raw: clean,
    };
  }

  function formatShortTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16);
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function formatDurationMs(ms) {
    const n = Number(ms || 0);
    if (n >= 60_000) return `${(n / 60_000).toFixed(1)}m`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}s`;
    return `${n}ms`;
  }

  function setFeedback(id, text, tone, baseClass) {
    const node = document.getElementById(id);
    if (!node) return;
    const base = baseClass || 'control-feedback';
    if (!text) {
      node.hidden = true;
      node.textContent = '';
      node.className = base;
      return;
    }
    node.hidden = false;
    node.textContent = text;
    node.className = tone ? `${base} ${tone}` : base;
  }

  /* ── Signature Element: Live Night Watch Meridian Canvas ─────── */
  const watchMeridian = (function initWatchMeridian() {
    const canvas = document.getElementById('watch-meridian');
    const fallback = document.getElementById('watch-meridian-fallback');
    if (!canvas) return { syncState: () => {} };

    const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    let reducedMotion = reducedMotionQuery.matches;
    let ctx = null;
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
    if (!ctx) {
      fallback?.classList.add('visible');
      return { syncState: () => {} };
    }

    let laneStatuses = ['idle', 'idle', 'idle', 'idle'];
    let isRunning = false;
    let isHalted = false;
    let angle = 0;
    let pointerX = 0.5;
    let smoothPointerX = 0.5;
    let slowFrames = 0;
    let disabledForPerf = false;
    let lastFrameMs = 0;
    let rafId = null;

    function resize() {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(rect.width * dpr));
      canvas.height = Math.max(1, Math.floor(rect.height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function laneColor(status) {
      if (isHalted) return 'rgba(240, 101, 101, 0.62)';
      if (status === 'passed') return 'rgba(62, 207, 142, 0.62)';
      if (status === 'needs_human' || status === 'skipped') return 'rgba(229, 160, 53, 0.68)';
      if (status === 'failed') return 'rgba(240, 101, 101, 0.68)';
      return 'rgba(104, 184, 214, 0.44)';
    }

    function drawStaticOrAnimated(now) {
      const rect = canvas.getBoundingClientRect();
      const w = rect.width;
      const h = rect.height;
      ctx.clearRect(0, 0, w, h);

      // Subtle vertical watch-hour graduation ticks
      const ticks = 24;
      ctx.strokeStyle = 'rgba(147, 167, 180, 0.13)';
      ctx.lineWidth = 1;
      for (let i = 1; i < ticks; i += 1) {
        const x = (w / ticks) * i;
        const tickH = i % 6 === 0 ? 12 : 6;
        ctx.beginPath();
        ctx.moveTo(x, h);
        ctx.lineTo(x, h - tickH);
        ctx.stroke();
      }

      // 4 parallel meridian arcs reflecting the 4 real lanes
      smoothPointerX += (pointerX - smoothPointerX) * 0.06;
      const centerX = w * (0.48 + (smoothPointerX - 0.5) * 0.05);
      const baseY = h * 1.55;

      for (let i = 0; i < 4; i += 1) {
        const radius = Math.max(w * 0.2, 145) + i * 34;
        ctx.beginPath();
        ctx.arc(centerX, baseY, radius, Math.PI * 1.08, Math.PI * 1.92);
        ctx.strokeStyle = laneColor(laneStatuses[i]);
        ctx.lineWidth = isRunning && !isHalted ? 1.5 : 1.15;
        ctx.stroke();

        // Active watch node along each meridian arc
        const baseOffset = 1.24 + i * 0.16;
        const sweep = reducedMotion || isHalted ? 0 : Math.sin(angle * (isRunning ? 1.8 : 0.45) + i * 1.1) * 0.09;
        const nodeAngle = Math.PI * (baseOffset + sweep);
        const nx = centerX + Math.cos(nodeAngle) * radius;
        const ny = baseY + Math.sin(nodeAngle) * radius;

        if (ny > 0 && ny < h) {
          ctx.beginPath();
          ctx.arc(nx, ny, isRunning && !isHalted ? 3.2 : 2.3, 0, Math.PI * 2);
          ctx.fillStyle = laneColor(laneStatuses[i]).replace(/0\.\d+\)$/, '0.92)');
          ctx.fill();
        }
      }

      if (!reducedMotion && !disabledForPerf && !isHalted && !document.hidden) {
        if (lastFrameMs > 0 && now - lastFrameMs > 55) {
          slowFrames += 1;
          if (slowFrames >= 24) {
            disabledForPerf = true;
            fallback?.classList.add('visible');
            return;
          }
        } else if (slowFrames > 0) {
          slowFrames -= 1;
        }
        lastFrameMs = now;
        angle += isRunning ? 0.02 : 0.006;
        rafId = window.requestAnimationFrame(drawStaticOrAnimated);
      } else {
        rafId = null;
      }
    }

    function schedule() {
      if (rafId !== null) return;
      lastFrameMs = 0;
      rafId = window.requestAnimationFrame(drawStaticOrAnimated);
    }

    resize();
    window.addEventListener('resize', () => {
      resize();
      if (reducedMotion || isHalted || disabledForPerf) {
        drawStaticOrAnimated(performance.now());
      }
    });
    window.addEventListener('pointermove', (e) => {
      if (window.innerWidth > 0) {
        pointerX = e.clientX / window.innerWidth;
      }
    }, { passive: true });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !reducedMotion && !disabledForPerf) {
        schedule();
      }
    });
    if (typeof reducedMotionQuery.addEventListener === 'function') {
      reducedMotionQuery.addEventListener('change', (e) => {
        reducedMotion = e.matches;
        drawStaticOrAnimated(performance.now());
      });
    }

    schedule();

    return {
      syncState(state, run) {
        const tasks = state?.tasks || [];
        laneStatuses = LANES.map((lane) => {
          const laneTasks = tasks.filter((t) => t.lane === lane.id);
          if (laneTasks.length === 0) return 'idle';
          if (laneTasks.some((t) => t.status === 'failed')) return 'failed';
          if (laneTasks.some((t) => t.status === 'needs_human' || t.status === 'skipped')) return 'needs_human';
          if (laneTasks.every((t) => t.status === 'passed')) return 'passed';
          return 'idle';
        });
        isHalted = Boolean(state?.killSwitchActive);
        isRunning = run?.status === 'running' || state?.status === 'running';
        if (reducedMotion || isHalted || disabledForPerf) {
          drawStaticOrAnimated(performance.now());
        } else {
          schedule();
        }
      },
    };
  })();

  /* ── Focus Mode & Fullscreen Management (1 Panel at a Time) ──── */
  function getFocusPanelNode(panelKey) {
    return panelKey === 'inspector'
      ? document.getElementById('inspector-panel')
      : document.getElementById('terminal-panel');
  }

  function syncFocusButtons() {
    const dockBtn = document.getElementById('inspector-dock-btn');
    const fullBtn = document.getElementById('inspector-full-btn');
    const termFullBtn = document.getElementById('terminal-full-btn');

    const inspDocked = focusMode.panel === 'inspector' && focusMode.mode === 'dock';
    const inspFull = focusMode.panel === 'inspector' && focusMode.mode === 'full';
    const termFull = focusMode.panel === 'terminal' && focusMode.mode === 'full';

    if (dockBtn) {
      dockBtn.setAttribute('aria-pressed', String(inspDocked));
      dockBtn.textContent = inspDocked ? 'Restore' : 'Focus';
    }
    if (fullBtn) {
      fullBtn.setAttribute('aria-pressed', String(inspFull));
      fullBtn.textContent = inspFull ? 'Exit full' : 'Full screen';
    }
    if (termFullBtn) {
      termFullBtn.setAttribute('aria-pressed', String(termFull));
      termFullBtn.textContent = termFull ? 'Exit full' : 'Full screen';
    }
  }

  function exitFocusMode() {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    }
    for (const key of ['inspector', 'terminal']) {
      const node = getFocusPanelNode(key);
      node?.classList.remove('focus-panel-docked', 'focus-panel-full');
    }
    document.body.classList.remove('focus-dock-active', 'focus-full-active');
    focusMode = { panel: '', mode: '' };
    syncFocusButtons();
  }

  function toggleFocusMode(panelKey, targetMode) {
    if (focusMode.panel === panelKey && focusMode.mode === targetMode) {
      exitFocusMode();
      return;
    }
    exitFocusMode();
    const node = getFocusPanelNode(panelKey);
    if (!node) return;
    focusMode = { panel: panelKey, mode: targetMode };

    if (targetMode === 'dock') {
      node.classList.add('focus-panel-docked');
      document.body.classList.add('focus-dock-active');
      syncFocusButtons();
      return;
    }

    if (targetMode === 'full') {
      if (typeof node.requestFullscreen === 'function') {
        node.requestFullscreen().catch(() => {
          node.classList.add('focus-panel-full');
          document.body.classList.add('focus-full-active');
        });
      } else {
        node.classList.add('focus-panel-full');
        document.body.classList.add('focus-full-active');
      }
      syncFocusButtons();
    }
  }

  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && focusMode.mode === 'full') {
      const node = getFocusPanelNode(focusMode.panel);
      if (!node?.classList.contains('focus-panel-full')) {
        exitFocusMode();
      }
    }
  });

  /* ── Sidebar Drawer & Collapse ──────────────────────────────── */
  function isDrawerBreakpoint() {
    return window.innerWidth < 1180;
  }

  function setDrawerOpen(open) {
    const shell = document.getElementById('workspace-shell');
    const backdrop = document.getElementById('drawer-backdrop');
    const toggleBtn = document.getElementById('sidebar-toggle');
    if (!shell || !backdrop || !toggleBtn) return;

    if (isDrawerBreakpoint()) {
      shell.classList.toggle('drawer-open', open);
      backdrop.hidden = !open;
      toggleBtn.setAttribute('aria-expanded', String(open));
    } else {
      shell.classList.toggle('sidebar-collapsed', !open);
      document.body.classList.toggle('sidebar-is-collapsed', !open);
      backdrop.hidden = true;
      toggleBtn.setAttribute('aria-expanded', String(open));
    }
  }

  function syncSidebarInitial() {
    setDrawerOpen(!isDrawerBreakpoint());
  }

  /* ── Header, Telemetry & Run Controls ───────────────────────── */
  function updatePulseDot() {
    const dot = document.getElementById('live-dot');
    if (!dot) return;
    dot.className = 'pulse-dot';
    if (activeState?.killSwitchActive) {
      dot.classList.add('halted');
    } else if (latestRun.status === 'running' || activeState?.status === 'running') {
      dot.classList.add('running');
    }
  }

  function renderRunControls(run) {
    latestRun = run || latestRun;
    const active = latestRun.status === 'running';
    const ksActive = Boolean((liveState || activeState)?.killSwitchActive);
    const disableTriggers = active || ksActive;

    for (const id of ['btn-run-demo', 'btn-run-live', 'btn-pull-plug']) {
      const btn = document.getElementById(id);
      if (btn) btn.disabled = disableTriggers;
    }

    const badge = document.getElementById('run-state-badge');
    if (badge) {
      badge.textContent = formatStatusLabel(latestRun.status || 'idle');
      badge.className = chipClassForConsole(latestRun.status);
    }

    const phaseEl = document.getElementById('run-phase-text');
    if (phaseEl) {
      phaseEl.textContent = ksActive && !active
        ? 'Kill switch is active. Turn it off before launching a shift.'
        : latestRun.phase || 'Idle, ready for next shift';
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
      if (latestRun.status === 'completed') fill.classList.add('ok');
      if (latestRun.status === 'failed') fill.classList.add('failed');
      if (latestRun.status === 'halted') fill.classList.add('halted');
    }

    updatePulseDot();
    updateSteerAvailability();
    watchMeridian.syncState(activeState, latestRun);
  }

  function renderHeaderAndTelemetry(state) {
    const modeBadge = document.getElementById('mode-badge');
    if (modeBadge) {
      const label = state.mode === 'live' ? 'Live mode' : 'Demo mode';
      modeBadge.textContent = viewingShiftId ? `${label} (Archive)` : label;
      modeBadge.className = viewingShiftId ? 'status-chip chip-warn' : 'status-chip chip-console';
    }

    const gateEl = document.getElementById('quality-gate-badge');
    const gate = state.sonarAfter?.qualityGate || 'OK';
    if (gateEl) {
      gateEl.textContent = `Sonar gate: ${gate}`;
      gateEl.className = gate === 'OK' ? 'status-chip chip-ok' : 'status-chip chip-bad';
    }

    const proofsBadge = document.getElementById('formal-proofs-badge');
    const fv = state.formalVerification;
    if (proofsBadge) {
      if (fv) {
        const statesText = Number(fv.statesExplored || 0).toLocaleString('en-US');
        const bugsCount = Number(fv.counterexamplesCount || 0);
        proofsBadge.textContent = `Proofs: ${statesText} states, ${bugsCount} bugs`;
        proofsBadge.className = fv.modelCheckPassed && bugsCount === 0 ? 'status-chip chip-ok' : 'status-chip chip-bad';
      } else {
        proofsBadge.textContent = 'Proofs pending';
        proofsBadge.className = 'status-chip chip-console';
      }
    }

    const ksBtn = document.getElementById('kill-switch-toggle');
    const ksActive = Boolean(state.killSwitchActive);
    if (ksBtn) {
      ksBtn.textContent = ksActive ? 'Kill Switch: ACTIVE' : 'Kill Switch: OFF';
      ksBtn.setAttribute('aria-pressed', String(ksActive));
      ksBtn.classList.toggle('active', ksActive);
    }

    const tasks = state.tasks || [];
    const passed = tasks.filter((t) => t.status === 'passed').length;
    const human = tasks.filter((t) => t.status === 'needs_human' || t.status === 'skipped' || t.status === 'failed').length;

    const shiftMetric = document.getElementById('metric-shift');
    shiftMetric.textContent = state.shiftId || 'idle';
    shiftMetric.title = state.shiftId || 'idle';
    document.getElementById('metric-passed').textContent = String(passed);
    document.getElementById('metric-human').textContent = String(human);
    document.getElementById('metric-hooks').textContent = String((state.hookInterceptions || []).length);
    document.getElementById('metric-budget').textContent =
      `$${Number(state.totalCostUsd || 0).toFixed(2)} / $${Number(state.budgetUsd || 15).toFixed(2)}`;
    document.getElementById('metric-coverage').textContent =
      `${state.sonarBefore?.coveragePercent ?? 0}% to ${state.sonarAfter?.coveragePercent ?? 0}%`;

    document.getElementById('checkpoint-pill').textContent =
      `${(state.crashRecoveryEvents || []).length} checkpoint events recorded`;
    document.getElementById('resume-badge').textContent =
      `${(state.skippedOnResumeSteps || []).length} skipped on resume`;
    document.getElementById('hooks-count-pill').textContent =
      `${(state.hookInterceptions || []).length} blocked`;
    document.getElementById('lane-summary-pill').textContent =
      `${tasks.length} task${tasks.length === 1 ? '' : 's'} tracked`;

    const archiveBanner = document.getElementById('archive-banner');
    const archiveText = document.getElementById('archive-banner-text');
    if (archiveBanner && archiveText) {
      if (viewingShiftId) {
        archiveBanner.hidden = false;
        archiveText.textContent = `Inspecting saved shift ${viewingShiftId} (${formatShortTime(state.startedAt)}). Live SSE updates stay available.`;
      } else {
        archiveBanner.hidden = true;
      }
    }
  }

  /* ── Pager Helper (10 per page for long lists) ──────────────── */
  function renderSheetPager(containerId, totalItems, currentPage, onPageChange) {
    const pager = document.getElementById(containerId);
    if (!pager) return;
    const totalPages = Math.ceil(totalItems / PAGE_SIZE);
    if (totalPages <= 1) {
      pager.hidden = true;
      pager.replaceChildren();
      return;
    }
    pager.hidden = false;
    pager.replaceChildren();

    const prev = el('button', 'sheet-pager-btn', 'Previous');
    prev.type = 'button';
    prev.disabled = currentPage <= 0;
    prev.addEventListener('click', () => onPageChange(currentPage - 1));

    const label = el('span', 'mono-sheet-muted', `Page ${currentPage + 1} of ${totalPages}`);

    const next = el('button', 'sheet-pager-btn', 'Next');
    next.type = 'button';
    next.disabled = currentPage >= totalPages - 1;
    next.addEventListener('click', () => onPageChange(currentPage + 1));

    pager.append(prev, label, next);
  }

  /* ── Shift History Sidebar ──────────────────────────────────── */
  function renderHistorySidebar() {
    const list = document.getElementById('shift-history-list');
    const pager = document.getElementById('history-pager');
    const pageLabel = document.getElementById('history-page-label');
    const prevBtn = document.getElementById('history-prev-btn');
    const nextBtn = document.getElementById('history-next-btn');
    const liveBtn = document.getElementById('btn-view-live');
    const liveIdLabel = document.getElementById('sidebar-live-id');
    const countLabel = document.getElementById('history-count-label');
    if (!list) return;

    if (liveIdLabel && liveState?.shiftId) {
      liveIdLabel.textContent = liveState.shiftId;
    }
    if (liveBtn) {
      const isLive = viewingShiftId === null;
      liveBtn.classList.toggle('active', isLive);
      liveBtn.setAttribute('aria-pressed', String(isLive));
    }

    const filtered = historyGroup === 'all'
      ? historyItems
      : historyItems.filter((item) => item.group === historyGroup);

    if (countLabel) {
      countLabel.textContent = `${filtered.length} saved shift${filtered.length === 1 ? '' : 's'}`;
    }

    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (historyPage >= totalPages) historyPage = totalPages - 1;

    list.replaceChildren();
    if (filtered.length === 0) {
      list.appendChild(el('p', 'sidebar-empty', 'No saved shifts in this category yet. Run a demo or live shift to create one.'));
      if (pager) pager.hidden = true;
      return;
    }

    const slice = filtered.slice(historyPage * PAGE_SIZE, (historyPage + 1) * PAGE_SIZE);
    for (const item of slice) {
      const btn = el('button', `history-item${viewingShiftId === item.shiftId ? ' selected' : ''}`);
      btn.type = 'button';

      const top = el('div', 'history-item-top');
      const idEl = el('span', 'history-item-id', item.shiftId);
      idEl.title = item.shiftId;
      top.appendChild(idEl);
      top.appendChild(el('span', 'history-item-cost', `$${Number(item.totalCostUsd || 0).toFixed(2)}`));
      btn.appendChild(top);

      const meta = el('div', 'history-item-meta');
      meta.appendChild(el('span', '', formatShortTime(item.startedAt)));
      meta.appendChild(el('span', '', `${item.passedCount} PR`));
      if (item.needsHumanCount > 0) {
        meta.appendChild(el('span', 'tone-warn', `${item.needsHumanCount} review`));
      }
      btn.appendChild(meta);

      btn.addEventListener('click', () => {
        void openSavedShift(item.shiftId);
        if (isDrawerBreakpoint()) setDrawerOpen(false);
      });
      list.appendChild(btn);
    }

    if (pager && pageLabel && prevBtn && nextBtn) {
      pager.hidden = totalPages <= 1;
      pageLabel.textContent = `${historyPage + 1} / ${totalPages}`;
      prevBtn.disabled = historyPage <= 0;
      nextBtn.disabled = historyPage >= totalPages - 1;
    }
  }

  async function refreshShiftHistory() {
    try {
      const res = await fetch('/api/shifts/history');
      if (!res.ok) return;
      const data = await res.json();
      historyItems = Array.isArray(data.shifts) ? data.shifts : [];
      renderHistorySidebar();
    } catch {
      // Preserve last known history list
    }
  }

  async function openSavedShift(shiftId) {
    try {
      const res = await fetch(`/api/shifts/record/${encodeURIComponent(shiftId)}`);
      if (!res.ok) {
        setFeedback('run-feedback', `Saved shift "${shiftId}" could not be loaded.`, 'warn');
        return;
      }
      const record = await res.json();
      viewingShiftId = shiftId;
      try {
        window.localStorage.setItem(STORAGE_SHIFT_KEY, shiftId);
      } catch {
        // Ignore storage restrictions
      }
      selectedTaskId = null;
      selectedThread = null;
      hooksPage = 0;
      checkpointsPage = 0;
      renderAll(record);
      renderHistorySidebar();
    } catch {
      setFeedback('run-feedback', 'Could not reach the Night Shift server to load that saved shift.', 'danger');
    }
  }

  function returnToLiveWatch() {
    viewingShiftId = null;
    try {
      window.localStorage.removeItem(STORAGE_SHIFT_KEY);
    } catch {
      // Ignore storage restrictions
    }
    selectedTaskId = null;
    selectedThread = null;
    hooksPage = 0;
    checkpointsPage = 0;
    if (liveState) {
      renderAll(liveState);
    }
    renderHistorySidebar();
  }

  /* ── Safe RFC-4180 + Formula-Safe CSV Export ────────────────── */
  function escapeCsvCell(value) {
    let str = String(value ?? '');
    if (/^[=+\-@\t\r]/.test(str)) {
      str = `'${str}`;
    }
    if (/[",\r\n]/.test(str)) {
      return `"${str.replaceAll('"', '""')}"`;
    }
    return str;
  }

  function exportCurrentShiftCsv() {
    const state = activeState;
    if (!state) return;
    const headers = ['shiftId', 'mode', 'lane', 'taskId', 'title', 'status', 'qualityGate', 'iterations', 'durationMs', 'costUsd', 'branch', 'prUrl', 'summary'];
    const rows = [headers.map(escapeCsvCell).join(',')];
    for (const task of state.tasks || []) {
      rows.push([
        state.shiftId,
        state.mode,
        task.lane,
        task.taskId,
        task.title,
        task.status,
        task.qualityGate,
        task.iterations ?? 1,
        task.durationMs ?? 0,
        Number(task.estimatedCostUsd || 0).toFixed(2),
        task.branch || '',
        task.prUrl || '',
        task.summary || '',
      ].map(escapeCsvCell).join(','));
    }
    const blob = new Blob([`${rows.join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${state.shiftId || 'night-shift'}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ── Lane Matrix & Thread Inspector ─────────────────────────── */
  function syncTaskFilterOptions(tasks) {
    const select = document.getElementById('log-task-filter');
    if (!select) return;
    const previous = select.value;
    select.replaceChildren();
    const allOpt = el('option', '', 'All tasks');
    allOpt.value = 'all';
    select.appendChild(allOpt);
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
    badges.appendChild(el('span', chipClassForSheet(task.status), formatStatusLabel(task.status)));
    if (task.branch) {
      badges.appendChild(el('span', 'status-chip chip-sheet-neutral', task.branch));
    }
  }

  function renderTimelineTab(container, task, loopTrace) {
    const head = el('div', 'sheet-entry');
    head.appendChild(el('div', 'task-title', task.title));
    head.appendChild(el('p', 'task-summary', stripAnsi(task.summary)));

    const meta = el('div', 'task-meta-row');
    meta.appendChild(el('span', '', `Iterations: ${task.iterations ?? 1}`));
    meta.appendChild(el('span', '', `Duration: ${formatDurationMs(task.durationMs)}`));
    meta.appendChild(el('span', '', `Cost: $${Number(task.estimatedCostUsd || 0).toFixed(2)}`));
    if (isSafeHttpUrl(task.prUrl)) {
      const link = el('a', 'link-inline', task.prDraft ? 'Open draft PR' : 'Open PR');
      link.href = task.prUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      meta.appendChild(link);
    }
    head.appendChild(meta);

    if (task.failureReason) {
      const parsed = summarizeFailureReason(task.failureReason);
      const callout = el('div', 'reason-callout bad');
      callout.appendChild(el('strong', '', 'Stopped: '));
      callout.appendChild(document.createTextNode(parsed.headline));
      head.appendChild(callout);

      if (parsed.raw) {
        const disclosure = el('details', 'trace-disclosure');
        disclosure.appendChild(el('summary', '', 'Inspect raw worker trace'));
        disclosure.appendChild(el('pre', 'code-block', parsed.raw));
        head.appendChild(disclosure);
      }
    }

    if (task.humanActionRequired) {
      const actionBox = el('div', 'reason-callout warn');
      actionBox.appendChild(el('strong', '', 'Next step for you: '));
      actionBox.appendChild(document.createTextNode(stripAnsi(task.humanActionRequired)));
      head.appendChild(actionBox);
    }

    container.appendChild(head);

    for (const step of loopTrace) {
      const phase = String(step.phase || 'execute');
      const card = el('div', `sheet-entry timeline-step phase-${phase}`);
      const top = el('div', 'entry-row');
      top.appendChild(el('span', `phase-label ${phase}`, `Pass ${step.iteration} ${phase}`));
      top.appendChild(el('span', 'mono-sheet-muted', String(step.timestamp || '').slice(11, 19)));
      card.appendChild(top);
      card.appendChild(el('p', 'step-summary', stripAnsi(step.summary)));
      if (step.detail) {
        const cleanDetail = stripAnsi(step.detail);
        if (cleanDetail.length > 260 || cleanDetail.includes('\n')) {
          const detailBox = el('details', 'trace-disclosure');
          detailBox.appendChild(el('summary', '', 'Show step output'));
          detailBox.appendChild(el('pre', 'code-block', cleanDetail));
          card.appendChild(detailBox);
        } else {
          card.appendChild(el('p', 'step-detail', cleanDetail));
        }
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

    const meta = el('div', 'sheet-entry diff-meta');
    meta.appendChild(el('span', 'mono', wt.branch || 'No worktree branch assigned'));
    const badges = el('div', 'inspector-badges');
    badges.appendChild(el('span', wt.confined ? 'status-chip chip-sheet-ok' : 'status-chip chip-sheet-neutral', wt.confined ? 'Confined worktree' : 'Recorded snapshot'));
    badges.appendChild(el('span', 'status-chip chip-sheet-info', wt.diffSource === 'live_git' ? 'Live git diff' : wt.diffSource === 'snapshot' ? 'Diff snapshot' : 'No diff'));
    meta.appendChild(badges);
    container.appendChild(meta);

    if (!wt.diffPreview) {
      container.appendChild(el('p', 'empty-state', 'No diff preview has been recorded for this task yet.'));
      return;
    }

    const diffBox = el('div', 'diff-view');
    for (const line of stripAnsi(wt.diffPreview).split('\n')) {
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
      container.appendChild(el('p', 'empty-state', 'No guardrail interceptions recorded for this task.'));
      return;
    }
    for (const hook of hooks) {
      const card = el('div', 'sheet-entry');
      const top = el('div', 'entry-row');
      top.appendChild(el('span', 'status-chip chip-sheet-warn', hook.ruleId));
      top.appendChild(el('span', 'mono-sheet-muted', `${String(hook.timestamp || '').slice(11, 19)} UTC`));
      card.appendChild(top);
      card.appendChild(el('pre', 'code-block', stripAnsi(hook.command)));
      card.appendChild(el('p', 'task-summary', stripAnsi(hook.reason)));
      card.appendChild(el('p', 'step-detail', stripAnsi(hook.recoveryAction || hook.suggestion)));
      container.appendChild(card);
    }
  }

  function renderDirectivesTab(container, directives) {
    if (directives.length === 0) {
      container.appendChild(el('p', 'empty-state', 'No steering directives sent yet. Use the composer below to queue or dispatch a scoped follow-up.'));
      return;
    }
    for (const dir of directives.slice().reverse()) {
      const card = el('div', 'sheet-entry');
      const top = el('div', 'entry-row');
      top.appendChild(el('span', 'mono-sheet-muted', `${dir.id} ${String(dir.createdAt || '').slice(11, 19)} UTC`));
      top.appendChild(el('span', chipClassForSheet(dir.status), formatStatusLabel(dir.status)));
      card.appendChild(top);
      card.appendChild(el('p', 'step-summary', stripAnsi(dir.instruction)));
      if (dir.guardrailRuleId) {
        const warn = el('div', 'reason-callout warn');
        warn.textContent = `Blocked by ${dir.guardrailRuleId}: ${stripAnsi(dir.guardrailReason || '')}`;
        card.appendChild(warn);
      }
      if (dir.dispatchError) {
        const err = el('div', 'reason-callout bad');
        err.textContent = stripAnsi(dir.dispatchError);
        card.appendChild(err);
      }
      if (dir.dispatchOutput) {
        card.appendChild(el('pre', 'code-block', stripAnsi(dir.dispatchOutput)));
      }
      container.appendChild(card);
    }
  }

  function renderBrainHandsTab(container, task, loopTrace) {
    const summary = task.harnessSummary || {
      llmBrainModel: 'tirion-autonomous-brain',
      contextWindowItems: loopTrace.length,
      totalToolCalls: loopTrace.filter((s) => Boolean(s.tool)).length,
      blockedToolCalls: (task.hookInterceptions || []).length,
      toolCounts: {
        read_file: loopTrace.filter((s) => s.tool === 'read_file').length,
        edit_file: loopTrace.filter((s) => s.tool === 'edit_file').length,
        run_command: loopTrace.filter((s) => s.tool === 'run_command').length,
        search_web: loopTrace.filter((s) => s.tool === 'search_web').length,
        git_worktree: loopTrace.filter((s) => s.tool === 'git_worktree').length,
        guardrail_gate: loopTrace.filter((s) => s.tool === 'guardrail_gate').length,
      },
    };

    const schematic = el('div', 'loop-schematic');
    schematic.appendChild(el('div', 'loop-schematic-banner', '5. AGENT = Brain + Hands, in a loop'));

    const topGrid = el('div', 'loop-top-grid');

    const brainBox = el('div', 'loop-node node-brain');
    brainBox.appendChild(el('div', 'loop-node-title', '1. LLM (Brain)'));
    brainBox.appendChild(el('p', 'loop-node-desc', 'Smart, but it can only write words and tool requests.'));
    brainBox.appendChild(el('span', 'loop-node-meta', summary.llmBrainModel));
    topGrid.appendChild(brainBox);

    const ctxBox = el('div', 'loop-node node-context');
    ctxBox.appendChild(el('div', 'loop-node-title', '2. Context Window'));
    ctxBox.appendChild(el('p', 'loop-node-desc', 'The brain\'s notepad: everything observed in this shift.'));
    ctxBox.appendChild(el('span', 'loop-node-meta', `${summary.contextWindowItems} item${summary.contextWindowItems === 1 ? '' : 's'} tracked`));
    topGrid.appendChild(ctxBox);

    schematic.appendChild(topGrid);

    const arrows = el('div', 'loop-cycle-strip');
    arrows.appendChild(el('span', 'loop-arrow-down', '↓ "open this file / run check"'));
    arrows.appendChild(el('span', 'loop-arrow-badge', `${summary.totalToolCalls} tool calls`));
    arrows.appendChild(el('span', 'loop-arrow-up', '↑ "here\'s what was inside / hook explanation"'));
    schematic.appendChild(arrows);

    const harnessBox = el('div', 'loop-node node-harness');
    const harnessHead = el('div', 'entry-row');
    harnessHead.appendChild(el('div', 'loop-node-title', '3. Harness + Explaining Guardrail Gate'));
    harnessHead.appendChild(
      el(
        'span',
        summary.blockedToolCalls > 0 ? 'status-chip chip-warn' : 'status-chip chip-ok',
        summary.blockedToolCalls > 0
          ? `${summary.blockedToolCalls} blocked & self-corrected`
          : '0 unsafe calls',
      ),
    );
    harnessBox.appendChild(harnessHead);
    harnessBox.appendChild(
      el('p', 'loop-node-desc', 'The hands: executes scoped commands inside isolated git worktrees after pre-exec hooks pass.'),
    );

    const toolsLabel = el('div', 'loop-tools-label', '4. Tools (what the hands are holding)');
    harnessBox.appendChild(toolsLabel);

    const toolList = [
      { key: 'read_file', label: 'read a file' },
      { key: 'edit_file', label: 'edit a file' },
      { key: 'run_command', label: 'run a command' },
      { key: 'search_web', label: 'search the web' },
      { key: 'git_worktree', label: 'git worktree' },
    ];
    const toolsRow = el('div', 'loop-tools-grid');
    for (const item of toolList) {
      const count = Number((summary.toolCounts && summary.toolCounts[item.key]) || 0);
      const pill = el('div', `loop-tool-pill${count > 0 ? ' used' : ''}`);
      pill.appendChild(el('span', '', item.label));
      pill.appendChild(el('span', 'loop-tool-count', String(count)));
      toolsRow.appendChild(pill);
    }
    harnessBox.appendChild(toolsRow);
    schematic.appendChild(harnessBox);
    container.appendChild(schematic);

    const rounds = task.reviewRounds || [];
    const reviewSection = el('div', 'sheet-entry');
    const reviewHead = el('div', 'entry-row');
    reviewHead.appendChild(el('strong', '', 'Independent Multi-Agent Review Loop (Theorem 7: builder ≠ reviewer)'));
    reviewHead.appendChild(
      el(
        'span',
        rounds.length > 0 && rounds[rounds.length - 1].verdict === 'APPROVED'
          ? 'status-chip chip-sheet-ok'
          : 'status-chip chip-sheet-neutral',
        rounds.length > 0 ? `${rounds.length} round${rounds.length === 1 ? '' : 's'}` : 'Not reviewed',
      ),
    );
    reviewSection.appendChild(reviewHead);

    if (rounds.length === 0) {
      reviewSection.appendChild(el('p', 'step-detail', 'Task did not reach independent diff review (skipped or halted prior to patch).'));
    } else {
      for (const round of rounds) {
        const card = el('div', `review-round-row ${round.verdict === 'APPROVED' ? 'approved' : 'changes'}`);
        const top = el('div', 'entry-row');
        top.appendChild(el('span', 'mono', `Round ${round.round}: ${round.builderAgentId} -> ${round.reviewerAgentId}`));
        top.appendChild(
          el(
            'span',
            round.verdict === 'APPROVED' ? 'status-chip chip-sheet-ok' : 'status-chip chip-sheet-warn',
            round.verdict === 'APPROVED' ? 'Approved' : 'Changes requested',
          ),
        );
        card.appendChild(top);
        card.appendChild(el('p', 'step-detail', stripAnsi(round.summary)));
        reviewSection.appendChild(card);
      }
    }
    container.appendChild(reviewSection);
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
        el('p', 'empty-state', 'Select any task from the 4-lane matrix to inspect its verification loop, Brain + Hands harness, worktree diff, guardrails, and steering directives.'),
      );
      updateSteerAvailability();
      return;
    }

    const thread = selectedThread && selectedThread.task?.taskId === task.taskId ? selectedThread : null;
    idLabel.textContent = task.taskId;
    renderInspectorMeta(task, thread);

    if (activeTab === 'loop') {
      renderBrainHandsTab(container, task, thread?.loopTrace || task.loopTrace || []);
    } else if (activeTab === 'diff') {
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

    const ksActive = Boolean(activeState?.killSwitchActive);
    const isArchive = Boolean(viewingShiftId);
    const hasTask = Boolean(selectedTaskId && (activeState?.tasks || []).some((t) => t.taskId === selectedTaskId));
    const confined = Boolean(!isArchive && selectedThread?.task?.taskId === selectedTaskId && selectedThread?.worktree?.confined);
    const dispatchOpt = modeSelect.querySelector('option[value="dispatch"]');

    if (dispatchOpt) {
      const canDispatch = confined && latestRun.status !== 'running' && !ksActive;
      dispatchOpt.disabled = !canDispatch;
      if (!canDispatch && modeSelect.value === 'dispatch') {
        modeSelect.value = 'queue';
      }
    }

    const disabled = !hasTask || ksActive || isArchive;
    input.disabled = disabled;
    modeSelect.disabled = disabled;
    submitBtn.disabled = disabled;

    if (isArchive) {
      hint.textContent = 'Read-only archive snapshot. Return to live watch to steer.';
    } else if (ksActive) {
      hint.textContent = 'Locked while kill switch is active';
    } else if (!hasTask) {
      hint.textContent = 'No thread selected';
    } else {
      hint.textContent = `Target: ${selectedTaskId} (${confined ? 'worktree ready' : 'queue only'})`;
    }
  }

  async function fetchThreadDetail(taskId) {
    if (!taskId || viewingShiftId) return;
    const rawId = String(taskId);
    if (!/^[a-zA-Z0-9._-]+$/.test(rawId)) return;
    try {
      const res = await fetch(`/api/threads/${encodeURIComponent(rawId)}`);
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
    setFeedback('steer-feedback', '', '', 'sheet-feedback');
    renderLanes(activeState);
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
      const section = el('div', 'lane-group');
      const laneTasks = tasks.filter((t) => t.lane === lane.id);
      const row = el('div', 'lane-title-row');
      row.appendChild(el('span', 'lane-name', lane.label));
      row.appendChild(el('span', 'lane-count', `${laneTasks.length} task${laneTasks.length === 1 ? '' : 's'}`));
      section.appendChild(row);

      if (laneTasks.length === 0) {
        section.appendChild(el('p', 'empty-state', 'Run a Demo or Live Shift above to dispatch work into this lane.'));
      } else {
        for (const task of laneTasks) {
          const isSelected = task.taskId === selectedTaskId;
          const btn = el('button', `task-strip ${railClassForTask(task.status)}${isSelected ? ' selected' : ''}`);
          btn.type = 'button';
          btn.setAttribute('aria-pressed', String(isSelected));

          const top = el('div', 'task-top');
          top.appendChild(el('span', 'task-title', task.title));
          top.appendChild(el('span', chipClassForSheet(task.status), formatStatusLabel(task.status)));
          btn.appendChild(top);

          btn.appendChild(el('p', 'task-summary', stripAnsi(task.summary)));

          const meta = el('div', 'task-meta-row');
          meta.appendChild(el('span', '', task.taskId));
          if ((task.hookInterceptions || []).length > 0) {
            meta.appendChild(el('span', 'meta-hook-flag', `${task.hookInterceptions.length} guardrail block${task.hookInterceptions.length === 1 ? '' : 's'}`));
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

  /* ── Operations Panels (Paged 10 per page) ──────────────────── */
  function renderHooks(state) {
    const feed = document.getElementById('hook-feed');
    feed.replaceChildren();
    const hooks = state.hookInterceptions || [];
    if (hooks.length === 0) {
      feed.appendChild(el('p', 'empty-state', 'No risky commands intercepted during this shift.'));
      renderSheetPager('hooks-pager', 0, 0, () => {});
      return;
    }

    const totalPages = Math.max(1, Math.ceil(hooks.length / PAGE_SIZE));
    if (hooksPage >= totalPages) hooksPage = totalPages - 1;
    const slice = hooks.slice(hooksPage * PAGE_SIZE, (hooksPage + 1) * PAGE_SIZE);

    for (const hook of slice) {
      const card = el('div', 'sheet-entry');
      const top = el('div', 'entry-row');
      top.appendChild(el('span', 'status-chip chip-sheet-warn', hook.ruleId));
      top.appendChild(el('span', 'mono-sheet-muted', hook.lane));
      card.appendChild(top);
      card.appendChild(el('pre', 'code-block', stripAnsi(hook.command)));
      card.appendChild(el('p', 'task-summary', stripAnsi(hook.reason)));
      card.appendChild(el('p', 'step-detail', stripAnsi(hook.recoveryAction || hook.suggestion)));
      feed.appendChild(card);
    }

    renderSheetPager('hooks-pager', hooks.length, hooksPage, (nextPage) => {
      hooksPage = nextPage;
      renderHooks(activeState);
    });
  }

  function renderCheckpoints(state) {
    const feed = document.getElementById('checkpoint-feed');
    feed.replaceChildren();
    const allEvents = (state.crashRecoveryEvents || []).slice().reverse();
    if (allEvents.length === 0) {
      feed.appendChild(el('p', 'empty-state', 'No Omega disk checkpoints recorded yet.'));
      renderSheetPager('checkpoints-pager', 0, 0, () => {});
      return;
    }

    const totalPages = Math.max(1, Math.ceil(allEvents.length / PAGE_SIZE));
    if (checkpointsPage >= totalPages) checkpointsPage = totalPages - 1;
    const slice = allEvents.slice(checkpointsPage * PAGE_SIZE, (checkpointsPage + 1) * PAGE_SIZE);

    for (const ev of slice) {
      const card = el('div', 'sheet-entry');
      const top = el('div', 'entry-row');
      top.appendChild(el('span', 'status-chip chip-sheet-info', `Superstep ${ev.superstep}`));
      top.appendChild(el('span', 'mono-sheet-muted', `${String(ev.timestamp || '').slice(11, 19)} UTC`));
      card.appendChild(top);
      card.appendChild(el('p', 'step-summary', stripAnsi(ev.detail)));
      feed.appendChild(card);
    }

    renderSheetPager('checkpoints-pager', allEvents.length, checkpointsPage, (nextPage) => {
      checkpointsPage = nextPage;
      renderCheckpoints(activeState);
    });
  }

  function createProofCell(label, value, toneClass) {
    const cell = el('div', 'proof-cell');
    cell.appendChild(el('span', 'proof-label', label));
    cell.appendChild(el('span', `proof-val ${toneClass || ''}`.trim(), value));
    return cell;
  }

  function renderFormalVerification(state) {
    const feed = document.getElementById('formal-proofs-feed');
    const pill = document.getElementById('proofs-status-pill');
    feed.replaceChildren();
    const fv = state.formalVerification;
    if (!fv) {
      pill.textContent = 'Pending';
      pill.className = 'status-chip chip-sheet-neutral';
      feed.appendChild(
        el('p', 'empty-state', 'Run "npm run verify-proofs" or trigger a Demo Shift to attach formal verification telemetry.'),
      );
      return;
    }

    const allOk = Boolean(fv.modelCheckPassed) && fv.counterexamplesCount === 0;
    pill.textContent = allOk ? 'Verified' : 'Failed';
    pill.className = allOk ? 'status-chip chip-sheet-ok' : 'status-chip chip-sheet-bad';

    const matrix = el('div', 'proof-matrix');
    matrix.appendChild(createProofCell('Reachable states', Number(fv.statesExplored || 0).toLocaleString('en-US'), 'ok'));
    matrix.appendChild(createProofCell('Transitions checked', Number(fv.transitionsChecked || 0).toLocaleString('en-US'), 'info'));
    matrix.appendChild(
      createProofCell('Safety invariants', `${fv.invariantsPassed}/${fv.invariantsTotal} passed (${fv.counterexamplesCount} bugs)`, allOk ? 'ok' : 'bad'),
    );
    matrix.appendChild(
      createProofCell('Planted bugs caught', `${fv.plantedBugsCaught}/${fv.plantedBugsTotal}`, fv.plantedBugsCaught === fv.plantedBugsTotal ? 'ok' : 'bad'),
    );
    feed.appendChild(matrix);

    const anttCard = el('div', 'sheet-entry');
    const anttRow = el('div', 'entry-row');
    anttRow.appendChild(el('strong', '', 'Anthropic Rattle and AnTT proofs'));
    const anttVerified = fv.anttProofStatus === 'verified';
    const anttDenom = Math.max(8, Number(fv.anttTheoremsProved || 0));
    anttRow.appendChild(
      el(
        'span',
        anttVerified ? 'status-chip chip-sheet-ok' : 'status-chip chip-sheet-warn',
        anttVerified ? `${fv.anttTheoremsProved}/${anttDenom} proved` : `Pending (${fv.anttTheoremsProved}/8)`,
      ),
    );
    anttCard.appendChild(anttRow);
    anttCard.appendChild(
      el(
        'p',
        'step-detail',
        fv.anttReceiptHash
          ? `Receipt SHA-256: ${String(fv.anttReceiptHash).slice(0, 32)}...`
          : 'Awaiting verification/rattle/proof-receipt.json',
      ),
    );
    feed.appendChild(anttCard);
  }

  /* ── Morning Decisions (One-Line Replies) & Pre-Shift Contract ── */
  async function saveDecisionReply(decisionId, answerText) {
    const trimmed = String(answerText || '').trim();
    if (!trimmed) {
      setFeedback('decisions-feedback', 'Enter a one-line decision before saving.', 'warn', 'sheet-feedback');
      return;
    }
    setFeedback('decisions-feedback', 'Saving one-line decision...', '', 'sheet-feedback');
    try {
      const res = await fetch(`/api/decisions/${encodeURIComponent(decisionId)}/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ answer: trimmed }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && Array.isArray(data.decisions)) {
        if (activeState) {
          activeState = { ...activeState, morningDecisions: data.decisions };
          renderMorningDecisions(activeState);
        }
        setFeedback('decisions-feedback', `Saved reply for ${decisionId}. Promote answers to lock them into tonight's shift.`, 'ok', 'sheet-feedback');
      } else {
        setFeedback('decisions-feedback', data.error || `Could not save decision (${res.status}).`, 'danger', 'sheet-feedback');
      }
    } catch {
      setFeedback('decisions-feedback', 'Could not reach the Night Shift server to save that decision.', 'danger', 'sheet-feedback');
    }
  }

  function renderMorningDecisions(state) {
    const feed = document.getElementById('morning-decisions-feed');
    const pill = document.getElementById('decisions-status-pill');
    const promoteBtn = document.getElementById('promote-decisions-btn');
    if (!feed || !pill) return;

    const decisions = state.morningDecisions || [];
    const answeredCount = decisions.filter((d) => Boolean(d.answer)).length;
    const pendingCount = decisions.length - answeredCount;
    pill.textContent = pendingCount === 0 && decisions.length > 0
      ? `All ${decisions.length} answered`
      : `${pendingCount} pending`;
    pill.className = pendingCount === 0 && decisions.length > 0
      ? 'status-chip chip-sheet-ok'
      : pendingCount > 0
        ? 'status-chip chip-sheet-warn'
        : 'status-chip chip-sheet-neutral';
    if (promoteBtn) {
      promoteBtn.disabled = answeredCount === 0 || Boolean(viewingShiftId);
    }

    feed.replaceChildren();
    if (decisions.length === 0) {
      feed.appendChild(
        el('p', 'empty-state', 'Run a Demo or Live Shift above to generate your morning one-line decision queue.'),
      );
      return;
    }

    for (const item of decisions) {
      const card = el('div', 'sheet-entry decision-card');
      const top = el('div', 'entry-row');
      top.appendChild(el('span', 'mono-sheet-muted', `Q${item.number} · ${item.lane}`));
      top.appendChild(
        el(
          'span',
          item.answer ? 'status-chip chip-sheet-ok' : item.priority === 'high' ? 'status-chip chip-sheet-bad' : 'status-chip chip-sheet-warn',
          item.answer ? (item.promotedToContract ? 'Promoted' : 'Answered') : item.priority === 'high' ? 'Needs reply' : 'Optional',
        ),
      );
      card.appendChild(top);
      card.appendChild(el('p', 'step-summary', stripAnsi(item.question)));
      card.appendChild(el('p', 'step-detail', stripAnsi(item.context)));

      if (item.answer) {
        const replyLine = el('div', 'reason-callout ok');
        replyLine.appendChild(el('strong', '', 'Your line: '));
        replyLine.appendChild(document.createTextNode(stripAnsi(item.answer)));
        card.appendChild(replyLine);
      }

      if (!viewingShiftId) {
        const quickRow = el('div', 'quick-reply-row');
        for (const qr of (item.quickReplies || []).slice(0, 2)) {
          const qrBtn = el('button', 'quick-reply-btn', qr);
          qrBtn.type = 'button';
          qrBtn.addEventListener('click', () => {
            void saveDecisionReply(item.id, qr);
          });
          quickRow.appendChild(qrBtn);
        }
        card.appendChild(quickRow);

        const row = el('div', 'decision-input-row');
        const input = el('input', 'sheet-input');
        input.type = 'text';
        input.maxLength = 500;
        input.value = item.answer || '';
        input.placeholder = 'Answer in one line...';
        input.setAttribute('aria-label', `One-line answer for question ${item.number}`);
        const saveBtn = el('button', 'btn btn-sheet btn-compact', 'Save');
        saveBtn.type = 'button';
        saveBtn.addEventListener('click', () => {
          void saveDecisionReply(item.id, input.value);
        });
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void saveDecisionReply(item.id, input.value);
          }
        });
        row.append(input, saveBtn);
        card.appendChild(row);
      }

      feed.appendChild(card);
    }
  }

  let latestKickoffData = null;
  const kickoffMode = document.getElementById('kickoff-mode');
  const kickoffLock = document.getElementById('kickoff-lock-btn');

  function renderKickoffContract(data) {
    latestKickoffData = data;
    const feed = document.getElementById('kickoff-questions-feed');
    const pill = document.getElementById('authority-status-pill');
    const budgetInput = document.getElementById('kickoff-budget-input');
    const lanesSelect = document.getElementById('kickoff-lanes-input');
    if (!feed || !pill) return;

    const contract = data.contract;
    const savedAnswers = new Map((contract?.decisions || []).map((d) => [d.id, d.answer]));
    const questions = data.questions || contract?.decisions || [];

    if (contract && contract.locked) {
      const effectiveCap = Math.min(contract.maxBudgetUsd, data.configBudgetUsd ?? contract.maxBudgetUsd);
      pill.textContent = `Locked · $${effectiveCap.toFixed(2)} cap`;
      pill.className = 'status-chip chip-sheet-ok';
    } else {
      pill.textContent = 'Ready to lock';
      pill.className = 'status-chip chip-sheet-warn';
    }

    if (budgetInput && contract?.maxBudgetUsd) {
      budgetInput.value = String(contract.maxBudgetUsd);
    } else if (budgetInput && data.configBudgetUsd) {
      budgetInput.value = String(data.configBudgetUsd);
    }
    if (lanesSelect) {
      lanesSelect.value = String(contract?.maxConcurrentLanes ?? 4);
    }

    feed.replaceChildren();
    if (contract?.sha256) {
      feed.appendChild(
        el(
          'p',
          'mono-sheet-muted',
          `Contract ${contract.contractId} · reversible draft PRs only · SHA-256 ${contract.sha256.slice(0, 16)}...`,
        ),
      );
    }

    const actionable = questions.filter((q) => q.lane !== 'authority');
    for (const q of actionable) {
      const card = el('div', 'sheet-entry');
      const top = el('div', 'entry-row');
      top.appendChild(el('span', 'mono-sheet-muted', `${q.lane} · ${q.id}`));
      top.appendChild(el('span', 'status-chip chip-sheet-neutral', q.category.replace('_', ' ')));
      card.appendChild(top);
      card.appendChild(el('p', 'step-detail', stripAnsi(q.prompt)));

      const input = el('input', 'sheet-input kickoff-answer-input');
      input.type = 'text';
      input.maxLength = 500;
      input.dataset.decisionId = q.id;
      input.value = savedAnswers.get(q.id) || q.answer || q.defaultAnswer || '';
      input.setAttribute('aria-label', `Upfront answer for ${q.id}`);
      card.appendChild(input);
      feed.appendChild(card);
    }
  }

  async function refreshKickoffContract() {
    const mode = kickoffMode.value;
    kickoffLock.disabled = true;
    document.getElementById('authority-status-pill').textContent = 'Loading';
    document.getElementById('kickoff-questions-feed').replaceChildren();
    try {
      const res = await fetch(`/api/kickoff?mode=${mode}`);
      if (!res.ok) throw new Error('Kickoff unavailable');
      const data = await res.json();
      if (mode !== kickoffMode.value) return;
      renderKickoffContract(data);
      kickoffLock.disabled = false;
    } catch {
      if (mode === kickoffMode.value) document.getElementById('authority-status-pill').textContent = 'Unavailable';
    }
  }
  kickoffMode.addEventListener('change', refreshKickoffContract);

  function renderAll(state) {
    activeState = state;
    renderHeaderAndTelemetry(state);
    renderLanes(state);
    renderMorningDecisions(state);
    renderFormalVerification(state);
    renderHooks(state);
    renderCheckpoints(state);
    renderRunControls(latestRun);
  }

  /* ── Delivery Channels & Receipts ───────────────────────────── */
  function renderDeliveryStatus(data) {
    const channelFeed = document.getElementById('delivery-channels');
    const receiptFeed = document.getElementById('delivery-receipt-feed');
    const pill = document.getElementById('delivery-status-pill');
    if (!channelFeed || !receiptFeed || !pill) return;

    const channels = data.channels || [];
    const readyCount = channels.filter((c) => c.enabled && c.configured).length;
    pill.textContent = `${readyCount} of ${channels.length} configured`;

    channelFeed.replaceChildren();
    for (const ch of channels) {
      const card = el('div', 'sheet-entry');
      const row = el('div', 'entry-row');
      row.appendChild(el('strong', '', ch.channel.charAt(0).toUpperCase() + ch.channel.slice(1)));
      const label = !ch.enabled ? 'Disabled' : ch.configured ? 'Ready' : 'Needs credentials';
      const cls = !ch.enabled ? 'status-chip chip-sheet-neutral' : ch.configured ? 'status-chip chip-sheet-ok' : 'status-chip chip-sheet-warn';
      row.appendChild(el('span', cls, label));
      card.appendChild(row);
      card.appendChild(el('p', 'step-detail', `${ch.provider} (${ch.target})`));
      channelFeed.appendChild(card);
    }

    receiptFeed.replaceChildren();
    const receipt = data.latestReceipt;
    if (!receipt || !(receipt.results || []).length) {
      receiptFeed.appendChild(el('p', 'empty-state', 'No delivery receipts yet. Choose Preview (Dry Run) to inspect outbound payloads.'));
      return;
    }
    receiptFeed.appendChild(
      el('p', 'mono-sheet-muted', `Last run: ${String(receipt.attemptedAt || '').slice(11, 19)} UTC${receipt.dryRun ? ' (Dry run)' : ''}`),
    );
    for (const res of receipt.results) {
      const card = el('div', 'sheet-entry');
      const row = el('div', 'entry-row');
      row.appendChild(el('strong', '', `${res.channel.charAt(0).toUpperCase() + res.channel.slice(1)} (${res.provider || '—'})`));
      row.appendChild(el('span', chipClassForSheet(res.status), formatStatusLabel(res.status)));
      card.appendChild(row);
      card.appendChild(el('p', 'step-detail', res.error ? `${res.detail} — ${res.error}` : res.detail));
      receiptFeed.appendChild(card);
    }
  }

  /* ── Streaming Worker Terminal ──────────────────────────────── */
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
    body.appendChild(document.createTextNode(stripAnsi(entry.text || '')));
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
      statusBadge.textContent = 'Connecting';
      statusBadge.className = 'status-chip chip-console';
    }

    logStream = new EventSource(`/api/stream/logs?${params.toString()}`);
    logStream.addEventListener('snapshot', (event) => {
      if (statusBadge) {
        statusBadge.textContent = 'Live stream';
        statusBadge.className = 'status-chip chip-ok';
      }
      try {
        const data = JSON.parse(event.data);
        const lines = data.lines || [];
        if (lines.length === 0 && screen) {
          screen.appendChild(el('p', 'empty-state', 'No matching log lines yet. Launch a shift or clear filters to watch live output.'));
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
        statusBadge.textContent = 'Reconnecting';
        statusBadge.className = 'status-chip chip-warn';
      }
    };
  }

  /* ── Actions & Requests ─────────────────────────────────────── */
  async function triggerShiftAction(endpoint, body, label) {
    setFeedback('run-feedback', `Starting ${label}...`, '');
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.run) {
        if (viewingShiftId) returnToLiveWatch();
        renderRunControls(data.run);
        setFeedback('run-feedback', `${label} started (${data.run.runId}). Streaming output below.`, 'ok');
      } else {
        setFeedback('run-feedback', data.error || `Request failed (${res.status})`, res.status === 423 ? 'danger' : 'warn');
        if (data.activeRun) renderRunControls(data.activeRun);
      }
    } catch {
      setFeedback('run-feedback', 'Could not reach the Night Shift server. Check that the dashboard process is running.', 'danger');
    }
  }

  async function submitSteeringDirective(event) {
    event.preventDefault();
    if (!selectedTaskId || viewingShiftId) return;
    const input = document.getElementById('steer-input');
    const modeSelect = document.getElementById('steer-dispatch-mode');
    const submitBtn = document.getElementById('steer-submit-btn');
    const instruction = (input?.value || '').trim();
    if (!instruction) {
      setFeedback('steer-feedback', 'Write a steering instruction before sending.', 'warn', 'sheet-feedback');
      return;
    }
    const dispatch = modeSelect?.value === 'dispatch';
    if (submitBtn) submitBtn.disabled = true;
    setFeedback(
      'steer-feedback',
      dispatch ? 'Checking guardrails and dispatching scoped worker...' : 'Checking guardrails and queueing directive...',
      '',
      'sheet-feedback',
    );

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
          ? `Directive ${data.directive.id} finished (${formatStatusLabel(data.directive.status)}).`
          : `Directive ${data.directive.id} queued for next cycle.`;
        setFeedback('steer-feedback', msg, tone, 'sheet-feedback');
        setActiveTabUI('directives');
        await fetchThreadDetail(selectedTaskId);
      } else {
        setFeedback(
          'steer-feedback',
          data.error || `Directive rejected (${res.status}).`,
          res.status === 403 || res.status === 423 ? 'danger' : 'warn',
          'sheet-feedback',
        );
        await fetchThreadDetail(selectedTaskId);
      }
    } catch {
      setFeedback('steer-feedback', 'Network error while sending directive. Try again.', 'danger', 'sheet-feedback');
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
    const task = (activeState?.tasks || []).find((t) => t.taskId === selectedTaskId) || null;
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
        pill.textContent = `Delivery failed (${res.status})`;
      }
    } catch {
      if (pill) pill.textContent = 'Server unreachable';
    } finally {
      if (dryBtn) dryBtn.disabled = false;
      if (sendBtn) sendBtn.disabled = false;
    }
  }

  /* ── Wire Event Listeners ───────────────────────────────────── */
  bindTabs();
  syncSidebarInitial();

  window.addEventListener('resize', () => {
    const backdrop = document.getElementById('drawer-backdrop');
    const shell = document.getElementById('workspace-shell');
    if (!isDrawerBreakpoint() && shell?.classList.contains('drawer-open')) {
      shell.classList.remove('drawer-open');
      if (backdrop) backdrop.hidden = true;
    }
  });

  document.getElementById('sidebar-toggle')?.addEventListener('click', () => {
    const shell = document.getElementById('workspace-shell');
    if (!shell) return;
    if (isDrawerBreakpoint()) {
      setDrawerOpen(!shell.classList.contains('drawer-open'));
    } else {
      setDrawerOpen(shell.classList.contains('sidebar-collapsed'));
    }
  });
  document.getElementById('sidebar-close-mobile')?.addEventListener('click', () => setDrawerOpen(false));
  document.getElementById('drawer-backdrop')?.addEventListener('click', () => setDrawerOpen(false));

  document.getElementById('btn-view-live')?.addEventListener('click', () => {
    returnToLiveWatch();
    if (isDrawerBreakpoint()) setDrawerOpen(false);
  });
  document.getElementById('btn-return-live')?.addEventListener('click', () => returnToLiveWatch());
  document.getElementById('btn-export-csv')?.addEventListener('click', () => exportCurrentShiftCsv());

  for (const btn of document.querySelectorAll('[data-history-group]')) {
    btn.addEventListener('click', () => {
      historyGroup = btn.getAttribute('data-history-group') || 'all';
      historyPage = 0;
      for (const peer of document.querySelectorAll('[data-history-group]')) {
        const active = peer === btn;
        peer.classList.toggle('active', active);
        peer.setAttribute('aria-pressed', String(active));
      }
      renderHistorySidebar();
    });
  }

  document.getElementById('history-prev-btn')?.addEventListener('click', () => {
    if (historyPage > 0) {
      historyPage -= 1;
      renderHistorySidebar();
    }
  });
  document.getElementById('history-next-btn')?.addEventListener('click', () => {
    historyPage += 1;
    renderHistorySidebar();
  });

  document.getElementById('inspector-dock-btn')?.addEventListener('click', () => toggleFocusMode('inspector', 'dock'));
  document.getElementById('inspector-full-btn')?.addEventListener('click', () => toggleFocusMode('inspector', 'full'));
  document.getElementById('terminal-full-btn')?.addEventListener('click', () => toggleFocusMode('terminal', 'full'));

  // Esc exits focus mode or closes mobile drawer, but never steals Esc from text fields
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (focusMode.panel) {
      exitFocusMode();
      return;
    }
    const shell = document.getElementById('workspace-shell');
    if (isDrawerBreakpoint() && shell?.classList.contains('drawer-open')) {
      setDrawerOpen(false);
    }
  });

  document.getElementById('btn-run-demo')?.addEventListener('click', () => {
    void triggerShiftAction('/api/shifts/start', { mode: 'demo' }, 'Demo shift');
  });
  document.getElementById('btn-run-live')?.addEventListener('click', () => {
    void triggerShiftAction('/api/shifts/start', { mode: 'live' }, 'Live shift');
  });
  document.getElementById('btn-pull-plug')?.addEventListener('click', () => {
    void triggerShiftAction('/api/shifts/pull-the-plug', null, 'Pull-the-Plug crash recovery test');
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

  document.getElementById('promote-decisions-btn')?.addEventListener('click', async () => {
    setFeedback('decisions-feedback', 'Promoting answered decisions into tonight\'s Authority Contract...', '', 'sheet-feedback');
    try {
      const res = await fetch('/api/decisions/promote', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.contract) {
        if (activeState && Array.isArray(data.decisions)) {
          activeState = { ...activeState, morningDecisions: data.decisions, authorityContract: data.contract };
          renderMorningDecisions(activeState);
        }
        if ((data.contract.mode || 'demo') === kickoffMode.value) {
          renderKickoffContract({ ...(latestKickoffData || {}), contract: data.contract });
        }
        setFeedback(
          'decisions-feedback',
          `Promoted ${data.promotedCount} answer(s) into locked Authority Contract ${data.contract.contractId}.`,
          'ok',
          'sheet-feedback',
        );
      } else {
        setFeedback('decisions-feedback', data.error || 'Could not promote decisions.', 'danger', 'sheet-feedback');
      }
    } catch {
      setFeedback('decisions-feedback', 'Could not reach the Night Shift server.', 'danger', 'sheet-feedback');
    }
  });

  document.getElementById('kickoff-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (kickoffLock.disabled) return;
    const mode = kickoffMode.value;
    const budgetVal = Number(document.getElementById('kickoff-budget-input')?.value || 15);
    const lanesVal = Number(document.getElementById('kickoff-lanes-input')?.value || 4);
    const answers = {};
    for (const input of document.querySelectorAll('.kickoff-answer-input')) {
      const id = input.dataset.decisionId;
      const val = String(input.value || '').trim();
      if (id && val) {
        answers[id] = val;
      }
    }
    setFeedback('kickoff-feedback', 'Locking pre-shift authority contract...', '', 'sheet-feedback');
    try {
      const res = await fetch('/api/kickoff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode,
          maxBudgetUsd: budgetVal,
          maxConcurrentLanes: lanesVal,
          answers,
          locked: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (kickoffMode.value !== mode) return;
      if (res.ok && data.contract) {
        renderKickoffContract({ ...(latestKickoffData || {}), contract: data.contract });
        setFeedback(
          'kickoff-feedback',
          `Locked contract ${data.contract.contractId} ($${Number(data.contract.maxBudgetUsd).toFixed(2)} cap, SHA-256 ${data.contract.sha256.slice(0, 12)}...).`,
          'ok',
          'sheet-feedback',
        );
      } else {
        setFeedback('kickoff-feedback', data.error || 'Could not lock contract.', 'danger', 'sheet-feedback');
      }
    } catch {
      setFeedback('kickoff-feedback', 'Could not reach the Night Shift server.', 'danger', 'sheet-feedback');
    }
  });

  document.getElementById('kill-switch-toggle')?.addEventListener('click', async () => {
    const res = await fetch('/api/kill-switch', { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      if (data.run) renderRunControls(data.run);
      if (data.state) {
        liveState = data.state;
        if (!viewingShiftId) {
          renderAll(data.state);
        } else if (activeState) {
          activeState = { ...activeState, killSwitchActive: data.killSwitchActive };
          renderHeaderAndTelemetry(activeState);
          updateSteerAvailability();
        }
      }
      setFeedback(
        'run-feedback',
        data.killSwitchActive
          ? 'Kill switch activated. Active shifts halted and new launches locked.'
          : 'Kill switch cleared. Ready for next shift.',
        data.killSwitchActive ? 'danger' : 'ok',
      );
    }
  });

  /* ── Initial Hydration & Live SSE Streams ───────────────────── */
  let savedShiftId = null;
  try {
    savedShiftId = window.localStorage.getItem(STORAGE_SHIFT_KEY);
  } catch {
    savedShiftId = null;
  }

  fetch('/api/state')
    .then((res) => res.json())
    .then((state) => {
      liveState = state;
      if (savedShiftId && savedShiftId !== state.shiftId) {
        void openSavedShift(savedShiftId);
      } else {
        renderAll(state);
      }
      renderHistorySidebar();
    })
    .catch(() => {});

  fetch('/api/shifts/status')
    .then((res) => res.json())
    .then((data) => {
      if (data.run) renderRunControls(data.run);
    })
    .catch(() => {});

  void refreshShiftHistory();
  void refreshDeliveryStatus();
  void refreshKickoffContract();
  connectLogStream();

  const stream = new EventSource('/api/events');
  stream.addEventListener('state', (event) => {
    try {
      const nextState = JSON.parse(event.data);
      liveState = nextState;
      if (!viewingShiftId) {
        renderAll(nextState);
      }
      const liveIdLabel = document.getElementById('sidebar-live-id');
      if (liveIdLabel && nextState.shiftId) {
        liveIdLabel.textContent = nextState.shiftId;
      }
    } catch {
      // Ignore malformed SSE frame
    }
  });
  stream.addEventListener('run', (event) => {
    try {
      const run = JSON.parse(event.data);
      renderRunControls(run);
      if (run.status === 'completed' || run.status === 'failed' || run.status === 'halted') {
        void refreshShiftHistory();
      }
    } catch {
      // Ignore malformed run SSE frame
    }
  });
  stream.onerror = () => {
    const dot = document.getElementById('live-dot');
    if (dot && !activeState?.killSwitchActive) {
      dot.className = 'pulse-dot reconnecting';
    }
  };
})();
