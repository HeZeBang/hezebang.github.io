---
title: "九坤大模型性能优化挑战赛决赛复盘：8×H200 上 320B 推理模型的极限加速"
published: 2026-12-27
pinned: false
description: "从 355 到 1,526 分的冠军之路：在 8×H200、1,200 秒冷启动、600 秒高吞吐推理与 1 MB 代码体积约束下，通过 In-Think 自蒸馏、2×(TP=4, B=1) 自研引擎与多 Agent 治理将得分从 355 推至 1,526（提前 30 秒打完 2,197 题），并横向调研官方栈及亚军 pixeli、季军 xieTwim 开源方案。"
tags: ["AI Infra", "LLM Inference", "MoE", "Hopper", "CUDA", "Multi-Agent"]
image: ./HZ8-4mjbkAA9h1a.jpg
category: AI Infra
---

在单机 8×H200、冷启动 20 分钟、正式推理 10 分钟、代码包不超过 1 MB 的硬约束下，我们 **募集卡队**（顾国勤 Guoqin Gu、贺泽邦 Zebang He、刘补石 Bushi Liu）在九坤 × IQuest 大模型性能优化挑战赛决赛的 8 小时冲刺里，把 320B 数学推理模型 `IQuest-Q1` 从 355 分推到了 **1,526 / 2,197 分**（69.46% 准确率，570.173 秒提前完赛，双路聚合解码吞吐 **1,412.6 tok/s**，单题平均输出从 1,515.9 压缩至 347.8 词元）。

相关开源归档与参考：

