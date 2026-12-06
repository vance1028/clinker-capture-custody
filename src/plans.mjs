// 场景评估：把现场档案、利用方账本与两种配置选项合在一起算。
// 输出同时给出“哪几份能真正领到 / 哪些实物仍在缓冲 / 下一张凭据受什么影响”。
import { allocateInOrder, arrivalCoverage, binState, feasibleShares, interval,
  provenTotal, rangeOf, round, sum, validateParameters } from './metering.mjs';
import { batchSections, ingest, makeArchive, normalise } from './archive.mjs';

// 从夹具事件物化成归档记录。独立运行时按设备代次与事件顺序补齐 seq/boot；
// 台架运行时则用真实 read 回读的 boot/seq。
export function materialise(fixture) {
  const archive = makeArchive();
  const seqs = new Map();
  const boots = new Map(fixture.devices.map((device) => [device.id, device.boot]));
  for (const [at, device, kind, body] of fixture.events) {
    const boot = boots.get(device);
    const key = `${device}/${boot}`;
    const seq = (seqs.get(key) ?? 0) + 1;
    seqs.set(key, seq);
    ingest(archive, { device, boot, seq, at, kind, body });
  }
  return archive;
}

export function archiveFromRecords(records) {
  const archive = makeArchive();
  for (const record of records) ingest(archive, record);
  return archive;
}

export function latestActualValve(model, fixture) {
  const valves = model.valves.filter((valve) => valve.actual === true);
  if (valves.length) return valves.at(-1);
  const open = fixture.parameters.window.open;
  const band = fixture.parameters.delayBand;
  return { actual: false, at: open, path: null, delayBand: band,
    effective: [round(open + band[0]), round(open + band[1])] };
}

function routeFor(model, batch) {
  return model.routes.find((route) => route.batch === batch) ?? null;
}

function scopeOf(value) {
  return Array.isArray(value) ? value : [value];
}

export function binView(ledger, fixture, settledOverride = null) {
  const settled = settledOverride ?? sum(ledger.receipts.filter((receipt) => receipt.state === 'accepted')
    .map((receipt) => receipt.amountKg));
  const reserved = sum(ledger.commitments.filter((commitment) => commitment.state === 'open')
    .map((commitment) => commitment.amountKg));
  return binState({ maxKg: fixture.parameters.receiver.maxKg, settledKg: settled, reservedKg: reserved });
}

export function effectiveCredentials(ledger) {
  return ledger.credentials.map((credential) => {
    const delta = sum(ledger.corrections.filter((correction) =>
      correction.credentialId === credential.id && correction.active !== false)
      .map((correction) => correction.delta));
    return { id: credential.id, scope: scopeOf(credential.scope),
      amount: round(credential.amountKg), net: round(credential.amountKg + delta),
      usableForBatch: credential.usableForBatch !== false, receipts: credential.receipts ?? [] };
  });
}

export function batchBands(fixture) {
  return Object.entries(fixture.parameters.combinedSourceSections)
    .map(([batch, band]) => ({ batch, band: interval(band, `combinedSourceSections.${batch}`) }));
}

// 共用配置：总量 42 按共享缓冲正式接收，但只有可行最小之和（31）能按批证明；
// 1 1 kg 差额待第二组分界到达后才能唯一归属。
export function sharedPlan({ fixture, ledger, model, sharedAmount = null, settledKg = null }) {
  const parameters = fixture.parameters;
  const bands = batchBands(fixture);
  const sharedRange = rangeOf(parameters.inventory.sharedKg, 'inventory.sharedKg');
  const proven = sharedAmount ?? provenTotal(sharedRange, bands, true).proven;
  const shares = feasibleShares(bands, proven);
  const valve = latestActualValve(model, fixture);
  const coverage = arrivalCoverage(valve.effective, parameters.window.cutoff);
  const bin = binView(ledger, fixture, settledKg);
  return {
    pattern: 'combined',
    bands,
    shares,
    valve,
    arrival: valve.effective,
    coverage,
    window: [parameters.window.open, parameters.window.cutoff],
    bin,
    policy: {
      bulkAllowed: parameters.use.acceptBulk !== false,
      partialAllowed: parameters.use.acceptPartial !== false,
      usableForBatchCredentials: false,
      attribution: 'deferred',
      note: '按总量正式接收，明确暂不用于批次凭据；待第二组分界到达后再拆批归属。',
    },
  };
}

