# ListCub 技术设计文档

| 项目 | 约定 |
| --- | --- |
| 目标 | v1.0.0 GA · 2026-12-27 · 设计稿 1.0 |
| 基线 | ListCub PRD 1.0，仓库路径 `docs/PRD.md`，AC-01 至 AC-28 |
| 范围 | 浏览器、Worker、D1、离线队列、安全、迁移、部署与验证 |
| 交付边界 | 本文定义实现方案。未交付运行中的应用，未在 Cloudflare 账户部署。视觉设计另行确定。 |

**一次购物的正确结果**是所有设备最终只保留未买齐的数量。网络失败不能把同一次购买重复计算，旧设备不能复活已删商品，管理员也不能凭管理权限读取礼物清单。以下设计以这三项约束为主线。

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

一个 GitHub 仓库构建一套同源 PWA 和一个 Worker。每个家庭独占一个 D1 数据库。使用者无需个人账号。业务 API 与照片均由 Worker 检查权限，公开静态资源只包含应用外壳。

```mermaid
flowchart TD
    A["浏览器或已安装 PWA"] --> B["公开静态资源"]
    A --> C["同源 API"]
    A --> D["IndexedDB 普通清单与操作队列"]
    A --> E["内存中的私密清单与临时授权"]
    C --> F["Hono 身份与权限检查"]
    F --> G["领域服务与写入协议"]
    G --> H["D1 清单、照片、会话"]
    I["Cron 到期清理"] --> H
```

- 客户端使用 TypeScript、React、Vite、Tailwind CSS 和 shadcn/ui。页面通过领域命令读写，不从组件直接操作 IndexedDB 或构造 SQL。
- Worker 使用 Hono。Drizzle 维护表定义、类型和迁移。需要事务的高风险操作用预编译语句组成 D1 `batch()`。事务规则见第 4 节。
- Worker Static Assets 的 `run_worker_first` 匹配 `/api/*`。API 未匹配时返回 JSON 404，禁止回退到 SPA 首页。静态资源与 API 分开配置缓存。
- 单一生产域名和数据库绑定。生产配置禁用或限制额外的 Worker 公共入口。预览部署不得接入生产数据、域名或密钥。

### 1.2 仓库职责

| 建议目录 | 责任 | 依赖限制 |
| --- | --- | --- |
| `src/domain/` | 数量、状态、分隔符、保留期、冲突判断与迁移校验 | 纯 TypeScript，无浏览器及 Cloudflare 依赖 |
| `src/contracts/` | 运行时校验、响应白名单、稳定错误码、迁移类型 | 不导出数据库行或凭据表结构给客户端 |
| `src/web/` | 页面、命令、访问状态、临时授权、语音和照片 | 只通过 API 客户端及本地仓库访问数据 |
| `src/web/offline/` | IndexedDB、重放、跨标签协调、服务工作线程 | 只接受经过白名单转换的普通清单类型 |
| `src/worker/` | Hono 路由、鉴权、限流、Cron、错误边界 | 权限校验在读取内容之前完成 |
| `src/db/` 与 `migrations/` | Drizzle 模型、SQL、事务检查、迁移 | 所有外部值用绑定参数 |
| `tests/` | Vitest、D1 集成测试、Playwright 与迁移夹具 | 使用合成数据，禁止提交真实家庭内容 |

### 1.3 权威数据源

服务端决定权限、有效期、最新版本及购买结果。普通清单的 IndexedDB 是可丢弃快照加待同步意图。私密清单只存在于当前在线页面内存。页面可先对普通商品给出即时反馈，但必须区分 `Pending sync`、`Synced`、`Conflict` 和 `Failed`。无持久化能力时不得假装离线保存成功。

<a id="security"></a>

## 2. 信任边界与凭据

对应 FR-PRIV-01～02、FR-AUTH-01～07、NFR-SEC-01。

### 2.1 初始化与凭据存储

