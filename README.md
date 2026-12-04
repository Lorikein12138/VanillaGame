# VanillaGame

VanillaGame 是一个可自托管的浏览器桌游平台，提供大厅、自动游客会话、邮箱账号、战绩可见性设置和管理后台。启用游戏后，玩家可创建公开或私密房间、用邀请码入座，或通过匹配补入公开房间。房间阶段覆盖准备、开局与座位锁定，游戏模块定义回合和赛果。多人对局实时进行，支持 AI 的游戏可在玩家断线时由 AI 暂代。完赛时在原牌桌查看结果，并按对局状态返回候场或大厅。

## 游戏目录

新部署的游戏默认停用。管理员在 `/console` 启用《再探一步》后，玩家从主页选择游戏，再进入独立大厅建房、匹配或使用邀请码。快速匹配找不到可加入的公开房时，可取消或打开建房表单。建房表单预填「再探一步 #XXXX」，可在提交前改名。

游戏大厅为 `/{游戏路径名}/lobby`，房间为 `/{游戏路径名}/room/{房间号}`，开局后的对局为 `/{游戏路径名}/game/{房间号}`。再探一步的公开路径名为 `one-more-step`，旧的 `/risk-300/…` 链接仍可使用。公开邀请直接分享房间地址，私密邀请在房间地址后附加 6 位邀请码。房间号和邀请码由大写英文字母和数字组成。对局列表、战绩、账户和后台入口分别为 `/matches`、`/results`、`/account` 和 `/console`。

### 再探一步

- 新开房间使用 v2，支持 2–4 人。容量为五到八席的 v1 房间可通过原链接、私密邀请或个人对局继续访问。容量为两到四席的旧公开房也可以从大厅发现和匹配。一副牌共 94 张，数字 1–12 各有与点数相同的张数，炸弹、冰冻、结算和保护各 4 张。手牌公开。首轮随机决定起手位，之后每轮顺时针轮换，重新洗整副牌。
- 每轮首圈各抽一张，之后依次抽牌或结算。撞到已有点数时弃掉本轮手牌，得 0 分。每次结算立即入账，累计先到 300 分的玩家获胜。抽空牌堆后先处理最后一张牌，再从最后抽牌者起顺时针强制结算。
- 炸弹清空目标的手牌，冰冻跳过目标的下一次自由行动，结算卡立即结算目标。保护自动抵消一次撞点。结算时仍保有保护，就额外计一次手中最高点数。主动结算时，最长的连续数字段从三张起按张数加分。
- 抽牌或结算，以及特殊牌选目标，各有独立的 30 秒时限。房主可以在等候房添加或移除 AI。一名真人加一名 AI 即可开局。AI 座位每次决策等待随机的 1–3 秒。真人断线时由 AI 接管原座，重连后玩家继续操作。
- AI 根据公开手牌、翻牌次数和各席分数选择动作。两到四席时评估再抽一次可增加的结算分，五到八席时使用原有的抽牌和结算阈值。明确可判定胜负的残局可覆盖常规策略。对局中的真人超时继续按原规则处理。
- 翻牌区显示最后翻牌的玩家。全桌可看见抽牌、撞点出局和特殊牌效果，站内通知会各自显示三秒，同屏最多三条。

## 本机启动

需要 Docker Engine 和 Docker Compose。直接运行即可查看大厅和游客会话。

```sh
docker compose up -d --build --wait
```

