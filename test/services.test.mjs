// end-to-end：三端分开运行，中心断开时利用方仍能实收并持久登记。
// 全部 127.0.0.1，合成数据。
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { openBench } from '../tools/device.mjs';
import { startStation, startUtilizer, BenchClient, ArchiveCollector } from '../src/station.mjs';
import { emptyLedger, issueReceipt } from '../src/ledger.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/scenario.json', import.meta.url)));

async function json(port, path, init = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    headers: { 'content-type': 'application/json' }, ...init,
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? `${response.status}`);
  return body;
}

test('三端分开启动，站端评估与利用方账本互不依赖', async () => {
  const bench = await openBench(fixture);
  const station = await startStation({ fixture, bench, port: 0 });
  const dir = await mkdtemp(join(tmpdir(), 'custody-'));
  const utilizer = await startUtilizer({ fixture, port: 0,
    stateFile: join(dir, 'utilizer.json'), stationUrl: `http://127.0.0.1:${station.port}` });
  try {
    const health = await json(station.port, '/health');
    assert.equal(health.role, 'station');
    const uHealth = await json(utilizer.port, '/health');
    assert.equal(uHealth.role, 'utilizer');
    const evaluated = await json(station.port, '/evaluate');
    assert.equal(evaluated.assessment.patterns.combined.receivableKg, 59);
    const receipt = await json(utilizer.port, '/receipt', { method: 'POST',
      body: JSON.stringify({ idempotencyKey: 'offline-1', scope: ['C'], kg: 17, at: 109,
        basis: 'independent' }) });
    assert.equal(receipt.receipt.amountKg, 17);
    const duplicate = await json(utilizer.port, '/receipt', { method: 'POST',
      body: JSON.stringify({ idempotencyKey: 'offline-1', scope: ['C'], kg: 17, at: 109 }) });
    assert.equal(duplicate.receipt.id, receipt.receipt.id, '同一幂等键不重复实收');
  } finally {
    await utilizer.close();
    await station.close();
    await bench.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('中心断开时利用方仍能在已承诺区间实收，重启后账本与前次凭据都在', async () => {
  const bench = await openBench(fixture);
  const station = await startStation({ fixture, bench, port: 0 });
  const dir = await mkdtemp(join(tmpdir(), 'custody-'));
  const file = join(dir, 'utilizer.json');
  let utilizer = await startUtilizer({ fixture, port: 0, stateFile: file,
    stationUrl: `http://127.0.0.1:${station.port}` });
  try {
    const snapshot = (await json(station.port, '/snapshot')).snapshot;
    await json(utilizer.port, '/sync', { method: 'POST', body: JSON.stringify({ snapshot }) });
    await json(utilizer.port, '/centre', { method: 'POST', body: JSON.stringify({ online: false }) });
    const committed = await json(utilizer.port, '/commit', { method: 'POST',
      body: JSON.stringify({ scope: ['C'], kg: 17, basis: 'window-promise' }) });
    assert.equal(committed.commitment.state, 'open');
    const first = await json(utilizer.port, '/receipt', { method: 'POST',
      body: JSON.stringify({ idempotencyKey: 'c-1', scope: ['C'], kg: 17, basis: 'independent' }) });
    const plan = await json(utilizer.port, '/plan');
    assert.equal(plan.source, 'last-snapshot');
    assert.ok(plan.plan.patterns, '断开时仍按上次快照给出可收区间');

    await utilizer.close();
    utilizer = await startUtilizer({ fixture, port: 0, stateFile: file,
      stationUrl: `http://127.0.0.1:${station.port}` });
    const ledger = await json(utilizer.port, '/ledger');
    assert.equal(ledger.receipts.length, 1);
    assert.equal(ledger.receipts[0].id, first.receipt.id);
    assert.equal(ledger.owner, 'utilizer');
    // 重启后仍可在断开状态继续实收；补发注入到待发队列。
    const second = await json(utilizer.port, '/receipt', { method: 'POST',
      body: JSON.stringify({ idempotencyKey: 'c-2', scope: ['A', 'B'], kg: 42,
        basis: 'combined-bulk' }) });
    assert.equal(second.receipt.amountKg, 42);
    const after = await json(utilizer.port, '/ledger');
    assert.equal(after.receipts.length, 2);
    assert.equal(after.outbox.filter((entry) => entry.state === 'pending').length, 2);

    // 恢复在线后补发待发队列，站端幂等接收；重复补发不重复记账。
    await json(utilizer.port, '/centre', { method: 'POST', body: JSON.stringify({ online: true }) });
    const flushed = await json(utilizer.port, '/flush', { method: 'POST' });
    assert.ok(flushed.sent >= 2);
    const flushed2 = await json(utilizer.port, '/flush', { method: 'POST' });
    assert.equal(flushed2.sent, 0, '已确认的补发不再重复');
    const synced = await json(station.port, '/health');
    assert.ok(synced.ok);
  } finally {
    await utilizer.close();
    await station.close();
    await bench.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('台架改道与第二组分界经站端回读后能给出更正后的下一张凭据', async () => {
  const bench = await openBench(fixture);
  const station = await startStation({ fixture, bench, port: 0 });
  const dir = await mkdtemp(join(tmpdir(), 'custody-'));
  const utilizer = await startUtilizer({ fixture, port: 0, stateFile: join(dir, 'u.json'),
    stationUrl: `http://127.0.0.1:${station.port}` });
  try {
    // 先把台架推进到改道之后，再登记新批号并改接法。
    const { BenchController } = await import('../src/station.mjs');
    const controller = new BenchController(bench.addresses.controller);
    const control = await controller.connect();
    await control.request({ op: 'advance', to: 109 });
    controller.close();
    await json(station.port, '/register', { method: 'POST',
      body: JSON.stringify({ batch: 'A2', branch: 'late', kgBand: [15, 26] }) });
    await json(station.port, '/pattern', { method: 'POST',
      body: JSON.stringify({ pattern: 'separate' }) });
    const accepted = await json(station.port, '/requests', { method: 'POST',
      body: JSON.stringify({ id: 'acceptance-2', scope: ['A', 'B', 'C'], windowEnd: 112 }) });
    assert.equal(accepted.request.stage, 'accepted');
    const evaluation = await json(station.port, '/evaluate');
    assert.equal(evaluation.assessment.valve.actual, true);
    assert.equal(evaluation.assessment.valve.effective[1], 111);
    // 利用方实收共用总量与独立量，再发凭据与更正。
    await json(utilizer.port, '/receipt', { method: 'POST', body: JSON.stringify({
      idempotencyKey: 'bulk-2', scope: ['A', 'B'], kg: 42, basis: 'combined-bulk' }) });
    await json(utilizer.port, '/receipt', { method: 'POST', body: JSON.stringify({
      idempotencyKey: 'c-2', scope: ['C'], kg: 17, basis: 'independent' }) });
    const credential = await json(utilizer.port, '/credential', { method: 'POST',
      body: JSON.stringify({ receiptIds: ['receipts-0001'], scope: ['A', 'B'], kg: 42 }) });
    const correction = await json(utilizer.port, '/correction', { method: 'POST',
      body: JSON.stringify({ credentialId: credential.credential.id, deltaKg: -31,
        reason: '第二组分界' }) });
    assert.equal(correction.correction.delta, -31);
    const balance = await json(utilizer.port, '/balance?physicalKg=59');
    // issuedKg 是凭据面额（42），不是已实收量（59）；两者不能混用。
    assert.equal(balance.issuedKg, 42);
    // 已实收 59；凭据面额 42 与更正 -31 合计占用 11，剩余可主张 48。
    assert.equal(balance.correctedKg, -31);
    assert.equal(balance.availableKg, 48);
  } finally {
    await utilizer.close();
    await station.close();
    await bench.close();
    await rm(dir, { recursive: true, force: true });
  }
});
