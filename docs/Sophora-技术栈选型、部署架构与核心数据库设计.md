# 槐序（Sophora Press）— 技术栈选型、部署架构与核心数据库设计

> **文档说明**：本文档为「槐序（Sophora Press）」（《槐霁暇志》等刊物编辑部全流程协作工作台）的研发与运维专用技术规格书，与面向编辑部成员的业务方案文档保持独立。

## 1. 全栈技术选型清单（Tech Stack）

针对本系统“大文件流式吞吐 + 重度 PDF/Word 几何解析 + 隔离 Python 规则沙箱 + 高交互在线看样批注”的核心诉求，采用现代、轻量且前后端契约高度统一的架构组合：

### 1.1 前端技术栈（React 生态）

* **核心框架**：**React 19 + TypeScript + Vite**（严格类型约束，直接复用后端 OpenAPI 生成的 TS 接口定义）。

* **样式与组件库**：**Tailwind CSS v4 + Shadcn UI (Radix Primitives)**（支持暗色模式切换、高密度数据工作台布局）。

* **状态管理与数据请求**：**TanStack Query (React Query)**（处理缓存、乐观更新与轮询任务状态） + **Zustand**（管理在线看样器缩放比例、画笔工具、叠图透明度及当前选中的刊物工作空间 `activePublicationId`）。

* **核心业务交互组件**：

  * **在线 PDF 看样与批注画板**：`PDF.js`（底层 Canvas 渲染） + `Konva.js` / `react-konva`（透明交互叠加层：绘制沙箱报错 `bbox` 红框、校对圈点批注矩形框、实现新旧版本半透明叠图 Diff Overlay）。

  * **电子落版图墙（Flatplan）**：`@dnd-kit/core` + `@dnd-kit/sortable`（支持全刊进度总控大表拖拽调序与缩略图对页预览）。

  * **网页端规则代码编辑器**：`@monaco-editor/react`（内置 Python 语法高亮、代码片段补全与只读模式）。

  * **文稿在线审校与对比**：`Tiptap`（富文本修订与批注） + `diff-match-patch`（多版本纯文本差异高亮）。

### 1.2 后端与异步任务引擎（统一 Python 生态）

* **Web API 框架**：**FastAPI (Python 3.12+)** + **Uvicorn / Gunicorn**（原生 ASGI 异步非阻塞，适配大文件流式上传与 SSE 实时进度推送）。

* **数据校验与契约**：**Pydantic V2**（贯穿 API 请求响应、Celery 任务入参、沙箱输入输出 `target` / `context` 契约）。

* **ORM 与数据库迁移**：**SQLAlchemy 2.0 (Async)** + `asyncpg` 驱动 + **Alembic**（版本化表结构迁移）。

* **异步任务队列**：**Celery 5 + Redis 7**（按业务隔离不同队列：`queue_default` 常规通知与打包、`queue_preflight` 文件解析与沙箱体检、`queue_assembly` 全刊拼版合并与 Ghostscript 压缩、`queue_indesign` 路由至 Windows 节点）。

### 1.3 文档处理、印刷印前与沙箱隔离组件

* **PDF 几何坐标与图像提取**：**PyMuPDF (`fitz`)**（C 底层高速提取文本行/块 `bbox`、字号、字体嵌入信息、页码占位符坐标与原色读取、渲染高清 PNG/WebP 缩略图）。

* **无损合刊与印前 Box 操作（含单份 PDF 智能切片拼接）**：**pikepdf**（基于 QPDF，无损合并 PDF、操作 `TrimBox`/`BleedBox`、解析与修改页面内容流、写入侧边栏书签 Outline，100% 保留 CMYK 色彩配置与矢量精度）。
  * **跨页文章“单份 PDF（`P1` 留空 + `P2` 条件过渡封面 + `P3` 起正文）”切片拼版规则**：
    * 针对开启 `p1_blank_p2_cond_cover` 交稿规范的正文坑位，美编统一交付一整份 A4 单页（含 `3mm` 出血）PDF，其中 `P1` 为占位空白页、`P2`（左页）为文章过渡封面、`P3~Pn` 为文章正文（`P3` 为右页起排，与 `P2` 形成天然跨页）；
    * 合刊拼版引擎执行时，**自动剥离丢弃 `P1` 空白占位页**，并根据前文累计页码的奇偶性自动判定是否保留 `P2` 过渡封面：若当前轮到页序需要补 1 页以对齐跨页奇偶方向，则截取 **`P2 ~ Pn`** 拼入全刊（保留过渡封面）；若奇偶方向已天然对齐、无需补页，则自动跳过 `P2`，直接截取 **`P3 ~ Pn`** 拼入全刊，并同步重算全刊页码与目录偏移。