1. 部署者从可信本地环境生成独立随机 Setup Token 和服务端专用 32 字节密钥。通过 Worker Secret 配置密钥、一次性令牌摘要和 UTC 到期时间。原令牌由部署者保管，不能出现在仓库、构建日志、URL 或浏览器静态资源。令牌默认有效 30 分钟，过期可在未初始化时重新发放。
2. 首次访问只返回是否需要设置。令牌经 HTTPS 请求体提交。Worker 验证后在同一批处理中插入固定主键的实例、访问与管理凭据、恢复码摘要。重复主键使整批失败。数据库已初始化时即使令牌仍有效也拒绝重新设置。
3. 初始设置及换发时由浏览器通过安全随机源生成至少 128 位随机恢复码。仅向管理员展示一次，确认已另存后经 TLS 提交给 Worker，由 Worker 计算并绑定摘要。恢复时仅接受恢复码原文，不把存储摘要当作恢复凭据。若网络结果不明，先读取初始化状态，禁止静默重建。恢复成功后新码替换旧码，并递增会话代数。
4. 登录、管理和私密 PIN 在应用内设置。日常密码按字符串处理，接受 6 位数字或 6–12 位同时含英文字母与数字的组合。管理密码默认 12–128 个字符，允许粘贴及密码管理器。独立 PIN 默认 6 位数字。不可使用数值转换处理前导零。

**口令校验的实现选择。** 免费 Worker 的 CPU 时间很短。首选在浏览器通过 Web Crypto PBKDF2-HMAC-SHA-256 执行 600,000 次迭代，按凭据使用独立 16 字节随机盐，输出 32 字节。服务器提供固定版本参数，接收派生值后使用独立 Worker Secret 对用途、实例、凭据标识、盐和派生值的规范编码执行 HMAC-SHA-256 校验。D1 仅保存盐、版本和校验值。验证使用标准库的安全验证接口。改密时生成新盐，服务端拒绝降级参数。

**边界与验证。** 派生值在该协议中等价于登录凭据，泄露后可被重放。它不得持久化或进入日志，必须通过 TLS 传输。不得将此方案描述为无密码协议。短 PIN 的安全依赖在线限速、分离保管的密钥和受控客户端。对拥有部署权限、恶意脚本、已解锁设备或浏览器开发工具的人员不承诺秘密保护。发布前进行独立安全审查和低端手机性能测试。服务端密钥遗失会影响凭据验证，须由部署者与数据库分开保管，不可自动生成替代密钥。

### 2.2 会话与敏感操作

| 能力 | 存放方式 | 校验与失效 |
| --- | --- | --- |
| 家庭会话 | 随机 32 字节不透明值。Cookie `__Host-listcub` 设置 Secure、HttpOnly、SameSite=Strict、Path=/，省略 Domain。D1 存摘要 | 签发后固定 30 天。每次核对会话代数、撤销及期限。改访问密码、管理员恢复或撤销全部会话时原子递增代数 |
| 管理授权 | 只在发起页内存持有短期随机令牌，D1 存摘要并绑定会话 | 默认 5 分钟。改密、全量清除、无 PIN 销毁需重新验证并绑定一次性操作和目标 |
| 私密清单授权 | 在线验证 PIN 后签发随机授权，仅发起页内存保存。绑定会话、清单 ID 和 PIN 版本 | 最长 15 分钟。离开、转后台、锁定、退出、检测断网时本机立即失效。在线时同时撤销服务端记录 |
| 导出与销毁 | 独立一次性授权，绑定当前会话、动作和选定清单 | 默认 60 秒。导出需逐份验证 PIN。管理员只能走单独的确认销毁命令，不能换取阅读授权 |

- 管理员恢复不要求已有日常会话。持管理凭据重设日常密码与使用恢复码重设管理密码是两个受限入口，都不能读取业务数据。恢复码消耗与改密同批提交。
- 锁定时清空页面状态、通知其他标签并写入本地锁标记，在线撤销当前会话。为普通清单队列保留不具认证能力的分区标识和原 auth_epoch。断网锁定后先保持锁定，重连先完成撤销，不得凭残存 Cookie 自动解锁。只有同一实例、同一设备重新验证且 auth_epoch 未变化时才可接回主动锁定前的队列。退出或远端撤销则丢弃失效队列。
- 退出时先处理待同步提示，在线撤销并清除 Cookie、本机业务数据和授权。断网退出只能先清空本机并记录待撤销标记，网络恢复时优先完成注销。不可宣称服务器已即时注销。
- 所有改变状态的请求验证配置的同源 Origin 和 CSRF 令牌。首次设置及登录使用预会话令牌。禁止跨站凭据访问。API 和照片统一 `Cache-Control: private, no-store`。禁止在请求路径、日志或遥测中传递凭据。使用限制脚本来源的 CSP、禁止页面被外部嵌入并启用 `nosniff`。

### 2.3 尝试限制与私密隔离

