# 决策：[130-D1] 让本地 Arcfold 使用 ChatGPT 订阅额度

Status: proposed
observed_in_version: 0.8.3 预览（第 1 次候选）
fixed_in: pending
user_verified: pending

## 来源

Murphy 本轮希望用 Codex 额度运行 Arcfold，确认启动方案准备

## 问题

已有 ChatGPT 订阅的用户希望在 Arcfold 里直接使用套餐额度。0.8.3 的 OpenAI 通道使用 API 凭据，且 src/openai-transport.mjs 固定检查模型和推理参数，仅换凭据无法保证兼容。

## 方案

1. 本地开源版在设置里增加「使用 ChatGPT 订阅」。保留 DSH、现有界面、工具审批、长期记忆和两条 API 路线。已有用户的选择保持原样。
2. 通过系统浏览器完成官方登录和套餐用量授权，分别检查身份与推理权限。用 PKCE、随机 state 和本机回调，按安装持久化匿名主机标识。凭据存系统钥匙串，支持续期与退出。无需安装 Codex，不读取其登录文件。
3. 从账户可用模型中仅展示已适配的选项。主对话与后台学习分别选择，首次设置可明确勾选两者。逐项核对上下文准备、主回答、工具续轮、复核、归纳及目标执行的实际请求归属。全部选订阅时无需 API Key。未获授权的后台任务暂停并提示。
4. 输入区显示当前用量来源和管理入口，开启后台前说明会额外消耗共享额度。沿用 DSH 请求校验，为订阅单独适配参数。使用流式 Responses 请求，关闭服务端存储。未获权限、超限或不兼容时说明原因，保留已有结果，不静默改用 API Key，不自动购买额度或重放工具。

## 预期效果

用户登录并授权一次，能在原界面完成对话、调用工具并让学习结果进入后续对话。退出后停止使用该账户，用户可自行切回原有路线。

## 考虑过的其他做法

Codex 插件适合在 Codex 内使用 Arcfold 工具。嵌入 Codex App Server 需要协调两套会话和工具执行逻辑。本次只增加订阅接入，保留 DSH 执行流程。

## 验收标准

- 模型拿到的工具和原版 DSH 一致：未安装 Arcfold 时用 standard 取原版完整工具基准；安装后 arcfold-main 核对 bash、read、write、edit、glob、grep（Arcfold 会关闭 standard）。实际会话 request/header 与模拟服务收到的清单均须核对，缺项判失败。

- 隔离环境无 API Key，覆盖登录、取消、只授予身份、续期、重启、退出、换号。日志、轨迹、导出和前端都不得出现凭据。
- 以模拟服务逐次核对请求去向。验证主聊与学习分别选择及全订阅模式，完成一次工具调用、一次纠正学习和新会话复用。检查超限、断流、模型下架和权限撤回，确认无跨账户取用、重复执行或隐性 API 扣费。原有两条路线回归通过。
- 真实账号另经授权在隔离环境核对套餐用量与上述关键链路。未观测到的结果标为未确认，模拟通过不代替真实可用。

## 风险

套餐额度与 Codex 等共享。若用户已允许第三方应用消耗额外 credits，可能扣减余额。后台学习会将所需上下文发送给 OpenAI。只登录不代表有套餐权限，实际模型和参数以账户返回与实测为准。付费版、远程托管、日常安装改动和正式发布均不在本次范围。

[官方接入说明](https://developers.openai.com/siwc/token-sharing-open-source) · [模型与推理](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)
