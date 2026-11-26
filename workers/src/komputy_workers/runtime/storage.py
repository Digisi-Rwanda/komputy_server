import tempfile
from pathlib import Path
from typing import Any

import aioboto3
from botocore.config import Config

from komputy_workers.runtime.config import settings

_session = aioboto3.Session()


def _client() -> Any:  # aioboto3 ships no usable stubs
    return _session.client(
        "s3",
        endpoint_url=settings.S3_ENDPOINT,
        region_name=settings.S3_REGION,
        aws_access_key_id=settings.S3_ACCESS_KEY,
        aws_secret_access_key=settings.S3_SECRET_KEY,
        # Path style for MinIO; checksums only when required (R2, region "auto", rejects some optional ones).
        config=Config(
            s3={"addressing_style": "path"},
            request_checksum_calculation="when_required",
            response_checksum_validation="when_required",
        ),
    )


async def get_bytes(key: str) -> bytes:
    async with _client() as s3:
        obj = await s3.get_object(Bucket=settings.S3_BUCKET, Key=key)
        return await obj["Body"].read()


async def put_bytes(key: str, data: bytes, content_type: str = "application/octet-stream") -> None:
    async with _client() as s3:
        await s3.put_object(Bucket=settings.S3_BUCKET, Key=key, Body=data, ContentType=content_type)


async def download_to_temp(key: str) -> Path:
    """Stream an object to a temp file (caller deletes it)."""
    fd, name = tempfile.mkstemp(suffix=Path(key).suffix)
    async with _client() as s3:
        obj = await s3.get_object(Bucket=settings.S3_BUCKET, Key=key)
        with open(fd, "wb") as f:  # noqa: ASYNC230 -- shortcut: sync writes per chunk, fine for MB-size uploads; switch to aiofiles if it shows in profiles
            async for chunk in obj["Body"].iter_chunks():
                f.write(chunk)
    return Path(name)


async def delete_prefix(prefix: str) -> int:
    """Delete every object under prefix; returns the count. Idempotent."""
    n = 0
    async with _client() as s3:
        pages = s3.get_paginator("list_objects_v2").paginate(Bucket=settings.S3_BUCKET, Prefix=prefix)
        async for page in pages:
            keys = [{"Key": o["Key"]} for o in page.get("Contents", [])]
            if keys:
                await s3.delete_objects(Bucket=settings.S3_BUCKET, Delete={"Objects": keys, "Quiet": True})
                n += len(keys)
    return n