// 分流配置：先到的一路可在窗口内独立称量并保住批次归属；
// 后到的一路必须查关窗，且仍受同一收货仓称量上限约束。
export function separatePlan({ fixture, ledger, model, actualDiversion = false, settledKg = null }) {
  const parameters = fixture.parameters;
  const valve = latestActualValve(model, fixture);
  const sourceBatches = Object.keys(parameters.combinedSourceSections);
  // 分支没有显式批号时，按到达先后对应共用来源批：先到一路保住批次归属，
  // 后到一路是另一个批。不能把两路都当成无批量。
  const branches = Object.entries(parameters.separateBranches)
    .sort((a, b) => a[1].arrival - b[1].arrival)
    .map(([side, entry], index) => {
      const arrival = entry.arrival ?? parameters.window.separateArrival;
      const coverage = arrivalCoverage([arrival, arrival], parameters.window.cutoff);
      return {
        side,
        order: index + 1,
        batch: entry.batch ?? sourceBatches[index] ?? `branch-${index + 1}`,
        kg: round(entry.kg),
        arrival,
        coverage,
        inWindow: coverage.state === 'all',
      };
    });
  // 阀实际改道后，飞行时间取代固定到达时刻；delayBand 的下限先看见，
  // 上限后看见，后到一路可能滑出关窗。
  const switchedArrival = valve.actual ? valve.effective : null;
  return {
    pattern: 'separate',
    valve,
    actualDiversion,
    switchedArrival,
    branches,
    bin: binView(ledger, fixture, settledKg),
    window: [parameters.window.open, parameters.window.cutoff],
    note: '先到分支独立称量；后到分支还要查能否赶上关窗。',
  };
}

// 独立接收：不经过共用缓冲，照常受理；同样占用收货仓称量上限。
export function independentPlan({ fixture, ledger, model, settledKg = null }) {
  const parameters = fixture.parameters;
  const route = routeFor(model, 'C');
  const fallback = rangeOf(parameters.inventory.independentNewKg, 'inventory.independentNewKg');
  const batch = route?.batch ?? 'C';
  const kg = round(route?.kg ?? fallback[0]);
  const arrival = route?.arrival ?? parameters.window.independentArrival;
  const coverage = arrivalCoverage([arrival, arrival], parameters.window.cutoff);
  const commitment = ledger.commitments.find((entry) => entry.state === 'open' &&
    scopeOf(entry.scope).includes(batch)) ?? null;
  return {
    pattern: 'independent',
    batch, kg, arrival, coverage,
    window: [parameters.window.open, parameters.window.cutoff],
    commitment: commitment ? { id: commitment.id, amountKg: commitment.amountKg } : null,
    bin: binView(ledger, fixture, settledKg),
  };
}