按用途、凭据目标和受保护的来源标识分别计数，另设跨来源的目标总量限制。默认 10 分钟内同来源同目标连续失败 5 次后从 30 秒开始倍增等待，上限 15 分钟。目标累计 20 次失败后强制冷却，返回 429 和 `Retry-After`。计数预留必须原子执行，避免并发绕过。限速数据短期保留，不记录原始 IP 或输入。测试错误风暴和正常恢复，避免永久锁死家庭账户。

清单目录使用专用投影。锁定条目只返回随机定位 ID 与锁定类型，页面固定显示 `Private list`。按稳定顺序排列，不因私密商品更新而改变目录排序或普通进度。锁定条目不返回名称、时间、版本、数量、备注、照片或 PIN 信息。解锁所需随机盐仅由独立验证入口提供。私密内容无有效授权时统一拒绝，销毁接口只返回成功或失败。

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

### 4.2 Finish Shopping 事务参考

下例是一组独立的参数化语句。每条语句单独 prepare，按顺序交给同一个 `DB.batch()`。命名参数便于阅读和 SQLite 验证，生产代码转换为 D1 的 `?1`、`?2` 等编号绑定。前提是 receipts.accepted 已定义 `INTEGER NOT NULL CHECK (accepted = 1)`。授权摘要来自服务端，不信任客户端传入的身份或时间。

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
    AND (l.privacy = 'ordinary' OR EXISTS (
      SELECT 1 FROM grants AS g
      JOIN list_pins AS p ON p.list_id = g.list_id AND p.pin_rev = g.pin_rev
      WHERE g.digest = :grant AND g.scope = 'list' AND g.session_hash = s.token_hash
        AND g.list_id = l.id AND g.used_at IS NULL AND g.expires_at > :now
    ))
    AND EXISTS (
      SELECT 1 FROM items AS i WHERE i.list_id = l.id
        AND (i.checked = 1 OR i.bought > 0 OR i.unavailable = 1)
    )
), :now;

DELETE FROM items
WHERE list_id = :list
  AND ((target IS NULL AND checked = 1) OR (target IS NOT NULL AND bought = target));

UPDATE items
SET target = target - bought, bought = 0, unavailable = 0, revision = revision + 1
WHERE list_id = :list AND (bought > 0 OR unavailable = 1);

UPDATE lists
SET revision = revision + 1, round = round + 1, modified_at = :now,
    expires_at = CASE WHEN retention_days IS NULL THEN NULL
                      ELSE :now + retention_days * 86400 END
WHERE id = :list;

