// 站端：把台架现场来件规整为计量记录，接受计量员登记、配置选择与利用方请求，
// 并给出可回查的评估。它不直接替利用方签收；实收只发生在利用方本地，中心断开
// 也可办理，之后才同步过来。
//
// 三种运行方式：
//   station  —— 连设备台，归档、评估、受理；
//   utilizer —— 连设备台或完全离线，本地账本独立受理与实签；
//   control  —— 只做配置切换与台架控制。
import { createServer } from 'node:http';
import { once } from 'node:events';
import { encode, decoder } from '../tools/device.mjs';
import { openStore } from './store.mjs';
import { emptyLedger, cancelReceipt, correctCredential, enqueue, ackOutbox,
  issueCredential, issueReceipt, commit, binOccupancy, ledgerBalance } from './ledger.mjs';
import { archiveFromRecords, evaluate, materialise, requestPlan } from './plans.mjs';

const host = '127.0.0.1';

// ---------------------------------------------------------------------------
// 设备台客户端：沿用 fixtures 公布的 line/binary/udp 协议。
// read 回读拿到的才是真实 boot/seq；短缓存溢出与重启通过 gap 显式记录。

export class BenchClient {
  constructor(addresses, { fixture }) {
    this.addresses = addresses;
    this.fixture = fixture;
    this.sockets = new Map();
  }

  async connect(device) {
    if (this.sockets.has(device)) return this.sockets.get(device);
    const endpoint = this.addresses.devices[device];
    if (!endpoint) throw new TypeError(`设备台没有设备 ${device}`);
    const socket = endpoint.mode === 'udp'
      ? (await import('node:dgram')).createSocket('udp4')
      : (await import('node:net')).createConnection({ host, port: endpoint.port });
    const queue = [];
    const waiters = [];
    const deliver = (message) => {
      // 台架会在连接后主动播出已有观测；没有等待中的请求就丢弃，
      // 否则会把上一条观测错当成 read 的回应。
      if (waiters.length) waiters.shift()(message);
    };
    socket.on(endpoint.mode === 'udp' ? 'message' : 'data',
      decoder(endpoint.mode, deliver));
    if (endpoint.mode !== 'udp') await once(socket, 'connect');
    const client = {
      device, mode: endpoint.mode, socket,
      send(message) {
        const payload = encode(endpoint.mode, message);
        if (endpoint.mode === 'udp') socket.send(payload, endpoint.port, host);
        else socket.write(payload);
      },
      next(timeout = 1500) {
        if (queue.length) return Promise.resolve(queue.shift());
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            const index = waiters.indexOf(done);
            if (index >= 0) waiters.splice(index, 1);
            reject(new Error(`${device} 等待反馈超时`));
          }, timeout);
          const done = (message) => { clearTimeout(timer); resolve(message); };
          waiters.push(done);
        });
      },
      async request(message) {
        this.send(message);
        // 台架会在推进时主动播出观测；跳过这些无 type 的广播，
        // 只把真正的 read/received 回应交给调用方。
        for (;;) {
          const response = await this.next();
          if (response?.type) return response;
        }
      },
      close() {
        if (endpoint.mode === 'udp') socket.close();
        else socket.destroy();
      },
    };
    this.sockets.set(device, client);
    return client;
  }

  async close() {
    for (const client of this.sockets.values()) client.close();
    this.sockets.clear();
  }
}

// 每台设备保留已读游标。连续 read 只会取回新记录；gap=true 时记录缺口并
// 从头读当前代次，宁可重复合并也不漏。
export class ArchiveCollector {
  constructor(fixture) {
    this.fixture = fixture;
    this.cursors = new Map();
    this.records = [];
    this.gaps = [];
  }

  async poll(client, device) {
    const profile = this.fixture.devices.find((entry) => entry.id === device);
    const known = this.cursors.get(device);
    const request = { id: `read-${device}-${Date.now()}`, op: 'read', boot: known?.boot };
    if (known) request.after = known.seq;
    let response;
    try {
      response = await client.request(request);
    } catch (error) {
      // 台架在推进时会主动播出观测，可能先于 read 的回应到达；
      // 这里重发一次 read，仍以带 type 的回应为准。
      response = await client.request({ ...request, id: `${request.id}-retry` });
    }
    if (response.type !== 'read') throw new TypeError(`${device} 未返回 read`);
    if (!known || response.boot !== known.boot) {
      this.cursors.set(device, { boot: response.boot, seq: 0 });
      if (known) this.gaps.push({ device, from: known.boot, to: response.boot, reason: '代次改变' });
      if (response.gap) this.gaps.push({ device, boot: response.boot, reason: '代次改变或旧代次读不到' });
    } else if (response.gap) {
      this.gaps.push({ device, boot: known.boot, after: known.seq, reason: '短缓存溢出' });
      this.cursors.set(device, { boot: response.boot, seq: 0 });
    }
    for (const observation of response.observations ?? []) {
      const record = {
        device, boot: observation.boot, seq: observation.seq, at: observation.at,
        kind: observation.kind, body: observation.body,
      };
      this.records.push(record);
    }
    const cursor = this.cursors.get(device);
    const last = (response.observations ?? []).at(-1);
    this.cursors.set(device, { boot: response.boot, seq: last?.seq ?? cursor.seq });
    return response;
  }

