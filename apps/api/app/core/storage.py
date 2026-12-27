from __future__ import annotations

import io
import json
import logging
import re
from functools import lru_cache
from typing import Any
from urllib.parse import quote

import boto3
from botocore.client import Config
from botocore.exceptions import ClientError

from app.core.config import get_settings

logger = logging.getLogger(__name__)


class S3StorageService:
    """MinIO / S3 storage client supporting three lifecycle buckets and HTTPS presigned URLs."""

    def __init__(self) -> None:
        self.settings = get_settings()
        base_config = Config(
            signature_version="s3v4",
            s3={"addressing_style": "path"},
            connect_timeout=10,
            read_timeout=120,
        )
        # Internal client for server-side reads/writes/bucket operations
        self.client = boto3.client(
            "s3",
            endpoint_url=self.settings.s3_internal_endpoint,
            aws_access_key_id=self.settings.s3_access_key,
            aws_secret_access_key=self.settings.s3_secret_key,
            region_name=self.settings.s3_region,
            config=base_config,
        )
        # Public client using S3_PUBLIC_ENDPOINT so SigV4 Host matches https://storage.sop.hpdnya.com
        self.public_client = boto3.client(
            "s3",
            endpoint_url=self.settings.s3_public_endpoint,
            aws_access_key_id=self.settings.s3_access_key,
            aws_secret_access_key=self.settings.s3_secret_key,
            region_name=self.settings.s3_region,
            config=base_config,
        )

    @property
    def bucket_archive(self) -> str:
        return self.settings.s3_bucket_archive

    @property
    def bucket_drafts(self) -> str:
        return self.settings.s3_bucket_drafts

    @property
    def bucket_cache(self) -> str:
        return self.settings.s3_bucket_cache

    def ensure_buckets(self) -> None:
        """Create the 3 Sophora lifecycle buckets and configure ILM / public cache read policy."""
        buckets = [self.bucket_archive, self.bucket_drafts, self.bucket_cache]
        existing = {b["Name"] for b in self.client.list_buckets().get("Buckets", [])}

        for bucket in buckets:
            if bucket not in existing:
                try:
                    self.client.create_bucket(Bucket=bucket)
                    logger.info("Created MinIO bucket: %s", bucket)
                except ClientError as exc:
                    code = exc.response.get("Error", {}).get("Code", "")
                    if code not in {"BucketAlreadyOwnedByYou", "BucketAlreadyExists"}:
                        raise

        # Configure ILM lifecycle on sophora-cache (60 days expiration)
        try:
            self.client.put_bucket_lifecycle_configuration(
                Bucket=self.bucket_cache,
                LifecycleConfiguration={
                    "Rules": [
                        {
                            "ID": "expire-cache-60d",
                            "Filter": {"Prefix": ""},
                            "Status": "Enabled",
                            "Expiration": {"Days": 60},
                        }
                    ]
                },
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("Failed to set lifecycle on %s: %s", self.bucket_cache, exc)

        # Configure anonymous read-only policy on sophora-cache for fast thumbnail rendering
        cache_policy = {
            "Version": "2012-10-17",
            "Statement": [
                {
                    "Effect": "Allow",
                    "Principal": {"AWS": ["*"]},
                    "Action": ["s3:GetObject"],
                    "Resource": [f"arn:aws:s3:::{self.bucket_cache}/*"],
                }
            ],
        }
        try:
            self.client.put_bucket_policy(
                Bucket=self.bucket_cache,
                Policy=json.dumps(cache_policy),
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("Failed to set read policy on %s: %s", self.bucket_cache, exc)

        # Try setting bucket CORS if supported (MinIO also respects MINIO_API_CORS_ALLOW_ORIGIN)
        cors_origins = [
            origin
            for origin in dict.fromkeys(
                [*self.settings.cors_origin_list, self.settings.app_url.rstrip("/")]
            )
            if origin and origin != "*"
        ]
        cors_config = {
            "CORSRules": [
                {
                    "AllowedHeaders": ["*"],
                    "AllowedMethods": ["GET", "PUT", "POST", "HEAD", "DELETE"],
                    "AllowedOrigins": cors_origins,
                    "ExposeHeaders": ["ETag", "Content-Length", "Content-Type"],
                    "MaxAgeSeconds": 3600,
                }
            ]
        }
        for bucket in buckets:
            try:
                self.client.put_bucket_cors(Bucket=bucket, CORSConfiguration=cors_config)
            except Exception:  # noqa: BLE001
                # MinIO configures global CORS via MINIO_API_CORS_ALLOW_ORIGIN
                pass

    def put_bytes(
        self,
        bucket: str,
        key: str,
        data: bytes,
        content_type: str = "application/octet-stream",
    ) -> int:
        self.client.put_object(
            Bucket=bucket,
            Key=key,
            Body=data,
            ContentType=content_type,
        )
        return len(data)

    def get_bytes(self, bucket: str, key: str) -> bytes:
        resp = self.client.get_object(Bucket=bucket, Key=key)
        body = resp["Body"]
        try:
            return body.read()
        finally:
            body.close()

    def download_to_file(self, bucket: str, key: str, local_path: str) -> None:
        self.client.download_file(bucket, key, local_path)

    def upload_file(
        self,
        bucket: str,
        key: str,
        local_path: str,
        content_type: str = "application/octet-stream",
    ) -> None:
        self.client.upload_file(
            local_path,
            bucket,
            key,
            ExtraArgs={"ContentType": content_type},
        )

    def copy_object(
        self,
        src_bucket: str,
        src_key: str,
        dst_bucket: str,
        dst_key: str,
    ) -> None:
        self.client.copy_object(
            Bucket=dst_bucket,
            Key=dst_key,
            CopySource={"Bucket": src_bucket, "Key": src_key},
        )

    def head_object(self, bucket: str, key: str) -> dict[str, Any]:
        return self.client.head_object(Bucket=bucket, Key=key)

    def object_exists(self, bucket: str, key: str) -> bool:
        try:
            self.client.head_object(Bucket=bucket, Key=key)
            return True
        except ClientError:
            return False

    def delete_object(self, bucket: str, key: str) -> None:
        try:
            self.client.delete_object(Bucket=bucket, Key=key)
        except ClientError as exc:
            code = exc.response.get("Error", {}).get("Code", "")
            if code not in {"NoSuchKey", "404"}:
                logger.warning("Failed to delete S3 object %s/%s: %s", bucket, key, exc)

    def presign_put(
        self,
        bucket: str,
        key: str,
        content_type: str = "application/octet-stream",
        expires_in: int = 3600,
    ) -> str:
        return self.public_client.generate_presigned_url(
            "put_object",
            Params={
                "Bucket": bucket,
                "Key": key,
                "ContentType": content_type,
            },
            ExpiresIn=expires_in,
        )

    def presign_get(
        self,
        bucket: str,
        key: str,
        expires_in: int = 3600,
        download_filename: str | None = None,
        response_content_type: str | None = None,
        inline: bool = False,
    ) -> str:
        params: dict[str, Any] = {"Bucket": bucket, "Key": key}
        if download_filename:
            # Strip directory components and header control characters to prevent CRLF/header injection
            clean_name = re.sub(
                r"[\r\n\x00-\x1f\x7f]+",
                "",
                download_filename.replace("\\", "/").rsplit("/", 1)[-1],
            ).strip()
            if not clean_name:
                clean_name = "download"
            ascii_fallback = (
                re.sub(r"[^\x20-\x7e]+", "_", clean_name)
                .replace('"', "")
                .replace("\\", "")
                .replace(";", "_")
                .strip("_ ")
            )
            if not ascii_fallback or ascii_fallback.startswith("."):
                raw_ext = clean_name.rsplit(".", 1)[-1] if "." in clean_name else ""
                safe_ext = re.sub(r"[^a-zA-Z0-9]+", "", raw_ext)[:16]
                ascii_fallback = f"download.{safe_ext}" if safe_ext else "download"
            encoded = quote(clean_name, safe="")
            disp = "inline" if inline else "attachment"
            params["ResponseContentDisposition"] = (
                f"{disp}; filename=\"{ascii_fallback}\"; filename*=UTF-8''{encoded}"
            )
        elif inline:
            params["ResponseContentDisposition"] = "inline"
        if response_content_type:
            params["ResponseContentType"] = re.sub(r"[\r\n\x00-\x1f\x7f]+", "", response_content_type)
        return self.public_client.generate_presigned_url(
            "get_object",
            Params=params,
            ExpiresIn=expires_in,
        )

    def public_cache_url(self, key: str) -> str:
        base = self.settings.s3_public_endpoint.rstrip("/")
        safe_key = quote(key.lstrip("/"), safe="/")
        return f"{base}/{self.bucket_cache}/{safe_key}"

    def upload_stream(
        self,
        bucket: str,
        key: str,
        stream: io.BytesIO,
        content_type: str = "application/octet-stream",
    ) -> int:
        data = stream.getvalue()
        return self.put_bytes(bucket, key, data, content_type)


@lru_cache
def get_storage() -> S3StorageService:
    return S3StorageService()