* **母版占位符（`{{PAGE}}`）原生内容流原色页码回填与自动目录生成（印前色彩与字体铁律）**：

  * **组件选型**：**pikepdf**（解析并原地修改 PDF 内容流 `Tj`/`TJ` 文本指令，100% 保留原色彩与底图） + **PyMuPDF (`fitz`)**（读取占位符包围盒 `bbox` 与原文本色值） + **ReportLab**（缺字形异常情况下的同色兜底重绘） + **WeasyPrint**（HTML + CSS 渲染高精度目录页 PDF）。

  * **双层无损页码占位符替换机制（兼容黑底反白页码、彩色底图叠印与字体子集保护）**：
    1. **官方母版预埋完整数字字形（全字符集微缩保留法）**：官方下发的 InDesign 母版页脚除可见的 `{{PAGE}}` / `{{SECTION}}` 占位文本框外，须在页脚旁预置一个 `0.1pt` 字号、0% 透明度（无填充无描边）的隐藏文本 `0123456789`，确保 InDesign 导出 PDF 时将页码字体的 `0~9` 完整矢量字形与 CMap 编码表嵌入字体子集；
    2. **主路径 —— `pikepdf` 内容流直接原色原字体替换**：合刊引擎通过 `pikepdf` 扫描页面内容流中绘制 `{{PAGE}}` 的文本操作指令（`Tj`/`TJ`）。若该页属于外封或前置功能页（`suppress_page_number = TRUE`），直接从内容流中移除该文本绘制指令（完全不破坏下方黑底或满版图片，实现真正的“占页不印码”）；若属于正文页，则在**原封不动保留其前置颜色状态（无论是 CMYK `K100` 纯黑、黑底反白 `0 0 0 0 k`、专色还是透明度混合模式）、字体指令与变换矩阵**的前提下，直接将操作数替换为目标字体 CMap 编码下的真实连续物理页码（如 `04`、`05`）；
    3. **兜底路径 —— 缺数字字形时继承原文本颜色原位重绘**：若个别非母版来稿的嵌入字体确实缺失 `0~9` 数字字形，则通过 `pikepdf` 移除原 `{{PAGE}}` 内容流指令后，读取 `PyMuPDF` 提取的原占位符文本色值（白字保持白色，黑字强制转为 CMYK `K100`）与基线坐标，调用 `ReportLab` 加载完整授权字体在原位同色重绘。

  * **字体挂载规范**：Linux 宿主机须在 `/usr/local/share/fonts/sophora/` 目录集中放置刊物授权的 `.ttf`/`.otf` 字体文件并执行 `fc-cache -fv`，确保 `WeasyPrint` 与兜底重绘器正确嵌入完整中文字体子集，杜绝缺字方块。

  * **CMYK `K100` 纯单色黑铁律**：`WeasyPrint` 生成自动目录页及默认黑字重绘时，**必须强制使用 CMYK 纯单色黑 `CMYKColor(0, 0, 0, 1)`（即 `K100`）**，严禁使用 RGB 默认黑色 `(0, 0, 0)`（防止转换为四色套印黑导致微字重影、被印厂拒收）。

* **电子传阅版压缩**：**Ghostscript (`gs`)** 命令行封装（重采样图片至 150 DPI 并裁剪出血位）。

* **上游文稿与原图解析**：**python-docx** + **Pillow**（提取 `.docx` 段落结构、字数统计及原图像素尺寸/色彩模式）。

* **Python 规则沙箱**：Python 内置 `ast` 模块（保存前语法树白名单静态安全扫描） + **Docker SDK / 受限隔离进程**（无网络、只读数据输入、内存上限 256MB、5 秒超时强杀）。

### 1.4 数据存储与消息通知

* **关系型数据库**：**PostgreSQL 16**（重度利用 `JSONB` 字段存储沙箱校验报告、坐标框 `bbox` 数组及坑位自定义配置，配合 GIN 索引）。

* **对象存储**：**MinIO**（S3 协议兼容，支持前端直传 Presigned URL 分片上传大体积 `.indd` 打包文件，内置生命周期管理）。

* **消息通知**：`httpx` 异步推送飞书 / 钉钉 / 企业微信 / Slack Webhook 卡片消息及 SMTP 邮件。

## 2. 系统部署拓扑架构与认证安全设计

