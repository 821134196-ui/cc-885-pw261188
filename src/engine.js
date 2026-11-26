// Multi-egress forwarding simulator.
//
// A run is fully deterministic and side-effect free: (scenario, policy,
// profile, seed) describes it completely. The UI pre-computes whole runs and
// plays them back; the tests drive the same API directly.
//
// Model
//   * 3 services, 2 egress exits, 2 client connections per service.
//   * Every (service, exit) pair is an independent egress *path*: its own
//     latency estimate, failure window, circuit breaker and recovery ramp.
//   * User requests are routed by a score-based softmax allocation subject to a
//     per-path cap (recovery ramp / half-open allowance) and an egress capacity.
//   * Health probes are out-of-band: they never count as user traffic, never
//     consume capacity, and never appear in connection failure counters. They
//     exist so an idle path stays measurable and so a cooled-down breaker can
//     test the water.
//
// Time is modelled in 1 s ticks. Requests forwarded during tick t resolve
// (deliver or time out) when their deadline is reached.

import { DEFAULT_CONFIG, EXITS, PROFILES, SCENARIOS, SERVICES } from './scenarios.js';
import { hash01 } from './rng.js';

export const TICK_MS = 1000;
export const EXIT_IDS = EXITS.map((e) => e.id);
export const SVC_IDS = SERVICES.map((s) => s.id);
const EXIT_IX = Object.fromEntries(EXIT_IDS.map((id, i) => [id, i]));
const SVC_IX = Object.fromEntries(SVC_IDS.map((id, i) => [id, i]));

export const CONNECTIONS = SERVICES.flatMap((svc) =>
  [0, 1].map((i) => ({
    id: `${svc.id}-${i + 1}`,
    service: svc.id,
    label: `${svc.label} · 连接 ${i + 1}`,
    rps: svc.rps / 2,
    index: i,
  })),
);

const POLICIES = {
  // Same trip threshold for a fair comparison; they differ in what happens
  // after the cooldown. `halfOpenUserShare` is the share of *user* traffic a
  // half-open path may carry; probes are always admitted out of band.
  guarded: {
    id: 'guarded', name: '渐进放量', minProbes: 2, tripAfter: 2,
    cooldownScale: 1, backoff: 1.5, ramp: true, halfOpenUserShare: 0,
  },
  eager: {
    id: 'eager', name: '立即全量', minProbes: 1, tripAfter: 2,
    cooldownScale: 0.7, backoff: 1, ramp: false, halfOpenUserShare: 1,
  },
};

export const POLICY_IDS = Object.keys(POLICIES);
export const policyMeta = (id) => POLICIES[id] || POLICIES.guarded;

