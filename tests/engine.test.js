import test from 'node:test';
import assert from 'node:assert/strict';

import {
  runAll, analyze, createRun, simulateTick,
  CONNECTIONS, EXITS, SERVICES, SCENARIOS, PROFILES, POLICIES,
  truthAtTime, nominalRps, estimatePath,
} from '../src/engine.js';

const SCENARIO_IDS = SCENARIOS.map((s) => s.id);

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

test('same inputs produce byte-identical runs', () => {
  for (const scenarioId of SCENARIO_IDS) {
    for (const policy of Object.keys(POLICIES)) {
      const a = runAll({ scenarioId, policy, profile: 'balanced', seed: 7 });
      const b = runAll({ scenarioId, policy, profile: 'balanced', seed: 7 });
      assert.deepEqual(a.ticks, b.ticks, `${scenarioId}/${policy} ticks must match`);
      assert.deepEqual(a.log, b.log, `${scenarioId}/${policy} log must match`);
      assert.deepEqual(a.totals, b.totals);
    }
  }
});

test('seed changes the run, profile changes allocation but not the fault timeline', () => {
  const base = runAll({ scenarioId: 'flap', policy: 'guarded', seed: 7 });
  const otherSeed = runAll({ scenarioId: 'flap', policy: 'guarded', seed: 8 });
  assert.notDeepEqual(base.ticks.map((t) => t.delivered), otherSeed.ticks.map((t) => t.delivered));

  const lat = runAll({ scenarioId: 'flap', policy: 'guarded', profile: 'latency' });
  const rel = runAll({ scenarioId: 'flap', policy: 'guarded', profile: 'reliability' });
  // Physical fault endpoints come from the scenario, not the profile.
  assert.deepEqual(lat.recoveryMarks, rel.recoveryMarks);
  assert.deepEqual(lat.recoveryMarks, base.recoveryMarks);
});

test('tick count matches the horizon and t advances one second at a time', () => {
  const r = runAll({ scenarioId: 'flap', policy: 'guarded' });
  assert.equal(r.ticks.length, r.config.horizon + 1);
  r.ticks.forEach((t, i) => assert.equal(t.t, i * 1000));
});

// ---------------------------------------------------------------------------
// Accounting invariants
// ---------------------------------------------------------------------------

test('offered load is fully accounted for: delivered + failed + still in flight', () => {
  for (const scenarioId of SCENARIO_IDS) {
    const r = runAll({ scenarioId, policy: 'guarded' });
    // tick 0 is the pre-run state, so traffic is offered over `horizon` seconds.
    const offered = r.config.horizon * nominalRps();
    assert.equal(
      r.totals.delivered + r.totals.failed + r.totals.inFlight,
      offered,
      `${scenarioId}: delivered + failed + inFlight`,
    );
    assert.equal(
      r.totals.delivered + r.totals.failed,
      r.ticks.reduce((s, t) => s + t.delivered + t.failed, 0),
    );
    // Only requests forwarded in the last second can still be on the wire.
    assert.ok(r.totals.inFlight <= nominalRps(), `${scenarioId}: inFlight ${r.totals.inFlight}`);
    const byCat = Object.values(r.totals.failures).reduce((s, x) => s + x, 0);
    assert.equal(byCat, r.totals.failed, `${scenarioId}: failure categories partition failures`);
  }
});

test('per-connection counters agree with the tick sums', () => {
  const r = runAll({ scenarioId: 'blackout', policy: 'guarded' });
  for (const conn of CONNECTIONS) {
    const sum = r.ticks.reduce((s, t) => s + t.conns[conn.id].delivered, 0);
    assert.equal(r.connections[conn.id].delivered, sum, conn.id);
    const failed = r.ticks.reduce((s, t) => s + t.conns[conn.id].failed, 0);
    assert.equal(r.connections[conn.id].failed, failed, conn.id);
  }
});

test('probes are out of band: they never enter user counters or connection allocations', () => {
  const r = runAll({ scenarioId: 'blackout', policy: 'guarded' });
  const probeOk = Object.values(r.paths).reduce((s, p) => s + p.stats.probeOk, 0);
  assert.ok(probeOk > 0, 'scenario should exercise probes');
  assert.equal(r.totals.probeFailures + probeOk, Object.values(r.paths).reduce((s, p) => s + p.stats.probes + p.stats.probeFails, 0));
  // User delivered must equal the per-connection delivered exactly (probes excluded).
  const connDelivered = Object.values(r.connections).reduce((s, c) => s + c.delivered, 0);
  assert.equal(connDelivered, r.totals.delivered);
});

