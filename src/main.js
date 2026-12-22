import { renderLearningCurveSvg, renderTrajectoriesSvg } from './charts.js';
import { renderReviewCard } from './review-modal.js';
import { t, getLocale } from './i18n.js';

const SNOOZE_DELAYS_MS = [5 * 60 * 1000, 15 * 60 * 1000, 60 * 60 * 1000];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function downloadJson(filename, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function msg(err) {
  return err instanceof Error ? err.message : String(err);
}

function buildExportImportBar(ctx, signal, onStatus, onImported) {
  const strings = t();
  const bar = el('div', 'asr-actions');

  const exportBtn = el('button', 'asr-btn asr-btn-sm', strings.exportData);
  exportBtn.type = 'button';
  exportBtn.addEventListener('click', async () => {
    try {
      const bundle = await ctx.call('exportData', { scope: 'all' });
      downloadJson(`adaptive-spaced-review-${new Date().toISOString().slice(0, 10)}.json`, bundle);
      onStatus?.(strings.exportDone);
    } catch (err) {
      onStatus?.(msg(err), true);
    }
  }, { signal });

  const fileInput = el('input', '');
  fileInput.type = 'file';
  fileInput.accept = 'application/json';
  fileInput.hidden = true;
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const res = await ctx.call('importData', parsed);
      onStatus?.(strings.importDone(res.importedInteractions));
      await onImported?.();
    } catch (err) {
      onStatus?.(msg(err), true);
    } finally {
      fileInput.value = '';
    }
  }, { signal });

  const importBtn = el('button', 'asr-btn asr-btn-sm', strings.importData);
  importBtn.type = 'button';
  importBtn.addEventListener('click', () => fileInput.click(), { signal });

  bar.append(exportBtn, importBtn, fileInput);
  return bar;
}

