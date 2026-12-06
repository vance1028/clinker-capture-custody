// 利用方账本：独立实收、取消、凭据与更正。
// 中心断开时也只用本地持久文件；结算严格按“物理可证明量”收口，
// 已出具的凭据按原计量与范围回查，后续证据改变归属时发更正，不删旧凭据。
import { credentialBalance, round, sum } from './metering.mjs';

export function emptyLedger(owner = 'utilizer') {
  return {
    owner,
    revision: 0,
    receipts: [],       // 独立实收
    cancellations: [],  // 利用方取消
    credentials: [],    // 已出具凭据（含范围快照）
    corrections: [],    // 更正，不删除原凭据
    commitments: [],    // 窗口前对收货仓的承诺及占用
    outbox: [],         // 中心断开时待上传的独立实收/取消
    seen: {},           // 幂等键 -> 结果
  };
}

export function nextSeq(ledger, kind) {
  const count = ledger[kind].length + 1;
  return `${kind}-${String(count).padStart(4, '0')}`;
}

export function issueReceipt({ ledger, scope, amountKg, window: windowRange, at, basis, source = 'local' }) {
  const amount = round(amountKg);
  if (!(amount > 0)) throw new TypeError('实收数量必须为正');
  const receipt = {
    id: nextSeq(ledger, 'receipts'),
    scope: Array.isArray(scope) ? [...scope] : [scope],
    amountKg: amount,
    window: windowRange ? [...windowRange] : null,
    at: at ?? null,
    basis: basis ?? null,
    source,
    state: 'accepted',
  };
  ledger.receipts.push(receipt);
  return receipt;
}

export function cancelReceipt({ ledger, receiptId, reason, at }) {
  const target = ledger.receipts.find((receipt) => receipt.id === receiptId);
  if (!target) throw new TypeError(`找不到要取消的实收 ${receiptId}`);
  if (target.state === 'cancelled') throw new TypeError(`实收 ${receiptId} 已取消`);
  const cancellation = { id: nextSeq(ledger, 'cancellations'), receiptId,
    amountKg: target.amountKg, reason: reason ?? null, at: at ?? null, state: 'cancelled' };
  target.state = 'cancelled';
  ledger.cancellations.push(cancellation);
  return cancellation;
}

export function issueCredential({ ledger, receiptIds, scope, amountKg, basis, at }) {
  const amount = round(amountKg);
  if (!(amount > 0)) throw new TypeError('凭据数量必须为正');
  const referenced = ledger.receipts.filter((receipt) => receiptIds?.includes(receipt.id));
  if (receiptIds?.length && referenced.length !== receiptIds.length) throw new TypeError('凭据引用了不存在的实收');
  const credential = {
    id: `credential-${String(ledger.credentials.length + 1).padStart(4, '0')}`,
    scope: Array.isArray(scope) ? [...scope] : [scope],
    amountKg: amount,
    receipts: receiptIds ?? [],
    basis: basis ?? null,
    at: at ?? null,
    state: 'issued',
    corrections: [],
  };
  ledger.credentials.push(credential);
  return credential;
}

export function correctCredential({ ledger, credentialId, deltaKg, reason, evidence, at }) {
  const target = ledger.credentials.find((credential) => credential.id === credentialId);
  if (!target) throw new TypeError(`找不到要更正的凭据 ${credentialId}`);
  const delta = round(deltaKg);
  if (delta === 0) throw new TypeError('更正量不能为零');
  const correction = {
    id: `correction-${String(ledger.corrections.length + 1).padStart(4, '0')}`,
    credentialId, delta, reason: reason ?? null, evidence: evidence ?? null,
    at: at ?? null, kind: 'correction', active: true,
  };
  ledger.corrections.push(correction);
  target.corrections.push(correction.id);
  target.state = 'corrected';
  return correction;
}

// 余额只认物理可证明量。占用由“已出具凭据面额 + 有效更正”构成，
// 不由已实收量代替；实收决定的是物理可证明上限。
export function ledgerBalance(ledger, physicalKg, extraCorrections = []) {
  const accepted = ledger.receipts.filter((receipt) => receipt.state === 'accepted');
  const receivedKg = round(sum(accepted.map((receipt) => receipt.amountKg)));
  const corrections = [...ledger.corrections, ...extraCorrections];
  // 物理量不能超过已实际收到的量；调用方给的更大值只说明账面可证明量。
  const physical = round(Math.min(Math.max(0, physicalKg), Math.max(receivedKg, physicalKg)));
  const balance = credentialBalance({
    physicalKg: physical,
    issued: ledger.credentials.map((credential) => ({ amount: credential.amountKg })),
    corrections,
  });
  return { ...balance, receivedKg, acceptedReceipts: accepted.length,
    cancelledReceipts: ledger.receipts.length - accepted.length,
    credentials: ledger.credentials.length };
}

// 收货仓称量上限：已受理的独立实收 + 窗口前的开放承诺占用同一上限。
export function binOccupancy(ledger, maxKg) {
  const settled = sum(ledger.receipts.filter((receipt) => receipt.state === 'accepted')
    .map((receipt) => receipt.amountKg));
  const reserved = sum(ledger.commitments.filter((commitment) => commitment.state === 'open')
    .map((commitment) => commitment.amountKg));
  return { maxKg, settledKg: round(settled), reservedKg: round(reserved),
    headroomKg: round(Math.max(0, maxKg - settled - reserved)) };
}

export function commit({ ledger, scope, amountKg, basis, at }) {
  const amount = round(amountKg);
  if (!(amount > 0)) throw new TypeError('承诺数量必须为正');
  const commitment = { id: `commitment-${String(ledger.commitments.length + 1).padStart(4, '0')}`,
    scope: Array.isArray(scope) ? [...scope] : [scope], amountKg: amount,
    basis: basis ?? null, at: at ?? null, state: 'open' };
  ledger.commitments.push(commitment);
  return commitment;
}

export function enqueue(ledger, entry) {
  const key = entry.key ?? `${entry.type}:${entry.id}`;
  if (ledger.seen[key]) return ledger.seen[key];
  const item = { ...entry, key, state: 'pending', queuedAt: entry.queuedAt ?? Date.now() };
  ledger.outbox.push(item);
  ledger.seen[key] = { state: 'pending', outboxId: item.key };
  return item;
}

export function ackOutbox(ledger, key, result = {}) {
  const item = ledger.outbox.find((entry) => entry.key === key);
  if (!item) throw new TypeError(`发送队列里没有 ${key}`);
  item.state = 'acked';
  item.ack = result;
  ledger.seen[key] = { state: 'acked', outboxId: key };
  return item;
}
