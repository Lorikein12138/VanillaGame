# VanillaGame

VanillaGame 是一个可自托管的浏览器桌游平台。目前提供大厅、游戏目录、游客会话、邮箱账号、战绩可见性设置和管理后台。生产游戏目录初始为空，接入游戏模块后逐步开放房间和对局。

## 本机启动

需要 Docker Engine 和 Docker Compose。直接运行即可查看大厅和游客会话。

```sh
docker compose up -d --build --wait
```

打开 [游戏大厅](http://localhost:3000)。检查 [应用和数据库健康状态](http://localhost:3000/api/health) 与 [游戏目录](http://localhost:3000/api/games)。应用和 PostgreSQL 分别绑定本机端口 `3000` 和 `54329`。`docker compose down` 停止服务并保留数据库卷。

需要管理后台时，复制 `.env.example` 到 `.env`，填写 `ADMIN_EMAIL` 和至少 12 个字符的 `ADMIN_PASSWORD`，再启动服务。应用首次引导时建立一个已验证的管理员账号。已有管理员后，修改这两个变量不会重设管理员密码。登录后从「账户」进入「管理后台」。

## 部署与邮件

- 设置 `PUBLIC_URL` 为实际 HTTPS 站点源，并让 HTTPS 反向代理转发到应用端口。`PUBLIC_URL` 用于邮箱链接和写请求的来源验证。若改本机应用端口，同时修改 `APP_PORT` 和 `PUBLIC_URL`。服务默认使用直接连接的客户端 IP 限流，经过受信代理时可设置 `TRUST_PROXY_HOPS` 为实际代理跳数。
- 将 `POSTGRES_PASSWORD` 换成随机的 URI 安全字符串，在首次创建生产数据库卷前设置。可用 `node -p "require('node:crypto').randomBytes(32).toString('hex')"` 生成密码。数据库卷需要独立备份。
- 若 SMTP 需要密码，用上一条命令再生成独立的 64 位十六进制密钥，配置为 `SETTINGS_ENCRYPTION_KEY`。备份该密钥以便恢复 SMTP 设置。应用用它加密保存 SMTP 密码。
- 在「管理后台 → 邮件服务」填入主机、端口、发件邮箱和服务商提供的凭证，选择 STARTTLS 或隐式 TLS。保存配置后可向当前管理员邮箱发送测试邮件。密码留空会保留原密码，清除时勾选「清除已保存的密码」。
- 注册邮件 24 小时内有效，验证时需要填写注册密码。使用原游客浏览器打开链接可以升级现有游客身份。在其他设备打开链接可完成独立注册。注册账号可登录其他设备，且可随时更改战绩可见性。密码重设链接 30 分钟内有效，成功后会撤销该账号的所有已有会话。

## 开发与验收

使用 Node.js 24 LTS。先运行 `docker compose up -d --wait db`。复制 `.env.example` 到 `.env`，将 `PUBLIC_URL` 设为 `http://127.0.0.1:5173`，并按数据库端口更新 `DATABASE_URL`。运行 `npm ci` 和 `npm run dev` 后访问 [开发大厅](http://127.0.0.1:5173)。

```sh
npm run lint
npm run typecheck
npm test
npm run build
```

- `npm run test:integration` 需要显式设置 `TEST_DATABASE_URL` 指向独立测试数据库。用例为每次运行创建并清理随机测试 schema，并通过测试邮件传输验证邮件链接、过期、重复使用和密码重置。
- 浏览器测试使用单独保留的 Compose 项目。启动时设置供测试登录的 `ADMIN_EMAIL` 和 `ADMIN_PASSWORD`。运行 `npx playwright install chromium`，设置 `BROWSER_BASE_URL`、`BROWSER_ADMIN_EMAIL` 和 `BROWSER_ADMIN_PASSWORD`，再运行 `npm run test:browser`。Windows 可用 `PLAYWRIGHT_CHANNEL=msedge` 选用已安装的 Edge。
- 调用写 API 时需提供与 `PUBLIC_URL` 一致的 `Origin` 和 `Content-Type: application/json`。

## 持续集成

提交到 `master` 的 Pull Request 需要通过 `repository` 和 `pr-conventions`。`repository` 检查 Git 差异及本地协作文件、代码 lint、类型、构建、单元及 PostgreSQL 集成测试、Docker Compose 启动与会话恢复，以及桌面和移动端交互。`pr-conventions` 校验分支、PR 标题和每个提交的格式。

分支使用 `类型/小写描述`，PR 和提交标题使用 `类型(范围): 中文描述`，提交只写标题。新增可构建、可运行或可部署的功能时，在同一个 PR 更新对应 CI 检查。
