# 槐序（Sophora Press）— 技术栈选型、部署架构与核心数据库设计

> **文档说明**：本文档为「槐序（Sophora Press）」的研发与运维专用技术规格书，与面向编辑部成员的业务方案文档保持独立。

## 1. 全栈技术选型清单（Tech Stack）

针对本系统“大文件流式吞吐 + 重度 PDF/Word 几何解析 + 隔离 Python 规则沙箱 + 高交互在线看样批注”的核心诉求，采用现代、轻量且前后端契约高度统一的架构组合：

### 1.1 前端技术栈（React 生态）

* **核心框架**：**React 19 + TypeScript + Vite**（严格类型约束，直接复用后端 OpenAPI 生成的 TS 接口定义）。

* **样式与组件库**：**Tailwind CSS v4 + Shadcn UI (Radix Primitives)**（支持暗色模式切换、高密度数据工作台布局）。

* **状态管理与数据请求**：**TanStack Query (React Query)**（处理缓存、乐观更新与轮询任务状态） + **Zustand**（管理在线看样器缩放比例、画笔工具、叠图透明度等本地交互状态）。

* **核心业务交互组件**：

  * **在线 PDF 看样与批注画板**：`PDF.js`（底层 Canvas 渲染） + `Konva.js` / `react-konva`（透明交互叠加层：绘制沙箱报错 `bbox` 红框、校对圈点批注矩形框、实现新旧版本半透明叠图 Diff Overlay）。

  * **电子落版图墙（Flatplan）**：`@dnd-kit/core` + `@dnd-kit/sortable`（支持外封置顶 + 双页跨页卡片网格拖拽调序）。

  * **网页端规则代码编辑器**：`@monaco-editor/react`（内置 Python 语法高亮、代码片段补全与只读模式）。

  * **文稿在线审校与对比**：`Tiptap`（富文本修订与批注） + `diff-match-patch`（多版本纯文本差异高亮）。

### 1.2 后端与异步任务引擎（统一 Python 生态）

* **Web API 框架**：**FastAPI (Python 3.12+)** + **Uvicorn / Gunicorn**（原生 ASGI 异步非阻塞，适配大文件流式上传与 SSE 实时进度推送）。

* **数据校验与契约**：**Pydantic V2**（贯穿 API 请求响应、Celery 任务入参、沙箱输入输出 `target` / `context` 契约）。

* **ORM 与数据库迁移**：**SQLAlchemy 2.0 (Async)** + `asyncpg` 驱动 + **Alembic**（版本化表结构迁移）。

* **异步任务队列**：**Celery 5 + Redis 7**（按业务隔离不同队列：`queue_default` 常规通知与打包、`queue_preflight` 文件解析与沙箱体检、`queue_assembly` 全刊拼版合并与 Ghostscript 压缩、`queue_indesign` 路由至 Windows 节点）。

### 1.3 文档处理、印刷印前与沙箱隔离组件

* **PDF 几何坐标与图像提取**：**PyMuPDF (`fitz`)**（C 底层高速提取文本行/块 `bbox`、字号、字体嵌入信息、渲染高清 PNG 缩略图）。

* **无损合刊与印前 Box 操作**：**pikepdf**（基于 QPDF，无损合并 PDF、操作 `TrimBox`/`BleedBox`、写入侧边栏书签 Outline，100% 保留 CMYK 色彩配置与矢量精度）。

* **动态页码与自动目录生成**：**WeasyPrint**（用 HTML + CSS 渲染高精度目录页 PDF） + **ReportLab**（在指定坐标精准叠加全局连续页码与栏目眉题图层）。

* **电子传阅版压缩**：**Ghostscript (`gs`)** 命令行封装（重采样图片至 150 DPI 并裁剪出血位）。

* **上游文稿与原图解析**：**python-docx** + **Pillow**（提取 `.docx` 段落结构、字数统计及原图像素尺寸/色彩模式）。

* **Python 规则沙箱**：Python 内置 `ast` 模块（保存前语法树白名单静态安全扫描） + **Docker SDK / 受限隔离进程**（无网络、只读数据输入、内存上限 256MB、5 秒超时强杀）。

