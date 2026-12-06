# 迟滞计量与接收对账

两条模拟线把捕集气送入同一个缓冲回路。旧线用旧表按代次报累计体积，
新线用新表报已温压修正的质量及覆盖区间。改道后管路滞留和缓冲残量会
让生产线登记的捕集量与利用方实际接到的量错开，不能按同一分钟硬配。

本仓库是三端可分开运行的合成台架：

* **设备台** `tools/device.mjs` —— 原有 line/binary/udp 协议，按代次回读；
* **站端** `src/station.mjs` 的 `startStation` —— 归档来件、登记批次与接法、评估；
* **利用方** `src/station.mjs` 的 `startUtilizer` —— 独立本地账本，实收、取消、凭据与更正。

全部合成、只监听 127.0.0.1，不连接工艺设备。

## 运行

Node.js 22.14.0，无第三方依赖。

```sh
npm test                 # 设备协议、区间核心、三端集成
npm run fixture          # 只起设备台并公布端口
npm run scenario         # 单进程演示：共用/分流两种配置、合并请求、分界更正
npm run rehearse         # 设备台 + 站端 + 利用方，换批号实际改道、接收、对账
```

三端分开启动：

```sh
node tools/serve.mjs bench --ports-file /tmp/bench.json
node tools/serve.mjs station --bench /tmp/bench.json --state /tmp/station.json
node tools/serve.mjs utilizer --state /tmp/utilizer.json --station http://127.0.0.1:<站端端口>
```

每个进程首行公布自己的端口。中心断开后利用方仍按最后一次快照的已承诺
区间在本地受理和实签；恢复后 `POST /flush` 幂等补发，站端按 key 去重。

## 核心口径

* 旧表首段没有前值，不给质量；只对同一代次相邻累计做差，带半单位不确定度。
* 新表 `kg` 是本段已修正质量，`t` 是覆盖区间；组分只给上下限时不收窄质量。
* 共用缓冲的每批上下界与共享总量分开记：总量只计一次。可行最小之和
  （场景里 31）是可按批立即证明的量，其余（11）在第二组分界前不得按批计入。
* 分流后先到一路可在窗口内独立称量；后到一路按飞行时间查关窗，实物留在支路。
* 收货仓 `maxKg` 是硬上限；独立接收、共用部分和开放承诺都占同一上限。
* 已出具的凭据按原计量与范围回查，不删面额；后续证据改变归属时发更正，
  可用余额按“物理可证明且已实收”收口。

场景参数与来件见 [fixtures/scenario.json](../fixtures/scenario.json)，
设备协议见 [docs/terminals.md](terminals.md)，两套配置与合并请求的取舍见
[docs/custody.md](custody.md)。
