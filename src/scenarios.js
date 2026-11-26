// Scenario + default configuration for the multi-egress forwarding lab.

export const SERVICES = [
  { id: 'chat', label: '即时消息', short: 'chat', rps: 5, timeoutMs: 500, offset: { A: 0, B: 35 } },
  { id: 'media', label: '媒体流', short: 'media', rps: 3, timeoutMs: 700, offset: { A: 50, B: 0 } },
  { id: 'bulk', label: '批量同步', short: 'bulk', rps: 2, timeoutMs: 1000, offset: { A: 0, B: 20 } },
];

// `capacity` is requests per second the egress can carry. A is the shorter-RTT
// path and also the fatter one; B is the cheaper backup.
export const EXITS = [
  { id: 'A', label: '出口 A', color: '#2a78d6', darkColor: '#3987e5', baseMs: 42, capacity: 9 },
  { id: 'B', label: '出口 B', color: '#eb6834', darkColor: '#d95926', baseMs: 58, capacity: 7 },
];

export const PROFILES = {
  balanced: { id: 'balanced', name: '均衡', latencyW: 1.0, failW: 1.0, loadW: 0.8, guessedW: 0.8 },
  latency: { id: 'latency', name: '延迟优先', latencyW: 1.8, failW: 0.7, loadW: 0.4, guessedW: 0.4 },
  reliability: { id: 'reliability', name: '可靠性优先', latencyW: 0.5, failW: 2.2, loadW: 0.8, guessedW: 1.6 },
};

// Fault intervals, seconds. `to: null` runs to the end of the scenario.
//   blackhole : all packets on the egress are lost (hard outage)
//   slowSpike : a share of packets arrive after `extraMs +- spreadMs` (not an outage)
export const SCENARIOS = [
  {
    id: 'calm',
    name: '平静',
    tag: '健康',
    blurb: '两个出口都健康。A 的 RTT 更短，B 对媒体流更近，负载反馈把流量自然摊开。',
    expect: '三条连接各走合适的出口，没有失败与重试。',
    timeline: [],
  },
  {
    id: 'jitter',
    name: '偶发慢包',
    tag: '退化',
    blurb: 'B 从 12 s 起有 30% 的包延迟增加约 200–320 ms，但连接始终未断。',
    expect: '窗口均值被慢包抬高，媒体流逐步避开 B；熔断器不应跳闸。',
    timeline: [
      { kind: 'slowSpike', exit: 'B', from: 12, to: null, params: { p: 0.3, extraMs: 260, spreadMs: 120 } },
    ],
  },
  {
    id: 'flap',
    name: '单出口断线',
    tag: '断线',
    blurb: 'A 从 20 s 起整体黑洞，任何服务都无法送达。A 在 38 s 恢复。',
    expect: 'A 的每条路径先后熔断，流量全部切到 B；A 恢复后冷却结束才放行探测。',
    timeline: [
      { kind: 'blackhole', exit: 'A', from: 20, to: 38, params: {}, mark: 'recover' },
    ],
  },
  {
    id: 'blackout',
    name: '双出口不可用',
    tag: '中断',
    blurb: 'A 在 15 s 黑洞，B 在 23 s 也黑洞；A 于 34 s 恢复，B 于 40 s 恢复。',
    expect: '先部分中断，再完全不可用；两条路径分先后半开探测，各自渐进放量。',
    timeline: [
      { kind: 'blackhole', exit: 'A', from: 15, to: 34, params: {}, mark: 'recover' },
      { kind: 'blackhole', exit: 'B', from: 23, to: 40, params: {}, mark: 'recover' },
    ],
  },
  {
    id: 'flapback',
    name: '恢复抖动',
    tag: '抖动',
    blurb: 'B 全程健康兜底；最低延迟的 A 反复短促恢复又掉线：12–16 s 断、17–20 s 通、21–25 s 断、26–29 s 通、30–34 s 断、35–38 s 通，之后稳定。',
    expect: 'A 每次刚恢复都最具吸引力。立即全量能马上吃满恢复窗口，但随后的再次掉线会把刚恢复的流量打成失败；渐进放量更慢恢复吞吐，却更少把流量押在还会抖的路径上。',
    timeline: [
      { kind: 'blackhole', exit: 'A', from: 12, to: 16, params: {}, mark: 'recover' },
      { kind: 'blackhole', exit: 'A', from: 21, to: 25, params: {}, mark: 'recover' },
      { kind: 'blackhole', exit: 'A', from: 30, to: 34, params: {}, mark: 'recover' },
    ],
  },
];

export const DEFAULT_CONFIG = {
  seed: 7,
  horizon: 60,
  profile: 'balanced',
  // 0 = static per-tick re-deal, 1 = never move. 0.45 keeps the softmax from
  // chasing a 3-request sample without making it deaf to real degradation.
  allocDamping: 0.45,
  // Softmax sharpness and the "don't move without a reason" margin (in score
  // units). Tuned so a healthy incumbent stays put but a tripped sibling loses.
  sharpness: 1.7,
  stickyMargin: 0.22,
  probeEveryMs: 1000,
  probeDeadlineMs: 420,
  canaryEveryMs: 1400,
  // A closed path with no fresh sample for this long gets an out-of-band probe,
  // so a path that lost share does not also lose the evidence it needs to win it back.
  canaryStaleMs: 1600,
  breaker: {
    tripAfter: 2,
    windowMs: 4000,
    cooldownMs: 3000,
    maxCooldownMs: 6000,
    resetAfterMs: 15000,
  },
  recovery: {
    dwellMs: 3000,
    rampMs: 6000,
    minShare: 0.12,
    soleMinShare: 1.0,
  },
  estimate: {
    windowMs: 5000,
    guessedLatencyMs: 420,
    guessedExtraMs: 140,
  },
  load: { capacity: 12 },
  noise: { baseMs: 12, spreadMs: 8 },
  slow: { floorMs: 180 },
};