打开 [主页](http://localhost:3000)。检查 [应用和数据库健康状态](http://localhost:3000/api/health) 与 [游戏目录](http://localhost:3000/api/games)。应用和 PostgreSQL 分别绑定本机端口 `3000` 和 `54329`。`docker compose down` 停止服务并保留数据库卷。

需要管理后台时，复制 `.env.example` 到 `.env`，填写 `ADMIN_EMAIL` 和至少 12 个字符的 `ADMIN_PASSWORD`，再启动服务。应用首次引导时建立管理员账号。已有管理员后，修改这两个变量不会重设管理员密码。打开 [管理后台](http://localhost:3000/console)，在 `/console/login` 使用后台账号登录。玩家登录入口为 `/login`。后台与玩家分别保留各自的账号、密码和会话，同一邮箱可用于两边。升级旧版本后，管理员用原密码重新登录后台。

## 部署与邮件

- 设置 `PUBLIC_URL` 为实际 HTTPS 站点源，并让 HTTPS 反向代理转发到应用端口。`PUBLIC_URL` 用于邮箱链接和写请求的来源验证。若改本机应用端口，同时修改 `APP_PORT` 和 `PUBLIC_URL`。服务默认使用直接连接的客户端 IP 限流，经过受信代理时可设置 `TRUST_PROXY_HOPS` 为实际代理跳数。
- 房间使用同源 SSE 接收成员和开局状态。反向代理需要保留长连接并关闭该流的响应缓冲。管理员可在「管理后台 → 游戏模块」启用或停用已注册的游戏。
- 房主在等待阶段退出时由其他真人接任。《再探一步》对局中房主主动退出且仍有真人留局时，AI 接管原席，对局继续。留局玩家完赛后返回大厅。所有真人主动退出时取消对局并关闭房间，取消的对局不计入战绩。房主留到正常完赛时，玩家仍可回原房间再次开局。
- 将 `POSTGRES_PASSWORD` 换成随机的 URI 安全字符串，在首次创建生产数据库卷前设置。可用 `node -p "require('node:crypto').randomBytes(32).toString('hex')"` 生成密码。数据库卷需要独立备份。
- 若 SMTP 需要密码，用上一条命令再生成独立的 64 位十六进制密钥，配置为 `SETTINGS_ENCRYPTION_KEY`。备份该密钥以便恢复 SMTP 设置。应用用它加密保存 SMTP 密码。
- 在「管理后台 → 邮件服务」填入主机、端口、发件邮箱和服务商提供的凭证，选择 STARTTLS 或隐式 TLS。保存配置后可向当前管理员邮箱发送测试邮件。密码留空会保留原密码，清除时勾选「清除已保存的密码」。
- 注册邮件 24 小时内有效，验证时需要填写注册密码。使用原游客浏览器打开链接可以升级现有游客身份。在其他设备打开链接可完成独立注册。注册账号可登录其他设备，且可随时更改战绩可见性。密码重设链接 30 分钟内有效，成功后会撤销该账号的所有已有会话。

## 开发与验收

使用 Node.js 24 LTS。先运行 `docker compose up -d --wait db`。复制 `.env.example` 到 `.env`，将 `PUBLIC_URL` 设为 `http://127.0.0.1:5173`，并按数据库端口更新 `DATABASE_URL`。运行 `npm ci` 和 `npm run dev` 后访问 [开发环境主页](http://127.0.0.1:5173)。

游戏模块可在 `defineGame` 的 `rules.options` 声明布尔、枚举和带上下限的整数选项。房间按创建时的游戏版本读取选项定义与默认值，开局时 `setup({ options })` 收到房主已保存的值。模块把对局所需的玩法写入 `state`，实时重连时继续读取这份状态。调整选项定义、默认值或用途时发布新版本。

需要计时和 AI 时，模块可提供 `automation.decision` 和 `automation.choose`。前者声明当前行动席及其时限，后者根据该席的可见状态决定自动行动。自动策略可分别处理房内 AI、掉线接管和在线超时。平台沿用同一套座位、房间修订和命令校验来提交自动行动。

卡牌模块可在 `viewerState` 返回 `cardPlay: { hand: [...] }`。只填写当前席位能看到的牌，每张牌提供稳定的 `id` 和牌面 `label`。默认牌桌通过 `actionId` 将一张牌关联到同一快照的动作，支持拖放、点按和键盘出牌。自定义牌桌可导入 `src/web/card-play.tsx` 的 `CardPlay`，传入手牌、当前动作、房间修订、提交函数和忙状态，并用 `targets` 声明落点、用 `renderCard` 渲染统一的手牌和拖动预览。每张牌可用 `targetActions: [{ targetId, actionId }]` 将合法落点分别关联到独立动作，其余动作通过 `CardActions` 显示为普通按钮。模块在 `applyMove` 中校验座位、牌和落点并更新对局。

```sh
npm run lint
npm run typecheck
npm test
npm run build
```

- `npm run test:integration` 需要显式设置 `TEST_DATABASE_URL` 指向独立测试数据库。用例为每次运行创建并清理随机测试 schema，覆盖会话、邮箱流程、房间权限、并发占座、私有手牌投影、玩法校验和规则版本冲突、旧房间迁移、游戏停用、实时退出、重复开局和赛果。
- 浏览器测试使用单独保留的 Compose 项目。启动时设置供测试登录的 `ADMIN_EMAIL` 和 `ADMIN_PASSWORD`。运行 `npm run build` 和 `npx playwright install chromium`，设置 `BROWSER_BASE_URL`、`BROWSER_ADMIN_EMAIL`、`BROWSER_ADMIN_PASSWORD` 和 `TEST_DATABASE_URL`，再运行 `npm run test:browser`。房间用例在随机测试 schema 中启动临时应用实例并注册专用测试模块。Windows 可用 `PLAYWRIGHT_CHANNEL=msedge` 选用已安装的 Edge。
- 调用写 API 时需提供与 `PUBLIC_URL` 一致的 `Origin` 和 `Content-Type: application/json`。

## 持续集成

目标为 `master` 和 `feat/**` 的 Pull Request 运行七项独立检查；推送到 `master` 时运行六项（PR Conventions 仅由 PR 事件触发）。合并到 `master` 需要通过全部必需检查。

| 检查 | 触发与验证内容 |
| --- | --- |
| `Repository Policy / Repository Checks` | PR 与 `master` push：Git 差异、合并冲突标记和本地协作文件 |
| `Repository Policy / PR Conventions` | PR：分支名、PR 标题和逐条提交格式 |
| `CI / Static Checks` | PR 与 `master` push：Lint、TypeScript 类型检查和应用构建 |
| `CI / Unit Tests` | PR 与 `master` push：单元测试 |
| `CI / PostgreSQL Integration Tests` | PR 与 `master` push：独立 PostgreSQL 上的 API、状态与并发集成测试 |
| `CI / Browser Tests` | PR 与 `master` push：独立 PostgreSQL 与实际应用上的桌面和移动端交互 |
| `CI / Docker Smoke Test` | PR 与 `master` push：Compose 构建和健康检查、平台深链、单人 AI 开局、重启后恢复会话与对局 |

分支使用 `类型/小写描述`，PR 和提交标题使用 `类型(范围): 中文描述`，提交只写标题。新增可构建、可运行或可部署的功能时，在同一个 PR 更新对应 CI 检查。

除首次初始化提交外，`master` 上的提交须有 GitHub Verified 签名，并以各自的原 SHA 通过主分支 CI。合并后须核对生成的主分支提交签名及该 SHA 的独立 CI 结果。
