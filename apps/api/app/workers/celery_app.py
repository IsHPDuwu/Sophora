from __future__ import annotations

from celery import Celery
from kombu import Queue

from app.core.config import get_settings

settings = get_settings()

celery_app = Celery(
    "sophora",
    broker=settings.celery_broker_url,
    backend=settings.celery_result_backend,
    include=[
        "app.workers.tasks_preflight",
        "app.workers.tasks_assembly",
    ],
)

celery_app.conf.update(
    task_serializer="json",
    accept_content=["json"],
    result_serializer="json",
    timezone="Asia/Shanghai",
    enable_utc=True,
    task_track_started=True,
    result_expires=86400,
    worker_prefetch_multiplier=1,
    broker_connection_retry_on_startup=True,
    task_soft_time_limit=600,
    task_time_limit=660,
    worker_max_tasks_per_child=100,
    task_queues=(
        Queue("queue_default", routing_key="queue_default"),
        Queue("queue_preflight", routing_key="queue_preflight"),
        Queue("queue_assembly", routing_key="queue_assembly"),
        Queue("queue_indesign", routing_key="queue_indesign"),
    ),
    task_default_queue="queue_default",
    task_default_routing_key="queue_default",
    task_routes={
        "app.workers.tasks_preflight.*": {
            "queue": "queue_preflight",
            "routing_key": "queue_preflight",
        },
        "app.workers.tasks_assembly.*": {
            "queue": "queue_assembly",
            "routing_key": "queue_assembly",
        },
        "sophora.indesign.convert": {
            "queue": "queue_indesign",
            "routing_key": "queue_indesign",
        },
    },
)
