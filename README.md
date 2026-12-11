# 槐序 · Sophora Press

> **编辑部全生命周期自动化协作与排印工作台**

**槐序（Sophora Press）** 取意“槐花初开、四时有序”。它是一套专为独立刊物与杂志编辑部打造的轻量级协作中枢，打通从**全局电子落版图、公共视觉母版库、上游文稿三审、素材定稿打包**，到**版面交付、全沙箱自动化印前体检、坐标批注销项闭环与双端无损合刊导出**的完整工作流。

## ✨ 核心特性

* **全局电子落版图墙（Digital Flatplan）**：还原实体编辑部落版墙，外封（`C1~C4`）独立置顶，内芯按对页（Spread）平铺实时高清缩略图与状态灯，支持拖拽调序并自动重算全刊页码。

* **四类专业印刷坑位模型**：原生区分**外封（独立书脊宽幅校验）**、**前置功能页（扉页/版权页占页不印码）**、**目录页（全自动渲染 / 美编占位符回填双模式）**与**正文栏目**，严格贴合真实印厂工艺。

* **全沙箱可编程体检引擎**：系统纯净轻量、不内嵌大模型 API；所有文稿与 PDF 版面检查均运行在无网、AST 静态白名单过滤的 Python 隔离沙箱中。内置官方预置脚本（含出血尺寸、CMYK/DPI、字体嵌入及“防跨图跳读”检测），支持一键克隆修改与复制外部 LLM 编写提示词。

* **在线看样与批注销项闭环**：基于 `PDF.js + Konva` 实现网页端高精看样，沙箱报错坐标自动画框高亮；支持校对人员坐标批注（`Open → Fixed → Verified` 状态机）与新旧版本半透明叠图对比（Diff Overlay）。

* **双轨无损成刊输出**：基于 `pikepdf` 无损保留 CMYK 与出血框，一键拆分导出**印刷厂标准包**（独立跨页外封 + 含出血内芯）与**电子传阅一体化压缩版**（含全刊书签）。

## 🛠️ 技术栈架构

* **前端 (`apps/web`)**：React 19 + TypeScript + Vite + Tailwind CSS v4 + Shadcn UI（TanStack Query / Zustand / PDF.js / Konva / Monaco Editor / dnd-kit）

* **后端 (`apps/api`)**：FastAPI (Python 3.12+) + Pydantic V2 + SQLAlchemy 2.0 (Async) + Alembic + Celery 5

* **印前与解析引擎**：PyMuPDF (`fitz`) + pikepdf + WeasyPrint + ReportLab + Ghostscript + python-docx

* **数据与存储底座**：PostgreSQL 16 + Redis 7 + MinIO（三层生命周期防爆盘桶策略）

* **生产托管与网关**：`systemd` 进程保活 + Caddy 反向代理与静态托管

## 📂 仓库结构与文档索引

```
sophora-press/
├── apps/
│   ├── web/                 # React 19 前端应用
│   └── api/                 # FastAPI 后端与 Celery 异步任务引擎
├── packages/
│   ├── sandbox-presets/     # 官方只读预置 Python 校验脚本库
│   └── indesign-worker/     # 可选 Windows 辅助节点与 ExtendScript (.jsx)
├── docs/                    # 架构与研发设计文档
├── docker/                  # 沙箱隔离镜像定义
├── docker-compose.yml       # PostgreSQL / Redis / MinIO 基础设施编排
├── Caddyfile                # Caddy 网关与静态托管配置
├── AGENTS.md                # AI 编程助手协作与自动化交付规范
└── README.md

```

* 📖 **编辑部业务全景蓝图**：[`docs/editorial_workbench_architecture.md`](./docs/editorial_workbench_architecture.md)

* ⚙️ **技术栈与数据库设计**：[`docs/editorial_workbench_tech_spec.md`](./docs/editorial_workbench_tech_spec.md)

* 🗂️ **工程目录与对象存储规范**：[`docs/sophora_repo_and_storage_spec.md`](./docs/sophora_repo_and_storage_spec.md)

## 🚀 快速启动与服务器部署

### 1. 启动基础设施底座

配置 `.env` 环境变量后，拉起 PostgreSQL 16、Redis 7、MinIO 并构建无网沙箱基础镜像：

```
cp .env.example .env
docker compose up -d

```

### 2. 初始化后端环境与数据库

```
cd apps/api
uv sync
uv run alembic upgrade head

```

### 3. 构建前端静态产物

```
cd apps/web
pnpm install
pnpm gen-api    # 从后端 OpenAPI 同步最新 TS 类型
pnpm build      # 生成 dist/ 静态包供 Caddy 托管

```

### 4. 服务保活与网关托管（`systemd` + `Caddy`）

生产/内部服务器运行由 `systemd` 托管后端 API 与 Celery Worker，由 Caddy 统一提供 HTTPS 接入与前端静态文件托管：

```
# 重载并检查核心服务状态
sudo systemctl restart sophora-api sophora-worker caddy
sudo systemctl status sophora-api sophora-worker caddy

```

## 📄 开源协议

MIT License