  async pollAll(clients) {
    for (const device of this.fixture.devices.map((entry) => entry.id)) {
      await this.poll(clients.get(device), device);
    }
    return this.records;
  }

  archive() {
    return archiveFromRecords(this.records);
  }
}

// ---------------------------------------------------------------------------
// 控制台：advance 推进合成时钟至某刻；inject 写入独立观测。
// 台架控制端自己也是 line 协议，控制器客户端持有一个连接。

export class BenchController {
  constructor(port) { this.port = port; this.connection = null; }
  async connect() {
    if (this.connection) return this.connection;
    const { createConnection } = await import('node:net');
    const socket = createConnection({ host, port: this.port });
    const queue = [];
    const waiters = [];
    socket.on('data', decoder('line', (message) => {
      const waiter = waiters.shift();
      if (waiter) waiter(message); else queue.push(message);
    }));
    await once(socket, 'connect');
    this.connection = {
      socket,
      send(message) { socket.write(encode('line', message)); },
      async next(timeout = 2000) {
        if (queue.length) return queue.shift();
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('控制端等待反馈超时')), timeout);
          waiters.push((message) => { clearTimeout(timer); resolve(message); });
        });
      },
      async request(message) { this.send(message); return this.next(); },
      close() { socket.destroy(); },
    };
    return this.connection;
  }
  async close() { this.connection?.close(); this.connection = null; }
}

// ---------------------------------------------------------------------------
// 站端状态：夹具参数的当前配置（批号、接法）、已登记请求与已同步的实收。
// 利用方账本由 Utilizer 持有，站端只保存镜像副本用于评估。

export function stationState(fixture) {
  return {
    revision: 0,
    fixture,
    config: {
      pattern: 'combined',
      batches: Object.keys(fixture.parameters.combinedSourceSections)
        .map((batch) => ({ batch, branch: null })),
      registeredAt: null,
    },
    registrations: [],
    requests: [],
    utilizerMirror: emptyLedger('utilizer-mirror'),
    centreOnline: true,
  };
}

export function registerBatch(state, body) {
  if (!body || typeof body.batch !== 'string' || !body.batch) throw new TypeError('登记批次需要 batch');
  if (state.config.batches.some((entry) => entry.batch === body.batch)) {
    throw new TypeError(`批次 ${body.batch} 已登记`);
  }
  const entry = { batch: body.batch, branch: body.branch ?? null, t: body.t ?? null,
    kgBand: body.kgBand ?? null, registeredAt: Date.now() };
  state.config.batches.push(entry);
  state.registrations.push(entry);
  return entry;
}

export function setPattern(state, pattern) {
  if (!['combined', 'separate', 'independent'].includes(pattern)) throw new TypeError(`未知接法 ${pattern}`);
  state.config.pattern = pattern;
  state.config.registeredAt = Date.now();
  return state.config;
}

export function acceptRequest(state, body) {
  if (!body || !body.id) throw new TypeError('受理请求需要 id');
  const duplicate = state.requests.find((entry) => entry.id === body.id);
  if (duplicate) return duplicate;
  const request = { id: body.id, scope: body.scope ?? [], windowEnd: body.windowEnd ?? null,
    stage: 'accepted', acceptedAt: Date.now() };
  state.requests.push(request);
  return request;
}

// 站端评估用镜像账本；当利用方同步来的实收比镜像新时，先合并再算。
export function stationEvaluate(state, overrides = {}) {
  const ledger = overrides.ledger ?? state.utilizerMirror;
  return evaluate({ fixture: state.fixture, ledger, boundary: overrides.boundary ?? null,
    request: overrides.request ?? null, sharedAmount: overrides.sharedAmount ?? null });
}

// 从已归档记录里取最近一条第二组分界证据。
export function latestBoundary(records) {
  const boundary = [...records].reverse().find((record) => record.kind === 'componentBoundary');
  return boundary ? { batch: boundary.body.batch, kg: boundary.body.kg } : null;
}

