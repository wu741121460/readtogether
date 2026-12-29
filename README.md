# 共读 · 两个人，同一页

双人异地实时同步共读 Web 应用（移动端优先，桌面端自适应）。
支持 **EPUB / TXT（服务端自动转 EPUB 并分章）/ PDF**；任意一方翻页，另一方实时跟随到同一内容位置；共享划线、想法、书签、标签，单条可设为仅自己可见。
主界面底部三栏「书架 / 娱乐 / 我的」：书架负责书与进度（最近打开置顶、已读完朱印、管理/移出书籍），我的负责资料、密码与书房管理（邀请码、退出、换房、成员实时在线状态），娱乐天地是轻娱乐入口：「一起看视频」已开放——不另建房间，直接复用书房连接，两个人可以一起看 kanju42.com 的电视剧 / 电影 / 综艺 / 动漫（同步进度、选集换线、同源搜索、弹幕式聊天）；「一起玩游戏」仍为占位卡。

## 目录结构

```
readtogether/
├─ server/                 Node.js 后端（Fastify + Socket.IO；Postgres/SQLite 双模）
│  ├─ index.js             路由、实时同步、静态托管
│  ├─ watch.js             一起看视频：观看状态 / 控制 / 片库代理 / 聊天（挂在书房房间下）
│  ├─ kanju.js             kanju42.com 适配层：HMAC 签名、目录/搜索/选集/线路/取流、封面代理
│  ├─ db.js                Postgres（DATABASE_URL）或 node:sqlite 表结构与异步查询封装
│  ├─ storage.js           U3/S3 对象存储或本地磁盘双模（书籍与封面）
│  ├─ auth.js              scrypt 密码、Cookie 会话
│  ├─ admin/               管理后台：独立数据表与 Cookie、TOTP、RBAC、二次验证、审计、/api/admin/* 与 /admin 静态托管
│  ├─ epubMeta.js          EPUB 元数据/封面解析
│  └─ txt2epub.js          TXT → EPUB（识别"第X章/节/回/则…"自动分章）
├─ web/                    前端（React 18 + TypeScript + Vite + epub.js + pdf.js）
│  └─ src/
│     ├─ pages/            登录、建房/加入、Home（底部三栏）、书架、娱乐天地、一起看视频（Watch.tsx）、我的（资料/密码/书房管理）
│     ├─ reader/           阅读器（EPUB / PDF）、划线工具条、笔记/目录/设置面板
│     └─ styles.css        设计系统（纸白/米黄/护眼/夜间四主题）
├─ web-admin/              管理后台前端（独立 SPA，React 18 + TS + Vite，产物 dist-admin/，挂载 /admin/）
│  └─ src/                 登录（密码 + TOTP + 首次绑定 + 恢复码）、工作台、用户/书房/内容/一起看运维/管理员/审计页面
├─ scripts/
│  ├─ sampleBooks.mjs      生成公版古诗文样书（EPUB/TXT/PDF）
│  ├─ seed.mjs             通过真实 API 写入演示账号、书房、样书
│  ├─ e2e.mjs              无头 Edge 端到端验证 + 手机视口截图
│  ├─ e2e-watch.mjs        一起看视频双账号端到端验证（真实源站冒烟：同步播放 / 换线 / 切集 / 聊天弹幕 / 搜索 / 窄屏）
│  ├─ watch-qa.mjs         一起看视频自动化 QA 回归（本地源站替身 + 接口/状态机 + 双端无头浏览器）
│  ├─ admin-qa.mjs         管理后台 P0 自动化验证（隔离 SQLite + 本地源站替身，覆盖认证/安全/RBAC/业务联动/审计/活跃时间/IP 归属地/密码查看/书籍下载，572 项断言）
│  ├─ qa-mock-kanju.mjs    QA 用本地源站替身（/v1/* 协议与可 Range 的 /media/* 视频，支持慢解析 / 失效线路 / 解析故障注入）
│  └─ fixtures/qa-sample.mp4  QA 样例视频（52s，可 Range 播放）
├─ docs/
│  ├─ watch-qa-report.md   一起看视频测试报告（用例、缺陷清单、修复前后指标）
│  ├─ super-admin-plan.md  管理后台方案（P0 范围、接口与安全设计、后续阶段）
│  ├─ admin-ui-mockup.html 管理后台视觉稿（静态 HTML）与 admin-ui-preview/ 预览图
│  └─ admin-ui-preview/    视觉稿截图
└─ screenshots/            e2e 输出效果图与 e2e-results.json / watch-e2e-results.json / watch-qa-results.json / qa/
```

## 本地运行

要求 Node.js ≥ 22.5（使用内置 `node:sqlite`）。

```bash
cd readtogether
npm install
npm run build                 # 同时构建主站 dist/ 与管理后台 dist-admin/
npm run seed                  # 先启动服务后执行，写入演示数据（lin / su）
npm start                     # 主站 http://localhost:8787 · 管理后台 http://localhost:8787/admin/
```

演示账号：`lin` / `readtogether123`（林溪）、`su` / `readtogether123`（苏木），同一书房「晚间书房」。另有 `chen` / `readtogether123`（陈默，无书房），用于演示“输入邀请码加入”和“换书房”。

开发模式（前端热更新）：`DEMO_MODE=1 npm run dev:server` 与 `npm run dev:web`（Vite 代理 /api 与 socket.io）。

## 端到端验证与效果图

```bash
DEMO_MODE=1 npm start          # 另开终端
npm run seed
node scripts/e2e.mjs           # 无头 Edge，两个独立会话（林溪 / 苏木）
```

会输出 `screenshots/*.png` 与 `screenshots/e2e-results.json`，覆盖：

- 选中文字 → 划线工具条 → 点色块保存划线（API 计数 +1）
- 笔记面板、目录、设置与主题切换
- **实时翻页同步**：林溪翻页 → 苏木落到同一内容位置（精确 CFI 相等）
- **跟随方进度回写**：苏木被带动后，林溪界面上的“苏木进度”同步前进（EPUB 与 PDF 各一条断言）
- **书架排序与已读完**：最后一本书打开后回到书架第一位；设置面板手动标记“已读完”，封面右下角出现朱印；PDF 翻到末页自动记 100% 并盖章
- **阅读手势**：EPUB 轻点右侧/左侧翻页、中间轻点浮出/收起菜单、左右滑动翻页、键盘方向键翻页；PDF 中间点按浮出/收起菜单、两侧热区翻页
- **阅读中底部常驻状态**：菜单收起时底部始终显示「跟随中 / 恢复跟随」开关与对方“在线 / 离线 + 进度”；苏木进入同一本书变“在线”、离开阅读页变“离线”、重新进入又恢复“在线”，全程无需点中间菜单
- **书房在线状态**：林溪在「我的 → 书房管理」看到两人均“在线”；苏木关闭页面后实时变“离线”，重新打开后恢复“在线”
- **底部三栏 / 娱乐天地 / 我的**：三栏切换、娱乐天地（一起看视频入口卡片与「西窗烛」页脚；原占位页已升级）、编辑昵称与头像配色
- **换书房 / 退出 / 第三位用户**：苏木退出旧书房新建“周末书房”；无书房的陈默在 Gate 页输码加入；陈默在「我的」输码先退出周末书房再加入晚间书房；退出书房回到 Gate 页；修改密码后旧密码失效、新密码可登录
- **暂停跟随 / 恢复跟随**：暂停时不被带走并显示对方进度，恢复后回到对方位置
- **PDF 按页同步**：苏木翻到第 2 页 → 林溪同步到第 2 页
- **TXT 自动分章**：转换后的目录三章

