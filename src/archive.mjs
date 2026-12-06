// 现场来件归档与计量规整。
// 设备近期缓存会溢出、会重启；归档只增不减，按 device/boot/seq 回查，
// 因此后续对账不被短缓存覆盖。合成场景，不连接工艺设备。
import { deriveFraction, deriveLegacyTotal, deriveNewMeter, deriveReceipt,
  deriveRequest, deriveRoute, deriveValve, round } from './metering.mjs';

const mapped = {
  flow: 'flow', fraction: 'fraction', valve: 'valve', receipt: 'receipt',
  request: 'request', routeObservation: 'route', componentBoundary: 'boundary',
};

export function observationKey(device, boot, seq) {
  return `${device}/${boot}/${seq}`;
}

export function makeArchive() {
  return { observations: new Map(), gaps: [], rejected: [] };
}

export function ingest(archive, { device, boot, seq, at, kind, body }) {
  if (!device || !Number.isInteger(boot) || !Number.isInteger(seq)) {
    throw new TypeError('观测缺少 device/boot/seq');
  }
  if (!body || typeof body !== 'object') throw new TypeError('观测缺少 body');
  const key = observationKey(device, boot, seq);
  const existing = archive.observations.get(key);
  if (existing) return { record: existing, duplicate: true };
  const record = { key, device, boot, seq, at, kind, mapped: mapped[kind] ?? kind, body };
  archive.observations.set(key, record);
  return { record, duplicate: false };
}

export function recordGap(archive, gap) {
  archive.gaps.push({ ...gap, seenAt: gap.seenAt ?? Date.now() });
}

export function observations(archive) {
  return [...archive.observations.values()].sort((a, b) =>
    a.at - b.at || a.boot - b.boot || a.device.localeCompare(b.device) || a.seq - b.seq);
}

// 同一设备、同一代次内按 seq 做旧表差分。跨代次重新起算，首段 known=false。
export function normalise(archive, fixture = null) {
  const groups = new Map();
  for (const record of observations(archive)) {
    if (record.mapped !== 'flow') continue;
    const key = `${record.device}/${record.boot}`;
    const group = groups.get(key) ?? { device: record.device, boot: record.boot, records: [] };
    group.records.push(record);
    groups.set(key, group);
  }
  const flows = [];
  for (const group of groups.values()) {
    group.records.sort((a, b) => a.seq - b.seq);
    let previous = null;
    for (const record of group.records) {
      const body = record.body;
      const base = { id: record.key, device: record.device, boot: record.boot,
        seq: record.seq, at: record.at, raw: body };
      let derived;
      try {
        derived = body.total != null && body.kg == null
          ? deriveLegacyTotal({ body, previous: previous?.body ?? null, boot: group.boot })
          : deriveNewMeter(body);
      } catch (error) {
        derived = { batch: body.batch ?? null, t: body.t ?? null, low: null, high: null,
          known: false, source: body.total != null ? 'legacy-total' : 'new-meter',
          error: error.message };
        archive.rejected.push({ key: record.key, reason: error.message, body });
      }
      flows.push({ ...base, ...derived });
      // 只有旧表累计才作为下一次旧表差分的基准；新表质量段不参与累计差分。
      if (body.total != null && body.kg == null) previous = { body, derived };
    }
  }
  flows.sort((a, b) => a.at - b.at || a.device.localeCompare(b.device) || a.seq - b.seq);

  const fractions = [];
  const valves = [];
  const receipts = [];
  const requests = [];
  const routes = [];
  const boundaries = [];
  for (const record of observations(archive)) {
    const common = { id: record.key, device: record.device, boot: record.boot,
      at: record.at, seq: record.seq, raw: record.body };
    switch (record.mapped) {
      case 'fraction': fractions.push({ ...common, ...deriveFraction(record.body) }); break;
      case 'valve': valves.push({ ...common, ...deriveValve(record.body, fixture?.parameters?.delayBand) }); break;
      case 'receipt': receipts.push({ ...common, ...deriveReceipt(record.body) }); break;
      case 'request': requests.push({ ...common, ...deriveRequest(record.body) }); break;
      case 'route': routes.push({ ...common, ...deriveRoute(record.body) }); break;
      case 'boundary': boundaries.push({ ...common, ...deriveBoundary(record.body) }); break;
      default: break;
    }
  }
  return { flows, fractions, valves, receipts, requests, routes, boundaries };
}

function deriveBoundary(body) {
  if (!body || typeof body.batch !== 'string' || !Array.isArray(body.kg) || body.kg.length !== 2) {
    throw new TypeError('componentBoundary 缺少 batch 或 kg 区间');
  }
  return { batch: body.batch, kg: [body.kg[0], body.kg[1]], t: body.t ?? null,
    source: body.source ?? 'second-fraction' };
}

// 每批来源区间：同批多段取并集而不是相加；管里可能同时留着同批不同段，
// 相加会把共享量重复计入。质量仍保持上下界。
export function batchSections(flows) {
  const groups = new Map();
  for (const flow of flows) {
    if (!flow.batch || flow.known === false) continue;
    const group = groups.get(flow.batch) ?? { batch: flow.batch, t: null,
      low: 0, high: 0, segments: [], devices: new Set() };
    group.t = group.t ? [Math.min(group.t[0], flow.t[0]), Math.max(group.t[1], flow.t[1])] : [...flow.t];
    group.low += flow.low ?? 0;
    group.high += flow.high ?? 0;
    group.segments.push({ id: flow.id, device: flow.device, boot: flow.boot,
      t: flow.t, low: flow.low, high: flow.high, source: flow.source });
    group.devices.add(flow.device);
    groups.set(flow.batch, group);
  }
  return [...groups.values()].map((group) => ({
    batch: group.batch,
    t: group.t,
    low: round(group.low),
    high: round(group.high),
    segments: group.segments,
    devices: [...group.devices],
  }));
}

export function sectionFor(sections, batch) {
  return sections.find((section) => section.batch === batch) ?? null;
}

// 同批不同来源段之间，多个合法解释的重叠部分是可证明量；
// 超出重叠的部分只能保留为待定，不得算作已利用。
export function overlappingEvidence(sections, batch) {
  const section = sectionFor(sections, batch);
  if (!section) return null;
  const segments = section.segments;
  const low = round(Math.max(...segments.map((segment) => segment.low ?? 0)));
  const high = round(Math.min(...segments.map((segment) => segment.high ?? Infinity)));
  return { batch, low, high: Math.max(low, high) };
}