test('never forwards more than nominal offered load in a tick', () => {
  for (const scenarioId of SCENARIO_IDS) {
    const r = runAll({ scenarioId, policy: 'guarded' });
    for (const t of r.ticks) {
      assert.ok(t.forwardedTotal <= nominalRps(), `${scenarioId} @${t.t}: ${t.forwardedTotal}`);
      assert.equal(t.forwardedTotal, t.forwarded.A + t.forwarded.B);
    }
  }
});

test('per-tick egress admission never exceeds exit capacity', () => {
  for (const scenarioId of SCENARIO_IDS) {
    for (const policy of Object.keys(POLICIES)) {
      const r = runAll({ scenarioId, policy });
      for (const t of r.ticks) {
        for (const ex of EXITS) {
          assert.ok(t.forwarded[ex.id] <= ex.capacity, `${scenarioId}/${policy} @${t.t} exit ${ex.id}: ${t.forwarded[ex.id]} > ${ex.capacity}`);
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------
// The three states are handled differently
// ---------------------------------------------------------------------------

test('偶发慢包 (slow packets) degrades but never trips the breaker', () => {
  const r = runAll({ scenarioId: 'jitter', policy: 'guarded' });
  const opens = r.log.filter((l) => l.to === 'open');
  assert.equal(opens.length, 0, 'a slow path must not be circuit-broken');
  const a = analyze(r);
  assert.ok(a.degradedSeconds > 0, 'some seconds should be reported as degraded');
  assert.equal(a.outageSeconds, 0);
  assert.ok(a.failureRate < 0.02, `slow packets should not cost delivery: ${a.failureRate}`);
});

test('连续断线 (continuous loss) trips each path, then cools down and re-probes', () => {
  const r = runAll({ scenarioId: 'flap', policy: 'guarded' });
  const opens = r.log.filter((l) => l.to === 'open' && l.t >= 20000 && l.t <= 38000);
  const halves = r.log.filter((l) => l.to === 'half_open' && l.t >= 20000 && l.t <= 38000);
  assert.ok(opens.length >= 2, 'both service paths on A should trip');
  assert.ok(halves.length >= 1, 'a cooled-down path must be probed, not silently trusted');

  // Every path that opened before 38 s was for exit A: B was healthy throughout.
  for (const ev of opens) assert.equal(ev.exit, 'A');

  // While A is blackholed, A carries no user traffic.
  for (const t of r.ticks.filter((x) => x.t > 30000 && x.t < 38000)) {
    assert.equal(t.forwarded.A, 0, `t=${t.t} A should be dark`);
    assert.ok(t.forwarded.B > 0, `t=${t.t} B should carry the load`);
  }
});

test('双出口不可用 (both exits down) is a distinct, total-outage state', () => {
  const r = runAll({ scenarioId: 'blackout', policy: 'guarded' });
  const outage = r.ticks.filter((t) => t.outage);
  assert.ok(outage.length >= 3, 'there must be seconds with no route at all');
  for (const t of outage) {
    assert.equal(t.forwardedTotal, 0);
    assert.equal(t.delivered, 0);
    for (const svc of SERVICES) assert.equal(t.servicesView[svc.id].status, 'outage');
    assert.ok(t.failures.noroute > 0, 'offered load during an outage is a no-route failure');
  }
  // And it must not be reported as merely degraded.
  for (const t of outage) assert.notEqual(t.status, 'degraded');
});

test('the three states never collapse into one another', () => {
  const jitter = analyze(runAll({ scenarioId: 'jitter', policy: 'guarded' }));
  const flap = analyze(runAll({ scenarioId: 'flap', policy: 'guarded' }));
  const blackout = analyze(runAll({ scenarioId: 'blackout', policy: 'guarded' }));

  // Slow packets: no outage at all, no breaker trips, just degraded seconds.
  assert.equal(jitter.outageSeconds, 0);
  assert.ok(jitter.degradedSeconds > 0);
  // One exit lost: never a total outage, but seconds with only one usable exit.
  assert.equal(flap.outageSeconds, 0);
  assert.ok(flap.partialSeconds > 0 || flap.recoveringSeconds > 0);
  // Both exits lost: a real, longer total outage.
  assert.ok(blackout.outageSeconds > 0);
  assert.ok(blackout.outageSeconds > flap.outageSeconds);
});

test('path state and latency estimate are per (service, exit)', () => {
  const r = runAll({ scenarioId: 'jitter', policy: 'guarded' });
  // Only B is affected; its media path shows a higher trend than its A sibling.
  const t = r.ticks.find((x) => x.t === 40000);
  assert.ok(t.pathsView['media:B'].trendMs > t.pathsView['media:A'].trendMs);
  // Freshness is tracked independently for every path key.
  const keys = Object.keys(t.pathsView);
  assert.equal(keys.length, SERVICES.length * EXITS.length);
  const sampleAges = new Set(keys.map((k) => t.pathsView[k].sampleAge));
  assert.ok(sampleAges.size > 1, 'sample ages should not be synchronised');
});

// ---------------------------------------------------------------------------
// Cooldown => gradual recovery
// ---------------------------------------------------------------------------

test('guarded policy ramps a recovered path instead of restoring it instantly', () => {
  // In blackout B recovers last while A is already healthy, so B is not a sole
  // survivor and must go through the full dwell + ramp.
  const r = runAll({ scenarioId: 'blackout', policy: 'guarded' });
  const closed = r.log.find((l) => l.to === 'closed' && l.exit === 'B' && l.t >= 40000);
  assert.ok(closed, 'B must come back');

  const caps = r.ticks
    .filter((t) => t.t >= closed.t)
    .map((t) => t.pathsView[`chat:B`].cap);
  assert.ok(caps.some((c) => c > 0.001 && c < 0.99), 'cap must pass through partial values');
  assert.equal(caps[caps.length - 1], 1, 'and eventually reach full');

  // The cap sequence is non-decreasing on a healthy recovery (no sawtooth).
  for (let i = 1; i < caps.length; i++) {
    assert.ok(caps[i] >= caps[i - 1] - 1e-9, `cap went backwards at step ${i}: ${caps[i - 1]} -> ${caps[i]}`);
  }

  // Guarded never lets a half-open path carry user traffic.
  for (const t of r.ticks) {
    for (const [key, p] of Object.entries(t.pathsView)) {
      if (p.state === 'half_open') assert.equal(p.cap, 0, `${key} half-open must not carry users`);
    }
  }
});

test('eager policy restores full share sooner than guarded', () => {
  for (const scenarioId of ['flap', 'blackout', 'flapback']) {
    const g = analyze(runAll({ scenarioId, policy: 'guarded' }));
    const e = analyze(runAll({ scenarioId, policy: 'eager' }));
    assert.ok(e.timeToFull <= g.timeToFull, `${scenarioId}: eager ${e.timeToFull} should be <= guarded ${g.timeToFull}`);
    assert.ok(e.recoverySpanDelivered >= g.recoverySpanDelivered, `${scenarioId}: eager restores more throughput in recovery windows`);
  }
});

test('the recovery tradeoff is real: eager buys throughput and pays in amplified failures', () => {
  const g = analyze(runAll({ scenarioId: 'flapback', policy: 'guarded' }));
  const e = analyze(runAll({ scenarioId: 'flapback', policy: 'eager' }));

  assert.ok(e.recoverySpanDelivered > g.recoverySpanDelivered, 'eager should deliver more inside recovery windows');
  assert.ok(e.recoverySpanFailed > g.recoverySpanFailed, 'and should amplify more failures there');
  assert.ok(g.recoverySpanFailed <= 6, `guarded should keep amplification small, got ${g.recoverySpanFailed}`);
  // The cautious policy is not free either: it sheds more capacity while ramping.
  const gShed = g.recoverySpans.reduce((s, x) => s + x.shed, 0);
  const eShed = e.recoverySpans.reduce((s, x) => s + x.shed, 0);
  assert.ok(gShed > eShed, `guarded should shed more than eager (${gShed} vs ${eShed})`);
});

test('recovery windows are measured from physical faults, not from the policy log', () => {
  for (const scenarioId of SCENARIO_IDS) {
    const g = runAll({ scenarioId, policy: 'guarded' });
    const e = runAll({ scenarioId, policy: 'eager' });
    assert.deepEqual(g.recoveryMarks, e.recoveryMarks, `${scenarioId}: marks must be policy independent`);
  }
  const marks = runAll({ scenarioId: 'flapback', policy: 'guarded' }).recoveryMarks;
  assert.deepEqual(marks.map((m) => m.t), [16000, 25000, 34000]);
});

test('a sole surviving path is not throttled into an outage', () => {
  // During flap 20-38 s only B is usable. B's egress capacity is 7 req/s, so a
  // steady second should deliver B's full capacity - not the cautious minimum
  // share - and the shortfall must be reported as shed, not as an outage.
  const r = runAll({ scenarioId: 'flap', policy: 'guarded' });
  const capacityB = EXITS.find((e) => e.id === 'B').capacity;
  const steady = r.ticks.filter((t) => t.t >= 26000 && t.t <= 37000);
  assert.ok(steady.length > 5);
  for (const t of steady) {
    assert.equal(t.status !== 'outage', true, `t=${t.t} must not be a total outage`);
    assert.ok(t.forwarded.B >= capacityB - 1, `t=${t.t} sole survivor forwarded only ${t.forwarded.B} of ${capacityB}`);
    // Every path on B is closed and at full cap: no residual ramp.
    for (const svc of SERVICES) {
      const p = t.pathsView[`${svc.id}:B`];
      assert.equal(p.state, 'closed', `${svc.id}:B @${t.t}`);
      assert.equal(p.cap, 1, `${svc.id}:B cap @${t.t}: ${p.cap}`);
    }
    // The part that does not fit is shed (a capacity statement), not lost to timeout.
    assert.equal(t.failures.timeout, 0, `t=${t.t}`);
  }
});

// ---------------------------------------------------------------------------
// Truth model + estimate helper
// ---------------------------------------------------------------------------

test('truthAtTime respects windows, including open-ended ones', () => {
  const jitter = SCENARIOS.find((s) => s.id === 'jitter');
  assert.equal(truthAtTime(jitter, 'B', 11.9, 'media').slow, null);
  assert.ok(truthAtTime(jitter, 'B', 12.0, 'media').slow);
  assert.ok(truthAtTime(jitter, 'B', 55, 'media').slow, 'to:null runs to the horizon');
  assert.equal(truthAtTime(jitter, 'A', 30, 'media').slow, null);

  const flap = SCENARIOS.find((s) => s.id === 'flap');
  assert.equal(truthAtTime(flap, 'A', 19.9, 'chat').blackhole, false);
  assert.equal(truthAtTime(flap, 'A', 20, 'chat').blackhole, true);
  assert.equal(truthAtTime(flap, 'A', 38, 'chat').blackhole, false, 'window is half-open at its end');
});

test('estimatePath marks a path stale when its last sample ages out', () => {
  const cfg = { estimate: { windowMs: 5000, guessedLatencyMs: 420, guessedExtraMs: 140 }, slow: { floorMs: 180 } };
  const p = { ewma: 60, trend: 60, ewmaAt: 1000, ewmaSlow: 0, sampleCount: 12 };
  assert.equal(estimatePath(p, 2000, cfg).guessed, false);
  const stale = estimatePath(p, 9000, cfg);
  assert.equal(stale.guessed, true);
  assert.equal(stale.trend, 60 + 140);
});

test('profiles change the ranking of a slow-but-working path against a fast one', () => {
  // latency profile cares more about the trend; reliability profile more about
  // failure windows. Just assert the profiles are actually consulted.
  const lat = runAll({ scenarioId: 'blackout', policy: 'guarded', profile: 'latency' });
  const rel = runAll({ scenarioId: 'blackout', policy: 'guarded', profile: 'reliability' });
  const allocLat = lat.ticks[20].connView;
  const allocRel = rel.ticks[20].connView;
  assert.notDeepEqual(
    Object.values(allocLat).map((c) => c.alternatives),
    Object.values(allocRel).map((c) => c.alternatives),
  );
});

// ---------------------------------------------------------------------------
// Stepwise API (used by the UI playback)
// ---------------------------------------------------------------------------

test('createRun + simulateTick equals runAll', () => {
  for (const scenarioId of ['jitter', 'flapback']) {
    for (const policy of Object.keys(POLICIES)) {
      const stepped = createRun({ scenarioId, policy });
      const ticks = [stepped.tickStats[0]];
      for (let i = 0; i < stepped.config.horizon; i++) ticks.push(simulateTick(stepped));
      const full = runAll({ scenarioId, policy });
      assert.deepEqual(
        ticks.map((t) => [t.delivered, t.failed, t.status]),
        full.ticks.map((t) => [t.delivered, t.failed, t.status]),
        `${scenarioId}/${policy}`,
      );
    }
  }
});

test('every scenario declares its faults in the shared timeline format', () => {
  for (const sc of SCENARIOS) {
    for (const w of sc.timeline) {
      assert.ok(EXITS.some((e) => e.id === w.exit), `${sc.id}: unknown exit ${w.exit}`);
      assert.ok(['blackhole', 'slowSpike'].includes(w.kind));
      assert.ok(w.from >= 0 && (w.to == null || w.to > w.from));
    }
  }
  assert.deepEqual(Object.keys(PROFILES), ['balanced', 'latency', 'reliability']);
});
