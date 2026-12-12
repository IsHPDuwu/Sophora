from __future__ import annotations

from pydantic import BaseModel


class MessageResponse(BaseModel):
    message: str


class PresignedUploadResponse(BaseModel):
    upload_url: str
    bucket: str
    file_key: str
    content_type: str
    expires_in: int = 3600


class PresignedDownloadResponse(BaseModel):
    download_url: str
    expires_in: int = 3600
