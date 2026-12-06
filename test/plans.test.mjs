// 方案核心测试：旧表差分、新表覆盖、共享缓冲可行归属、到达窗口、
// 称量上限、合并请求与凭据更正。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { deriveLegacyTotal, deriveNewMeter, feasibleShares, arrivalCoverage,
  arrivalFor, visibleCapacity, allocateInOrder, credentialBalance } from '../src/metering.mjs';
import { emptyLedger, issueReceipt, issueCredential, correctCredential,
  cancelReceipt, commit, ledgerBalance } from '../src/ledger.mjs';
import { evaluate, materialise, requestPlan } from '../src/plans.mjs';
import { normalise } from '../src/archive.mjs';
import { archiveFromRecords } from '../src/plans.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/scenario.json', import.meta.url)));

test('旧表首段不推质量，后段按代次差分保留半单位不确定度', () => {
  const first = deriveLegacyTotal({ body: { batch: 'A', t: [85, 89], total: 4061 }, previous: null, boot: 2 });
  assert.equal(first.known, false);
  assert.equal(first.low, null);
  const second = deriveLegacyTotal({ body: { batch: 'A', t: [89, 94], total: 4081 }, previous: { total: 4061 }, boot: 2 });
  assert.deepEqual([second.low, second.high], [19.5, 20.5]);
  assert.throws(() => deriveLegacyTotal({
    body: { batch: 'A', t: [94, 106], total: 4000 }, previous: { total: 4081 }, boot: 2 }), /累计回退/);
});

test('新表质量是点值，覆盖区间不虚构不确定度', () => {
  const flow = deriveNewMeter({ batch: 'B', t: [93, 97], kg: 31 });
  assert.equal(flow.low, 31);
  assert.equal(flow.high, 31);
  assert.deepEqual(flow.coverage, [93, 97]);
  assert.throws(() => deriveNewMeter({ batch: 'B', t: [1, 2], kg: -1 }), /为负/);
});

test('共享缓冲：总量只计一次，安全量是可行最小之和', () => {
  const shares = feasibleShares([{ batch: 'A', band: [15, 26] }, { batch: 'B', band: [16, 27] }], 42);
  assert.equal(shares.safeKg, 31);
  assert.equal(shares.ambiguousKg, 11);
  assert.equal(shares.overCommitted, 11);
  for (const share of shares.shares) assert.ok(share.high <= share.bound[1]);
  assert.throws(() => feasibleShares([{ batch: 'A', band: [15, 26] }], 30), /不在各批上下界/);
});

test('阀位飞行时间决定下游何时看见新路径，关窗前的比例可算', () => {
  const arrival = arrivalFor({ at: 104, delayBand: [3, 7] }, fixture);
  assert.deepEqual(arrival, [107, 111]);
  assert.deepEqual(arrivalCoverage(arrival, 112), { state: 'all', ratio: 1 });
  assert.deepEqual(arrivalCoverage([114, 114], 112), { state: 'none', ratio: 0 });
  assert.deepEqual(arrivalCoverage([111, 115], 112), { state: 'partial', ratio: 0.25 });
});

test('称量上限按顺序分配，开放承诺占用同一容量', () => {
  const allocated = allocateInOrder([{ key: 'C', want: 17 }, { key: 'bulk', want: 42 }], 53);
  assert.equal(allocated.edges[0].amount, 17);
  assert.equal(allocated.edges[1].amount, 36);
  assert.equal(allocated.remaining, 0);
  const visible = visibleCapacity([15, 26], 70);
  assert.deepEqual([visible.low, visible.high, visible.available], [15, 26, 11]);
});

test('合并请求：共用配置可领到 59，分流配置只保住 36，独立路照常', () => {
  const ledger = emptyLedger();
  const model = normalise(materialise(fixture), fixture);
  const plan = requestPlan({ fixture, ledger, model,
    request: { id: 'merged', scope: ['A', 'B', 'C'], windowEnd: 112 } });
  assert.equal(plan.patterns.combined.receivableKg, 59);
  assert.equal(plan.patterns.combined.stillInBufferKg, 0);
  assert.equal(plan.patterns.combined.deferredKg, 42);
  assert.equal(plan.patterns.combined.perBatchProvableKg, 31);
  assert.equal(plan.patterns.separate.receivableKg, 36);
  assert.equal(plan.patterns.separate.stillInBranchKg, 23);
  assert.equal(plan.patterns.independent.receivableKg, 17);
  const late = plan.patterns.separate.edges.find((edge) => edge.key === 'branch:late');
  assert.equal(late.state, 'window');
  assert.equal(late.amountKg, 0);
});