export function activate(ctx) {
  const badgeListeners = new Set();
  const dashboardListeners = new Set();
  let lastDebt = { dueCount: 0, estimatedMinutes: 0, totalItems: 0, overlearnedCount: 0, popupEnabled: true };
  let snoozeIndex = 0;
  let snoozeTimer = null;
  let activeDialog = null;

  const notifyBadges = () => {
    for (const fn of badgeListeners) {
      try { fn(lastDebt); } catch {}
    }
  };

  const notifyDashboards = () => {
    for (const fn of dashboardListeners) {
      try { fn(); } catch {}
    }
  };

  async function refreshDebt() {
    if (ctx.signal.aborted) return lastDebt;
    try {
      const debt = await ctx.call('getReviewDebt');
      if (debt && !ctx.signal.aborted) {
        lastDebt = debt;
        notifyBadges();
      }
      return lastDebt;
    } catch {
      return lastDebt;
    }
  }

  function clearSnooze() {
    if (snoozeTimer) {
      clearTimeout(snoozeTimer);
      snoozeTimer = null;
    }
  }

  function scheduleSnooze() {
    clearSnooze();
    if (ctx.signal.aborted) return;
    const delay = SNOOZE_DELAYS_MS[Math.min(snoozeIndex, SNOOZE_DELAYS_MS.length - 1)];
    snoozeIndex = Math.min(snoozeIndex + 1, SNOOZE_DELAYS_MS.length - 1);
    snoozeTimer = setTimeout(() => {
      snoozeTimer = null;
      void maybeOpenReviewDialog(true);
    }, delay);
  }

  // Automatic review dialog (under the hood when items are due)
  async function maybeOpenReviewDialog(fromSnooze = false) {
    if (ctx.signal.aborted || activeDialog) return;
    const debt = await refreshDebt();
    if (!debt.popupEnabled || debt.dueCount <= 0 || ctx.signal.aborted) return;
    if (typeof ctx.ui?.openDialog !== 'function') return;

    const strings = t();
    let completed = false;
    activeDialog = ctx.ui.openDialog({
      title: strings.reviewDueTitle(debt.dueCount),
      content: (container, hostSignal) => {
        const root = el('div', 'asr-root asr-compact');
        const heading = el('h3', 'asr-title', strings.reviewDueHeading(debt.dueCount));
        const subtitle = el('p', 'asr-muted', strings.reviewDueSub(debt.estimatedMinutes, debt.overlearnedCount));
        const cardHost = el('div', '');
        const status = el('p', 'asr-muted', fromSnooze ? strings.snoozeNotice : '');

        root.append(heading, subtitle, cardHost, status);
        container.append(root);

        async function loadNext() {
          const next = await ctx.call('getNextItem');
          if (hostSignal.aborted || ctx.signal.aborted) return;
          if (!next?.item) {
            completed = true;
            snoozeIndex = 0;
            clearSnooze();
            activeDialog?.dispose();
            activeDialog = null;
            void refreshDebt();
            notifyDashboards();
            return;
          }
          renderReviewCard(cardHost, next, {
            signal: hostSignal,
            onSubmit: async (payload) => {
              const res = await ctx.call('logInteraction', payload);
              if (res?.debt) {
                lastDebt = res.debt;
                notifyBadges();
              }
              notifyDashboards();
              const ad = res.autoDifficulty;
              if (ad) {
                const sign = ad.delta_t_ms >= 0 ? '+' : '';
                const deltaSec = `${sign}${(ad.delta_t_ms / 1000).toFixed(1)}s`;
                const mark = res.responseCorrect ? '✓' : '✗';
                const label = strings.ratings?.[ad.label] || ad.label;
                status.textContent = `${mark} ${label} (Δt ${deltaSec}) · ${strings.savedNotice(res.scheduledIntervalDays, res.overlearned)}`;
              } else {
                status.textContent = strings.savedNotice(res.scheduledIntervalDays, res.overlearned);
              }
              await loadNext();
            },
          });
        }

        void loadNext();

        return () => {
          activeDialog = null;
          if (!completed && lastDebt.dueCount > 0 && lastDebt.popupEnabled) {
            scheduleSnooze();
          }
          root.remove();
        };
      },
    }, { signal: ctx.signal });
  }

  // No Home / Sidebar / Graph button!
  // Only a compact session-only top-bar debt badge that opens Settings.
  const unregBadge = ctx.registerTopBarItem({
    id: 'debt-badge',
    label: t().badgeLabel,
    sessions: ['teaching', 'practice'],
    width: 60,
    mount(container, mountCtx) {
      const btn = el('button', 'asr-topbar-badge', '0');
      btn.type = 'button';
      btn.title = t().badgeTitle;
      btn.addEventListener('click', () => ctx.app.openSettings(), { signal: mountCtx.signal });
      const update = (debt) => {
        const count = debt?.dueCount ?? 0;
        btn.textContent = count > 0 ? `⏱ ${count}` : '✓ 0';
        btn.classList.toggle('has-debt', count > 0);
      };
      badgeListeners.add(update);
      update(lastDebt);
      container.append(btn);
      return () => {
        badgeListeners.delete(update);
        btn.remove();
      };
    },
  });

  // Compact Dashboard + Export/Import directly inside Settings
  const unregSettings = ctx.registerSettings((container, signal) => {
    const strings = t();
    const daySuffix = getLocale() === 'it' ? 'g' : 'd';

    const root = el('div', 'asr-root asr-compact');
    const header = el('div', 'asr-header');
    const titleBox = el('div', '');
    titleBox.append(
      el('div', 'asr-settings-title', 'Adaptive Spaced Review'),
      el('div', 'asr-muted asr-xs', strings.pluginSubtitle),
    );

    const notice = el('div', 'asr-notice');
    notice.hidden = true;
    const showNotice = (text, isError = false) => {
      notice.hidden = false;
      notice.className = isError ? 'asr-error' : 'asr-notice';
      notice.textContent = text;
    };

    const content = el('div', 'asr-stack-sm');
    const ioBar = buildExportImportBar(ctx, signal, showNotice, async () => {
      await refreshDebt();
      await renderDashboard();
    });
    header.append(titleBox, ioBar);

    async function renderDashboard() {
      try {
        const dash = await ctx.call('getDashboard');
        if (signal.aborted) return;

        const box = el('div', 'asr-stack-sm');

        // Compact 4-KPI strip
        const stats = el('div', 'asr-grid-stats asr-grid-compact');
        const retentionText = [dash.retention['7'], dash.retention['30'], dash.retention['90']]
          .map((v) => v == null ? '—' : `${Math.round(v * 100)}%`)
          .join(' / ');
        for (const [label, value] of [
          [strings.dueNow, String(dash.totals.due)],
          [strings.estTime, `${dash.totals.estimatedMinutes}m`],
          [strings.overlearned, `${Math.round(dash.totals.overlearningRate * 100)}%`],
          [strings.retention, retentionText],
        ]) {
          const card = el('div', 'asr-stat-card asr-stat-compact');
          card.append(el('div', 'asr-stat-label', label), el('div', 'asr-stat-value', value));
          stats.append(card);
        }
        box.append(stats);

        // Two compact charts side by side
        const chartsGrid = el('div', 'asr-charts-row');

        const curveCard = el('div', 'asr-chart-card asr-chart-compact');
        curveCard.append(el('h4', '', strings.learningCurve));
        curveCard.append(renderLearningCurveSvg(dash.learningCurve, strings.noDataYet));

        const trajCard = el('div', 'asr-chart-card asr-chart-compact');
        trajCard.append(el('h4', '', strings.decayCurves));
        trajCard.append(renderTrajectoriesSvg(
          dash.trajectories,
          dash.targetRetention,
          dash.reactivationThreshold,
          strings.noDecayYet,
          daySuffix,
        ));

        chartsGrid.append(curveCard, trajCard);
        box.append(chartsGrid);

        // Compact per-type summary table
        const typeCard = el('div', 'asr-chart-card asr-chart-compact');
        typeCard.append(el('h4', '', strings.byType));
        const table = el('table', 'asr-table asr-table-compact');
        const thead = el('thead', '');
        const headRow = el('tr', '');
        for (const h of [strings.colType, strings.colAttempts, strings.colAccuracy, strings.colLatency]) {
          headRow.append(el('th', '', h));
        }
        thead.append(headRow);
        const tbody = el('tbody', '');
        for (const [type, st] of Object.entries(dash.perType || {})) {
          const tr = el('tr', '');
          tr.append(
            el('td', '', strings.types[type] || type),
            el('td', '', String(st.n)),
            el('td', '', st.n ? `${Math.round(st.correct_rate * 100)}%` : '—'),
            el('td', '', st.n ? `${st.latency_p50_ms} ms` : '—'),
          );
          tbody.append(tr);
        }
        table.append(thead, tbody);
        typeCard.append(table);
        box.append(typeCard);

        content.replaceChildren(box);
      } catch (err) {
        showNotice(msg(err), true);
      }
    }

    const onRefresh = () => { void renderDashboard(); };
    dashboardListeners.add(onRefresh);

    root.append(header, notice, content);
    container.append(root);
    void renderDashboard();

    return () => {
      dashboardListeners.delete(onRefresh);
      root.remove();
    };
  });

  // React to backend notifications & resync
  const unregNotif = ctx.onNotification(() => {
    void refreshDebt();
    notifyDashboards();
  });
  const unregResync = ctx.onResync(() => {
    void refreshDebt();
    notifyDashboards();
  });

  // Initial automatic check & opening popup if debt > 0
  void maybeOpenReviewDialog(false);

  const cleanup = () => {
    clearSnooze();
    activeDialog?.dispose();
    activeDialog = null;
    for (const off of [unregBadge, unregSettings, unregNotif, unregResync]) {
      try { off?.(); } catch {}
    }
  };
  ctx.cleanup(cleanup);
  return cleanup;
}
