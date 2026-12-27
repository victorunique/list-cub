# ListCub v1.0 GA · UI/UX 设计规范

适用于年轻家长、孩子和一起购物的家庭成员。核心操作是迅速记下要买的东西、在货架前确认数量、离店时保留没买到的部分。界面统一使用英文，照片和用户输入保持原样。唯一固定配色、尺寸与配图见 [设计系统](DESIGN-SYSTEM.md)。

## 1. 阅读和验证方式

解压后先打开 [设计总览](Overview.html)，可从 11 个入口进入 [交互原型](index.html)。场景之间的操作在当前页面生效，刷新恢复样例。演示访问码、管理员演示码及样例私密 PIN 均为 123456，切勿输入真实密码或私密内容。

本包是设计与交互参考。正式版行为遵循 ListCub PRD 1.0，数据存储、安全、冲突策略遵循 TDD。预览图为按规格绘制的布局图。原型中语音、联网、常亮、身份校验为模拟，管理员页面为只读示意。正式版功能在下文完整说明。

| 入口 | 可体验的内容 |
| --- | --- |
| [Unlock](index.html#lock) | 家庭解锁与错误提示 |
| [My lists](index.html#lists) | 普通和私密清单、新建入口 |
| [Weekly shop](index.html) | 搜寻商品、快速录入、勾选和撤销 |
| [Partial purchase](index.html#quantity) | 已购量、剩余量与缺货 |
| [Finish shopping](index.html#finish) | 离店前保留剩余需求 |
| [Edit item](index.html#edit) | 名称、备注、数量与参考照片 |
| [Purchased](index.html#purchased) | 展开已购买商品、取消完成 |
| [Private list](index.html#private) | 独立 PIN 解锁 |
| [Offline](index.html#offline) | 弱网时可进行的购物操作 |
| [Settings](index.html#settings) | 设备设置与管理员入口 |
| [Empty list](index.html#empty) | 第一件商品的引导 |

## 2. 家庭场景的设计判断

孩子需要直接看懂“哪件还没有买”；家长在推车时需要单手完成操作。左侧圆圈始终表示买齐，名称始终编辑，图片始终放大，右侧数量始终调整已购量。不要将整行绑定到勾选，避免查看备注时误划掉商品。

日常操作每次只问一个问题。最常见的购买不弹窗。只有数量调整、重名选择、结束购物和不可逆操作需要进一步确认。品牌趣味来自小熊、温暖色彩和适度圆角。避免积分、排名、连续打卡、拟声词和训斥式错误提示。

## 3. 页面与操作

### UX-01 · 家庭入口和 PIN

- 首次部署依次进行 Set up ListCub、Verify setup token、Create family passcode、Create admin passcode、Save recovery code。每步说明谁应保管凭据。生成的恢复码只出现一次，提供 Copy 和 I’ve saved my code。正式页面不得展示示例凭据。
- 家庭解锁显示应用名、一只小熊和一个输入框。支持数字或字母数字，允许粘贴，含前导零时不得丢失。数字形式可唤起数字键盘，保留 Use letters。错误时不清除家庭清单，不用摇晃动画。限流时给出可重试时间。
- 登录后返回本设备上次清单。上次为私密清单时先出锁定入口。若上次清单不可用则显示 My lists。Lock app 立即遮蔽页面，Sign out 在有未同步内容时说明会丢失哪些更改。
- 私密入口固定为 Private list。不得透露名称、商品、照片、数量、进度、最近活动或自定义图标。必须在线验证对应 PIN。管理员同样遵循此流程。离开或转后台时清空敏感内容，返回时先显示锁定页。

### UX-02 · 清单切换与维护

手机点左上角清单按钮打开底部清单选择器。桌面侧栏常驻，普通清单旁数字为未买齐条目数。当前项使用浅薄荷底并提供 aria-current。新用户尚未创建清单时显示 Create your first list。

| 动作 | 字段或确认 | 完成后 |
| --- | --- | --- |
| New list | List name、Keep for、可选 Private PIN | 进入空清单，焦点可直接移至录入 |
| List settings | 名称、期限、到期预览，支持 Never 和 Custom | 只改期限不延长原修改时间。立即到期须重新确认 |
| Duplicate list | 新名称，原件私密时必须指定新 PIN | 保留商品、照片和顺序，购买与缺货归零 |
| Clear list | 明确提示包含未买商品和图片 | 保留名称、期限与访问限制 |
| Delete list | 明确永久删除整份清单 | 返回上一份可用清单或 My lists |

清空与删除放在更多菜单末尾，两者各自使用有语义的红色动词。普通家庭成员可以删除已获准访问的清单。危险确认不自动聚焦红色按钮，Esc 或关闭图标均应安全取消。

### UX-03 · 快速录入与编辑

1. 点击 Add an item…，输入商品后 Enter 即可继续下一件。空输入点加号打开详细表单。手机录入区固定在底部，桌面位于进度下方。中文输入法候选确认不应添加一条半成品。
2. 一次粘贴或听写多个商品时按换行、逗号、中文逗号和顿号生成可编辑预览。示例 `Milk，鸡蛋、500g beef` 生成三条，最后一条显示 beef 与 500 g。允许 Keep as one item。无法可靠识别时保留原文。
3. 同一清单已有同名商品时提示 Already on your list，并提供 Edit existing、Add anyway、Skip。未确认时不要合并数量。对像 7UP 这样的商品保留完整名称。
4. 网页麦克风首次使用说明浏览器可能远程处理。开始录音后清楚显示 Stop 和 Cancel，取消不修改已有草稿。拒绝权限或设备不支持时继续允许系统键盘听写和打字。原型用样例文本演示预览。
5. 点名称打开 Edit item。数量、单位、备注、照片可省略。没有名称但有照片时显示 Untitled item。添加、替换与移除照片不影响商品数量。上传失败保留旧图，说明如何换图。图片上提供完整查看和关闭。
6. 点击已有商品的数量只改变已购量。目标数量与单位在编辑页更改。已购量存在时若目标变小、移除或更换单位，展示原进度并要求明确修正。取消保留原值。
7. 拖动排序同时提供 Move up 和 Move down。键盘可用，首尾方向有清晰禁用状态。重排时不要改变购买状态。

### UX-04 · 商品行与部分购买

![购物与部分购买](previews/mobile.png)

| 状态 | 行内呈现 | 点击左侧 | 点击数量 |
| --- | --- | --- | --- |
| Pending | 空心圆，正常文字 | 全部买齐 | 调整已购量 |
| Partial | 半填圆，2 / 3 与 1 left，留在待购区 | 买齐剩余 | 修正进度 |
| Unavailable | 追加文字标签，可与 Partial 共存 | 买齐并清除缺货 | 保留已购量，允许标记剩余缺货 |
| Purchased | 绿色勾号、删除线、可折叠区域 | 取消完成，进度归零 | 修正数量并按结果移动 |

**黄金路径**。家长要买 3 盒牛奶，只有 2 盒。点右边数量，使用加减或直接输入 2。看到 1 carton left 后可选 The rest is unavailable，点击 Update quantity。此时牛奶仍是一个待买条目。若后来又找到一盒，点圆圈即可买齐。误操作点 Undo 则恢复 2/3、缺货标记和原位置。

无目标量商品只提供完成和缺货，不出现虚构的 1。小数支持直接修改。输入错误时靠近输入框说明有效范围并保留原输入。进度条只按条目计数，比如 3 of 8 bought · 5 left，不能将数量与重量求和。Undo 不是回收站。

### UX-05 · 结束购物

Finish shopping 放在待购标题旁，点击只打开预览。手机使用底部抽屉，桌面使用居中确认窗。显示将移除的条目数、保留数、部分购买的剩余量及不可恢复说明。示例初始为 Remove 3 bought、Keep 5 remaining、Whole milk 1 carton left。完成后 0 of 5 bought，缺货重置。无剩余时保留空清单。

- 离线或待同步时禁止提交，给出明确原因。其他设备已改变预览时显示 This list has changed. Review it again.，提供 Review changes。
- 清空全部和删除清单均不出现在离店主操作内。选择取消时原清单不变。
- 重试期间禁用重复提交，后端按幂等请求处理。只有服务端确认后才移除已购项。

### UX-06 · 同步、离线与冲突

| 状态 | 英文提示 | 操作 |
| --- | --- | --- |
| 已同步 | Synced | 状态详情可查看最近同步，正常页面不反复弹出提示 |
| 待同步 | 2 changes pending | 保留标记，等待上传 |
| 断网 | Offline · Changes will sync when you’re back online. | 仅普通已缓存清单可查看、勾选和改已购数量 |
| 缓存不可用 | This list isn’t available offline. | Retry，不伪造空清单 |
| 私密清单断网 | Connect to open a private list. | 先遮蔽再提示，不能显示过往数据 |
| 写入失败 | Couldn’t save this change. | Retry，保留可重试草稿 |
| 同商品冲突 | This quantity changed on another device. | 显示 On this device 与 On the list，明确选择 Keep mine 或 Use latest |
| 目标或轮次改变 | Review the new quantity. | 展示最新目标并重新确认，禁止自动相加 |
| 已删除或权限撤销 | This list is no longer available. | 停止重放，回到可访问页面，不显示敏感名称 |

恢复前台时立即检查，页面可见时默认 30 秒轮询。页面隐藏时不轮询。离线状态区别于录入成功，只有已持久化的本机更改才显示待同步。

### UX-07 · 家庭设置与管理

- Settings 顶层包含 Connection、Keep screen awake、Lock app、Administration 和 Sign out。设备不支持常亮时提供解释或隐藏。整个产品不提供外观切换。
- Administration 先单独验证管理口令。分为 Family access、Default expiry、Data transfer、Danger zone。修改访问密码明确提示 All devices, including this one, will be signed out.。
- 恢复管理员口令需 Recovery Code，完成后提示保存新恢复码。任何恢复流程均不得读取或替换私密 PIN。
- 导出默认只选普通清单。私密清单逐一在线验证 PIN。下载前说明明文、无照片、无凭据和纯图片商品信息损失。导入先显示新增、重名、跳过和缺图数量，为私密清单设置新 PIN，不覆盖同名清单。
- 管理员忘记私密 PIN 只有 Destroy private list 例外路径。再次验证管理员身份，单独选择目标，明确告知不可恢复并二次确认。禁止批量默认选中、展示名称或通过重设 PIN 解锁。不能辨认目标时提供取消。

## 4. 可访问性和质量验收

- [ ] 320、390、768、1024、1360 CSS px 宽度及主屏幕启动模式均可完成购物。200% 文本放大、长中文、英文字母长串和小数单位不遮住主操作。
- [ ] 可用触控、键盘和辅助技术操作。每个图标按钮用英文表达动作和目标。半选使用 mixed 语义，已购区域用 aria-expanded，提示使用适当的 live region。
- [ ] 弹层打开后焦点留在弹层内。Esc 关闭，焦点回到触发按钮。触发商品移动后焦点返回邻近可用商品，避免列表跳到顶部。
- [ ] 盲测一名家长和一名较年轻的使用者，观察能否独立完成添加、买齐、查看照片、部分购买及误触恢复。只使用虚构清单，不收集身份或录音。此项为建议的可用性检查，尚未执行。
- [ ] 通过 PRD AC-01～08 身份与私密性、AC-09～18 录入及购物、AC-19～25 离线和设备、AC-26～28 部署及可访问性。原型预览不能代替这些正式版验收。
- [ ] 在系统明亮与暗色外观偏好下验证 ListCub 仍使用同一套固定色板。开启系统强制颜色时保留可访问性适配。
