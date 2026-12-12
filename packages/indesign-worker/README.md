# Sophora Press Windows InDesign 辅助转换节点（可选 Phase 4）

该节点部署在安装了正版 Adobe InDesign 的内网 Windows 11 / Windows Server 机器上，仅监听 Celery 的 `queue_indesign` 队列，负责将美编直传的 `.indd` 打包压缩包静默导出为含 3mm 出血的标准印刷 PDF，并自动回传 MinIO 触发 Linux 沙箱体检。

## 启动方式

```powershell
set CELERY_BROKER_URL=redis://:<REDIS_PASSWORD>@<SERVER_IP>:16379/0
set S3_PUBLIC_ENDPOINT=https://storage.sop.hpdnya.com
set S3_ACCESS_KEY=sophora_minio
set S3_SECRET_KEY=<MINIO_ROOT_PASSWORD>
celery -A worker.app worker -Q queue_indesign --pool=solo --loglevel=info
```
