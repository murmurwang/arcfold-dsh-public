# 决策：[114-D2] 发布 0.8.2，改进目标背景、学习与归纳

Status: proposed
observed_in_version: 0.8.1
fixed_in: 0.8.2
release_source: c5867159dc99490692ab392d5c45c930be7e44c9
summary: 目标调整在回答前生效，学习区分当次动作和长期要求，整理从有共同理由的理解中提炼原则，并用用户反馈核对反复出现的问题。
user_verified: pending

## 来源

开发者要求走发版流程。已核对 GitHub 最新正式发行和 npm 上的核心包与界面包，均为 0.8.1。主线从 0.8.1 到 `c586715` 有 22 个已合入的代码改动，每个改动各有一份更新说明，对应 PR #92–#113。0.8.2 尚未制作待验证的安装包，远端也没有占用该版本号。[0.8.1 到选定源码的差异](https://github.com/murmurwang/arcfold-dsh-public/compare/v0.8.1...c586715)

## 问题

正式安装包仍使用旧的目标调整、学习和整理行为。用户调整目标后，要到下一轮才用得上调整后的背景。协作中已经做完的动作容易混进长期要求，重复或不可靠的理解也会给后续回答增加负担。22 项改动已经共同进入主线，需要用同一套正式包验证升级和关键行为。

## 方案

沿用前一次发版盘点拟定的 0.8.2，更新拟发范围为主线已合入的全部 22 项。发行本身另开一条定版 PR，统一核心包、界面包和锁文件的版本，汇总更新说明。范围按头部固定的源码提交核对，新增产品改动须重新确认范围。

