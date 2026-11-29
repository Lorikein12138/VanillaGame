# VanillaGame

VanillaGame 是一个可自托管的浏览器桌游平台，提供大厅、游客会话、邮箱账号、战绩可见性设置和管理后台。启用游戏后，玩家可创建公开或私密房间、用邀请码入座，或通过匹配补入公开房间。房间阶段覆盖准备、开局与座位锁定，游戏模块定义回合和赛果。支持跨时间续局的模块允许原房主暂停并保存对局，从「账户 → 待续对局」重开，向原玩家分发本轮邀请。原房主可先继续，缺席玩家仍可用本轮邀请和原身份回到原座。

## 游戏目录

《纸路双线》支持 2–6 人。新部署中游戏默认停用，管理员登录后在「管理后台 → 游戏模块」启用，随后玩家可从大厅创建房间或快速匹配。

- 新对局使用 60 张牌，每人起手 5 张。数字牌可跟同色或同数字。封路和连行只能跟同色。特殊牌在路顶时，常规接牌须跟同色。
- **封路**锁住该路线，直到下一位玩家的回合结束。**改道**可打到任一未封锁路线，并以自身颜色为该路线设定新的接牌颜色。
- **连行**让你在另一路再出一张合法牌，也可主动结束连行。另一路被封锁或手中没有可接的牌时自动结束回合。每回合最多连行一次。
- 可将牌拖到合法路线，也可点按或用键盘操作。只有一条合法路线时直接出牌，两条都合法时选择其中一条。
- 无牌可出时摸一张并结束回合。摸牌堆耗尽后洗回已覆盖的牌，两路当前的顶牌留在桌面。仍无牌可摸时跳过。
- 最先出完手牌获胜。全桌都无法出牌或摸牌时，手牌最少者获胜，并列最少者打平。房主可暂停，恢复时从原回合继续。

## 本机启动

需要 Docker Engine 和 Docker Compose。直接运行即可查看大厅和游客会话。

```sh
docker compose up -d --build --wait
```

