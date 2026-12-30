# ListCub 技术设计文档

| 项目 | 约定 |
| --- | --- |
| 目标 | v1.0.0 GA · 2026-12-27 · 设计稿 1.1（认证极简修订） |
| 基线 | ListCub PRD 1.1，仓库路径 `docs/PRD.md` |
| 范围 | 浏览器、Worker、D1、离线队列、安全、迁移、部署与验证 |
| 交付边界 | 单一用户角色 + 单一 Cloudflare Runtime Secret `ACCESS_PASSCODE` + 全普通家庭清单。 |

**一次购物的正确结果**是所有设备最终只保留未买齐的数量。网络失败不能把同一次购买重复计算，旧设备不能复活已删商品。以下设计以这两项约束为主线。

## 目录

1. [架构与模块](#architecture)
2. [信任边界与凭据](#security)
3. [数据模型与不变量](#data)
4. [写入协议与结束购物](#commit)
5. [API 合约](#api)
6. [跨设备同步与断网恢复](#offline)
7. [输入、照片与设备能力](#devices)
8. [删除、到期与 JSON 迁移](#lifecycle)
9. [部署、预算与运行检查](#ops)
10. [验证计划与实施顺序](#tests)
11. [实现默认值与资料](#references)

<a id="architecture"></a>

## 1. 架构与模块

### 1.1 单实例部署

一个 GitHub 仓库构建一套同源 PWA 和一个 Worker。每个家庭独占一个 D1 数据库。使用者无需个人账号。业务 API 与照片均由 Worker 检查会话权限，公开静态资源只包含应用外壳。

```mermaid
flowchart TD
    A["浏览器或已安装 PWA"] --> B["公开静态资源"]
    A --> C["同源 API"]
    A --> D["IndexedDB 清单缓存与操作队列"]
    C --> F["Hono 会话与 CSRF 校验"]
    F --> G["领域服务与写入协议"]
    G --> H["D1 清单、照片、会话"]
    I["Cron 到期清理"] --> H
```

- 客户端使用 TypeScript、React、Vite、Tailwind CSS。页面通过领域命令读写，不从组件直接操作 IndexedDB 或构造 SQL。
- Worker 使用 Hono。Drizzle 维护表定义、类型和迁移。需要事务的高风险操作用预编译语句组成 D1 `batch()`。事务规则见第 4 节。
- Worker Static Assets 开启 `run_worker_first: true`。`/api/*` 未匹配时返回 JSON 404，禁止回退到 SPA 首页；HTML 响应注入严格 CSP 与安全响应头。
- 单一生产域名和数据库绑定。生产配置禁用 `workers.dev` 与预览 URL。

### 1.2 仓库职责

| 目录 | 责任 | 依赖限制 |
| --- | --- | --- |
| `src/domain/` | 数量、状态、分隔符、保留期、冲突判断与迁移校验 | 纯 TypeScript，无浏览器及 Cloudflare 依赖 |
| `src/contracts/` | 运行时校验、响应白名单、稳定错误码、迁移类型 | 不导出数据库行结构给客户端 |
| `src/web/` | 页面、命令、访问状态、语音和照片压缩 | 只通过 API 客户端及本地仓库访问数据 |
| `src/web/offline/` | IndexedDB、重放、服务工作线程 | 持久化清单快照与待同步进度队列 |
| `src/worker/` | Hono 路由、鉴权、限流、Cron、错误边界 | 权限校验在读取内容之前完成 |
| `src/db/` 与 `migrations/` | Drizzle 模型、SQL、事务检查、迁移 | 所有外部值用绑定参数 |
| `tests/` | Vitest、D1 集成测试、Playwright 与迁移夹具 | 使用合成数据，禁止提交真实家庭内容 |

### 1.3 权威数据源与本地优先手动同步

服务端 D1 决定权限、有效期与云端权威版本；客户端 IndexedDB v2 保存当前本地工作快照（`lists`）、上次同步基准快照（`baselines`）及脏状态与冲突标记（`sync_state`）。条目级操作全部先写本地，仅在用户主动点击 **Sync** 时由纯函数三方合并引擎（`src/domain/merge.ts`）计算差异并通过 `POST /api/v1/lists/:id/sync` 原子提交，冲突条目双边保留并颜色标出。

<a id="security"></a>

## 2. 信任边界与凭据

### 2.1 单一 Cloudflare Secret（`ACCESS_PASSCODE`）与自动初始化

1. 部署者在 Cloudflare Worker **Runtime Secrets** 中仅需手工配置 1 个密钥：`ACCESS_PASSCODE`（6–128 位任意字符，保留前导零与大小写）。不再需要 `SERVER_PEPPER`、`SETUP_TOKEN`、`Admin Passcode`、`Recovery Code` 或应用内初始化向导。
2. 首次请求进入 Worker 时，`ensureInstanceSynced()` 自动在 D1 中创建 `instance(id=1)`（默认保留期 14 天、随机 `cache_partition` 及 `passcode_fingerprint = SHA-256(ACCESS_PASSCODE)`）。
3. 部署者在 Cloudflare Dashboard 修改 `ACCESS_PASSCODE` 并保存后，下一次请求自动检测到 `passcode_fingerprint` 变化，原子更新指纹并递增 `instance.auth_epoch`，立即使全端所有旧会话失效。
4. 登录（`POST /api/v1/auth/session`）通过 HTTPS 请求体提交明文 `passcode`，服务端对提交值与 `env.ACCESS_PASSCODE` 分别做 SHA-256 后执行恒定时间比对（消除长度侧信道），校验通过后签发 30 天随机 32 字节不透明会话令牌，写入 `HttpOnly; SameSite=Strict; Path=/` Cookie（HTTPS 下强制 `__Host-listcub; Secure`）。
5. CSRF 签名密钥、限流桶哈希密钥与幂等请求指纹密钥均由 `ACCESS_PASSCODE` 通过 SHA-256 派生，零额外密钥负担。

### 2.2 会话、CSRF 与原子限流

- 所有写请求校验同源 `Origin` 与绑定会话的 HMAC `X-CSRF-Token`；API 与照片统一 `Cache-Control: private, no-store`；全站开启 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer` 与严格 CSP。
- 登录限流通过 `attempts` 表原子计数（默认最大尝试次数 `MAX_LOGIN_ATTEMPTS = 5`，24 小时滚动窗口）：第 1–4 次失败返回 `401` 与 `remainingAttempts`；第 5 次失败锁定 **15 分钟**，解封后再次失败升级为 **1 小时**，再失败升级为 **24 小时**；跨 IP 全局桶 15 分钟内累计 15 次失败触发全局 **15 分钟** 冷却，返回 `429` 与 `Retry-After`；`GET /api/v1/bootstrap` 同步下发只读 `loginThrottle`，刷新页面仍保持锁定倒计时；修改 `ACCESS_PASSCODE` 自动清空 `attempts` 锁定表。

<a id="data"></a>

## 3. 数据模型与不变量

对应 FR-LIST-01～05、FR-ITEM-01～03、FR-SHOP-01～03。以下为逻辑模式，后续迁移文件必须显式定义外键、索引、唯一性和检查约束。

| 表 | 核心字段 | 约束与查询 |
| --- | --- | --- |
| `instance` | id、auth_epoch、public_rev、default_days、created_at | 固定主键 1。public_rev 只反映普通清单变化与目录成员变化 |
| `credentials` | kind、salt、verifier、scheme_version、generation | access / admin 各一条，恢复码摘要使用独立 recovery 类型记录，派生参数对该行可空 |
| `sessions` | token_hash、epoch、expires_at、revoked_at | 摘要主键，按到期时间建索引 |
| `grants` | digest、session_hash、scope、list_id、pin_rev、expires_at、used_at | 摘要唯一。会话、清单删除时级联清理相关授权 |
| `attempts` | bucket、failures、window_start、blocked_until | bucket 主键，原子计数，到期清理 |
| `lists` | id、name、privacy、revision、round、retention_days、modified_at、expires_at | 随机主键，按 expires_at 建索引。revision 单调递增，round 区分购物轮次 |
| `list_pins` | list_id、salt、verifier、scheme_version、pin_rev | 与私密清单一对一，禁止直接序列化 |
| `items` | id、list_id、name、note、unit、target、bought、checked、unavailable、position、revision | 外键级联，索引 (list_id, position, id)。列表查询不联接照片正文 |
| `photos` | item_id、mime、payload、byte_count、revision | item_id 既是主键也是级联外键，单商品最多一张压缩图片 |
| `receipts` | request_id、request_hash、scope_id、accepted、committed_at | request_id 唯一，accepted 强制为 1，保存非内容型幂等结果，按时间清理 |

### 3.1 表达数量与状态

- 以整数千分单位保存数量。1.5 kg 存 1500，0.8 kg 存 800。传输使用十进制字符串，明确解析整数和小数部分。默认最多 3 位小数，超出时提示修正，不静默舍入。数据库整数和计算过程不得超出 JavaScript 安全整数范围。
- 有目标时要求 `target > 0`、`0 <= bought <= target`、`checked = 0`。无目标时 `target IS NULL` 且 `bought = 0`，仅 checked 体现是否购买。布尔列只能取 0 或 1。已买齐时 unavailable 必为 0。
- 主状态由字段派生。已买齐优先，其次为部分购买，其他为未购。缺货可与部分购买共存。禁止在数据库另存相互矛盾的状态字符串。
- 完成命令写目标绝对值，取消写零。Undo 保存操作前字段和操作后版本，必须携带版本再提交。购买状态不改 position。拖动调整 position，相邻键无空隙时在同批内重排。
- 清单 revision 防止旧预览清理新内容。商品 revision 防止同一条静默覆盖。round 在完成一次有效离店清理或清空时递增，禁止旧轮次直接重放。

### 3.2 时间和生命周期

时间戳统一使用服务端 UTC 整数秒。retention_days 为空代表 Never。只有真实内容变化才改 modified_at。期限按 `modified_at + retention_days × 86400` 计算。只改保留策略则更新 revision 与 expires_at，保留原修改时间。任何读取、图片下载、同步重放和导出均检查 `expires_at IS NULL OR expires_at > now`。

<a id="commit"></a>

## 4. 写入协议与结束购物

对应 FR-SHOP-03、FR-SYNC-03、NFR-REL-01。

### 4.1 通用命令

一次用户意图分配一个随机 `Idempotency-Key`。网络重试复用同一键和相同规范化请求。服务端以独立密钥计算请求指纹，覆盖动作、目标、版本和参数，不保留商品明文。重试必须重新验证当前权限，不可用旧键绕过授权。回执只返回命令是否已提交，客户端之后获取最新快照。

1. 先完成身份、格式与授权检查。已成功且指纹相同的调用直接返回已提交，指纹不同则返回 409。
2. 在同一 D1 批次的首条语句中，写入带唯一键的回执，并再次校验权限、目标版本、轮次、期限和操作前提。任一检查失败必须触发约束错误。后续语句若可能出现意外的零行更新，添加同批结果断言。
3. 同批执行变更、附件级联清理及版本更新。D1 托管事务，不发送手写事务控制语句。仅靠条件 UPDATE 命中零行不会触发回滚。
4. 出错后只读复核回执和当前授权。并发相同请求命中同一回执时返回一次成功。版本过旧返回冲突，无权限拒绝，其他错误保持可重试。没有已提交回执时不得猜测成功。
5. 回执保留 31 天。超过窗口的离线旧命令先对账，禁止直接重发。新增商品和新清单另使用稳定随机实体 ID 防重复。删除后仅保留不可逆请求指纹、随机键及最小时间信息，不保留可还原的清单内容。

#### 4.2 Finish Shopping 事务参考

下例是一组独立的参数化语句。每条语句单独 prepare，按顺序交给同一个 `DB.batch()`。默认清除所有非缺货条目（`unavailable = 0`，将未完成条目统一标为已购清空）并保留缺货条目（`unavailable = 1`，结转部分购买余量并重置缺货标记）；若客户端传入 `clearUnavailable: true`，则直接 `DELETE FROM items WHERE list_id = :list` 清空全部条目。

```sql
INSERT INTO receipts(request_id, request_hash, scope_id, accepted, committed_at)
SELECT :key, :fingerprint, :list, EXISTS (
  SELECT 1
  FROM lists AS l
  JOIN instance AS d ON d.id = 1
  JOIN sessions AS s ON s.token_hash = :session AND s.epoch = d.auth_epoch
  WHERE l.id = :list AND l.revision = :expected AND l.round = :round
    AND s.revoked_at IS NULL AND s.expires_at > :now
    AND (l.expires_at IS NULL OR l.expires_at > :now)
    AND EXISTS (
      SELECT 1 FROM items AS i WHERE i.list_id = l.id
    )
), :now;

-- 默认（clearUnavailable = false）：清空所有非缺货条目，保留缺货条目并结转余量
DELETE FROM items
WHERE list_id = :list AND unavailable = 0;

UPDATE items
SET target = CASE WHEN target IS NOT NULL THEN target - bought ELSE NULL END,
    bought = 0, unavailable = 0, revision = revision + 1
WHERE list_id = :list AND unavailable = 1;

UPDATE lists
SET revision = revision + 1, round = round + 1, modified_at = :now,
    expires_at = CASE WHEN retention_days IS NULL THEN NULL
                      ELSE :now + retention_days * 86400 END
WHERE id = :list;

UPDATE instance SET public_rev = public_rev + 1 WHERE id = 1;
```

- 只要清单存在任意条目即可提交 Finish Shopping，不再要求必须先手动勾选。照片通过外键随清空条目级联删除。
- 并发导致条件失效时整批回滚，重新查询后区分权限、过期与版本冲突。

<a id="api"></a>

## 5. API 合约

所有路径前缀为 `/api/v1`。除公开初始化、登录外均要求会话。写请求携带 CSRF 令牌，幂等写命令携带 `Idempotency-Key`。变更现有资源在请求体提交相应版本和轮次。凭据及授权值禁止进入 URL。

| 方法与路径 | 输入或前置条件 | 成功结果 |
| --- | --- | --- |
| GET /bootstrap | 不含清单数据 | 初始化状态、登录状态、预会话 CSRF 材料与只读 `loginThrottle` |
| POST /auth/session | 限流 + `ACCESS_PASSCODE` | 设置 30 天 HttpOnly 会话 Cookie，返回缓存分区标识和期限 |
| POST /auth/lock、/auth/logout | 当前会话 + CSRF | 204，锁定或撤销当前会话 |
| GET /sync | 当前会话，可选 `listId` | 轻量版本检查（保留兼容，前端不再自动轮询） |
| GET /lists、POST /lists | 目录投影或新建命令 | 清单目录或新建 ID |
| GET /lists/:id、PATCH /lists/:id | 当前会话，修改时带清单版本 | 清单快照或新版本 |
| POST /lists/:id/sync | 当前会话 + CSRF + `expectedRevision` | **原子应用三方合并后的 `deletes`、`creates`、`updates`、`order` 与可选 `bumpRound`，版本过期返回 `409 ITEM_CHANGED`** |
| POST /lists/:id/duplicate | 源版本、目标 ID | 新清单 ID |
| POST /lists/:id/items、/lists/:id/items/batch | 已确认条目及稳定 ID | 创建结果，批次按项报告，重试不重复 |
| PATCH /lists/:id/items/:item、DELETE /lists/:id/items/:item | 商品版本与轮次 | 更新或删除结果 |
| PUT /lists/:id/items/:item/progress | 绝对进度、缺货值、商品版本、轮次 | 最新结果或 409 |
| PUT /lists/:id/order | 清单版本、排序后 ID | 校验集合无重复、无跨清单引用后提交 |
| GET、PUT、DELETE /lists/:id/items/:item/photo | 权限，上传为压缩后二进制 | 私有图片流或更新结果 |
| GET /lists/:id/finish-preview | 当前会话 | 默认清空数（非缺货）、保留数（缺货）、`unavailableCount`、revision 和 round |
| POST /lists/:id/finish、/lists/:id/clear | 已确认版本、轮次及可选 `clearUnavailable` | 原子变更，返回提交标识 |
| DELETE /lists/:id | 当前会话，确认版本 | 删除当前清单 |
| POST /transfer/export、/transfer/import/validate、/transfer/import | 当前会话 + CSRF | 白名单 JSON、预览或分清单导入结果 |

### 5.1 进度命令示例

```json
{
  "baseItemRevision": 7,
  "round": 3,
  "bought": "2",
  "unavailable": true
}
```

无数量商品改用 `checked` 布尔值，禁止同时传入 bought。服务端按已有目标量校验，不接受命令顺带改变目标。设置缺货只在在线授权入口允许，离线重放的进度命令不改缺货字段，买齐自动清除缺货。

### 5.2 可恢复错误

| HTTP | 稳定错误码示例 | 客户端行为 |
| --- | --- | --- |
| 400 / 422 | INVALID_INPUT、INVALID_QUANTITY | 保留输入，标明需修正字段 |
| 401 | SESSION_EXPIRED | 停止重放，区分会话过期、主动锁定和已撤销会话 |
| 403 / 404 | NOT_AUTHORISED、RESOURCE_UNAVAILABLE | 隐藏不可访问内容。无权访问者不得由错误判断私密内容或名称 |
| 409 | ITEM_CHANGED、ROUND_CHANGED、REVIEW_REQUIRED、KEY_REUSED | 不自动覆盖，获取最新状态、重新确认或修正请求键 |
| 413 / 415 | PHOTO_TOO_LARGE、UNSUPPORTED_MEDIA | 原图和商品不变，允许换图 |
| 429 | RATE_LIMITED | 尊重 Retry-After，不自动重试凭据 |
| 503 / 507 | TEMPORARILY_UNAVAILABLE、STORAGE_FULL | 不误报成功，依据操作种类保留队列或提示手动重试 |

业务错误返回稳定 code、随机 requestId 和必要的安全字段。英文提示由客户端映射。禁止返回数据库错误原文、用户输入回显或未经授权的冲突快照。

<a id="offline"></a>

## 6. 本地优先、手动 Sync 与冲突自动合并

对应 FR-SYNC-01～03。条目级操作（新增、编辑、勾选/改数量、滑动删除、排序、Finish shopping）以及**图片与语音录音**全部本地优先写入 IndexedDB v3，不自动轮询或后台上传，仅在用户主动点击顶栏 **Sync** 按钮（及首次解锁加载）时与云端 Cloudflare D1 双向同步。

### 6.1 IndexedDB v3 分区存储与手动同步

- **取消后台轮询**：完全移除 30 秒定时轮询及 `online` / `visibilitychange` / `pageshow` 自动同步，显著降低网络依赖与 Cloudflare Workers 请求消耗。
- **分区存储结构（`DB_VERSION = 3`）**：
  - `lists`：当前本地工作快照（`ListSnapshotDto`）。
  - `baselines`：上次成功同步时的云端基准快照（作为三方合并的共同祖先 `base`）。
  - `sync_state`：记录每份清单的 `dirty` 标志、`pendingCount`、`bumpedRound` 以及持久化的冲突标记表 `conflicts: Record<itemId, ConflictMarker>`。
  - `media`：本地优先暂存与缓存图片和语音二进制（`StoredMediaRecord`，记录 `kind: 'photo' | 'audio'`、`action: 'put' | 'delete'`、`pendingUpload`、`blob`、`durationMs`）。
- **语音条目约束**：`audios` 表（迁移 `0003_item_audio.sql`）与 `photos` 表并列并外键级联删除，单条限制 `<= 60s`（到达 1 分钟前端自动截断保存并提示，后端同样校验上限）且 `<= 512 KiB`；Worker HTML CSP 包含 `media-src 'self' blob:;` 支持行内 `<audio>` 播放；`GET / PUT / DELETE /api/v1/lists/:id/items/:itemId/audio` 与 `POST /api/v1/lists/:id/items/audio` 镜像照片路由。
- 服务工作线程只预缓存版本化静态资源和无数据外壳。`/api/` 请求始终走网络，离线时由页面直接读取并修改本地 `lists` 与 `media`。

### 6.2 三方快照合并（`src/domain/merge.ts`）与媒体刷新

点击 **Sync** 时对所有脏清单及含待上传媒体的清单依次执行 `mergeListSnapshots(base, local, remote)`，原则上**不丢数据**；文字条目通过 `POST /api/v1/lists/:id/sync` 原子落库后，再依次将 `pendingUpload: true` 的本地图片和录音通过 `PUT`/`DELETE /photo` 与 `/audio` 同步至 D1 并更新基准快照：

```mermaid
flowchart TD
    A["用户点击 Sync"] --> B["GET /api/v1/lists/:id 获取云端 remote"]
    B --> C{"本地 sync_state.dirty？"}
    C -->|"否"| D["直接采用 remote 并更新 baseline"]
    C -->|"是"| E["执行三方合并 mergeListSnapshots(base, local, remote)"]
    E --> F{"存在并发冲突？"}
    F -->|"无冲突"| G["生成 creates / updates / deletes / order"]
    F -->|"双方修改同一条目"| H["保留云端原条目 + 新建本地副本，共享 groupId 并标记颜色"]
    F -->|"一端删/Finish 另一端修改"| I["保留被修改版本并标记冲突高亮"]
    G --> J["POST /api/v1/lists/:id/sync（带 expectedRevision）"]
    H --> J
    I --> J
    J -->|"200 成功"| K["原子提交 lists + baselines + conflicts，清零 dirty"]
    J -->|"409 版本过旧"| B
```

- 冲突条目在 UI 中以暖琥珀色（`Conflict · Local`）与淡红色（`Conflict · Cloud`）标出，并附带一键 `Keep` 按钮；用户点击 `Keep`、编辑该条目或删除配对中的任意一条时，冲突高亮自动消除。
- 401 会话失效时停止同步，清除本地缓存并返回解锁页；网络失败时保留所有本地改动在 IndexedDB 中，可随时重试 Sync。

<a id="devices"></a>

## 7. 输入、照片与设备能力

对应 FR-ITEM-01～03、FR-VOICE-01、FR-PHOTO-01 和 NFR-PWA-01～02。

### 7.1 录入管线

1. 手输、粘贴、系统听写和网页识别共用可编辑文本。输入法组合期间不响应 Enter 提交。网页听写仅由用户触发，告知浏览器可能远程处理。取消、无权限和失败不覆盖原文。ListCub 不录制或持久化音频。
2. 保留原文与预览的映射，按换行、英文逗号、中文逗号和顿号拆分。允许保留整条。仅在数字后跟边界或明确单位时抽取英文数量，优先匹配完整单位词，允许复数和可选的 of。识别后名称为空则回退原文。
3. 单测固定输入 `3 bottles of milk`、`500g beef`、`12 eggs`、`1.5 kg apples`、`7UP`、`三桶牛奶`。后两项保留原文。单位不做换算。
4. 比较同一清单和批次中的去首尾空白、忽略英文大小写的名称。纯照片占位项跳过比较。并发出现重复时返回待确认项，由用户明确选择继续添加、编辑或跳过。批量重试保留成功 ID。
5. 重命名、排序、取消数量或更换单位时先验证当前版本。目标小于已购量、移除有进度的目标或更换单位时要求明确新进度，不自动转换。重复命令或值未改变时不续期。

### 7.2 照片路径

- 使用文件选择或设备相机。先检格式与可解码尺寸，纠正方向，再通过浏览器画布重新编码，移除 EXIF。默认最长边 1280 像素，不放大小图。优先 WebP，兼容路径为 JPEG。目标 100–300 KiB，应用级硬上限 512 KiB。
- 使用受控二进制请求体。服务端检查实际字节数、允许的格式、文件头与尺寸，拒绝 SVG、HTML 和类型不符内容。客户端压缩不能替代服务端检查。禁止返回原文件名作为可执行内容。
- 上传完成前保持旧图有效。替换、商品字段变化和版本推进同批提交。纯图片建项以单次 multipart 请求带上商品信息及经压缩文件，防止创建空条目。仅图商品移除图片前须补名称或明确删除整条。
- 照片表单独按需读取。D1 Worker 绑定读出 BLOB 时可能是数字数组，转换为 Uint8Array 后直接输出二进制，禁止整份 JSON 序列化。对 100、300、512 KiB 分别测读写和内存。若超出免费 CPU 预算，先缩小单张上限并复测辨认质量。
- 复制清单使用数据库内复制并建立新商品 ID 映射，照片重新归属。避免将所有图片一次读到 Worker。容量不足时整单回滚。照片缺失不阻塞文字与勾选。

### 7.3 PWA

提供同源 manifest、图标、启动入口和可更新应用外壳。在检测到新版本时先检查待提交输入和本地队列。IndexedDB 变更使用版本迁移并保留旧队列的读取路径，禁止为解决升级问题直接清库。跨标签数据库升级被阻塞时提示关闭旧标签。Keep screen awake 默认关闭，支持时仅在购物页可见且用户开启时申请，离开、锁定和隐藏时释放。浏览器拒绝时保持普通购物可用。

<a id="lifecycle"></a>

## 8. 删除、到期与 JSON 迁移

### 8.1 FR-RET-01～02

主动清空保留清单，删除整份清单则级联删除商品、照片和清单授权。管理员清除全部业务数据需一次性确认，包含锁定清单时另行显式说明。清除后保留初始化和管理员配置，递增 public_rev 与 auth_epoch，拒绝清除前的旧命令。

Cron 默认每 15 分钟运行一次，按 `expires_at` 索引取最早的一小批过期 ID，每次删除时重检到期条件。更新目录版本与删除同批提交。失败可在下个周期继续，积压时报告数量与最早滞留时间。独立清理到期的会话、操作授权、限速桶和旧回执。即使 Cron 失败，API 也要拒绝到期内容。日志不保留已删除数据的副本。

### 8.2 FR-DATA-01～02

导出采用显式白名单 DTO，禁用数据库行直接展开。管理员先验证，再选择清单并逐份解锁私密导出。下载前说明文件为明文、不含图片，显示纯图片占位项数量。每个私密条目各使用一次性导出授权，绑定清单 ID、版本和当前会话。浏览器按清单有序获取，任一失败则取消整次下载并提示重新确认。所有片段成功后在浏览器内生成单个下载文件，私密片段只保留于内存，离开或中断时取消并清理。

以下示例展示 v1 格式，不含可用于取回图片的地址、凭据、PIN、恢复码、会话或数据库内部 ID。

```json
{
  "format": "listcub",
  "version": 1,
  "exportedAt": "2026-12-27T10:00:00Z",
  "lists": [
    {
      "name": "Weekly groceries",
      "private": false,
      "retentionDays": 14,
      "modifiedAt": "2026-12-26T16:30:00Z",
      "items": [
        {
          "name": "Milk",
          "note": "Full fat",
          "quantity": "3",
          "unit": "bottle",
          "bought": "2",
          "checked": false,
          "unavailable": true
        }
      ]
    }
  ]
}
```

- 数组顺序表示显示顺序。无目标量时 quantity 和 bought 均为 null，checked 表示买齐。导出有目标时 checked 固定 false，购买状态按数量派生。retentionDays 为 null 表示 Never。
- 文件先在浏览器中检查格式、版本、大小和白名单，再由服务端独立校验。默认单文件上限 5 MiB，按清单拆分请求。拒绝未知字段、嵌入图片、凭据和无意义组合。客户端不能直接指定内部 ID、会话或权限标识。
- 校验与提交分离。浏览器按清单逐一在线预检，预检只返回校验结果和与请求内容绑定的短期确认信息，不写业务表。全部预检通过后再展示最终范围。若单份清单超过 512 KiB 的初始请求预算或整文件超过上限，预览阶段明确拒绝并说明拆分方式，不写入任何清单。导出遵循相同容量检查，提供分组选取，避免生成无法导入的文件。超大单份清单不得静默截断。
- 提交时重新校验该清单、当前授权、到期情况和预览信息，通过后一次 D1 批处理写入清单与全部商品。私密导入须先生成新 PIN 校验材料，不能自动降为公开。全流程禁止把私密导入数据写入浏览器持久存储。
- 默认沿用原 modifiedAt 和保留策略，拒绝未来异常时间，跳过过期清单。重名需新名称。纯图片项保留 Untitled item。使用稳定导入作业键和清单序号去重，已成功的清单在重试时跳过。导入结果不包含明文凭据。


<a id="ops"></a>

## 9. 部署、预算与运行检查

### 9.1 GitHub 与 Workers Builds

| 步骤 | 必须验证 |
| --- | --- |
| 连接 | GitHub 生产分支触发 Workers Builds。固定工具链、依赖锁文件和 compatibility_date，使用独立预览环境 |
| 绑定 | 生产 D1 绑定名 DB，静态资源指向 Vite 产物，Cron 使用 UTC，配置允许域名及隔离的 Worker Secrets |
| 构建 | 安装锁定依赖，执行类型检查、单元测试、契约与迁移检查，再构建前端和 Worker。失败时不得继续发布 |
| 迁移 | 先在空库和含历史样例的副本验证迁移。生产部署阶段使用最小权限、受限凭据执行远端迁移。禁止公开分支或外部 PR 访问生产权限 |
| 验收 | 验证自定义域名、HTTPS、首次设置、两端同步、权限隔离、真实图片和过期任务。第二次推送不重置密码和数据库 |
| 回退 | 采用先扩展再切换的兼容迁移，旧 Worker 可读取新结构。优先回退 Worker。数据库恢复须人工评估可能复活的已删数据和旧会话，恢复后先撤销旧授权并核对到期状态 |

运行时专用密钥不注入 Vite，不提交到 GitHub。更换验证密钥前保留受控的旧版本验证路径并安排凭据重设。GitHub 构建权限和应用访问密码彼此独立。

### 9.2 免费额度预算与上线实测

| 指标 | 设计基线 | 验证方式 |
| --- | --- | --- |
| Worker 请求 | 零后台轮询；仅解锁与手动点击 Sync 时发请求（<0.5% 日额度） | 核对账户每日 100,000 次免费额度 |
| D1 行数 | 按需快照读取与单次 `/sync` 原子批写 | 记录全部 SQL 的 meta.rows_read 和 meta.rows_written，禁止全表扫描 |
| 存储 | 免费单库 500 MB，单行或单 BLOB 2,000,000 字节 | 监测数据库总占用，80% 告警，预留文字操作空间。计入副本、索引、授权记录与迁移占用 |
| CPU | 免费 HTTP 与 Cron 每次各 10 ms | 在实际绑定环境测认证、最大图片、导入、清理和带照片复制。记录 CPU 分布与超限错误，不能用纯网络耗时替代 |
| SQL | 每条语句最多 100 个绑定参数 | 按语句参数数目拆分，大批写入仍保持必要原子性。SQL 文本与值分离 |

运行日志仅包含随机请求标识、路由模板、结果类别、耗时、扫描行数、写入行数与重试次数。对实例总量统计即可，不跟踪个人。禁止记录原始请求体、照片、导入文件、会话、Cookie、授权头或包含私密 ID 的完整 URL。诊断 API 错误必须去除用户值。

<a id="tests"></a>

## 10. 验证计划与实施顺序

### 10.1 先验证五个失败代价最高的场景

1. 两个初始化请求同时使用同一令牌。只有一个完整创建实例，另一个不留下半套凭据。
2. 两台设备分别离线修改同一条目后先后点击 Sync。三方合并同时保留两个版本并颜色高亮，不静默覆盖也不丢数据。
3. 完成购物已提交但客户端没有收到响应。以同一键重试后不二次扣减，清空项的照片消失，保留缺货项的照片仍可访问。
4. 移动端/平板端右向左滑动条目露出红色 Delete 确认按钮，误触滑动不直接删除，仅点击红色按钮才删除。
5. 设备 A 离线编辑条目，设备 B 在云端删除或完成购物。A 点击 Sync 后，本地被编辑的条目被保留并标出冲突高亮，不静默丢失。

### 10.2 PRD 验收映射

| 用例 | 主要模块 | 最低验证方式 |
| --- | --- | --- |
| AC-01、AC-02、AC-03、AC-04 | 初始化、访问、撤销、恢复 | Worker + D1 集成、双浏览器上下文、可控时钟 |
| AC-05、AC-06、AC-07、AC-08 | 角色、私密授权、销毁、页面生命周期 | API 直接请求、Playwright、浏览器存储检查 |
| AC-09、AC-10、AC-11、AC-12 | 录入、查重、语音、照片 | Vitest、设备授权拒绝、真机相机与相册 |
| AC-13、AC-14、AC-15、AC-16 | 状态机、十进制、滑动删除、Finish Shopping 与三方合并 | Vitest（`merge.test.ts`）、D1 事务测试、Playwright |
| AC-17、AC-18 | 复制、级联删除、TTL | 迁移夹具、时间边界及 Cron 演练 |
| AC-19、AC-20、AC-21 | IndexedDB v2、手动 Sync、三方合并冲突高亮 | Vitest + Playwright 双设备并发模拟 |
| AC-22、AC-23 | JSON 白名单及迁移 | 导出再导入、恶意字段、同名、过期、隐私保护 |
| AC-24、AC-25 | 手动 Sync、PWA、可见性 | 无后台轮询验证、真机安装与离线改动跨刷新保留 |
| AC-26、AC-27、AC-28 | 发布、可访问性、清空 | 免费账户部署演练、320 CSS 像素宽度、键盘与确认路径 |

### 10.3 模块交付顺序

- [ ] 先建立领域类型、错误码、迁移和测试夹具。通过空库初始化及更新不重置数据库验证。
- [ ] 完成认证、管理恢复、私密投影和独立授权。验证未授权请求及缓存里没有私密内容。
- [ ] 实现清单、商品、照片、复制和 TTL。验证服务端直接访问、级联清理和部分失败。
- [ ] 完成进度、Undo、缺货、排序、离店清理与幂等。先跑事务测试再接入页面。
- [ ] 接入前台同步、离线队列及版本更新。跑跨设备、跨标签、后台恢复和撤销会话验证。
- [ ] 完成 JSON 迁移、部署升级、英文 README 和 MIT 交付。按 PRD 全部验收场景复测，UI/UX 另行验收。

### 10.4 当前证据与尚未验证部分

第 4.2 节的五条 SQL 已使用本地 SQLite 3.55.0 和最小数据夹具进行事务验证。覆盖买齐删除、照片级联、部分购买差额、跨清单隔离、重复键、旧版本、旧轮次、会话无效、清单过期、私密授权缺失与过期、私密成功不增加公开版本、无变化及中途失败回滚。该验证仅覆盖 SQL 语义，未执行 Worker、远端 D1 或浏览器测试。上述复测项目是 GA 发布前的验收工作。

<a id="references"></a>

## 11. 实现默认值与资料

PRD 的产品行为优先。本文新增的管理员口令长度、PIN 长度、临时授权时长、限速阈值、千分单位、图片上限、迁移容量、回执保留及清理频率均为工程默认值。安全评审、真机表现或 Cloudflare 实测如要求调整，保留决策记录并更新对应测试。不得借此放宽私密访问或删除规则。

官方资料核对日期为 2026-12-27。

- [D1 批处理与事务](https://developers.cloudflare.com/d1/worker-api/d1-database/) · [D1 绑定类型](https://developers.cloudflare.com/d1/worker-api/) · [D1 外键](https://developers.cloudflare.com/d1/sql-api/foreign-keys/)
- [D1 限制](https://developers.cloudflare.com/d1/platform/limits/) · [D1 计费](https://developers.cloudflare.com/d1/platform/pricing/) · [Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)
- [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) · [静态资源路由](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/) · [Worker Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Web Crypto](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/) · [OWASP 凭据存储](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) · [身份验证](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html) · [凭据恢复](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)
- [MDN 浏览器语音识别](https://developer.mozilla.org/en-US/docs/Web/API/SpeechRecognition)
