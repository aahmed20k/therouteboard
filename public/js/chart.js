// Charts, drawn as SVG by hand.
//
// No charting library: every asset is served from this origin because a
// blocked CDN must never break the app, and a plotting library is the largest
// dependency this project would have for the least code. Two shapes cover
// everything the dashboard needs — a line over days, and a horizontal bar for
// how far through something we are.
//
// Two rules borrowed from better charts than this one:
//
//   One axis, always. Visits run 0–10 a day and calls run 0–40; putting both
//   on one chart with two scales would let any pair of lines imply any story.
//   They get a chart each, side by side, each honest about its own scale.
//
//   Colour carries identity, never rank, and never alone. The two series here
//   are #1F4FD8 and #0B6552, which hold up under deuteranopia and protanopia,
//   and both are also named in the legend and labelled at the final point.
//
// Drawn at the size it is actually shown at.
//
// This used to be a fixed 560 × 190 viewBox stretched to fit with
// preserveAspectRatio="none". On a phone that squeezed 560 units into 326
// pixels, so the axis labels — 9.5 units — came out around five and a half
// pixels tall and horizontally squashed. They were not small; they were
// unreadable, and nobody could say why the chart looked wrong. So the chart
// measures its own box and draws one unit per pixel: a 13px label is 13px
// everywhere, and nothing is stretched.

const CHART_INK = '#15171B';
const CHART_MUTED = '#5F6763';
const CHART_GRID = '#E8EBE6';
// Six series colours, in a fixed order, for charts that draw one line per
// person. The order is the order: a line's colour follows the person, never
// their position in the ranking, so filtering somebody out must not repaint
// everybody else.
//
// Checked rather than chosen by eye. Every adjacent pair stays apart under
// deuteranopia, protanopia and tritanopia, every colour clears 3:1 against the
// white card they are drawn on, and all six sit in one lightness band so no
// line reads as more important than another. The old pair was this blue and a
// deep green — the one combination that fails hardest for the commonest kind
// of colour blindness, which is why the green moved to the far end.
//
// Six is the cap, not a starting point. A seventh person does not get a
// generated seventh hue: the chart keeps the five busiest and sums the rest
// into one line, because seven lines on thirty days of data is a plaid.
const CHART_SERIES = ['#1F4FD8', '#B4530A', '#0891B2', '#4D6B07', '#7A1FA2', '#047857'];
const CHART_SERIES_MAX = CHART_SERIES.length;

const niceCeil = (n) => {
  if (n <= 4) return 4;
  const mag = 10 ** Math.floor(Math.log10(n));
  return Math.ceil(n / mag) * mag;
};

// A line per series over a shared set of day labels.
//   series: [{ key, label, values: number[] }]
//   days:   ['2026-10-05', …]  same length as every values array
//
// Returns the figure with its data on it; the drawing happens in sizeCharts()
// once the element is in the page and has a width to be measured.
function lineChart(days, series, opts = {}) {
  const legend = series.length > 1 ? `<div class="chart-key">${series.map((s, n) =>
    `<span><i style="background:${CHART_SERIES[n % CHART_SERIES.length]}"></i>${esc(s.label)}</span>`
  ).join('')}</div>` : '';
  return `<figure class="chart" data-chart='${esc(JSON.stringify({ days, series, opts }))}'>
    ${opts.title ? `<figcaption>${esc(opts.title)}</figcaption>` : ''}
    <div class="chart-svg" style="min-height:${opts.height || 190}px"></div>
    ${legend}
  </figure>`;
}

