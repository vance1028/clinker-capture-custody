// 台架换批号重演：用站端与利用方真实 HTTP 端口跑一遍改道、接收与对账。
// 设备台独立启动，站端连台架，利用方连站端；三者都只监听 127.0.0.1。
//
//   node tools/rehearse.mjs [--fixture ...] [--state-dir ...]
//
// 结束后打印 JSON 摘要；不保留状态文件时可传 --ephemeral。
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openBench } from './device.mjs';
import { startStation, startUtilizer, BenchController } from '../src/station.mjs';

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const fixture = JSON.parse(await readFile(
  arg('fixture', new URL('../fixtures/scenario.json', import.meta.url).pathname), 'utf8'));
const dir = await mkdtemp(join(tmpdir(), 'custody-rehearsal-'));
const bench = await openBench(fixture);
const station = await startStation({ fixture, bench, port: 0,
  stateFile: join(dir, 'station.json') });
const utilizer = await startUtilizer({ fixture, port: 0, stateFile: join(dir, 'utilizer.json'),
  stationUrl: `http://127.0.0.1:${station.port}` });
const controller = new BenchController(bench.addresses.controller);
const control = await controller.connect();

const post = async (port, path, body) => {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error ?? `${response.status}`);
  return payload;
};
const get = async (port, path) => (await fetch(`http://127.0.0.1:${port}${path}`)).json();

const report = { steps: [] };
const step = (name, detail) => report.steps.push({ name, ...detail });

try {
  // 1. 关窗前，利用方拿到快照并对独立路 C 作出承诺。
  const before = (await get(station.port, '/snapshot')).snapshot;
  await post(utilizer.port, '/sync', { snapshot: before });
  const commitment = await post(utilizer.port, '/commit',
    { scope: ['C'], kg: 17, basis: 'window-promise', at: 109 });
  step('关窗前承诺', { commitment: commitment.commitment });

  // 2. 台架推进到改道后；阀实际到位 104，飞行时间 107~111。
  await control.request({ op: 'advance', to: 109 });
  const evaluation = (await get(station.port, '/evaluate')).assessment;
  step('改道实效', { valve: evaluation.valve, bin: evaluation.bin });

  // 3. 计量员换一组批号并改接法。
  await post(station.port, '/register', { batch: 'A2', branch: 'late', kgBand: [15, 26] });
  await post(station.port, '/register', { batch: 'B2', branch: 'early', kgBand: [16, 27] });
  await post(station.port, '/pattern', { pattern: 'separate' });
  const merged = await post(station.port, '/requests',
    { id: 'rehearsal-1', scope: ['A2', 'B2', 'C'], windowEnd: 112 });
  step('换批号并登记接法', { request: merged.request, config: (await get(station.port, '/health')).ok });

  // 4. 利用方独立实收：先按合并请求收到共用总量，再收独立路承诺量。
  const bulk = await post(utilizer.port, '/receipt', {
    idempotencyKey: 'r-bulk', scope: ['A', 'B'], kg: 42, basis: 'combined-bulk', at: 109,
    window: [100, 112] });
  const independent = await post(utilizer.port, '/receipt', {
    idempotencyKey: 'r-c', scope: ['C'], kg: 17, basis: 'independent', at: 109,
    window: [100, 112] });
  step('利用方实收', { bulk: bulk.receipt, independent: independent.receipt });

  // 实收先同步到站端镜像；站端评估按镜像账本回查，不替利用方签收。
  await post(station.port, '/utilizer-mirror', { ledger: await get(utilizer.port, '/ledger') });

  // 5. 凭据按原计量与范围出具；第二组分界到达后更正，再出批次凭据。
  const credential = await post(utilizer.port, '/credential',
    { receiptIds: [bulk.receipt.id], scope: ['A', 'B'], kg: 42, basis: 'combined-bulk' });
  step('总量凭据', { credential: credential.credential });

  await control.request({ op: 'advance', to: 112 });
  await control.request({ op: 'inject', device: 'sensor', kind: 'componentBoundary',
    body: { batch: 'A', kg: [15, 26], t: [107, 111], source: 'second-fraction' } });
  // 站端从台架回读这条分界证据，再用同一档案与本地账本镜像算拆批。
  const after = (await get(station.port, '/evaluate')).assessment;
  const split = after.credentials.combined.next.afterBoundary;
  const correction = await post(utilizer.port, '/correction',
    { credentialId: credential.credential.id, deltaKg: -31, reason: '第二组分界，按可行最小拆批' });
  step('第二组分界后更正', { split, correction: correction.correction });

  // 6. 已实收改变下一张凭据：分流配置下先到 B 已称量，A 尚在支路；
  //    收货仓余量被 59 占用，下一张只能按剩余空间与剩余批次上界主张。
  const impact = after.credentials.separate;
  step('下一张凭据受已实收影响', {
    receivedKg: impact.receivedKg, issuedKg: impact.issuedKg, availableKg: impact.availableKg,
    binHeadroomKg: impact.bin.headroomKg, next: impact.next,
  });

  // 7. 利用方重启后凭据与余额仍可回查。
  await utilizer.close();
  const restarted = await startUtilizer({ fixture, port: 0, stateFile: join(dir, 'utilizer.json'),
    stationUrl: `http://127.0.0.1:${station.port}` });
  const ledger = await get(restarted.port, '/ledger');
  const balance = await get(restarted.port, '/balance?physicalKg=59');
  step('重启后回查', { receipts: ledger.receipts.length, credentials: ledger.credentials.length,
    corrections: ledger.corrections.length, balance });
  await restarted.close();

  report.reconciliation = after.reconciliation;
  report.gaps = (await get(station.port, '/evaluate')).gaps;
  process.stdout.write(JSON.stringify(report, null, 1) + '\n');
} finally {
  control.close();
  await utilizer.close().catch(() => {});
  await station.close();
  await bench.close();
  await rm(dir, { recursive: true, force: true });
}
