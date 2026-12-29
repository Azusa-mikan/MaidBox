from __future__ import annotations

import asyncio
import contextvars
import inspect
import json
import logging
import math
import os
import sys
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime, tzinfo
from functools import lru_cache
from pathlib import Path
from typing import Protocol, cast
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from croniter import croniter

from ._context import EventContext, TelegramError, current_event
from ._services import _activate_services, _scope, _write_atomic

__all__ = ["Job", "scheduler"]

_Callback = Callable[[], Awaitable[object]]
_BUSY_RETRY_DELAYS = (1, 2, 4)


class _Background(Protocol):
    async def wait_background_ready(self, plugin_id: str) -> None: ...

    async def request_background(self, plugin_id: str, task: str) -> None: ...


@dataclass(frozen=True, slots=True)
class Job:
    id: str
    next_run: datetime | None
    persistent: bool
    cron: str | None = None
    interval: float | None = None
    run_at: datetime | None = None


@dataclass(slots=True)
class _Scheduled:
    job: Job
    callback: _Callback | None
    target: tuple[str, str] | None
    token: str = field(default_factory=lambda: uuid4().hex)
    timer: asyncio.Task[None] | None = None
    accepted: bool = False

    @property
    def pending(self) -> bool:
        return self.job.persistent and not self.accepted


@dataclass(slots=True)
class _Jobs:
    plugin_id: str
    path: Path
    runtime: _Background
    entries: dict[str, _Scheduled] = field(default_factory=dict)
    tokens: dict[str, _Scheduled] = field(default_factory=dict)
    running: set[str] = field(default_factory=set)
    timers: set[asyncio.Task[None]] = field(default_factory=set)
    active: bool = True

    def write(self, changed: str, new: _Scheduled | None) -> None:
        unchanged = (entry for job_id, entry in self.entries.items() if job_id != changed)
        records = [_record(entry) for entry in unchanged if entry.pending]
        if new is not None and new.pending:
            records.append(_record(new))
        _write_atomic(self.path, json.dumps(records, ensure_ascii=False, allow_nan=False).encode("utf-8"))

    def put(self, job_id: str, new: _Scheduled | None, *, persist: bool = True) -> None:
        old = self.entries.get(job_id)
        if persist and ((old is not None and old.pending) or (new is not None and new.pending)):
            self.write(job_id, new)
        if old is not None:
            self.entries.pop(job_id)
            self.tokens.pop(old.token)
            if old.timer is not None and old.timer is not asyncio.current_task():
                old.timer.cancel()
        if new is not None:
            self.entries[job_id] = self.tokens[new.token] = new
            if new.callback is not None:
                # A timer must not inherit the scheduling event or any plugin task context.
                context = contextvars.Context()
                new.timer = asyncio.create_task(_tick(self, new), context=context)
                self.timers.add(new.timer)
                new.timer.add_done_callback(self.timers.discard, context=context)


_states: dict[str, _Jobs] = {}


def _event() -> EventContext:
    event = current_event.get()
    if event is None:
        raise TelegramError("EVENT_CLOSED", "Scheduler requires an active bridge event")
    event._check_active()
    return event


@lru_cache(maxsize=1)
def _local_timezone() -> tzinfo:
    tz = os.environ.get("TZ", "").removeprefix(":")
    if tz and not tz.startswith("/"):
        try:
            return ZoneInfo(tz)
        except ZoneInfoNotFoundError:
            pass
    else:
        try:
            with open(tz or "/etc/localtime", "rb") as stream:
                return ZoneInfo.from_file(stream)
        except (OSError, ValueError):
            pass
    return datetime.now().astimezone().tzinfo or UTC


def _cron_next(expression: str, start: float) -> datetime:
    if len(expression.split()) not in (5, 6):
        raise ValueError("Expected a five-field cron or a six-field cron with seconds first")
    base = datetime.fromtimestamp(start, _local_timezone())
    iterator = croniter(expression, base, second_at_beginning=True)
    return datetime.fromtimestamp(iterator.get_next(float), UTC)


def _seconds(value: object, *, minimum: float = 0) -> float:
    error = f"Expected a finite number of seconds >= {minimum}"
    if type(value) not in (int, float):
        raise ValueError(error)
    try:
        seconds = float(value)
    except OverflowError as exc:
        raise ValueError(error) from exc
    if not math.isfinite(seconds) or seconds < minimum:
        raise ValueError(error)
    return seconds


def _job_id(value: str) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > 256 or not value.isprintable():
        raise ValueError("Expected a nonempty printable job ID (up to 256 characters)")
    return value