// ---------------------------------------------------------------------------
// 利用方：独立本地账本。中心断开时照常受理与实签；只在网络恢复时推同步。
// 本地评估使用最后一次成功同步的站端快照 + 本地账本，绝不依赖中心在线。

export class Utilizer {
  constructor({ stateFile = null, owner = 'utilizer' } = {}) {
    this.store = openStore(stateFile);
    this.state = this.store.init(() => ({
      revision: 1, owner,
      ledger: emptyLedger(owner),
      snapshot: null,
      centreOnline: false,
    }));
  }

  get ledger() { return this.state.ledger; }

  // 直接改写并用 store 的 replace 持久化，便于返回业务结果。
  update(fn) {
    const next = structuredClone(this.state);
    const value = fn(next.ledger, next);
    this.state = next;
    this.store.replace(next);
    return value;
  }

  receive(body) {
    return this.update((ledger) => {
      const key = body.idempotencyKey ?? null;
      if (key && ledger.seen[key]?.receiptId) {
        return ledger.receipts.find((receipt) => receipt.id === ledger.seen[key].receiptId);
      }
      const receipt = issueReceipt({
        ledger,
        scope: body.scope ?? 'total',
        amountKg: body.kg,
        window: body.window ?? [body.at, body.at],
        at: body.at ?? null,
        basis: body.basis ?? 'local',
        source: body.source ?? 'local',
      });
      const item = enqueue(ledger, { type: 'receipt', id: receipt.id, payload: receipt,
        key: key ?? receipt.id });
      if (key) ledger.seen[key] = { state: 'pending', outboxId: item.key, receiptId: receipt.id };
      return receipt;
    });
  }

  cancel(body) {
    return this.update((ledger) => cancelReceipt({ ledger, receiptId: body.receiptId,
      reason: body.reason, at: body.at }));
  }

  credential(body) {
    return this.update((ledger) => issueCredential({ ledger, receiptIds: body.receiptIds ?? [],
      scope: body.scope, amountKg: body.kg, basis: body.basis, at: body.at }));
  }

  correction(body) {
    return this.update((ledger) => correctCredential({ ledger, credentialId: body.credentialId,
      deltaKg: body.deltaKg, reason: body.reason, evidence: body.evidence, at: body.at }));
  }

  commit(body) {
    return this.update((ledger) => commit({ ledger, scope: body.scope, amountKg: body.kg,
      basis: body.basis, at: body.at }));
  }

  balance(physicalKg) {
    return ledgerBalance(this.ledger, physicalKg);
  }

  bin() {
    return binOccupancy(this.ledger, this.state.snapshot?.bin?.maxKg
      ?? this.state.fixture?.parameters?.receiver?.maxKg ?? 70);
  }

  mergeSnapshot(snapshot) {
    this.update((ledger, state) => {
      state.snapshot = snapshot;
      state.centreOnline = true;
      return snapshot;
    });
  }

  // 中心断开时也能给出“已承诺区间里实际能收多少”。没有快照就按本地承诺。
  localPlan(fixtureArg = null) {
    const snapshot = this.state.snapshot;
    const fixture = fixtureArg ?? this.state.fixture;
    const ledger = this.ledger;
    if (!fixture) throw new TypeError('利用方没有夹具参数，无法计算可接收区间');
    if (!snapshot) {
      return { source: 'local-only', fixture: true, bin: this.bin(), ledgerRevision: ledger.revision ?? 0,
        plan: requestPlan({ fixture, ledger, model: { flows: [], valves: [], routes: [] },
          request: { id: 'local', scope: ['C'] } }),
        note: '尚无站端快照，按本地参数与承诺实收。' };
    }
    const plan = requestPlan({ fixture, ledger,
      model: { flows: snapshot.model?.flows ?? [], valves: snapshot.model?.valves ?? [],
        routes: snapshot.model?.routes ?? [] },
      request: snapshot.request ?? { id: 'local' } });
    return { source: 'last-snapshot', plan, ledgerRevision: ledger.revision ?? 0 };
  }

  // 同步待发队列；中心在线时逐条确认，否则原样保留并滚动重试。
  async flush(send) {
    if (!this.state.centreOnline) return { sent: 0, pending: this.ledger.outbox.length };
    let sent = 0;
    for (const item of this.ledger.outbox.filter((entry) => entry.state === 'pending')) {
      try {
        await send(item);
        this.update((ledger) => ackOutbox(ledger, item.key, { at: Date.now() }));
        sent += 1;
      } catch {
        break;
      }
    }
    return { sent, pending: this.ledger.outbox.filter((entry) => entry.state === 'pending').length };
  }
}