### 1.4 数据存储与消息通知

* **关系型数据库**：**PostgreSQL 16**（重度利用 `JSONB` 字段存储沙箱校验报告、坐标框 `bbox` 数组及坑位自定义配置，配合 GIN 索引）。

* **对象存储**：**MinIO**（S3 协议兼容，支持前端直传 Presigned URL 分片上传大体积 `.indd` 打包文件，内置生命周期管理）。

* **消息通知**：`httpx` 异步推送飞书 / 钉钉 / 企业微信 / Slack Webhook 卡片消息及 SMTP 邮件。

## 2. 系统部署拓扑架构（Deployment Topology）

系统设计为**全容器化部署（Docker Compose）**，主服务全部运行在 Linux 服务器上；可选挂载一台 Windows 节点用于处理 `.indd` 源文件转换。

```text
                        ┌─────────────────────────────────────────┐
                        │           客户端浏览器 (React SPA)        │
                        └───────┬─────────────────────────┬───────┘
                                │ HTTPS (API / SSE)       │ S3 Presigned URL (大文件直传/预览)
                                ▼                         ▼
┌──────────────────────────────────────────────────────────────────────────────────────┐
│  Linux 宿主机 (Docker Compose 网络环境 - sophora-press)                                │
│                                                                                      │
│   ┌───────────────────────┐       ┌───────────────────────┐                          │
│   │   Nginx / Caddy       │──────▶│   FastAPI Backend     │                          │
│   │   (反向代理 & 静态托管)  │       │   (Uvicorn Workers)   │                          │
│   └───────────────────────┘       └─────┬───────────┬─────┘                          │
│                                         │           │                                │
│               ┌─────────────────────────┘           └──────────────────┐             │
│               ▼                                                        ▼             │
│   ┌───────────────────────┐       ┌───────────────────────┐   ┌───────────────────┐  │
│   │   PostgreSQL 16       │       │       Redis 7         │   │      MinIO        │  │
│   │   (业务数据 + JSONB)    │       │  (Broker + 状态缓存)   │   │  (原稿/PDF/缩略图) │  │
│   └───────────────────────┘       └───────────┬───────────┘   └─────────▲─────────┘  │
│                                               │                         │            │
│                         ┌─────────────────────┴──────────────┐          │            │
│                         ▼                                    ▼          │            │
│   ┌──────────────────────────────────────────┐   ┌──────────────────────┴─────────┐  │
│   │  Celery Worker - Preflight & Sandbox     │   │  Celery Worker - Assembly      │  │
│   │  • PyMuPDF 提取元数据/缩略图               │   │  • pikepdf 无损合刊与书签      │  │
│   │  • 拉起隔离沙箱容器执行自定义校验脚本        │   │  • ReportLab 页码 / WeasyPrint │  │
│   └──────────────────────────────────────────┘   └────────────────────────────────┘  │
└───────────────────────────────────────────────┬──────────────────────────────────────┘
                                                │ 仅监听 queue_indesign (可选挂载)
                                                ▼
                        ┌──────────────────────────────────────────────────────────────┐
                        │  Windows 辅助节点 (可选，运行于内网 Win11 / WinServer)           │
                        │  • Celery Worker (消费 queue_indesign)                       │
                        │  • 调用本地 Adobe InDesign + ExtendScript (.jsx) 静默转 PDF   │
                        └──────────────────────────────────────────────────────────────┘
```

### 2.1 沙箱执行安全隔离细节

1. **数据剥离原则（Zero-File-Access）**：沙箱容器**不挂载**宿主机磁盘，也不连接 MinIO 或数据库。主 Worker 先用 `PyMuPDF` / `python-docx` 将待检文件解析为纯 JSON 结构的 `target` 字典，通过标准输入（`stdin`）或内存临时卷传给沙箱。

2. **AST 静态检查白名单**：管理员在网页端保存脚本时，后端解析 AST 语法树，任何 `Import` / `ImportFrom` 节点若不在白名单 `{"re", "math", "datetime", "json", "statistics", "collections", "itertools"}` 内，或调用 `eval`、`exec`、`open`、`__import__`，直接拒绝保存。