### 一起看视频 · 双账号端到端验证

```bash
# 建议用独立测试库，避免污染 data/readtogether.db（测试库里 lin 与 chen 需在同一书房，并清空 watch_state / watch_messages）
DEMO_MODE=1 DATABASE_FILE=<测试库副本> npm start
node scripts/e2e-watch.mjs
```

无头 Edge 两个独立会话（林小溪 / 陈默）走完：娱乐天地（无标题区、底部「西窗烛」、入口卡片）→ 进入观看页（待机黑屏、片库、真实封面、布局）→ 双人在线 → 展开选集 / 选源 → 起播并同步（两端 `<video>` 实际播放、偏差 ≤ 2s）→ 暂停 / 继续 → 拖动进度条同步 → 切 m3u8 备用线（hls.js）再切回官方线 → 下一集 → 聊天与弹幕 → 布局切换（直播式侧栏 / 视频下方）→ 搜索「繁花」→ 陈默返回再进入自动播放当前集 → 430px 窄屏无溢出 → 返回书房。结果写入 `screenshots/watch-e2e-results.json`，截图 `29-`～`38-`。注意源站第三方线路会轮换且个别线路本身失效，脚本会自动跳过已知失效线路。

### 一起看视频 · 自动化 QA 回归（本地可重复）

```bash
node scripts/watch-qa.mjs      # 需先 npm run build；约 2.5 分钟
```

脚本自带隔离环境：临时 SQLite（不影响 `data/`）、本地源站替身（`KANJU_ORIGIN` 指向 `scripts/qa-mock-kanju.mjs`，可注入慢解析、失效地址、挂起不响应的卡顿线路、分页选集、官方线需登录 401 与源站 5xx）、独立端口服务端、两个独立 BrowserContext 的无头 Edge。共 **39 组 / 240 项断言**：

- **A 组（接口 / 状态机，128 项）**：权限与参数校验、慢解析起播不吞片头、seek 钳制、换线保留进度与回退、切集幂等、房间锁并发一致性、聊天限频/截断/隔离、失效线路强制重解析；综艺选集（分页取全 6 集、同号多集保留、按 `episodeToken` 精确起播/切换/幂等、不存在 token 404 不误落）、线路完整（4 官方 + 5 备用、重复地址去重、同 provider 多地址唯一 lineKey）、源站 5xx→502 与 404 的友好文案；**源站匿名会话**（服务端自动 `POST /v1/users/anonymous` 创建访客会话并携带 Cookie、需会话的官方线路恢复解析 `officialAuth=ok`、会话失效遇 401 自动重建并重试成功、匿名会话接口不可用且会话失效时退回直链优先兜底）；官方线路需登录（401）时自动顺延到第三方 m3u8 直链、显式选官方线仍可回退播放、纯官方线作品全部失败才报 502 并说明「要求登录 + 换备用线路」、记住受限后不再空等官方 401；**线路测速与排序**（`/api/watch/lines?probe=1`：快线 fast / 慢线 slow / 超时线 unknown / 404 坏线 dead 识别、官方推荐线仍排第一、直链按 快→慢→超时→坏 排序（实测能跑的慢线优先于探测超时的线）、5 分钟内命中缓存、不带 probe 也附带缓存结果、官方线可用时 `officialAuth=ok`、官方线 401 时默认起播直接选最快健康直链、无缓存时现场测速后再选、用户明确指定的直链不被排序覆盖、线路列表标明本集官方线需登录片源站 `officialAuth=login_required`）；**登录态保持**（默认「保持登录」下发 `Max-Age=2592000` 持久 cookie 且入库 `remember=1`、`remember:false` 下发无 Max-Age 的会话 cookie 且服务端仅 12 小时、滑动续期：剩余不足一半时重发 cookie 并推后过期时间（仅本次会话续期仍不带 Max-Age）、有效期充足不重复写库、过期返回 401 `SESSION_EXPIRED` 并清理会话行与 cookie、伪造 token 清理、登出删会话；实测注册/登录/续期/过期/登出全链路）。
- **B 组（双端浏览器，112 项）**：待机与起播、暂停/继续、拖动、换线、下一集、宽容带（≤0.5s）零干预不告警、0.55s 偏差 ≤8% 柔和变速追赶、3s 级偏差硬对齐与提示、断线重连补状态/补聊天、乱序响应防护、客户端时钟快 45s、失效片源自动重试、键盘与 ARIA、移动端 390/360px 无溢出、聊天 XSS、播完与重播、综艺选集 UI（宽按钮完整标题、仅 1 集点亮、9 条线路全部列出）、劣质线路卡顿看护（约 6s 换线面板且隐藏偏差胶囊、约 18s 自动换回官方线、手动「换一条线路」265ms 恢复）、全屏紧凑弹幕输入框（半透明、回车发送、两端收到、退出全屏移除）、全屏 3.5s 自动收起（点一下恢复、输入中/暂停不收起）、手机横屏全屏布局（844×390：底栏压薄、弹幕框 240×34px 贴进度条上方、自动隐藏）、iPhone 页面内全屏兜底（移除 Fullscreen API / Promise reject 时自动降级：fixed 铺满视口、锁滚动、保留控制栏与弹幕框、3.5s 自动隐藏、按钮退出恢复）、手动「旋转屏幕」按钮（竖屏点全屏保持竖屏不自动旋转；点旋转按钮：支持系统方向锁定的浏览器走真实横屏锁定，iPhone 等降级为虚拟横屏视口 844×390 按横屏布局完整重排（`.fs-land`，与真实横屏控制栏 96px / 弹幕框 240×34px 逐像素一致）、视频 `contain` 完整显示不裁切、提示同转、可拖视觉竖向进度条，再点转回竖屏；旋转态退出全屏/设备真横屏自动复位；非全屏直接点一步进入旋转全屏；横屏视口隐藏按钮）、登录页「保持登录」UI（默认勾选 + 30 天说明、密码管理器 name/autocomplete 属性、390px 无溢出；取消勾选→登录得到会话 cookie、刷新仍在线、退出后用户名回填+密码框自动聚焦+沿用勾选状态；勾选→约 30 天持久 cookie 且记住勾选；携带失效 cookie 打开自动回登录页并提示「登录状态已过期，请重新登录」）、返回书房与全程无异常/无非预期网络失败。