function chartSvg(days, series, opts, W, H) {
  const PAD = { t: 16, r: 18, b: 26, l: 34 };
  const iw = W - PAD.l - PAD.r, ih = H - PAD.t - PAD.b;
  const top = niceCeil(Math.max(1, ...series.flatMap((s) => s.values)));

  const x = (i) => PAD.l + (days.length < 2 ? iw / 2 : (i / (days.length - 1)) * iw);
  const y = (v) => PAD.t + ih - (v / top) * ih;

  // Three gridlines, recessive. More would compete with the data.
  const ticks = [0, top / 2, top];
  const grid = ticks.map((t) => `
    <line x1="${PAD.l}" x2="${W - PAD.r}" y1="${y(t)}" y2="${y(t)}"
          stroke="${CHART_GRID}" stroke-width="1"/>
    <text x="${PAD.l - 7}" y="${y(t) + 4.5}" text-anchor="end"
          font-size="13" fill="${CHART_MUTED}">${t}</text>`).join('');

  const paths = series.map((s, n) => {
    const colour = CHART_SERIES[n % CHART_SERIES.length];
    const d = s.values.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(' ');
    const last = s.values.length - 1;
    return `<path d="${d}" fill="none" stroke="${colour}" stroke-width="2"
                  stroke-linejoin="round" stroke-linecap="round"/>
      <circle cx="${x(last)}" cy="${y(s.values[last])}" r="3.5" fill="${colour}"
              stroke="#fff" stroke-width="2"/>`;
  }).join('');

  // Only the ends are labelled — a number on every point is noise.
  const endLabels = series.map((s, n) => {
    const last = s.values.length - 1;
    const colour = CHART_SERIES[n % CHART_SERIES.length];
    const ly = Math.max(PAD.t + 10, y(s.values[last]) - 9);
    return `<text x="${x(last)}" y="${ly}" text-anchor="end" font-size="13"
                  font-weight="600" fill="${colour}">${s.values[last]}</text>`;
  }).join('');

  const first = days[0], mid = days[Math.floor(days.length / 2)], end = days[days.length - 1];
  const dayLabel = (iso) => {
    const d = new Date(iso + 'T12:00:00');
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  };
  const xLabels = [[0, first], [Math.floor(days.length / 2), mid], [days.length - 1, end]]
    .map(([i, iso], n) => `<text x="${x(i)}" y="${H - 7}" font-size="13" fill="${CHART_MUTED}"
      text-anchor="${n === 0 ? 'start' : n === 2 ? 'end' : 'middle'}">${dayLabel(iso)}</text>`).join('');

  // One invisible column per day carries the hover, so the target is the
  // width of a day rather than the 3px line.
  const hover = days.map((iso, i) => {
    const w = iw / Math.max(1, days.length - 1);
    const vals = series.map((s) => `${s.label}: ${s.values[i]}`).join(' · ');
    return `<rect x="${x(i) - w / 2}" y="${PAD.t}" width="${w}" height="${ih}"
      fill="transparent"><title>${dayLabel(iso)} — ${esc(vals)}</title></rect>`;
  }).join('');

  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img"
       aria-label="${esc(opts.title || 'chart')}">
      ${grid}${paths}${endLabels}${xLabels}${hover}
    </svg>`;
}

// Draw, or redraw, every chart in the page at the width it is being shown at.
// Call it after writing a page that contains one, and on resize.
function sizeCharts(root) {
  const scope = root || document;
  for (const fig of scope.querySelectorAll('.chart[data-chart]')) {
    const box = fig.querySelector('.chart-svg');
    if (!box) continue;
    const W = Math.max(240, Math.round(box.getBoundingClientRect().width));
    if (box.dataset.w === String(W)) continue;      // nothing has moved
    let payload;
    try { payload = JSON.parse(fig.dataset.chart); } catch (e) { continue; }
    const H = (payload.opts && payload.opts.height) || 190;
    setHTML(box, chartSvg(payload.days, payload.series, payload.opts || {}, W, H));
    box.dataset.w = String(W);
    box.style.minHeight = '';
  }
}

{
  let t = null;
  const again = () => {
    clearTimeout(t);
    t = setTimeout(() => {
      // Force a redraw: the stored width is what stops the no-op above.
      for (const b of document.querySelectorAll('.chart-svg')) delete b.dataset.w;
      sizeCharts();
      // Redrawing changed the markup under whichever container holds the
      // charts, so re-baseline it — see markHTML in common.js.
      for (const f of document.querySelectorAll('.chart')) {
        for (let el = f.parentElement; el; el = el.parentElement) {
          if (el.__norm != null) { markHTML(el); break; }
        }
      }
    }, 120);
  };
  window.addEventListener('resize', again);
  window.addEventListener('orientationchange', again);
}

// How far through something we are. A bar, not a pie or a donut: the question
// is "how much of the way", which is a length.
function progressRows(rows, total) {
  return `<div class="pbars">${rows.map((r) => {
    const pct = total ? Math.round((r.n / total) * 100) : 0;
    return `<div class="pbar">
      <span class="pbar-l">${esc(r.label)}</span>
      <span class="pbar-track"><span class="pbar-fill" style="width:${pct}%;
        background:${r.colour || CHART_SERIES[0]}"></span></span>
      <span class="pbar-n">${r.n.toLocaleString()}<small> · ${pct}%</small></span>
    </div>`;
  }).join('')}</div>`;
}
