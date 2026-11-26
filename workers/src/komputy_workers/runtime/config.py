import sys
from pathlib import Path

from pydantic import ValidationError, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_BACKEND_ENV = Path(__file__).resolve().parents[4] / ".env"  # backend/.env shared with the API


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=(_BACKEND_ENV, ".env"), extra="ignore")

    ENV: str | None = None
    NODE_ENV: str = "development"
    DATABASE_URL: str = "postgresql+psycopg://komputy:komputy@localhost:5450/komputy"
    REDIS_URL: str = "redis://localhost:6450/0"
    S3_ENDPOINT: str = "http://localhost:9050"
    S3_REGION: str = "us-east-1"
    S3_ACCESS_KEY: str = "komputy"
    S3_SECRET_KEY: str = "komputy-secret"  # noqa: S105 -- local MinIO default
    S3_BUCKET: str = "komputy"
    DB_POOL_MAX: int = 5
    BULLMQ_PREFIX: str = "komputy"
    WORKER_NAME: str = "py-worker"
    GIT_SHA: str | None = None
    APP_URL: str = "http://localhost:3000"  # web origin for links in emails (same as the API's APP_URL)

    @field_validator("DATABASE_URL")
    @classmethod
    def _psycopg_driver(cls, v: str) -> str:
        # The shared .env uses the Node form (postgres://); SQLAlchemy needs an explicit driver.
        for prefix in ("postgres://", "postgresql://"):
            if v.startswith(prefix):
                return "postgresql+psycopg://" + v[len(prefix) :]
        if not v.startswith("postgresql+psycopg://"):
            raise ValueError("DATABASE_URL must be a postgres URL")
        return v

    @field_validator("REDIS_URL")
    @classmethod
    def _redis_scheme(cls, v: str) -> str:
        if not v.startswith(("redis://", "rediss://")):
            raise ValueError("REDIS_URL must start with redis:// or rediss://")
        return v

    @model_validator(mode="after")
    def _prod_requires_connections(self) -> "Settings":
        # Production must never fall back to the local docker defaults above.
        if (self.ENV or self.NODE_ENV) == "production":
            missing = [k for k in _PROD_REQUIRED if k not in self.model_fields_set]
            if missing:
                raise ValueError(f"production requires {', '.join(missing)}")
        return self


_PROD_REQUIRED = (
    "DATABASE_URL",
    "REDIS_URL",
    "S3_ENDPOINT",
    "S3_REGION",
    "S3_ACCESS_KEY",
    "S3_SECRET_KEY",
    "S3_BUCKET",
)

try:
    settings = Settings()  # validated at import, i.e. at boot
except ValidationError as e:
    sys.exit(f"komputy-worker: invalid environment\n{e}")
