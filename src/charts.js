// Pure-SVG responsive charts for the Adaptive Spaced Review dashboard (IDEA.md §9).
// Zero external dependencies.

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  if (text !== undefined) node.textContent = text;
  return node;
}

export function renderLearningCurveSvg(learningCurve, emptyLabel = 'No data yet.') {
  const width = 520;
  const height = 148;
  const pad = { top: 12, right: 14, bottom: 24, left: 36 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  const svg = svgEl('svg', {
    viewBox: `0 0 ${width} ${height}`,
    class: 'asr-chart-svg',
    role: 'img',
    'aria-label': 'Learning curve',
  });

  if (!Array.isArray(learningCurve) || !learningCurve.length) {
    svg.append(svgEl('text', {
      x: width / 2,
      y: height / 2,
      'text-anchor': 'middle',
      class: 'asr-chart-empty',
    }, emptyLabel));
    return svg;
  }

  // Grid lines
  for (const pct of [0, 0.25, 0.5, 0.75, 1]) {
    const y = pad.top + innerH * (1 - pct);
    svg.append(svgEl('line', {
      x1: pad.left, x2: width - pad.right, y1: y, y2: y, class: 'asr-grid-line',
    }));
    svg.append(svgEl('text', {
      x: pad.left - 8, y: y + 4, 'text-anchor': 'end', class: 'asr-axis-text',
    }, `${Math.round(pct * 100)}%`));
  }

  const xAt = (i) => learningCurve.length === 1
    ? pad.left + innerW / 2
    : pad.left + (i / (learningCurve.length - 1)) * innerW;
  const yAt = (v) => pad.top + innerH * (1 - Math.max(0, Math.min(1, v)));

  // Linear trend line over ma7
  const n = learningCurve.length;
  if (n >= 2) {
    const sumX = (n * (n - 1)) / 2;
    const sumY = learningCurve.reduce((s, p) => s + p.ma7, 0);
    const sumXY = learningCurve.reduce((s, p, i) => s + i * p.ma7, 0);
    const sumXX = learningCurve.reduce((s, _, i) => s + i * i, 0);
    const denom = n * sumXX - sumX * sumX;
    if (denom !== 0) {
      const slope = (n * sumXY - sumX * sumY) / denom;
      const intercept = (sumY - slope * sumX) / n;
      svg.append(svgEl('line', {
        x1: xAt(0),
        y1: yAt(intercept),
        x2: xAt(n - 1),
        y2: yAt(intercept + slope * (n - 1)),
        class: 'asr-trend-line',
      }));
    }
  }

  // Raw daily dots
  learningCurve.forEach((p, i) => {
    svg.append(svgEl('circle', {
      cx: xAt(i), cy: yAt(p.accuracy), r: 3, class: 'asr-dot-raw',
    }));
  });

  // 7-day moving average polyline
  const maPoints = learningCurve.map((p, i) => `${xAt(i).toFixed(1)},${yAt(p.ma7).toFixed(1)}`).join(' ');
  svg.append(svgEl('polyline', {
    points: maPoints, class: 'asr-line-ma', fill: 'none',
  }));

  // First & last date labels
  svg.append(svgEl('text', {
    x: pad.left, y: height - 8, 'text-anchor': 'start', class: 'asr-axis-text',
  }, learningCurve[0].date));
  if (n > 1) {
    svg.append(svgEl('text', {
      x: width - pad.right, y: height - 8, 'text-anchor': 'end', class: 'asr-axis-text',
    }, learningCurve[n - 1].date));
  }

  return svg;
}

export function renderTrajectoriesSvg(trajectories, targetRetention = 0.90, reactivationThreshold = 0.70, emptyLabel = 'No tracked items yet.', daySuffix = 'd') {
  const width = 520;
  const height = 148;
  const pad = { top: 12, right: 14, bottom: 24, left: 36 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  const svg = svgEl('svg', {
    viewBox: `0 0 ${width} ${height}`,
    class: 'asr-chart-svg',
    role: 'img',
    'aria-label': 'Decay trajectories',
  });

  if (!Array.isArray(trajectories) || !trajectories.length) {
    svg.append(svgEl('text', {
      x: width / 2,
      y: height / 2,
      'text-anchor': 'middle',
      class: 'asr-chart-empty',
    }, emptyLabel));
    return svg;
  }

  const maxDay = 90;
  const xAt = (day) => pad.left + (Math.min(maxDay, Math.max(0, day)) / maxDay) * innerW;
  const yAt = (m) => pad.top + innerH * (1 - Math.max(0, Math.min(1, m)));

  for (const pct of [0, 0.25, 0.5, 0.75, 1]) {
    const y = yAt(pct);
    svg.append(svgEl('line', {
      x1: pad.left, x2: width - pad.right, y1: y, y2: y, class: 'asr-grid-line',
    }));
    svg.append(svgEl('text', {
      x: pad.left - 8, y: y + 4, 'text-anchor': 'end', class: 'asr-axis-text',
    }, `${Math.round(pct * 100)}%`));
  }

  for (const d of [0, 7, 30, 60, 90]) {
    svg.append(svgEl('text', {
      x: xAt(d), y: height - 8, 'text-anchor': 'middle', class: 'asr-axis-text',
    }, `${d}${daySuffix}`));
  }

  // Target retention & reactivation lines
  svg.append(svgEl('line', {
    x1: pad.left, x2: width - pad.right,
    y1: yAt(targetRetention), y2: yAt(targetRetention),
    class: 'asr-threshold-target',
  }));
  svg.append(svgEl('line', {
    x1: pad.left, x2: width - pad.right,
    y1: yAt(reactivationThreshold), y2: yAt(reactivationThreshold),
    class: 'asr-threshold-reactivate',
  }));

  const colors = ['#4f8cff', '#22c55e', '#f59e0b', '#a855f7', '#ec4899'];

  trajectories.forEach((traj, idx) => {
    const color = colors[idx % colors.length];
    const samples = traj.samples || [];
    if (!samples.length) return;

    // Uncertainty band polygon (±1σ)
    const upper = samples.map((s) => `${xAt(s.day).toFixed(1)},${yAt(s.high).toFixed(1)}`);
    const lower = samples.slice().reverse().map((s) => `${xAt(s.day).toFixed(1)},${yAt(s.low).toFixed(1)}`);
    svg.append(svgEl('polygon', {
      points: [...upper, ...lower].join(' '),
      fill: color,
      'fill-opacity': '0.12',
    }));

    // Mean curve
    const pts = samples.map((s) => `${xAt(s.day).toFixed(1)},${yAt(s.m).toFixed(1)}`).join(' ');
    svg.append(svgEl('polyline', {
      points: pts,
      fill: 'none',
      stroke: color,
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }));
  });

  return svg;
}