### 2.1 部署拓扑（Deployment Topology）

系统设计为**全容器化底座 + 宿主机 `systemd` 托管直跑**，主服务全部运行在 Linux 服务器上；可选挂载一台 Windows 节点用于处理 `.indd` 源文件转换。

```
                        ┌─────────────────────────────────────────┐
                        │           客户端浏览器 (React SPA)        │
                        └───────┬─────────────────────────┬───────┘
                                │ HTTPS (API / SSE)       │ HTTPS Presigned URL (大文件直传/预览)
                                ▼                         ▼
┌──────────────────────────────────────────────────────────────────────────────────────┐
│  Linux 宿主机 (sophora-press)                                                         │
│                                                                                      │
│   ┌───────────────────────────────────────────────┐                                  │
│   │   Caddy (HTTPS 自动证书 & 统一反向代理网关)      │                                  │
│   │   • /           ──▶ apps/web/dist 静态托管     │                                  │
│   │   • /api/*      ──▶ 127.0.0.1:8000 (FastAPI)  │                                  │
│   │   • S3 子域/路径 ──▶ 127.0.0.1:9000 (MinIO)    │                                  │
│   └───────────────────────┬───────────────────────┴───────────────────────┐          │
│                           ▼                                               ▼          │
│   ┌───────────────────────────────┐                               ┌───────────────┐  │
│   │   FastAPI Backend             │                               │     MinIO     │  │
│   │   (systemd 保活, :8000)        │──────────────────────────────▶│ (Docker, :9000│  │
│   └───────┬───────────────┬───────┘                               └───────▲───────┘  │
│           │               │                                               │          │
│           ▼               ▼                                               │          │
│   ┌───────────────┐   ┌───────────────┐                                   │          │
│   │ PostgreSQL 16 │   │    Redis 7    │                                   │          │
│   │ (Docker)      │   │    (Docker)   │                                   │          │
│   └───────────────┘   └───────┬───────┘                                   │          │
│                               │                                           │          │
│             ┌─────────────────┴───────────────────┐                       │          │
│             ▼                                     ▼                       │          │
│   ┌───────────────────────────────────┐   ┌───────────────────────────────┴───────┐  │
│   │ Celery Worker - Preflight/Sandbox │   │ Celery Worker - Assembly              │  │
│   │ • PyMuPDF 提取元数据/缩略图         │   │ • pikepdf 无损合刊与书签              │  │
│   │ • 拉起隔离沙箱容器执行校验脚本       │   │ • 内容流原色替换 {{PAGE}} 页码占位符    │  │
│   └───────────────────────────────────┘   └───────────────────────────────────────┘  │
└───────────────────────────────────────────────┬──────────────────────────────────────┘
                                                │ 仅监听 queue_indesign (可选挂载)
                                                ▼
                        ┌──────────────────────────────────────────────────────────────┐
                        │  Windows 辅助节点 (可选，运行于内网 Win11 / WinServer)           │
                        │  • Celery Worker (消费 queue_indesign)                       │
                        │  • 调用本地 Adobe InDesign + ExtendScript (.jsx) 静默转 PDF   │
                        └──────────────────────────────────────────────────────────────┘
```

#### HTTPS 浏览器直传 MinIO 与 CORS 规范（防 Mixed Content 拦截）

1. **必须经 Caddy 提供 HTTPS S3 入口**：由于前端工作台运行在 HTTPS 下，浏览器安全策略会严格拦截向明文 `http://...:9000` 发起的直传请求（`Mixed Content` 报错）。必须在 `Caddyfile` 中配置独立的 HTTPS 反向代理入口（如 `https://s3.你的域名` 反代至 `127.0.0.1:9000`），并将 `.env` 中的 `S3_PUBLIC_ENDPOINT` 设为该 HTTPS 地址，供后端签发 Presigned URL。

2. **CORS 跨域放行**：MinIO 服务端或桶级别需配置 `MINIO_API_CORS_ALLOW_ORIGIN`（或桶 CORS 策略），放行前端 Web 域名及 `PUT`、`POST`、`GET`、`HEAD` 方法与 `ETag` 响应头，确保大文件直传与分片上传顺畅完成。

### 2.2 双层权限隔离与免登约稿认证体系（Auth & Multi-Publication）

为兼顾多本刊物（如《槐霁暇志》正刊与特刊/兄弟刊物）的业务数据隔离与内部编辑部的轻量管理，系统采用“系统级超管 + 刊物工作空间（Publication）成员角色映射”双层权限架构：

