---
title: 一次离奇的网络卡顿修复
published: 2026-12-15
pinned: false
description: "我的 NAS 上的 Tailscale 接管了我的校园网转发，但是即使我在校内，我仍然每隔几十秒就会卡顿一次，终于排查到了令人匪夷所思的源头。"
tags: ["Tailscale", "网络", "Linux", "WOL", "排查"]
image: ./125577362_p0.png
category: Linux
---

为了不在校内校外维护两套分流规则，我让 NAS 通过 Tailscale 广播了校园网段的路由，笔记本接受这些路由后，所有校园网流量都按统一拓扑经过 NAS 转发。这样确实省心，但很快出现了一个很烦人的现象：

> 即使笔记本就坐在校园网里，SSH 还是会每隔几十秒卡一下。

这篇文章记录一下完整的排查过程。最后抓到的根因，是一个和网络路径本身几乎毫无关系的 NAS 应用。

## 症状与初步定位

先从最直接的链路看起：从笔记本分别测试经过 NAS 的路径和校园网直连路径。

```text
直连校园网主机：0% packet loss，平均约 6 ms
经过 NAS 转发：  0% 起步，但每隔 20 秒会连续丢 2~3 个 ping，平均延迟 70 ms 左右
```

`ip route get` 显示校园网目标命中了 Tailscale 路由表，`traceroute` 的第一跳是 NAS 的 Tailscale 地址，然后才进入校园网网关。也就是说，流量确实在绕 NAS。

这一步确认了拓扑，但还不能解释为什么“每隔一会儿卡一次”。毕竟绕路只会稳定增加延迟，不应该周期性丢包。

排查过程中排除了不少方向：

- **Tailscale 的 DERP / STUN / UDP 打洞**：日志里确实有 DERP 超时和 STUN 报错，但直连 NAS 的路径本身也会周期抖动，而且 `tailscale ping` 显示两端是直接连接。
- **NAT、UPnP、DMZ、端口映射**：关掉 DMZ、测试不同的 NAT 映射端口后，丢包依旧。
- **Wi-Fi 省电 / 漫游**：校园网直连路径偶尔有 20 ms 级别的小尖峰，但没有 2~3 秒的连续丢包。
- **Tailscale DNS 的 DoH 泄漏**：校园网封了直连 443，而 Tailscale 会把常见的公共 DNS 自动升级成 DoH，结果 NAS 上攒了约 2000 个 `SYN-SENT` 状态的 socket。临时设置 `tailscale set --accept-dns=false` 后 socket 确实排干净了，但周期性丢包完全没有变化，随后恢复了原配置。这是一个独立问题，不是这次卡顿的根因。

真正有价值的线索来自对时间的观察：丢包不是随机的，而是**严格卡在墙钟时间的每 20 秒一次**，大约发生在每分钟的 `:02`、`:22`、`:42` 附近。

## 每 20 秒一次的丢包

用带时间戳的 ping 跑了一段时间：

```bash
ping -D -i 1 <nas-tailscale-ip>
```

缺失的包总是连续 2~3 个，例如：

```text
02:30:02
02:30:03
02:30:04
```

中间安静 20 秒，然后下一轮继续丢。

接着在 NAS 上用 `tailscale debug capture` 抓 TUN 上的 ICMP 包。可以看到 ping 请求已经到达 NAS 的 TUN，但本该返回的 echo reply 根本没出现在 TUN 的 `FromLocal` 方向；也就是说包不是丢在 Wi-Fi 或路由器上，而是在 NAS 本机生成/输出阶段就没了。

再盯 NAS 的 `/proc/net/snmp`，在每个 20 秒周期里都能看到一次非常整齐的突发：

| 计数器 | 一次 20 秒突发内的增量（约 0.3 秒窗口） |
|---|---:|
| `Ip OutRequests` | +4098 |
| `Ip OutDiscards` | +2789 |
| `Icmp OutDestUnreachs` | +16 |
| `Icmp OutRateLimitGlobal` | +881 |

累计值也很夸张：NAS 启动以来 `OutDestUnreachs` 约 4000 万，`OutRateLimitGlobal` 约 2.47 亿。

`OutRateLimitGlobal` 是 Linux 全局 ICMP 限速器丢弃的 ICMP 包计数。问题在于，Linux 的 ICMP echo reply 也要经过全局令牌桶检查：`icmp_reply()` 会调用 `icmpv4_global_allow()`，然后才决定能不能发。

所以链路就串起来了：

1. NAS 每隔 20 秒产生一次几千个包的突发；
2. 突发里伴随大量 ICMP 错误 / 不可达流量；
3. 全局 ICMP 令牌桶被瞬间打满；
4. 正常发给笔记本的 ping echo reply 也被限速丢掉，于是表现为连续 2~3 秒丢包；
5. TCP 连接可以靠重传恢复，但 SSH 交互就会明显卡顿。

在接口计数上还注意到：大量丢弃发生在几个**已经 DOWN 的 Docker bridge** 上，每次突发都有几百个包被丢向这些根本不存在的网桥；同时有线和无线两个物理网卡上也各自出现过约 250 个包/次的小爆发。

