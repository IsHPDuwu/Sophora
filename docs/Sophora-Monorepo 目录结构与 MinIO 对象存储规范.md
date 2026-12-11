# 槐序（Sophora Press）— Monorepo 目录结构与 MinIO 对象存储规范

## 1. Monorepo 项目仓库目录结构（轻量化极简版）

采用前后端分离 + 共享预置脚本包的单仓结构，去除多余的构建封装层，日常开发直接使用 `docker compose`、`uv` 和 `pnpm` 原生指令管理。

```text
sophora-press/
├── .github/                      # CI 自动化检查（OpenAPI 类型同步、Ruff/ESLint 校验）
├── docker/                       # 各服务 Dockerfile 与容器环境定义
│   ├── api.Dockerfile            # FastAPI + Celery 镜像（预装 Poppler、Ghostscript、WeasyPrint 依赖）
│   ├── web.Dockerfile            # React 静态产物构建 + Caddy 托管镜像
│   └── sandbox.Dockerfile        # 极简无网 Python 3.12 规则沙箱镜像
│
├── apps/
│   ├── web/                      # 前端工程 (React 19 + TypeScript + Vite + Tailwind CSS v4)
│   │   ├── src/
│   │   │   ├── api/              # 通过 pnpm gen-api 从后端 OpenAPI 自动生成的 TS 类型与客户端
│   │   │   ├── components/       # 通用基础 UI 组件 (Shadcn UI)
│   │   │   ├── features/
│   │   │   │   ├── dashboard/    # 全刊指挥大盘 & 电子落版图墙 (Digital Flatplan)
│   │   │   │   ├── submissions/  # 上游投稿池、文稿审校与版本差异对比台
│   │   │   │   ├── viewer/       # PDF.js + Konva 坐标看样、沙箱红框高亮 & 新旧版本叠图对比
│   │   │   │   ├── preflight/    # Monaco 规则脚本编辑器 & 一键复制 LLM 提示词工具栏
│   │   │   │   ├── assembly/     # 拼版导出工坊 & 印刷/电子双端成品下载
│   │   │   │   └── assets-hub/   # 公共 InDesign 母版、字体包与视觉资产库
│   │   │   ├── stores/           # Zustand 本地交互状态管理
│   │   │   └── main.tsx
│   │   ├── package.json          # 内置 dev / build / gen-api 等常用脚本
│   │   └── vite.config.ts
│   │
│   └── api/                      # 后端工程 (FastAPI + SQLAlchemy 2.0 Async + Celery)
│       ├── alembic/              # 数据库表结构版本迁移脚本
│       ├── app/
│       │   ├── api/v1/           # RESTful 路由层 (auth, issues, slots, submissions, preflight, exports)
│       │   ├── core/             # 全局配置、JWT 鉴权、MinIO S3 签名客户端、AST 静态安全扫描器
│       │   ├── models/           # SQLAlchemy 2.0 异步 ORM 模型（12 张核心表）
│       │   ├── schemas/          # Pydantic V2 请求/响应及沙箱输入输出契约模型
│       │   ├── services/         # 核心业务引擎（PyMuPDF 几何提取、Docker 沙箱调度、pikepdf 无损合刊、目录渲染）
│       │   └── workers/          # Celery 异步任务定义（按 queue_default / queue_preflight / queue_assembly 隔离）
│       ├── pyproject.toml        # uv 依赖与项目配置
│       └── main.py               # FastAPI 启动入口
│
├── packages/
│   ├── sandbox-presets/          # 官方只读预置 Python 校验脚本库（系统启动时自动同步写入数据库）
│   │   ├── preset_geometry_bleed.py
│   │   ├── preset_cover_spread_check.py
│   │   ├── preset_fonts_safety.py
│   │   ├── preset_image_cmyk_dpi.py
│   │   ├── preset_page_integrity.py
│   │   ├── preset_anti_cross_image_read.py
│   │   └── preset_doc_submission_basic.py
│   │
│   └── indesign-worker/          # 可选 Windows 11 辅助节点转换进程 & ExtendScript (.jsx) 静默导出脚本
│
├── docker-compose.yml            # 全栈容器编排文件（PostgreSQL 16 + Redis 7 + MinIO + API + Workers）
└── .env.example                  # 环境变量配置模板
```

### 日常开发常用原生指令速查
* **启动全套基础环境**：`docker compose up -d`
* **执行数据库表结构迁移**：`cd apps/api && uv run alembic upgrade head`
* **同步前端 OpenAPI TypeScript 类型**：`cd apps/web && pnpm gen-api`

---

## 2. MinIO 三层生命周期对象存储路径规范

针对编辑部频繁迭代大体积 `.indd` 源包和高清印刷 PDF 的特点，在 MinIO 中划分为 **3 个独立存储桶（Buckets）**，配合对象生命周期管理（ILM）策略实现冷热分离与自动防爆盘：

### 2.1 `sophora-archive`（永久冷归档桶 —— 无自动过期）
存放所有必须永久留存的定稿资产、过审源包与最终成刊出版物（读写权限严格受控，通过后端签发临时 Presigned URL 下载）：

* **公共母版与字体资产库**：
  `assets/{category}/{asset_id}/{version_tag}_{filename}`
  *(示例：`assets/indesign_template/8f14e45f/v1.0_2026_inner_grid.idml`)*
* **文稿定稿不可篡改《排版素材包》**：
  `packages/{issue_code}/{submission_id}/locked_bundle.zip`
  *(示例：`packages/VOL.12/a1b2c3d4/locked_bundle.zip`)*
* **坑位最终签发（Approved）版面源包**：
  `approved-sources/{issue_code}/{slot_id}/v{version}_{filename}`
  *(示例：`approved-sources/VOL.12/slot_08/v3_article_final.indd.zip`)*
* **整刊合成导出成品包**：
  * 跨页外封印刷级 PDF：`exports/{issue_code}/{export_id}/00_Cover_Spread.pdf`
  * 内芯印刷级 PDF：`exports/{issue_code}/{export_id}/01_Inner_Body.pdf`
  * 电子传阅一体化 PDF：`exports/{issue_code}/{export_id}/Digital_Reader_{issue_code}.pdf`

### 2.2 `sophora-drafts`（过程迭代工作桶 —— 刊期归档 30 天后自动清理）
存放投稿修改与版面反复迭代期间的中间过程文件。当整刊状态变更为 `archived`（成刊归档）满 30 天后，自动清理过程废稿以释放磁盘空间（仅保留已转存至 `sophora-archive` 的最终版本）：

* **作者投稿原始文稿与配图附件**：
  `submissions/{submission_id}/v{version}/{filename}`
* **美编每次迭代上传的原始交付包**：
  `deliveries/{issue_code}/{slot_id}/v{version}/raw_{filename}`
* **后端转换/标准化后的中间印刷 PDF**（供在线看样与体检使用）：
  `deliveries/{issue_code}/{slot_id}/v{version}/normalized.pdf`

### 2.3 `sophora-cache`（临时预览缓存桶 —— 60 天未访问自动清理）
存放低成本、随时可由源 PDF 重新渲染生成的网页预览图（可配置桶级匿名只读或短效缓存策略，提升前端落版图墙加载速度）：

* **落版图墙与看样器单页高清 WebP 缩略图**：
  `thumbnails/{delivery_id}/page_{page_num:03d}.webp`
  *(示例：`thumbnails/deliv_9981/page_001.webp`)*