结果写入 `screenshots/watch-qa-results.json`（含实测指标），截图在 `screenshots/qa/`。完整用例、缺陷清单与修复前后对比见 [`docs/watch-qa-report.md`](docs/watch-qa-report.md)。可选环境变量：`EDGE_PATH`、`QA_DEBUG_PORT`、`QA_MEDIA_DIR`、`QA_MEDIA_FILE`。

### 管理后台（P0）· 自动化验证

```bash
node scripts/admin-qa.mjs      # 需先 npm run build；约 15 秒，产出 screenshots/admin-qa-results.json
```

脚本自包含：启动本地源站替身（可注入解析故障）+ 隔离 SQLite 临时库与独立端口服务进程，不触碰 `data/`。共 **A–L 12 组 / 572 项断言**：后台 SPA 与未登录拦截、初始超管引导；TOTP 登录 / 首次绑定 / 恢复码 / 并发会话上限；CSRF（`x-admin-request` + 同源 Origin）与二次验证（step-up 15 分钟、按会话隔离）；管理员账号管理与「最后超管」保护；RBAC 五角色权限矩阵与越权审计；用户禁用/恢复/踢出/重置密码/备注与前台联动（含旧会话 403 `ACCOUNT_DISABLED`、禁用后实时断开 Socket）；书房改名/重置邀请码/解散/恢复与前台联动；书籍下架/恢复/回收站/永久删除与前台联动；一起看运维（匿名会话续期/重建、单集测速与限流、缓存清理、三个功能开关与前台 `features.watch` 联动）；审计查询/只追加保护/CSV 导出（含 BOM 与敏感信息脱敏）；登录失败锁定（15 分钟）与 IP 限流（10 分钟 20 次 → 429）；**L 组（2026-12-29 修复项）**：注册/登录即写最近登录与最近活跃、`/api/me` 与 Socket 实时事件刷新活跃并写入每日活跃表（工作台 7 日趋势数据源）；`cf-connecting-ip` 优先与 XFF 链从右向左跳过内网代理的真实 IP 解析、管理员登录日志与前台会话记录并展示登录地点；用户详情可经二次验证查看登录密码（重置/改密后同步、历史账号登录后自动补录密文、无密文返回 `PASSWORD_UNAVAILABLE`、查看写高危审计且不含明文）；书籍文件下载（内容校验、UTF-8 中文文件名、`book.download` 审计、权限校验）。

### 管理后台（P0）· 入口、安全与范围

- **入口**：`/admin/`（独立构建产物 `dist-admin/`，不并入主站静态目录；响应 `X-Robots-Tag: noindex, nofollow` 与严格 CSP）。`/api/admin/*` 全部 `Cache-Control: no-store`。
- **初始超级管理员**：首次启动若 `admin_users` 无超管，按 `ADMIN_BOOTSTRAP_USER`（默认 `admin`）创建；设置 `ADMIN_BOOTSTRAP_PASSWORD`（≥12 位）则使用该密码，否则随机生成并打印到日志 + 写入 `DATA_DIR/admin-bootstrap.txt`（请保存后删除）。首次登录强制绑定 TOTP 动态口令并一次性展示 8 个恢复码。
- **隔离与认证**：独立 `admin_users / admin_sessions / admin_audit_logs / admin_login_logs / app_settings` 表；独立 Cookie `rt_admin`（HttpOnly、SameSite=Strict、Path=/api/admin，`COOKIE_SECURE=1` 时 Secure）；会话 token 仅存 SHA-256 摘要；8 小时绝对有效期 / 60 分钟空闲超时 / 最多 3 个并发会话（超出踢最旧）；密码 scrypt 哈希；TOTP 使用 `node:crypto` 内置实现（无新增依赖）。
- **防护**：写请求必须带 `x-admin-request: 1` 且 Origin 同源（否则 403 `CSRF`，且不会注销会话）；密码连续失败 5 次锁定账号 15 分钟（423 `LOCKED`）；同一 IP 10 分钟内 20 次失败后统一 429 `RATE_LIMITED`；高危操作（开关切换、永久删除、解散书房、重置密码、管理员管理等）额外要求二次验证（403 `STEP_UP_REQUIRED`），二次验证有效期 15 分钟、按会话隔离。
- **RBAC 五角色**：`super_admin`（强制 MFA，全部权限，最后一名超管不可降级/停用）、`ops_admin`、`moderator`、`support`、`auditor`（只读 + 导出）；越权返回 403 `FORBIDDEN` 并写入 `access.denied` 审计。
- **审计**：仅追加（`DELETE/PATCH /api/admin/audit-logs/:id` → 405 `IMMUTABLE_LOG`），记录操作人快照、前后值、原因、脱敏 IP 与设备；密码 / TOTP 密钥 / 恢复码 / 临时密码不落日志（敏感字段标记 `[已脱敏]`）；支持按模块/结果/风险/关键词筛选与 CSV 导出（需二次验证）。
- **业务范围（软删除可恢复）**：用户（禁用/恢复、强制下线、单会话踢出、重置密码一次性 12 位临时密码、备注与标签、查看登录密码）；书房（改名、重置邀请码、解散/恢复，确认书房名 + 合规原因）；书籍（下架/恢复/回收站/永久删除，永久删除需确认书名且清理存储文件；下载书籍文件）；一起看（匿名会话查看/续期/重建、单集手动测速（12 次/分钟限流）、清理片源缓存、`watch.enabled / watch.official / watch.auto_probe` 三开关即时生效并同步清理相关缓存）。
- **活跃时间与登录时间**：`users.last_login_at / last_login_ip / last_login_geo / last_active_at` 与 `sessions.geo / admin_login_logs.geo`；注册、登录、演示登录均记录最近登录；任意已认证 HTTP 请求、书籍文件/封面请求与 Socket.IO 事件（按 30 秒进程内节流）刷新最近活跃，并写入 `user_activity_days`（北京自然日）供工作台 7 日趋势统计；旧数据在启动时用历史会话时间回填基线。会话列表与用户详情展示「最近登录地点 / 会话地点」。
- **IP 获取**：共享 `server/ip.js`（线上经 Cloudflare → Altare 代理）：优先 `cf-connecting-ip`（Cloudflare 覆盖写入，防伪造），其次 `true-client-ip / x-client-ip`，再对 `x-forwarded-for` 从右向左跳过内网/回环/CGNAT 代理取首个公网地址，最后回退 `x-real-ip` 与 TCP 对端。归属地由 `server/geo.js` 查询（`ip-api.com` 中文优先、`ipwho.is` 回退；内存 + `ip_geo_cache` 两级缓存，失败不影响登录，`cf-ipcountry` 国家名兜底；`GEO_LOOKUP=0` 可关闭外网查询）。
- **查看用户密码（可逆密文，请注意风险）**：`users.password_enc` 保存 AES-256-GCM 密文（`v1:` 前缀），密钥来自环境变量 `PASSWORD_ENC_KEY`（未设置时首次使用随机生成并保存于 `app_settings.security.password_enc_key`）。注册、改密、管理员重置密码均同步写入；创建于该功能上线前的账号无密文，需用户下次成功登录（自动补录）或重置密码后才可查看，否则返回 `PASSWORD_UNAVAILABLE`。查看接口 `POST /api/admin/users/:id/reveal-password` 需要 `user:view_password` 权限（`super_admin`、`ops_admin`）且二次验证，写入 `user.password_view` 高危审计（不含明文）；详情/列表不返回明文或密文。由于密文可逆且密钥与业务库同在，此功能降低了密码存储安全性，仅为满足运营查看需求，请严格限制数据库与 `app_settings` 访问权限。
- **书籍下载**：`GET /api/admin/books/:id/download`（需 `book:download`：`super_admin`、`ops_admin`、`moderator`）返回 `attachment` 文件流，UTF-8 中文文件名（`filename*=UTF-8''...`），不缓存、`nosniff`，并写入 `book.download` 审计；后台书籍列表、书籍详情与书房详情均提供下载按钮。
- **前台联动**：`/api/me` 返回 `features.watch`，关闭时 `/api/watch/*` 统一 403 `WATCH_DISABLED`，娱乐天地入口变为「维护中」占位卡；用户禁用后旧会话访问返回 403 `ACCOUNT_DISABLED`、禁用期间已建立的实时连接被断开，重新登录返回 403；已被恢复前保留的旧会话在恢复时统一清理，不会复活；书房解散后成员 `/api/rooms/current` 不再返回书房，书籍与文件接口 404，邀请码预览/加入失效；书籍下架/移入回收站后前台不可读。
- **P0 未包含（后续阶段）**：通知公告、数据导出/批量操作、审计归档与告警推送、管理员操作回滚、管理后台多语言/主题切换、细粒度字段级权限、TOTP 密钥在线轮换（目前仅重置 MFA 后重新绑定）。