## 源头：每 20 秒扫一遍全部网卡的 WOL 应用

最后顺着“谁在每 20 秒发几千个包”去查 NAS 上的进程，发现了这个：

```text
/vol1/@appcenter/wol/target/wol-server -port 58009
```

它来自 NAS 应用中心里的 Wake-on-LAN（WOL）应用，运行时用户是 `wol`，看似只是给一台 `192.168.1.x` 的 PC 做远程开机。但应用目录里直接带了源码，打开一看非常直白：

```go
// main.go
func (a *App) startScheduler() {
    ticker := time.NewTicker(20 * time.Second)

    go a.updateDeviceStatus()

    for range ticker.C {
        // 检查定时开机任务...
        a.updateDeviceStatus()
    }
}
```

`updateDeviceStatus()` 里的逻辑是为了更新设备在线状态，调用 `populateARPCache()`。而 `scanner.go` 里的 `populateARPCache()` 会先调用 `getLocalIPs()`，拿到这台 NAS 上**所有网卡的本地 IP**，然后对每个 IP 所在的 `/24` 网段逐个发送 UDP 扫描包来填充 ARP 缓存。

问题就出在“所有网卡的本地 IP”：

- 有线校园网 IP；
- 无线校园网 IP；
- Tailscale 地址；
- **多个 UP 的 Docker bridge**；
- **多个已经 DOWN 的 Docker bridge**。

日志 `/vol1/@appdata/wol/info.log` 里每 20 秒固定出现一次：

```text
Scanning subnet: 192.168.1.0/24
Scanning subnet: 10.20.x.0/24
Scanning subnet: 172.20.0.0/24
Scanning subnet: 172.22.0.0/24
...
Scanning subnet: 100.x.x.0/24
UDP broadcast sweep completed
```

一数正好是 16 个 `/24`，每个网段约 254 个地址，合计约 4000 个包——和前面 `/proc/net/snmp` 里 `OutRequests +4098` 的突发完全对得上。那些已经 DOWN 的 Docker 网桥没有承载任何容器，但 WOL 照样往上面扫，于是包全部在 `dev_queue_xmit` 阶段被丢弃。

更离谱的是，`devices.json` 里其实只配置了一台设备，而且在线状态还是 `false`。这个应用没有任何“只扫物理网卡”或“只扫指定网段”的配置，20 秒定时器无条件执行。卸载前它的 `info.log` 已经涨到了约 355 MB。

## 修复与验证

处理方式很简单：在 NAS 的应用中心停用并卸载 WOL 应用。

停用日志：

```text
2026/12/15 02:36:00 - send TERM signal to PID:...
2026/12/15 02:36:01 - process killed...
```

确认状态：

```text
wol-server: NOT RUNNING
port 58009: not listening
```

然后重新做 45 秒 ping 验证：

| 目标 | 结果 | 延迟 |
|---|---|---|
| NAS 的 Tailscale 地址 | 45/45，0% 丢包 | min 2.2 / avg 6.8 / max 23.4 ms |
| 经 NAS 转发的校园网主机 | 45/45，0% 丢包 | min 3.4 / avg 4.8 / max 8.8 ms |

没有超过 30 ms 的尖峰。NAS 监控面板上原本周期性出现的网络流量尖峰和存储写入尖峰也一起消失了。

卸载后旧的 `/vol1/@appdata/wol/info.log` 还留在磁盘上，约 355 MB，可以手动清理。

## 几点教训

- **周期性、贴墙钟的故障优先怀疑定时器**。随机丢包和严格每 20 秒丢一次，排查方向完全不同。
- **内核计数器比 ping 本身更有信息量**。`OutDiscards`、`OutDestUnreachs`、`OutRateLimitGlobal` 能直接指出“包是在本机哪一层被丢的”。
- **ICMP echo reply 也会被全局限速**。当机器上存在 ICMP 突发时，哪怕你只发 1 个包/秒，正常 ping 也可能被 `icmp_msgs_per_sec` 顺带丢掉。
- **检查已经 DOWN 的接口**。这台 NAS 上停掉的 Docker 网络留下了十几个 DOWN bridge，应用扫描本地 IP 时把它们也算进去了，这是突发流量被大量丢弃的重要来源。
- **遇到不明流量，看看应用目录里有没有源码**。这次 `wol-server` 的 `main.go` / `scanner.go` 就放在应用目录里，直接确认了 20 秒定时器和全接口 `/24` 扫描逻辑。

至于 Tailscale 那边：NAS 广播校园网段、笔记本接受路由的拓扑本身还在正常工作；修掉 `wol-server` 之后，经 NAS 转发到校园网的延迟和丢包都正常了。那个 DoH `SYN-SENT` 泄漏属于另一个独立问题，后续可以通过调整 tailnet 的 DNS 解析器或关闭 NAS 的 `accept-dns` 单独处理。

> 封面来自 [画师 紅茶マジ太郎](https://www.pixiv.net/users/81218546) 的 [鏡音17th!](https://www.pixiv.net/artworks/125577362)。
>
> ![鏡音17th!](./125577362_p0.png)
