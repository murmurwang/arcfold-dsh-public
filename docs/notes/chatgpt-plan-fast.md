# 决策：[152-D1] 用 Codex 额度聊天时无法选择快速回复

Status: proposed
observed_in_version: 测试版二 0.8.2
fixed_in: pending
user_verified: pending

## 来源

给arcfold用codex额度的时候加一个1.5倍速的选项

## 问题

当前订阅设置只能选模型，发送主对话时没有速度选项。

## 方案

在 ChatGPT 订阅的模型设置中加入标准与快速档，按当前账号和模型保存，仅影响该模型后续主对话。1.5 倍速对应 Codex Fast，具体倍率按服务说明展示，提示更多额度。默认标准。

## 预期效果

用户能开关快速回复，后台任务和其他付费方式不变。

## 考虑过的其他做法

固定展示 1.5 倍可能与不同模型实际提供的倍率冲突。

## 验收标准

- 模型拿到的工具和原版 DSH 一致：未安装 Arcfold 时用 standard 取原版完整工具基准；安装后 arcfold-main 核对 bash、read、write、edit、glob、grep（Arcfold 会关闭 standard）。实际会话 request/header 与模拟服务收到的清单均须核对，缺项判失败。

- 检查默认、选择、读回、关闭、账号和模型隔离、后台不加速、请求参数与额度提示。

## 风险

服务端可能限制权限或调整倍率，快速档增加额度消耗。
