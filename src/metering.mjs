// 计量核心：区间运算、旧表代次差值、新表覆盖质量、阀位飞行时间、
// 共用缓冲的可行归属、称量上限与到达窗口。
//
// 全部为合成数值，不连接工艺设备。约定与推导见 docs/custody.md。

export const EPS = 1e-9;
export const round = (value) => Math.round(value * 1e6) / 1e6;
export const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
export const sum = (values) => values.reduce((total, value) => total + value, 0);

export function number(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`${label} 不是有限数值`);
  return value;
}

export function interval(value, label) {
  if (!Array.isArray(value) || value.length !== 2) throw new TypeError(`${label} 不是二元区间`);
  const [low, high] = value.map((entry) => number(entry, label));
  if (!(low <= high)) throw new TypeError(`${label} 区间上下限颠倒`);
  return [low, high];
}

// 现场参数可能给标量或区间；标量视为退化区间。
export function rangeOf(value, label) {
  if (typeof value === 'number') return interval([value, value], label);
  return interval(value, label);
}

export const overlap = (a, b) => Math.max(0, round(Math.min(a[1], b[1]) - Math.max(a[0], b[0])));
export const widen = (a, b) => [Math.min(a[0], b[0]), Math.max(a[1], b[1])];

// ---------------------------------------------------------------------------
// 旧表：按代次报累计体积。只有同一代次、同一设备的上一段累计才能做基准。
// 累计是量化过的整数，相邻差分至少带半个体积单位的不确定度。
// 首段没有前值，不得凭空推质量。

export function deriveLegacyTotal({ body, previous, boot }) {
  if (!body || body.total == null) throw new TypeError('旧表来件缺少累计体积');
  const total = number(body.total, 'flow.total');
  const span = interval(body.t, 'flow.t');
  const batch = body.batch ?? null;
  // previous 只由同一代次的旧表累计段赋值，因此这里只需判断有没有前值。
  if (!previous) {
    return { batch, t: span, low: null, high: null, known: false, source: 'legacy-total',
      generator: boot, total, segment: segmentKey(batch, span),
      reason: '该代次首段，没有可做差的上一段累计' };
  }
  if (total < previous.total - EPS) throw new TypeError(`旧表累计回退 ${previous.total} -> ${total}，应按换表或新代次读`);
  const difference = total - previous.total;
  return {
    batch, t: span,
    low: round(Math.max(0, difference - 0.5)),
    high: round(difference + 0.5),
    known: true, source: 'legacy-total', generator: boot, total,
    segment: segmentKey(batch, span), previousTotal: previous.total,
    delta: round(difference),
  };
}

// 新表：给已温压修正的质量及覆盖区间。kg 是本段质量，不是累计。
export function deriveNewMeter(body) {
  if (!body || body.kg == null) throw new TypeError('新表来件缺少质量');
  const mass = number(body.kg, 'flow.kg');
  if (mass < 0) throw new TypeError('flow.kg 为负');
  const span = interval(body.t, 'flow.t');
  return {
    batch: body.batch ?? null,
    t: span,
    low: mass, high: mass, known: true,
    source: 'new-meter', mass, coverage: span,
    segment: segmentKey(body.batch ?? '', span),
  };
}

export function segmentKey(batch, span) {
  return `${batch ?? ''}@${span[0]}-${span[1]}`;
}

// 阀位：实际到位时间，以及从该时刻起下游开始看见新路径的飞行时间区间。
export function deriveValve(body, defaultDelay = [0, 0]) {
  const at = number(body.at, 'valve.at');
  const delay = interval(body.delayBand ?? defaultDelay, 'valve.delayBand');
  return {
    path: body.path ?? null,
    actual: body.actual === true,
    at,
    delayBand: delay,
    effective: [round(at + delay[0]), round(at + delay[1])],
  };
}

