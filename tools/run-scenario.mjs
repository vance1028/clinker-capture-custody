// 现场演示：启动设备台、站端、利用方三个独立进程，用一组新批号实际改道、
// 接收与对账。默认全部合成、只监听 127.0.0.1。
//
//   node tools/run-scenario.mjs --fixture fixtures/scenario.json
//
// 输出逐项 JSON，便于人工核对：合并请求里哪几份真能领到、哪些实物仍在缓冲、
// 独立阀实效、已实收怎样改变下一张凭据。
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { openBench } from '../tools/device.mjs';
import { emptyLedger, commit, issueCredential, issueReceipt } from '../src/ledger.mjs';
import { evaluate, requestPlan, archiveFromRecords } from '../src/plans.mjs';
import { normalise } from '../src/archive.mjs';
import { ArchiveCollector, BenchClient, BenchController } from '../src/station.mjs';

const fixturePath = process.argv[2] ?? new URL('../fixtures/scenario.json', import.meta.url);
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));

const bench = await openBench(fixture);
const client = new BenchClient(bench.addresses, { fixture });
const controller = new BenchController(bench.addresses.controller);
const collector = new ArchiveCollector(fixture);
const control = await controller.connect();
const clients = new Map();
for (const profile of fixture.devices) clients.set(profile.id, await client.connect(profile.id));

const report = { steps: [] };
const step = (name, detail) => report.steps.push({ name, ...detail });

try {
  // 1. 推进到窗口开放前，读到旧线与新线各自持有的一段。
  await control.request({ op: 'advance', to: 100 });
  for (const profile of fixture.devices) await collector.poll(clients.get(profile.id), profile.id);
  step('窗口打开前已归档', {
    records: collector.records.map((record) => `${record.device}/${record.boot}/${record.seq} ${record.kind}`),
    gaps: collector.gaps,
  });

  // 2. 实际改道：阀位实效到位，飞行时间把下游看见新路径的时刻推到 107~111。
  await control.request({ op: 'advance', to: 109 });
  for (const profile of fixture.devices) await collector.poll(clients.get(profile.id), profile.id);
  const archive = archiveFromRecords(collector.records);
  const model = normalise(archive, fixture);
  const valve = model.valves.find((entry) => entry.actual);
  step('改道后阀位实效', {
    path: valve?.path, at: valve?.at, delayBand: valve?.delayBand,
    effective: valve?.effective, cutoff: fixture.parameters.window.cutoff,
  });

  // 3. 利用方在关窗前对独立路 C 作出承诺；它占了同一收货仓的称量上限。
  const ledger = emptyLedger();
  const committed = commit({ ledger, scope: ['C'], amountKg: 17, basis: 'window-promise', at: 109 });
  step('独立路承诺', { commitment: committed });

  // 4. 合并请求 A/B/C：两种配置各看到什么。
  const request = { id: 'acceptance-1', scope: ['A', 'B', 'C'],
    windowEnd: fixture.parameters.window.cutoff, at: fixture.parameters.window.cutoff };
  const plan = requestPlan({ fixture, ledger, model, request });
  step('合并请求', {
    request: plan.request, bin: plan.bin,
    combined: plan.patterns.combined, separate: plan.patterns.separate,
    independent: plan.patterns.independent,
  });

  // 5. 共用配置：按总量正式接收 42 kg，明确暂不用于批次凭据。
  const bulk = issueReceipt({ ledger, scope: ['A', 'B'], amountKg: 42,
    window: [100, 112], basis: 'combined-bulk', source: 'local' });
  const independentC = issueReceipt({ ledger, scope: ['C'], amountKg: 17,
    window: [100, 112], basis: 'independent', source: 'local' });
  step('共用配置实收', { bulk, independentC,
    note: '总量 42 的展开：31 kg 可按批证明，11 kg 待第二组分界才唯一归属。' });

  // 6. 用台架注入第二组分界，再对总量凭据发更正并拆出批次凭据。
  await control.request({ op: 'advance', to: 112 });
  await control.request({ op: 'inject', device: 'sensor', kind: 'componentBoundary',
    body: { batch: 'A', kg: [15, 26], t: [107, 111], source: 'second-fraction' } });
  await collector.poll(clients.get('sensor'), 'sensor');
  const boundary = collector.records.at(-1);
  const afterBoundary = evaluate({ fixture, ledger,
    archive: archiveFromRecords(collector.records), request,
    boundary: { batch: boundary.body.batch, kg: boundary.body.kg } });
  const credential = issueCredential({ ledger, receiptIds: [bulk.id], scope: ['A', 'B'],
    amountKg: 42, basis: 'combined-bulk', at: 112 });
  step('第二组分界后', {
    boundary: boundary.body,
    split: afterBoundary.credentials.combined.next.afterBoundary,
    credential: { id: credential.id, scope: credential.scope, amountKg: credential.amountKg },
    note: '批次凭据按可行最小量出具；总量凭据挂更正，不删面额。',
  });

  // 7. 分流配置：先到一路独立称量 19 kg；后到 23 kg 查关窗。
  const separateLedger = emptyLedger();
  const separatePlan = requestPlan({ fixture, ledger: separateLedger, model, request });
  step('分流配置', {
    branches: separatePlan.patterns.separate.edges,
    early: 'B 分支 19 kg 于 110 到达，可独立称量并保住归属。',
    late: 'A 分支 23 kg 于 114 到达，晚于关窗，实物仍在支路。',
    receivableKg: separatePlan.patterns.separate.receivableKg,
  });

  // 8. 独立路照常办理，但仍占同一称量上限；晚到分支受阻。
  step('独立路', { edge: separatePlan.patterns.independent.edges[0],
    note: '独立接收不经过共用缓冲，照常受理；C 的 17 kg 先在承诺内兑现。' });

  // 9. 汇总凭据与余额：已实收 59，已出具 42，可用 17（独立 C 另算）。
  const totalIssued = 42;
  const received = 42 + 17;
  step('凭据与余额', {
    receivedKg: received, issuedKg: totalIssued,
    availableKg: received - totalIssued,
    binHeadroomAfterKg: fixture.parameters.receiver.maxKg - received,
    nextCredential: afterBoundary.credentials.combined.next,
  });

  report.reconciliation = afterBoundary.reconciliation;
  report.gaps = collector.gaps;
  process.stdout.write(JSON.stringify(report, null, 1) + '\n');
} finally {
  control.close();
  await client.close();
  await bench.close();
}