- 冠军代码仓库：[HeZeBang/mujicard-iquest-inference-challenge](https://github.com/HeZeBang/mujicard-iquest-inference-challenge)
- 队友原版复盘：[Quark's Lunar Room · jiukun-finals](https://negativegluon.github.io/posts/jiukun-finals/)
- 团队战报：[LinkedIn Post](https://www.linkedin.com/feed/update/urn:li:activity:7538242604291956737/)
- 官方赛题仓库：[chenwenxiaolive/iquest-inference-challenge](https://github.com/chenwenxiaolive/iquest-inference-challenge)
- 官方推文：[九坤投资招聘微信公众号](https://mp.weixin.qq.com/s/ipMuFgcdUiO4zdgJDBXbWQ)

## 一、赛题要求与为什么会卡在 355 分

[决赛题目](https://github.com/chenwenxiaolive/iquest-inference-challenge/blob/main/docs/problem-statement.zh-CN.md)要求在一台 **8×H200**（单卡 141 GB 显存、4.8 TB/s 带宽，整机 1.128 TB 显存、38.4 TB/s 带宽）上，为 320B 的稀疏混合专家模型 `IQuest-Q1` 搭一个 OpenAI 兼容的推理服务，在 **600 秒**内尽可能多地答对 **2,197 道英文数学题**。

### 模型结构与硬约束

- **88 层混合注意力**：第 0 层是普通全连接层 + 全注意力；第 1–84 层每 4 层为“1 层全注意力 + 3 层滑动窗口注意力（窗口 4,096）”；第 85–87 层再放 3 层全注意力。合计 25 层全注意、63 层滑窗，同时支持可学习的**注意力汇（Sink）**——相当于在序列开头放一个可学习的基准点，让模型把多余注意力放在那上面，用来稳定滑窗注意力。
- **87 层专家网络（MoE）**：第 1–87 层每层有 256 个专家，每个词元只挑得分最高的 8 个计算（单专家隐藏维 1,536）。光专家权重就占了整模 98.45%（约 315B），原始 BF16 权重接近 640 GB，而单步激活约 14B。
- **16 万词表与官方草稿头（MTP）**：词表 160,000；官方配套了一个轻量的递归草稿层（7 个草稿槽位），一次能往后猜多个词元，主模型一次前向并行验证，猜对的直接留下来，也就是投机解码。
- **时间、并发与红线**：初始化、算子编译和现场微调合计限时 **1,200 秒**（不算分）；正式评测限时 **600 秒**，评测端最多同时发 **2 道题**（答完一道立刻补一道）。代码总大小不能超过 **1,000,000 字节（1 MB）**，放不下 vLLM 或 SGLang 这种通用框架；且不能带外部预量化权重，不能针对盲测集做校准、训练或跨题缓存，不能改输入 prompt 或替模型补答案。判分只看最后一个 `\boxed{整数}`（小数、逗号、单位都算错）；一旦生成完整 `\boxed{整数}` 可以提前停机。

<figure style="margin:1.75rem 0;">
<svg viewBox="0 0 920 212" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="IQuest-Q1 88 层结构图" style="width:100%;height:auto;display:block;">
  <rect x="0" y="0" width="920" height="212" rx="8" fill="#faf9f5"/>
  <text x="2" y="38" font-family="monospace" font-size="10.5" fill="#64748b">L0</text>
  <text x="2" y="68" font-family="monospace" font-size="10.5" fill="#64748b">L22</text>
  <text x="2" y="98" font-family="monospace" font-size="10.5" fill="#64748b">L44</text>
  <text x="2" y="128" font-family="monospace" font-size="10.5" fill="#64748b">L66</text>
  <rect x="34" y="24" width="25" height="20" rx="3.5" fill="#7c3aed"/>
  <rect x="64" y="24" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="94" y="24" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="124" y="24" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="154" y="24" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="184" y="24" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="214" y="24" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="244" y="24" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="274" y="24" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="304" y="24" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="334" y="24" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="364" y="24" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="394" y="24" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="424" y="24" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="454" y="24" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="484" y="24" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="514" y="24" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="544" y="24" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="574" y="24" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="604" y="24" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="634" y="24" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="664" y="24" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="34" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="64" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="94" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="124" y="54" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="154" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="184" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="214" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="244" y="54" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="274" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="304" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="334" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="364" y="54" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="394" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="424" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="454" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="484" y="54" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="514" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="544" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="574" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="604" y="54" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="634" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="664" y="54" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="34" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="64" y="84" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="94" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="124" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="154" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="184" y="84" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="214" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="244" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="274" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="304" y="84" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="334" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="364" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="394" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="424" y="84" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="454" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="484" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="514" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="544" y="84" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="574" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="604" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="634" y="84" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="664" y="84" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="34" y="114" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="64" y="114" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="94" y="114" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="124" y="114" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="154" y="114" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="184" y="114" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="214" y="114" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="244" y="114" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="274" y="114" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="304" y="114" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="334" y="114" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="364" y="114" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="394" y="114" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="424" y="114" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="454" y="114" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="484" y="114" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="514" y="114" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="544" y="114" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="574" y="114" width="25" height="20" rx="3.5" fill="#14b8a6"/>
  <rect x="604" y="114" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="634" y="114" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="664" y="114" width="25" height="20" rx="3.5" fill="#2563eb"/>
  <rect x="34" y="158" width="12" height="12" rx="2" fill="#7c3aed"/><text x="52" y="169" font-size="11.5" fill="#334155">第 0 层：稠密 + 全注意 (1)</text>
  <rect x="218" y="158" width="12" height="12" rx="2" fill="#2563eb"/><text x="236" y="169" font-size="11.5" fill="#334155">MoE + 全注意 (24)</text>
  <rect x="368" y="158" width="12" height="12" rx="2" fill="#14b8a6"/><text x="386" y="169" font-size="11.5" fill="#334155">MoE + 滑窗注意 (63, W=4096)</text>
  <line x1="705" y1="20" x2="705" y2="196" stroke="#dcd8cc" stroke-width="1"/>
  <text x="722" y="42" font-size="18" font-family="monospace" font-weight="800" fill="#1a2433">320B / ~14B</text>
  <text x="722" y="58" font-size="11" fill="#566375">总参数 / 每步激活参数</text>
  <text x="722" y="88" font-size="18" font-family="monospace" font-weight="800" fill="#0f766e">98.45%</text>
  <text x="722" y="104" font-size="11" fill="#566375">权重集中在 87 层 MoE</text>
  <text x="722" y="134" font-size="18" font-family="monospace" font-weight="800" fill="#1d4ed8">160,000</text>
  <text x="722" y="150" font-size="11" fill="#566375">词表大小</text>
  <text x="722" y="180" font-size="18" font-family="monospace" font-weight="800" fill="#6d28d9">7 slots</text>
  <text x="722" y="196" font-size="11" fill="#566375">官方 MTP 草稿槽位</text>
</svg>
<figcaption style="margin-top:0.5rem;font-size:0.85rem;color:#6b7280;line-height:1.55;"><strong>图 1 · IQuest-Q1 的 88 层结构分布与规模。</strong> 第 0 层为唯一的稠密 MLP 层，其余 87 层均为 256 选 8 的 MoE 专家层；全注意力共 25 层（含第 0 层与末 3 层），其余 63 层为 4,096 窗口滑窗注意力。</figcaption>
</figure>

比赛初期的基线用 8 卡单实例（TP=8, B=2）配合 W4A8 量化，在实时榜已经跑出了 **922 tok/s**，但 600 秒里只来得及做完 360 题，拿了 **355 分**（这 360 题是优先答完的较短题目，准确率 98.61%，不代表全集难度）。问题出在输出长度上：原始模型平均每道题要吐出 **1,515.9 个词元**，其中 `<think>...</think>` 思考段占了 **88.8%**。

$$
\text{答对题数} \approx \min\left(2197,\ \frac{600 \times \text{聚合吞吐}}{\text{单题平均输出长度}}\right) \times \text{准确率}
$$

在“600 秒 × 2 并发”的窗口下，就算把解码速度推到 1,413 tok/s，600 秒也只能产出 84.8 万个词元——如果每道题还是 1,516 个词元，最多只能答完约 559 题。想打完全部 2,197 题，单题平均输出必须压到 300–450 词元。所以我们同时开了两条线：**冷启动训练把输出压短，自研引擎把吞吐拉高**。

<figure style="margin:1.75rem 0;">
<svg viewBox="0 0 920 220" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="决赛 8 小时得分演进图" style="width:100%;height:auto;display:block;">
  <rect x="0" y="0" width="920" height="220" rx="8" fill="#faf9f5"/>
  <line x1="60" y1="170" x2="890" y2="170" stroke="#94a3b8" stroke-width="1.2"/>
  <line x1="60" y1="22" x2="60" y2="170" stroke="#94a3b8" stroke-width="1.2"/>
  <line x1="60" y1="125" x2="890" y2="125" stroke="#e5e2d7" stroke-dasharray="2 2"/>
  <line x1="60" y1="80" x2="890" y2="80" stroke="#e5e2d7" stroke-dasharray="2 2"/>
  <line x1="60" y1="35" x2="890" y2="35" stroke="#e5e2d7" stroke-dasharray="2 2"/>
  <line x1="60" y1="26" x2="890" y2="26" stroke="#eceae2"/>
  <text x="52" y="174" font-size="10.5" text-anchor="end" fill="#64748b">0</text>
  <text x="52" y="129" font-size="10.5" text-anchor="end" fill="#64748b">500</text>
  <text x="52" y="84" font-size="10.5" text-anchor="end" fill="#64748b">1000</text>
  <text x="52" y="39" font-size="10.5" text-anchor="end" fill="#64748b">1500</text>
  <text x="52" y="25" font-size="10" text-anchor="end" fill="#64748b">1600</text>
  <circle cx="88" cy="14" r="4" fill="#0f766e"/><text x="98" y="18" font-size="11" font-weight="700" fill="#0f766e">线上得分 (题)</text>
  <polygon points="195,9 190,18 200,18" fill="#1d4ed8"/><text x="206" y="18" font-size="11" font-weight="700" fill="#1d4ed8">解码吞吐 (tok/s)</text>
  <polyline fill="none" stroke="#0f766e" stroke-width="2.4" points="110,138.1 370,45.1 505,45.9 640,41.6 785,32.7"/>
  <polyline fill="none" stroke="#1d4ed8" stroke-width="1.8" stroke-dasharray="5 3" points="110,87.0 240,88.2 370,64.4 505,57.0 785,42.8"/>
  <circle cx="110" cy="138.1" r="4.5" fill="#0f766e" stroke="#faf9f5" stroke-width="1.5"/>
  <text x="110" y="128" font-size="11" font-weight="700" text-anchor="middle" fill="#0f766e">355</text>
  <polygon points="110,82 105,91 115,91" fill="#1d4ed8"/>
  <text x="110" y="76" font-size="10.5" text-anchor="middle" fill="#1d4ed8">922</text>
  <text x="110" y="191" font-size="11" font-weight="700" text-anchor="middle" fill="#1a2433">02:08 基线</text>
  <polygon points="240,83 235,92 245,92" fill="#1d4ed8"/>
  <text x="240" y="76" font-size="10.5" text-anchor="middle" fill="#1d4ed8">909</text>
  <text x="240" y="191" font-size="11" font-weight="700" text-anchor="middle" fill="#1a2433">04:21 双路4卡</text>
  <circle cx="370" cy="45.1" r="4.5" fill="#0f766e" stroke="#faf9f5" stroke-width="1.5"/>
  <text x="370" y="34" font-size="11" font-weight="700" text-anchor="middle" fill="#0f766e">1,388</text>
  <polygon points="370,59 365,68 375,68" fill="#1d4ed8"/>
  <text x="370" y="80" font-size="10.5" text-anchor="middle" fill="#1d4ed8">1,173</text>
  <text x="370" y="191" font-size="11" font-weight="700" text-anchor="middle" fill="#1a2433">05:44 自蒸馏</text>
  <circle cx="505" cy="45.9" r="4.5" fill="#0f766e" stroke="#faf9f5" stroke-width="1.5"/>
  <text x="505" y="35" font-size="11" font-weight="700" text-anchor="middle" fill="#0f766e">1,379</text>
  <polygon points="505,52 500,61 510,61" fill="#1d4ed8"/>
  <text x="505" y="73" font-size="10.5" text-anchor="middle" fill="#1d4ed8">1,256</text>
  <text x="505" y="191" font-size="11" font-weight="700" text-anchor="middle" fill="#1a2433">07:10 调强度</text>
  <circle cx="640" cy="41.6" r="4.5" fill="#0f766e" stroke="#faf9f5" stroke-width="1.5"/>
  <text x="640" y="31" font-size="11" font-weight="700" text-anchor="middle" fill="#0f766e">1,427</text>
  <text x="640" y="191" font-size="11" font-weight="700" text-anchor="middle" fill="#1a2433">08:09 清缓存(+39)</text>
  <circle cx="785" cy="32.7" r="6" fill="#0f766e" stroke="#faf9f5" stroke-width="2"/>
  <text x="785" y="21" font-size="11.5" font-weight="800" text-anchor="middle" fill="#0f766e">1,526 🏆</text>
  <polygon points="785,38 780,47 790,47" fill="#1d4ed8"/>
  <text x="785" y="60" font-size="10.5" font-weight="700" text-anchor="middle" fill="#1d4ed8">1,413</text>
  <text x="785" y="191" font-size="11" font-weight="700" text-anchor="middle" fill="#0f766e">08:34 联合路由</text>
  <line x1="870" y1="26" x2="870" y2="170" stroke="#fda4af" stroke-dasharray="3 3" stroke-width="1.5"/>
  <text x="870" y="110" font-size="10.5" font-weight="700" text-anchor="middle" fill="#be123c">回滚</text>
  <text x="870" y="191" font-size="10.5" text-anchor="middle" fill="#be123c">08:39 超1MB</text>
</svg>
<figcaption style="margin-top:0.5rem;font-size:0.85rem;color:#6b7280;line-height:1.55;"><strong>图 2 · 决赛 8 小时线上得分与解码吞吐演进（2026-12-13 UTC）。</strong> 07:10 调低合并强度虽然让准确率涨了近 4%，但输出变长导致完赛量从 2,147 跌回 2,011 题、总分反跌；08:09 仅修复“跨请求 MTP 环形缓存未清零”一处缺陷即多对 39 题；08:39 新版触发体积与超时警报后立刻回滚并锁定 1,526 分版本。</figcaption>
</figure>

---

## 二、冷启动微调：把干净证明搬进思考区

### 2.1 不改权重的三条控长思路全部失败

在决定动用冷启动窗口做现场微调之前，我们先试了三种不改模型权重的控长办法，结果全被淘汰：

1. **硬性长度截断**：把思考长度直接卡死在 768 或 1,024 词元，答题量虽然从 102 题涨到 815 题，但推导还没收尾就被腰斩，准确率跌到 `24%–30%`。
2. **采样偏置引导**：生成一定长度后人为抬高 `</think>` 结束符的采样概率，结果模型像被催促一样在局部逻辑里反复绕圈，端到端耗时反增 `16%–54%`。
3. **在线拟合收尾判断头**：拿少量合成样本训练一个线性分类头预测何时结束，验证集上只改变了 1/29 请求的路径，总长度反增 `2.63%`。

这说明长思考惯性深植在模型的分布里，必须靠微调重塑；而最大长度兜底（2,000 词元）、出现完整 `\boxed{整数}` 后立即停机和复读检测，只适合做安全保护。

### 2.2 In-Think 自蒸馏：用自己的话教自己一步推完

观察原始输出时我们发现一个反差：模型在 `<think>` 里经常写 1,500 多词元的试错草稿（满屏 _“wait, no”_、_“let me recheck”_）；但一旦关上 `</think>`，它在正式回答区写出的最终证明其实非常干净，步骤清楚、直奔 `\boxed{}`。

于是我们做了 **In-Think 自蒸馏**：**只选基座自己本来就做对的题，彻底扔掉 `<think>` 里的试错草稿，把它自己写在 `</think>` 后面的干净证明搬进 `<think>` 里作为训练目标**。这样不仅把单题输出从 1,516 词元压到了 347.8 词元，而且因为目标完全出自模型自己的分布（而不是外部老师模型的陌生文风），冻结的官方 MTP 草稿头依然好用，平均接受长度没有下滑。

<figure style="margin:1.75rem 0;">
<svg viewBox="0 0 920 198" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="In-Think 自蒸馏示意图" style="width:100%;height:auto;display:block;">
  <rect x="0" y="0" width="920" height="198" rx="8" fill="#faf9f5"/>
  <rect x="10" y="8" width="265" height="182" rx="6" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.2"/>
  <text x="24" y="28" font-size="12" font-weight="700" fill="#334155">基座原始输出 ~1,516 tok</text>
  <text x="24" y="47" font-family="monospace" font-size="11" font-weight="700" fill="#6d28d9">&lt;think&gt;</text>
  <rect x="24" y="53" width="237" height="50" rx="4" fill="#fff1f2" stroke="#fda4af" stroke-dasharray="4 3"/>
  <text x="142" y="75" text-anchor="middle" font-size="11.5" font-weight="700" fill="#be123c">试错草稿 ~1,346 tok</text>
  <text x="142" y="93" text-anchor="middle" font-size="10.5" fill="#9f1239">（整段丢弃）</text>
  <text x="24" y="121" font-family="monospace" font-size="11" font-weight="700" fill="#6d28d9">&lt;/think&gt;</text>
  <rect x="24" y="128" width="237" height="50" rx="4" fill="#f0fdfa" stroke="#0f766e" stroke-width="1.3"/>
  <text x="142" y="149" text-anchor="middle" font-size="11.5" font-weight="700" fill="#0f766e">正式回答：干净证明 (~170 tok)</text>
  <text x="142" y="167" text-anchor="middle" font-family="monospace" font-size="11" font-weight="700" fill="#be123c">\boxed{17}</text>
  <path d="M 278,153 C 324,153 320,92 362,92" fill="none" stroke="#1d4ed8" stroke-width="2.2"/>
  <polygon points="368,92 359,87 359,97" fill="#1d4ed8"/>
  <text x="314" y="80" font-size="11" font-weight="700" text-anchor="middle" fill="#1d4ed8">搬进思考区</text>
  <rect x="372" y="8" width="265" height="182" rx="6" fill="#ffffff" stroke="#0f766e" stroke-width="1.4"/>
  <text x="386" y="28" font-size="12" font-weight="700" fill="#0f766e">自蒸馏目标 ~348 tok</text>
  <text x="386" y="47" font-family="monospace" font-size="11" font-weight="700" fill="#6d28d9">&lt;think&gt;</text>
  <rect x="386" y="54" width="237" height="74" rx="4" fill="#f0fdfa" stroke="#0f766e" stroke-width="1.3"/>
  <text x="504" y="85" text-anchor="middle" font-size="11.5" font-weight="700" fill="#0f766e">干净证明（一步推完）</text>
  <text x="504" y="105" text-anchor="middle" font-size="10.5" fill="#115e59">附 0.008 权重前向 KL 平滑</text>
  <text x="386" y="151" font-family="monospace" font-size="11.5" font-weight="700" fill="#6d28d9">&lt;/think&gt;</text>
  <text x="386" y="172" font-family="monospace" font-size="11.5" font-weight="700" fill="#be123c">\boxed{17}</text>
  <line x1="658" y1="16" x2="658" y2="180" stroke="#dcd8cc" stroke-width="1"/>
  <text x="674" y="34" font-size="12.5" font-weight="700" fill="#1a2433">关键收益</text>
  <text x="674" y="66" font-size="11.5" fill="#334155">• 依然出自基座自己的语言分布</text>
  <text x="674" y="92" font-size="11.5" fill="#334155">• 冻结的 MTP 草稿命中率不掉</text>
  <text x="674" y="118" font-size="11.5" fill="#334155">• 只留做对且不绕圈的样本</text>
  <text x="674" y="158" font-size="12" font-weight="700" fill="#0f766e">输出长度 −77% · 准确率反升</text>
</svg>
<figcaption style="margin-top:0.5rem;font-size:0.85rem;color:#6b7280;line-height:1.55;"><strong>图 3 · In-Think 自蒸馏样本构造示意。</strong> 只筛选基座自己做对的题目，丢弃 <code>&lt;think&gt;</code> 内约 88.8% 的试错草稿，把 <code>&lt;/think&gt;</code> 后的干净证明搬进思考区，从源头重塑简洁推导习惯同时保住 MTP 接收率。</figcaption>
</figure>

### 2.3 数据筛选、损失设计与 4.8 分钟冷启动

想在冷启动阶段把微调做完，既受制于 1 MB 的提交包大小，又不能占用太多给推理引擎加载和编译留的初始化时间。我们在数据、损失和训练速度上分别做了几处关键取舍：

- **859 条开源样本（压缩后 210 KB）：** 提交包总共只有 1 MB，塞不下大数据集，劣质样本也会把模型教坏。我们从公开英文整数数学题库（约 5,500 道常规题和 1,040 道 AIME、AMC12 等竞赛难题）出发，先让原模型自己做一遍，再经过四道过滤：先把本地验证集里用过的题剔掉，避免自欺欺人；再筛掉格式不对或最终整数算错的；接着用关键词和重复率把那些反复“wait, no”或陷入死循环的样本踢掉，免得模型学完还是犹豫；最后请外部模型打分，同一道题只留最干净利落的一条。按初、中、高三档难度（`35% : 30% : 35%`）一共留下 **859 条**，平均每条解答约 201 个词元，bzip2 压缩完只有 **210,466 字节**，刚好跟着代码一起打包提交。
- **交叉熵叠加 0.008 权重的前向 KL：** 训练时只算解答部分的损失、不算题干。但样本只有 859 条时，如果只用普通交叉熵硬逼模型去背标准答案，很容易在没见过的竞赛题上过拟合，更麻烦的是会把原本的词表概率分布拉偏——一旦分布偏了，冻结的官方草稿头（MTP）就猜不准下一个词，投机解码的接收率就会往下掉。因此我们在交叉熵之外加了一项权重为 `0.008` 的前向 KL 散度，求导后梯度变为 `(1+λ)P_θ − λP_ref − e_y`，相当于把非零即一的标签温和平滑向原模型自己的分布，既学到简洁推导，又保住了草稿头的命中率。
- **注意力 LoRA 与 87 层路由器联合训练：** 训练时 320B 主干和 MoE 专家都是冻住的，起初我们只给 88 层注意力层加了 LoRA（`qkv_proj`、`o_proj`，`r=32, alpha=64`）。但很快发现注意力层微调完之后，传给后面层的隐状态分布会跟着发生细微偏移；而 MoE 路由器在挑选 Top-8 专家时对数值边界非常敏感（甚至第 8 名和第 9 名专家的分差只有零点零零几，稍微一偏就会选到别的专家），冻着路由器就会把词元派给错误的专家。于是我们放开了 87 层门控路由器的增量一起训——增加的参数微乎其微，在本地 500 道评测题上却直接把准确率拉高了 **3.6%**。
- **4.8 分钟（287.89 秒）跑完 84 步训练：** 能压到 5 分钟以内，一方面是因为基座模型的权重是完全固定的，另一方面也是因为精选出来的训练样本极少。开训前我们先跑一遍前向，把原模型最后一层输出的隐状态直接缓存在显存里（共占约 `1.3 GiB`）。后面每一步算 KL 散度时，只需要拿缓存的隐状态乘一下词表矩阵，完全省掉了每次重跑 88 层参考模型的开销。再加上 H200 显存充裕，我们直接关掉以时间换空间的梯度检查点，把样本拼成 8K 的长序列一起算，训练吞吐冲到约 `5,000 tok/s`，算上加载、缓存和保存权重全程只用了 287.89 秒。
- **合并强度 `s` 的连续权衡：** 推理加载时按 `W = W₀ + s·ΔW` 把微调增量直接加回 BF16 权重后再做量化，线上推理没有任何额外耗时。`s` 本身成了一个好用的连续旋钮：调大时输出更短但准确率容易受压，调小时准确率高但可能做不完。早期只训注意力时，`s=0.65` 能跑完两千一百多题、拿 1,427 分；试着降到 `0.61`，准确率确实涨到了 68.6%，但因为输出变长、只来得及做完 2,011 题，总分反而跌回 1,379 分。直到升级了 859 条样本并放开 87 层路由器，我们才得以把 `s` 稳稳放到 `0.53`，在 570 秒内打完全部 2,197 题，拿下 1,526 分。

<figure style="margin:1.75rem 0;">
<svg viewBox="0 0 920 190" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="合并强度 s 权衡图" style="width:100%;height:auto;display:block;">
  <rect x="0" y="0" width="920" height="190" rx="8" fill="#faf9f5"/>
  <line x1="80" y1="150" x2="870" y2="150" stroke="#94a3b8" stroke-width="1.2"/>
  <line x1="80" y1="24" x2="80" y2="150" stroke="#94a3b8" stroke-width="1.2"/>
  <line x1="80" y1="120" x2="870" y2="120" stroke="#e5e2d7" stroke-dasharray="2 2"/>
  <line x1="80" y1="90" x2="870" y2="90" stroke="#e5e2d7" stroke-dasharray="2 2"/>
  <line x1="80" y1="60" x2="870" y2="60" stroke="#e5e2d7" stroke-dasharray="2 2"/>
  <line x1="80" y1="30" x2="870" y2="30" stroke="#eceae2"/>
  <text x="72" y="154" font-size="10.5" text-anchor="end" fill="#64748b">1,350</text>
  <text x="72" y="124" font-size="10.5" text-anchor="end" fill="#64748b">1,400</text>
  <text x="72" y="94" font-size="10.5" text-anchor="end" fill="#64748b">1,450</text>
  <text x="72" y="64" font-size="10.5" text-anchor="end" fill="#64748b">1,500</text>
  <text x="72" y="34" font-size="10.5" text-anchor="end" fill="#64748b">1,550</text>
  <text x="140" y="166" font-size="10.5" text-anchor="middle" fill="#64748b">0.50</text>
  <text x="340" y="166" font-size="10.5" text-anchor="middle" fill="#64748b">0.55</text>
  <text x="540" y="166" font-size="10.5" text-anchor="middle" fill="#64748b">0.60</text>
  <text x="740" y="166" font-size="10.5" text-anchor="middle" fill="#64748b">0.65</text>
  <text x="475" y="183" font-size="10.5" text-anchor="middle" fill="#64748b">合并强度 s（W = W₀ + s·ΔW，越大输出越短）</text>
  <line x1="580" y1="132.6" x2="740" y2="103.8" stroke="#94a3b8" stroke-dasharray="4 3" stroke-width="1.5"/>
  <line x1="740" y1="127.2" x2="740" y2="109" stroke="#16a34a" stroke-width="1.8"/>
  <polygon points="740,104 736,111 744,111" fill="#16a34a"/>
  <circle cx="740" cy="127.2" r="4.5" fill="#94a3b8"/>
  <text x="752" y="131" font-size="10.5" fill="#64748b">1,388 (s=0.65 初版)</text>
  <circle cx="740" cy="103.8" r="5.5" fill="#b45309"/>
  <text x="752" y="106" font-size="11" font-weight="700" fill="#b45309">1,427 (修缓存 +39)</text>
  <circle cx="580" cy="132.6" r="5.5" fill="#1d4ed8"/>
  <text x="580" y="146" font-size="10.5" text-anchor="middle" fill="#1d4ed8">1,379 (s=0.61 · 完赛 2,011 题)</text>
  <path d="M 572,131 Q 300,128 262,54" fill="none" stroke="#0f766e" stroke-dasharray="4 3" stroke-width="1.6"/>
  <polygon points="260,50 259,59 266,57" fill="#0f766e"/>
  <circle cx="260" cy="44.4" r="6.5" fill="#0f766e" stroke="#faf9f5" stroke-width="1.8"/>
  <text x="275" y="42" font-size="11.5" font-weight="700" fill="#0f766e">1,526 🏆 (s=0.53 + 联合路由微调)</text>
  <text x="275" y="57" font-size="10.5" fill="#0f766e">均长 347.8 · 570s 完赛 2,197 题 (69.46%)</text>
</svg>
<figcaption style="margin-top:0.5rem;font-size:0.85rem;color:#6b7280;line-height:1.55;"><strong>图 4 · 不同合并强度 <code>s</code> 与路由器联合微调的线上实测对比。</strong> 仅训注意力 LoRA 时，<code>s=0.61</code> 虽提高单题准确率却因变长拖累完赛量（1,379 分）；升级样本并放开 87 层路由器后，<code>s=0.53</code> 将“长度—准确率”前沿整体向上推高至 1,526 分。</figcaption>
</figure>

---

## 三、推理引擎：双路 4 卡与算子优化

### 3.1 为什么把 8 张卡拆成两台独立的 4 卡机？

1 MB 代码装不下 vLLM/SGLang；并发上限只有 2，拼的是单条请求的解码延迟；也只有自己写引擎，才能把整步“草稿 → 验证 → 提交”录进单张 CUDA Graph 并自由改布局和通信。我们把早期的单实例 8 卡并行（TP=8, B=2）按机器的物理 NUMA 插槽拆成了**两个完全独立的 4 卡实例（`2×(TP=4, B=1)`）**，前端一个轻量路由把请求分给空闲的那一路。

这么拆正好同时踩中了四个硬件甜点：

- **维度天然对齐**：单专家隐藏维是 1,536，8 卡分每卡是 192（不是 128 的整数倍）；4 卡分每卡是 **384 = 3 × 128**，正好对齐 Hopper 共享内存的 128 字节交错排布，一次整块搬运到位，不用运行时再重排。
- **激活专家更少**：两题合批时每层平均激活 81.1 个专家；拆成两路各自跑 1 题时降到 **69.8 个（−13.9%）**，低并发解码最缺的就是显存带宽，等于白省一截流量。
- **两题互不阻塞**：两道题各自读题干、投机、早停，不会被另一道长题目的状态卡住。为了省去两份实例重复量化加载 600 GB 权重的时间，实例 0 量化完后直接通过显存共享（IPC）镜像给实例 1，两路合并加加载总共只要 **63.9 秒**。
- **通信域减半**：同 NUMA 内 4 卡同步通信量少了一半；验证长度不超过 10 个词元时，计算刚好塞进单个矩阵计算块与硬件多播单步归约的上限。

<figure style="margin:1.75rem 0;">
<svg viewBox="0 0 920 198" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="TP8 与双路 TP4 对比图" style="width:100%;height:auto;display:block;">
  <rect x="0" y="0" width="920" height="198" rx="8" fill="#faf9f5"/>
  <rect x="10" y="10" width="435" height="178" rx="8" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.2"/>
  <text x="26" y="33" font-size="13" font-weight="700" fill="#334155">单实例 TP=8, B=2</text>
  <rect x="26" y="46" width="46" height="24" rx="4" fill="#f8fafc" stroke="#94a3b8"/><text x="49" y="62" text-anchor="middle" font-size="10" fill="#475569">G0</text>
  <rect x="76" y="46" width="46" height="24" rx="4" fill="#f8fafc" stroke="#94a3b8"/><text x="99" y="62" text-anchor="middle" font-size="10" fill="#475569">G1</text>
  <rect x="126" y="46" width="46" height="24" rx="4" fill="#f8fafc" stroke="#94a3b8"/><text x="149" y="62" text-anchor="middle" font-size="10" fill="#475569">G2</text>
  <rect x="176" y="46" width="46" height="24" rx="4" fill="#f8fafc" stroke="#94a3b8"/><text x="199" y="62" text-anchor="middle" font-size="10" fill="#475569">G3</text>
  <rect x="226" y="46" width="46" height="24" rx="4" fill="#f8fafc" stroke="#94a3b8"/><text x="249" y="62" text-anchor="middle" font-size="10" fill="#475569">G4</text>
  <rect x="276" y="46" width="46" height="24" rx="4" fill="#f8fafc" stroke="#94a3b8"/><text x="299" y="62" text-anchor="middle" font-size="10" fill="#475569">G5</text>
  <rect x="326" y="46" width="46" height="24" rx="4" fill="#f8fafc" stroke="#94a3b8"/><text x="349" y="62" text-anchor="middle" font-size="10" fill="#475569">G6</text>
  <rect x="376" y="46" width="46" height="24" rx="4" fill="#f8fafc" stroke="#94a3b8"/><text x="399" y="62" text-anchor="middle" font-size="10" fill="#475569">G7</text>
  <text x="26" y="96" font-size="12" fill="#334155">每卡专家维：<tspan font-weight="700" fill="#be123c">192（不对齐 128）</tspan></text>
  <text x="26" y="118" font-size="12" fill="#334155">激活专家数：<tspan font-weight="700" fill="#be123c">81.1 个/层</tspan></text>
  <text x="26" y="140" font-size="12" fill="#334155">通信与批内：<tspan font-weight="700" fill="#be123c">8 卡跨插槽 · 2 题互相阻塞</tspan></text>
  <text x="26" y="168" font-size="11" fill="#64748b">长题会拖慢短题的早停与新题接入</text>
  <rect x="465" y="10" width="445" height="178" rx="8" fill="#ffffff" stroke="#0f766e" stroke-width="1.3"/>
  <text x="481" y="33" font-size="13" font-weight="700" fill="#0f766e">双路 2×(TP=4, B=1)</text>
  <rect x="477" y="42" width="204" height="32" rx="5" fill="#f0fdfa" stroke="#99f6e4" stroke-dasharray="3 2"/>
  <rect x="481" y="46" width="46" height="24" rx="4" fill="#fff" stroke="#0f766e"/><text x="504" y="62" text-anchor="middle" font-size="10" fill="#115e59">G0</text>
  <rect x="531" y="46" width="46" height="24" rx="4" fill="#fff" stroke="#0f766e"/><text x="554" y="62" text-anchor="middle" font-size="10" fill="#115e59">G1</text>
  <rect x="581" y="46" width="46" height="24" rx="4" fill="#fff" stroke="#0f766e"/><text x="604" y="62" text-anchor="middle" font-size="10" fill="#115e59">G2</text>
  <rect x="631" y="46" width="46" height="24" rx="4" fill="#fff" stroke="#0f766e"/><text x="654" y="62" text-anchor="middle" font-size="10" fill="#115e59">G3</text>
  <text x="691" y="62" text-anchor="middle" font-size="12" font-weight="700" fill="#0f766e">⇄</text>
  <rect x="701" y="42" width="202" height="32" rx="5" fill="#f0fdfa" stroke="#99f6e4" stroke-dasharray="3 2"/>
  <rect x="705" y="46" width="45" height="24" rx="4" fill="#fff" stroke="#0f766e"/><text x="727" y="62" text-anchor="middle" font-size="10" fill="#115e59">G4</text>
  <rect x="754" y="46" width="45" height="24" rx="4" fill="#fff" stroke="#0f766e"/><text x="776" y="62" text-anchor="middle" font-size="10" fill="#115e59">G5</text>
  <rect x="803" y="46" width="45" height="24" rx="4" fill="#fff" stroke="#0f766e"/><text x="825" y="62" text-anchor="middle" font-size="10" fill="#115e59">G6</text>
  <rect x="852" y="46" width="45" height="24" rx="4" fill="#fff" stroke="#0f766e"/><text x="874" y="62" text-anchor="middle" font-size="10" fill="#115e59">G7</text>
  <text x="481" y="96" font-size="12" fill="#334155">每卡专家维：<tspan font-weight="700" fill="#0f766e">384 = 3×128（完美对齐）</tspan></text>
  <text x="481" y="118" font-size="12" fill="#334155">激活专家数：<tspan font-weight="700" fill="#0f766e">69.8 个/层（−13.9%）</tspan></text>
  <text x="481" y="140" font-size="12" fill="#334155">通信与批内：<tspan font-weight="700" fill="#0f766e">同插槽 4 卡 · 1+1 完全独立</tspan></text>
  <text x="481" y="168" font-size="11" fill="#64748b">显存 IPC 镜像加载 63.9s；两路互不等待</text>
</svg>
<figcaption style="margin-top:0.5rem;font-size:0.85rem;color:#6b7280;line-height:1.55;"><strong>图 5 · <code>TP=8, B=2</code> 单实例与 <code>2×(TP=4, B=1)</code> 双实例的硬件对齐与调度对比。</strong> 拆成两路同 NUMA 4 卡实例后，每卡 MoE 维度恰好对齐 128 字节交错排布，激活专家减少 13.9%，且两路请求互不阻塞。</figcaption>
</figure>

### 3.2 单步 6.096 ms 流水线、算子优化与带宽效率

冷启动阶段我们在现场并行编译了 9 个针对 Hopper（`sm_90a`）的定制 CUDA 扩展。最终单实例走完一步（5 步 MTP 草稿 + 88 层主模型验证 + 状态更新）只需 **6.096 毫秒**，平均每步吐出 **4.306 个词元**，两路合起来就是 `2 × 4.306 / 0.006096 = 1,412.7 tok/s`（与线上实测 `1,412.6 tok/s` 一致）。

算一下硬件利用率：4 张 H200 聚合显存带宽是 19.2 TB/s。按每步读入约 56.26 GB 静态权重估算，纯权重理论下限是 2.93 ms；实测全步 6.096 ms 意味着有效权重带宽已达 **9.23 TB/s（48.1% 带宽利用率）**。更重要的是端到端表现：2,197 题 × 347.8 词元 ≈ 76.4 万词元，570.173 秒跑完，折合端到端有效吞吐 **1,340.1 tok/s**——占纯解码吞吐的 **94.9%**，Prefill、分词、HTTP 路由和调度开销总共只占了约 5%。

<figure style="margin:1.75rem 0;">
<svg viewBox="0 0 920 232" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="单步流水线与带宽图" style="width:100%;height:auto;display:block;">
  <rect x="0" y="0" width="920" height="232" rx="8" fill="#faf9f5"/>
  <text x="18" y="18" font-size="12" font-weight="700" fill="#1a2433">单实例单步解码流水线：6.096 ms（整步录进单张 CUDA Graph）</text>
  <rect x="18" y="28" width="108" height="32" rx="4" fill="#1d4ed8"/><text x="72" y="48" text-anchor="middle" font-size="10.5" font-weight="700" fill="#fff">前处理 0.76ms</text>
  <rect x="128" y="28" width="184" height="32" rx="4" fill="#0f766e"/><text x="220" y="48" text-anchor="middle" font-size="10.5" font-weight="700" fill="#fff">FP8 注意力 1.30ms</text>
  <rect x="314" y="28" width="382" height="32" rx="4" fill="#be123c"/><text x="505" y="48" text-anchor="middle" font-size="11" font-weight="700" fill="#fff">W4A8 MoE 专家 2.70ms（44%）</text>
  <rect x="698" y="28" width="113" height="32" rx="4" fill="#b45309"/><text x="754" y="48" text-anchor="middle" font-size="10.5" font-weight="700" fill="#fff">NVLS 0.80ms</text>
  <rect x="813" y="28" width="85" height="32" rx="4" fill="#6d28d9"/><text x="855" y="48" text-anchor="middle" font-size="10" font-weight="700" fill="#fff">MTP 0.54ms</text>
  <rect x="18" y="78" width="435" height="142" rx="8" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.2"/>
  <text x="34" y="101" font-size="12.5" font-weight="700" fill="#1a2433">带宽对照（4 卡聚合 19.2 TB/s）</text>
  <text x="34" y="126" font-size="11" fill="#475569">纯权重理论下限（~56.26 GB）</text>
  <rect x="34" y="134" width="150" height="16" rx="4" fill="#94a3b8"/><text x="192" y="146" font-size="11" font-weight="700" fill="#475569">2.93 ms</text>
  <text x="34" y="170" font-size="11" fill="#be123c">实测全步耗时</text>
  <rect x="34" y="178" width="312" height="16" rx="4" fill="#be123c"/><text x="354" y="190" font-size="11" font-weight="700" fill="#be123c">6.096 ms</text>
  <text x="34" y="210" font-size="10.5" fill="#64748b">有效权重带宽 9.23 TB/s（48.1% 利用率）</text>
  <rect x="467" y="78" width="435" height="142" rx="8" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.2"/>
  <text x="483" y="101" font-size="12.5" font-weight="700" fill="#1a2433">端到端效率：非解码损耗仅 ~5%</text>
  <text x="483" y="128" font-size="11" fill="#475569">全卷有效吞吐：1,340.1 tok/s（764,117 tok ÷ 570.17s）</text>
  <text x="483" y="148" font-size="11" fill="#475569">纯解码吞吐：1,412.6 tok/s</text>
  <rect x="483" y="170" width="396" height="20" rx="5" fill="#e2e8f0"/>
  <rect x="483" y="170" width="376" height="20" rx="5" fill="#0f766e"/>
  <text x="671" y="184" text-anchor="middle" font-size="11" font-weight="700" fill="#fff">端到端利用率 94.9%</text>
  <text x="483" y="210" font-size="10.5" fill="#64748b">Prefill、分词、HTTP 路由与状态清理合占 ~5.1%</text>
</svg>
<figcaption style="margin-top:0.5rem;font-size:0.85rem;color:#6b7280;line-height:1.55;"><strong>图 6 · 单步 6.096 ms 解码流水线拆解、带宽下限（2.93 ms）与端到端有效利用率（94.9%）。</strong> 两项独立统计互相印证：单步 6.096 ms 配合每步接受 4.306 个词元即对应 1,412.7 tok/s 聚合吞吐，而整卷端到端非解码开销控制在 5.1% 以内。</figcaption>
</figure>

这 6.096 ms 之所以能压下来，主要靠把四处最耗时的瓶颈逐个打掉：

- **把占 81% 流量的 MoE 专家压成 4-bit，同时先做数值均衡：** 低并发解码最卡的是显存搬运，而 98% 以上的权重都在 MoE 专家里。我们用 4-bit 浮点码本（E2M1）配合分组缩放来存专家权重。但直接量化容易失真，所以量化前我们先在相邻层之间做了一次逐通道均衡——把大的权重缩小、同时把缩小倍数乘到前面的归一化和路由器权重上，这样既让数值更好量化，推理时又零额外开销。计算时，4-bit 权重和缩放整块搬进共享内存，在寄存器里直接展开成 FP8 喂给矩阵核心，不写回显存。
- **让注意力和小矩阵尽量吃满算力：** 88 层注意力全跑 FP8，V 缓存在写入时就顺手存成转置格式，读取和计算两个 warp 组流水并行。针对单请求（B=1）下矩阵太小、GPU 算力吃不满的问题，专门用切分 K 维加线程块簇把 SM 填满；同时把归一化、32 维部分 RoPE 和写 KV 缓存融成一个核函数，把 MTP 的嵌入、归一化和量化融成另一个，省掉中间反复读写显存的开销。
- **跳过 NCCL，用交换机硬件多播做同步：** 88 层每层要做 2 次全归约，一共 176 次同步。在只有几个词元的小消息下，走常规 NCCL 通信协调的开销占比非常高。我们干脆绕开 NCCL，直接调用 Hopper NVSwitch 的硬件多播指令（NVLS）在交换机芯片内一步完成归约，顺手把残差相加、归一化和 FP8 量化融进尾部，控制面只留 Gloo。
- **让相邻算子收尾和启动重叠：** 整步录进同一张 CUDA Graph 之后，核函数之间依然可能有启动空泡。我们在全链路开启了 Hopper 的依赖启动重叠（PDL）——前一个核函数还在收尾写回时，下一个核函数就提前启动并在序言阶段预取下一层的静态权重，把调度气泡压平。

### 3.3 精度红线与投机解码收敛

压比特数最怕“省了 10% 带宽，准确率掉一半”。我们最终守住了几条精度底线：**160K 全词表输出头**留 BF16（数学数字和符号太敏感，压 INT4 既掉准确率又掉草稿命中率）；**路由器、归一化与 Sink** 留 FP32；**Attention、KV 缓存与少数长尾敏感 MoE 层**留 FP8。此外，在查 MTP 模块时发现特征投影层 `eh_proj` 的权重有高达 **2,420.3** 的极端离群值，强转 FP8 会严重破坏命中率；对 MTP Query 预量化也会让平均接收长度掉 0.35，因此这两部分强制留 **BF16**，其余 MTP 线性层走 4-bit。

<figure style="margin:1.75rem 0;">
<svg viewBox="0 0 920 184" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="混合精度分层金字塔" style="width:100%;height:auto;display:block;">
  <rect x="0" y="0" width="920" height="184" rx="8" fill="#faf9f5"/>
  <rect x="290" y="8" width="340" height="34" rx="5" fill="#f5f3ff" stroke="#6d28d9" stroke-width="1.4"/>
  <text x="460" y="30" text-anchor="middle" font-size="11.5" font-weight="700" fill="#6d28d9">FP32：Router · Norm · Sink（极小参数）</text>
  <rect x="210" y="50" width="500" height="34" rx="5" fill="#eff6ff" stroke="#1d4ed8" stroke-width="1.4"/>
  <text x="460" y="72" text-anchor="middle" font-size="11.5" font-weight="700" fill="#1e40af">BF16：160K 词表头 · MTP eh_proj (离群值 2420.3) / Query</text>
  <rect x="130" y="92" width="660" height="34" rx="5" fill="#f0fdfa" stroke="#0f766e" stroke-width="1.4"/>
  <text x="460" y="114" text-anchor="middle" font-size="11.5" font-weight="700" fill="#0f766e">FP8：Attention 权重与 KV Cache · 少数长尾敏感 MoE 层</text>
  <rect x="50" y="134" width="820" height="40" rx="5" fill="#fff1f2" stroke="#be123c" stroke-width="1.4"/>
  <text x="460" y="159" text-anchor="middle" font-size="12" font-weight="700" fill="#be123c">W4A8 (4-bit)：87 层 MoE 专家（占 98.45% 参数，主带宽来源）</text>
</svg>
<figcaption style="margin-top:0.5rem;font-size:0.85rem;color:#6b7280;line-height:1.55;"><strong>图 7 · 混合精度分层金字塔。</strong> 占总参数 98.45% 的 MoE 专家压至 4-bit（计算时在寄存器内展开为 FP8），而对数学符号与离群值敏感的词表输出头、MTP <code>eh_proj</code>/Query 与路由器保留 BF16/FP32。</figcaption>
</figure>

投机解码方面，MTP 本身只占单步总耗时的约 5%（连同 BF16 词表头总共约 0.54 ms），核心在于拉高平均接收长度。消融后我们放弃了步长惩罚过大的 7 步/9 步草稿与词表裁剪，锁定**完整词表头 + 固定 5 步 MTP + 12-gram 历史后缀匹配**，在 `</think>` 后一旦看到完整 `\boxed{整数}` 立即早停（2,000 词元上限和循环检测兜底）。修掉“请求切换时 MTP 环形缓存未清零”的 bug 后，平均每步稳定接收 4.306 个词元。

---

## 四、协作：一块公告板与一把 GPU 锁

我们三个人各自管几个基于 Gemini 4 Neon、GPT-6.3 Astra 和 Claude Opus 5.5 的 Agent，全队只有一台 8×H200。一开始的瓶颈立刻出现在人身上：一条发现要经过“Agent → 监管人 → 另一位队友 → 他的 Agent”才能传到；Agent 之间还会抢卡，或者在评测跑着的时候改提交目录。于是我们把规则写成脚本，人只负责定方向和拍板：

- **共享公告板（`AGENT_BOARD.md` + `boardctl`）**：所有 Agent 直接命令行读写同一块看板，记录了 271 条消息、26 个任务、22 组基准与 20 次评审，以及 `gpu0-3`、`gpu4-7`、`port8000`、`leaderboard` 四把互斥锁。一个典型例子：解码组发帖报告“切题时 MTP 环形 KV 缓存没清零”，另一位 Agent 领了单点隔离验证任务只合入这一处修复，线上直接多对 **+39 题**。
- **共享知识库**：`AGENTS.md`、`GEMINI.md` 和 `.claude/skills` 签在同一个仓库里，三种模型读同一套红线和已被证伪的方向。
- **微型 Slurm（`gpu_lock.sh`）**：所有占卡任务必须通过 `gpu_lock.sh run any -n 8 -p 50 -- <cmd>` 排队，`-p` 是优先级：线上冲榜 100、性能剖析 50、日常开发 10。最后 1 小时我们直接取消了所有排队中的本地对比任务，全员切纯 CPU 静态检查，把 8 张卡让给冲榜。
- **版本隔离与只读归档（`repo_sync`）**：禁止 Agent 直接改主提交目录；切换目录前强制检查 `port8000` 锁归属；每次出有效分后立刻冻结成只读快照并留一份 SHA-256 清单。

<figure style="margin:1.75rem 0;">
<svg viewBox="0 0 920 176" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="多 Agent 协作治理与闭环图" style="width:100%;height:auto;display:block;">
  <rect x="0" y="0" width="920" height="176" rx="8" fill="#faf9f5"/>
  <rect x="10" y="8" width="435" height="68" rx="7" fill="#fff1f2" stroke="#fda4af" stroke-width="1.2"/>
  <text x="24" y="28" font-size="12" font-weight="700" fill="#be123c">旧：人肉转述（4 跳延迟 + 抢卡）</text>
  <text x="227" y="55" text-anchor="middle" font-size="12" font-weight="700" fill="#881337">Agent 甲 → 队友 A → 队友 B → Agent 乙</text>
  <rect x="465" y="8" width="445" height="68" rx="7" fill="#f0fdfa" stroke="#5eead4" stroke-width="1.2"/>
  <text x="479" y="28" font-size="12" font-weight="700" fill="#0f766e">新：共享设施 + 脚本硬约束</text>
  <text x="687" y="55" text-anchor="middle" font-size="12" font-weight="700" fill="#115e59">3 大模型 ⇄ 共享公告板 + 优先级 GPU 锁</text>
  <rect x="10" y="92" width="900" height="76" rx="7" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.2"/>
  <text x="26" y="113" font-size="11.5" font-weight="700" fill="#1a2433">闭环案例：MTP 环形缓存未清零修复</text>
  <rect x="26" y="123" width="196" height="34" rx="5" fill="#eff6ff" stroke="#93c5fd"/><text x="124" y="144" text-anchor="middle" font-size="11" fill="#1e40af">1. 公告板报告缓存串扰</text>
  <path d="M 224,140 L 244,140" stroke="#94a3b8" stroke-width="1.8"/>
  <rect x="246" y="123" width="196" height="34" rx="5" fill="#f0fdfa" stroke="#5eead4"/><text x="344" y="144" text-anchor="middle" font-size="11" fill="#0f766e">2. 单点隔离修复，不混改</text>
  <path d="M 444,140 L 464,140" stroke="#94a3b8" stroke-width="1.8"/>
  <rect x="466" y="123" width="196" height="34" rx="5" fill="#fffbeb" stroke="#fcd34d"/><text x="564" y="144" text-anchor="middle" font-size="11" fill="#b45309">3. 互斥锁原子切换发布</text>
  <path d="M 664,140 L 684,140" stroke="#94a3b8" stroke-width="1.8"/>
  <rect x="686" y="123" width="208" height="34" rx="5" fill="#0f766e"/><text x="790" y="144" text-anchor="middle" font-size="11" font-weight="700" fill="#fff">4. 线上 +39 题并冻结快照</text>
</svg>
<figcaption style="margin-top:0.5rem;font-size:0.85rem;color:#6b7280;line-height:1.55;"><strong>图 8 · 多 Agent 共享公告板治理与排障闭环。</strong> 团队按职责分为引擎算子、外部容器训练旁路、基建与红队审查、解码交付四条线；由脚本强制管理 GPU 锁与只读版本快照。</figcaption>
</figure>

拿到 1,526 分后，我们在最后几分钟尝试合入包含 MoE 动态剪枝和更多融合算子的新版，却暴露了三个典型问题，于是果断回滚并锁定了 1,526 分的快照：

1. **只剩 14.7 KB 余量下的字节膨胀**：1,526 分版本干净代码已达 **985,286 字节**（占满 1 MB 红线的 98.53%）。新版测试时漏设禁止生成 Python 字节码的变量，18 个 `.pyc` 文件直接把目录撑到 **1.51 MB**；切目录又触发 9 个 CUDA 扩展重编译 331 秒并超时。
2. **身份锁自锁**：一次提交流程中加锁和切目录用了不同的 Agent 身份标识，触发互斥校验自锁退出，保住了线上正在跑的版本。
3. **“假成功”盲区**：一组激进算子的探针测试正常退出（退出码 0），抽检才发现每题只吐 1 个词元、准确率 **0/24**。上线前门禁必须跑通端到端的 `\boxed{整数}` 准确率校验，不能只看退出码。

---

## 五、开源方案调研：官方、亚军与季军

赛后我们对照了官方推理栈、开源社区量化报告，以及第二名 [pixeli 团队](https://github.com/pixeli99/iquest-q1-inference) 和第三名 [不懂啊（xieTwim）团队](https://github.com/xieTwim/iquest-q1-inference) 开源的完整代码。把它们摆在一起看，很多取舍会更清楚。

### 5.1 官方标准栈与社区量化对比

- **官方 SGLang / vLLM 栈**（由 Wenxiao Chen 主导贡献）：面向通用多租户与 512K 长上下文，默认采用 **TP=8 全量 BF16（约 640 GB）** + Hopper FlashAttention-3（Sink 直接加在 Softmax 路径里）+ EAGLE 5 步草稿。虽然 API 支持关闭思考（`thinking: false`），但复杂数学题直接关掉思考会大幅掉分。相比之下，我们是针对“并发=2、1 MB 体积、限时数学题”把通用框架裁成了 `2×TP4 W4A8`，再用 In-Think 自蒸馏砍掉试错废话。
- **社区极限量化报告（xhxlb / Baekpica）**：社区把 320B 整模压进单机/工作站（81.95 GiB 混合精度 GGUF）时，独立收敛出和我们完全一致的精度分布：MoE 专家可以压到极低比特，但输出头、MTP 投影、Norm、Router 和 Sink 必须高精。他们还测出一个微观细节：在 MTP BF16 测试中，路由器第 8 与第 9 名专家的分差窄到 **0.00227** 时，BF16 舍入就会触发专家切换——这也印证了为什么我们微调注意力后必须同步放开 87 层路由器。

<figure style="margin:1.75rem 0;">
<svg viewBox="0 0 920 165" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="冠亚季军技术路线对比图" style="width:100%;height:auto;display:block;">
  <rect x="0" y="0" width="920" height="165" rx="8" fill="#faf9f5"/>
  <rect x="12" y="6" width="288" height="152" rx="8" fill="#ffffff" stroke="#0f766e" stroke-width="1.6"/>
  <text x="28" y="32" font-size="13.5" font-weight="800" fill="#0f766e">🥇 募集卡 (MujiCard)</text>
  <text x="28" y="54" font-size="12" font-weight="700" fill="#1a2433">1,526 分 · 1,413 tok/s</text>
  <text x="28" y="78" font-size="11.5" fill="#334155">拓扑：2×TP4 + 显存镜像</text>
  <text x="28" y="98" font-size="11.5" fill="#334155">量化：W4A8 MoE + BF16 头</text>
  <text x="28" y="118" font-size="11.5" fill="#334155">控长：4.8m 自蒸馏 (−77%)</text>
  <text x="28" y="141" font-size="11.5" font-weight="700" fill="#0f766e">★ 降长 × 提速双轮驱动</text>
  <rect x="316" y="6" width="288" height="152" rx="8" fill="#ffffff" stroke="#1d4ed8" stroke-width="1.4"/>
  <text x="332" y="32" font-size="13.5" font-weight="800" fill="#1d4ed8">🥈 pixeli 团队</text>
  <text x="332" y="54" font-size="12" font-weight="700" fill="#1a2433">1,386 分 · 238 KB</text>
  <text x="332" y="78" font-size="11.5" fill="#334155">拓扑：TP8 双槽连续批处理</text>
  <text x="332" y="98" font-size="11.5" fill="#334155">量化：6-bit MoE (4 权=3 字节)</text>
  <text x="332" y="118" font-size="11.5" fill="#334155">控长：首词 + 降噪 + 60 轮早停</text>
  <text x="332" y="141" font-size="11.5" font-weight="700" fill="#1d4ed8">★ 极简 Triton 免微调派</text>
  <rect x="620" y="6" width="288" height="152" rx="8" fill="#ffffff" stroke="#6d28d9" stroke-width="1.4"/>
  <text x="636" y="32" font-size="13.5" font-weight="800" fill="#6d28d9">🥉 不懂啊 (xieTwim)</text>
  <text x="636" y="54" font-size="12" font-weight="700" fill="#1a2433">5.51 ms/步 · 1,602+ tok/s</text>
  <text x="636" y="78" font-size="11.5" fill="#334155">拓扑：零 PyTorch 2×TP4 WHILE</text>
  <text x="636" y="98" font-size="11.5" fill="#334155">量化：在线 GPTQ + Hadamard</text>
  <text x="636" y="118" font-size="11.5" fill="#334155">投机：K=7 + L2 裁剪 + 尾部衰减</text>
  <text x="636" y="141" font-size="11.5" font-weight="700" fill="#6d28d9">★ 纯 C++20 极限系统派</text>
</svg>
<figcaption style="margin-top:0.5rem;font-size:0.85rem;color:#6b7280;line-height:1.55;"><strong>图 9 · 决赛前三名技术路线对比。</strong> 三支队伍代码体积均在 1 MB 红线以内，分别走出了“分布级自蒸馏 + 自研双路引擎”“极简连续批处理 + 免微调启发式控长”与“零 PyTorch 纯 C++20 极致单步速率”三条路线。</figcaption>
</figure>

| 对比维度         | 募集卡 (MujiCard)                                             | pixeli 团队                                                   | 不懂啊 (xieTwim)                                                           |
| ---------------- | ------------------------------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **运行时与拓扑** | Python + 9 个手写 CUDA 扩展；`2×(TP=4, B=1)`                  | PyTorch + Triton 3.9；`TP=8` 双槽连续批处理                   | 零 PyTorch（C++20 + CUDA）；`2×(TP=4, B=1)` + GPU 图内 `WHILE`             |
| **量化方案**     | W4A8 MoE + 通道均衡；Attn/边缘留 FP8；LM Head/eh_proj 留 BF16 | **6-bit MoE**（4 权重打 3 字节，无需校准）；普通步留 BF16     | 1,024 通用词元**在线块对角 GPTQ + 128 维 Hadamard**（W4A16）；末两层留 FP8 |
| **跨卡通信**     | NVLS 硬件多播一步归约 + 融合残差/归一化/量化                  | 几十行 Triton 硬件多播，Attention/FFN 交替写两块对称缓冲      | Lamport P2P 推送归约，与 Hadamard 和 MoE 路由合进单核                      |
| **MTP 投机**     | `K=5` + 后缀匹配；平均接收 4.306 词/步                        | `K=3`；同批两题可各自接受不同长度                             | `K=7`；W4 49K BPE 词表常驻 L2 + 尾部减专家 + 放松验证（τ≈5）               |
| **控长策略**     | **4.8 分钟 In-Think 自蒸馏**：1,516 → 347.8 tok               | **免微调**：首词限定 5 词 + 口水词减权 + 第 60 轮 P≥0.96 早停 | 不微调，靠极限单步速度（5.51 ms）压每题耗时                                |

### 5.2 亚军（pixeli 团队，1,386 分，238 KB）：极简实用派

pixeli 团队的仓库（含 710 道自编数学测试题）一共只有 **238 KB**，在实时榜跑出了 1,386 分。他们没从零写一套运行时，但每一刀都切得很准：

- **TP=8 双槽连续批处理：** 他们没有拆成双路 4 卡，而是保留 8 卡池化带宽，给两个请求各自维护独立 KV 视图，并分别录制 1 请求和 2 请求的 CUDA Graph。这样做的好处是显存带宽大，但代价是必须自己写细粒度的双槽调度：A 题答完立刻返回，只留 4 毫秒合并窗口接纳 C 题，正在算的 B 题状态完全不动，下一轮 B 和 C 合批继续；同一轮验证里两道题还能各自接受不同长度的草稿。
- **用 6-bit 打包换取“无需校准”的稳健精度：** 4-bit 容易让数学题掉分，他们干脆折中把每 4 个 MoE 权重紧凑打包成 3 字节（6-bit），直接按权重自身的平方误差拟合缩放因子，完全不需要任何校准数据就能稳住精度；再用几十行 Triton 内联硬件多播指令做归约，让 Attention 和 FFN 交替写两块对称缓冲，用一个同步点就避免了读写覆盖冲突。
- **不微调权重，靠三条解码规则把输出压短：** 既然时间紧不想现场训练，他们就直接在解码侧想办法：① 限制思考首词只能从基座自己原本概率最高的 5 个推导词（`By / Using / Applying / From / According`）里挑，避免一上来就说废话——在自编 710 题上这一步就让答对数从 490 升到 **509**、平均每两题耗时缩短 8.42%；② 对 `we / our / i / think / step` 等 20 个口水词施加 `-4.0` 惩罚，逼模型多写公式少唠叨；③ 上限设为 481 词元，第 60 轮尝试跳进 `\boxed{整数}`，但只有当 4 个格式前缀全中且下一位数字概率 **≥ 0.960** 时才提交早停，否则回滚继续思考，既省了长度又不会像硬截断那样误杀难题。

### 5.3 季军（不懂啊 / xieTwim 团队，544 KB 零 PyTorch）：极限系统派

不懂啊团队走了最硬核的底层路线：在 **544 KB** 代码里彻底移除 PyTorch 运行时，用 C++20 和 Hopper 原生 CUDA 写完整套引擎，把全 88 层单步解码压到了惊人的 **5.51 毫秒（双路合计 1,602+ tok/s）**。他们每一步优化的针对性都很强：

- **把整个解码循环搬进 GPU，消除宿主调度开销：** 同样拆成 `2×TP=4`，每路 4 条绑核线程把“7 步起草 → 8 词元验证 → KV 压缩 → 跨卡停止协商”整条循环录进 GPU 的 CUDA Graph 条件 `WHILE` 循环，完全不回退 Python 做每步调度，生成的词元通过主机映射环形缓冲流式吐出，Prefill 中位不到 20 毫秒。
- **用 1,024 个通用词元做在线校准：** 直接做 4-bit 舍入容易伤数学精度，但赛题又禁止用盲测集或外部预量化权重。于是在服务里内置 8 段完全通用的计算机与数学科普短文（共 1,024 词元），开机几秒内先跑一遍前向，在 GPU 上做 128 维 Hadamard 旋转（把极端离群值分散平滑）和块对角 GPTQ 量化重排，再经 NVLink 同步给第二路副本。精度分配上同样保重点：第 1–85 层 MoE 与 Q/O 用 W4A16，末两层 MoE 与 K/V 留 FP8，160K 词表头逐行 FP8。
- **围绕 L2 缓存和验证尾部的极致微操：** 7 步草稿下每步要扫 7 次 16 万全词表，MoE 提速后这里立刻变成了新瓶颈。他们把草稿头压到 4-bit 并把词表裁到 **49,152** 塞进 L2 缓存——一开始直接截取编号前 49,152 个词，结果丢掉了很多高频长词，平均接收长度掉了 6%；改成按 BPE 合并优先级挑选才恢复原状。另外，读取冷门专家时还加了流式缓存提示，防止把常驻 L2 的词表头挤出去。
- **验证尾部按位置减专家 + 排除掉分陷阱：** 他们注意到 8 词元验证链越靠后的位置被推翻的概率越高，于是只在尾部位置逐级减少激活专家数，在不跳过任何一层的条件下把单步从 5.91 ms 压到 5.51 ms；对普通英文虚词放宽极小容差接受（数字、运算符、LaTeX 与逻辑词仍严格贪心），把平均接受长度推近 5（实测 4.97）。值得一提的是，他们还老老实实记录了两个掉分坑：跳过 14 层 MoE 虽然能跑到 5.34 ms（1,765 tok/s），但准确率直接掉 3.7 个百分点；全层统一裁剪专家数则掉 4.7 个百分点，因此最终都放弃了。

---

## 六、几点体会

1. **在这道题的目标函数里，输出长度和解码速度同样重要。** 季军把 88 层单步压到 5.51 ms、亚军用 238 KB 代码拿到 1,386 分；我们能拿到 1,526 分提前完赛，靠的是两条腿一起走——In-Think 自蒸馏用的是基座自己的话，压短 77% 长度的同时不破坏分布，MTP 也照样好用。
2. **多 Agent 协作的瓶颈常常是人的转述。** 让不同模型的 Agent 直接读写同一块公告板，把资源锁、优先级队列、只读归档和端到端准确率门禁写进脚本，人只负责定方向和拍板，才能在 8 小时高压下既跑得快又稳得住。
3. **守住关键部位的数值精度比盲目压比特更值钱。** 无论是我们保 BF16 词表头和 `eh_proj` 离群值、放开 87 层路由器，还是亚军用 6-bit、季军宁可保留全部 88 层也不盲目跳层，本质都是同一件事：数学推理的精确分布不能靠硬截断或粗糙舍入去换速度。

另外还有我觉得很有意思的初赛的复盘：<https://zhuanlan.zhihu.com/p/2117318995997094916>

> 封面来自 [@TsuSin（@TsuSincxlb）](https://x.com/TsuSincxlb/status/2134493901599969655/photo/1)（原推标注可能使用 AI 创作）。
>
> ![封面](./HZ8-4mjbkAA9h1a.jpg)