function deepMerge(base, extra) {
  if (!extra) return structuredClone(base);
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(extra)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof out[k] === 'object') {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export const getScenario = (id) => SCENARIOS.find((s) => s.id === id) || SCENARIOS[0];
export const getService = (id) => SERVICES.find((s) => s.id === id);
export const getExit = (id) => EXITS.find((e) => e.id === id);

export function exitCapacity(state, exitId) {
  return getExit(exitId).capacity ?? state.config.load.capacity;
}

function windowsFor(scenario) {
  return scenario.timeline.map((w) => ({
    ...w,
    fromMs: w.from * 1000,
    toMs: w.to == null ? Infinity : w.to * 1000,
  }));
}

// Ground truth for fault injection. `service` scopes a fault to one service's
// path on that exit; omitted means the whole egress. Blackhole wins over slow.
export function truthAt(windows, exitId, tMs, service) {
  let blackhole = false;
  let slow = null;
  for (const w of windows) {
    if (w.exit !== exitId) continue;
    if (w.service && w.service !== service) continue;
    if (tMs < w.fromMs || tMs >= w.toMs) continue;
    if (w.kind === 'blackhole') blackhole = true;
    else if (w.kind === 'slowSpike') slow = w.params;
  }
  return { blackhole, slow };
}

export const truthAtTime = (scenario, exitId, seconds, service) =>
  truthAt(windowsFor(scenario), exitId, seconds * 1000, service);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

function makePath(service, exit) {
  return {
    key: `${service}:${exit}`,
    service,
    exit,
    state: 'closed', // closed | open | half_open
    cap: 1,
    pref: 0,
    share: 0,
    coolsUntil: 0,
    probesOk: 0,
    probesNeeded: 0,
    lastProbeAt: -1e9,
    trips: 0,
    closedAt: -Infinity,
    openedAt: -Infinity,
    countedFails: 0,
    samples: [], // short raw window for charts
    ewma: null,
    trend: null,
    ewmaAt: null,
    ewmaSlow: 0,
    sampleCount: 0,
    fails: [], // { at, cat, probe }
    est: null,
    sampleAge: null,
    guessed: true,
    failCount: 0,
    failRate: 0,
    slowShare: 0,
    degraded: false,
    score: 0,
    sticky: false,
    reasons: [],
    lastFailCat: null,
    stats: {
      forwarded: 0, delivered: 0, failed: 0, probes: 0, probeFails: 0, probeOk: 0,
      amplified: 0, earlyFailures: 0,
    },
  };
}

function makeConnection(meta) {
  return {
    id: meta.id,
    service: meta.service,
    label: meta.label,
    rps: meta.rps,
    credit: 0,
    byExit: Object.fromEntries(EXIT_IDS.map((e) => [e, { forward: 0, delivered: 0, failed: 0 }])),
    forwarded: 0,
    delivered: 0,
    failed: 0,
    exit: null,
    reason: '尚未转发',
    alloc: Object.fromEntries(EXIT_IDS.map((e) => [e, 0.5])),
    waterfilled: false,
    sticky: false,
  };
}

function emptyTick(t, index) {
  const paths = {};
  for (const svc of SVC_IDS) {
    for (const e of EXIT_IDS) {
      paths[`${svc}:${e}`] = {
        forwarded: 0, delivered: 0, failed: 0, probes: 0, probeFails: 0, latSum: 0, latN: 0,
      };
    }
  }
  const services = {};
  for (const svc of SVC_IDS) {
    services[svc] = { forwarded: 0, delivered: 0, failed: 0 };
  }
  const conns = {};
  for (const c of CONNECTIONS) conns[c.id] = { forwarded: 0, delivered: 0, failed: 0 };
  return {
    t,
    index,
    forwarded: { A: 0, B: 0 },
    forwardedTotal: 0,
    delivered: 0,
    failed: 0,
    failures: { timeout: 0, noroute: 0, shed: 0 },
    probeFails: 0,
    paths,
    services,
    conns,
    load: { A: 0, B: 0 },
    status: 'ok',
    truth: { A: 'ok', B: 'ok' },
    outage: false,
  };
}

function initialState(scenario, cfg, policy) {
  const paths = {};
  for (const svc of SERVICES) {
    for (const exit of EXITS) paths[`${svc.id}:${exit.id}`] = makePath(svc.id, exit.id);
  }
  return {
    t: 0,
    tick: 0,
    seed: cfg.seed,
    config: cfg,
    policy,
    profile: PROFILES[cfg.profile] || PROFILES.balanced,
    scenario,
    windows: windowsFor(scenario),
    paths,
    admitted: Object.fromEntries(EXIT_IDS.map((e) => [e, 0])),
    loadFrac: Object.fromEntries(EXIT_IDS.map((e) => [e, 0])),
    connections: Object.fromEntries(CONNECTIONS.map((c) => [c.id, makeConnection(c)])),
    events: [],
    log: [],
    tickStats: [],
    delivered: 0,
    failed: 0,
    failuresByCategory: { timeout: 0, noroute: 0, shed: 0 },
    probeFailures: 0,
    noRouteTicks: 0,

    reqSeq: 0,
    rollSeq: 0,
    decisions: [],
  };
}

// ---------------------------------------------------------------------------
// Estimation & scoring
// ---------------------------------------------------------------------------

export function estimatePath(p, t, cfg) {
  const { windowMs, guessedLatencyMs } = cfg.estimate;
  if (p.ewma == null) {
    return { ms: guessedLatencyMs, trend: guessedLatencyMs, guessed: true, sampleAge: null, slowShare: 0, n: 0 };
  }
  const stale = t - p.ewmaAt > windowMs;
  // `ms` is what the last requests actually felt (fast EWMA, used for display).
  // `trend` is the slow EWMA and is the only latency input to routing: chasing
  // the fast line would make the router flip on one or two slow packets, and a
  // router that flips is a router that flushes the whole path on every hiccup.
  const pad = stale ? cfg.estimate.guessedExtraMs : Math.max(0, t - p.ewmaAt) / 1000 * 6;
  return {
    ms: p.ewma + pad,
    trend: p.trend + pad,
    guessed: stale,
    sampleAge: Math.max(0, t - p.ewmaAt) / 1000,
    slowShare: p.ewmaSlow,
    n: p.sampleCount,
  };
}

export function failRateOf(p, t, cfg) {
  const cutoff = t - cfg.breaker.windowMs;
  let fails = 0;
  for (let i = p.fails.length - 1; i >= 0; i--) {
    if (p.fails[i].at < cutoff) break;
    fails++;
  }
  let ok = 0;
  for (let i = p.samples.length - 1; i >= 0; i--) {
    if (p.samples[i].at < cutoff) break;
    ok++;
  }
  return { fails, rate: fails / Math.max(1, ok + fails) };
}

function scorePaths(state, t) {
  const cfg = state.config;
  const prof = state.profile;

  for (const p of Object.values(state.paths)) {
    const est = estimatePath(p, t, cfg);
    const { fails, rate } = failRateOf(p, t, cfg);
    p.est = est;
    p.sampleAge = est.sampleAge;
    p.guessed = est.guessed;
    p.failRate = rate;
    p.failCount = fails;
    p.slowShare = est.slowShare;
    p.degraded = rate < 0.2 && est.n >= 8 && est.slowShare >= 0.22;

    let score =
      prof.latencyW * (est.trend / 100) * 1.6 +
      prof.failW * Math.min(1, rate * 3) * 1.2 +
      prof.loadW * Math.pow(state.loadFrac[p.exit], 2) * 1.4 +
      (est.guessed ? prof.guessedW * 1.1 : 0);
    if (p.state === 'half_open') score += 1.1;
    p.score = score;
  }

  for (const svc of SVC_IDS) {
    const ps = EXIT_IDS.map((e) => state.paths[`${svc}:${e}`]);
    const usable = ps.filter((p) => p.state !== 'open');
    if (!usable.length) {
      for (const p of ps) {
        p.weight = 0;
        p.pref = 0;
      }
      continue;
    }
    const minScore = Math.min(...usable.map((p) => p.score));
    for (const p of ps) {
      p.weight = p.state === 'open' ? 0 : Math.exp(-cfg.sharpness * (p.score - minScore));
    }
    const total = ps.reduce((s, p) => s + p.weight, 0);
    for (const p of ps) p.pref = total > 0 ? p.weight / total : 0;
  }
}

// Per-connection allocation: a softmax preference over the exits, with an
// incumbent bonus that keeps a connection on its current exit unless another is
// meaningfully better, then water-filled under the per-path caps. Each
// connection's share is a share of *its own* offered load; because the two
// connections of a service carry the same rps, their aggregate respects the
// same path caps. When every path is capped the leftover is shed, not moved.
//
// The preference is damped against the previous tick's: a three-request sample
// is noisy, and an undamped softmax turns that noise into a full re-deal every
// second. Damping the *preference* (not the final share) keeps the water-fill
// and cap invariants intact.
export function computeAlloc(state, service, incumbent, conn) {
  const cfg = state.config;
  const ps = EXIT_IDS.map((e) => state.paths[`${service}:${e}`]);
  const usable = ps.filter((p) => p.state !== 'open' && p.pref > 1e-9);
  const out = Object.fromEntries(EXIT_IDS.map((e) => [e, 0]));
  if (!usable.length) {
    if (conn) conn.prevPref = null;
    return { alloc: out, waterfilled: false, sticky: false };
  }
  const minScore = Math.min(...usable.map((p) => p.score));
  const weight = new Map();
  for (const p of usable) weight.set(p, Math.exp(-cfg.sharpness * (p.score - minScore)));
  const best = Math.max(...weight.values());

  let sticky = false;
  if (incumbent) {
    const inc = state.paths[`${service}:${incumbent}`];
    if (
      inc &&
      inc.state !== 'open' &&
      inc.pref > 1e-9 &&
      inc.score - minScore <= cfg.stickyMargin &&
      weight.get(inc) != null
    ) {
      // Recognised as "no reason to move": lift the incumbent to the best.
      sticky = inc.score > minScore + 1e-9;
      weight.set(inc, best);
    }
  }

  // Normalise, then damp toward last tick's preference for this connection.
  const wsum = usable.reduce((s, p) => s + weight.get(p), 0) || 1;
  const prev = conn?.prevPref || null;
  const prevSum = prev ? usable.reduce((s, p) => s + (prev[p.exit] ?? 0), 0) : 0;
  const damp = cfg.allocDamping ?? 0.45;
  for (const p of usable) {
    let w = weight.get(p) / wsum;
    if (prev && prevSum > 1e-9) w = damp * ((prev[p.exit] ?? 0) / prevSum) + (1 - damp) * w;
    weight.set(p, w);
  }
  if (conn) conn.prevPref = Object.fromEntries(usable.map((p) => [p.exit, weight.get(p)]));

  // Water-fill under caps.
  let remaining = 1;
  let active = usable.filter((p) => p.cap > 1e-9);
  let guard = 0;
  while (active.length && remaining > 1e-9 && guard++ < 8) {
    const activeSum = active.reduce((s, p) => s + weight.get(p), 0);
    if (activeSum <= 0) break;
    const over = active.filter((p) => (remaining * weight.get(p)) / activeSum >= p.cap - out[p.exit] - 1e-9);
    if (!over.length) {
      for (const p of active) out[p.exit] += (remaining * weight.get(p)) / activeSum;
      remaining = 0;
      break;
    }
    for (const p of over) {
      remaining -= Math.max(0, p.cap - out[p.exit]);
      out[p.exit] = p.cap;
    }
    active = active.filter((p) => !over.includes(p));
  }
  for (const e of EXIT_IDS) {
    out[e] = Math.max(0, Math.min(state.paths[`${service}:${e}`].cap, out[e]));
    if (out[e] < 1e-6) out[e] = 0;
  }
  return { alloc: out, waterfilled: remaining > 1e-6, sticky };
}

function allocateConnections(state) {
  for (const conn of Object.values(state.connections)) {
    const r = computeAlloc(state, conn.service, conn.exit, conn);
    conn.alloc = r.alloc;
    conn.waterfilled = r.waterfilled;
    conn.sticky = r.sticky;
  }
  // Aggregate path shares (connections carry equal rps), used by status views.
  for (const svc of SVC_IDS) {
    const conns = Object.values(state.connections).filter((c) => c.service === svc);
    const total = conns.reduce((s, c) => s + c.rps, 0) || 1;
    for (const e of EXIT_IDS) {
      const p = state.paths[`${svc}:${e}`];
      p.share = conns.reduce((s, c) => s + c.alloc[e] * c.rps, 0) / total;
    }
  }
}

// ---------------------------------------------------------------------------
// Breaker data feed & recovery
// ---------------------------------------------------------------------------

// Two time constants on purpose: the fast EWMA is what the UI reports (it is
// what a request just experienced), the slow one is what routing acts on. A
// router that chases every slow packet produces flapping; one that ignores them
// never avoids a degrading path. The split makes that explicit.
const EWMA_FAST_MS = 2200;
const EWMA_SLOW_MS = 9000;

function addSample(p, t, ms, probe, cfg, fastOnly = false) {
  const dt = p.ewmaAt == null ? EWMA_FAST_MS : Math.max(1, t - p.ewmaAt);
  const af = 1 - Math.exp(-dt / EWMA_FAST_MS);
  p.ewma = p.ewma == null ? ms : p.ewma + (ms - p.ewma) * af;
  const as = 1 - Math.exp(-dt / EWMA_SLOW_MS);
  p.trend = p.trend == null ? ms : p.trend + (ms - p.trend) * as;
  const slow = ms > cfg.slow.floorMs ? 1 : 0;
  p.ewmaSlow = p.ewmaSlow == null ? slow : p.ewmaSlow + (slow - p.ewmaSlow) * as;
  p.ewmaAt = t;
  p.sampleCount = (p.sampleCount || 0) + 1;
  // Keep a short raw window for latency charts.
  p.samples.push({ at: t, ms, probe });
  if (p.samples.length > 60) p.samples.splice(0, 20);
  void fastOnly;
}

function addFail(state, p, t, cat, probe) {
  p.fails.push({ at: t, cat, probe });
  p.lastFailCat = cat;
  if (p.fails.length > 200) p.fails.splice(0, 80);
  if (probe) {
    state.probeFailures++;
    p.stats.probeFails++;
  }
}

function setState(state, p, next, t, reason) {
  const from = p.state;
  if (from === next) return;
  p.state = next;
  if (next === 'open') {
    p.openedAt = t;
    p.probesOk = 0;
  } else if (next === 'half_open') {
    p.probesOk = 0;
    p.lastProbeAt = -1e9;
  } else if (next === 'closed') {
    p.closedAt = t;
    p.probesOk = 0;
    state.decisions.push({ t, path: p.key, exit: p.exit, kind: 'closed', policy: state.policy });
  }
  state.log.push({ t, key: p.key, exit: p.exit, from, to: next, reason });
  if (state.log.length > 800) state.log.splice(0, 300);
}

function tripBreaker(state, p, t, cause) {
  if (p.state === 'open') return;
  if (p.state === 'closed' && p.closedAt > -Infinity && t - p.closedAt > state.config.breaker.resetAfterMs) {
    p.trips = 0; // a path that stayed healthy resets its escalation
  }
  const cfg = state.config;
  const pol = POLICIES[state.policy];
  const cutoff = t - cfg.breaker.windowMs;
  const fails = p.fails.filter((f) => f.at >= cutoff).length;
  const need = p.state === 'half_open' ? 1 : pol.tripAfter;
  if (fails < need) return;

  p.trips += 1;
  // Escalating cooldowns are about protecting a *shaky* path from hammering.
  // When every path for the service is already open there is nothing left to
  // protect, and a longer cool-down only lengthens the outage - a failed probe
  // costs no user traffic. In that case guarded falls back to the base cooldown.
  const siblings = EXIT_IDS.map((e) => state.paths[`${p.service}:${e}`]);
  const allDown = siblings.every((x) => x === p || x.state === 'open');
  const backoff = allDown ? 1 : Math.min(pol.backoff ** (p.trips - 1), 2.2);
  const cool = Math.round(Math.min(cfg.breaker.cooldownMs * pol.cooldownScale * backoff, cfg.breaker.maxCooldownMs));
  p.coolsUntil = t + cool;
  setState(state, p, 'open', t, `${cause} ${fails} 次，冷却 ${(cool / 1000).toFixed(1)} s`);
}

function capFor(state, p, t, cfg, policy) {
  if (p.state === 'open') return 0;
  const pol = POLICIES[policy];
  if (p.state === 'half_open') return pol.halfOpenUserShare;
  if (!pol.ramp || p.closedAt === -Infinity) return 1;
  const elapsed = t - p.closedAt;
  const { rampMs, dwellMs } = cfg.recovery;
  const st = state;
  // Dwell at the minimum share first: a freshly closed path is the most likely
  // to be lying about its health, so it must prove itself before it wins traffic.
  // A sole survivor has nothing to be protected from, so it starts higher -
  // otherwise the guard itself becomes the outage.
  const soleSurvivor = !EXIT_IDS.some(
    (e) => e !== p.exit && st.paths[`${p.service}:${e}`].state === 'closed',
  );
  const minShare = soleSurvivor ? cfg.recovery.soleMinShare : cfg.recovery.minShare;
  const dwell = soleSurvivor ? 1000 : dwellMs;
  if (elapsed < dwell) return minShare;
  const rising = elapsed - dwell;
  if (rising >= rampMs) return 1;
  return minShare + (1 - minShare) * (rising / rampMs);
}

function breakerTick(state, t) {
  const cfg = state.config;
  for (const p of Object.values(state.paths)) {
    if (p.state === 'open' && t >= p.coolsUntil) {
      setState(state, p, 'half_open', t, '冷却结束，仅放行探测');
    }
    p.probesNeeded = p.state === 'half_open' ? POLICIES[state.policy].minProbes : 0;
    p.cap = capFor(state, p, t, cfg, state.policy);
  }
}

// ---------------------------------------------------------------------------
// Forwarding
// ---------------------------------------------------------------------------

function schedule(state, at, kind, payload) {
  state.events.push({ at, kind, ...payload });
}

function noteForward(state, ts, path, conn, probe) {
  path.stats.forwarded++;
  ts.paths[path.key].forwarded++;
  if (!probe) {
    ts.forwarded[path.exit]++;
    ts.forwardedTotal++;
    ts.services[path.service].forwarded++;
    conn.forwarded++;
    conn.byExit[path.exit].forward++;
    ts.conns[conn.id].forwarded++;
  }
}

// Compute the wire outcome and schedule delivery or timeout.
function handOff(state, ts, { path, conn, at, probe }) {
  const cfg = state.config;
  const service = getService(path.service);
  const exit = getExit(path.exit);
  const reqId = ++state.reqSeq;
  const truth = truthAt(state.windows, path.exit, at, path.service);

  const jitter =
    cfg.noise.baseMs + (hash01(state.seed, reqId, 3, 1) - 0.5) * 2 * cfg.noise.spreadMs;
  let tripMs = exit.baseMs + service.offset[path.exit] + jitter;
  if (truth.slow) {
    if (hash01(state.seed, reqId, 5, 2) < truth.slow.p) {
      tripMs += truth.slow.extraMs + (hash01(state.seed, reqId, 6, 3) - 0.5) * 2 * truth.slow.spreadMs;
    }
  }
  // NB: no load/queueing term here. Latency samples feed the estimate, the
  // estimate feeds allocation, and allocation sets load - closing that loop
  // makes the two oscillate. Congestion is expressed in the score and as a hard
  // admission limit instead, neither of which re-enters the latency estimate.
  const deadlineMs = probe ? cfg.probeDeadlineMs : service.timeoutMs;
  const latency = Math.round(tripMs);
  const payload = {
    path: path.key,
    exit: path.exit,
    service: path.service,
    conn: conn.id,
    probe,
    latency,
    deadline: at + deadlineMs,
  };

  noteForward(state, ts, path, conn, probe);
  if (truth.blackhole || latency > deadlineMs) {
    schedule(state, payload.deadline, 'timeout', payload);
  } else {
    schedule(state, at + latency, 'deliver', payload);
  }
}

function resolveDeliver(state, ts, ev) {
  const p = state.paths[ev.path];
  const conn = state.connections[ev.conn];
  addSample(p, ev.at, ev.latency, ev.probe, state.config);
  if (!ev.probe) {
    p.stats.delivered++;
    ts.paths[ev.path].delivered++;
    ts.paths[ev.path].latSum += ev.latency;
    ts.paths[ev.path].latN++;
  }

  if (ev.probe) {
    p.stats.probes++;
    p.stats.probeOk++;
    ts.paths[ev.path].probes++;
    if (p.state === 'half_open') {
      p.probesOk++;
      if (p.probesOk >= p.probesNeeded) {
        setState(state, p, 'closed', ev.at, `探测 ${p.probesOk}/${p.probesNeeded} 成功，开始恢复`);
      }
    }
    return;
  }
  state.delivered++;
  ts.delivered++;
  ts.services[ev.service].delivered++;
  ts.conns[conn.id].delivered++;
  conn.delivered++;
  conn.byExit[ev.exit].delivered++;
}

const FAIL_LABEL = {
  timeout: '超时', noroute: '无可用出口', shed: '容量不足丢弃',
};

function resolveFailure(state, ts, ev, cat) {
  const p = state.paths[ev.path];
  const conn = state.connections[ev.conn];
  if (ev.probe) {
    addFail(state, p, ev.at, cat, true);
    ts.probeFails++;
    if (p.state === 'half_open') tripBreaker(state, p, ev.at, '半开探测失败');
    else tripBreaker(state, p, ev.at, '空闲探测失败');
    return;
  }
  addFail(state, p, ev.at, cat, false);
  p.stats.failed++;
  conn.failed++;
  conn.byExit[ev.exit].failed++;
  state.failed++;
  state.failuresByCategory[cat]++;
  ts.failed++;
  ts.failures[cat]++;
  ts.paths[ev.path].failed++;
  ts.services[ev.service].failed++;
  ts.conns[conn.id].failed++;
  tripBreaker(state, p, ev.at, cat === 'timeout' ? '连续超时' : '连续失败');
}

// Admission is the per-egress capacity for this tick. A request that maps to a
// path whose exit is already saturated is *shed* - it is not silently moved to
// another path (that would hide the capacity cost of a cautious recovery), and
// it is not a path failure (it says nothing about that path's health).
function forwardRequest(state, ts, { service, conn, at }) {
  const alloc = conn.alloc;
  const a = alloc[EXIT_IDS[0]];
  const b = alloc[EXIT_IDS[1]];
  const roll = hash01(state.seed, ++state.rollSeq, 13, 5);
  if (roll >= a + b) {
    // No capacity for this service's offered load: shed, or report no route.
    const capSum = EXIT_IDS.reduce((sum, e) => sum + state.paths[`${service}:${e}`].cap, 0);
    return capSum <= 1e-9 ? 'noroute' : 'shed';
  }
  const path = roll < a ? state.paths[`${service}:${EXIT_IDS[0]}`] : state.paths[`${service}:${EXIT_IDS[1]}`];
  // Per-egress capacity is a hard floor: a path can be preferred more than the
  // wire can carry. That request is shed rather than re-routed, because moving
  // it would hide the cost of the cautious recovery that caused the squeeze.
  if (state.admitted[path.exit] >= exitCapacity(state, path.exit)) return 'shed';
  state.admitted[path.exit]++;
  handOff(state, ts, { path, conn, at, probe: false });
  return 'sent';
}

// ---------------------------------------------------------------------------
// Explanations
// ---------------------------------------------------------------------------

function explainPaths(state, t) {
  const cfg = state.config;
  for (const p of Object.values(state.paths)) {
    const out = [];
    if (p.state === 'open') {
      out.push({ kind: 'trip', text: `熔断 · 冷却剩余 ${Math.max(0, (p.coolsUntil - t) / 1000).toFixed(1)} s` });
    } else if (p.state === 'half_open') {
      out.push({ kind: 'half', text: `半开探测 ${p.probesOk}/${p.probesNeeded} · 用户流量 ${Math.round(p.cap * 100)}%` });
    } else if (p.cap < 0.999) {
      const elapsed = t - p.closedAt;
      const left = Math.max(0, cfg.recovery.dwellMs + cfg.recovery.rampMs - elapsed) / 1000;
      const phase = elapsed < cfg.recovery.dwellMs ? '观察期' : '放量中';
      out.push({ kind: 'ramp', text: `恢复${phase} · 上限 ${(p.cap * 100).toFixed(0)}% · ${left.toFixed(1)} s 后全量` });
    }
    if (p.guessed) out.push({ kind: 'stale', text: `无新鲜样本 · 保守按 ${cfg.estimate.guessedLatencyMs} ms` });
    else if (p.sampleAge != null && p.sampleAge > 2)
      out.push({ kind: 'stale', text: `估计基于 ${p.sampleAge.toFixed(1)} s 前样本` });
    if (p.failCount > 0) out.push({ kind: 'fail', text: `近 ${(cfg.breaker.windowMs / 1000).toFixed(0)} s 失败 ${p.failCount} 次` });
    if (p.degraded) out.push({ kind: 'slow', text: `慢包占比 ${(p.slowShare * 100).toFixed(0)}%（未断线）` });
    if (p.sticky) out.push({ kind: 'sticky', text: '粘滞：切换收益不足' });
    if (!out.length) {
      out.push({ kind: 'ok', text: `健康 · 估计 ${Math.round(p.est.ms)} ms` });
    }
    p.reasons = out;
  }
}

function explainConnections(state) {
  for (const conn of Object.values(state.connections)) {
    const ps = EXIT_IDS.map((e) => state.paths[`${conn.service}:${e}`]);
    const alloc = conn.alloc;
    const total = alloc[EXIT_IDS[0]] + alloc[EXIT_IDS[1]];
    if (total <= 1e-9) {
      conn.exit = null;
      conn.reason = '无可用出口：全部路径已熔断';
      conn.alternatives = Object.fromEntries(
        ps.map((p) => [p.exit, { share: 0, estMs: Math.round(p.est.ms), state: p.state, cap: 0, failCount: p.failCount }]),
      );
      continue;
    }
    const leader = ps.reduce((a, b) => (alloc[a.exit] >= alloc[b.exit] ? a : b));
    const other = ps.find((p) => p !== leader);
    const oShare = alloc[other.exit];
    let reason;
    if (oShare <= 1e-9) {
      if (other.state === 'open') reason = `出口 ${other.exit} 熔断中，只剩 ${leader.exit}`;
      else if (other.state === 'half_open') reason = `出口 ${other.exit} 半开探测中（只放探测），暂由 ${leader.exit} 承载`;
      else reason = `出口 ${other.exit} 恢复上限为 0`;
    } else if (leader.state === 'half_open') reason = `半开试探 ${leader.exit}，其余走 ${other.exit}`;
    else if (leader.sticky) reason = `维持 ${leader.exit}：切换收益不足`;
    else if (leader.degraded && other.degraded) reason = `两条路径都有慢包（${(leader.slowShare * 100).toFixed(0)}% / ${(other.slowShare * 100).toFixed(0)}%），按得分分摊`;
    else if (other.cap < 0.999) reason = `出口 ${other.exit} 恢复限流 ${(other.cap * 100).toFixed(0)}%，余量给 ${leader.exit}`;
    else if (leader.guessed) reason = `出口 ${leader.exit} 无新鲜样本，按保守估计优先`;
    else reason = `出口 ${leader.exit} 综合更优（${Math.round(leader.est.ms)} ms vs ${Math.round(other.est.ms)} ms）`;
    if (conn.waterfilled && total < 0.999) reason += ' · 容量不足，部分丢弃';
    conn.exit = leader.exit;
    conn.reason = reason;
    conn.alternatives = Object.fromEntries(
      ps.map((p) => [
        p.exit,
        {
          share: alloc[p.exit],
          estMs: Math.round(p.est.ms),
          guessed: p.guessed,
          slowShare: p.slowShare,
          state: p.state,
          cap: p.cap,
          failCount: p.failCount,
          score: p.score,
        },
      ]),
    );
  }
}

function serviceView(state) {
  const out = {};
  for (const svc of SVC_IDS) {
    const ps = EXIT_IDS.map((e) => state.paths[`${svc}:${e}`]);
    const shares = Object.fromEntries(ps.map((p) => [p.exit, p.share]));
    const total = ps.reduce((s, p) => s + p.share, 0);
    const leader = ps.reduce((a, b) => (a.share >= b.share ? a : b));
    const halfOpen = ps.some((p) => p.state === 'half_open');
    const ramping = ps.some((p) => p.state === 'closed' && p.cap < 0.999);
    const degraded = ps.some((p) => p.degraded && p.share * ps.length > 0.25);
    const closed = ps.filter((p) => p.state === 'closed');
    const anyOpen = ps.some((p) => p.state === 'open');
    let status = 'ok';
    if (!ps.some((p) => p.cap > 1e-9)) status = 'outage';
    else if (!closed.length) status = 'partial'; // only probes are flowing
    else if (anyOpen) status = 'partial';
    else if (halfOpen || ramping) status = 'recovering';
    else if (degraded) status = 'degraded';
    out[svc] = {
      status,
      total,
      shares,
      leader: leader.exit,
      reason: leader.reasons[0]?.text || '',
    };
  }
  return out;
}

function globalStatus(services) {
  const s = SVC_IDS.map((id) => services[id].status);
  if (s.every((x) => x === 'outage')) return 'outage';
  if (s.some((x) => x === 'outage')) return 'partial';
  if (s.some((x) => x === 'recovering')) return 'recovering';
  if (s.some((x) => x === 'partial')) return 'partial';
  if (s.some((x) => x === 'degraded')) return 'degraded';
  return 'ok';
}

// A closed path whose estimate is going stale gets a background canary. This is
// the "learn about the egress without sending it customer traffic" mechanism:
// without it, a path that loses share also loses its evidence, its estimate
// ages out, and the router starts flipping back to it. Canaries are out of
// band: no capacity, no connection counters, not offered load.
function canaryDue(state, p, t) {
  const cfg = state.config;
  if (p.state !== 'closed') return false;
  if (t - p.lastProbeAt < cfg.canaryEveryMs) return false;
  if (p.ewmaAt == null) return true;
  return t - p.ewmaAt > cfg.canaryStaleMs;
}

// ---------------------------------------------------------------------------
// Tick
// ---------------------------------------------------------------------------

export function createRun({ scenarioId = 'calm', policy = 'guarded', profile = 'balanced', config, seed } = {}) {
  const scenario = getScenario(scenarioId);
  const cfg = deepMerge(DEFAULT_CONFIG, config);
  if (seed != null) cfg.seed = seed;
  cfg.seed = cfg.seed ?? 7;
  if (PROFILES[profile]) cfg.profile = profile;
  const state = initialState(scenario, cfg, POLICIES[policy] ? policy : 'guarded');
  state.tickStats.push(emptyTick(0, 0));
  return state;
}

export function simulateTick(state) {
  const cfg = state.config;
  const t = state.t + TICK_MS;
  state.t = t;
  state.tick += 1;
  const ts = emptyTick(t, state.tick);
  state.tickStats.push(ts);

  // 1. Resolve everything due (delivery and timeout, in time order).
  if (state.events.length) {
    state.events.sort((a, b) => a.at - b.at);
    const due = [];
    const rest = [];
    for (const ev of state.events) (ev.at <= t ? due : rest).push(ev);
    state.events = rest;
    for (const ev of due) {
      if (ev.kind === 'deliver') resolveDeliver(state, ts, ev);
      else resolveFailure(state, ts, ev, 'timeout');
    }
  }

  // 2. Breaker housekeeping, caps.
  breakerTick(state, t);

  // 3. Reset per-tick egress admission.
  for (const exit of EXIT_IDS) state.admitted[exit] = 0;

  // 4. Score paths, then allocate per connection.
  scorePaths(state, t);
  allocateConnections(state);

  // 5. Generate and forward user traffic. Request counts are decided per
  //    service (exactly `rps` per tick) and dealt round-robin to its
  //    connections, so offered load does not wobble tick to tick.
  for (const svc of SVC_IDS) {
    const svcConns = Object.values(state.connections).filter((c) => c.service === svc);
    const n = getService(svc).rps;
    for (let k = 0; k < n; k++) {
      const conn = svcConns[k % svcConns.length];
      const service = svc;
      const result = forwardRequest(state, ts, { service, conn, at: t, probe: false });
      if (result === 'shed' || result === 'noroute') {
        const cat = result === 'shed' ? 'shed' : 'noroute';
        state.failed++;
        state.failuresByCategory[cat]++;
        ts.failed++;
        ts.failures[cat]++;
        ts.services[service].failed++;
        conn.failed++;
        conn.byExit[EXIT_IDS[0]].failed++;
        ts.conns[conn.id].failed++;
        // Attribute the drop to the exit that would otherwise have carried it.
        const fallback = state.paths[`${service}:${EXIT_IDS[0]}`];
        fallback.stats.failed++;
      }
    }
  }

  // 6. Out-of-band probes: half-open paths first, then idle-path canaries.
  for (const p of Object.values(state.paths)) {
    if (p.state === 'half_open' && t - p.lastProbeAt >= cfg.probeEveryMs) {
      p.lastProbeAt = t;
      sendProbe(state, ts, p, t);
    }
  }
  for (const p of Object.values(state.paths)) {
    if (canaryDue(state, p, t)) {
      p.lastProbeAt = t;
      sendProbe(state, ts, p, t);
    }
  }

  // 7. Load feedback for the next tick (EWMA of forwarded / capacity).
  for (const exit of EXIT_IDS) {
    const used = Math.min(1.5, ts.forwarded[exit] / exitCapacity(state, exit));
    state.loadFrac[exit] = state.loadFrac[exit] * 0.5 + used * 0.5;
    ts.load[exit] = state.loadFrac[exit];
  }

  // 8. Explanations & derived status.
  explainPaths(state, t);
  explainConnections(state);
  const services = serviceView(state);
  for (const svc of SVC_IDS) {
    const st = services[svc].status;
    ts.services[svc].status = st;
    ts.services[svc].leader = services[svc].leader;
    ts.services[svc].shares = services[svc].shares;
    ts.services[svc].reason = services[svc].reason;
  }
  ts.status = globalStatus(services);
  ts.outage = SVC_IDS.every((s) => services[s].status === 'outage');
  if (ts.outage) state.noRouteTicks++;
  ts.truth = Object.fromEntries(
    EXIT_IDS.map((e) => {
      let anyDown = false;
      let anySlow = false;
      for (const svc of SVC_IDS) {
        const truth = truthAt(state.windows, e, t, svc);
        if (truth.blackhole) anyDown = true;
        if (truth.slow) anySlow = true;
      }
      return [e, anyDown ? 'down' : anySlow ? 'slow' : 'ok'];
    }),
  );
  ts.pathsView = Object.fromEntries(
    Object.entries(state.paths).map(([key, p]) => [
      key,
      {
        state: p.state,
        cap: p.cap,
        share: p.share,
        pref: p.pref,
        estMs: Math.round(p.est.ms),
        sampleAge: p.sampleAge,
        guessed: p.guessed,
        failRate: p.failRate,
        failCount: p.failCount,
        slowShare: p.slowShare,
        degraded: p.degraded,
        score: p.score,
        trips: p.trips,
        coolsUntil: p.coolsUntil,
        closedAt: p.closedAt === -Infinity ? null : p.closedAt,
        openedAt: p.openedAt === -Infinity ? null : p.openedAt,
        trendMs: Math.round(p.est.trend),
        probesOk: p.probesOk,
        probesNeeded: p.probesNeeded,
        reasons: p.reasons,
        forwarded: p.stats.forwarded,
        delivered: p.stats.delivered,
        failed: p.stats.failed,
        probes: p.stats.probes,
      },
    ]),
  );
  ts.servicesView = services;
  ts.connView = Object.fromEntries(
    Object.values(state.connections).map((c) => [
      c.id,
      {
        exit: c.exit,
        reason: c.reason,
        alternatives: c.alternatives || {},
        delivered: c.delivered,
        failed: c.failed,
        forwarded: c.forwarded,
      },
    ]),
  );
  ts.decisions = state.decisions.filter((d) => d.t === t);
  return ts;
}

// Probes are attributed to the service's first connection for labelling only;
// they are excluded from every connection and user-facing counter.
function sendProbe(state, ts, p, t) {
  const conn = CONNECTIONS.find((c) => c.service === p.service);
  handOff(state, ts, { path: p, conn, at: t, probe: true });
}

// ---------------------------------------------------------------------------
// Run + analysis
// ---------------------------------------------------------------------------

export function runAll(options = {}) {
  const state = createRun(options);
  const horizon = state.config.horizon;
  const ticks = [state.tickStats[0]];
  for (let i = 0; i < horizon; i++) ticks.push(simulateTick(state));

  const firstTick = ticks[0];
  firstTick.pathsView = Object.fromEntries(
    Object.values(state.paths).map((p) => [
      p.key,
      {
        state: 'closed', cap: 1, share: 0.5, pref: 0.5, estMs: state.config.estimate.guessedLatencyMs,
        sampleAge: null, guessed: true, failRate: 0, failCount: 0, slowShare: 0, degraded: false,
        score: 0, trips: 0, coolsUntil: 0, closedAt: null, openedAt: null, trendMs: 420,
        probesOk: 0, probesNeeded: 0,
        reasons: [{ kind: 'ok', text: `健康 · 估计 ${state.config.estimate.guessedLatencyMs} ms` }],
        forwarded: 0, delivered: 0, failed: 0, probes: 0,
      },
    ]),
  );
  firstTick.servicesView = Object.fromEntries(
    SVC_IDS.map((svc) => [
      svc,
      { status: 'ok', total: 1, shares: { A: 0.5, B: 0.5 }, leader: 'A', reason: '尚未开始' },
    ]),
  );
  for (const svc of SVC_IDS) {
    firstTick.services[svc].status = 'ok';
    firstTick.services[svc].leader = 'A';
    firstTick.services[svc].shares = { A: 0.5, B: 0.5 };
    firstTick.services[svc].reason = '尚未开始';
  }
  firstTick.connView = Object.fromEntries(
    Object.values(state.connections).map((c) => [
      c.id,
      { exit: null, reason: '尚未转发', alternatives: {}, delivered: 0, failed: 0, forwarded: 0 },
    ]),
  );
  firstTick.status = 'ok';
  firstTick.truth = { A: 'ok', B: 'ok' };

  return {
    scenarioId: state.scenario.id,
    scenario: state.scenario,
    policy: state.policy,
    profile: state.config.profile,
    config: state.config,
    seed: state.seed,
    recoveryMarks: state.scenario.timeline
      .filter((w) => w.mark === 'recover' && w.to != null)
      .map((w) => ({ t: w.to * 1000, exit: w.exit })),
    ticks,
    log: state.log,
    decisions: state.decisions,
    connections: Object.fromEntries(
      Object.values(state.connections).map((c) => [c.id, structuredClone(c)]),
    ),
    paths: Object.fromEntries(
      Object.entries(state.paths).map(([k, p]) => [k, { key: k, trips: p.trips, stats: { ...p.stats } }]),
    ),
    totals: {
      delivered: state.delivered,
      failed: state.failed,
      failures: { ...state.failuresByCategory },
      probeFailures: state.probeFailures,
      noRouteTicks: state.noRouteTicks,
      // Requests handed off in the final second are still on the wire when the
      // window closes. They are neither delivered nor failed yet, so report them
      // instead of silently dropping them out of the accounting.
      inFlight: state.events.filter((ev) => !ev.probe).length,
      inFlightProbes: state.events.filter((ev) => ev.probe).length,
    },
  };
}

export function nominalRps() {
  return SERVICES.reduce((s, x) => s + x.rps, 0);
}

export function analyze(result) {
  const ticks = result.ticks;
  const nominal = nominalRps();
  const ends = result.scenario.timeline.map((w) => w.to).filter((x) => x != null);
  const lastRecovery = ends.length ? Math.max(...ends) : null;

  let outageSeconds = 0;
  let partialSeconds = 0;
  let recoveringSeconds = 0;
  let degradedSeconds = 0;
  for (const tick of ticks) {
    if (tick.status === 'outage') outageSeconds++;
    else if (tick.status === 'partial') partialSeconds++;
    else if (tick.status === 'recovering') recoveringSeconds++;
    else if (tick.status === 'degraded') degradedSeconds++;
  }

  const delivered = result.totals.delivered;
  const failed = result.totals.failed;
  const total = delivered + failed;
  const failureRate = total ? failed / total : 0;

  let timeTo90 = null;
  if (lastRecovery != null) {
    const startT = lastRecovery * 1000;
    for (let i = 0; i + 2 < ticks.length; i++) {
      if (ticks[i].t < startT) continue;
      if (
        ticks[i].delivered >= nominal * 0.9 &&
        ticks[i + 1].delivered >= nominal * 0.9 &&
        ticks[i + 2].delivered >= nominal * 0.9
      ) {
        timeTo90 = (ticks[i].t - startT) / 1000;
        break;
      }
    }
  }

  const failuresAfterRecovery =
    lastRecovery == null
      ? null
      : ticks.filter((x) => x.t >= lastRecovery * 1000).reduce((s, x) => s + x.failed, 0);

  let worstBurst = 0;
  for (let i = 0; i < ticks.length; i++) {
    let sum = 0;
    for (let j = i; j < Math.min(ticks.length, i + 5); j++) sum += ticks[j].failed;
    if (sum > worstBurst) worstBurst = sum;
  }

  const tripsAfterRecovery =
    lastRecovery == null
      ? null
      : result.log.filter((l) => l.t >= lastRecovery * 1000 && l.to === 'open').length;

  // Recovery-window accounting: what happened to traffic on paths that had just
  // been declared recovered (< 8 s). This is the amplification cost of choosing
  // throughput over caution.
  // Recovery span: the 8 s after each physical recovery of an exit, counted
  // across the whole run. This is where "restore throughput" and "don't
  // amplify" actually trade off, so it gets its own counters.
  const RECOVERY_WINDOW_MS = 8000;
  const marks = (result.recoveryMarks || []).map((m) => m.t);
  let recForwarded = 0;
  let recDelivered = 0;
  let recFailed = 0;
  const recSpans = [];
  for (const mark of marks) {
    const span = { t: mark, forwarded: 0, delivered: 0, failed: 0, shed: 0 };
    for (const tick of ticks) {
      if (tick.t < mark || tick.t >= mark + RECOVERY_WINDOW_MS) continue;
      const paths = Object.values(tick.paths);
      span.forwarded += paths.reduce((s, p) => s + p.forwarded, 0);
      span.delivered += paths.reduce((s, p) => s + p.delivered, 0);
      span.failed += paths.reduce((s, p) => s + p.failed, 0);
      span.shed += tick.failures.shed || 0;
    }
    recForwarded += span.forwarded;
    recDelivered += span.delivered;
    recFailed += span.failed;
    recSpans.push(span);
  }
  const closedEvents = result.log.filter((l) => l.to === 'closed');

  // Time from the last physical recovery until every path is closed and at full
  // share again (no ramp, no breaker still cycling).
  let timeToFull = null;
  if (lastRecovery != null) {
    const startT = lastRecovery * 1000;
    let lastNonFull = null;
    for (const tick of ticks) {
      if (tick.t < startT) continue;
      // path *state* lives in pathsView; tick.paths holds per-tick counters only.
      const notFull = Object.values(tick.pathsView || {}).some((x) => x.state !== 'closed' || x.cap < 0.999);
      if (notFull) lastNonFull = tick.t;
    }
    if (lastNonFull == null) timeToFull = 0;
    else if (lastNonFull >= ticks[ticks.length - 1].t) timeToFull = null; // never fully settled within the horizon
    else timeToFull = (lastNonFull + 1000 - startT) / 1000;
  }

  return {
    policy: result.policy,
    delivered,
    failed,
    failureRate,
    failures: result.totals.failures,
    probeFailures: result.totals.probeFailures,

    outageSeconds,
    partialSeconds,
    recoveringSeconds,
    degradedSeconds,
    lastRecovery,
    timeTo90,
    timeToFull,
    recoveryWindowForwarded: recForwarded,
    recoveryWindowDelivered: recDelivered,
    recoveryWindowFailed: recFailed,
    recoveryWindowFailureRate: recDelivered + recFailed > 0 ? recFailed / (recDelivered + recFailed) : 0,
    recoveryWindows: closedEvents.length,
    recoverySpans: recSpans,
    recoverySpanDelivered: recDelivered,
    recoverySpanFailed: recFailed,
    failuresAfterRecovery,
    tripsAfterRecovery,
    worstBurst,
    nominal,
    totalSeconds: ticks.length - 1,
  };
}

export { SCENARIOS, SERVICES, EXITS, PROFILES, DEFAULT_CONFIG, POLICIES };