1. **首个超管引导（Bootstrap）**：后端启动时若检测到 `users` 表为空，自动读取 `.env` 中的 `INITIAL_SUPER_ADMIN_USER` 与 `INITIAL_SUPER_ADMIN_PASSWORD` 初始化系统级超级管理员账号。

2. **双 Token 鉴权**：内部成员登录采用 `Access Token (JWT, 15min)` + `HttpOnly Secure Cookie Refresh Token (7d)`；所有涉及刊物业务的请求均需在 Header 中携带 `X-Publication-ID`，后端依赖注入中间件自动校验当前用户是否为该刊物成员（或系统超管），从底层阻断跨刊物越权访问。

3. **外部作者免注册约稿链接（Magic Upload Token）**：内部成员由超管或刊物主编在后台直接创建账号；外部作者无需注册账号，责编在指定刊物下生成带有效期的 `Magic Token` 约稿链接（支持一次性投稿或退修后凭同一链接上传修订版）。

### 2.3 沙箱执行安全隔离细节

1. **数据剥离原则（Zero-File-Access）**：沙箱容器**不挂载**宿主机磁盘，也不连接 MinIO 或数据库。主 Worker 先用 `PyMuPDF` / `python-docx` 将待检文件解析为纯 JSON 结构的 `target` 字典，通过标准输入（`stdin`）或内存临时卷传给沙箱。

2. **AST 静态检查白名单**：管理员在网页端保存脚本时，后端解析 AST 语法树，任何 `Import` / `ImportFrom` 节点若不在白名单 `{"re", "math", "datetime", "json", "statistics", "collections", "itertools"}` 内，或调用 `eval`、`exec`、`open`、`__import__`，直接拒绝保存。

3. **运行时资源熔断**：沙箱容器固定启动参数 `--network none --read-only --memory 256m --cpus 0.5`，外部守护协程设置 `timeout=5.0s`，超时立即触发 `SIGKILL` 并返回超时异常提示。

## 3. 核心数据库表结构设计（PostgreSQL 16）

数据库共划分为**五大表组（15 张核心表）**，通过 `publication_id` 实现多刊物工作空间彻底隔离，并利用 `JSONB` 支撑灵活的版面属性与动态沙箱体检报告。

### 3.1 用户、多刊物工作空间与公共资产库（5 张表）

#### 1. `users`（全站用户账号表）

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `id` | `UUID` | PK | 用户唯一标识 | 
| `username` | `VARCHAR(64)` | UNIQUE, NOT NULL | 登录账号 | 
| `display_name` | `VARCHAR(64)` | NOT NULL | 署名/显示名称（用于自动生成版权页名单） | 
| `email` | `VARCHAR(128)` | UNIQUE, NULL | 邮箱（用于通知提醒） | 
| `password_hash` | `VARCHAR(255)` | NOT NULL | Argon2 密码哈希 | 
| `is_super_admin` | `BOOLEAN` | DEFAULT FALSE | **系统级超级管理员**：可创建新刊物、管理全站账号与全局系统设置 | 
| `is_active` | `BOOLEAN` | DEFAULT TRUE | 账号启用状态 | 
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 创建时间 | 

#### 2. `publications`（刊物工作空间主表）

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `id` | `UUID` | PK | 刊物唯一标识（如《槐霁暇志》主刊） | 
| `slug` | `VARCHAR(64)` | UNIQUE, NOT NULL | URL 路由标识（如 `huaiji-xiazhi`） | 
| `name` | `VARCHAR(128)` | NOT NULL | 刊物全称（如“《槐霁暇志》”） | 
| `description` | `TEXT` | NULL | 刊物简介与定位说明 | 
| `default_width_mm` | `NUMERIC(6,2)` | DEFAULT 210.00 | 默认单页宽度（mm） | 
| `default_height_mm` | `NUMERIC(6,2)` | DEFAULT 297.00 | 默认单页高度（mm） | 
| `default_bleed_mm` | `NUMERIC(4,2)` | DEFAULT 3.00 | 默认出血位（mm） | 
| `is_archived` | `BOOLEAN` | DEFAULT FALSE | 是否已停刊归档 | 
| `created_by` | `UUID` | FK -> `users.id` | 创建该刊物的超级管理员 | 
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 创建时间 | 