## 关键设计

### 同步定位：字符级 CFI，而不是页码

- 两人屏幕、字号、主题不同，页码对不上。EPUB 用 **CFI 内容锚点**同步；PDF 用页码（固定版式，页码一致）。
- epub.js 自带的 `relocated.start.cfi` 只定位到文本节点开头，中文长段落跨页时会让对方落到上一页。本实现在当前页用字符级 Range 二分计算 **首个可见字符的精确 CFI**（`preciseVisibleCfi`）再广播；接收方 `display(cfi)` 落到同一字符所在页。
- epub.js 跨章节首次渲染时新视图尚未完成布局，按 CFI 定位可能只到章节首页；`displayPrecise` 在视图就绪后再定位一次（同一章节内重复定位无副作用）。
- 防回环：程序化跳转期间 `suppressEmitRef` 抑制上报，且用 `lastSentRef` 去重；打开书籍的初始定位不广播。
- **跟随回执（passive sync）**：跟随方跳到对方的位置后，会以 `passive: true` 把自己的新位置与进度回写并广播一次；对方只刷新“对方进度”显示与数据库，不再触发跳转。因此双方界面上的进度标记始终一致，也不会互相拉扯回环。
- Socket.IO 房间 `book:{id}`；服务端保存进度并转发给房间内其他人；断线由 socket.io 自动重连，同时写库兜底。

### 翻页手势（参考微信读书）

- **阅读时（默认沉浸态）**：顶部栏隐藏，底部只常驻「章节 + 跟随开关 + 两人进度条与百分比 + 对方在线状态」；正文占满屏幕。不再有隐藏起来的悬浮“跟随中”小按钮。
- **跟随开关**：底部右侧常驻胶囊按钮「跟随中」（绿点，点击暂停、自己先翻看）/「恢复跟随」（强调色，点击回到对方位置）。暂停时顶部提示条显示对方进度；菜单展开时提示条自动下移到顶栏下方，不会被顶栏遮住。
- **对方在线状态**：底部进度条下方右侧显示「● 苏木 在线 80%」/「● 苏木 离线 80%」。语义是“对方此刻是否正在这本书的阅读房间里”：对方进入同一本书触发 `book:join` / `presence` 广播即变在线，返回书架触发 `book:leave`、关闭页面触发 socket 断开广播即变离线；即使菜单收起也一直可见。
- 轻点屏幕左侧 32%：上一页；右侧 32%：下一页；中间 36%：浮出顶部栏与底部菜单栏（目录 / 笔记 / 书签 / 设置），再点中间收起。菜单栏悬浮在底部进度条上方，展开/收起不会改变正文高度，不会触发重排跳页。进度条在沉浸态下也可直接拖动。
- 左右滑动：左滑下一页、右滑上一页（横向位移 ≥ 42px 且以横向为主）；从划线/高亮/链接上开始横滑同样翻页。
- 桌面端：`← / PageUp` 上一页，`→ / PageDown / 空格` 下一页；滚轮翻页（节流）；`Esc` 关闭面板/选区/收起菜单。
- EPUB 正文渲染在 epub.js 的 iframe 内，事件不会冒泡到外层，因此手势绑定在每个 iframe 的 document 上（`attachContentGestures`）。**关键坑**：epub.js 分页模式下 iframe 宽度常常是可见宽度的 2 倍，且会随翻页被容器横向滚动，iframe 内的 `clientX` 可能是 390~780 而不是 0~390；轻点热区必须用 `iframe.getBoundingClientRect().left + clientX` 换算成外层视口坐标后再与可见宽度比较，否则会出现“点左/中/右都变成下一页”。`touch-action: pan-y` 保证横滑不被浏览器滚动吞掉。
- 选字/长按不触发翻页；轻点链接/划线/高亮保留它们自己的点击行为（划线打开笔记面板）；PDF 沿用两侧热区并支持中间点按切换菜单。

### 书房机制（单人单书房）

- 一个账号同一时间只在一间书房，每间最多 2 人。邀请码入口：书架顶部/「我的 → 书房管理」可复制自己的码；对方在「注册登录后（尚无书房）→ 输入邀请码加入」，或在「我的 → 书房管理 → 输入邀请码加入其他书房」输入。
- **成员在线状态**：Socket 连接建立时自动加入 `room:{roomId}` 频道并广播 `room:presence`（在线用户 id 列表）；`/api/rooms/current` 也会带上 `onlineUserIds` 作为首屏数据。「我的 → 书房管理」的成员名旁显示绿点“在线”/灰点“离线”，打开或关闭页面实时变化；同一账号多标签页只要有一个连接就算在线。
- 已在书房时再输码/新建：先 `GET /api/rooms/preview?code=` 校验（无效/已满直接报错，不动当前书房），确认后 `POST /api/rooms/leave` 再 `POST /api/rooms/join`（或 `/api/rooms` 新建）。
- 退出规则：书房还有对方时，只移除自己的成员身份，书、对方数据原样保留，自己的进度/标注也留存（重新加入可恢复）；最后一人退出则书房连同书文件、进度、标注一起清理。离开者的 Socket 会退出该书房与书籍房间，留下的人实时刷新。
- 约束：一人只在一间书房，所以 `rooms/join`、`rooms` 对已有书房者返回 409（前端已先走退出确认）。

