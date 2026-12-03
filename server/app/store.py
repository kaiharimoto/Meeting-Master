"""In-memory job store with per-job JSON persistence.

Deliberately no database: jobs live in a dict and each job persists itself to
DATA_DIR/<id>/job.json so the record survives a server restart. On startup,
load_all() re-reads every job.json; anything that was mid-pipeline when the
process died is marked failed (the worker queue is not persisted).
"""

import logging
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from .config import Settings
from .models import JobRecord, JobState, MeetingMeta

log = logging.getLogger(__name__)

# States a job can legitimately be in after a restart.
_TERMINAL_STATES = frozenset(
    {JobState.ready, JobState.pdf_received, JobState.emailed, JobState.failed}
)


def _utcnow_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class JobStore:
    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self._jobs: dict[str, JobRecord] = {}
        # Optional observer invoked after every create/update — the event
        # broker hooks in here so monitoring UIs see changes live. Failures
        # are swallowed: telemetry must never break the pipeline.
        self.on_change = None

    @property
    def data_dir(self) -> Path:
        return self._settings.data_dir

    def job_dir(self, job_id: str) -> Path:
        return self.data_dir / job_id

    def create(self, meeting: MeetingMeta) -> JobRecord:
        now = _utcnow_iso()
        # Timestamp prefix keeps directories sorted by creation time; the uuid
        # suffix disambiguates jobs created within the same second.
        job_id = f"{datetime.now(timezone.utc):%Y%m%d-%H%M%S}-{uuid4().hex[:6]}"
        record = JobRecord(
            id=job_id,
            state=JobState.queued,
            createdAt=now,
            updatedAt=now,
            meeting=meeting,
        )
        self.job_dir(job_id).mkdir(parents=True, exist_ok=True)
        self._jobs[job_id] = record
        self.save(record)
        self._notify(record)
        return record

    def save(self, record: JobRecord) -> None:
        path = self.job_dir(record.id) / "job.json"
        path.write_text(record.model_dump_json(indent=2), encoding="utf-8")

    def update(self, record: JobRecord, **changes) -> JobRecord:
        """Apply field changes, bump updatedAt, persist."""
        for field, value in changes.items():
            setattr(record, field, value)
        record.updatedAt = _utcnow_iso()
        self.save(record)
        self._notify(record)
        return record

    def _notify(self, record: JobRecord) -> None:
        if self.on_change is None:
            return
        try:
            self.on_change(record)
        except Exception:
            log.debug("Job on_change observer failed", exc_info=True)

    def get(self, job_id: str) -> JobRecord | None:
        return self._jobs.get(job_id)

    def list(self) -> list[JobRecord]:
        """All jobs, newest first. createdAt has only second precision, so
        insertion order (dicts preserve it) breaks ties between jobs created
        within the same second."""
        indexed = enumerate(self._jobs.values())
        ordered = sorted(indexed, key=lambda p: (p[1].createdAt, p[0]), reverse=True)
        return [record for _, record in ordered]

    def load_all(self) -> None:
        """Scan DATA_DIR/*/job.json into memory (called once at startup)."""
        if not self.data_dir.exists():
            return
        for job_file in sorted(self.data_dir.glob("*/job.json")):
            try:
                record = JobRecord.model_validate_json(
                    job_file.read_text(encoding="utf-8")
                )
            except Exception:  # corrupted/foreign file — skip, don't crash startup
                log.warning("Skipping unreadable job file %s", job_file, exc_info=True)
                continue
            if record.state not in _TERMINAL_STATES:
                # The in-flight work (queue position, subprocesses) is gone.
                record.state = JobState.failed
                # Said by stage: past the transcript, the recording's work is
                # safe and Retry AI redoes only the notes; "re-upload" there
                # sent the owner to redo an hour of transcription for nothing.
                if record.transcript is not None:
                    record.error = (
                        "The home server restarted while writing the notes. The "
                        "transcript is safe: press Retry AI."
                    )
                else:
                    record.error = (
                        "The home server restarted before the recording was "
                        "transcribed. Upload it again."
                    )
                record.updatedAt = _utcnow_iso()
                self._jobs[record.id] = record
                self.save(record)
            else:
                self._jobs[record.id] = record
        log.info("Loaded %d job(s) from %s", len(self._jobs), self.data_dir)