// 同一笔合并请求。edges 的 state：
//   receivable  现在能领到
//   buffer      实物还在共用缓冲，等下次窗口/分界
//   branch      实物还在分流支路，未进收货仓
//   window      错过本次关窗
//   deferred    已按总量接收，但暂不用于批次凭据
export function requestPlan({ fixture, ledger, model, request, settledKg = null }) {
  const scope = scopeOf(request.scope);
  const windowEnd = request.windowEnd ?? fixture.parameters.window.cutoff;
  const shared = sharedPlan({ fixture, ledger, model, settledKg });
  const separate = separatePlan({ fixture, ledger, model, settledKg });
  const independent = independentPlan({ fixture, ledger, model, settledKg });
  const bin = binView(ledger, fixture, settledKg);
  // 独立路先兑现既有承诺，再占用新余量；承诺额已包含在 reservedKg 中。
  // 兑现后承诺从 reserved 转为 settled，不能再从余量里扣一次。
  let headroom = bin.headroomKg;
  const committed = independent.commitment?.amountKg ?? 0;
  const independentAmount = round(Math.min(independent.kg * independent.coverage.ratio, committed + headroom));
  // 共用与分流各自看到的余量：先从兑现承诺，再共用其余空间。
  const sharedCapacity = round(Math.max(0, bin.maxKg - bin.settledKg - independentAmount));

  const combinedEdges = [
    { key: `independent:${independent.batch}`, kind: 'independent', batch: independent.batch,
      scope: [independent.batch], wantKg: independent.kg, amountKg: independentAmount,
      state: independent.coverage.state === 'all' ? 'receivable' : independent.coverage.state,
      committedKg: committed, note: '不经过共用缓冲，照常受理；仍受同一收货仓上限。' },
  ];
  // 共用部分在独立路兑现后，只能用到共享容量（已扣独立部分）。
  const bulkAllocation = allocateInOrder(
    [{ key: 'bulk', want: shared.shares.total * shared.coverage.ratio }],
    sharedCapacity);
  const bulkAmount = bulkAllocation.edges[0].amount;
  headroom = round(Math.max(0, headroom - bulkAmount));
  combinedEdges.push({
    key: 'bulk', kind: 'bulk', batch: null, scope: shared.bands.map(({ batch }) => batch),
    wantKg: shared.shares.total, amountKg: bulkAmount,
    state: bulkAmount > 0 ? 'deferred' : 'buffer',
    deferredKg: bulkAmount, bufferKg: round(shared.shares.total - bulkAmount),
    useableForBatch: false,
    note: '按总量正式接收；批次归属待第二组分界。',
  });

  const separateHeadroom = sharedCapacity;
  const separateEdges = [
    { key: `independent:${independent.batch}`, kind: 'independent', batch: independent.batch,
      scope: [independent.batch], wantKg: independent.kg, amountKg: independentAmount,
      state: independent.coverage.state === 'all' ? 'receivable' : independent.coverage.state,
      committedKg: committed, note: '不经过共用缓冲，照常受理；仍受同一收货仓上限。' },
  ];
  let branchHeadroom = separateHeadroom;
  const ordered = [...separate.branches].sort((a, b) => a.arrival - b.arrival || a.order - b.order);
  for (const branch of ordered) {
    const inWindow = branch.coverage.state === 'all';
    const amount = inWindow ? round(Math.min(branch.kg, branchHeadroom)) : 0;
    branchHeadroom = round(Math.max(0, branchHeadroom - amount));
    separateEdges.push({
      key: `branch:${branch.side}`, kind: 'batch', batch: branch.batch,
      scope: [branch.batch], wantKg: branch.kg, amountKg: amount,
      state: inWindow ? (amount >= branch.kg ? 'receivable' : 'receivable-partial') : 'window',
      shortfallKg: round(branch.kg - amount),
      bufferKg: round(inWindow ? Math.max(0, branch.kg - amount) : branch.kg),
      note: inWindow ? '先到分支独立称量，保住批次归属。'
        : '后到分支晚于关窗，实物仍在支路。',
    });
  }

  const independentOnly = {
    edges: [combinedEdges[0]],
    receivableKg: independentAmount,
  };

  return {
    request: { id: request.requestId ?? request.id, scope, windowEnd,
      at: request.at ?? null, stage: request.stage ?? null },
    bin: { ...bin, headroomAfterIndependentKg: sharedCapacity },
    patterns: {
      combined: {
        edges: combinedEdges,
        receivableKg: round(sum(combinedEdges.map((edge) => edge.amountKg))),
        stillInBufferKg: round(shared.shares.total - bulkAmount),
        deferredKg: bulkAmount,
        perBatchProvableKg: shared.shares.safeKg,
        ambiguousKg: shared.shares.ambiguousKg,
        note: shared.policy.note,
      },
      separate: {
        edges: separateEdges,
        receivableKg: round(sum(separateEdges.map((edge) => edge.amountKg))),
        stillInBranchKg: round(sum(separateEdges.map((edge) => edge.bufferKg ?? 0))),
        missedWindowKg: round(sum(separateEdges.filter((edge) => edge.state === 'window')
          .map((edge) => edge.wantKg))),
        unusedHeadroomKg: branchHeadroom,
        custodyBatchKg: round(sum(separateEdges.filter((edge) => edge.kind === 'batch')
          .map((edge) => edge.amountKg))),
        note: separate.note,
      },
      independent: independentOnly,
    },
    shared,
    separate,
    independent,
  };
}