UPDATE instance SET public_rev = public_rev + 1
WHERE id = 1 AND EXISTS (
  SELECT 1 FROM lists WHERE id = :list AND privacy = 'ordinary'
);
```

- 先删除买齐项，再更新剩余项，防止目标量被减到零。无数量的缺货项在 SQLite 中仍保留 NULL 目标，缺货标记归零。照片通过外键随买齐项删除。
- 预览若无变化，直接返回 `no_change`。并发导致条件失效时整批回滚，重新查询后区分权限、过期、版本冲突及无需变更。预览后出现新版本，必须重新确认。
- 所有语句绑定相同的服务端时间。在生产实现中，事务检查时重新取服务端时间或使用数据库时间，避免请求排队期间持有过期授权。

<a id="api"></a>

## 5. API 合约

所有路径前缀为 `/api/v1`。除公开初始化、登录及受限恢复外均要求会话。私密资源额外使用内存中的 `X-List-Grant`。管理动作带 `X-Admin-Grant`。写请求携带 CSRF 令牌，业务写命令携带幂等键。变更现有资源还需在请求体提交相应版本和轮次。凭据及授权值禁止进入 URL。

| 方法与路径 | 输入或前置条件 | 成功结果 |
| --- | --- | --- |
| GET /bootstrap | 不含清单数据 | 初始化状态、登录状态、预会话 CSRF 材料 |
| POST /auth/parameters | 指定用途，清单用途另需登录 | 当前盐和固定派生版本，限流 |
| POST /setup | 令牌、两套凭据、恢复码绑定 | 201，初始化完成，随后正常登录 |
| POST /auth/session | 日常验证材料 | 设置会话 Cookie，返回非敏感缓存分区标识和期限 |
| POST /auth/lock、/auth/logout | 当前会话 | 204，撤销当前会话 |
| POST /admin/verify、/admin/confirm | 管理凭据、指定动作和目标 | 短期授权或单次确认授权 |
| POST /auth/reset-access、/auth/recover-admin | 管理验证或恢复码及新凭据 | 204，原会话失效 |
| PATCH /admin/settings | 默认保留期及管理授权 | 新设置，不追溯现有清单 |
| POST /admin/change-access、/admin/change-admin | 重新验证、校验后的新凭据 | 204，旧授权失效 |
| POST /admin/revoke-all、/admin/purge | 一次性动作授权，清库需明确确认包含锁定数据 | 撤销会话或删除全部业务清单并刷新业务代数 |
| GET /sync | 当前会话，可选当前清单及其有效授权 | publicRev、当前可见清单 revision、round、有效期和服务器时间，未变化可返回 304 |
| GET /lists、POST /lists | 目录投影或新建命令 | 清单目录或新建 ID |
| POST /lists/:id/unlock、/lists/:id/lock | PIN 验证材料或当前授权 | 发放或撤销对应清单临时授权 |
| GET /lists/:id、PATCH /lists/:id | 授权，修改时带清单版本 | 清单快照或新版本 |
| POST /lists/:id/duplicate | 原件授权、源版本、目标 ID，私密副本含新凭据 | 新清单 ID |
| POST /lists/:id/items、/lists/:id/items/batch | 已确认条目及稳定 ID | 创建结果，批次按项报告，重试不重复 |
| PATCH /lists/:id/items/:item、DELETE /lists/:id/items/:item | 商品版本与轮次 | 更新或删除结果 |
| PUT /lists/:id/items/:item/progress | 绝对进度、缺货值、商品版本、轮次 | 最新结果或 409 |
| PUT /lists/:id/order | 清单版本、排序后 ID | 校验集合无重复、无跨清单引用后提交 |
| GET、PUT、DELETE /lists/:id/items/:item/photo | 权限，上传为压缩后二进制，变更须带版本 | 私有图片流或更新结果 |
| GET /lists/:id/finish-preview | 清单可见且在线 | 移除数、保留数、revision 和 round |
| POST /lists/:id/finish、/lists/:id/clear | 已确认版本与轮次 | 原子变更，返回提交标识 |
| DELETE /lists/:id | 普通访问或额外清单授权，确认版本 | 删除当前清单 |
| POST /admin/lists/:id/destroy | 仅管理员，绑定锁定目标的一次性授权 | 204，无内容、无解锁令牌 |
| POST /admin/export、/admin/import/validate、/admin/import | 管理验证，私密导出需逐份验证 | 白名单 JSON、预览或分清单导入结果 |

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

## 6. 跨设备同步与断网恢复

对应 FR-SYNC-01～03。普通清单允许离线查看、勾选、撤销、调整已购数量。私密清单必须在线。其他命令不排队。

### 6.1 轮询与缓存

- 每个可见、在线且已解锁的客户端每 30 秒检查一次。打开、切换、回前台、联网恢复时立即检查。用一个在途请求和合并标记防止重叠，失败时依次延后至 30、60、120、300 秒并加入小幅随机延迟。
- 目录版本与当前清单版本合并为一次检查。每次先验证权限和期限再判断 304。目录中普通清单最近到期时间触发本地隐藏和强制刷新，即使 Cron 尚未执行。URL、ETag 和缓存键均不含私密名称或 PIN。
- 服务工作线程只预缓存版本化静态资源和无数据外壳。`/api/`、照片、导出与凭据请求始终走网络，离线时由页面读取已授权的普通清单快照。
- IndexedDB 按实例和服务器签发的非敏感分区键隔离。保存普通清单快照、队列、最近普通清单 ID、已知会话和清单截止时间、锁定标记。私密内容、授权令牌、盐与派生凭据不进入这些存储。
- 页面隐藏时先清除私密视图，撤销图片对象 URL，取消在途请求并递增内存请求代数。迟到响应若代数不符则弃用。处理 pagehide、pageshow 和浏览器前进后退缓存恢复，恢复前先遮蔽并重新校验。
- 首次离线、存储配额不足或页面数据被清理时告知本机没有可用离线副本。浏览器存储不提供对已控制该设备者的保密保障。

### 6.2 待同步记录

```json
{
  "opId": "op-example-1",
  "listId": "list-example",
  "itemId": "item-example",
  "round": 3,
  "baseItemRevision": 7,
  "base": { "target": "3", "bought": "0" },
  "desired": { "bought": "2" },
  "state": "queued"
}
```

本地快照变更和入队必须在同一次 IndexedDB 事务中完成。尚未发送的同条操作可以保留第一份基线并折叠到最新绝对值。已经发送且结果未知的命令不可修改或换键，新意图排在其后。多个标签通过 IndexedDB 有期限的所有权记录选出重放者，服务端幂等仍是最终保障。

### 6.3 重连顺序

```mermaid
flowchart TD
    A["联网恢复"] --> B{"会话与权限有效？"}
    B -->|"失败"| C["停止上传，锁定或清除失效缓存"]
    B -->|"有效"| D{"商品存在且轮次一致？"}
    D -->|"已删除或到期"| E["移除旧副本和失效命令"]
    D -->|"轮次或目标变化"| F["展示当前需求，重新确认"]
    D -->|"一致"| G{"比较服务器进度"}
    G -->|"等于意图"| H["确认完成并出队"]
    G -->|"基线未变"| I["带版本条件提交"]
    G -->|"其他改动"| F
    I -->|"成功"| H
    I -->|"冲突"| F