#### 3. `publication_members`（刊物成员与角色权限映射表）

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `id` | `UUID` | PK | 映射记录 ID | 
| `publication_id` | `UUID` | FK -> `publications.id` | 所属刊物工作空间 | 
| `user_id` | `UUID` | FK -> `users.id` | 成员用户 ID（`UNIQUE(publication_id, user_id)`） | 
| `roles` | `JSONB` | NOT NULL | 在该刊物担任的角色数组（支持一人兼多岗）：`["chief_editor", "text_editor", "designer", "proofreader"]` | 
| `joined_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 加入该刊物时间 | 

#### 4. `public_assets`（公共母版与视觉资产库）

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `id` | `UUID` | PK | 资产 ID | 
| `publication_id` | `UUID` | FK -> `publications.id`, NULL | 所属刊物 ID（为 `NULL` 时表示超管发布的全站通用母版/字体包） | 
| `category` | `VARCHAR(32)` | NOT NULL | 枚举：`indesign_template`（母版）, `font_pack`（授权字体包）, `graphic_element`（视觉装饰元素） | 
| `name` | `VARCHAR(128)` | NOT NULL | 资产名称（如“2026标准内芯母版.idml”） | 
| `description` | `TEXT` | NULL | 适用栏目与使用说明 | 
| `file_key` | `VARCHAR(255)` | NOT NULL | MinIO 对象存储路径 | 
| `file_size` | `BIGINT` | NOT NULL | 文件大小（字节） | 
| `version_tag` | `VARCHAR(32)` | DEFAULT 'v1.0' | 母版版本号 | 
| `uploaded_by` | `UUID` | FK -> `users.id` | 上传人 | 
| `updated_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 更新时间 | 

#### 5. `webhook_configs`（消息通知配置表）

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `id` | `UUID` | PK | 配置 ID | 
| `publication_id` | `UUID` | FK -> `publications.id` | 绑定的刊物工作空间（各刊物独立推送各自的编辑部群） | 
| `name` | `VARCHAR(64)` | NOT NULL | 通知渠道名称（如“槐霁编辑部飞书群”） | 
| `provider` | `VARCHAR(32)` | NOT NULL | 枚举：`feishu`, `dingtalk`, `wecom`, `slack`, `custom` | 
| `webhook_url` | `VARCHAR(512)` | NOT NULL | 回调地址 | 
| `subscribed_events` | `JSONB` | NOT NULL | 订阅事件数组（如 `["preflight_failed", "submission_rejected", "issue_assembled"]`） | 
| `is_active` | `BOOLEAN` | DEFAULT TRUE | 是否启用 | 

### 3.2 自动化沙箱体检引擎（2 张表）