def _new_job(job_id: str, persistent: bool, *, cron: str | None = None, interval: float | None = None,
             delay: float | None = None, run_at: datetime | None = None) -> Job:
    if sum(value is not None for value in (cron, interval, delay, run_at)) != 1:
        raise ValueError("Specify exactly one of cron, interval, delay, or run_at")
    if type(persistent) is not bool:
        raise TypeError("persistent must be a bool")
    now = time.time()
    if cron is not None:
        next_run = _cron_next(cron, now)
    elif interval is not None:
        interval = _seconds(interval, minimum=0.001)
        next_run = datetime.fromtimestamp(now + interval, UTC)
    else:
        if delay is not None:
            run_at = datetime.fromtimestamp(now + _seconds(delay), UTC)
        else:
            if not isinstance(run_at, datetime) or run_at.utcoffset() is None:
                raise ValueError("run_at requires a timezone-aware datetime")
            run_at = run_at.astimezone(UTC)
        next_run = run_at
    return Job(_job_id(job_id), next_run, persistent, cron, interval, run_at)


def _owned_callback(module: str, name: str) -> _Callback | None:
    scope = _scope()
    namespace = f"maidbox_plugins.{scope.id}"
    loaded = sys.modules.get(module)
    if (loaded is None or not name.isidentifier()
            or not (module == namespace or module.startswith(f"{namespace}."))):
        return None
    origin = vars(loaded).get("__file__")
    if not isinstance(origin, str):
        return None
    entry, source = scope.entry.resolve(), Path(origin).resolve()
    if source != entry and not (entry.name == "__init__.py" and source.is_relative_to(entry.parent)):
        return None
    callback = vars(loaded).get(name)
    if inspect.iscoroutinefunction(callback) and callback.__module__ == module and callback.__qualname__ == name:
        return callback
    return None


def _validate_callback(callback: _Callback, persistent: bool) -> tuple[str, str] | None:
    if not inspect.iscoroutinefunction(callback):
        raise TypeError("Expected an async job callback")
    inspect.signature(callback).bind()
    if not persistent:
        return None
    target = (callback.__module__, callback.__qualname__)
    if _owned_callback(*target) is not callback:
        raise ValueError("Persistent jobs require an imported top-level async function in this plugin")
    return target


def _record(entry: _Scheduled) -> dict[str, object]:
    job = entry.job
    return {"id": job.id, "callback": entry.target, "cron": job.cron, "interval": job.interval,
            "run_at": None if job.run_at is None else job.run_at.timestamp()}


def _restore(state: _Jobs) -> None:
    try:
        payload: object = json.loads(state.path.read_bytes())
    except FileNotFoundError:
        return
    if not isinstance(payload, list):
        raise ValueError(f"Invalid job storage: {state.path}")
    restored: dict[str, _Scheduled] = {}
    for record in payload:
        if not isinstance(record, dict):
            raise ValueError(f"Invalid job record in {state.path}")
        job_id, target = record["id"], record["callback"]
        if (not isinstance(job_id, str) or job_id in restored or not isinstance(target, list) or len(target) != 2
                or not all(isinstance(part, str) for part in target)):
            raise ValueError(f"Invalid job identity in {state.path}")
        module, name = target
        cron, interval, at = record["cron"], record["interval"], record["run_at"]
        if cron is not None and not isinstance(cron, str):
            raise ValueError(f"Invalid cron in {state.path}")
        job = _new_job(job_id, True, cron=cron, interval=interval,
                       run_at=None if at is None else datetime.fromtimestamp(_seconds(at, minimum=-math.inf), UTC))
        callback = _owned_callback(module, name)
        if callback is not None:
            try:
                inspect.signature(callback).bind()
            except TypeError:
                callback = None
        if callback is None:
            logging.getLogger(f"maidbox.plugin.{state.plugin_id}").warning(
                "Persistent job %r is inactive: its callback %s.%s is unavailable", job_id, module, name,
            )
            job = replace(job, next_run=None)
        restored[job_id] = _Scheduled(job, callback, (module, name))
    for job_id, entry in restored.items():
        state.put(job_id, entry, persist=False)


def _jobs() -> _Jobs:
    event = _event()
    scope = _scope()
    if not scope.writable:
        raise TelegramError("RUNTIME_INACTIVE", "Scheduler requires an activated plugin")
    state = _states.get(scope.id)
    if state is None:
        state = _Jobs(scope.id, scope.directory / "jobs.json", cast(_Background, event._runtime))
        _restore(state)
        _states[scope.id] = state
    return state


