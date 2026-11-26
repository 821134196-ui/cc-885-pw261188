// Rendering + interaction for the multi-egress forwarding lab.
//
// The engine is pure, so every view here is a projection of a pre-computed run.
// Two runs exist at a time (the selected policy + the other one), so the
// timeline, the connection cards and the comparison table never disagree.

import * as E from './src/engine.js';

const $ = (sel) => document.querySelector(sel);
const NS = 'http://www.w3.org/2000/svg';
const svgEl = (name, attrs = {}) => {
  const el = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};
const fmt = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 0 });

const STATUS = {
  ok: { label: '正常', icon: '●' },
  degraded: { label: '退化', icon: '▲' },
  partial: { label: '部分可用', icon: '◐' },
  recovering: { label: '恢复中', icon: '↻' },
  outage: { label: '中断', icon: '■' },
};

const PATH_STATE = {
  closed: { label: '闭合', icon: '●' },
  half_open: { label: '半开', icon: '◐' },
  open: { label: '熔断', icon: '■' },
  idle: { label: '未开始', icon: '·' },
};

const state = {
  scenarioId: 'calm',
  policy: 'guarded',
  profile: 'balanced',
  compare: true,
  mode: 'both',
  playing: false,
  speed: 1,
  tick: 0,
  maxTick: 0,
  runs: {},
  tlGeom: null,
};

const otherPolicy = (p) => (p === 'guarded' ? 'eager' : 'guarded');
const current = () => state.runs[state.policy];
const other = () => state.runs[otherPolicy(state.policy)];
const tickOf = (run, i) => run.ticks[Math.max(0, Math.min(i, run.ticks.length - 1))];

// ---------------------------------------------------------------------------
// Run management
// ---------------------------------------------------------------------------