// 已实收之后，下一张凭据受什么影响。
// 凭据面额可回查；已出具不删，只做更正。可用余额按物理可证明且已实收收口。
export function credentialImpact({ fixture, ledger, model, pattern, boundary = null }) {
  const shared = sharedPlan({ fixture, ledger, model });
  const separate = separatePlan({ fixture, ledger, model });
  const independent = independentPlan({ fixture, ledger, model });
  const bin = binView(ledger, fixture);
  const credentials = effectiveCredentials(ledger);
  const accepted = ledger.receipts.filter((receipt) => receipt.state === 'accepted');
  const receivedKg = round(sum(accepted.map((receipt) => receipt.amountKg)));
  const issuedKg = round(sum(credentials.map((credential) => Math.max(0, credential.net))));
  const availableKg = round(Math.max(0, receivedKg - issuedKg));
  const batchReceived = new Map();
  for (const receipt of accepted) {
    for (const batch of scopeOf(receipt.scope)) {
      if (batch === 'total' || batch === 'A+B') continue;
      batchReceived.set(batch, round((batchReceived.get(batch) ?? 0) + receipt.amountKg));
    }
  }
  const bands = batchBands(fixture);
  const remaining = bands.map(({ batch, band }) => ({
    batch,
    band,
    receivedKg: batchReceived.get(batch) ?? 0,
    // 已实收占用了批次上界；下一张凭据只能按剩余上界主张。
    remainingMaxKg: round(Math.max(0, band[1] - (batchReceived.get(batch) ?? 0))),
    remainingMinKg: round(Math.max(0, band[0] - (batchReceived.get(batch) ?? 0))),
  }));

  let next = null;
  if (pattern === 'combined') {
    next = {
      pattern: 'combined',
      deferredBulkKg: round(sum(accepted.filter((receipt) => receipt.basis === 'combined-bulk')
        .map((receipt) => receipt.amountKg))),
      batchCreditableKg: 0,
      note: '总量凭据暂不拆批。第二组分界到达后，对总量凭据发更正，再出批次凭据。',
      afterBoundary: boundary ? boundarySplit({ fixture, boundary, shared, receivedKg }) : null,
    };
  } else if (pattern === 'separate') {
    const early = separate.branches.find((branch) => branch.inWindow) ?? null;
    const late = separate.branches.find((branch) => !branch.inWindow) ?? null;
    const earlyReceipt = early ? batchReceived.get(early.batch) ?? 0 : 0;
    const lateReady = Boolean(late?.inWindow);
    next = {
      pattern: 'separate',
      closedBatches: [...batchReceived.entries()].map(([batch, kg]) => ({ batch, kg,
        remainingMaxKg: remaining.find((entry) => entry.batch === batch)?.remainingMaxKg ?? 0 })),
      pendingBatch: late ? { batch: late.batch, kg: late.kg, arrival: late.arrival,
        inWindow: lateReady, binHeadroomKg: bin.headroomKg,
        maxNowKg: round(Math.min(late.kg, bin.headroomKg)),
        note: '晚到分支要等新窗口；下一张凭据同时受剩余批次上界和收货仓余量约束。' } : null,
      earlyBatch: early ? { batch: early.batch, kg: earlyReceipt,
        inWindow: true } : null,
      note: '先到分支已独立实收，下一张凭据不能再按原上界主张；晚到分支尚未进仓。',
    };
  } else {
    next = { pattern: 'independent', batch: independent.batch, kg: independent.kg,
      commitmentKg: independent.commitment?.amountKg ?? 0, note: '独立通道照常办理。' };
  }

  return {
    receivedKg,
    issuedKg,
    availableKg,
    bin,
    credentials,
    remainingBands: remaining,
    valve: { actual: separate.valve.actual, at: separate.valve.at,
      delayBand: separate.valve.delayBand, effective: separate.valve.effective },
    next,
  };
}