打开 [游戏大厅](http://localhost:3000)。检查 [应用和数据库健康状态](http://localhost:3000/api/health) 与 [游戏目录](http://localhost:3000/api/games)。应用和 PostgreSQL 分别绑定本机端口 `3000` 和 `54329`。`docker compose down` 停止服务并保留数据库卷。

需要管理后台时，复制 `.env.example` 到 `.env`，填写 `ADMIN_EMAIL` 和至少 12 个字符的 `ADMIN_PASSWORD`，再启动服务。应用首次引导时建立一个已验证的管理员账号。已有管理员后，修改这两个变量不会重设管理员密码。登录后从「账户」进入「管理后台」。

## 部署与邮件

- 设置 `PUBLIC_URL` 为实际 HTTPS 站点源，并让 HTTPS 反向代理转发到应用端口。`PUBLIC_URL` 用于邮箱链接和写请求的来源验证。若改本机应用端口，同时修改 `APP_PORT` 和 `PUBLIC_URL`。服务默认使用直接连接的客户端 IP 限流，经过受信代理时可设置 `TRUST_PROXY_HOPS` 为实际代理跳数。
- 房间使用同源 SSE 接收成员和开局状态。反向代理需要保留长连接并关闭该流的响应缓冲。管理员可在「管理后台 → 游戏模块」启用或停用已注册的游戏。
- 暂停对局默认保留 168 小时。管理员可把保留期限设为 1–720 小时，调整适用于随后暂停的对局。到期后服务会清除暂停的房间和对局记录，无赛果入账。
- 将 `POSTGRES_PASSWORD` 换成随机的 URI 安全字符串，在首次创建生产数据库卷前设置。可用 `node -p "require('node:crypto').randomBytes(32).toString('hex')"` 生成密码。数据库卷需要独立备份。
- 若 SMTP 需要密码，用上一条命令再生成独立的 64 位十六进制密钥，配置为 `SETTINGS_ENCRYPTION_KEY`。备份该密钥以便恢复 SMTP 设置。应用用它加密保存 SMTP 密码。
- 在「管理后台 → 邮件服务」填入主机、端口、发件邮箱和服务商提供的凭证，选择 STARTTLS 或隐式 TLS。保存配置后可向当前管理员邮箱发送测试邮件。密码留空会保留原密码，清除时勾选「清除已保存的密码」。
- 注册邮件 24 小时内有效，验证时需要填写注册密码。使用原游客浏览器打开链接可以升级现有游客身份。在其他设备打开链接可完成独立注册。注册账号可登录其他设备，且可随时更改战绩可见性。密码重设链接 30 分钟内有效，成功后会撤销该账号的所有已有会话。

## 开发与验收

使用 Node.js 24 LTS。先运行 `docker compose up -d --wait db`。复制 `.env.example` 到 `.env`，将 `PUBLIC_URL` 设为 `http://127.0.0.1:5173`，并按数据库端口更新 `DATABASE_URL`。运行 `npm ci` 和 `npm run dev` 后访问 [开发大厅](http://127.0.0.1:5173)。

游戏模块可在 `defineGame` 的 `rules.options` 声明布尔、枚举和带上下限的整数选项。房间按创建时的游戏版本读取选项定义与默认值，开局时 `setup({ options })` 收到房主已保存的值。模块把续局所需的玩法写入 `state`，恢复对局时继续读取这份状态。调整选项定义、默认值或用途时发布新版本。

卡牌模块可在 `viewerState` 返回 `cardPlay: { hand: [...] }`。只填写当前席位能看到的牌，每张牌提供稳定的 `id` 和牌面 `label`。默认牌桌通过 `actionId` 将一张牌关联到同一快照的动作，支持拖放、点按和键盘出牌。自定义牌桌可导入 `src/web/card-play.tsx` 的 `CardPlay`，传入手牌、当前动作、房间修订、提交函数和忙状态，并用 `targets` 声明落点、用 `renderCard` 渲染统一的手牌和拖动预览。每张牌可用 `targetActions: [{ targetId, actionId }]` 将合法落点分别关联到独立动作，其余动作通过 `CardActions` 显示为普通按钮。模块在 `applyMove` 中校验座位、牌和落点并更新对局。

```sh
npm run lint
npm run typecheck
npm test
npm run build
```

- `npm run test:integration` 需要显式设置 `TEST_DATABASE_URL` 指向独立测试数据库。用例为每次运行创建并清理随机测试 schema，覆盖会话、邮箱流程、房间权限、并发占座、私有手牌投影、玩法校验和规则版本冲突、旧房间迁移、游戏停用、暂停续局和赛果。
- 浏览器测试使用单独保留的 Compose 项目。启动时设置供测试登录的 `ADMIN_EMAIL` 和 `ADMIN_PASSWORD`。运行 `npm run build` 和 `npx playwright install chromium`，设置 `BROWSER_BASE_URL`、`BROWSER_ADMIN_EMAIL`、`BROWSER_ADMIN_PASSWORD` 和 `TEST_DATABASE_URL`，再运行 `npm run test:browser`。房间用例在随机测试 schema 中启动临时应用实例，覆盖测试模块和生产注册的《纸路双线》。Windows 可用 `PLAYWRIGHT_CHANNEL=msedge` 选用已安装的 Edge。
- 调用写 API 时需提供与 `PUBLIC_URL` 一致的 `Origin` 和 `Content-Type: application/json`。

## 持续集成

目标为 `master` 和 `feat/**` 的 Pull Request 按以下独立作业运行检查。合并到 `master` 需要通过全部作业。

| 作业 | 验证内容 |
| --- | --- |
| `repository` | Git 差异、合并冲突标记和本地协作文件 |
| `pr-conventions` | 分支名、PR 标题和逐条提交格式 |
| `static-checks` | Lint、TypeScript 类型检查和应用构建 |
| `unit-tests` | 单元测试 |
| `integration-tests` | 独立 PostgreSQL 上的 API、状态与并发集成测试 |
| `browser-tests` | 独立 PostgreSQL 与实际应用上的桌面和移动端交互 |
| `docker-smoke` | Compose 构建和健康检查、启用《纸路双线》并开局、重启后恢复会话和对局 |

分支使用 `类型/小写描述`，PR 和提交标题使用 `类型(范围): 中文描述`，提交只写标题。新增可构建、可运行或可部署的功能时，在同一个 PR 更新对应 CI 检查。

除首次初始化提交外，`master` 上的提交须有 GitHub Verified 签名，并以各自的原 SHA 通过主分支 CI。合并后须核对生成的主分支提交签名及该 SHA 的独立 CI 结果。
