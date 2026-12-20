# CHANGELOG

记录每个版本"相对上一版改了什么、为什么"。学习时最有价值的不是最终代码，而是这些改动的原因。

## v1 · 第 1 章初始版本

从零建立，无前置版本。

| 文件 | 作用 |
|---|---|
| `src/types.ts` | 对话词汇表：`Message` / `ToolCall` / `ToolSpec` / `isError` |
| `src/llm.ts` | `LlmAdapter` 接口 + DeepSeek(OpenAI 兼容) 实现 + 脚本化实现 |
| `src/tools.ts` | `ToolDefinition` / 注册表 / `runTool` 执行器 + `read_file` + `run_cmd` |
| `src/loop.ts` | `runAgentLoop`：请求 → 记账 → 执行工具 → 再请求，带 `maxSteps` |
| `src/main.ts` | 入口、系统提示词、过程打印、`--mock` |
| `src/config.ts` | 环境变量配置 |

本章的取舍（都是刻意的）：

- 工具**串行**执行 —— 先保证语义正确，并发留给第 6 章。
- 工具**不做 schema 校验** —— 第 3 章补，届时会看到"模型给错参数"有多常见。
- 输出**直接截断** —— 第 3 章换成落盘 + 定位符。
- 只有 `read_file` / `run_cmd` 两个工具 —— 够用就好，能力边界由工具决定。
