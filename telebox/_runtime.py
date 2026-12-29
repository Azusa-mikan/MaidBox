import asyncio
import inspect
import logging
import os
import platform
import re
import signal
import socket
import sys
from collections.abc import Callable, Coroutine
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from importlib.metadata import version
from itertools import chain, count
from pathlib import Path

from ._context import EventContext, TelegramError, current_event
from ._jobs import close_jobs, restore_jobs, run_job
from ._plugin_handlers import TELEGRAM_EVENT_PREFIX, TELEGRAM_UPDATES
from ._registry import Registry
from ._scan import HEALTH_COMMAND, validate_manifest
from ._sdk import Message, _set_me, client
from ._services import service_scope
from ._wire import FrameTooLarge, Wire, WireError, encode
from .errors import rpc_error
from .filters import matches

RUNTIME_VERSION = version("maidbox")
PROTOCOL_VERSION = 2
STARTUP_TIMEOUT = 300
CALL_TIMEOUT = 30
MAX_PENDING = 256
MAX_SAFE_INTEGER = (1 << 53) - 1
TRANSFER_METHODS = frozenset({
    "download_media", "save_file", "send_animation", "send_audio", "send_cached_media",
    "send_document", "send_media_group", "send_photo", "send_sticker", "send_video",
    "send_video_note", "send_voice", "edit_message_media", "edit_inline_media",
    "set_profile_photo", "set_chat_photo",
})
LOG = logging.getLogger(__name__)


@dataclass
class Running:
    context: EventContext
    task: asyncio.Task
    kind: str
    probe: bool
    cancelled: bool = False


@dataclass
class Invocation:
    plugin_id: str
    active: bool = True


_invocation: ContextVar[Invocation | None] = ContextVar("maidbox_invocation", default=None)


@dataclass
class DeferredTransfers:
    tasks: dict[asyncio.Task, str | None] = field(default_factory=dict)
    error: Exception | None = None


@dataclass
class Pending:
    context: EventContext | None
    future: asyncio.Future
    ticket: tuple
    plugin_id: str | None = None
    wake: asyncio.Event | None = None
    progress: tuple[int, int | None] | None = None
    callback_task: asyncio.Task | None = None


class StartupError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _error(code, message, value=None):
    detail = {"code": code, "message": message}
    if value is not None:
        detail["value"] = value
    return detail


def _safe_integer(value):
    return type(value) is int and abs(value) <= MAX_SAFE_INTEGER


def _error_value(value):
    return value is None or _safe_integer(value) or isinstance(value, str) and len(value) <= 512


def _exception_error(exc):
    if isinstance(exc, TelegramError) and (isinstance(exc.code, str) or _safe_integer(exc.code)):
        code, message = str(exc.code), exc.message
        if re.fullmatch(r"[A-Za-z0-9_-]{1,64}", code) and isinstance(message, str):
            value = getattr(exc, "value", None)
            return _error(code, message[:512], value if _error_value(value) else None)
    return _error("PLUGIN_ERROR", type(exc).__name__)


def _string(frame, key):
    value = frame.get(key)
    if not isinstance(value, str) or not value:
        raise WireError(f"invalid {key}")
    return value


def _id(frame, key="id"):
    value = _string(frame, key)
    if len(value) > 256:
        raise WireError(f"invalid {key}")
    return value


def _object(frame, key):
    value = frame.get(key)
    if not isinstance(value, dict):
        raise WireError(f"invalid {key}")
    return value


def _path(frame):
    value = _string(frame, "tmp_dir")
    path = Path(value)
    if not path.is_absolute() or "\x00" in value or ".." in path.parts:
        raise WireError("invalid tmp_dir")
    return path


def _rss():
    with open("/proc/self/statm", encoding="ascii") as statm:
        return int(statm.readline().split()[1]) * os.sysconf("SC_PAGE_SIZE")


async def _probe():
    return "ok"