3. **资源熔断**：沙箱容器固定启动参数 `--network none --read-only --memory 256m --cpus 0.5`，外部守护协程设置 `timeout=5.0s`，超时立即触发 `SIGKILL` 并返回超时异常提示。

## 3. 核心数据库表结构设计（PostgreSQL 16）

数据库共划分为**五大表组（12 张核心表）**，兼顾严谨的关系约束与 `JSONB` 的灵活扩展性。

### 3.1 用户、资产库与公共母版（3 张表）

#### 1. `users`（用户与角色权限表）

| 字段名 | 类型 | 约束 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | PK | 用户唯一标识 |
| `username` | `VARCHAR(64)` | UNIQUE, NOT NULL | 登录账号 |
| `display_name` | `VARCHAR(64)` | NOT NULL | 署名/显示名称（用于自动生成版权页名单） |
| `email` | `VARCHAR(128)` | UNIQUE | 邮箱（用于通知提醒） |
| `password_hash` | `VARCHAR(255)` | NOT NULL | Argon2 密码哈希 |
| `role` | `VARCHAR(32)` | NOT NULL | 枚举：`chief_editor`（主编）, `text_editor`（责编）, `designer`（美编）, `proofreader`（校对）, `author`（作者） |
| `is_active` | `BOOLEAN` | DEFAULT TRUE | 账号启用状态 |
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 创建时间 |

#### 2. `public_assets`（公共母版与视觉资产库）

| 字段名 | 类型 | 约束 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | PK | 资产 ID |
| `category` | `VARCHAR(32)` | NOT NULL | 枚举：`indesign_template`（母版）, `font_pack`（授权字体包）, `graphic_element`（视觉装饰元素） |
| `name` | `VARCHAR(128)` | NOT NULL | 资产名称（如“2026标准内芯母版.idml”） |
| `description` | `TEXT` | NULL | 适用栏目与使用说明 |
| `file_key` | `VARCHAR(255)` | NOT NULL | MinIO 对象存储路径 |
| `file_size` | `BIGINT` | NOT NULL | 文件大小（字节） |
| `version_tag` | `VARCHAR(32)` | DEFAULT 'v1.0' | 母版版本号 |
| `uploaded_by` | `UUID` | FK -> `users.id` | 上传管理员 |
| `updated_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 更新时间 |

#### 3. `webhook_configs`（消息通知配置表）

| 字段名 | 类型 | 约束 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | PK | 配置 ID |
| `name` | `VARCHAR(64)` | NOT NULL | 通知渠道名称（如“槐霁编辑部飞书群”） |
| `provider` | `VARCHAR(32)` | NOT NULL | 枚举：`feishu`, `dingtalk`, `wecom`, `slack`, `custom` |
| `webhook_url` | `VARCHAR(512)` | NOT NULL | 回调地址 |
| `subscribed_events` | `JSONB` | NOT NULL | 订阅事件数组（如 `["preflight_failed", "submission_rejected", "issue_assembled"]`） |
| `is_active` | `BOOLEAN` | DEFAULT TRUE | 是否启用 |

### 3.2 自动化沙箱体检引擎（2 张表）

#### 4. `preflight_rules`（Python 校验脚本库）

| 字段名 | 类型 | 约束 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | PK | 规则 ID |
| `code` | `VARCHAR(64)` | UNIQUE, NOT NULL | 规则唯一标识码（如 `preset_anti_cross_image_read`） |
| `name` | `VARCHAR(128)` | NOT NULL | 规则显示名称 |
| `description` | `TEXT` | NULL | 规则校验逻辑说明 |
| `target_type` | `VARCHAR(16)` | NOT NULL | 适用对象：`pdf`（版面交付物） 或 `doc`（上游文稿） |
| `is_builtin` | `BOOLEAN` | DEFAULT FALSE | 是否为官方只读预置模板（`TRUE` 时前端禁止直接修改，仅允许 Clone） |
| `parent_rule_id` | `UUID` | FK -> `preflight_rules.id`, NULL | 若由某模板克隆而来，记录源规则 ID |
| `script_code` | `TEXT` | NOT NULL | 完整 Python 脚本源码（必须包含 `def validate(target, context)`） |
| `default_severity` | `VARCHAR(16)` | DEFAULT 'ERROR' | 默认阻断级别：`ERROR`（阻断流转） / `WARNING`（标黄警告） |
| `created_by` | `UUID` | FK -> `users.id`, NULL | 创建人 |
| `updated_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 最后修改时间 |

