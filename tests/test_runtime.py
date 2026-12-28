import asyncio
import json
import signal
import socket
import subprocess
import sys
import tempfile
import textwrap
import unittest
import zipfile
from pathlib import Path

from telebox._context import EventContext, TelegramError, current_event
from telebox._runtime import Runtime
from telebox._scan import scan
from telebox._wire import FRAME_LIMIT, HEADER, Wire, WireError, encode

EMPTY = {"files": [], "commands": [], "listeners": [], "cronTasks": []}
MESSAGE = {
    "ref": "m1", "id": 42, "chat_id": "42", "sender_id": None,
    "peer": {"type": "user", "id": "42"}, "sender": None, "text": ".run",
    "entities": [], "date": 1, "edit_date": None, "out": True,
    "is_private": True, "is_group": False, "is_channel": False, "reply_to": None,
    "fwd_from": None, "media": None, "grouped_id": None, "via_bot_id": None,
}


def plugin(root, name, source):
    (root / name).write_text(textwrap.dedent(source), encoding="utf-8")


def command(event, name, args=""):
    return {"type": "event", "id": event, "kind": "command", "command": name,
            "message": MESSAGE, "args": args, "trigger": None}


class RuntimeTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        inbound, outbound = socket.socketpair()
        self.addCleanup(inbound.close)
        self.addCleanup(outbound.close)
        self.host = Wire(outbound)
        self.runtime = Runtime(Wire(inbound))
        self.process = None

    async def asyncTearDown(self):
        self.host.socket.close()
        if self.process is not None:
            await asyncio.wait_for(self.process, 3)

    async def send(self, *frames):
        await self.host.write_handshake(b"".join(map(encode, frames)))

    async def receive(self):
        return await asyncio.wait_for(self.host.receive(), 3)

    async def start(self, manifest=None, version=1):
        self.process = asyncio.create_task(self.runtime.serve(self.root))
        await self.send({"type": "init", "protocol_version": version,
                         "scan": scan(self.root) if manifest is None else manifest})
        return await self.receive()

    async def test_scan_then_import_and_verify_at_file_granularity(self):
        marker = self.root / "marker"
        plugin(self.root, "bridge_test_base.py", f'''
            from pathlib import Path
            from telebox import command, cron
            marker = Path({str(marker)!r})
            marker.write_text(marker.read_text() + "x" if marker.exists() else "x")
            @command("dup")
            async def first(msg): pass
            @command("good")
            async def good(msg):
                """Public help."""
            @cron("0 8 * * *")
            async def bad_cron(must_not_have_params): pass
        ''')
        plugin(self.root, "bridge_test_dependent.py", '''
            import bridge_test_base
            from telebox import command
            @command("dup")
            async def second(msg): pass
            @command("not_active")
            async def lost(msg): pass
            lost = bridge_test_base.good
        ''')
        plugin(self.root, "broken_import.py", '''
            from telebox import listen
            @listen()
            async def lost(msg): pass
            raise RuntimeError("private exception details")
        ''')
        plugin(self.root, "broken_syntax.py", "async def break_here(:\n")
        plugin(self.root, "_ignore.py", "raise RuntimeError('not scanned')\n")
        plugin(self.root, "changed.py", 'from telebox import command\n@command("old")\nasync def run(msg): pass\n')
        manifest = scan(self.root)
        self.assertFalse(marker.exists())
        self.assertEqual([entry["name"] for entry in manifest["commands"]], ["good", "not_active", "old"])
        self.assertEqual(manifest["commands"][0]["description"], "Public help.")
        self.assertEqual({row["file"] for row in manifest["failures"]},
                         {"bridge_test_base.py", "bridge_test_dependent.py", "broken_syntax.py"})
        plugin(self.root, "changed.py", 'from telebox import command\n@command("new")\nasync def run(msg): pass\n')
        ready = await self.start(manifest)
        self.assertEqual(ready["activeCommands"], ["good"])
        self.assertEqual(ready["listeners"], [])
        self.assertEqual(ready["cronTasks"], [])
        self.assertEqual(marker.read_text(), "x")
        self.assertEqual({row["file"] for row in ready["failures"]},
                         {"broken_import.py", "bridge_test_dependent.py", "changed.py"})
        self.assertNotIn("private exception details", repr(ready))
        await self.send(command("unknown", "new"), command("ok", "good"))
        results = {reply["id"]: reply for reply in (await self.receive(), await self.receive())}
        self.assertEqual(results["unknown"]["error"]["code"], "COMMAND_NOT_FOUND")
        self.assertEqual(results["ok"], {"type": "result", "id": "ok", "ok": True, "value": None})

    async def test_fragmentation_reverse_call_results_and_live_probe(self):
        plugin(self.root, "run.py", '''
            from telebox import command
            @command("run")
            async def run(msg):
                await msg.edit(msg.args)
                return "plugin return ignored"
        ''')
        self.assertEqual((await self.start())["activeCommands"], ["run"])
        payload = encode(command("e1", "run", "你好\n  世界"))
        midpoint = payload.index("你".encode()) + 1
        for chunk in (payload[:2], payload[2:midpoint], payload[midpoint:] + encode(command("e2", "run", "two"))):
            await self.host.write_handshake(chunk)
            await asyncio.sleep(0)
        calls = {row["event"]: row for row in (await self.receive(), await self.receive())}
        self.assertEqual(calls["e1"]["params"]["text"], "你好\n  世界")
        await self.send({"type": "ping", "id": "p1"},
                        {"type": "event", "id": "probe", "kind": "command", "internal": True,
                         "command": "__maidbox_health"})
        replies = {row["id"]: row for row in (await self.receive(), await self.receive())}
        self.assertEqual((replies["p1"]["type"], replies["p1"]["active_tasks"], replies["p1"]["pending_calls"]),
                         ("pong", 2, 2))
        self.assertGreater(replies["p1"]["rss_bytes"], 0)
        self.assertEqual(replies["probe"]["value"], "ok")
        await self.send({"type": "result", "id": calls["e2"]["id"], "ok": False,
                         "error": {"code": "MESSAGE_EDIT_FORBIDDEN", "message": "denied"}})
        denied = await self.receive()
        self.assertEqual((denied["id"], denied["error"]["code"]), ("e2", "MESSAGE_EDIT_FORBIDDEN"))
        await self.send({"type": "result", "id": calls["e1"]["id"], "ok": True, "value": None})
        self.assertEqual(await self.receive(), {"type": "result", "id": "e1", "ok": True, "value": None})

    async def test_cancel_keeps_task_until_exit_without_cancel_ack(self):
        plugin(self.root, "cancel_me.py", '''
            import asyncio
            from telebox import command, cron
            gate = asyncio.Event()
            @command("wait")
            async def wait(msg):
                try:
                    await msg.edit("started")
                except asyncio.CancelledError:
                    await gate.wait()
            @cron("0 8 * * *")
            async def release():
                gate.set()
        ''')
        self.assertEqual((await self.start())["cronTasks"], [{"id": "cancel_me.py:release", "cron": "0 8 * * *"}])
        await self.send(command("e1", "wait"))
        call = await self.receive()
        await self.send({"type": "cancel", "event": "e1", "reason": "timeout"},
                        {"type": "result", "id": call["id"], "ok": True, "value": None},
                        {"type": "cancel", "event": "e1", "reason": "timeout"},
                        {"type": "ping", "id": "p1"})
        pong = await self.receive()
        self.assertEqual((pong["id"], pong["active_tasks"], pong["pending_calls"]), ("p1", 1, 0))
        await self.send({"type": "event", "id": "e2", "kind": "cron", "task": "cancel_me.py:release"})
        replies = {row["id"]: row for row in (await self.receive(), await self.receive())}
        self.assertEqual(replies["e1"]["error"]["code"], "CANCELLED")
        self.assertEqual(replies["e2"], {"type": "result", "id": "e2", "ok": True, "value": None})

    async def test_bad_handshake_cannot_import_plugin(self):
        marker = self.root / "marker"
        plugin(self.root, "marker.py", f"from pathlib import Path\nPath({str(marker)!r}).touch()\n")
        rejected = await self.start(version=2)
        self.assertEqual((rejected["type"], rejected["error"]["code"]), ("startup_error", "PROTOCOL_MISMATCH"))
        self.assertIsNone(await self.receive())
        self.assertFalse(marker.exists())

    async def test_pipelined_handshake_is_rejected_before_import(self):
        marker = self.root / "marker"
        plugin(self.root, "marker.py", f"from pathlib import Path\nPath({str(marker)!r}).touch()\n")
        self.process = asyncio.create_task(self.runtime.serve(self.root))
        frame = {"type": "init", "protocol_version": 1, "scan": scan(self.root)}
        await self.send(frame, frame)
        rejected = await self.receive()
        self.assertEqual((rejected["type"], rejected["error"]["code"]), ("startup_error", "INVALID_HANDSHAKE"))
        self.assertFalse(marker.exists())

    async def test_invalid_wire_closes_even_with_pending_call(self):
        plugin(self.root, "waiting.py", '''
            from telebox import command
            @command("wait")
            async def wait(msg): await msg.edit("waiting")
        ''')
        await self.start()
        await self.send(command("e1", "wait"))
        pause = await self.receive()
        self.assertEqual(pause["type"], "call")
        await self.host.write_handshake(HEADER.pack(1) + b"\xff")
        self.assertIsNone(await self.receive())
        self.assertEqual(await self.process, 1)
        self.assertEqual(self.runtime.pending, {})

    async def test_query_singleflight_cancel_failure_and_invalidation(self):
        event = EventContext("event", self.runtime)
        token = current_event.set(event)
        entered, release = asyncio.Event(), asyncio.Event()
        result = object()
        calls = 0

        async def query():
            nonlocal calls
            calls += 1
            entered.set()
            await release.wait()
            return result

        try:
            first = asyncio.create_task(event.singleflight("shared", query))
            await entered.wait()
            second = asyncio.create_task(event.singleflight("shared", query))
            first.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await first
            release.set()
            self.assertIs(await second, result)
            self.assertIs(await event.singleflight("shared", query), result)
            self.assertEqual(calls, 1)

            async def fail():
                raise TelegramError("CALL_TIMEOUT", "host timed out")

            with self.assertRaisesRegex(TelegramError, "host timed out"):
                await event.singleflight("retry", fail)
            self.assertIs(await event.singleflight("retry", query), result)
            event.close()
            self.assertEqual(event.cache, {})
            with self.assertRaises(TelegramError) as raised:
                await event.singleflight("shared", query)
            self.assertEqual(raised.exception.code, "EVENT_CLOSED")
        finally:
            event.close()
            current_event.reset(token)


