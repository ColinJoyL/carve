from __future__ import annotations

from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="CARVE_", env_file=".env", extra="ignore")

    storage_root: Path = Path("/data/carve/storage")
    weights_root: Path = Path("/data/carve/weights")
    hf_cache: Path = Path("/data/hf_cache")

    device: str = "cuda"
    sam2_checkpoint: str = "facebook/sam2.1-hiera-large"
    # HQ-SAM 2 (SysCV fork). When the file exists, prompted segmentation can
    # opt in to a higher-quality predictor that rejects bright-background
    # false positives more reliably. Set to None to disable.
    sam_hq_checkpoint: str | None = "/data/carve/weights/sam2.1_hq_hiera_large.pt"
    sam_hq_config: str = "configs/sam2.1/sam2.1_hq_hiera_l.yaml"
    vitmatte_checkpoint: str = "hustvl/vitmatte-small-composition-1k"

    # Per-file cap. Pinned high enough that a short 4K mp4 (~500 MB) fits
    # without rejection — ffmpeg downsamples to JPEG frames immediately so
    # disk pressure is bounded by MAX_VIDEO_FRAMES, not by the raw upload.
    max_upload_mb: int = 2048
    job_history_limit: int = 500
    # Job sidecar TTL (days). At startup, JSON files + output dirs older
    # than this are pruned. Storage grows unbounded otherwise — every Run
    # button click is a new directory. Set to 0 to disable.
    job_ttl_days: int = 14

    def ensure_dirs(self) -> None:
        for p in (self.storage_root, self.weights_root, self.hf_cache):
            p.mkdir(parents=True, exist_ok=True)
        for sub in ("plates", "jobs", "outputs"):
            (self.storage_root / sub).mkdir(parents=True, exist_ok=True)


settings = Settings()