class Scheduler:
    """Schedule async callbacks in fresh events owned by the current plugin."""

    async def add(self, id: str, callback: _Callback, *, cron: str | None = None, interval: float | None = None,
                  delay: float | None = None, run_at: datetime | None = None, persistent: bool = False) -> Job:
        state = _jobs()
        job = _new_job(id, persistent, cron=cron, interval=interval, delay=delay, run_at=run_at)
        if id in state.entries:
            raise ValueError(f"Job {id!r} already exists")
        target = _validate_callback(callback, persistent)
        state.put(id, _Scheduled(job, callback, target))
        return job

    def get(self, id: str) -> Job | None:
        entry = _jobs().entries.get(id)
        return None if entry is None else entry.job

    def list(self) -> tuple[Job, ...]:
        return tuple(entry.job for entry in _jobs().entries.values())

    async def update(self, id: str, *, callback: _Callback | None = None, cron: str | None = None,
                     interval: float | None = None, delay: float | None = None, run_at: datetime | None = None,
                     persistent: bool | None = None) -> Job:
        state = _jobs()
        entry = state.entries[id]
        if persistent is None:
            persistent = entry.job.persistent
        elif type(persistent) is not bool:
            raise TypeError("persistent must be a bool")
        if any(value is not None for value in (cron, interval, delay, run_at)):
            job = _new_job(id, persistent, cron=cron, interval=interval, delay=delay, run_at=run_at)
        else:
            job = replace(entry.job, persistent=persistent)
        if callback is None:
            callback = entry.callback
        if callback is None:
            raise ValueError("Provide a new callback for an inactive job")
        target = _validate_callback(callback, persistent)
        if job.next_run is None:
            job = _new_job(id, persistent, cron=job.cron, interval=job.interval, run_at=job.run_at)
        state.put(id, _Scheduled(job, callback, target))
        return job

    async def remove(self, id: str) -> bool:
        state = _jobs()
        if id not in state.entries:
            return False
        state.put(id, None)
        return True


scheduler = Scheduler()


async def _tick(state: _Jobs, entry: _Scheduled) -> None:
    log = logging.getLogger(f"maidbox.plugin.{state.plugin_id}")
    job = entry.job
    durable_once = job.run_at is not None and job.persistent
    retries = iter(_BUSY_RETRY_DELAYS)
    try:
        await state.runtime.wait_background_ready(state.plugin_id)
        while state.active and state.tokens.get(entry.token) is entry:
            assert job.next_run is not None
            due = job.next_run.timestamp()
            while (remaining := due - time.time()) > 0:
                await asyncio.sleep(min(remaining, 60))
            try:
                await state.runtime.request_background(state.plugin_id, entry.token)
            except TelegramError as error:
                if durable_once and error.code == "IPC_BUSY":
                    delay = next(retries, None)
                    if delay is None:
                        entry.job = replace(job, next_run=None)
                        log.warning("Job %r remains pending after repeated admission refusals", job.id)
                        return
                    next_run = datetime.fromtimestamp(time.time() + delay, UTC)
                    job = entry.job = replace(job, next_run=next_run)
                    continue
                if error.code in {"IPC_BUSY", "TASK_RUNNING"} and not durable_once:
                    if job.run_at is not None and state.tokens.get(entry.token) is entry:
                        state.put(job.id, None)
                elif job.run_at is not None or error.code not in {"IPC_CLOSED", "CALL_TIMEOUT"}:
                    raise
                log.info("Job %r skipped: %s", job.id, error.code)
            else:
                if durable_once and state.tokens.get(entry.token) is entry:
                    # The host admitted this occurrence; keep its callback only in memory.
                    state.write(job.id, None)
                    entry.accepted = True
            if job.run_at is not None:
                return
            now = max(time.time(), due)
            if job.cron is not None:
                next_run = _cron_next(job.cron, now)
            else:
                assert job.interval is not None
                next_run = datetime.fromtimestamp(now + job.interval - (now - due) % job.interval, UTC)
            job = entry.job = replace(job, next_run=next_run)
    except (TelegramError, OSError, ValueError, OverflowError):
        log.exception("Job %r could not be scheduled", job.id)
        if state.tokens.get(entry.token) is entry:
            entry.job = replace(job, next_run=None)


async def restore_jobs() -> None:
    _event()
    _activate_services()
    _jobs()


async def run_job(plugin_id: str, task: str) -> None:
    _event()
    if _scope().id != plugin_id:
        raise RuntimeError("Background event has the wrong plugin scope")
    state = _states.get(plugin_id)
    entry = None if state is None else state.tokens.get(task)
    if state is None or not state.active or entry is None or entry.callback is None:
        return
    job_id = entry.job.id
    if entry.job.run_at is not None:
        state.put(job_id, None)
    if job_id in state.running:
        logging.getLogger(f"maidbox.plugin.{plugin_id}").info("Job %r skipped: already running", job_id)
        return
    state.running.add(job_id)
    try:
        await entry.callback()
    finally:
        state.running.remove(job_id)


async def close_jobs(plugin_id: str) -> None:
    state = _states.pop(plugin_id, None)
    if state is None:
        return
    state.active = False
    timers = tuple(state.timers)
    for timer in timers:
        timer.cancel()
    await asyncio.gather(*timers, return_exceptions=True)


async def delay_delete(chat_id: int, message_id: int, delay: float) -> None:
    _event()
    if (type(chat_id) is not int or not chat_id or type(message_id) is not int
            or not 1 <= message_id <= 0x7fffffff):
        raise ValueError("Expected numeric chat and message IDs")

    async def delete() -> None:
        from ._sdk import client

        await client.delete_messages(chat_id, message_id)

    await scheduler.add(f"delete:{uuid4().hex}", delete, delay=delay)
