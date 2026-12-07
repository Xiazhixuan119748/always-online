
## 2026-12-04｜Axel Labs 单活跃 RTX 4090 运行 748B DeepSeek
- [原文](https://axel-labs.com/research/deepseek-v4-1-flash-on-one-rtx-4090) / [HN](https://news.ycombinator.com/item?id=50751970)。厂商演示，非独立复现：EPYC 9534 单路、468.1 GiB 进程驻留 RAM、0 swap、一张活跃 4090 占 22.7/24 GiB；另三张安装但未参与。官方 checkpoint 510.3 GB，按发布版 FP8 + MXFP4、未重新量化，作者报 52 个文件通过 SHA-256。不等于全精度或未改推理引擎。结果主要是主存承载，未披露 SSD 是否参与、专家调度或完整复现配置；DDR4 为未来测试。
- SVG 单请求 78.76 tok/s 解码、74.91 端到端，TTFT 4.50s；18 条短文/代码 42.81 解码 tok/s；127,993 token 日志精确取三值，TTFT 196.90s，端到端 199.95s。选型关注整机内存带宽、典型上下文 TTFT、并发，而非单条 SVG 峰值。适合纳入 LLM 工程简报，无需即时告警。