#### 6. `preflight_rules`（Python 校验脚本库）

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `id` | `UUID` | PK | 规则 ID | 
| `publication_id` | `UUID` | FK -> `publications.id`, NULL | 所属刊物（`is_builtin = TRUE` 时为 `NULL`，全站所有刊物均可浏览并克隆） | 
| `code` | `VARCHAR(64)` | NOT NULL | 规则唯一标识码（如 `preset_anti_cross_image_read`） | 
| `name` | `VARCHAR(128)` | NOT NULL | 规则显示名称 | 
| `description` | `TEXT` | NULL | 规则校验逻辑说明 | 
| `target_type` | `VARCHAR(16)` | NOT NULL | 适用对象：`pdf`（版面交付物） 或 `doc`（上游文稿） | 
| `is_builtin` | `BOOLEAN` | DEFAULT FALSE | 是否为官方只读预置模板（`TRUE` 时前端禁止直接修改，仅允许 Clone） | 
| `parent_rule_id` | `UUID` | FK -> `preflight_rules.id`, NULL | 若由某模板克隆而来，记录源规则 ID | 
| `script_code` | `TEXT` | NOT NULL | 完整 Python 脚本源码（必须包含 `def validate(target, context)`） | 
| `default_severity` | `VARCHAR(16)` | DEFAULT 'ERROR' | 默认阻断级别：`ERROR`（阻断流转） / `WARNING`（标黄警告） | 
| `created_by` | `UUID` | FK -> `users.id`, NULL | 创建人 | 
| `updated_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 最后修改时间 | 

#### 7. `preflight_profiles`（预检规则方案包）

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `id` | `UUID` | PK | 方案 ID（如“跨页外封专检方案”、“标准内页方案”） | 
| `publication_id` | `UUID` | FK -> `publications.id` | 所属刊物工作空间 | 
| `name` | `VARCHAR(128)` | NOT NULL | 方案名称 | 
| `target_type` | `VARCHAR(16)` | NOT NULL | `pdf` 或 `doc` | 
| `rules_binding` | `JSONB` | NOT NULL | 绑定的规则集合及覆写参数，例：`[{"rule_id": "...", "severity": "ERROR", "params": {"min_dpi": 300}}]` | 
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 创建时间 | 

### 3.3 上游文稿初审、免登约稿与素材打包（4 张表）

#### 8. `submission_invites`（外部作者免注册约稿链接表）

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `id` | `UUID` | PK | 邀请记录 ID | 
| `publication_id` | `UUID` | FK -> `publications.id` | 所属刊物工作空间 | 
| `token` | `VARCHAR(128)` | UNIQUE, NOT NULL | 高熵随机加密令牌（拼入免登投稿 URL） | 
| `invitee_name` | `VARCHAR(64)` | NULL | 约稿对象备注（如“特约作者-林先生”） | 
| `target_section` | `VARCHAR(64)` | NULL | 预设约稿栏目 | 
| `submission_id` | `UUID` | FK -> `submissions.id`, NULL | 首次投稿后绑定该稿件 ID（后续退修作者可凭同一链接直接上传 `v2`） | 
| `max_uses` | `INT` | DEFAULT 5 | 最大提交/修订次数上限 | 
| `used_count` | `INT` | DEFAULT 0 | 已使用次数 | 
| `expires_at` | `TIMESTAMPTZ` | NOT NULL | 链接过期时间 | 
| `created_by` | `UUID` | FK -> `users.id` | 生成链接的责编/主编 | 
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 创建时间 | 

#### 9. `submissions`（投稿与文稿主表）

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `id` | `UUID` | PK | 稿件 ID | 
| `publication_id` | `UUID` | FK -> `publications.id` | 所属刊物工作空间 | 
| `title` | `VARCHAR(255)` | NOT NULL | 稿件主标题 | 
| `subtitle` | `VARCHAR(255)` | NULL | 副标题 | 
| `author_name` | `VARCHAR(128)` | NOT NULL | 作者署名 | 
| `author_contact` | `VARCHAR(128)` | NULL | 作者联系方式（免登投稿时填写的邮箱/微信） | 
| `author_user_id` | `UUID` | FK -> `users.id`, NULL | 若为内部成员投稿则关联用户 ID | 
| `assigned_editor_id` | `UUID` | FK -> `users.id`, NULL | 负责初审的责任编辑 | 
| `status` | `VARCHAR(32)` | NOT NULL | 状态机：`draft`（草稿） -> `submitted`（待初审） -> `revision_needed`（退修中） -> `under_review`（审校中） -> `text_locked`（已定稿锁定） -> `rejected`（退稿） | 
| `current_version_id` | `UUID` | NULL | 指向最新文稿版本 | 
| `asset_package_key` | `VARCHAR(255)` | NULL | 定稿后自动生成的《排版素材包》ZIP 路径（MinIO） | 
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 投稿时间 | 

#### 10. `submission_versions`（文稿修改历史版本表）

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `id` | `UUID` | PK | 版本 ID | 
| `submission_id` | `UUID` | FK -> `submissions.id` | 所属稿件 | 
| `version_num` | `INT` | NOT NULL | 递增版本号（`1, 2, 3...`） | 
| `source_file_key` | `VARCHAR(255)` | NULL | 原始上传 `.docx`/`.md` 路径 | 
| `clean_markdown` | `TEXT` | NOT NULL | 提取/修订后的标准纯净 Markdown 正文 | 
| `word_count` | `INT` | NOT NULL | 自动统计字数 | 
| `attachments_meta` | `JSONB` | DEFAULT '[]' | 配图元数据数组：`[{"filename": "fig1.jpg", "file_key": "...", "width": 3000, "height": 2000, "caption": "..."}]` | 
| `preflight_report` | `JSONB` | NULL | 文稿沙箱体检结果（字数、原图清晰度检查） | 
| `editor_notes` | `TEXT` | NULL | 本次修改或退修说明 | 
| `created_by` | `UUID` | FK -> `users.id`, NULL | 提交人（免登作者提交时可为 `NULL`） | 
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 提交时间 | 

#### 11. `submission_comments`（文稿审校批注表）

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `id` | `UUID` | PK | 批注 ID | 
| `version_id` | `UUID` | FK -> `submission_versions.id` | 关联文稿版本 | 
| `paragraph_index` | `INT` | NULL | 定位段落序号（全文批注则为 `NULL`） | 
| `quote_text` | `TEXT` | NULL | 划选引用的原文片段 | 
| `comment` | `TEXT` | NOT NULL | 审稿意见 | 
| `is_resolved` | `BOOLEAN` | DEFAULT FALSE | 是否已处理销项 | 
| `author_id` | `UUID` | FK -> `users.id` | 批注人 | 
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 创建时间 | 

### 3.4 刊期大纲、四类坑位与版面交付（3 张表）

#### 12. `issues`（刊期主表）

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `id` | `UUID` | PK | 刊期 ID | 
| `publication_id` | `UUID` | FK -> `publications.id` | 所属刊物工作空间 | 
| `name` | `VARCHAR(128)` | NOT NULL | 刊期名称（如“2026 冬季刊”） | 
| `issue_code` | `VARCHAR(32)` | NOT NULL | 刊号编码（同一刊物内唯一，如 `VOL.12`） | 
| `status` | `VARCHAR(32)` | NOT NULL | 状态机：`planning`（筹划排期） -> `in_production`（排版审校中） -> `ready_to_publish`（待合刊签发） -> `archived`（已成刊归档） | 
| `page_width_mm` | `NUMERIC(6,2)` | DEFAULT 210.00 | 单页净尺寸宽度（mm） | 
| `page_height_mm` | `NUMERIC(6,2)` | DEFAULT 297.00 | 单页净尺寸高度（mm） | 
| `bleed_mm` | `NUMERIC(4,2)` | DEFAULT 3.00 | 标准出血位（mm） | 
| `spine_width_mm` | `NUMERIC(5,2)` | DEFAULT 0.00 | 书脊厚度（mm，用于跨页封面总宽校验） | 
| `toc_mode` | `VARCHAR(32)` | DEFAULT 'auto_render' | 目录生成模式：`auto_render`（全自动渲染） / `indd_placeholder`（美编精排+页码回填） | 
| `editorial_board_meta` | `JSONB` | DEFAULT '{}' | 本期编委会与版权页元数据（主编、责编、美编名单等） | 
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 创建时间 | 

#### 13. `issue_slots`（刊期四类版面坑位表 —— 电子落版图核心表）

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `id` | `UUID` | PK | 坑位 ID | 
| `issue_id` | `UUID` | FK -> `issues.id` | 所属刊期 | 
| `sort_order` | `INT` | NOT NULL | 落版图全局排序权重（拖拽调序时批量更新） | 
| `section_name` | `VARCHAR(64)` | NOT NULL | 所属栏目名（如“卷首”、“槐下清谈”、“风物志”） | 
| `slot_type` | `VARCHAR(32)` | NOT NULL | 四类坑位：`cover`（外封）, `front_matter`（前置功能页）, `toc`（目录）, `article`（正文栏目） | 
| `cover_position` | `VARCHAR(16)` | NULL | 仅 `cover` 有效：`C1`, `C2`, `C3`, `C4`, `FULL_SPREAD`（跨页大展开） | 
| `delivery_structure_mode` | `VARCHAR(32)` | DEFAULT 'standard' | 交稿结构规范：`standard`（标准直排） / `p1_blank_p2_cond_cover`（单份 PDF 中 `P1` 留空占位、`P2` 为左页条件过渡封面、`P3` 起右页跨页正文，合刊时按奇偶性自动丢弃 `P1` 并决定保留 `P2..Pn` 或仅取 `P3..Pn`） | 
| `expected_pages` | `INT` | NOT NULL | 预计占页数（开启 `p1_blank_p2_cond_cover` 时指正文基础页数，若触发保留 `P2` 封面则实际自动 `+1P`） | 
| `count_page_number` | `BOOLEAN` | DEFAULT TRUE | 是否计入内芯连续页码偏移（`cover` 恒为 `FALSE`，`front_matter` 为 `TRUE`） | 
| `suppress_page_number` | `BOOLEAN` | DEFAULT FALSE | 合刊时是否从内容流移除母版 `{{PAGE}}` 占位符不印页码（扉页/版权页设为 `TRUE` 占页不印码） | 
| `include_in_toc` | `BOOLEAN` | DEFAULT TRUE | 是否自动提取进入全刊目录 | 
| `submission_id` | `UUID` | FK -> `submissions.id`, NULL | 绑定的已定稿文稿 ID | 
| `designer_id` | `UUID` | FK -> `users.id`, NULL | 负责排版的美编 | 
| `preflight_profile_id` | `UUID` | FK -> `preflight_profiles.id`, NULL | 绑定的预检规则方案包 | 
| `status` | `VARCHAR(32)` | NOT NULL | 状态机：`empty` -> `assigned` -> `preflight_running` -> `preflight_failed` -> `in_proofreading` -> `layout_revision` -> `approved` | 
| `computed_start_page` | `INT` | NULL | 落版图锁定后动态计算出的内芯起始物理页码 | 
| `current_delivery_id` | `UUID` | NULL | 指向最新一次上传的版面交付记录 | 

#### 14. `slot_deliveries` & `proofread_annotations`（版面多版本交付与坐标批注闭环）

* **`slot_deliveries`（版面多版本交付表）**

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `id` | `UUID` | PK | 交付版本 ID | 
| `slot_id` | `UUID` | FK -> `issue_slots.id` | 所属坑位 | 
| `version_num` | `INT` | NOT NULL | 递增版本号（`v1, v2, v3...`） | 
| `source_type` | `VARCHAR(24)` | NOT NULL | `pdf` 或 `indd_archive` | 
| `source_file_key` | `VARCHAR(255)` | NOT NULL | 原始上传文件 MinIO 路径 | 
| `normalized_pdf_key` | `VARCHAR(255)` | NULL | 标准化/InDesign 转换后的印刷 PDF 路径 | 
| `thumbnails_meta` | `JSONB` | DEFAULT '[]' | 各页高清缩略图路径数组（供落版图墙展示） | 
| `geometry_meta` | `JSONB` | NULL | `PyMuPDF` 提取的文本行/块坐标、图片坐标与 DPI 结构化数据（含 `{{PAGE}}` 页码占位符包围盒及原文本色值，供沙箱与合刊回填复用） | 
| `preflight_report` | `JSONB` | NULL | 沙箱体检报告数组：`[{"rule_code": "...", "level": "ERROR", "page": 2, "bbox": [...], "message": "...", "suggestion": "..."}]` | 
| `preflight_passed` | `BOOLEAN` | DEFAULT FALSE | 是否零 `ERROR` 通过机器体检 | 
| `uploaded_by` | `UUID` | FK -> `users.id` | 上传美编 | 
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 上传时间 | 

* **`proofread_annotations`（版面坐标批注与销项表）**

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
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

#### 15. `issue_exports`（整刊拼版导出历史表）

| 字段名 | 类型 | 约束 | 说明 | 
| ----- | ----- | ----- | ----- | 
| `id` | `UUID` | PK | 导出记录 ID | 
| `issue_id` | `UUID` | FK -> `issues.id` | 所属刊期 | 
| `version_label` | `VARCHAR(64)` | NOT NULL | 版本标签（如“一校清样合刊”、“最终印厂定稿”） | 
| `cover_print_pdf_key` | `VARCHAR(255)` | NULL | 独立跨页外封印刷级 PDF（含书脊与出血） | 
| `inner_print_pdf_key` | `VARCHAR(255)` | NOT NULL | 内芯印刷级 PDF（保留 3mm 出血、CMYK、已替换母版页码占位符与生成目录） | 
| `digital_reader_pdf_key` | `VARCHAR(255)` | NOT NULL | 电子传阅一体化 PDF（含 `C1~C4`、裁出血、150dpi 压缩与书签） | 
| `toc_snapshot` | `JSONB` | NOT NULL | 导出时刻的全刊目录与页码快照 | 
| `created_by` | `UUID` | FK -> `users.id` | 触发合成的主编 | 
| `created_at` | `TIMESTAMPTZ` | DEFAULT NOW() | 导出时间 | 

## 4. 核心性能优化索引设计

1. **`idx_pub_members_lookup`**：建立于 `publication_members (user_id, publication_id)`，每次 API 请求鉴权时毫秒级判定用户所属刊物及岗位角色权限。

2. **`idx_submissions_pub_status`**：建立于 `submissions (publication_id, status, created_at DESC)`，支撑各刊物投稿池按状态高速筛选与隔离查询。

3. **`idx_issue_slots_flatplan`**：建立于 `issue_slots (issue_id, sort_order)`，保障主编打开电子落版图墙时，按页序毫秒级拉取全刊 40+ 个坑位状态与最新缩略图。

4. **`idx_slot_deliveries_version`**：建立于 `slot_deliveries (slot_id, version_num DESC)`，支持审校界面秒级定位最新版本及相邻版本（如 `v1` vs `v2`）进行半透明叠图对比。

5. **`idx_annotations_open_check`**：建立于 `proofread_annotations (delivery_id, status)`，合刊前一键检查全刊是否仍有未销项的 `open` 批注，防止漏改出刊。