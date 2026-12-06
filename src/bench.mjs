// 设备台：沿用原有 openBench，额外提供 client/socket 访问给站端。
// 只在这一层接 127.0.0.1 的真实端口；站端与利用方都可单独连接。
import { openBench } from '../tools/device.mjs';

export async function startBench(fixture) {
  const bench = await openBench(fixture);
  return {
    addresses: bench.addresses,
    async controller() {
      const { BenchController } = await import('./station.mjs');
      const controller = new BenchController(bench.addresses.controller);
      const control = await controller.connect();
      return { request: (message) => control.request(message), close: () => controller.close() };
    },
    async open(targets = fixture.devices.map((entry) => entry.id)) {
      const { BenchClient } = await import('./station.mjs');
      const client = new BenchClient(bench.addresses, { fixture });
      for (const device of targets) await client.connect(device);
      return client;
    },
    async close() { await bench.close(); },
  };
}
