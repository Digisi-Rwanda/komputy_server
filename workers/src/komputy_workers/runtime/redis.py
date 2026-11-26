from redis.asyncio import Redis

from komputy_workers.runtime.config import settings

redis = Redis.from_url(settings.REDIS_URL)