// ---------------------------------------------------------------------------
// HTTP 端：站端与利用方都能单独启动。
// 站端路由（受理计量员登记、评估、给利用方推送快照）
//   GET  /health
//   POST /register {batch, branch, t, kgBand}
//   POST /pattern {pattern}
//   POST /requests {id, scope, windowEnd}
//   GET  /evaluate?pattern=combined|separate|independent
//   GET  /snapshot
//   POST /ingest {records:[{device,boot,seq,at,kind,body}]}
// 利用方路由
//   GET  /health
//   POST /receipt {idempotencyKey, scope, kg, at, window}
//   POST /cancel  {receiptId, reason, at}
//   POST /credential {receiptIds, scope, kg}
//   POST /correction {credentialId, deltaKg}
//   POST /commit {scope, kg}
//   GET  /balance?physicalKg=..
//   GET  /plan
//   POST /sync {snapshot}

export function createJsonServer(handler) {
  const server = createServer(async (request, response) => {
    const chunks = [];
    request.on('data', (chunk) => {
      chunks.push(chunk);
      if (chunks.reduce((total, current) => total + current.length, 0) > 8192) {
        response.writeHead(413, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: '报文过长' }));
        request.destroy();
      }
    });
    request.on('end', async () => {
      let body = null;
      if (chunks.length) {
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: '报文不是 JSON' }));
          return;
        }
      }
      try {
        const result = await handler({ method: request.method, url: new URL(request.url, `http://${host}`), body });
        const status = result?.status ?? 200;
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(result?.body ?? result ?? {}));
      } catch (error) {
        response.writeHead(error.status ?? 400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: error.message }));
      }
    });
  });
  return server;
}