#### 5. `preflight_profiles`（预检规则方案包）

| 字段名 | 类型 | 约束 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | PK | 方案 ID（如“跨页外封专检方案”、“标准内页方案”） |
| `name` | `VARCHAR(128)` | NOT NULL | 方案名称 |
| `target_type` | `VARCHAR(16)` | NOT NULL | `pdf` 或 `doc` |
| `rules_binding` | `JSONB` | NOT NULL | 绑定的规则集合及覆写参数，例：`[{"rule_id": "...", "severity": "ERROR", "params": {"min_dpi": 300}}]` |
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 创建时间 |

### 3.3 上游文稿初审与素材打包（3 张表）

#### 6. `submissions`（投稿与文稿主表）

| 字段名 | 类型 | 约束 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | PK | 稿件 ID |
| `title` | `VARCHAR(255)` | NOT NULL | 稿件主标题 |
| `subtitle` | `VARCHAR(255)` | NULL | 副标题 |
| `author_name` | `VARCHAR(128)` | NOT NULL | 作者署名 |
| `author_user_id` | `UUID` | FK -> `users.id`, NULL | 关联投稿人账号 |
| `assigned_editor_id` | `UUID` | FK -> `users.id`, NULL | 负责初审的责任编辑 |
| `status` | `VARCHAR(32)` | NOT NULL | 状态机：`draft`（草稿） -> `submitted`（待初审） -> `revision_needed`（退修中） -> `under_review`（审校中） -> `text_locked`（已定稿锁定） -> `rejected`（退稿） |
| `current_version_id` | `UUID` | NULL | 指向最新文稿版本 |
| `asset_package_key` | `VARCHAR(255)` | NULL | 定稿后自动生成的《排版素材包》ZIP 路径（MinIO） |
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 投稿时间 |

#### 7. `submission_versions`（文稿修改历史版本表）

| 字段名 | 类型 | 约束 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | PK | 版本 ID |
| `submission_id` | `UUID` | FK -> `submissions.id` | 所属稿件 |
| `version_num` | `INT` | NOT NULL | 递增版本号（`1, 2, 3...`） |
| `source_file_key` | `VARCHAR(255)` | NULL | 原始上传 `.docx`/`.md` 路径 |
| `clean_markdown` | `TEXT` | NOT NULL | 提取/修订后的标准纯净 Markdown 正文 |
| `word_count` | `INT` | NOT NULL | 自动统计字数 |
| `attachments_meta` | `JSONB` | DEFAULT '[]' | 配图元数据数组：`[{"filename": "fig1.jpg", "file_key": "...", "width": 3000, "height": 2000, "caption": "..."}]` |
| `preflight_report` | `JSONB` | NULL | 文稿沙箱体检结果（字数、原图清晰度检查） |
| `editor_notes` | `TEXT` | NULL | 本次修改或退修说明 |
| `created_by` | `UUID` | FK -> `users.id` | 提交人 |
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 提交时间 |

#### 8. `submission_comments`（文稿审校批注表）

| 字段名 | 类型 | 约束 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | PK | 批注 ID |
| `version_id` | `UUID` | FK -> `submission_versions.id` | 关联文稿版本 |
| `paragraph_index` | `INT` | NULL | 定位段落序号（全文批注则为 `NULL`） |
| `quote_text` | `TEXT` | NULL | 划选引用的原文片段 |
| `comment` | `TEXT` | NOT NULL | 审稿意见 |
| `is_resolved` | `BOOLEAN` | DEFAULT FALSE | 是否已处理销项 |
| `author_id` | `UUID` | FK -> `users.id` | 批注人 |
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 创建时间 |

### 3.4 刊期大纲、四类坑位与版面交付（3 张表）

#### 9. `issues`（刊期主表）