### 书架排序与“已读完”

- 排序按“我最近打开/翻页的时间”倒序（`progress.opened_at` / `updated_at` / `finished_at`），没碰过的书按导入时间倒序；`POST /api/books/:id/opened` 在打开书时静默记录，不广播、不带动对方。继续阅读卡则取双方最近打开/翻动的那本。
- 读完判定：EPUB/TXT 到最后一页（`location.atEnd`）或 PDF 到最后一页即进度记 100%，`saveProgress` 自动写入 `finished_at`；也可在阅读设置里手动标记/取消（`POST /api/books/:id/finished`）。封面右下角与继续阅读卡显示朱印“已读完”。

### 一起看视频（复用书房，不另建房间）

入口在「娱乐天地 → 一起看视频」（`#/watch`）。外层书房 UI 不动，进入后是独立的观看层：黑色播放框（空闲待机 / 有人放片就播，含进度条、在线头像、同步胶囊与「一键对齐」、播放倍速、音量滑块与静音、旋转屏幕、全屏、下一集）+ 片库（电视剧 / 电影 / 综艺 / 动漫，实时来自 kanju42.com，带同源搜索）+ 播放框下方的 B 站直播式聊天框（彩色昵称、无气泡行内、进房/开播/切集/换线/倍速系统提示、弹幕横飘；可切「直播式侧栏」与播放器并排）。

- **服务端是唯一真实来源**：`watch_state`（每个书房一行）保存 `{workId,title,kind,year,poster,remarks,episodeCount,episode,episodeTitle,episodeToken,lineKey,lineLabel,lineKind,url,urlExpiresAt,position,playing,speed,updatedAt,rev,updatedBy}`；每次操作 `rev+1`、更新 `position/updatedAt` 后向 `room:{roomId}` 广播 `watch:state {state, serverNow}`。`updatedAt` 取「状态真正生效」的时刻（起播/换线/切集先完成源站解析再在房间锁内取时间），不会把解析耗时算进播放进度。
- **倍速与音量**：倍速是房间级共享状态，六档 `0.5x / 0.75x / 1.0x / 1.25x / 1.5x / 2.0x`（`server/watch.js` 的 `SPEED_OPTIONS / normalizeSpeed` 与前端 `SPEEDS` 一致，旧状态缺省按 1 处理）。控制栏右侧「1.0x」按钮点开居中浮层菜单（`role=menu` + `menuitemradio`，点击外部或 Esc 收起，全屏打开菜单期间不自动隐藏控制栏）。`speed {speed}` 操作用旧倍速把进度推进到切换时刻（`livePositionAt` 按 `speed` 计算）再以新倍速提交，进度连续不跳变，并向两端广播系统提示「xx 把播放倍速调为 1.5x」；`start` 起播把倍速复位为 1.0x，切集/换线沿用当前倍速。音量与静音只在本地生效、不广播：0~100 滑块 + 静音按钮，音量写入 `localStorage.rt_watch_vol`；图标按静音 / <50% / ≥50% 三态切换；点静音记住上一次非零音量（默认 100%），滑块拖到 0 等同静音、拖离 0 自动解除，自动播放被浏览器拦截静音后拖滑块或点提示都会恢复之前音量。
- **画面交互（参考 B 站网页端）**：按指针类型区分电脑与手机/触屏（`pointerType` 为 `touch`/`pen` 视为触屏，鼠标为电脑端）。
  - **电脑端（鼠标）**：播放中**单击画面**（任意非控件区域，不含控制栏/标题栏/菜单/弹窗）切换播放与暂停并两端同步；**双击画面**进入全屏、全屏中再双击退出全屏，不改变播放状态（单击动作延迟 300ms，双击时取消单击计时，因此不会先暂停再全屏）；鼠标指针移动超过 14px 视为拖动/滑动不触发切换。
  - **手机/触屏**：**双击画面**（两次点按间隔 ≤ 320ms、位移 ≤ 60px）切换播放/暂停并两端同步，带中央图标脉冲反馈，不进入全屏；**单击画面**只唤醒全屏控制栏、收起倍速菜单，不改变播放状态（倍速菜单打开时的第一次点按仅用于收起菜单，不作为双击的第一击）；手指移动容错 22px。
  - **空格键**切换播放/暂停（输入框、倍速菜单与播放器外控件不拦截，忽略 Ctrl/Alt/Meta 组合键与长按重复）。
  - 暂停且非加载/缓冲/出错时，屏幕中央常驻圆形半透明毛玻璃「播放」大按钮（片尾为「重新播放」），是一个真实 `<button>`（`aria-label` 播放/重新播放、手型光标、悬停/键盘聚焦样式）；**单击（触屏轻点一次）即恢复播放/重播**并两端同步，无需双击。为避免「双击按钮」的第二下落到画面上把刚恢复的播放又暂停或触发全屏，点击后 420ms 内的画面点按会被忽略。脉冲反馈期间按钮不可点（`pointer-events:none`），避免连点重复切换。
  - 本端切换瞬间在中央弹出播放/暂停图标缩放淡出脉冲动画（`wvCenterPulse`），对方操作同步过来时不闪烁；脉冲层 `pointer-events:none` 不拦截点击，`prefers-reduced-motion` 下关闭脉冲动画。舞台 `touch-action: manipulation` 防止触屏双击缩放。