// 组分读头：只给上下限时，不改变质量区间；它是质量归属的约束而非质量证据。
export function deriveFraction(body) {
  if (!body) throw new TypeError('fraction 缺少 body');
  const span = interval(body.t, 'fraction.t');
  const band = interval(body.band, 'fraction.band');
  return { where: body.where ?? null, t: span, band, scope: body.where === 'unit' ? 'batch' : 'shared' };
}

// 利用方来件：实际报告（receipt）与未收到的需求（request）是两类事实。
export function deriveReceipt(body) {
  if (!body || typeof body.id !== 'string') throw new TypeError('receipt 缺少 id');
  const mass = number(body.kg, 'receipt.kg');
  if (mass < 0) throw new TypeError('receipt.kg 为负');
  return { receiptId: body.id, kg: mass, scope: body.scope ?? null, phase: body.phase ?? null };
}

export function deriveRequest(body) {
  if (!body || typeof body.id !== 'string') throw new TypeError('request 缺少 id');
  return {
    requestId: body.id,
    scope: body.scope ?? null,
    stage: body.stage ?? null,
    at: body.at ?? null,
  };
}

export function deriveRoute(body) {
  if (!body) throw new TypeError('routeObservation 缺少 body');
  return {
    section: body.section ?? null,
    batch: body.batch ?? null,
    kg: body.kg == null ? null : number(body.kg, 'route.kg'),
    arrival: body.arrival == null ? null : number(body.arrival, 'route.arrival'),
    source: body.source ?? null,
  };
}

// ---------------------------------------------------------------------------
// 到达窗口：半开 [open, cutoff]。阀位改变后，同一批的滞留可能让部分或
// 全部落到关窗之后，所以按到达区间计算可接收比例，而不是按分钟硬配。

export function arrivalCoverage(span, cutoff) {
  const [low, high] = interval(span, 'arrival');
  if (high <= cutoff + EPS) return { state: 'all', ratio: 1 };
  if (low > cutoff + EPS) return { state: 'none', ratio: 0 };
  return { state: 'partial', ratio: round(clamp((cutoff - low) / (high - low), 0, 1)) };
}

export function arrivalFor(valve, fixture) {
  const delay = valve?.delayBand ?? fixture.parameters.delayBand;
  const at = valve?.at ?? fixture.parameters.window.open;
  return [round(at + delay[0]), round(at + delay[1])];
}

// 共用缓冲：给出每批上下界和一个已经证明的总量，求每批的可行最小/最大值。
// 可行最小之和是可立即按批凭据的保守量；总量减去它是待第二组分界才能
// 唯一归属的部分。各批最大可能值之和绝不能当作已利用。
export function feasibleShares(sections, amount, allowUnattributed = false) {
  const total = number(amount, '共享总量');
  const bands = sections.map((section) => ({
    batch: section.batch,
    band: interval(section.band ?? [section.low, section.high], `批次 ${section.batch} 上下界`),
  }));
  const lowSum = round(sum(bands.map(({ band }) => band[0])));
  const highSum = round(sum(bands.map(({ band }) => band[1])));
  if (total < lowSum - EPS || total > highSum + EPS) {
    if (!allowUnattributed || total > highSum + EPS) {
      throw new TypeError(`共享总量 ${total} 不在各批上下界之和 [${lowSum}, ${highSum}] 内`);
    }
  }
  const shares = bands.map(({ batch, band }) => {
    const othersHigh = highSum - band[1];
    const othersLow = lowSum - band[0];
    const min = Math.max(0, band[0], total - othersHigh);
    const max = Math.min(band[1], total - othersLow);
    return { batch, low: round(min), high: round(Math.max(min, max)), bound: band };
  });
  const safeKg = round(sum(shares.map(({ low }) => low)));
  const ambiguousKg = round(Math.max(0, total - safeKg));
  const overCommitted = round(Math.max(0, sum(shares.map(({ high }) => high)) - total));
  return { total: round(total), shares, safeKg, ambiguousKg, overCommitted, lowSum, highSum };
}