| 字段名 | 类型 | 约束 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | PK | 刊期 ID |
| `name` | `VARCHAR(128)` | NOT NULL | 刊期名称（如“《槐霁暇志》2026 冬季刊”） |
| `issue_code` | `VARCHAR(32)` | UNIQUE, NOT NULL | 刊号编码（如 `VOL.12`） |
| `status` | `VARCHAR(32)` | NOT NULL | 状态机：`planning`（筹划排期） -> `in_production`（排版审校中） -> `ready_to_publish`（待合刊签发） -> `archived`（已成刊归档） |
| `page_width_mm` | `NUMERIC(6,2)` | DEFAULT 210.00 | 单页净尺寸宽度（mm） |
| `page_height_mm` | `NUMERIC(6,2)` | DEFAULT 297.00 | 单页净尺寸高度（mm） |
| `bleed_mm` | `NUMERIC(4,2)` | DEFAULT 3.00 | 标准出血位（mm） |
| `spine_width_mm` | `NUMERIC(5,2)` | DEFAULT 0.00 | 书脊厚度（mm，用于跨页封面总宽校验） |
| `toc_mode` | `VARCHAR(32)` | DEFAULT 'auto_render' | 目录生成模式：`auto_render`（全自动渲染） / `indd_placeholder`（美编精排+页码回填） |
| `editorial_board_meta` | `JSONB` | DEFAULT '{}' | 本期编委会与版权页元数据（主编、责编、美编名单等） |
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 创建时间 |

#### 10. `issue_slots`（刊期四类版面坑位表 —— 电子落版图核心表）

| 字段名 | 类型 | 约束 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | PK | 坑位 ID |
| `issue_id` | `UUID` | FK -> `issues.id` | 所属刊期 |
| `sort_order` | `INT` | NOT NULL | 落版图全局排序权重（拖拽调序时批量更新） |
| `section_name` | `VARCHAR(64)` | NOT NULL | 所属栏目名（如“卷首”、“槐下清谈”、“风物志”） |
| `slot_type` | `VARCHAR(32)` | NOT NULL | 四类坑位：`cover`（外封）, `front_matter`（前置功能页）, `toc`（目录）, `article`（正文栏目） |
| `cover_position` | `VARCHAR(16)` | NULL | 仅 `cover` 有效：`C1`, `C2`, `C3`, `C4`, `FULL_SPREAD`（跨页大展开） |
| `expected_pages` | `INT` | NOT NULL | 预计占页数 |
| `count_page_number` | `BOOLEAN` | DEFAULT TRUE | 是否计入内芯连续页码偏移（`cover` 恒为 `FALSE`，`front_matter` 为 `TRUE`） |
| `suppress_page_number` | `BOOLEAN` | DEFAULT FALSE | 合刊时是否隐藏页码水印（扉页/版权页设为 `TRUE` 占页不印码） |
| `include_in_toc` | `BOOLEAN` | DEFAULT TRUE | 是否自动提取进入全刊目录 |
| `submission_id` | `UUID` | FK -> `submissions.id`, NULL | 绑定的已定稿文稿 ID |
| `designer_id` | `UUID` | FK -> `users.id`, NULL | 负责排版的美编 |
| `preflight_profile_id` | `UUID` | FK -> `preflight_profiles.id`, NULL | 绑定的预检规则方案包 |
| `status` | `VARCHAR(32)` | NOT NULL | 状态机：`empty` -> `assigned` -> `preflight_running` -> `preflight_failed` -> `in_proofreading` -> `layout_revision` -> `approved` |
| `computed_start_page` | `INT` | NULL | 落版图锁定后动态计算出的内芯起始物理页码 |
| `current_delivery_id` | `UUID` | NULL | 指向最新一次上传的版面交付记录 |

#### 11. `slot_deliveries` & `proofread_annotations`（版面多版本交付与坐标批注闭环）

* **`slot_deliveries`（版面多版本交付表）**

