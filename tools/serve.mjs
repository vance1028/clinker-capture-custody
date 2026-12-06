// 分开启动设备台、站端与利用方。每个角色一个进程，均只监听 127.0.0.1。
//
//   node tools/serve.mjs bench    [--fixture ...] [--ports-file ...]
//   node tools/serve.mjs station  --bench <addresses.json> [--state ...]
//   node tools/serve.mjs utilizer --fixture ... [--state ...] [--station http://...]
//
// 首行公布端口 JSON，进程退出时释放。用 Ctrl+C 停止。
import { readFile } from 'node:fs/promises';
import { writeFile } from 'node:fs/promises';
import { openBench } from './device.mjs';
import { startStation, startUtilizer } from '../src/station.mjs';

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const role = process.argv[2];
const fixturePath = arg('fixture', new URL('../fixtures/scenario.json', import.meta.url).pathname);
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
let running = null;

if (role === 'bench') {
  const bench = await openBench(fixture);
  const addresses = bench.addresses;
  running = { addresses, close: () => bench.close() };
} else if (role === 'station') {
  const addressesPath = arg('bench');
  if (!addressesPath) throw new TypeError('station 需要 --bench <设备台地址 JSON>');
  const addresses = JSON.parse(await readFile(addressesPath, 'utf8')).addresses;
  const station = await startStation({ fixture, bench: addresses, port: Number(arg('port', 0)),
    stateFile: arg('state') });
  running = { addresses: { station: station.port }, close: () => station.close(), station };
} else if (role === 'utilizer') {
  const utilizer = await startUtilizer({ fixture, port: Number(arg('port', 0)),
    stateFile: arg('state'), stationUrl: arg('station') });
  running = { addresses: { utilizer: utilizer.port }, close: () => utilizer.close(), utilizer };
} else {
  throw new TypeError('用法: node tools/serve.mjs bench|station|utilizer');
}

const portsFile = arg('ports-file');
const published = { role, addresses: running.addresses };
if (portsFile) await writeFile(portsFile, JSON.stringify(published));
process.stdout.write(JSON.stringify(published) + '\n');

const stop = async () => {
  await running.close();
  process.exit(0);
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
