> **项目定位**：面向编辑部的全生命周期自动化协作与排印工作台（Monorepo，服务器直跑 + `systemd` 托管模式）。

## 1. 架构文档索引（按需查阅 `./docs`）

在编写具体模块前，请先阅读 `./docs/` 下的对应权威设计文档，严禁凭空捏造表结构或存储路径。

## 2. 技术栈与核心红线

* **前端 (`apps/web`)**：React 19 + TypeScript (Strict) + Vite + Tailwind CSS v4 + Shadcn UI（TanStack Query + Zustand）。
  * **严禁手动修改** `src/api/` 下的类型文件，每次后端接口变更后必须执行 `pnpm gen-api` 自动同步。
  * **生产级构建闭环**：不常驻运行 `vite dev`；每完成一个独立功能模块（Part），**必须执行 `pnpm build`** 校验类型并生成 `dist/` 静态产物供 Caddy 直接托管。
* **后端 (`apps/api`)**：FastAPI (Python 3.12+) + Pydantic V2 + SQLAlchemy 2.0 (Async) + Alembic + Celery 5 + Redis 7。
  * 路由层 (`api/v1/`) 保持极简，核心逻辑下沉至 `services/`；异步任务按队列（`queue_default` / `queue_preflight` / `queue_assembly`）隔离。

## 3. 服务部署、保活与自动化交付铁律

* **基础底座**：`docker compose up -d`（仅运行 PostgreSQL 16 + Redis 7 + MinIO，数据卷严禁混入代码目录）。
* **后端与 Worker 保活 (`systemd`)**：
  * 后端 API (`sophora-api.service`) 与 Celery (`sophora-worker.service`) 均由 `systemd` 托管保活（配置 `Restart=always`）。
  * 修改后端代码或数据库迁移（`uv run alembic upgrade head`）后，**必须执行** `sudo systemctl restart sophora-api sophora-worker` 使变更生效（防止 Celery 残留旧内存代码）。
* **Web 网关与静态托管 (`Caddy`)**：
  * Caddy 配置文件 `/etc/caddy/Caddyfile`，自动处理 HTTPS，将 `/` 指向 `apps/web/dist` 静态文件，将 `/api/*` 与 `/openapi.json` 反向代理至用户指定的网站。 `Caddyfile` 需同时为 MinIO 配置 HTTPS 反向代理至用户指定的网站。
* **端到端全自动交付闭环（CRITICAL）**：
  * **一次全干完（No Half-Measures）**：接到开发任务后，必须从后端 API、数据库迁移到前端 UI 与联调**一气呵成全量实现**，禁止在完成一半时中途停顿向用户索要“是否继续”的确认；遇到报错自行排查修复直至全链路跑通。
  * **标准验收与自动 Commit 流水线**：每次完成一个任务/模块后，必须按序自动执行以下全部动作后方可汇报完成：
    1. `cd apps/web && pnpm gen-api && pnpm build`（确保零 TS 错误且 `dist/` 静态包已更新）
    2. `sudo systemctl restart sophora-api sophora-worker`（确保后端与队列加载最新代码）
    3. 检查 `sophora-api`、`sophora-worker`、`caddy` 状态均为 `active (running)`
    4. 执行 `git add -A && git commit -m "<type>(<scope>): <清晰简洁的中文变更摘要>"` 自动提交干净代码（严禁将 `.env` 或临时测试垃圾文件纳入提交）。