export async function startStation({ stateFile = null, fixture, bench = null, port = 0 }) {
  const state = stationState(fixture);
  const collector = bench ? new ArchiveCollector(fixture) : null;
  const clients = new Map();
  if (bench) {
    // 允许两种形态：openBench 返回值，或已发布地址对象 {controller, devices}。
    const addresses = bench.addresses?.devices ? bench.addresses : bench;
    const client = new BenchClient(addresses, { fixture });
    for (const profile of fixture.devices) {
      clients.set(profile.id, await client.connect(profile.id));
    }
  }
  const server = createJsonServer(async ({ method, url, body }) => {
    const action = `${method} ${url.pathname}`;
    switch (action) {
      case 'GET /health':
        return { body: { ok: true, role: 'station', revision: state.revision,
          centreOnline: state.centreOnline, records: collector?.records.length ?? 0 } };
      case 'POST /pattern':
        setPattern(state, body?.pattern);
        return { body: { config: state.config } };
      case 'POST /register':
        registerBatch(state, body);
        return { body: { config: state.config } };
      case 'POST /requests':
        return { body: { request: acceptRequest(state, body) } };
      case 'POST /centre':
        state.centreOnline = Boolean(body?.online);
        return { body: { centreOnline: state.centreOnline } };
      case 'POST /fixture': {
        if (!body?.parameters) throw new TypeError('fixture 需要 parameters');
        state.fixture = body;
        state.config.batches = Object.keys(body.parameters.combinedSourceSections ?? {})
          .map((batch) => ({ batch, branch: null }));
        state.requests = [];
        state.records = [];
        collector?.records.splice(0, collector.records.length);
        collector?.gaps.splice(0, collector.gaps.length);
        state.revision += 1;
        return { body: { config: state.config, revision: state.revision } };
      }
      case 'GET /evaluate': {
        if (collector) {
          for (const [device, client] of clients) await collector.poll(client, device);
          state.records = collector.records;
          state.gaps = collector.gaps;
        }
        const archive = state.records ? archiveFromRecords(state.records) : materialise(fixture);
        // 第二组分界可以带在查询里回查；也可以从回读到的 componentBoundary
        // 归档里取最近一条，二者都不改动物理实收。
        const boundaryArg = url.searchParams.get('boundary');
        const boundary = boundaryArg
          ? JSON.parse(boundaryArg)
          : (state.records ? latestBoundary(state.records) : null);
        const evaluation = evaluate({ fixture, ledger: state.utilizerMirror,
          archive, boundary, request: state.requests.at(-1) ?? null });
        return { body: { assessment: evaluation, gaps: collector?.gaps ?? [],
          records: collector?.records ?? [], config: state.config } };
      }
      case 'GET /snapshot': {
        const archive = state.records ? archiveFromRecords(state.records) : materialise(fixture);
        const evaluation = evaluate({ fixture, ledger: state.utilizerMirror, archive });
        const snapshot = { revision: state.revision, fixture,
          model: { flows: evaluation.model.flows, valves: evaluation.model.valves },
          request: evaluation.request, bin: evaluation.bin,
          patterns: evaluation.patterns, shared: evaluation.shared,
          credentials: evaluation.credentials, config: state.config };
        return { body: { snapshot } };
      }
      case 'POST /ingest': {
        if (!Array.isArray(body?.records)) throw new TypeError('ingest 需要 records 数组');
        state.records = [...(state.records ?? []), ...body.records];
        return { body: { records: state.records.length } };
      }
      case 'POST /utilizer-mirror':
        state.utilizerMirror = body?.ledger ?? state.utilizerMirror;
        state.revision += 1;
        return { body: { ok: true, revision: state.revision } };
      case 'POST /sync-receipt': {
        // 利用方独立实收的幂等补发：同一 key 只落一次，回放原结果。
        const key = body?.key;
        if (!key) throw new TypeError('sync-receipt 需要 key');
        state.synced ??= new Map();
        if (state.synced.has(key)) return { body: { duplicate: true, key } };
        state.synced.set(key, { at: Date.now(), type: body.type, id: body.id });
        state.revision += 1;
        return { body: { duplicate: false, key } };
      }
      default:
        return { status: 404, body: { error: `${action} 未定义` } };
    }
  });
  server.listen(port, host);
  await once(server, 'listening');
  return {
    port: server.address().port,
    state,
    collector,
    async close() {
      for (const client of clients.values()) client.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function startUtilizer({ stateFile = null, fixture = null, port = 0, stationUrl = null } = {}) {
  const utilizer = new Utilizer({ stateFile, owner: 'utilizer' });
  if (fixture) {
    utilizer.update((ledger, state) => {
      state.fixture = fixture;
      state.maxKg = fixture.parameters.receiver.maxKg;
      return null;
    });
  }
  const server = createJsonServer(async ({ method, url, body }) => {
    const action = `${method} ${url.pathname}`;
    switch (action) {
      case 'GET /health':
        return { body: { ok: true, role: 'utilizer', revision: utilizer.state.revision,
          centreOnline: utilizer.state.centreOnline,
          pending: utilizer.ledger.outbox.filter((entry) => entry.state === 'pending').length } };
      case 'POST /receipt':
        return { body: { receipt: utilizer.receive(body ?? {}) } };
      case 'POST /cancel':
        return { body: { cancellation: utilizer.cancel(body ?? {}) } };
      case 'POST /credential':
        return { body: { credential: utilizer.credential(body ?? {}) } };
      case 'POST /correction':
        return { body: { correction: utilizer.correction(body ?? {}) } };
      case 'POST /commit':
        return { body: { commitment: utilizer.commit(body ?? {}) } };
      case 'GET /balance':
        return { body: utilizer.balance(Number(url.searchParams.get('physicalKg') ?? 0)) };
      case 'POST /sync': {
        utilizer.mergeSnapshot(body?.snapshot ?? body ?? {});
        const result = utilizer.localPlan(utilizer.state.fixture);
        return { body: { synced: true, plan: result } };
      }
      case 'GET /plan':
        return { body: utilizer.localPlan(utilizer.state.fixture) };
      case 'GET /ledger':
        return { body: utilizer.ledger };
      case 'POST /centre':
        utilizer.update((ledger, state) => {
          state.centreOnline = Boolean(body?.online);
          return null;
        });
        return { body: { centreOnline: utilizer.state.centreOnline } };
      case 'POST /outbox/ack': {
        utilizer.update((ledger) => ackOutbox(ledger, body.key, body.ack ?? {}));
        return { body: { pending: utilizer.ledger.outbox.length } };
      }
      case 'POST /flush': {
        if (!stationUrl) throw new TypeError('利用方未配置站端地址');
        utilizer.update((ledger, state) => { state.centreOnline = true; return null; });
        const result = await utilizer.flush(async (item) => {
          const response = await fetch(new URL('/sync-receipt', stationUrl), {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(item),
          });
          if (!response.ok) throw new Error(await response.text());
        });
        // 同步完成后把依据本账本重算的镜像推回站端。
        const mirror = await fetch(new URL('/utilizer-mirror', stationUrl), {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ledger: utilizer.ledger }),
        });
        return { body: { ...result, mirror: mirror.ok } };
      }
      default:
        return { status: 404, body: { error: `${action} 未定义` } };
    }
  });
  server.listen(port, host);
  await once(server, 'listening');
  return {
    port: server.address().port,
    utilizer,
    async close() { await new Promise((resolve) => server.close(resolve)); },
  };
}