| 字段名 | 类型 | 约束 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | PK | 交付版本 ID |
| `slot_id` | `UUID` | FK -> `issue_slots.id` | 所属坑位 |
| `version_num` | `INT` | NOT NULL | 递增版本号（`v1, v2, v3...`） |
| `source_type` | `VARCHAR(24)` | NOT NULL | `pdf` 或 `indd_archive` |
| `source_file_key` | `VARCHAR(255)` | NOT NULL | 原始上传文件 MinIO 路径 |
| `normalized_pdf_key` | `VARCHAR(255)` | NULL | 标准化/InDesign 转换后的印刷 PDF 路径 |
| `thumbnails_meta` | `JSONB` | DEFAULT '[]' | 各页高清缩略图路径数组（供落版图墙展示） |
| `geometry_meta` | `JSONB` | NULL | `PyMuPDF` 提取的文本行/块坐标、图片坐标与 DPI 结构化数据（供沙箱复用） |
| `preflight_report` | `JSONB` | NULL | 沙箱体检报告数组：`[{"rule_code": "...", "level": "ERROR", "page": 2, "bbox": [...], "message": "...", "suggestion": "..."}]` |
| `preflight_passed` | `BOOLEAN` | DEFAULT FALSE | 是否零 `ERROR` 通过机器体检 |
| `uploaded_by` | `UUID` | FK -> `users.id` | 上传美编 |
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 上传时间 |

* **`proofread_annotations`（版面坐标批注与销项表）**

| 字段名 | 类型 | 约束 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | PK | 批注 ID |
| `delivery_id` | `UUID` | FK -> `slot_deliveries.id` | 关联版面交付版本 |
| `page_number` | `INT` | NOT NULL | 批注所在相对页码（1-based） |
| `bbox` | `JSONB` | NOT NULL | 归一化坐标框 `{"x": 0.12, "y": 0.34, "w": 0.25, "h": 0.08}` |
| `comment` | `TEXT` | NOT NULL | 校对修改意见 |
| `status` | `VARCHAR(24)` | DEFAULT 'open' | 销项状态机：`open`（待修改） -> `fixed`（美编已改） -> `verified`（校对核验通过） |
| `author_id` | `UUID` | FK -> `users.id` | 提出批注的校对员 |
| `resolved_by` | `UUID` | FK -> `users.id`, NULL | 核验销项人 |
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 创建时间 |

### 3.5 成刊合成导出归档（1 张表）

#### 12. `issue_exports`（整刊拼版导出历史表）

| 字段名 | 类型 | 约束 | 说明 |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | PK | 导出记录 ID |
| `issue_id` | `UUID` | FK -> `issues.id` | 所属刊期 |
| `version_label` | `VARCHAR(64)` | NOT NULL | 版本标签（如“一校清样合刊”、“最终印厂定稿”） |
| `cover_print_pdf_key` | `VARCHAR(255)` | NULL | 独立跨页外封印刷级 PDF（含书脊与出血） |
| `inner_print_pdf_key` | `VARCHAR(255)` | NOT NULL | 内芯印刷级 PDF（保留 3mm 出血、CMYK、已注入页码与目录） |
| `digital_reader_pdf_key` | `VARCHAR(255)` | NOT NULL | 电子传阅一体化 PDF（含 C1\~C4、裁出血、150dpi 压缩与书签） |
| `toc_snapshot` | `JSONB` | NOT NULL | 导出时刻的全刊目录与页码快照 |
| `created_by` | `UUID` | FK -> `users.id` | 触发合成的主编 |
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 导出时间 |

## 4. 核心性能优化索引设计

1. **`idx_issue_slots_flatplan`**：建立于 `issue_slots (issue_id, sort_order)`，保障主编打开电子落版图墙时，按页序毫秒级拉取全刊 40+ 个坑位状态与最新缩略图。
2. **`idx_slot_deliveries_version`**：建立于 `slot_deliveries (slot_id, version_num DESC)`，支持审校界面秒级定位最新版本及相邻版本（如 `v1` vs `v2`）进行半透明叠图对比。
3. **`idx_annotations_open_check`**：建立于 `proofread_annotations (delivery_id, status)`，合刊前一键检查全刊是否仍有未销项的 `open` 批注，防止漏改出刊。
4. **`idx_preflight_rules_scope`**：建立于 `preflight_rules (target_type, is_builtin)`，规则管理台按适用对象分类加载预置模板与自定义克隆规则。