class RuntimeWireTest(unittest.IsolatedAsyncioTestCase):
    async def test_in_progress_frame_control_priority_and_queue_removal(self):
        left, right = socket.socketpair()
        with left, right:
            left.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
            writer, reader = Wire(left), Wire(right)
            first = {"type": "data", "text": "x" * (FRAME_LIMIT - 100)}
            writer.enqueue(first)
            task = asyncio.create_task(writer.write())
            try:
                await asyncio.sleep(0)
                self.assertTrue(right.recv(1, socket.MSG_PEEK))
                second = {"type": "data", "text": "y" * (FRAME_LIMIT - 100)}
                discard = writer.enqueue(second)
                writer.enqueue(second)
                writer.enqueue(second)
                self.assertIsNone(writer.enqueue(second))
                writer.discard(discard)
                third = {"type": "data", "text": "z" * (FRAME_LIMIT - 100)}
                self.assertIsNotNone(writer.enqueue(third))
                control = {"type": "pong", "id": "p1"}
                writer.enqueue(control, control=True)
                self.assertEqual(await asyncio.wait_for(reader.receive(), 3), first)
                self.assertEqual(await asyncio.wait_for(reader.receive(), 3), control)
                self.assertEqual(await asyncio.wait_for(reader.receive(), 3), second)
                self.assertEqual(await asyncio.wait_for(reader.receive(), 3), second)
                self.assertEqual(await asyncio.wait_for(reader.receive(), 3), third)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_invalid_lengths_truncation_and_non_object(self):
        for frame in (HEADER.pack(0), HEADER.pack(FRAME_LIMIT + 1), b"\x00\x00", HEADER.pack(2) + b"{",
                      HEADER.pack(2) + b"[]", HEADER.pack(1) + b"{"):
            with self.subTest(frame=frame):
                left, right = socket.socketpair()
                with left, right:
                    right.sendall(frame)
                    right.shutdown(socket.SHUT_WR)
                    with self.assertRaises(WireError):
                        await asyncio.wait_for(Wire(left).receive(), 3)


