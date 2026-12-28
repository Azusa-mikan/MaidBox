import argparse
import asyncio
import json
import logging
import os
import platform
import re
import signal
import socket
import sys
from contextlib import ExitStack
from dataclasses import dataclass
from importlib.metadata import version
from itertools import count
from pathlib import Path

import telebox
from ._context import EventContext, TelegramError, current_event
from ._registry import PluginModules, Registry
from ._scan import HEALTH_COMMAND, scan, validate_manifest
from ._wire import FrameTooLarge, Wire, WireError, encode

RUNTIME_VERSION = version("maidbox")
PROTOCOL_VERSION = 1
STARTUP_TIMEOUT = 300
CALL_TIMEOUT = 30
LOG = logging.getLogger(__name__)


@dataclass
class Running:
    context: EventContext
    task: asyncio.Task
    probe: bool
    cancelled: bool = False


@dataclass
class Pending:
    context: EventContext
    future: asyncio.Future
    ticket: tuple


class StartupError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _error(code, message):
    return {"code": code, "message": message}


def _string(frame, key):
    value = frame.get(key)
    if not isinstance(value, str) or not value:
        raise WireError(f"invalid {key}")
    return value


def _object(frame, key):
    value = frame.get(key)
    if not isinstance(value, dict):
        raise WireError(f"invalid {key}")
    return value


def _rss():
    with open("/proc/self/statm", encoding="ascii") as statm:
        return int(statm.readline().split()[1]) * os.sysconf("SC_PAGE_SIZE")


async def _probe():
    return "ok"