test('独立路承诺仍占同一称量上限，不因共用配置而越过 maxKg', () => {
  const ledger = emptyLedger();
  commit({ ledger, scope: ['C'], amountKg: 17, basis: 'promise' });
  const model = normalise(materialise(fixture), fixture);
  const plan = requestPlan({ fixture, ledger, model,
    request: { id: 'merged', scope: ['A', 'B', 'C'], windowEnd: 112 } });
  // 承诺已从可用余量中扣除；独立 17 先兑现，共用部分只能用到剩余 53，
  // 合计 59 不超过收货仓 70；开放承诺在受理后转为已结算，不再重复占用。
  assert.equal(plan.bin.headroomKg, 53);
  assert.equal(plan.patterns.combined.receivableKg, 59);
  assert.equal(plan.bin.reservedKg, 17);
  // 共用 42 与独立 17 合计 59，仍在称量上限内，因此缓冲没有剩余实物。
  assert.equal(plan.patterns.combined.stillInBufferKg, 0);
  // 各份可领量之和 59 已含承诺的 17；承诺兑现后转为已结算，
  // 收货仓总占用为 59，不超过 70，不会把承诺与兑现重复相加。
  const occupiedAfter = plan.bin.settledKg + plan.patterns.combined.receivableKg;
  assert.ok(occupiedAfter <= fixture.parameters.receiver.maxKg, '承诺兑现后总占用不超过称量上限');
});

test('已出具凭据可回查；更正不删面额，只压可用余额', () => {
  const ledger = emptyLedger();
  const bulk = issueReceipt({ ledger, scope: ['A', 'B'], amountKg: 42, basis: 'combined-bulk' });
  const credential = issueCredential({ ledger, receiptIds: [bulk.id], scope: ['A', 'B'],
    amountKg: 42, basis: 'combined-bulk' });
  assert.equal(credential.amountKg, 42);
  const after = credentialBalance({ physicalKg: 59, issued: [{ amount: 42 }] });
  assert.equal(after.availableKg, 17);
  correctCredential({ ledger, credentialId: credential.id, deltaKg: -41, reason: '第二组分界' });
  const corrected = ledgerBalance(ledger, 59);
  assert.equal(corrected.issuedKg, 42);
  assert.equal(corrected.correctedKg, -41);
  assert.equal(corrected.availableKg, 58);
  assert.equal(credential.state, 'corrected');
  assert.equal(credential.amountKg, 42, '面额保持可回查');
});

test('实收可取消且取消不回改原凭据记录', () => {
  const ledger = emptyLedger();
  const receipt = issueReceipt({ ledger, scope: ['C'], amountKg: 17, basis: 'independent' });
  const cancellation = cancelReceipt({ ledger, receiptId: receipt.id, reason: '重复上报' });
  assert.equal(cancellation.amountKg, 17);
  assert.equal(receipt.state, 'cancelled');
  assert.equal(ledgerBalance(ledger, 59).issuedKg, 0);
  assert.throws(() => cancelReceipt({ ledger, receiptId: receipt.id }), /已取消/);
});

test('第二组分界后按可行最小量出批次凭据，未归属部分不进凭据', () => {
  const ledger = emptyLedger();
  const bulk = issueReceipt({ ledger, scope: ['A', 'B'], amountKg: 42, basis: 'combined-bulk' });
  issueCredential({ ledger, receiptIds: [bulk.id], scope: ['A', 'B'], amountKg: 42 });
  const evaluation = evaluate({ fixture, ledger, boundary: { kg: [15, 26] } });
  const split = evaluation.credentials.combined.next.afterBoundary;
  assert.equal(split.shares.safeKg, 31);
  assert.equal(split.batchCredentials.find((entry) => entry.batch === 'A').amountKg, 15);
  assert.equal(split.batchCredentials.find((entry) => entry.batch === 'B').amountKg, 16);
  // 每批凭据只取可行最小量，不能按各自上界 26/27 出具。
  const totalCertified = split.batchCredentials.reduce((total, entry) => total + entry.amountKg, 0);
  assert.equal(totalCertified, 31);
  assert.equal(split.shares.ambiguousKg, 11);
});

test('档案保留旧表未知段、来源与缓冲区间对账，不把来源量重复计入共享总量', () => {
  const evaluation = evaluate({ fixture, ledger: emptyLedger() });
  const row = evaluation.reconciliation.rows.find((entry) => entry.batch === 'A');
  assert.deepEqual(row.sourceKg, [29, 31]);
  assert.equal(row.segments.length, 2);
  assert.equal(evaluation.reconciliation.sharedTotalKg, 42);
  assert.equal(evaluation.reconciliation.safeKg, 31);
  const unknown = evaluation.reconciliation.oldMeterUnknown.map((entry) => entry.t);
  assert.deepEqual(unknown, [[85, 89]]);
});

test('archiveFromRecords 能重放真实台架回读记录', () => {
  const records = [
    { device: 'old', boot: 2, seq: 1, at: 89, kind: 'flow', body: { batch: 'A', t: [85, 89], total: 4061 } },
    { device: 'old', boot: 2, seq: 2, at: 94, kind: 'flow', body: { batch: 'A', t: [89, 94], total: 4081 } },
  ];
  const model = normalise(archiveFromRecords(records), fixture);
  assert.equal(model.flows[0].known, false);
  assert.deepEqual([model.flows[1].low, model.flows[1].high], [19.5, 20.5]);
});