// 第二组分界到达：按已取到的小包把总量凭据拆成批次凭据。
// 更正不改面额：总量凭据保留原额并挂更正；新批次凭据不得超过已实收量。
// 边界证据只收窄区间，不改变已经按总量实收的事实。
export function boundarySplit({ fixture, boundary, shared, receivedKg }) {
  const proven = rangeOf(boundary.kg, 'boundary.kg');
  // 组分界只收窄它所指向的批次，不能拿一批的界去压另一批。
  const bands = batchBands(fixture).map(({ batch, band }) => ({
    batch,
    band: batch === boundary.batch
      ? [Math.max(band[0], proven[0]), Math.min(band[1], proven[1])]
      : band,
  }));
  const effectiveReceived = Math.max(0, Math.min(receivedKg, shared.shares.total));
  const shares = feasibleShares(bands, Math.max(effectiveReceived,
    round(sum(bands.map(({ band }) => band[0]))) || effectiveReceived));
  const unassignedKg = round(Math.max(0, shared.shares.total - effectiveReceived));
  return {
    boundaryKg: proven,
    receivedKg: effectiveReceived,
    shares,
    unassignedKg,
    batchCredentials: shares.shares.map((share) => ({ batch: share.batch,
      amountKg: share.low, maxKg: share.high })),
    correctionOnBulkKg: round(-effectiveReceived),
    note: '总量凭据挂更正；批次凭据按已实收的可行最小量出具，其余仍留在缓冲/未归属。',
  };
}

// 完整评估：档案、两种配置、合并请求、凭据与对账。
export function evaluate({ fixture, ledger, archive = null, request = null, boundary = null,
  sharedAmount = null }) {
  validateParameters(fixture);
  const usedArchive = archive ?? materialise(fixture);
  const model = normalise(usedArchive, fixture);
  const sections = batchSections(model.flows);
  const scope = Object.keys(fixture.parameters.combinedSourceSections);
  const mergedRequest = request ?? { requestId: 'merged', scope,
    at: fixture.parameters.window.cutoff, windowEnd: fixture.parameters.window.cutoff };
  const merged = requestPlan({ fixture, ledger, model, request: mergedRequest });
  const combinedImpact = credentialImpact({ fixture, ledger, model, pattern: 'combined', boundary });
  const separateImpact = credentialImpact({ fixture, ledger, model, pattern: 'separate' });
  const independentImpact = credentialImpact({ fixture, ledger, model, pattern: 'independent' });
  const reconciliation = reconcile({ fixture, model, sections, shared: merged.shared.shares });
  return {
    model,
    sections,
    request: merged.request,
    bin: merged.bin,
    patterns: merged.patterns,
    shared: merged.shared.shares,
    sharedPolicy: merged.shared.policy,
    valve: {
      actual: merged.separate.valve.actual,
      at: merged.separate.valve.at,
      delayBand: merged.separate.valve.delayBand,
      effective: merged.separate.valve.effective,
      switchedArrival: merged.separate.switchedArrival,
    },
    credentials: { combined: combinedImpact, separate: separateImpact, independent: independentImpact },
    reconciliation,
    observations: {
      count: usedArchive.observations.size,
      gaps: usedArchive.gaps,
      rejected: usedArchive.rejected,
      keys: [...usedArchive.observations.keys()],
    },
  };
}

// 对账：来源证据与缓冲归属区间对照；超出缓冲区间的来源量属于管路滞留或
// 更早交付，不并入共享总量，避免重复计量。旧表首段不能差分，单列。
export function reconcile({ fixture, model, sections, shared }) {
  const buffers = new Map(batchBands(fixture).map(({ batch, band }) => [batch, band]));
  const rows = sections.map((section) => {
    const bufferBand = buffers.get(section.batch) ?? null;
    return {
      batch: section.batch,
      sourceKg: [section.low, section.high],
      bufferBandKg: bufferBand,
      outsideBufferKg: bufferBand
        ? [round(Math.max(0, section.low - bufferBand[1])),
          round(Math.max(0, section.high - bufferBand[0]))]
        : null,
      devices: section.devices,
      segments: section.segments,
    };
  });
  const sharedSum = round(sum([...buffers.values()].map(([low, high]) => (low + high) / 2)));
  return {
    rows,
    sharedBandSumKg: sharedSum,
    sharedTotalKg: shared.total,
    safeKg: shared.safeKg,
    ambiguousKg: shared.ambiguousKg,
    note: '来源总量大于缓冲归属区间时，差额是管路滞留或更早交付，不重复计入共享总量。',
    oldMeterUnknown: model.flows.filter((flow) => flow.known === false)
      .map((flow) => ({ device: flow.device, boot: flow.boot, t: flow.t,
        total: flow.total, reason: flow.reason })),
    rejected: model.flows.filter((flow) => flow.error).map((flow) => ({ id: flow.id, error: flow.error })),
  };
}