class Runtime:
    def __init__(self, wire):
        self.wire = wire
        self.events = {}
        self.pending = {}
        self._call_ids = count(1)
        self.serving = False

    def _check_handshake_input(self):
        # Host must receive ready before it sends anything after init.
        try:
            extra = self.wire.socket.recv(1, socket.MSG_PEEK)
        except BlockingIOError:
            return
        if not extra:
            raise WireError("host closed during startup")
        raise StartupError("INVALID_HANDSHAKE", "Unexpected input before ready")

    async def _startup(self, directory, stack):
        loop = asyncio.get_running_loop()
        deadline = loop.time() + STARTUP_TIMEOUT
        try:
            async with asyncio.timeout_at(deadline):
                frame = await self.wire.receive()
                if frame is None:
                    raise WireError("host closed before init")
                if frame.get("type") != "init" or type(frame.get("protocol_version")) is not int:
                    raise StartupError("INVALID_HANDSHAKE", "Expected init with an integer protocol version")
                if frame["protocol_version"] != PROTOCOL_VERSION:
                    raise StartupError("PROTOCOL_MISMATCH", "Install the matching bridge runtime")
                try:
                    manifest = validate_manifest(frame.get("scan"))
                except ValueError as error:
                    raise StartupError("INVALID_HANDSHAKE", str(error)) from error
                self._check_handshake_input()
                try:
                    if not directory.is_dir():
                        raise NotADirectoryError(directory)
                    if "me_id" in frame:
                        me_id = frame["me_id"]
                        if not isinstance(me_id, str) or not re.fullmatch(r"[1-9][0-9]{0,18}", me_id) or int(me_id) >= 1 << 63:
                            raise StartupError("INVALID_HANDSHAKE", "Invalid account ID")
                        telebox.ME_ID = int(me_id)
                        stack.callback(delattr, telebox, "ME_ID")
                        telebox.__all__.append("ME_ID")
                        stack.callback(telebox.__all__.remove, "ME_ID")
                    modules = stack.enter_context(PluginModules(directory, manifest["files"]))
                    self.registry = Registry(modules, manifest)
                    ready = encode({
                        "type": "ready", "protocol_version": PROTOCOL_VERSION,
                        "runtime_version": RUNTIME_VERSION, "python_version": platform.python_version(),
                        "python_path": os.path.abspath(sys.executable), "loadedFiles": self.registry.loaded_files,
                        "activeCommands": list(self.registry.commands), "listeners": self.registry.listener_entries,
                        "cronTasks": self.registry.cron_entries, "failures": self.registry.failures,
                    })
                except (OSError, WireError) as error:
                    LOG.exception("Runtime startup failed")
                    raise StartupError("STARTUP_FAILED", "Could not load the plugin directory or encode ready") from error
                if loop.time() >= deadline:
                    raise StartupError("STARTUP_TIMEOUT", f"Plugin loading exceeded {STARTUP_TIMEOUT} seconds")
                self._check_handshake_input()
                # Once writing ready starts, never write another handshake frame on this connection.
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
        with self.wire.socket, ExitStack() as stack:
            try:
                if not await self._startup(directory, stack):
                    return 1
                self.serving = True
                reader = asyncio.create_task(self._read())
                writer = asyncio.create_task(self.wire.write())
                waiters = [reader, writer, self.wire.failure]
                stopper = asyncio.create_task(stop.wait()) if stop is not None else None
                if stopper is not None:
                    waiters.append(stopper)
                try:
                    finished, _ = await asyncio.wait(waiters, return_when=asyncio.FIRST_COMPLETED)
                    if stopper is not None and stopper in finished:
                        return 0
                    if self.wire.failure in finished:
                        raise self.wire.failure.result()
                    for task in finished:
                        task.result()
                    return 0
                finally:
                    self.wire.abort(WireError("connection closed"))
                    reader.cancel()
                    writer.cancel()
                    if stopper is not None:
                        stopper.cancel()
                    active = list(self.events.values())
                    for event in active:
                        self._cancel(event)
                    await asyncio.gather(
                        reader, writer,
                        *((stopper,) if stopper is not None else ()),
                        *(event.task for event in active),
                        return_exceptions=True,
                    )
                    self.serving = False
            except (OSError, WireError, TimeoutError) as error:
                LOG.error("IPC connection closed: %s", error)
                return 1

    async def _read(self):
        while (frame := await self.wire.receive()) is not None:
            if self.wire.failure.done():
                return
            self._receive(frame)
            await asyncio.sleep(0)

    def _control(self, frame):
        if not self.wire.failure.done():
            try:
                self.wire.enqueue(frame, control=True)
            except WireError as error:
                self.wire.abort(error)

    def _result(self, request, *, value=None, error=None):
        frame = {"type": "result", "id": request, "ok": error is None}
        if error is None:
            frame["value"] = value
        else:
            frame["error"] = error
        self._control(frame)

    def _receive(self, frame):
        kind = frame.get("type")
        if kind == "event":
            self._submit(frame)
        elif kind == "result":
            self._resolve(frame)
        elif kind == "cancel":
            event = _string(frame, "event")
            if frame.get("reason") not in ("timeout", "shutdown"):
                raise WireError("invalid cancellation reason")
            if event in self.events:
                self._cancel(self.events[event])
        elif kind == "ping":
            request = _string(frame, "id")
            self._control({"type": "pong", "id": request, "rss_bytes": _rss(),
                           "active_tasks": sum(not event.probe and not event.task.done() for event in self.events.values()),
                           "pending_calls": len(self.pending)})
        elif kind == "call":
            request = _string(frame, "id")
            for key in ("event", "target", "method"):
                _string(frame, key)
            _object(frame, "params")
            self._result(request, error=_error("UNSUPPORTED_OPERATION", "Runtime does not accept calls from the host"))
        else:
            raise WireError("unexpected frame type after handshake")

    def _submit(self, frame):
        request = _string(frame, "id")
        if request in self.events:
            raise WireError("duplicate active event ID")
        kind = _string(frame, "kind")
        internal = frame.get("internal", False)
        if type(internal) is not bool:
            raise WireError("invalid internal event flag")
        probe = kind == "command" and internal and frame.get("command") == HEALTH_COMMAND
        if probe:
            if any(key in frame for key in ("message", "trigger", "args", "task")):
                raise WireError("invalid internal probe")
        elif internal:
            self._result(request, error=_error("UNSUPPORTED_OPERATION", "Unknown internal event"))
            return
        elif kind == "cron":
            _string(frame, "task")
            if any(key in frame for key in ("message", "trigger", "command", "args")):
                raise WireError("invalid cron event")
        elif kind in ("command", "message"):
            _object(frame, "message")
            if kind == "command":
                _string(frame, "command")
                if not isinstance(frame.get("args"), str):
                    raise WireError("invalid command args")
                if frame.get("trigger") is not None:
                    _object(frame, "trigger")
            elif any(key in frame for key in ("command", "args", "trigger", "task")):
                raise WireError("invalid listener event")
        else:
            self._result(request, error=_error("UNSUPPORTED_OPERATION", "Unknown event kind"))
            return
        context = EventContext(request, self)
        task = asyncio.create_task(self._dispatch(context, frame, probe))
        self.events[request] = Running(context, task, probe)
        task.add_done_callback(lambda completed: self._finish(context.id, completed))

    async def _dispatch(self, context, frame, probe):
        token = current_event.set(context)
        try:
            kind = frame["kind"]
            if kind == "cron":
                handler = self.registry.crons.get(frame["task"])
                if handler is None:
                    raise TelegramError("TASK_NOT_FOUND", "Cron task is not active")
                await handler()
            elif kind == "command":
                # The probe uses the same event task, command lookup, and final result path.
                handler = _probe if probe else self.registry.commands.get(frame["command"])
                if handler is None:
                    raise TelegramError("COMMAND_NOT_FOUND", "Command is not active")
                if probe:
                    return await handler()
                await handler(self._message(context, frame))
            else:
                message = self._message(context, frame)
                if self.registry.listeners:
                    await asyncio.gather(*(self._listen(handler, message) for handler in self.registry.listeners),
                                         return_exceptions=True)
        finally:
            context.close()
            current_event.reset(token)

    @staticmethod
    def _message(context, frame):
        from . import Message

        try:
            trigger = frame.get("trigger")
            if trigger is not None:
                trigger = Message._from_snapshot(trigger, context)
            return Message._from_snapshot(frame["message"], context, command=frame.get("command"),
                                          raw_args=frame.get("args", ""), trigger=trigger)
        except (KeyError, ValueError, TypeError, AttributeError) as error:
            raise WireError("invalid message snapshot") from error

    @staticmethod
    async def _listen(handler, message):
        try:
            await handler(message)
        except Exception:
            LOG.exception("Listener %s.%s failed", handler.__module__, handler.__name__)

    def _cancel(self, event):
        if event.cancelled or event.task.done():
            return
        event.cancelled = True
        event.context.close()
        event.task.cancel()

    def _finish(self, request, task):
        event = self.events.pop(request)
        event.context.close()
        value = None
        error = None
        try:
            value = task.result()
        except asyncio.CancelledError:
            error = _error("CANCELLED", "Event was cancelled")
        except WireError as exc:
            self.wire.abort(exc)
            return
        except Exception as exc:
            LOG.error("Event %s failed", request, exc_info=exc)
            if (isinstance(exc, TelegramError) and isinstance(exc.code, str)
                    and re.fullmatch(r"[A-Za-z0-9_-]{1,64}", exc.code) and isinstance(exc.message, str)):
                error = _error(exc.code, exc.message[:512])
            else:
                error = _error("PLUGIN_ERROR", type(exc).__name__)
        if event.cancelled:
            error = _error("CANCELLED", "Event was cancelled")
        self._result(request, value=value, error=error)

    async def call(self, context, target, method, params):
        if self.wire.failure.done():
            raise TelegramError("IPC_CLOSED", "Bridge connection closed")
        request = f"c{next(self._call_ids)}"
        frame = {"type": "call", "id": request, "event": context.id,
                 "target": target, "method": method, "params": params}
        try:
            ticket = self.wire.enqueue(frame)
        except FrameTooLarge as error:
            raise TelegramError("CALL_TOO_LARGE", "Call exceeds the IPC frame limit") from error
        except WireError as error:
            raise TelegramError("INVALID_PARAMS", "Call parameters cannot be encoded") from error
        if ticket is None:
            raise TelegramError("IPC_BUSY", "IPC business write budget exhausted")
        future = asyncio.get_running_loop().create_future()
        self.pending[request] = Pending(context, future, ticket)
        context._pending.add(request)
        try:
            async with asyncio.timeout(CALL_TIMEOUT):
                return await future
        except TimeoutError as error:
            raise TelegramError("CALL_TIMEOUT", "Host call timed out") from error
        finally:
            self._take_call(request)

    def _take_call(self, request):
        pending = self.pending.pop(request, None)
        if pending is not None:
            pending.context._pending.discard(request)
            self.wire.discard(pending.ticket)
        return pending

    def revoke(self, context):
        while context._pending:
            self._take_call(next(iter(context._pending))).future.cancel()

    def _resolve(self, frame):
        request = _string(frame, "id")
        ok = frame.get("ok")
        if ok is True and "value" in frame:
            value = frame["value"]
        elif ok is False:
            error = _object(frame, "error")
            code = _string(error, "code")
            message = error.get("message")
            if not isinstance(message, str):
                raise WireError("invalid result error message")
        else:
            raise WireError("invalid result outcome")
        pending = self._take_call(request)
        if pending is not None and not pending.future.done():
            if ok:
                pending.future.set_result(value)
            else:
                pending.future.set_exception(TelegramError(code, message))


async def _serve_fd(directory):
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


def main():
    parser = argparse.ArgumentParser(description="TeleBox Python bridge runtime")
    parser.add_argument("--scan", action="store_true", help="print the static plugin manifest")
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO)
    try:
        directory = args.directory.resolve()
        if args.scan:
            print(json.dumps(scan(directory), separators=(",", ":")))
            status = 0
        else:
            status = asyncio.run(_serve_fd(directory))
    except KeyboardInterrupt:
        status = 0
    except OSError as error:
        LOG.error("Could not start bridge: %s", error)
        status = 1
    raise SystemExit(status)