- **同步策略（客户端，以「两人各自看剧、边看边聊无感」为准）**：按 `expected = position + (playing ? (serverNow - updatedAt)/1000 * speed : 0)` 并结合时钟偏移 `offsetRef = serverNow - Date.now()` 推算当前应处位置（预期进度按片长钳制）。500ms 巡检：偏差 ≤ 0.5s 视为正常、完全不干预（不变速、不跳转、不告警）；0.5~2.0s 在所选倍速基础上最多 ±8% 柔和变速追赶（调整量 `-d×0.2`，回差：追到 ≤ 0.25s 才恢复所选倍速）；> 2.0s 连续两次命中（约 1s 确认）直接 seek 对齐并给出节流轻提示（4s 一次）；播放中进度停滞（缓冲/卡住）期间不做偏差纠正。收到新状态时仅在偏差超过 0.6s（播放）/0.5s（暂停）才即时 seek。页面从后台切回前台立即巡检并 60ms 后复核一次。状态胶囊在偏差 > 1.5s 时才标黄并出现「一键对齐」。所有状态更新按 `rev` 去重：乱序到达的旧状态连同其旧 `serverNow` 一并丢弃，不污染时钟偏移。程序化 seek/pause 用 `applyingUntil` 抑制上报防回环。
- **控制接口**：`POST /api/watch/control {action}`：`start {workId,episode,episodeToken?,lineKey}`（起播，进度归零、倍速复位 1.0x；带 `episodeToken` 时精确匹配那一集，带不存在的 token 直接 404 不猜测）、`episode {episode,episodeToken?,lineKey?}`（切集，可指定线路；同集同 token 同线路播放中幂等返回；带 token 不存在 404，只给集号时精确匹配同号第一条、没有再顺延到下一号兼容旧调用）、`line {lineKey,position?,retry?}`（换线路，按实时进度接续并接受 ≤5s 的客户端位置；`retry:true` 强制回源重解析）、`speed {speed}`（切倍速，合法值 0.5/0.75/1/1.25/1.5/2，非法值按 1 处理；以旧倍速推进到切换时刻后提交，两端同速并广播系统提示）、`play|pause|seek {position?}`（合法有限数字才采用，否则用实时进度）。未知 action 400、无观看状态 409。同一房间的状态变更通过进程内房间锁串行提交：源站解析在锁外完成，提交时在锁内重读最新状态、校验作品/集未变后合并写入，避免两端同时操作丢失更新。查询类：`GET /api/watch/state|catalog|search|detail|lines|img|messages`。全部要求已加入书房。
- **综艺选集与线路列表**：综艺等节目同一期号下会有多条视频（正片/纯享/上期/下期），前端一律以 `episodeToken` 判定选中与高亮（「选集」「正在播放」「切集/下一集」都带 token），同号多条不再同时点亮；作品类型为综艺或存在重复集号时，选集按钮切换为宽按钮网格并直接显示源站完整集标题（悬停 `title` 可看全名，不再只显示数字；不再截断到 60 条，区域可滚动）。`getEpisodes` 按源站 `episode_pagination.has_more` 自动翻页取全（每页 100 条、最多 10 页，后续页失败保留已取部分），`episodeCount` 取实际集数与源站总数的较大值。`getLines` 不再只留「官方 3 + 第三方 3」：官方线路最多保留 12 条（推荐项优先）、第三方 m3u8 最多 28 条，按播放地址去重，同一 provider 不同地址追加 `#2` 保证 `lineKey` 唯一；`url_kind` 为 `unknown` 但地址以 `.m3u8` 结尾的直链同样识别为 HLS 线路。
- **错误说明与卡顿看护**：源站 5xx/429/超时/断网统一转成带原因与建议的 502/504 文案（如「片源站暂时不稳定（502），请等几秒重试，或换一条线路」「片源站响应超时（504）…」「连接片源站失败（可能是网络波动）…」），404 提示「片源站没有这部片或这一集了（404），请换一部片或刷新片库再试」；前端空错误按状态码兜底。选到信号差的线路时：加载/缓冲期间若播放进度持续不推进，约 6s 后在播放框内显示「这条线路加载有点慢」面板（按钮：换一条线路 / 再等等（再等 30 秒仍卡住会自动换线）/ 重新加载），卡顿期间隐藏会误导的偏差胶囊与「一键对齐」；约 18s 仍未恢复则每集自动换到其它线路（优先其它官方线 → 当前为非官方则官方 → 其它任意），换线后轻提示「已自动换到 … · 两端同步」。全屏时底部控制区内、进度条正上方显示紧凑半透明弹幕输入框（桌面 320px、手机横屏 240×34px，默认 45% 不透明度，聚焦变清晰，回车发送）；全屏播放中无操作 3.5 秒后，标题栏/渐变/进度条/控制栏/弹幕框整体淡出（只留画面与弹幕），点一下画面或移动鼠标/按键立即恢复，暂停、拖拽、缓冲、报错或正在输入弹幕时不收起；退出全屏自动移除输入框。全屏采用双模：优先原生 Fullscreen API（桌面/Android/多数 iPadOS 浏览器）；iPhone Safari 不支持元素级全屏（`requestFullscreen` 不存在），或接口被拒绝/不生效时自动降级为「页面内全屏」`.stage.fs-css`（`position:fixed; inset:0; height:100dvh` 铺满可视视口并保留自定义控制栏/弹幕/聊天，锁住背景滚动，支持 Esc 退出，适配刘海安全区；横屏锁定改由「旋转屏幕」按钮显式触发；iPhone 上 Safari 地址栏无法隐藏；页面内全屏不会调用系统原生视频全屏，因此弹幕、同步胶囊与聊天输入框在 iPhone 上依然可用）。**手动旋转屏幕（不自动旋转，真实横屏优先）**：竖屏视口下控制栏在「全屏」左侧显示「旋转屏幕」按钮（横屏视口且未锁定系统横屏时隐藏）；点击后优先走系统级真实横屏：支持原生全屏与 `screen.orientation.lock` 的浏览器（Android Chrome 等）先进入原生全屏并锁定 `landscape`，320ms 内视口真正转成横屏则整页按系统横屏布局重排（即使手机开着旋转锁定也会生效）；若接口缺失、被拒绝或未真正转屏（iPhone Safari、桌面浏览器），自动降级为「虚拟横屏视口」：把整块舞台设为横屏尺寸（宽=视口高、高=视口宽，按 `innerWidth/innerHeight` 实测写入 `--fs-rw/--fs-rh`），以左上角为原点 `rotate(90deg) translateY(-100%)` 恰好铺满整屏（无居中取整边缝），同时给舞台加 `.fs-land`：与真实系统横屏共用同一套横屏布局与紧凑控制区（控制栏约 96px、弹幕框 240×34px、进度条 20px、时间/胶囊字号与顺序、标题宽度等，压过旋转时因真实视口仍为 390px 宽而误命中的 `max-width` 竖屏规则），画面用 `object-fit: contain` 完整显示不裁切（超宽屏 16:9 片源左右留白，与系统横屏一致）。未全屏时点击会同时进入全屏；旋转期间全局轻提示同样转 90°，进度条拖动按「屏幕 y 轴 = 本地 x 轴」换算，弹幕飞行距离改用 `--dm-w`，安全区按「本地左=物理顶部刘海、本地右=物理底部 Home 条」换算。再点一次：系统锁定则解锁恢复竖屏、虚拟横屏则取消旋转（留在全屏）；退出全屏或设备真正变为横屏（用户开了系统自动旋转）时自动复位；旋转按钮带 `aria-label`（旋转屏幕 / 转回竖屏方向）与 `aria-pressed`。
- **片源适配（server/kanju.js）**：kanju42.com 的 `/v1/*` 接口需 HMAC-SHA256 签名（`METHOD\npath+query\ntimestamp\nnonce`，密钥来自其前端 bundle）。`getCatalog / searchCatalog / getEpisodes` 带 TTL 内存缓存（目录 30 分钟、搜索 3 分钟、选集 25 分钟、线路 10 分钟，已解析地址按 `x-expires` 缓存）；`resolvePlay` 把官方线路 ticket 换成带时效签名的 CDN 地址（mp4），第三方备用线路直接返回 m3u8 直链；`resolvePlay/getLines` 支持 `{force:true}` 绕过缓存回源并回填；`/api/watch/img` 是封面代理（https + 域名白名单 + 12 小时缓存）。**线路测速与排序（解决第三方线路卡顿）**：官方线路是高速 mp4 CDN，而源站给的第三方 m3u8 直链实测大多只有 20～150KB/s，个别播放列表/分片 404 或长时间不响应——这是此前「卡卡的」的主因。现在服务端会对第三方直链做健康测速：并行探测每条直链的「播放列表（master → 清晰度子列表）→ 首条分片前 64KB」，按实测吞吐分档 `fast`（流畅，≥1500KB/s 且首字节 ≤1.2s）/ `ok`（可用，≥320KB/s）/ `slow`（较慢）/ `dead`（4xx 不可用）/ `unknown`（超时或网络失败）；整体预算 8.5s（超时先返回已测结果、后台继续回填），结果按剧集缓存 5 分钟并合并并发请求。`getLines` 把官方线路始终排在前（推荐优先），直链按 `fast → ok → slow → 未测出 → unknown → dead` 排序（fast/ok 内按实测速度降序；实测能出数据的慢线优先于探测超时的 unknown 线，后者多数连播放列表都拉不到）。`resolvePlay` 会跳过 `dead` 直链；默认起播且尚未测速、直链多于 1 条时先现场测速再挑最快的健康线；用户明确指定的线路仍原样使用。接口：`GET /api/watch/lines?token=…[&probe=1][&refresh=1][&focus=<lineKey>]`，每条线路附带 `health:{status,kbps,pingMs,detail}` 与 `probedAt`；`probe=1` 触发测速（`focus` 只测指定线路，供前端在播慢线时快速判断），`refresh=1` 强制回源重取线路并重测。前端线路列表每项显示「流畅 / 可用 / 较慢 / 超时 / 不可用」徽标与实测速度，展开选集/线路时后台自动测速并更新排序（保留用户已选线路），列表底部提供「重新测速」按钮；当前在播的第三方线路实测偏慢或不可用、且存在官方线或更快直链时，播放器下方出现「当前线路偏慢 · 换到「X」」建议条（点击两端同步换线，可点 × 忽略）。**官方线路的会话要求与匿名会话（解决《隐瞒之事》第 4 集起官方线路全部失效）**：源站对多数剧集（试看集以外）要求请求携带有效会话才允许 `resolve-line` 解析官方线路，否则返回 `401 playback_user_session_required`（「该内容需要登录后播放」）。实测其网页端对每个访客都会自动创建匿名会话：`POST /v1/users/anonymous {anonymous_id: 'web_<uuid>'} → Set-Cookie ai_movie_session`，带上该 Cookie 后官方线路（官方 V/S/B/Z、优酷等，11 条全量）即可正常解析播放，不需要任何个人账号（此前服务端请求不带 Cookie，才会在非试看集上全部 401）。现在服务端按需维护一份匿名会话：首次请求时创建、快过期前重建、`resolve-line` 收到 401 时强制重建并重试一次（`ensureAnonSession / mintAnonSession`，单飞防并发重复创建），之后所有 `/v1/*` 请求自动携带该 Cookie。若源站关闭匿名会话接口或仍拒绝：保留原有兜底——`resolvePlay` 遇到 401 回退到已测速排序的第三方直链并跳过坏线/慢线，按集记住「本集官方线需登录」（`officialAuthStore`，5 分钟）与全局 5 分钟冷却，已确认受限时默认起播不再空试官方线；`GET /api/watch/lines?…&auth=1`（`probe=1` 默认包含）返回 `officialAuth: 'login_required' | 'ok' | 'unknown'`（只有明确 401 才判 `login_required`），前端给这类官方线加虚线弱化 +「需登录」徽标与说明「片源站要求登录（试看集除外），播放时会自动改用备用线路」，慢线换线建议避开它们。**线路容错**：源站曾对官方线路 `resolve-line` 返回 `401 playback_user_session_required`（「该内容需要登录后播放」；目前实测官方线通常可直接播放，若再次受限则走兜底），`resolvePlay` 会按「用户所选/推荐 → 已测速排序的第三方 m3u8 直链 → 其余官方线」逐个尝试并返回真正可播的那条（前端提示「所选线路已失效，自动换到 X · 两端同步」），识别 401 后 5 分钟内默认起播直接走直链；只有全部线路都不可用才报错，文案说明原因与建议（如「片源站要求登录后才能播放这条线路（401），请换一条备用线路试试」）。源站每次返回的第三方线路会轮换、个别线路本身已失效：`resolvePlay` 找不到所选线路时自动回退，前端按服务端返回的线路名提示。测试时可用环境变量 `KANJU_ORIGIN` / `KANJU_SIGN_KEY` 指向本地替身。
- **播放与兼容**：官方线是 mp4（`<video>` 直连）；第三方备用线是 m3u8，统一走 `hls.js`（Edge/Chromium 声称支持原生 HLS 但实际不可靠）。倍速通过 `video.playbackRate` 生效（mp4 与 hls.js 的 MSE 均可，浏览器默认保持音高），资源重载后在就绪时重新应用当前倍速。`web/index.html` 的 `<meta name="referrer" content="no-referrer">` 是必须的——官方 CDN 会 403 带 Referer 的请求（`referrerpolicy` 属性对媒体请求无效）。浏览器拦截有声自动播放时自动静音起播并显示「点此开启声音」。片源加载失败（如地址过期返回 404）时，每条「作品|集|线路」会自动调用 `line {retry:true}` 让服务端强制重解析一次并接着当前进度播放，恢复成功后可再次自动重试；仍失败才显示错误层与手动重试/换线路。进度条支持键盘操作与 `role=slider` 可访问性属性（←/→ 或 ↑/↓ ±5s，Home/End 跳转），图标按钮均带 `aria-label`。≤560px 窄屏下控制栏分两行（第二行为时间与同步胶囊），保证按钮完整落在播放器内。手动暂停、继续、重播（播完后再点播放从 0 起播）均以两端同步为准，播完两端统一显示「已播完 · 两端同步」。切集需服务端重新解析线路、慢时可达十几秒，按钮转圈并提示「正在切到…」防止重复点击。
- **聊天与重连**：`watch_messages` 每书房保留最近 200 条；Socket `watch:hello`（回执后重新拉取历史消息、本端插入进房提示并广播 `watch:notice`）、`watch:chat`（250ms 限频、200 字截断）→ 广播 `watch:chat`。Socket 断线重连（非首次连接）后会自动重新 `watch:hello`，并重新拉取当前观看状态与历史消息，补齐离线期间对方的暂停/切集与发言。路由用 hash `#/watch`，从书房进入后点「书房」返回 `#/`。
- **限制**：片源来自第三方聚合站 kanju42.com，仅供自用学习；第三方 m3u8 线路的稳定性不由本站保证；观看页依赖浏览器允许跨域直连源站 CDN（源站已返回 `Access-Control-Allow-Origin: *`）。

