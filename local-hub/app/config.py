from pydantic_settings import BaseSettings, SettingsConfigDict


class HubSettings(BaseSettings):
    """Runtime configuration for the optional Local LAN Sync Hub."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    CLOUD_BASE_URL: str = "http://127.0.0.1:8000"
    HUB_TOKEN: str = ""
    DEVICE_ID: str = "local-hub-01"
    DB_PATH: str = "./hub_data.db"
    JWT_SECRET_KEY: str = "dev-secret-change-in-production-32bytes-minimum"
    JWT_ALGORITHM: str = "HS256"
    SYNC_INTERVAL_SECONDS: int = 15
    ALLOW_ORIGINS: list[str] = ["*"]


settings = HubSettings()
