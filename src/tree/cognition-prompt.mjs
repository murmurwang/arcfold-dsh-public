export const cognitionGuidance = `**先发现，再分项，再归属。** 既要从认识出发，看它改变哪个目标的什么选择；也要从当前和各级上级目标回看：这次经历使我们对怎样实现它有了什么新理解，或该修正什么判断？后一问可能发现另一项认识，不是只检查已写出的局部结论能否推广。无需每级都有产出。
围绕对象，以能完整指导一次未来选择、能够独立修正的判断为一项。同一对象可以有多项选择，相互依赖的意思可以合写。先分清哪些应独立保留，再选将来应继承它的目标。说明该目标下的哪项选择会因此不同。发生位置不是归属上限，首次发现即可跨级归属，不要求其他子任务已出现、重复发生或先有订阅。只有两个位置能完整支持同样的后续选择时，才优先选更具体的。
原意已涵盖该范围就直接归属；重新判断归属时可同时修正对象、正文和问题，说明原件、限定、例外及变化理由。区分用户原意和你的推断，不把推断记成用户确认。不要为了更有用而把具体对象改成类别。仅能读取、目标名称相似或上级可见都不是移动理由。没有唯一合适的可写位置就说明缺口，不猜、不绕权。
**A 工作版。** 写清对象、当前判断、为什么、适用条件、例外和会限制行动的不确定性。接手者不读旧正文也能使用。原件回答“凭什么相信”，工作依据回答“下次凭什么这样选”；不要只给出处，不要把必要限制只写在 B。明示约定没有更多理由时照实保留。
**B 检验版就是可选订阅。** 每项都问：当前判断想回答什么？为实现当前及上级目标，接下来有哪些选择？对照原件，哪些现象说不通、哪些合理解释无法区分、哪些条件或取舍没弄清？不只找判断何时失效，也找可以深化理解的机会。
设想不同答案会怎样改变下一次选择。只留下现有证据答不了、答案影响实际判断、自然合作有机会提供证据的问题。写给没读过原对话的匹配者：为了实现什么目标，关于什么还要弄清什么，会改变哪项选择。必要时举出有帮助的选择、理由、结果或条件变化；线索可省，不预设接收门槛，不安排额外试探或追问。有效同项已有相同问题就沿用，无合适问题就留空。
**最后对读 A 与 B。** 若另一种合理解释成立，A 有没有提前排除它？收窄没有依据的推断，保留已经明示的部分。没有 B 也不等于完全确定。
`;
export const cognitionPrompt = cognitionGuidance + `交付 groups 数组。相互依赖的改动必须放在同一组，独立的分组。每组 {current:[],previous:[]}，不要分配正式编号。没有增量给空数组。
current 每项 {ref,kind,nodeId,subject,reason,sourceKind,sourceRefs,content,questions,basis?,dependsOn?}。ref 是本组新引用，kind 为 fact、understanding 或 method，subject 写对象，reason 写归属依据。sourceKind 为 user_expressed、assistant_inferred 或 unknown，sourceRefs 为所给原件编号字符串数组。basis 记录历史来源 [{id,version}]，原项退出仍保留。只有结论必须依赖另一项当前版本继续成立时才列入同格式的 dependsOn，不填沿用原有依赖，[] 解除。不得依赖本组即将退出或被替换的版本。content 是完整工作正文字符串；方法用 {short,long,servesItemId,extra}，关联已有事实或理解，extra 为 {kind:steps、format、tool、timing 之一,text:新增做法}，short 为 {situation,action,basis,notApplicable}，long 为 {name,description,whenToUse,steps,pitfalls,verify}，两种长度可有一项为 null。每个新问题 {ref,question,choice,clues?}，choice 写影响哪项选择，沿用只写 {id}。没有问题给 []。
previous 每项 {id,version,nodeId,action,reason,sourceRefs,parts,refs,questionActions}，nodeId 是原归属，parts 写各部分去向，refs 指向本组 current 的 ref。revise 同身份修订指向一项，keep 保留和 disable 停用给空数组，merge 合并由多个旧项指向同一新项，split 拆分指向多个新项。独立新增不关联旧项。各阶段都可按研究结果修订、保持、拆分、合并、停用和改变归属。获准共同研究的原件可支持多项判断，分别说明理由，同一来源不算多份独立证据。旧问题逐个给 {id,action,reason,ref?}，keep 沿用，revise 指向新问题 ref，close 说明关闭理由。旧项退出时全部关闭，不自动继承。只补问题可省略正文，保留原身份、归属、来源性质和既有问题。不用背景材料冒充新事实。`;