### 登录态保持（记住我 / 密码管理器）

- **保持登录（默认勾选）**：登录 / 注册默认 `remember=true`，会话 30 天有效且下发持久 cookie（`HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`，生产 HTTPS 带 `Secure`）；服务端 `sessions.expires_at` 同步 30 天。响应体带 `remember` 回执。
- **仅本次会话**：登录页取消勾选后 `remember:false`，cookie 不写 `Max-Age`（关闭浏览器即失效），服务端会话最多保留 12 小时（`BRIEF_SESSION_HOURS`）。
- **滑动续期**：`requireUser` 校验通过后调用 `touchSession`：剩余有效期不足一半时把 `expires_at` 推后一个完整周期并重发同 token cookie（保持登录 → 再续 30 天持久 cookie；仅本次会话 → 仍为会话 cookie）。阈值判定保证每半个周期最多写一次库；活跃用户不会被动掉线，超过 30 天不来才需要重新登录。
- **过期与失效提示**：cookie 里的 token 已过期/不存在时返回 `401 { code: 'SESSION_EXPIRED', error: '登录状态已过期，请重新登录' }` 并清除该 cookie；从未登录返回 `code: 'NO_SESSION'`。前端登录页据此给出橙色提示条，而不是无声跳回登录页。
- **记住账号与密码**：登录页记住上次用户名（`localStorage.rt_last_user`）与「保持登录」勾选状态（`rt_remember`），打开时自动回填用户名并聚焦密码框；**不保存明文密码**，密码交由浏览器 / 系统密码管理器（输入框具备 `name="username" / name="password"` 与标准 `autocomplete="username" / current-password / new-password`，表单带 `method="post"` 与真实提交按钮），下次访问自动填充。
- 每次登录/注册顺手清理已过期会话行；协议仍为 httpOnly cookie，不把会话 token 放进 JS 可读存储。