// 共享总量本身是区间时，只有低端处处可证明；高端尚未证明，不进入余额。
export function provenTotal(sharedTotal, sections, allowUnattributed = false) {
  const [owned, available] = interval(sharedTotal, 'sharedTotal');
  const bands = sections.map(({ batch, band, t, low, high }) => ({
    batch, t, band: band ?? [low ?? 0, high ?? 0],
  }));
  const lowSum = round(sum(bands.map(({ band }) => band[0])));
  const highSum = round(sum(bands.map(({ band }) => band[1])));
  // 默认只认各批上下界之和内的量；物理证据（如 total 计数）允许时，
  // 超出部分作为未归属量保留，但绝不按批计入。
  const proven = round(allowUnattributed
    ? Math.min(available, Math.max(owned, highSum))
    : Math.max(lowSum, Math.min(available, highSum)));
  const feasible = feasibleShares(bands, proven, allowUnattributed);
  return { proven, feasible, physical: [round(Math.max(owned, lowSum)), round(Math.max(available, proven)),
    ], lowSum, highSum, unassigned: round(Math.max(0, proven - highSum)) };
}

export function binState({ maxKg, settledKg, reservedKg = 0 }) {
  const max = number(maxKg, 'receiver.maxKg');
  const settled = number(settledKg, '已结算量');
  const reserved = number(reservedKg, '开放承诺量');
  return { maxKg: max, settledKg: round(settled), reservedKg: round(reserved),
    headroomKg: round(Math.max(0, max - settled - reserved)) };
}

export function allocateInOrder(requests, headroom) {
  let left = number(headroom, '可分配上限');
  const edges = [];
  for (const request of requests) {
    const want = number(request.want, `${request.key}.want`);
    const amount = round(Math.max(0, Math.min(want, left)));
    left = round(Math.max(0, left - amount));
    edges.push({ ...request, amount, shortfall: round(want - amount), fully: amount >= want - EPS });
  }
  return { edges, remaining: round(left) };
}

export function visibleCapacity(range, hardCap) {
  const [low, high] = interval(range, 'visible');
  const cap = number(hardCap, 'hardCap');
  const visibleLow = Math.max(0, low);
  const visibleHigh = Math.min(high, cap);
  return { low: round(visibleLow), high: round(Math.max(visibleLow, visibleHigh)),
    available: round(Math.max(0, visibleHigh - visibleLow)) };
}

// 凭据余额：已出具的凭据不因后续证据消失；更正只调整余额，
// 发票面额保持可回查。credentialBalance 里的 issued 必须是“凭据面额”而非
// “已实收量”，否则更正会被重复扣除。
export function credentialBalance({ physicalKg, issued, corrections = [] }) {
  const active = corrections.filter((entry) => entry.active !== false && entry.kind === 'correction');
  const correctionDelta = round(sum(active.map((entry) => entry.delta)));
  const issuedTotal = round(sum(issued.map((entry) => entry.amount)));
  const available = round(Math.max(0, physicalKg - issuedTotal - correctionDelta));
  return { physicalKg: round(physicalKg), issuedKg: issuedTotal, correctedKg: correctionDelta,
    availableKg: available };
}

export function validateParameters(fixture) {
  const p = fixture.parameters;
  for (const key of ['window', 'receiver', 'inventory', 'delayBand', 'use']) {
    if (!p[key]) throw new TypeError(`场景缺少参数 ${key}`);
  }
  for (const key of ['open', 'cutoff', 'combinedArrival', 'separateArrival', 'independentArrival']) {
    number(p.window[key], `window.${key}`);
  }
  if (!(p.window.open < p.window.cutoff)) throw new TypeError('收货窗口开闭顺序颠倒');
  number(p.receiver.maxKg, 'receiver.maxKg');
  interval(p.delayBand, 'delayBand');
  return p;
}