class RuntimeZipappTest(unittest.TestCase):
    def test_packaged_entry_scans_then_serves_fd3_without_stdio_protocol(self):
        root = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as directory:
            plugins = Path(directory) / "plugins"
            plugins.mkdir()
            plugin(plugins, "hello.py", '''
                from telebox import command
                print("plugin import log")
                @command("hello")
                async def hello(msg): pass
            ''')
            archive = Path(directory) / "runtime.pyz"
            with zipfile.ZipFile(archive, "w") as package:
                package.writestr("__main__.py", "from main import main\nmain()\n")
                package.write(root / "main.py", "main.py")
                for source in (root / "telebox").rglob("*.py"):
                    package.write(source, source.relative_to(root))
            scan_result = subprocess.run([sys.executable, str(archive), "--scan", str(plugins)],
                                         cwd=directory, capture_output=True, text=True, timeout=5, check=True)
            manifest = json.loads(scan_result.stdout)
            self.assertEqual(manifest["commands"][0]["name"], "hello")
            host, guest = socket.socketpair()
            with host, guest:
                host.settimeout(5)
                # Keep the inherited socket descriptor, then exec with it in protocol slot 3.
                launch = "import os,sys; os.dup2(int(sys.argv[1]),3); os.execv(sys.executable,[sys.executable,*sys.argv[2:]])"
                with subprocess.Popen([sys.executable, "-c", launch, str(guest.fileno()), str(archive), str(plugins)],
                                      cwd=directory, pass_fds=(guest.fileno(),), stdin=subprocess.DEVNULL,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
                    try:
                        guest.close()
                        host.sendall(encode({"type": "init", "protocol_version": 1, "scan": manifest}))
                        with host.makefile("rb") as stream:
                            size, = HEADER.unpack(stream.read(HEADER.size))
                            ready = json.loads(stream.read(size))
                            self.assertEqual(ready["activeCommands"], ["hello"])
                        host.shutdown(socket.SHUT_RDWR)
                        stdout, stderr = child.communicate(timeout=5)
                        self.assertEqual(child.returncode, 0, stderr)
                        self.assertEqual(stdout.decode().strip(), "plugin import log")
                    finally:
                        if child.returncode is None:
                            child.kill()

    def test_zipapp_exits_cleanly_on_sigint_and_sigterm(self):
        root = Path(__file__).resolve().parent.parent
        for sig in (signal.SIGINT, signal.SIGTERM):
            with self.subTest(signal=sig.name), tempfile.TemporaryDirectory() as directory:
                base = Path(directory)
                plugins = base / "plugins"
                plugins.mkdir()
                archive = base / "runtime.pyz"
                with zipfile.ZipFile(archive, "w") as package:
                    package.writestr("__main__.py", "from main import main\nraise SystemExit(main())\n")
                    package.write(root / "main.py", "main.py")
                    for source in (root / "telebox").rglob("*.py"):
                        package.write(source, source.relative_to(root))
                manifest = scan(plugins)
                host, guest = socket.socketpair()
                with host, guest:
                    host.settimeout(5)
                    launch = "import os,sys; os.dup2(int(sys.argv[1]),3); os.execv(sys.executable,[sys.executable,*sys.argv[2:]])"
                    with subprocess.Popen([sys.executable, "-c", launch, str(guest.fileno()), str(archive), str(plugins)],
                                          cwd=directory, pass_fds=(guest.fileno(),), stdin=subprocess.DEVNULL,
                                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
                        try:
                            guest.close()
                            host.sendall(encode({"type": "init", "protocol_version": 1, "scan": manifest}))
                            with host.makefile("rb") as stream:
                                size, = HEADER.unpack(stream.read(HEADER.size))
                                self.assertEqual(json.loads(stream.read(size))["type"], "ready")
                            child.send_signal(sig)
                            _, stderr = child.communicate(timeout=5)
                            self.assertEqual(child.returncode, 0, stderr.decode())
                            self.assertNotIn("Traceback", stderr.decode())
                            self.assertNotIn("KeyboardInterrupt", stderr.decode())
                        finally:
                            if child.returncode is None:
                                child.kill()