### 数据模型（server/db.js）

users(含 avatar_color) / sessions(含 remember 列：1=保持登录 / 0=仅本次会话) / rooms(6 位邀请码，最多 2 人) / room_members / books / progress(user+book 唯一；含 finished_at、opened_at) / annotations
（type: highlight|underline|note|bookmark；cfi/page/text/note/color/tags/visibility=shared|private）。`ensureColumn` 负责旧库的轻量迁移（ADD COLUMN）。

私密笔记只在 REST 查询层对本人可见；共享内容通过 `annotations:refresh` 实时刷新到两人界面。

### 账号与隐私

- 用户名 + 密码，scrypt 加盐哈希，httpOnly Cookie 会话（30 天），不引入第三方登录。
- 书房邀请码 6 位，最多两人；无公开书库、无公开注册入口以外的曝光面。

## 线上部署（Altare App Hosting · Always Free）

- 线上地址：**https://readtogether.go.altare.global**（`/health` 返回 `{"ok":true,"service":"readtogether","db":"postgres","storage":"u3"}`）
- 短地址：**https://gongdu.go.altare.global**（同一应用的另一域名，在 Altare 控制台「应用 → readtogether → 网络 → 添加域名」添加；HTTPS 反代含 WebSocket，证书由平台自动签发）。每个应用最多 5 个域名，旧地址保留可用；如需自己的域名可点「添加自定义域名」，把域名 CNAME 到 `readtogether.go.altare.global`，平台自动签发证书。
- 代码仓库：https://github.com/wu741121460/readtogether （`main` 分支，公开）。推送到 `main` 后 Altare 自动部署。
- App Hosting：Node.js 22（Fastify），区域 Singapore；构建 `npm ci` → `npm run build` → `npm run start`；监听 `process.env.PORT` 与 `0.0.0.0`；健康检查 `/health`；规格 1 GiB 内存 / 125% CPU / 15 GiB 磁盘（免费额度内）。
- 数据：托管 Postgres（`DATABASE_URL`）+ U3 对象存储桶（`S3_ENDPOINT` / `S3_REGION` / `S3_BUCKET` / `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`）；书籍与封面存 U3，下载由后端代理并支持 Range（PDF 分段加载）。`COOKIE_SECURE=1`（HTTPS Cookie）。不开启 `DEMO_MODE`，演示快速登录在线上关闭。
- 双模：`server/db.js` 设置 `DATABASE_URL` 时走 Postgres，否则回退 `node:sqlite`；`server/storage.js` 设置 `S3_BUCKET` 时走 S3/U3，否则回退本地 `data/uploads`。本地开发与端到端测试无需任何云端配置；`DATABASE_URL` 中的 `sslmode` 由 `db.js` 归一为显式 TLS 配置（托管库为自签证书）。
- 注意：`server/index.js` 监听 0.0.0.0 且依赖 `process.env.PORT`；密钥仅存本地 `.deploy/altare.env`（不入库、不提交）。
- 管理后台：`npm run build` 会同时产出 `dist-admin/`（已被 `.gitignore` 忽略，由平台构建生成）；线上需设置 `ADMIN_BOOTSTRAP_USER` / `ADMIN_BOOTSTRAP_PASSWORD`（≥12 位）并在首次启动后立即保存日志或 `data/admin-bootstrap.txt` 中的初始密码；生产 HTTPS 环境设置 `COOKIE_SECURE=1`；`/admin/` 初始访问需自行控制传播范围（已带 `noindex` 与指纹资源缓存）。可选环境变量：`PASSWORD_ENC_KEY`（用户密码可逆密文主密钥，不设置则自动生成并存于数据库 `app_settings`）、`GEO_LOOKUP=0`（关闭 IP 归属地外网查询）。线上经 Cloudflare 访问时，真实客户端 IP 取自 `cf-connecting-ip`；若更换代理/CDN 请确认 `server/ip.js` 的优先级仍能取到真实 IP。

## 后续版本（预留扩展口）

- 读书统计 / 连续天数、全文搜索、查词翻译、PWA 离线缓存。
- 一起玩游戏：娱乐天地页已留入口与占位卡；后续复用同一 Socket.IO 房间，加 `game:*` 事件即可。
- 一起看视频（已上线基础版 + 选集/线路/线路测速与排序/卡顿看护/全屏弹幕修复）：可继续加 追剧收藏 / 播放列表 / 弹幕样式与屏蔽词 / 选集预取；爱奇艺/腾讯/B站等受 DRM 与跨域限制，网页端不可行。