```

网络错误与授权失败必须分开处理。仅网络失败时保留普通清单队列。已撤销会话或已失去权限时清除对应数据。不同商品独立合并，同商品进度冲突展示本机与服务器值，不取最大值、不累加。选择保留服务器值后丢弃本机意图，选择重新提交时基于最新目标和版本创建新命令。待处理队列未清空时禁止结束购物。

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
| Worker 请求 | 4 台设备各 2 小时、30 秒前台检查约 960 次/天 | 加入照片、前台切换、API、失败重试与其他项目后核对账户每日 100,000 次额度 |
| D1 行数 | 每轮若读 5 行约 4,800 行/天，实际按扫描统计 | 记录全部 SQL 的 meta.rows_read 和 meta.rows_written。对比 10、100、1,000 项时无变更检查，禁止全表扫描 |
| 存储 | 免费单库 500 MB，单行或单 BLOB 2,000,000 字节 | 监测数据库总占用，80% 告警，预留文字操作空间。计入副本、索引、授权记录与迁移占用 |
| CPU | 免费 HTTP 与 Cron 每次各 10 ms | 在实际绑定环境测认证、最大图片、导入、清理和带照片复制。记录 CPU 分布与超限错误，不能用纯网络耗时替代 |
| SQL | 每条语句最多 100 个绑定参数 | 按语句参数数目拆分，大批写入仍保持必要原子性。SQL 文本与值分离 |

运行日志仅包含随机请求标识、路由模板、结果类别、耗时、扫描行数、写入行数与重试次数。对实例总量统计即可，不跟踪个人。禁止记录原始请求体、照片、导入文件、会话、Cookie、授权头或包含私密 ID 的完整 URL。诊断 API 错误必须去除用户值。

<a id="tests"></a>

## 10. 验证计划与实施顺序

### 10.1 先验证五个失败代价最高的场景

1. 两个初始化请求同时使用同一令牌。只有一个完整创建实例，另一个不留下半套凭据。
2. 两个页面同时改同一商品，或一人预览离店后另一人新增商品。旧请求返回冲突，新数据不被清除。
3. 完成购物已提交但客户端没有收到响应。以同一键重试后不二次扣减，删除项的照片消失，部分购买照片仍可访问。
4. 管理员只有管理凭据。直接请求私密照片、复制、导出、改 PIN 均失败。经额外确认可销毁，但响应不包含原内容。
5. 设备 A 离线，设备 B 改密、删除、使清单到期或先结束购物。A 重连后不能复活商品、新建旧清单或套用旧轮次进度。

### 10.2 PRD 验收映射

| 用例 | 主要模块 | 最低验证方式 |
| --- | --- | --- |
| AC-01、AC-02、AC-03、AC-04 | 初始化、访问、撤销、恢复 | Worker + D1 集成、双浏览器上下文、可控时钟 |
| AC-05、AC-06、AC-07、AC-08 | 角色、私密授权、销毁、页面生命周期 | API 直接请求、Playwright、浏览器存储检查 |
| AC-09、AC-10、AC-11、AC-12 | 录入、查重、语音、照片 | Vitest、设备授权拒绝、真机相机与相册 |
| AC-13、AC-14、AC-15、AC-16 | 状态机、十进制、事务和并发 | Vitest、D1 条件写、故障注入、两端并发 |
| AC-17、AC-18 | 复制、级联删除、TTL | 迁移夹具、时间边界及 Cron 演练 |
| AC-19、AC-20、AC-21 | IndexedDB、重放、权限变化 | 两个隔离上下文，离线、刷新、重复发送与重连 |
| AC-22、AC-23 | JSON 白名单及迁移 | 导出再导入、恶意字段、同名、过期、隐私保护 |
| AC-24、AC-25 | 轮询、PWA、可见性 | 可控定时器、真机安装和队列跨版本更新 |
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