class Runtime:
    def __init__(self, wire):
        self.wire = wire
        self.events: dict[str, Running] = {}
        self.pending: dict[str, Pending] = {}
        self._children: dict[str, tuple[EventContext, EventContext]] = {}
        self._transfers: dict[EventContext, DeferredTransfers] = {}
        self._call_ids = count(1)
        self._lifecycle = asyncio.Lock()
        self._background_ready = asyncio.Event()
        self._managed = asyncio.Event()
        self._managed.set()
        self._managed_plugins: set[str] = set()
        self._activating = False
        self._stopping = False
        self._active = False
        self.registry: Registry | None = None
        self.serving = False

    def _check_handshake_input(self):
        try:
            extra = self.wire.socket.recv(1, socket.MSG_PEEK)
        except BlockingIOError:
            return
        if not extra:
            raise WireError("host closed during startup")
        raise StartupError("INVALID_HANDSHAKE", "Unexpected input before ready")

    async def _startup(self, directory):
        loop = asyncio.get_running_loop()
        deadline = loop.time() + STARTUP_TIMEOUT
        try:
            async with asyncio.timeout_at(deadline):
                frame = await self.wire.receive()
                if frame is None:
                    raise WireError("host closed before init")
                if frame.get("type") != "init" or type(frame.get("protocol_version")) is not int:
                    raise StartupError("INVALID_HANDSHAKE", "Expected init with an integer protocol version")
                if frame["protocol_version"] != PROTOCOL_VERSION or frame.get("runtime_version") != RUNTIME_VERSION:
                    raise StartupError("PROTOCOL_MISMATCH", "Install the matching bridge runtime")
                try:
                    manifest = validate_manifest(frame.get("scan"))
                    self.tmp_dir = _path(frame)
                    me = _object(frame, "me")
                    if (me.get("_type") != "User" or "ref" in me or not isinstance(me.get("id"), str)
                            or not re.fullmatch(r"[1-9][0-9]{0,18}", me["id"]) or int(me["id"]) >= 1 << 63):
                        raise WireError("invalid me snapshot")
                except (ValueError, WireError) as error:
                    raise StartupError("INVALID_HANDSHAKE", str(error)) from error
                self._check_handshake_input()
                try:
                    _set_me(me)
                except (KeyError, TypeError, ValueError) as error:
                    raise StartupError("INVALID_HANDSHAKE", "invalid me snapshot") from error
                try:
                    if not directory.is_dir():
                        raise NotADirectoryError(directory)
                    self.registry = Registry(directory, manifest)
                    ready = encode({
                        "type": "ready", "protocol_version": PROTOCOL_VERSION,
                        "runtime_version": RUNTIME_VERSION, "python_version": platform.python_version(),
                        "python_path": os.path.abspath(sys.executable), **self.registry.ready(),
                    })
                except (OSError, WireError) as error:
                    LOG.exception("Runtime startup failed")
                    raise StartupError("STARTUP_FAILED", "Could not load the plugin directory or encode ready") from error
                if loop.time() >= deadline:
                    raise StartupError("STARTUP_TIMEOUT", f"Plugin loading exceeded {STARTUP_TIMEOUT} seconds")
                self._check_handshake_input()
                # Once writing ready starts, never write another handshake frame.
                try:
                    await self.wire.write_handshake(ready)
                except asyncio.CancelledError as error:
                    if loop.time() >= deadline:
                        raise WireError("ready write timed out") from error
                    raise
                return True
        except TimeoutError:
            error = StartupError("STARTUP_TIMEOUT", "Timed out waiting for init")
        except StartupError as exc:
            error = exc
        LOG.error("Startup rejected: %s", error)
        async with asyncio.timeout(1):
            await self.wire.write_handshake(encode({"type": "startup_error", "error": _error(error.code, str(error))}))
        return False

    async def serve(self, directory, stop=None):
        with self.wire.socket:
            try:
                if not await self._startup(directory):
                    return 1
                self.serving = True
                reader = asyncio.create_task(self._read())
                writer = asyncio.create_task(self.wire.write())
                tasks = [reader, writer]
                if stop is not None:
                    tasks.append(asyncio.create_task(stop.wait()))
                try:
                    finished, _ = await asyncio.wait([*tasks, self.wire.failure], return_when=asyncio.FIRST_COMPLETED)
                    if self.wire.failure in finished:
                        raise self.wire.failure.result()
                    for task in finished:
                        task.result()
                    return 0
                finally:
                    self.serving = self._active = False
                    self.wire.abort(WireError("connection closed"))
                    for task in tasks:
                        task.cancel()
                    active = list(self.events.values())
                    for event in active:
                        self._cancel(event)
                    for request in list(self.pending):
                        self._abort_call(request)
                    await asyncio.gather(*tasks, *(event.task for event in active), return_exceptions=True)
            except (OSError, WireError, TimeoutError) as error:
                LOG.error("IPC connection closed: %s", error)
                return 1
            finally:
                try:
                    if self.registry is not None:
                        try:
                            for plugin in self.registry.ready()["plugins"]:
                                await close_jobs(plugin["id"])
                        finally:
                            await self.registry.close()
                finally:
                    _set_me(None)

    async def _read(self):
        while (frame := await self.wire.receive()) is not None:
            if self.wire.failure.done():
                return
            self._receive(frame)
            await asyncio.sleep(0)

    def _control(self, frame, *, large_result=False):
        if not self.wire.failure.done():
            try:
                if self.wire.enqueue(frame, control=True, large_result=large_result) is None:
                    raise WireError("business write budget exhausted for result")
            except WireError as error:
                self.wire.abort(error)

    def _result(self, request, *, value=None, error=None):
        frame = {"type": "result", "id": request, "ok": error is None}
        if error is None:
            frame["value"] = value
        else:
            frame["error"] = error
        self._control(frame, large_result=error is None and value is not None)

    def _receive(self, frame):
        kind = frame.get("type")
        if kind == "event":
            self._submit(frame)
        elif kind in ("activate", "manage", "shutdown"):
            self._submit_lifecycle(frame, kind)
        elif kind == "result":
            self._resolve(frame)
        elif kind == "call_progress":
            self._progress(frame)
        elif kind == "cancel":
            event = _id(frame, "event")
            if frame.get("reason") not in ("timeout", "shutdown"):
                raise WireError("invalid cancellation reason")
            if event in self.events:
                self._cancel(self.events[event])
        elif kind == "ping":
            request = _id(frame)
            self._control({"type": "pong", "id": request, "rss_bytes": _rss(),
                           "active_tasks": sum(not event.probe and not event.task.done() for event in self.events.values()),
                           "pending_calls": len(self.pending)})
        else:
            raise WireError("unexpected frame type after handshake")

    def _new_context(self, request, frame):
        if request in self.events or request in self._children:
            raise WireError("duplicate active event ID")
        tmp_dir = _path(frame)
        if tmp_dir == self.tmp_dir or not tmp_dir.is_relative_to(self.tmp_dir):
            raise WireError("event tmp_dir outside worker directory")
        context = EventContext(request, self)
        context.tmp_dir = str(tmp_dir)
        return context

    def _start_event(self, context, kind, run, *, probe=False):
        async def execute():
            token = current_event.set(context)
            try:
                value = await run()
                await self._join_transfers(context)
                return value
            except SystemExit as exc:
                raise TelegramError("PLUGIN_ERROR", "SystemExit") from exc
            finally:
                try:
                    await self._leave(context)
                finally:
                    current_event.reset(token)

        task = asyncio.create_task(execute())
        self.events[context.id] = Running(context, task, kind, probe)
        task.add_done_callback(lambda completed: self._finish(context.id, completed))

    def _submit(self, frame):
        request, kind = _id(frame), _string(frame, "kind")
        if request in self.events or request in self._children:
            raise WireError("duplicate active event ID")
        internal = frame.get("internal", False)
        if type(internal) is not bool:
            raise WireError("invalid internal event flag")
        if internal:
            if kind != "command" or frame.get("command") != HEALTH_COMMAND:
                self._result(request, error=_error("UNSUPPORTED_OPERATION", "Unknown internal event"))
            elif any(key in frame for key in ("message", "trigger", "args", "task")):
                raise WireError("invalid internal probe")
            else:
                self._start_event(EventContext(request, self), kind, _probe, probe=True)
            return
        if not self._active or self._stopping:
            self._result(request, error=_error("RUNTIME_INACTIVE", "Runtime is not accepting business events"))
            return
        if kind in ("command", "message"):
            _id(_object(frame, "message"), "ref")
            if kind == "command":
                _string(frame, "command")
                if not isinstance(frame.get("args"), str) or type(frame.get("rewritten")) is not bool:
                    raise WireError("invalid command args or rewritten flag")
                if frame.get("trigger") is not None:
                    _id(_object(frame, "trigger"), "ref")
            elif (type(frame.get("outgoing")) is not bool or type(frame.get("edited")) is not bool
                  or any(key in frame for key in ("command", "args", "trigger", "task"))):
                raise WireError("invalid listener event")
        elif kind == "update":
            name = frame.get("name")
            if "name" not in frame or (name is not None and (not isinstance(name, str) or name not in TELEGRAM_UPDATES)):
                raise WireError("invalid Telegram update name")
            _id(_object(frame, "update"), "_")
        elif kind in ("cron", "background"):
            _id(frame, "task")
            if kind == "background":
                _id(frame, "plugin")
            if any(key in frame for key in ("message", "trigger", "command", "args")):
                raise WireError("invalid scheduled event")
        else:
            self._result(request, error=_error("UNSUPPORTED_OPERATION", "Unknown event kind"))
            return
        context = self._new_context(request, frame)
        self._start_event(context, kind, lambda: self._dispatch(context, frame))

    async def _dispatch(self, context, frame):
        registry = self.registry
        kind = frame["kind"]
        if kind == "background":
            plugin = frame["plugin"]
            path = registry.active_path(plugin)
            if path is None or plugin in self._managed_plugins:
                raise TelegramError("TASK_NOT_FOUND", "Background plugin is not active")
            context.plugin_id = plugin
            with service_scope(plugin, path):
                await run_job(plugin, frame["task"])
        elif kind == "cron":
            handler = registry.crons.get(frame["task"])
            if handler is None or handler.plugin_id in self._managed_plugins:
                raise TelegramError("TASK_NOT_FOUND", "Cron task is not active")
            await self._invoke(context, handler)
        elif kind == "command":
            handler = registry.commands.get(frame["command"])
            if handler is None or handler.plugin_id in self._managed_plugins:
                raise TelegramError("COMMAND_NOT_FOUND", "Command is not active")
            await self._invoke(context, handler, self._message(context, frame))
        elif kind == "update":
            await self._dispatch_update(context, frame)
        else:
            message = self._message(context, frame)
            listeners = registry.listeners
            handlers = (handler for handler in listeners
                        if (not frame["outgoing"] or handler.outgoing) and (not frame["edited"] or handler.edited)
                        and (listeners is registry.listeners or any(current is handler for current in registry.listeners)))
            await self._notify(context, handlers, lambda handler: self._invoke(context, handler, message), stop=True)

    async def _dispatch_update(self, context, frame):
        from ._raw import _decode

        try:
            update = _decode(frame["update"], "Update", False, context)
        except TelegramError as error:
            raise WireError("invalid Raw Telegram update") from error
        name = frame["name"]
        raw_topic = TELEGRAM_EVENT_PREFIX + "raw_update"
        topics = (raw_topic,) if name in (None, "raw_update") else (TELEGRAM_EVENT_PREFIX + name, raw_topic)
        subscriptions = self.registry.events
        handlers = chain.from_iterable(subscriptions.get(topic, ()) for topic in topics)

        async def invoke(handler):
            with self._invoking(context, handler):
                await handler.invoke_event(update)

        await self._notify(context, handlers, invoke)

    async def _notify(self, context, handlers, invoke, *, stop=False):
        first_error = None
        for handler in handlers:
            if stop and context.stopped:
                break
            if handler.plugin_id in self._managed_plugins:
                continue
            try:
                await invoke(handler)
            except (Exception, SystemExit) as exc:
                LOG.error("Listener %s failed", handler.func.__qualname__, exc_info=exc)
                if first_error is None:
                    first_error = exc
        if first_error is not None:
            raise first_error

    @staticmethod
    async def _invoke(context, handler, message=None):
        with Runtime._invoking(context, handler):
            if message is None or await matches(handler.filters, client, message):
                await handler.invoke(message)

    @staticmethod
    @contextmanager
    def _invoking(context, handler):
        previous = context.plugin_id
        context.plugin_id = handler.plugin_id
        invocation = Invocation(handler.plugin_id)
        token = _invocation.set(invocation)
        try:
            with service_scope(handler.plugin_id, handler.path):
                yield
        finally:
            # A detached task from one listener must not borrow the next listener's turn.
            invocation.active = False
            _invocation.reset(token)
            context.plugin_id = previous

    @staticmethod
    def _message(context, frame):
        try:
            trigger = frame.get("trigger")
            if trigger is not None:
                trigger = Message._from_snapshot(trigger, context)
            message = Message._from_snapshot(frame["message"], context, command=frame.get("command"),
                                             raw_args=frame.get("args", ""), trigger=trigger)
            message.edited = frame.get("edited", False)
            return message
        except (KeyError, ValueError, TypeError, AttributeError) as error:
            raise WireError("invalid message snapshot") from error

    def _submit_lifecycle(self, frame, kind):
        request = _id(frame)
        context = self._new_context(request, frame)
        scan = None
        if kind == "activate":
            allowed = not (self._activating or self._active or self._stopping)
            if allowed:
                self._activating = True
        elif kind == "manage":
            action = _string(frame, "action")
            _id(frame, "plugin")
            if action not in ("enable", "disable", "reload"):
                context.close()
                self._result(request, error=_error("INVALID_PARAMS", "Unknown plugin action"))
                return
            try:
                scan = validate_manifest(frame.get("scan"))
            except ValueError as error:
                raise WireError("invalid management scan") from error
            allowed = self._active and not self._stopping and self._managed.is_set()
            if allowed:
                self._managed.clear()
        else:
            allowed = not self._stopping
            if allowed:
                self._stopping = True
        if allowed:
            self._start_event(context, kind, lambda: self._run_lifecycle(context, frame, kind, scan))
        else:
            context.close()
            self._result(request, error=_error("RUNTIME_INACTIVE", "Lifecycle operation is not available"))

    async def _run_lifecycle(self, context, frame, kind, scan):
        registry = self.registry
        async with self._lifecycle:
            if kind == "activate":
                await registry.activate(self._run_plugin, self._drain)
                context._check_active()
            elif kind == "manage":
                before = registry.ready()
                try:
                    await registry.manage(frame["action"], frame["plugin"], self._run_plugin, self._drain,
                                          manifest=scan)
                except WireError:
                    raise
                except (Exception, SystemExit) as exc:
                    detail = (_error("PLUGIN_NOT_FOUND", "Plugin is not available")
                              if isinstance(exc, LookupError) else _exception_error(exc))
                    after = registry.ready()
                    if before == after:
                        raise TelegramError(detail["code"], detail["message"], detail.get("value")) from exc
                    LOG.error("Plugin management partially failed", exc_info=exc)
                    return {**after, "error": detail}
            else:
                business = [event for event in self.events.values() if event.kind not in ("shutdown", "manage", "activate")]
                for event in business:
                    self._cancel(event)
                if business:
                    await asyncio.wait([event.task for event in business])
                await registry.shutdown(self._run_plugin, self._drain)
                self._active = False
                return None
            return registry.ready()

    async def _run_plugin(self, plugin_id, path, handlers, *, activating):
        if not self._managed.is_set():
            self._managed_plugins.add(plugin_id)
        parent = current_event.get()
        opened = await parent.call("host", "scope_open", {})
        try:
            if not isinstance(opened, dict):
                raise WireError("invalid lifecycle scope")
            child = self._new_context(_id(opened, "event"), opened)
        except WireError as error:
            # Registry can isolate a plugin failure, but cannot continue on invalid IPC.
            self.wire.abort(error)
            raise
        child.plugin_id = plugin_id
        self._children[child.id] = parent, child
        token = current_event.set(child)
        completed = False
        try:
            with service_scope(plugin_id, path):
                if activating:
                    await restore_jobs()
                for handler in handlers:
                    await handler.invoke()
                    child._check_active()
                await self._join_transfers(child)
            completed = True
        finally:
            try:
                await self._leave(child)
            finally:
                self._children.pop(child.id)
                current_event.reset(token)
                try:
                    if not activating or not completed:
                        await close_jobs(plugin_id)
                finally:
                    if parent.active:
                        await parent.call("host", "scope_close", {"event": child.id})

    async def _drain(self, plugin_id):
        if not self._managed.is_set():
            self._managed_plugins.add(plugin_id)
        events = [event for event in self.events.values() if event.context.plugin_id == plugin_id]
        for event in events:
            self._cancel(event)
        for request, pending in list(self.pending.items()):
            if pending.plugin_id == plugin_id:
                self._abort_call(request)
        tasks = [event.task for event in events]
        for work in self._transfers.values():
            for task, owner in work.tasks.items():
                if owner == plugin_id:
                    if not task.cancelling():
                        task.cancel()
                    tasks.append(task)
        if tasks:
            await asyncio.wait(tasks)
        await close_jobs(plugin_id)

    def _cancel(self, event):
        if event.cancelled or event.task.done():
            return
        event.cancelled = True
        if event.kind in ("activate", "manage"):
            self._stopping = True
        event.context.close()
        if event.kind in ("activate", "manage", "shutdown"):
            for parent, child in list(self._children.values()):
                if parent is event.context:
                    child.close()
        event.task.cancel()

    def _finish(self, request, task):
        event = self.events.pop(request)
        event.context.close()
        value, error = None, None
        try:
            value = task.result()
        except asyncio.CancelledError:
            error = _error("CANCELLED", "Event was cancelled")
        except WireError as exc:
            self.wire.abort(exc)
            return
        except Exception as exc:
            LOG.error("Event %s failed", request, exc_info=exc)
            error = _exception_error(exc)
        if event.cancelled:
            error = _error("CANCELLED", "Event was cancelled")
        self._result(request, value=value, error=error)
        if event.kind == "activate":
            self._activating = False
            if error is None and not self._stopping and not self.wire.failure.done():
                self._active = True
                self._background_ready.set()
        if event.kind == "manage":
            self._managed_plugins.clear()
            self._managed.set()
        if event.kind == "shutdown" or event.cancelled and event.kind in ("activate", "manage"):
            self._stopping = True
            self.wire.finish()

    def _call_owner(self, context):
        context._check_active()
        invocation = _invocation.get()
        owner = invocation.plugin_id if invocation is not None else context.plugin_id
        if ((invocation is not None and not invocation.active)
                or (owner in self._managed_plugins and context.id not in self._children)):
            raise TelegramError("EVENT_CLOSED", "Plugin is no longer accepting this call")
        return owner

    def defer_transfer(self, context: EventContext, factory: Callable[[], Coroutine[object, object, object]]) -> None:
        owner = self._call_owner(context)
        work = self._transfers.get(context)
        if work is None:
            work = self._transfers[context] = DeferredTransfers()
        if len(work.tasks) >= MAX_PENDING:
            raise TelegramError("IPC_BUSY", "Too many pending transfers in this event")

        async def transfer():
            # The transfer is scoped to this event, but can outlive the originating callback.
            transfer_scope = Invocation(owner) if owner is not None else None
            token = _invocation.set(transfer_scope)
            try:
                await factory()
            except SystemExit as exc:
                raise TelegramError("PLUGIN_ERROR", "SystemExit") from exc
            finally:
                if transfer_scope is not None:
                    transfer_scope.active = False
                _invocation.reset(token)

        def completed(task):
            work.tasks.pop(task)
            if not task.cancelled() and (error := task.exception()) is not None:
                if work.error is None:
                    work.error = error
                else:
                    LOG.error("Deferred transfer failed", exc_info=error)

        task = asyncio.create_task(transfer())
        work.tasks[task] = owner
        task.add_done_callback(completed)

    async def _join_transfers(self, context, *, propagate=True):
        work = self._transfers.get(context)
        if work is not None:
            while work.tasks:
                await asyncio.wait(tuple(work.tasks))
            if propagate and work.error is not None:
                raise work.error

    async def _leave(self, context):
        context.close()
        try:
            await self._join_transfers(context, propagate=False)
        finally:
            self._transfers.pop(context, None)

    async def call(self, context, target, method, params, *, progress=None, progress_args=()):
        owner = self._call_owner(context)
        frame = {"type": "call", "event": context.id, "target": target, "method": method, "params": params}
        if progress is not None:
            frame["progress"] = True
        timeout = CALL_TIMEOUT
        if (target, method) == ("host", "conversation_next") or target == "client" and method in TRANSFER_METHODS:
            timeout = None
        elif (target, method) == ("client", "request_callback_answer"):
            seconds = params.get("timeout")
            if type(seconds) is int and 0 < seconds <= 0x7fffffff // 1000:
                timeout = max(CALL_TIMEOUT, seconds + 5)
        return await self._request(frame, context=context, plugin_id=owner, timeout=timeout,
                                   progress=progress, progress_args=progress_args)

    async def wait_background_ready(self, plugin_id: str) -> None:
        await self._background_ready.wait()
        while plugin_id in self._managed_plugins:
            await self._managed.wait()
        if not self._active or self._stopping or self.registry.active_path(plugin_id) is None:
            raise TelegramError("RUNTIME_INACTIVE", "Plugin is not accepting background events")

    async def request_background(self, plugin_id: str, task: str) -> None:
        await self.wait_background_ready(plugin_id)
        await self._request({"type": "background", "task": task, "plugin": plugin_id},
                            timeout=CALL_TIMEOUT, plugin_id=plugin_id)

    async def _request(self, frame, *, timeout, plugin_id, context=None, progress=None, progress_args=()):
        if self.wire.failure.done():
            raise TelegramError("IPC_CLOSED", "Bridge connection closed")
        if len(self.pending) >= MAX_PENDING:
            raise TelegramError("IPC_BUSY", "Too many in-flight bridge calls")
        request = frame["id"] = f"c{next(self._call_ids)}"
        try:
            ticket = self.wire.enqueue(frame)
        except FrameTooLarge as error:
            raise TelegramError("CALL_TOO_LARGE", "Call exceeds the IPC frame limit") from error
        except WireError as error:
            raise TelegramError("INVALID_PARAMS", "Call parameters cannot be encoded") from error
        if ticket is None:
            raise TelegramError("IPC_BUSY", "IPC business write budget exhausted")
        future = asyncio.get_running_loop().create_future()
        pending = self.pending[request] = Pending(context, future, ticket, plugin_id=plugin_id,
                                                  wake=asyncio.Event() if progress is not None else None)
        if context is not None:
            context._pending.add(request)
        deadline = asyncio.timeout(timeout)
        try:
            async with deadline:
                if pending.wake is not None:
                    while not future.cancelled():
                        if pending.progress is not None:
                            sample, pending.progress = pending.progress, None
                            pending.callback_task = asyncio.current_task()
                            try:
                                result = progress(*sample, *progress_args)
                                if inspect.isawaitable(result):
                                    await result
                            finally:
                                pending.callback_task = None
                        elif future.done():
                            break
                        else:
                            pending.wake.clear()
                            await pending.wake.wait()
                return await asyncio.shield(future)
        except TimeoutError as error:
            if not deadline.expired():
                raise
            raise TelegramError("CALL_TIMEOUT", "Host call timed out") from error
        finally:
            self._abort_call(request)

    def _abort_call(self, request):
        pending = self.pending.pop(request, None)
        if pending is None:
            return
        context = pending.context
        if context is not None:
            context._pending.discard(request)
        unsent = self.wire.discard(pending.ticket)
        if not pending.future.done():
            pending.future.cancel()
            if context is not None and not unsent:
                self._control({"type": "call_cancel", "id": request, "event": context.id})
        elif not pending.future.cancelled():
            pending.future.exception()
        if pending.wake is not None:
            pending.wake.set()
        if pending.callback_task is not None and pending.callback_task is not asyncio.current_task():
            pending.callback_task.cancel()

    def revoke(self, context):
        for request in list(context._pending):
            self._abort_call(request)
        work = self._transfers.get(context)
        if work is not None:
            for task in work.tasks:
                if not task.cancelling():
                    task.cancel()

    def _resolve(self, frame):
        request = _id(frame)
        ok = frame.get("ok")
        if ok is True and "value" in frame:
            value = frame["value"]
        elif ok is False:
            error = _object(frame, "error")
            code, message, value = _string(error, "code"), error.get("message"), error.get("value")
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", code) or not isinstance(message, str) or not _error_value(value):
                raise WireError("invalid result error")
        else:
            raise WireError("invalid result outcome")
        pending = self.pending.get(request)
        if pending is not None and not pending.future.done():
            if ok:
                pending.future.set_result(value)
            else:
                pending.future.set_exception(rpc_error(code, message, value))
            if pending.wake is not None:
                pending.wake.set()

    def _progress(self, frame):
        request, event = _id(frame), _id(frame, "event")
        current, total = frame.get("current"), frame.get("total")
        if (not _safe_integer(current) or current < 0 or "total" not in frame
                or total is not None and (not _safe_integer(total) or total < 0)):
            raise WireError("invalid call progress")
        pending = self.pending.get(request)
        if pending is not None and pending.wake is not None and not pending.future.done():
            if pending.context.id != event:
                raise WireError("progress belongs to a different event")
            pending.progress = current, total
            pending.wake.set()


async def serve_fd(directory):
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    current = asyncio.current_task()
    interrupted = False

    with socket.socket(fileno=3) as sock:
        runtime = Runtime(Wire(sock))

        def shutdown():
            nonlocal interrupted
            force = stop.is_set() or not runtime.serving
            interrupted = True
            stop.set()
            if force and current is not None:
                current.cancel()

        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, shutdown)
        try:
            return await runtime.serve(directory, stop=stop)
        except asyncio.CancelledError:
            if interrupted:
                return 0
            raise
        finally:
            for sig in (signal.SIGINT, signal.SIGTERM):
                loop.remove_signal_handler(sig)