function rebuild() {
  const base = { scenarioId: state.scenarioId, profile: state.profile };
  state.runs = {
    [state.policy]: E.runAll({ ...base, policy: state.policy }),
    [otherPolicy(state.policy)]: E.runAll({ ...base, policy: otherPolicy(state.policy) }),
  };
  state.maxTick =
    Math.min(state.runs[state.policy].ticks.length, state.runs[otherPolicy(state.policy)].ticks.length) - 1;
  state.tick = Math.max(0, Math.min(state.tick, state.maxTick));
  renderAll();
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------

function buildControls() {
  const tabs = $('#scenarioTabs');
  tabs.innerHTML = '';
  for (const sc of E.SCENARIOS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tab';
    btn.setAttribute('role', 'tab');
    btn.dataset.id = sc.id;
    btn.innerHTML = `${sc.name}<span class="tag">${sc.tag}</span>`;
    btn.addEventListener('click', () => {
      state.scenarioId = sc.id;
      state.tick = 0;
      stop();
      syncTabs();
      rebuild();
    });
    tabs.appendChild(btn);
  }

  const pol = $('#policySel');
  pol.innerHTML = E.POLICY_IDS.map((id) => `<option value="${id}">${E.POLICIES[id].name}</option>`).join('');
  pol.addEventListener('change', () => {
    state.policy = pol.value;
    stop();
    rebuild();
  });

  const prof = $('#profileSel');
  prof.innerHTML = Object.entries(E.PROFILES).map(([id, p]) => `<option value="${id}">${p.name}</option>`).join('');
  prof.addEventListener('change', () => {
    state.profile = prof.value;
    rebuild();
  });

  $('#compareChk').addEventListener('change', (e) => {
    state.compare = e.target.checked;
    renderRoutes();
    renderMatrix();
    drawTimeline();
  });

  for (const btn of document.querySelectorAll('#pathMode button')) {
    btn.addEventListener('click', () => {
      state.mode = btn.dataset.mode;
      document.querySelectorAll('#pathMode button').forEach((b) => b.classList.toggle('on', b === btn));
      renderRoutes();
    });
  }

  $('#playBtn').addEventListener('click', () => (state.playing ? stop() : play()));
  $('#stepBtn').addEventListener('click', () => {
    stop();
    setTick(state.tick + 1);
  });
  $('#speedSel').addEventListener('change', (e) => {
    state.speed = Number(e.target.value);
    if (state.playing) { stop(); play(); }
  });

  const wrap = $('#timelineWrap');
  wrap.addEventListener('click', (ev) => {
    const i = indexFromPointer(ev);
    if (i == null) return;
    stop();
    setTick(i);
  });
  wrap.addEventListener('mousemove', showTimelineTip);
  wrap.addEventListener('mouseleave', hideTimelineTip);

  $('#themeBtn').addEventListener('click', () => {
    const root = document.documentElement;
    root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
    try { localStorage.setItem('relay-theme', root.dataset.theme); } catch { /* private mode */ }
    renderAll();
  });
}

function syncTabs() {
  for (const b of document.querySelectorAll('#scenarioTabs .tab')) {
    b.setAttribute('aria-selected', String(b.dataset.id === state.scenarioId));
  }
  const sc = E.getScenario(state.scenarioId);
  $('#scenarioBlurb').textContent = `${sc.blurb} ${sc.expect}`;
}

let timer = null;
function play() {
  if (state.tick >= state.maxTick) setTick(0); // replay from the top, not after a dead second
  state.playing = true;
  $('#playBtn').textContent = '暂停';
  timer = setInterval(() => {
    if (state.tick >= state.maxTick) { stop(); return; }
    setTick(state.tick + 1);
  }, 900 / state.speed);
}
function stop() {
  state.playing = false;
  $('#playBtn').textContent = '播放';
  if (timer) clearInterval(timer);
  timer = null;
}
function setTick(t) {
  state.tick = Math.max(0, Math.min(state.maxTick, t));
  renderClock();
  renderTimelineCursor();
  renderRoutes();
  renderMatrix();
  renderEvents();
  renderKpis();
  if (state.playing) flashTickTip(state.tick);
}

// ---------------------------------------------------------------------------
// Clock / status strip
// ---------------------------------------------------------------------------

function renderClock() {
  const t = tickOf(current(), state.tick);
  $('#clock').textContent = fmt(t.t / 1000);
  const badge = $('#globalBadge');
  const st = STATUS[t.status] || STATUS.ok;
  badge.className = `badge ${t.status}`;
  badge.innerHTML = `<span class="icon" aria-hidden="true">${st.icon}</span><span class="dot"></span>${st.label}`;

  const out = E.SERVICES.map((svc) => {
    const v = t.servicesView?.[svc.id];
    if (!v) return '';
    const s = STATUS[v.status] || STATUS.ok;
    return `<span class="now-svc">${svc.label} <b>${s.label}</b></span>`;
  }).join(' · ');
  const phys = `出口物理状态：A ${truthLabel(t.truth.A)} · B ${truthLabel(t.truth.B)}`;
  $('#nowSummary').innerHTML = `${out}<br />${phys}`;
}

function truthLabel(x) {
  if (x === 'down') return '<b class="truth-down">不可达</b>';
  if (x === 'slow') return '<b class="truth-slow">有慢包</b>';
  return '正常';
}

function renderKpis() {
  const t = tickOf(current(), state.tick);
  const run = current();
  const upto = run.ticks.slice(0, state.tick + 1);
  const delivered = upto.reduce((s, x) => s + x.delivered, 0);
  const failed = upto.reduce((s, x) => s + x.failed, 0);
  const offered = delivered + failed;
  const shed = upto.reduce((s, x) => s + x.failures.shed, 0);
  const timeouts = upto.reduce((s, x) => s + x.failures.timeout, 0);
  const rate = offered ? delivered / offered : 1;

  const outageTicks = upto.filter((x) => x.outage).length;
  const recoveringTicks = upto.filter((x) => x.status === 'recovering').length;
  const p = E.POLICIES[state.policy];

  $('#kpis').innerHTML = `
    <div class="kpi">
      <div class="k-label">累积送达</div>
      <div class="k-value">${fmt(delivered)}<span class="unit">请求</span></div>
      <div class="k-sub">本情景全程共 ${fmt(run.totals.delivered)}</div>
    </div>
    <div class="kpi">
      <div class="k-label">成功率</div>
      <div class="k-value">${(rate * 100).toFixed(1)}<span class="unit">%</span></div>
      <div class="k-sub">失败 ${fmt(failed)}：超时 ${fmt(timeouts)} · 限流 ${fmt(shed)}${t.failures.noroute ? ` · 无出口 ${fmt(t.failures.noroute)}` : ''}</div>
    </div>
    <div class="kpi">
      <div class="k-label">本秒送达</div>
      <div class="k-value">${fmt(t.delivered)}<span class="unit">req/s</span></div>
      <div class="k-sub">A ${fmt(t.forwarded.A)} · B ${fmt(t.forwarded.B)} · 断流 ${outageTicks} s</div>
    </div>
    <div class="kpi">
      <div class="k-label">恢复策略</div>
      <div class="k-value k-value-sm">${p.name}</div>
      <div class="k-sub">${state.policy === 'guarded' ? `半开只探测，闭合后 ${Math.round(E.DEFAULT_CONFIG.recovery.minShare * 100)}% 起放量` : '半开即全量，冷却更短'} · 恢复中 ${recoveringTicks} s</div>
    </div>`;
  renderDecision();
}

// ---------------------------------------------------------------------------
// The live "just recovered" decision callout.
//
// This is the moment the request is about: the shortest-RTT exit has just come
// back. Pushed at once it buys throughput now but re-burns traffic if the path
// flaps again; ramping protects the fleet but leaves capacity (and thus
// throughput) on the floor. The callout names the tradeoff in the numbers of
// *this* recovery window, for both policies, while the playhead is inside it.
// ---------------------------------------------------------------------------

const RECOVERY_WINDOW_MS = 8000;

function recoveryWindowAt(run, tickIndex) {
  const t = tickOf(run, tickIndex).t;
  // Windows can overlap (blackout: A at 34 s, B at 40 s) — show the newest one,
  // since that is the recovery the user is actually watching.
  let mark = null;
  for (const m of run.recoveryMarks || []) {
    if (t >= m.t && t < m.t + RECOVERY_WINDOW_MS && (!mark || m.t > mark.t)) mark = m;
  }
  if (!mark) return null;
  return { mark, span: recoverySpanFor(run, mark), age: (t - mark.t) / 1000 };
}

function recoverySpanFor(run, mark) {
  const span = { delivered: 0, failed: 0, shed: 0 };
  for (const tick of run.ticks) {
    if (tick.t < mark.t || tick.t >= mark.t + RECOVERY_WINDOW_MS) continue;
    for (const p of Object.values(tick.paths)) {
      span.delivered += p.delivered;
      span.failed += p.failed;
    }
    span.shed += tick.failures.shed || 0;
  }
  return span;
}

function renderDecision() {
  const panel = $('#decisionPanel');
  if (!panel) return;
  const cur = recoveryWindowAt(current(), state.tick);
  if (!cur) { panel.hidden = true; return; }
  const oth = recoveryWindowAt(other(), state.tick) || { span: recoverySpanFor(other(), cur.mark) };
  const exit = cur.mark.exit;
  const fastest = E.EXITS.reduce((a, b) => (a.baseMs <= b.baseMs ? a : b));
  const isFastest = fastest.id === exit;
  const totalMs = E.nominalRps();
  const pct = (a) => (a.delivered + a.failed ? (a.delivered / (a.delivered + a.failed)) * 100 : 100);
  const curName = E.POLICIES[state.policy].name;
  const othName = E.POLICIES[otherPolicy(state.policy)].name;

  panel.hidden = false;
  $('#decisionTitle').textContent = `出口 ${exit} 刚恢复${isFastest ? '（最低延迟路径）' : ''}`;
  $('#decisionClock').textContent = `恢复后 ${cur.age.toFixed(0)} s / ${RECOVERY_WINDOW_MS / 1000} s 窗口`;
  $('#decisionLead').innerHTML = `这一刻的取舍：<b>尽快恢复吞吐</b> 还是 <b>限制失败放大</b>。两个数字都是同一个物理恢复窗口（${(cur.mark.t / 1000)} s 起 ${RECOVERY_WINDOW_MS / 1000} s）内已发生部分的累计，所以可以直接比较。`;

  const cell = (name, span, mine) => {
    const lost = span.delivered + span.failed ? (span.failed / (span.delivered + span.failed)) * 100 : 0;
    return `
      <div class="decision-card${mine ? ' current' : ''}">
        <div class="dc-name">${name}${mine ? '<span class="pol-tag">当前</span>' : ''}</div>
        <div class="dc-row"><span>窗内送达</span><b>${fmt(span.delivered)}</b></div>
        <div class="dc-row"><span>窗内失败</span><b class="${span.failed > 0 ? 'fail' : ''}">${fmt(span.failed)}</b></div>
        <div class="dc-row"><span>损失比例</span><b class="${span.failed > 0 ? 'fail' : ''}">${lost.toFixed(1)}%</b></div>
        <div class="dc-row"><span>因限流丢弃</span><b>${fmt(span.shed)}</b></div>
        <div class="dc-bar"><i style="width:${pct(span).toFixed(1)}%"></i></div>
      </div>`;
  };
  $('#decisionGrid').innerHTML = cell(curName, cur.span, true) + cell(othName, oth.span, false);

  const more = oth.span.delivered - cur.span.delivered;
  const fewer = oth.span.failed - cur.span.failed;
  const bits = [];
  if (more !== 0) bits.push(`${more > 0 ? othName : curName} 多送达 ${Math.abs(more)}（约 ${Math.abs(more / totalMs).toFixed(1)} s 的满载）`);
  if (fewer !== 0) bits.push(`${fewer > 0 ? othName : curName} 多失败 ${Math.abs(fewer)}`);
  const shedDiff = oth.span.shed - cur.span.shed;
  if (shedDiff !== 0) {
    const shedPolicy = shedDiff > 0 ? otherPolicy(state.policy) : state.policy;
    const shedName = shedPolicy === state.policy ? curName : othName;
    const shedWhy = shedPolicy === 'guarded' ? '（放量期压着份额，超出部分只能丢）' : '（抢着吃满触到出口容量）';
    bits.push(`${shedName} 多丢弃 ${Math.abs(shedDiff)}${shedWhy}`);
  }
  const bitsText = bits.length ? `窗口内差异：${bits.join('；')}。` : '两个策略在这个窗口内表现一致。';
  const head = cur.age < RECOVERY_WINDOW_MS / 1000 - 1
    ? `（窗口还剩 ${Math.max(0, RECOVERY_WINDOW_MS / 1000 - Math.ceil(cur.age))} s，数字还会变。）`
    : '';
  $('#decisionHint').textContent = bitsText + head;
}

// ---------------------------------------------------------------------------
// Timeline (SVG): delivered throughput, status band, fault bands, playhead
// ---------------------------------------------------------------------------

function drawTimeline() {
  const host = $('#timelineChart');
  const run = current();
  const otherRun = other();
  const W = Math.max(320, host.clientWidth || 640);
  const H = 196;
  const padL = 40;
  const padR = 14;
  const plotY = 14;
  const plotH = 100;
  const bandY = plotY + plotH + 18;
  const bandH = 16;
  const axisY = bandY + bandH + 20;
  const plotW = W - padL - padR;
  const n = run.ticks.length - 1;

  host.innerHTML = '';
  const svg = svgEl('svg', {
    width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img',
    'aria-label': '每秒送达量、服务状态与故障注入时间轴',
  });
  host.appendChild(svg);

  const x = (i) => padL + (i / Math.max(1, n)) * plotW;
  const nominal = E.nominalRps();
  const maxY = Math.max(nominal * 1.25, ...run.ticks.map((t) => t.forwardedTotal), ...otherRun.ticks.map((t) => t.forwardedTotal), 1);
  const y = (v) => plotY + plotH - (v / maxY) * plotH;
  state.tlGeom = { W, padL, padR, plotW, plotY, plotH, bandY, bandH, n, maxY };

  // horizontal gridlines + y labels
  for (const v of niceTicks(maxY, 3)) {
    const gy = y(v);
    svg.appendChild(svgEl('line', { x1: padL, x2: W - padR, y1: gy, y2: gy, stroke: 'var(--grid)' }));
    const label = svgEl('text', { x: padL - 8, y: gy + 4, 'text-anchor': 'end', fill: 'var(--ink-3)', 'font-size': 10.5 });
    label.textContent = fmt(v);
    svg.appendChild(label);
  }
  const yTitle = svgEl('text', { x: 2, y: plotY - 3, fill: 'var(--ink-3)', 'font-size': 10 });
  yTitle.textContent = 'req/s';
  svg.appendChild(yTitle);

  // fault bands, behind the data
  const sc = E.getScenario(state.scenarioId);
  for (const w of sc.timeline) {
    const x0 = x(w.from);
    const x1 = w.to == null ? x(n) : x(w.to);
    svg.appendChild(svgEl('rect', {
      x: x0, y: plotY, width: Math.max(1, x1 - x0), height: plotH + 18 + bandH,
      fill: w.kind === 'blackhole' ? 'var(--fault-hard)' : 'var(--fault-slow)',
    }));
    const tag = svgEl('text', {
      x: x0 + 4, y: plotY + 11, fill: w.kind === 'blackhole' ? 'var(--critical-ink)' : 'var(--slow-ink)', 'font-size': 10,
    });
    tag.textContent = `${w.exit} ${w.kind === 'blackhole' ? '断线' : '慢包'}`;
    svg.appendChild(tag);
  }

  const lineFor = (r, colorVar, dashed, width) => {
    const d = r.ticks.map((t, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(t.delivered).toFixed(1)}`).join(' ');
    svg.appendChild(svgEl('path', {
      d, fill: 'none', stroke: colorVar, 'stroke-width': width,
      'stroke-linejoin': 'round', 'stroke-linecap': 'round',
      'stroke-dasharray': dashed ? '4 3' : 'none', opacity: dashed ? 0.6 : 1,
    }));
  };
  if (state.compare) lineFor(otherRun, 'var(--ink-3)', true, 1.6);
  lineFor(run, 'var(--series-a)', false, 2);

  // nominal reference
  svg.appendChild(svgEl('line', {
    x1: padL, x2: W - padR, y1: y(nominal), y2: y(nominal),
    stroke: 'var(--axis)', 'stroke-dasharray': '2 4',
  }));
  const nLabel = svgEl('text', { x: W - padR - 2, y: y(nominal) - 4, 'text-anchor': 'end', fill: 'var(--ink-3)', 'font-size': 10 });
  nLabel.textContent = `标称 ${nominal} req/s`;
  svg.appendChild(nLabel);

  // per-tick status band (the +0.5 closes the hairline gap between ticks, but
  // must not push the last tick past the plot edge)
  const bw = plotW / Math.max(1, n);
  for (let i = 0; i <= n; i++) {
    const left = x(i);
    svg.appendChild(svgEl('rect', {
      x: left, y: bandY, width: Math.max(0.5, Math.min(bw + 0.5, padL + plotW - left)), height: bandH,
      fill: statusColor(run.ticks[i].status),
    }));
  }
  const bandLabel = svgEl('text', { x: padL - 8, y: bandY + 12, 'text-anchor': 'end', fill: 'var(--ink-3)', 'font-size': 10.5 });
  bandLabel.textContent = '状态';
  svg.appendChild(bandLabel);

  // recovery markers (physical recovery of an exit)
  for (const m of run.recoveryMarks || []) {
    const i = Math.round(m.t / 1000);
    if (i > n) continue;
    svg.appendChild(svgEl('line', {
      x1: x(i), x2: x(i), y1: plotY, y2: bandY + bandH,
      stroke: 'var(--ink-2)', 'stroke-width': 1, 'stroke-dasharray': '3 3', opacity: 0.5,
    }));
  }

  // x axis
  for (let i = 0; i <= n; i += 10) {
    const tx = svgEl('text', { x: x(i), y: axisY + 4, 'text-anchor': 'middle', fill: 'var(--ink-3)', 'font-size': 10.5 });
    tx.textContent = `${i}s`;
    svg.appendChild(tx);
  }

  // hover affordance + playhead
  svg.appendChild(svgEl('line', {
    id: 'tlHover', x1: 0, x2: 0, y1: plotY, y2: bandY + bandH,
    stroke: 'var(--axis)', 'stroke-dasharray': '2 3', visibility: 'hidden',
  }));
  svg.appendChild(svgEl('line', {
    id: 'tlCursor', x1: x(state.tick), x2: x(state.tick), y1: plotY - 4, y2: bandY + bandH + 2,
    stroke: 'var(--ink)', 'stroke-width': 1.5,
  }));
  svg.appendChild(svgEl('circle', {
    id: 'tlKnob', cx: x(state.tick), cy: y(tickOf(run, state.tick).forwardedTotal), r: 4.5,
    fill: 'var(--series-a)', stroke: 'var(--surface)', 'stroke-width': 2,
  }));

  renderTimelineLegend();
}

function renderTimelineLegend() {
  const otherId = otherPolicy(state.policy);
  $('#timelineLegend').innerHTML = `
    <span class="item"><span class="line-key"></span>${E.POLICIES[state.policy].name} 每秒送达</span>
    ${state.compare ? `<span class="item"><span class="line-key dash" style="border-top-color:var(--ink-3)"></span>${E.POLICIES[otherId].name} 每秒送达</span>` : ''}
    <span class="item"><span class="line-key dash" style="border-top-color:var(--axis)"></span>标称 ${E.nominalRps()} req/s</span>
    <span class="item legend-sep">状态</span>
    ${Object.entries(STATUS).map(([k, v]) => `<span class="item"><span class="swatch" style="background:${statusColor(k)}"></span>${v.label}</span>`).join('')}`;
}

function renderTimelineCursor() {
  const g = state.tlGeom;
  if (!g) return;
  const run = current();
  const x = g.padL + (state.tick / Math.max(1, g.n)) * g.plotW;
  const yv = g.plotY + g.plotH - (tickOf(run, state.tick).forwardedTotal / g.maxY) * g.plotH;
  const c = $('#tlCursor');
  const k = $('#tlKnob');
  if (c) { c.setAttribute('x1', x); c.setAttribute('x2', x); }
  if (k) { k.setAttribute('cx', x); k.setAttribute('cy', yv); }
}

function indexFromPointer(ev) {
  const g = state.tlGeom;
  const host = $('#timelineChart');
  if (!g || !host) return null;
  const rect = host.getBoundingClientRect();
  const px = ev.clientX - rect.left;
  const frac = (px * (g.W / rect.width) - g.padL) / g.plotW;
  return Math.round(Math.max(0, Math.min(1, frac)) * g.n);
}

function showTimelineTip(ev) {
  const g = state.tlGeom;
  const tip = $('#tlTip');
  if (!g || !tip) return;
  const i = indexFromPointer(ev);
  if (i == null) return;
  const run = current();
  const oth = other();
  const t = tickOf(run, i);
  const o = tickOf(oth, i);
  const st = STATUS[t.status] || STATUS.ok;
  tip.hidden = false;
  tip.innerHTML = `
    <div class="tip-head">t = ${i} s <span class="badge ${t.status} badge-sm"><span class="dot"></span>${st.label}</span></div>
    <div class="tip-row"><span class="key key-a"></span>${E.POLICIES[state.policy].name}<b>${fmt(t.delivered)}</b> 送达${t.failed ? `<b class="fail"> · ${fmt(t.failed)} 失败</b>` : ''}</div>
    ${state.compare ? `<div class="tip-row"><span class="key key-muted"></span>${E.POLICIES[otherPolicy(state.policy)].name}<b>${fmt(o.delivered)}</b> 送达${o.failed ? `<b class="fail"> · ${fmt(o.failed)} 失败</b>` : ''}</div>` : ''}
    <div class="tip-sub">物理 A ${truthPlain(t.truth.A)} · B ${truthPlain(t.truth.B)}</div>`;
  const hostRect = $('#timelineChart').getBoundingClientRect();
  const xpx = (g.padL + (i / Math.max(1, g.n)) * g.plotW) * (hostRect.width / g.W);
  tip.style.left = `${Math.max(0, Math.min(hostRect.width - 230, xpx + 12))}px`;
  const hover = $('#tlHover');
  if (hover) {
    const hx = g.padL + (i / Math.max(1, g.n)) * g.plotW;
    hover.setAttribute('x1', hx);
    hover.setAttribute('x2', hx);
    hover.setAttribute('visibility', 'visible');
  }
}

function truthPlain(x) {
  return x === 'down' ? '不可达' : x === 'slow' ? '慢包' : '正常';
}

function hideTimelineTip() {
  const tip = $('#tlTip');
  if (tip) tip.hidden = true;
  const hover = $('#tlHover');
  if (hover) hover.setAttribute('visibility', 'hidden');
}

// Touch/keyboard users get the same detail the hover tooltip gives.
function flashTickTip(i) {
  const g = state.tlGeom;
  const host = $('#timelineChart');
  if (!g || !host) return;
  const rect = host.getBoundingClientRect();
  const fake = { clientX: rect.left + (g.padL + (i / Math.max(1, g.n)) * g.plotW) * (rect.width / g.W) };
  showTimelineTip(fake);
  clearTimeout(flashTickTip.h);
  flashTickTip.h = setTimeout(hideTimelineTip, 2600);
}

function niceTicks(max, count) {
  const raw = max / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw || 1)));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) || 10 * mag;
  const out = [];
  for (let v = step; v <= max + 1e-9; v += step) out.push(Math.round(v));
  return out;
}

function statusColor(s) {
  return {
    ok: 'var(--good)',
    degraded: 'var(--warning)',
    partial: 'var(--serious)',
    recovering: 'var(--series-a)',
    outage: 'var(--critical)',
  }[s] || 'var(--axis)';
}

// ---------------------------------------------------------------------------
// Connection cards: path split + per-path state + routing reason
// ---------------------------------------------------------------------------

function renderRoutes() {
  const run = current();
  const host = $('#routeCards');
  host.innerHTML = '';

  const groups = state.compare && state.mode === 'both'
    ? [
        { run, label: E.POLICIES[state.policy].name, current: true },
        { run: other(), label: E.POLICIES[otherPolicy(state.policy)].name, current: false },
      ]
    : [{ run, label: E.POLICIES[state.policy].name, current: true }];

  for (const g of groups) {
    const label = document.createElement('div');
    label.className = `route-group-label${g.current ? ' current' : ''}`;
    label.innerHTML = `<span class="line-key${g.current ? '' : ' dash'}"></span>${g.label}${g.current ? '<span class="pol-tag">当前</span>' : ''}`;
    host.appendChild(label);
    const t = tickOf(g.run, state.tick);
    for (const conn of E.CONNECTIONS) host.appendChild(routeCard(conn, t));
  }
}

function routeCard(conn, t) {
  const view = t.connView?.[conn.id] || { alternatives: {}, reason: '尚未转发' };
  const alts = view.alternatives || {};
  const started = Object.keys(alts).length > 0;
  const a = alts.A || { share: 0 };
  const b = alts.B || { share: 0 };
  const total = (a.share || 0) + (b.share || 0);
  const rest = Math.max(0, 1 - total);

  const card = document.createElement('article');
  card.className = 'route-card';

  const pill = started ? shareStatus(a, b) : { cls: 'idle', label: '尚未转发', icon: PATH_STATE.idle.icon };
  const head = document.createElement('div');
  head.className = 'route-head';
  head.innerHTML = `<div><div class="route-title">${conn.label}</div>
      <div class="route-meta">${conn.rps} req/s · ${E.getService(conn.service).timeoutMs} ms 超时</div></div>
      <span class="state-pill ${pill.cls}"><span class="pill-icon">${pill.icon}</span>${pill.label}</span>`;
  card.appendChild(head);

  const bar = document.createElement('div');
  bar.className = 'split-bar';
  if (started) {
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', `出口 A ${((a.share || 0) * 100).toFixed(0)}%，出口 B ${((b.share || 0) * 100).toFixed(0)}%，丢弃 ${(rest * 100).toFixed(0)}%`);
    const segA = document.createElement('div');
    segA.className = 'seg a';
    segA.style.flex = `${Math.max(0.001, a.share || 0)}`;
    bar.appendChild(segA);
    if ((b.share || 0) > 0.001) {
      const segB = document.createElement('div');
      segB.className = 'seg b';
      segB.style.flex = `${b.share}`;
      bar.appendChild(segB);
    }
    if (rest > 0.002) {
      const segD = document.createElement('div');
      segD.className = 'seg shed';
      segD.style.flex = `${rest}`;
      bar.appendChild(segD);
    }
  } else {
    bar.style.visibility = 'hidden';
  }
  card.appendChild(bar);

  const rows = document.createElement('div');
  rows.className = 'path-rows';
  for (const [exit, p] of [['A', a], ['B', b]]) {
    const st = started ? pathStatus(p) : { cls: 'idle', label: '—', icon: '·' };
    const row = document.createElement('div');
    row.className = 'path-row';
    row.innerHTML = `
      <span class="path-dot ${exit.toLowerCase()}"></span>
      <span>出口 ${exit} <span class="state-pill ${st.cls}"><span class="pill-icon">${st.icon}</span>${st.label}</span></span>
      <span class="path-est">${p.estMs != null ? `${p.estMs} ms` : '—'}${p.guessed ? ' · 估' : ''}</span>
      <span class="path-share">${((p.share || 0) * 100).toFixed(0)}%</span>`;
    rows.appendChild(row);
  }
  if (rest > 0.002) {
    const row = document.createElement('div');
    row.className = 'path-row';
    row.innerHTML = `<span class="path-dot" style="background:var(--hair)"></span><span>超出可达上限</span><span class="path-est">—</span><span class="path-share">${(rest * 100).toFixed(0)}%</span>`;
    rows.appendChild(row);
  }
  card.appendChild(rows);

  const reason = document.createElement('div');
  reason.className = 'route-reason';
  reason.innerHTML = `<span class="why">为何</span><span>${escapeHtml(view.reason || '')}</span>`;
  card.appendChild(reason);

  // Evidence chips: show the interesting path, not necessarily the leader. A
  // healthy leader with a tripped sibling is exactly the case the reader needs
  // explained, so pick whichever path has more to say.
  const leader = (a.share || 0) >= (b.share || 0) ? 'A' : 'B';
  const NOTABLE = new Set(['trip', 'half', 'ramp', 'slow', 'fail']);
  const pick = ['A', 'B']
    .map((exit) => ({ exit, pv: t.pathsView?.[`${conn.service}:${exit}`], reasons: t.pathsView?.[`${conn.service}:${exit}`]?.reasons || [] }))
    .sort((x, y) => {
      const sx = x.reasons.filter((r) => NOTABLE.has(r.kind)).length;
      const sy = y.reasons.filter((r) => NOTABLE.has(r.kind)).length;
      if (sx !== sy) return sy - sx;
      return x.exit === leader ? -1 : y.exit === leader ? 1 : 0;
    })[0];
  const chips = document.createElement('div');
  chips.className = 'reason-chips';
  for (const r of (pick?.reasons || []).slice(0, 3)) {
    const chip = document.createElement('span');
    chip.className = `chip ${r.kind}`;
    chip.textContent = `${pick.exit} · ${r.text}`;
    chips.appendChild(chip);
  }
  card.appendChild(chips);
  return card;
}

function pathStatus(p) {
  if (!p) return { cls: 'idle', label: '—', icon: '·' };
  if (p.state === 'open') return { cls: 'open', label: '熔断', icon: PATH_STATE.open.icon };
  if (p.state === 'half_open') return { cls: 'half_open', label: '半开探测', icon: PATH_STATE.half_open.icon };
  if (p.cap < 0.999) return { cls: 'ramping', label: `放量 ${Math.round(p.cap * 100)}%`, icon: '↻' };
  if (p.degraded) return { cls: 'degraded', label: '慢包', icon: '▲' };
  return { cls: 'closed', label: '闭合', icon: PATH_STATE.closed.icon };
}

function shareStatus(a, b) {
  const total = (a.share || 0) + (b.share || 0);
  if (total <= 1e-9) return { cls: 'open', label: '无可用出口', icon: '■' };
  if (a.state === 'half_open' || b.state === 'half_open') return { cls: 'half_open', label: '有路径半开探测', icon: '◐' };
  // Only a *closed* path can be "ramping"; an open one is simply out.
  const ramping = [a, b].some((p) => p.state === 'closed' && (p.cap ?? 1) < 0.999);
  if (ramping) return { cls: 'ramping', label: '恢复放量中', icon: '↻' };
  if (a.state === 'open' || b.state === 'open') return { cls: 'degraded', label: '单出口兜底', icon: '▲' };
  return { cls: 'closed', label: '正常转发', icon: '●' };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------------------------------------------------------------------------
// 3 x 2 path matrix
// ---------------------------------------------------------------------------

function renderMatrix() {
  const t = tickOf(current(), state.tick);
  const host = $('#pathMatrix');
  host.innerHTML = '';

  host.appendChild(cellDiv('head', '服务 / 出口'));
  for (const ex of E.EXITS) {
    const h = cellDiv('head');
    h.innerHTML = `<span class="path-dot ${ex.id.toLowerCase()}"></span>出口 ${ex.id} <span class="muted">· ${ex.capacity} req/s 上限</span>`;
    host.appendChild(h);
  }

  for (const svc of E.SERVICES) {
    host.appendChild(cellDiv('rowlabel', svc.label));
    for (const ex of E.EXITS) {
      const p = t.pathsView?.[`${svc.id}:${ex.id}`];
      const cell = document.createElement('div');
      cell.className = 'cell';
      if (!p) { cell.textContent = '—'; host.appendChild(cell); continue; }
      if (p.state === 'open') cell.classList.add('dim');
      const st = pathStatus(p);
      const share = (p.share ?? 0) * 100;
      const cap = Math.round((p.cap ?? 0) * 100);
      cell.innerHTML = `
        <div class="cell-top">
          <span class="cell-share">${share.toFixed(0)}%</span>
          <span class="state-pill ${st.cls}"><span class="pill-icon">${st.icon}</span>${st.label}</span>
        </div>
        <div class="cell-est">估计 ${p.estMs} ms${p.guessed ? '（陈旧）' : ''}${p.failCount ? ` · 失败 ${p.failCount}` : ''}${p.slowShare > 0.15 ? ` · 慢包 ${(p.slowShare * 100).toFixed(0)}%` : ''}</div>
        <div class="mini-bar" title="分配份额 ${share.toFixed(0)}%"><i class="${ex.id.toLowerCase()}" style="width:${Math.min(100, share)}%"></i></div>
        <div class="cell-foot">可达上限 ${cap}% · 探测 ${p.probes}</div>`;
      host.appendChild(cell);
    }
  }
}

function cellDiv(cls, text) {
  const d = document.createElement('div');
  d.className = cls;
  if (text) d.textContent = text;
  return d;
}

// ---------------------------------------------------------------------------
// Comparison: recovery-window accounting, both policies
// ---------------------------------------------------------------------------

function renderCompare() {
  const cur = current();
  const oth = other();
  const aCur = E.analyze(cur);
  const aOth = E.analyze(oth);
  const host = $('#compareCards');
  host.innerHTML = '';

  const card = (label, a, isCurrent) => {
    const el = document.createElement('article');
    el.className = `pol-card${isCurrent ? ' current' : ''}`;
    const span = (a.recoverySpans || []).map((s) => `${s.delivered}/${s.failed}`).join(' · ') || '—';
    el.innerHTML = `
      <h3><span class="swatch-line${isCurrent ? '' : ' dash'}"></span>${label}${isCurrent ? '<span class="pol-tag">当前</span>' : ''}</h3>
      <div class="pol-stats">
        <div class="pol-stat"><span>全程送达</span><b>${fmt(a.delivered)}</b></div>
        <div class="pol-stat"><span>全程失败</span><b>${fmt(a.failed)}</b></div>
        <div class="pol-stat"><span>成功率</span><b>${(100 - a.failureRate * 100).toFixed(1)}%</b></div>
        <div class="pol-stat"><span>恢复窗失败</span><b>${fmt(a.recoverySpanFailed)}</b></div>
        <div class="pol-stat"><span>恢复窗送达</span><b>${fmt(a.recoverySpanDelivered)}</b></div>
        <div class="pol-stat"><span>恢满用时</span><b>${a.timeToFull == null ? '—' : `${a.timeToFull} s`}</b></div>
      </div>
      <div class="pol-spans">各恢复窗 送达/失败：${span}</div>`;
    return el;
  };
  host.appendChild(card(E.POLICIES[state.policy].name, aCur, true));
  host.appendChild(card(E.POLICIES[otherPolicy(state.policy)].name, aOth, false));

  const chart = $('#compareChart');
  chart.innerHTML = '';
  const marks = cur.recoveryMarks || [];
  if (!marks.length) {
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = '这个情景没有出口恢复，两种策略结果相同。切到“单出口断线 / 双出口不可用 / 恢复抖动”看恢复阶段的差别。';
    chart.appendChild(hint);
  } else {
    chart.appendChild(compareBars(marks, [
      { run: cur, label: E.POLICIES[state.policy].name, current: true },
      { run: oth, label: E.POLICIES[otherPolicy(state.policy)].name, current: false },
    ]));
  }

  $('#compareTable').innerHTML = `
    <table>
      <thead><tr><th>恢复窗</th><th class="num">送达 当前</th><th class="num">失败 当前</th><th class="num">送达 另一</th><th class="num">失败 另一</th></tr></thead>
      <tbody>
        ${(aCur.recoverySpans || []).map((s, i) => {
          const o = (aOth.recoverySpans || [])[i] || { delivered: 0, failed: 0 };
          return `<tr><td>${s.t / 1000} s 起 8 s</td><td class="num">${s.delivered}</td><td class="num">${s.failed}</td><td class="num">${o.delivered}</td><td class="num">${o.failed}</td></tr>`;
        }).join('')}
        <tr><td><b>恢复窗合计</b></td><td class="num"><b>${aCur.recoverySpanDelivered}</b></td><td class="num"><b>${aCur.recoverySpanFailed}</b></td><td class="num"><b>${aOth.recoverySpanDelivered}</b></td><td class="num"><b>${aOth.recoverySpanFailed}</b></td></tr>
        <tr><td>全程</td><td class="num">${aCur.delivered}</td><td class="num">${aCur.failed}</td><td class="num">${aOth.delivered}</td><td class="num">${aOth.failed}</td></tr>
      </tbody>
    </table>`;
}

function compareBars(marks, series) {
  const host = $('#compareChart');
  const W = Math.max(320, host.clientWidth || 640);
  const H = 168;
  const padL = 36, padR = 10, padT = 18, padB = 42;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const svg = svgEl('svg', {
    width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img',
    'aria-label': '每次出口恢复后 8 秒窗口内两种策略的送达与失败',
  });

  const spans = series.map((s) => E.analyze(s.run).recoverySpans || []);
  const max = Math.max(1, ...spans.flat().map((x) => x.delivered + x.failed));
  const groupW = plotW / marks.length;
  const barW = Math.max(14, Math.min(30, groupW / 5));

  for (const v of niceTicks(max, 2)) {
    const gy = padT + plotH - (v / max) * plotH;
    svg.appendChild(svgEl('line', { x1: padL, x2: W - padR, y1: gy, y2: gy, stroke: 'var(--grid)' }));
    const t = svgEl('text', { x: padL - 8, y: gy + 4, 'text-anchor': 'end', fill: 'var(--ink-3)', 'font-size': 10.5 });
    t.textContent = fmt(v);
    svg.appendChild(t);
  }

  const base = padT + plotH;
  marks.forEach((m, gi) => {
    const gx = padL + gi * groupW;
    series.forEach((s, si) => {
      const sp = spans[si][gi] || { delivered: 0, failed: 0 };
      const bx = gx + groupW / 2 + (si - (series.length - 1) / 2) * (barW + 6) - barW / 2;
      const dh = (sp.delivered / max) * plotH;
      const fh = (sp.failed / max) * plotH;
      const delFill = s.current ? 'var(--series-a)' : 'var(--ink-3)';
      if (dh > 0) {
        const r = svgEl('rect', {
          x: bx, y: base - dh, width: barW, height: Math.max(1, dh - 2), rx: 2,
          fill: delFill, opacity: s.current ? 1 : 0.65,
        });
        const title = svgEl('title');
        title.textContent = `${s.label} · ${m.t / 1000}s 窗：送达 ${sp.delivered}，失败 ${sp.failed}`;
        r.appendChild(title);
        svg.appendChild(r);
      }
      if (fh > 0) {
        const r = svgEl('rect', {
          x: bx, y: base - dh - fh, width: barW, height: Math.max(1, fh - 2), rx: 2,
          fill: 'var(--critical)', opacity: s.current ? 0.9 : 0.5,
        });
        const title = svgEl('title');
        title.textContent = `${s.label} · ${m.t / 1000}s 窗：失败 ${sp.failed}`;
        r.appendChild(title);
        svg.appendChild(r);
        const lbl = svgEl('text', {
          x: bx + barW / 2, y: base - dh - fh - 4, 'text-anchor': 'middle',
          fill: 'var(--critical-ink)', 'font-size': 9.5,
        });
        lbl.textContent = `${sp.failed}`;
        svg.appendChild(lbl);
      }
    });
    const label = svgEl('text', { x: gx + groupW / 2, y: base + 15, 'text-anchor': 'middle', fill: 'var(--ink-2)', 'font-size': 11 });
    label.textContent = `${m.t / 1000} s 恢复`;
    svg.appendChild(label);
    const sub = svgEl('text', { x: gx + groupW / 2, y: base + 28, 'text-anchor': 'middle', fill: 'var(--ink-3)', 'font-size': 10 });
    sub.textContent = `出口 ${m.exit}`;
    svg.appendChild(sub);
  });

  svg.appendChild(svgEl('line', { x1: padL, x2: W - padR, y1: base, y2: base, stroke: 'var(--axis)' }));

  const wrap = document.createElement('div');
  wrap.appendChild(svg);
  const legend = document.createElement('div');
  legend.className = 'legend';
  legend.innerHTML = `
    <span class="item"><span class="swatch" style="background:var(--series-a)"></span>${E.POLICIES[state.policy].name} 送达</span>
    <span class="item"><span class="swatch" style="background:var(--ink-3);opacity:.65"></span>${E.POLICIES[otherPolicy(state.policy)].name} 送达</span>
    <span class="item"><span class="swatch" style="background:var(--critical)"></span>窗内失败</span>
    <span class="item legend-sep">柱下部为送达、上部为失败</span>`;
  wrap.appendChild(legend);
  return wrap;
}

// ---------------------------------------------------------------------------
// Events & per-connection reasons
// ---------------------------------------------------------------------------

function renderEvents() {
  const run = current();
  const now = tickOf(run, state.tick).t;
  const list = $('#eventList');
  const log = run.log.filter((l) => l.t <= now).slice(-40).reverse();
  list.innerHTML = log.length
    ? log.map((l) => `<li><span class="t">${(l.t / 1000).toFixed(1)}s</span><span class="what">${escapeHtml(shortKey(l.key))} <b class="to-${l.to}">${stateLabel(l.to)}</b> · ${escapeHtml(l.reason)}</span></li>`).join('')
    : `<li><span class="t">—</span><span class="what">尚无状态转换。</span></li>`;

  const t = tickOf(run, state.tick);
  const host = $('#reasonList');
  host.innerHTML = '';
  for (const conn of E.CONNECTIONS) {
    const v = t.connView?.[conn.id];
    if (!v) continue;
    const row = document.createElement('li');
    const leader = v.exit ? `出口 ${v.exit}` : '无出口';
    row.innerHTML = `<span class="who">${conn.label} → ${leader}</span><div class="txt">${escapeHtml(v.reason)}</div>`;
    host.appendChild(row);
  }
}

function shortKey(key) {
  const [svc, exit] = key.split(':');
  return `${E.getService(svc).label} · 出口 ${exit}`;
}
function stateLabel(s) {
  return PATH_STATE[s]?.label || s;
}

// ---------------------------------------------------------------------------
// Method panel
// ---------------------------------------------------------------------------

function renderMethod() {
  const g = E.POLICIES.guarded;
  const rec = E.DEFAULT_CONFIG.recovery;
  $('#methodGrid').innerHTML = `
    <article>
      <h3>选路信号</h3>
      <ul>
        <li>每条 (服务, 出口) 路径各自维护延迟估计、失败窗口与熔断器；服务超时互不相同。</li>
        <li>延迟用双时间常数 EWMA：快线反映“最近一次体验”，慢趋势加少量慢包罚分后用于选路。</li>
        <li>得分 = 延迟项 + 近期失败率 + 出口负载 + 样本陈旧罚分；选路偏好切换权重。</li>
        <li>先由软最大化给出偏好份额，再按“可达上限”注水；超出上限的部分直接丢弃，不改派。</li>
      </ul>
    </article>
    <article>
      <h3>三种状态分开处理</h3>
      <ul>
        <li><b>偶发慢包</b>：样本变慢但仍成功 → 估计上升、份额下降；熔断器不跳闸，只做“降权”。</li>
        <li><b>连续断线</b>：窗口内失败达阈值 → 熔断 → 冷却 → 只放探测的半开。</li>
        <li><b>双出口不可用</b>：所有路径熔断，服务进入无出口；探测失败只计探测，不污染用户计数。</li>
      </ul>
    </article>
    <article>
      <h3>恢复与逐步放量</h3>
      <ul>
        <li>${g.name}：半开只放探测，连续 ${g.minProbes} 次成功才闭合；闭合后先停在 ${Math.round(rec.minShare * 100)}% 观察 ${rec.dwellMs / 1000} s，再在 ${rec.rampMs / 1000} s 内线性放开。</li>
        <li>${E.POLICIES.eager.name}：半开即接用户流量，冷却更短。恢复吞吐更快，但抖动路径会把刚恢复的流量再次打成失败。</li>
        <li>唯一可用出口不套观察期，避免“保护”本身造成中断。</li>
      </ul>
    </article>
    <article>
      <h3>怎么读这页</h3>
      <ul>
        <li>时间轴：实线是当前策略每秒送达，灰虚线是另一策略；底部色带是服务状态；阴影是物理故障区间。</li>
        <li>“恢复取舍”提示：把播放头停在任一物理恢复后的 8 s 内，它会用同一窗口对比两种策略。</li>
        <li>连接卡片：“为何”给的是该连接此刻的选路理由，小标签是主导路径的健康证据。</li>
        <li>对比面板只看每次物理恢复后的 8 s 窗口——那里才看得清“尽快吃满吞吐”与“别放大失败”的取舍。</li>
        <li>同一（情景、策略、偏好、种子）必得同一结果：模拟是确定性的。</li>
      </ul>
    </article>`;
}

// ---------------------------------------------------------------------------

function renderAll() {
  syncTabs();
  drawTimeline();
  renderClock();
  renderKpis();
  renderRoutes();
  renderMatrix();
  renderCompare();
  renderEvents();
}

function boot() {
  try {
    const saved = localStorage.getItem('relay-theme');
    if (saved) document.documentElement.dataset.theme = saved;
    else if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) document.documentElement.dataset.theme = 'dark';
  } catch { /* private mode */ }
  buildControls();
  renderMethod();
  $('#policySel').value = state.policy;
  $('#profileSel').value = state.profile;
  $('#compareChk').checked = state.compare;
  rebuild();

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      drawTimeline();
      renderCompare();
    }, 120);
  });

  document.addEventListener('keydown', (e) => {
    if (e.target.matches?.('input, select, textarea, button, a')) return;
    if (e.code === 'Space') { e.preventDefault(); if (state.playing) stop(); else play(); }
    if (e.code === 'ArrowRight') { stop(); setTick(state.tick + 1); }
    if (e.code === 'ArrowLeft') { stop(); setTick(state.tick - 1); }
  });
}

boot();