| PR | 这项改了什么 |
| --- | --- |
| [#92](https://github.com/murmurwang/arcfold-dsh-public/pull/92) | 检验证据不足时保留合格部分，无合格内容就结束任务。 |
| [#93](https://github.com/murmurwang/arcfold-dsh-public/pull/93) | 换会话转去别的目标后，等旧目标的对话和学习结算，再整理一次。 |
| [#94](https://github.com/murmurwang/arcfold-dsh-public/pull/94) | 挪位置、改名或加上级目标在回答前生效，当轮用上新背景，面板显示理由。 |
| [#95](https://github.com/murmurwang/arcfold-dsh-public/pull/95) | 停用根据反思报告自动追加指令或更改设置的后台环节。 |
| [#96](https://github.com/murmurwang/arcfold-dsh-public/pull/96) | 目标可存有出处的事实，方法可关联事实或理解，反馈可按类别记录。 |
| [#97](https://github.com/murmurwang/arcfold-dsh-public/pull/97) | 发给助手的目标背景按层保存，变化较小时只追加变化的行。 |
| [#98](https://github.com/murmurwang/arcfold-dsh-public/pull/98) | 优先给助手当前目标的背景，按需通过编号读取条目全文。 |
| [#99](https://github.com/murmurwang/arcfold-dsh-public/pull/99) | 学习改在离开、暂停、完成、压缩或累计 20 轮时批量处理。用户也可直接让助手记、改或撤回。 |
| [#100](https://github.com/murmurwang/arcfold-dsh-public/pull/100) | 累计两次同类负向反馈后，回看原话和当时实际使用的条目，再按证据判断能否修正。 |
| [#101](https://github.com/murmurwang/arcfold-dsh-public/pull/101) | 合并重复条目，检查共同理解保留了哪些原意，并保留原文和恢复入口。 |
| [#102](https://github.com/murmurwang/arcfold-dsh-public/pull/102) | 移除已停用的逐轮学习指令和回复格式，旧记录仍可查。 |
| [#103](https://github.com/murmurwang/arcfold-dsh-public/pull/103) | 同一组目标只在首次发送完整编号表，随后发变化，达到阈值再更新整表。 |
| [#104](https://github.com/murmurwang/arcfold-dsh-public/pull/104) | 用条目首次写入的时间核对反思归因，避免把后来学到的条目当成当时漏带。 |
| [#105](https://github.com/murmurwang/arcfold-dsh-public/pull/105) | 一条学习结果格式出错时保留其他合格结果，整份无法读取时可重试一次。 |
| [#106](https://github.com/murmurwang/arcfold-dsh-public/pull/106) | 归纳加进原文没有的条件、范围或结论时，退回该组，原条目仍可用。 |
| [#107](https://github.com/murmurwang/arcfold-dsh-public/pull/107) | 先合并同对象同意思的条目，再逐条看理由，只从有共同理由的理解里提炼原则。 |
| [#108](https://github.com/murmurwang/arcfold-dsh-public/pull/108) | 学习围绕用户在说的对象写理解，临时指令放进摘要。 |
| [#109](https://github.com/murmurwang/arcfold-dsh-public/pull/109) | 兼容缺少决定列表的目标摘要，Arcfold 标签页仍可打开。 |
| [#110](https://github.com/murmurwang/arcfold-dsh-public/pull/110) | 被合并的重复项可省略单独判断。合并项未判断或判为不能归纳，合并后的条目本次也不参与提炼。 |
| [#111](https://github.com/murmurwang/arcfold-dsh-public/pull/111) | 逐点判断以后是否还要照做，避免把已经做完的下一步记成长久要求。 |
| [#112](https://github.com/murmurwang/arcfold-dsh-public/pull/112) | 先分清当次动作和后续要求，再按对象写条目。当次动作按进度留在摘要。 |
| [#113](https://github.com/murmurwang/arcfold-dsh-public/pull/113) | 学习和统计采用 13 类反馈信号，按同一目标上同一条信息的问题是否重复触发反思。 |

对齐后按入口完成定版 PR、自动检查和独立审阅，合入后制作待验证的两份安装包。日常预览安装和正式公开分别绑定本次实际安装包开批准单。

## 预期效果

用户从 0.8.1 更新即可使用上述能力。在一轮对话里调整目标后，回答可用上调整后的背景。学习把当次动作留在摘要，对以后仍有效的要求可留下条目。整理重复理解时能回查依据，反馈重复出现时能回看当时实际发生了什么。

## 考虑过的其他做法

暂缓，继续使用 0.8.1，等既定真实验收齐备后再定版。如果要缩小范围，重新选择并核对用于发行的源码，然后展示新决策供确认。

## 验收标准

- 两份实际安装包都标为 0.8.2，独立重复构建的文件逐字节一致。发行说明覆盖 #92–#113 的 22 项改动。
- 用这两份包在隔离账户验证安装、从 0.8.1 更新、合成对话、下载失败恢复、重启后读回已有目标和学习记录。
- 用本次安装包完成下列发布前待办，记录输入、运行环境和实际结果。#94 继续执行 092-D3 的既定要求，其真实回放结论尚未核实。发布前核对原版工具清单，在真实窗口查看目标调整及理由，并按开发者给出的结构标准答案完成已核实的 10 个独立轮次各 3 次的准确性和耗时比较。

## 发布前待办

- 调整目标位置后，本轮用上新上级的背景，目标面板显示调整及理由。完成 092-D3 既定的工具清单核对和真实输入回放；准确性变差或耗时明显增长时暂停发布。
- 同一段对话同时包含当次指令和长期要求时，当次动作留在摘要，长期要求进入目标条目，重启后仍能读回。
- 合并重复理解时保留出处。提炼原则时保留适用条件和例外，超出来源的内容不写入，原条目仍可查。

## 风险

目标调整发生在回答前，既定真实回放用来确认准确性和等待时间。学习、归纳和反思的结果还要在本次安装包检查。打包和模拟验收无模型费。发行 PR 审阅按现有授权，单次估算上限 1 美元，同一 PR 累计上限 3 美元。真实回放须先单独估价并获授权。
