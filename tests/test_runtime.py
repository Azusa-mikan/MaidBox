import asyncio
import json
import signal
import socket
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

from telebox._context import EventContext, TelegramError, current_event
from telebox._runtime import PROTOCOL_VERSION, RUNTIME_VERSION, Runtime
from telebox._scan import scan
from telebox._wire import FRAME_LIMIT, HEADER, Wire, WireError, encode

ME = {"_type": "User", "type": "user", "id": "9007199254740993", "first_name": "Bridge"}
MESSAGE = {
    "_type": "Message", "ref": "m1", "id": 42, "chat_id": "42", "sender_id": None,
    "peer": {"type": "user", "id": "42"}, "sender": None, "text": ".run",
    "entities": [], "date": 1, "edit_date": None, "out": True,
    "is_private": True, "is_group": False, "is_channel": False, "reply_to": None,
    "fwd_from": None, "media": None, "grouped_id": None, "via_bot_id": None,
}


def plugin(root, name, source):
    (root / name).write_text(textwrap.dedent(source), encoding="utf-8")


def command(event, name, args=""):
    return {"type": "event", "id": event, "kind": "command", "command": name,
            "message": MESSAGE, "args": args, "trigger": None, "rewritten": False}


def init(tmp_dir, manifest, version=PROTOCOL_VERSION):
    return {"type": "init", "protocol_version": version, "runtime_version": RUNTIME_VERSION,
            "scan": manifest, "tmp_dir": str(tmp_dir), "me": ME}


class RuntimeTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name) / "plugins"
        self.root.mkdir()
        self.tmp = self.root.parent / "spool"
        self.scope_count = 0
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
        await self.host.write_handshake(b"".join(encode(
            {"tmp_dir": str(self.tmp / frame["id"]), **frame}
            if frame["type"] in ("activate", "manage", "shutdown", "event") and not frame.get("internal") else frame
        ) for frame in frames))

    async def succeed(self, request, value=None):
        await self.send({"type": "result", "id": request["id"], "ok": True, "value": value})

    async def receive(self):
        return await asyncio.wait_for(self.host.receive(), 3)

    async def start(self, manifest=None, version=PROTOCOL_VERSION, *, activate=True):
        self.process = asyncio.create_task(self.runtime.serve(self.root))
        await self.send(init(self.tmp, scan(self.root) if manifest is None else manifest, version))
        ready = await self.receive()
        if activate and ready["type"] == "ready":
            active = await self.lifecycle("activate")
            self.assertTrue(active["ok"], active)
            ready.update(active["value"])
        return ready

    async def lifecycle(self, kind, **fields):
        request = f"lifecycle-{kind}-{self.scope_count}"
        await self.send({"type": kind, "id": request, **fields})
        while (reply := await self.receive())["id"] != request:
            self.assertEqual((reply["type"], reply["event"], reply["target"]), ("call", request, "host"))
            if reply["method"] == "scope_open":
                self.scope_count += 1
                event = f"scope-{self.scope_count}"
                await self.succeed(reply, {"event": event, "tmp_dir": str(self.tmp / event)})
            else:
                self.assertEqual(reply["method"], "scope_close")
                await self.succeed(reply)
        return reply

    async def test_scan_then_import_and_verify_at_file_granularity(self):
        marker = self.root / "marker"
        plugin(self.root, "bridge_test_base.py", f'''
            from pathlib import Path
            from telebox import listener, cron
            marker = Path({str(marker)!r})
            marker.write_text(marker.read_text() + "x" if marker.exists() else "x")
            @listener("dup")
            async def first(msg): pass
            @listener("good")
            async def good(msg):
                """Public help."""
            @cron("0 8 * * *")
            async def bad_cron(must_not_have_params): pass
        ''')
        plugin(self.root, "bridge_test_dependent.py", '''
            __plugin_meta__ = {"dependencies": {"bridge_test_base": ""}}
            from maidbox_plugins import bridge_test_base
            from telebox import listener
            @listener("dup")
            async def second(msg): pass
            @listener("not_active")
            async def lost(msg): pass
            lost = bridge_test_base.good
        ''')
        plugin(self.root, "broken_import.py", '''
            from telebox import listener
            @listener()
            async def lost(msg): pass
            raise RuntimeError("private exception details")
        ''')
        plugin(self.root, "broken_syntax.py", "async def break_here(:\n")
        plugin(self.root, "_ignore.py", "raise RuntimeError('not scanned')\n")
        plugin(self.root, "changed.py", 'from telebox import listener\n@listener("old")\nasync def run(msg): pass\n')
        manifest = scan(self.root)
        self.assertFalse(marker.exists())
        self.assertEqual([entry["name"] for entry in manifest["commands"]], ["good", "not_active", "old"])
        self.assertEqual(manifest["commands"][0]["description"], "Public help.")
        self.assertEqual({row["file"] for row in manifest["failures"]},
                         {"bridge_test_base.py", "bridge_test_dependent.py", "broken_syntax.py"})
        plugin(self.root, "changed.py", 'from telebox import listener\n@listener("new")\nasync def run(msg): pass\n')
        ready = await self.start(manifest)
        self.assertEqual(ready["activeCommands"], ["good"])
        self.assertEqual(ready["listeners"], [])
        self.assertEqual(ready["cronTasks"], [])
        self.assertEqual(marker.read_text(), "x")
        self.assertLessEqual({"broken_import.py", "bridge_test_dependent.py", "changed.py"},
                             {row["file"] for row in ready["failures"]})
        self.assertNotIn("private exception details", repr(ready))
        await self.send(command("unknown", "new"), command("ok", "good"))
        results = {reply["id"]: reply for reply in (await self.receive(), await self.receive())}
        self.assertEqual(results["unknown"]["error"]["code"], "COMMAND_NOT_FOUND")
        self.assertEqual(results["ok"], {"type": "result", "id": "ok", "ok": True, "value": None})

    async def test_fragmentation_reverse_call_results_and_live_probe(self):
        plugin(self.root, "run.py", '''
            from telebox import listener
            @listener("run")
            async def run(msg):
                await msg.edit(f"{len(msg.args)}: {msg.raw_args}")
                return "plugin return ignored"
        ''')
        self.assertEqual((await self.start())["activeCommands"], ["run"])
        payload = encode({**command("e1", "run", "你好\n  世界"), "tmp_dir": str(self.tmp / "e1")})
        midpoint = payload.index("你".encode()) + 1
        second = {**command("e2", "run", "two"), "tmp_dir": str(self.tmp / "e2")}
        for chunk in (payload[:2], payload[2:midpoint], payload[midpoint:] + encode(second)):
            await self.host.write_handshake(chunk)
            await asyncio.sleep(0)
        calls = {row["event"]: row for row in (await self.receive(), await self.receive())}
        self.assertEqual(calls["e1"]["params"]["text"], "2: 你好\n  世界")
        self.assertEqual(calls["e2"]["params"]["text"], "1: two")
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
        await self.succeed(calls["e1"], {**MESSAGE, "ref": "edited1"})
        self.assertEqual(await self.receive(), {"type": "result", "id": "e1", "ok": True, "value": None})

    async def test_cancel_keeps_task_until_exit_without_cancel_ack(self):
        plugin(self.root, "cancel_me.py", '''
            import asyncio
            from telebox import listener, cron
            gate = asyncio.Event()
            @listener("wait")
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
        self.assertEqual(await self.receive(), {"type": "call_cancel", "id": call["id"], "event": "e1"})
        pong = await self.receive()
        self.assertEqual((pong["id"], pong["active_tasks"], pong["pending_calls"]), ("p1", 1, 0))
        await self.send({"type": "event", "id": "e2", "kind": "cron", "task": "cancel_me.py:release"})
        replies = {row["id"]: row for row in (await self.receive(), await self.receive())}
        self.assertEqual(replies["e1"]["error"]["code"], "CANCELLED")
        self.assertEqual(replies["e2"], {"type": "result", "id": "e2", "ok": True, "value": None})

    async def test_bad_handshake_cannot_import_plugin(self):
        marker = self.root / "marker"
        plugin(self.root, "marker.py", f"from pathlib import Path\nPath({str(marker)!r}).touch()\n")
        rejected = await self.start(version=PROTOCOL_VERSION - 1)
        self.assertEqual((rejected["type"], rejected["error"]["code"]), ("startup_error", "PROTOCOL_MISMATCH"))
        self.assertIsNone(await self.receive())
        self.assertFalse(marker.exists())

    async def test_pipelined_handshake_is_rejected_before_import(self):
        marker = self.root / "marker"
        plugin(self.root, "marker.py", f"from pathlib import Path\nPath({str(marker)!r}).touch()\n")
        self.process = asyncio.create_task(self.runtime.serve(self.root))
        frame = init(self.tmp, scan(self.root))
        await self.send(frame, frame)
        rejected = await self.receive()
        self.assertEqual((rejected["type"], rejected["error"]["code"]), ("startup_error", "INVALID_HANDSHAKE"))
        self.assertFalse(marker.exists())

    async def test_invalid_wire_closes_even_with_pending_call(self):
        plugin(self.root, "waiting.py", '''
            from telebox import listener
            @listener("wait")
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

    async def test_activation_probe_and_shutdown_use_a_fresh_scope_per_plugin(self):
        plugin(self.root, "hooks.py", '''
            from telebox import client, listener, on_load, on_unload
            from telebox._context import TelegramError

            old = None
            @on_load()
            async def load():
                global old
                assert client.me.id == 9007199254740993
                old = await client.get_messages(42, 42)

            @listener("run")
            async def run(msg):
                await old.edit("must not send an old ref")

            @on_unload()
            async def unload():
                try:
                    await old.edit("must not send an old ref")
                except TelegramError as error:
                    assert error.code in {"INVALID_REF", "EVENT_CLOSED"}
                else:
                    raise AssertionError("stale message escaped the load event")
                fresh = await client.get_messages(42, 42)
                await fresh.edit("unload")
        ''')
        self.assertEqual((await self.start(activate=False))["type"], "ready")
        await self.send(command("premature", "run"), {"type": "ping", "id": "p"},
                        {"type": "event", "id": "probe", "kind": "command", "internal": True,
                         "command": "__maidbox_health"})
        responses = {reply["id"]: reply for reply in (await self.receive(), await self.receive(), await self.receive())}
        self.assertEqual(responses["premature"]["error"]["code"], "RUNTIME_INACTIVE")
        self.assertEqual(responses["p"]["active_tasks"], 0)
        self.assertEqual(responses["probe"]["value"], "ok")
        await self.send({"type": "activate", "id": "selected"})
        await self.open_scope("selected", "load")
        call = await self.receive()
        self.assertEqual((call["event"], call["method"]), ("load", "get_messages"))
        await self.succeed(call, {**MESSAGE, "ref": "load-ref"})
        await self.close_scope("selected", "load")
        self.assertEqual((await self.receive())["value"]["activeCommands"], ["run"])
        await self.send(command("command", "run"))
        denied = await self.receive()
        self.assertEqual((denied["type"], denied["id"]), ("result", "command"))
        self.assertIn(denied["error"]["code"], {"INVALID_REF", "EVENT_CLOSED"})
        await self.send({"type": "shutdown", "id": "quiesce"})
        await self.open_scope("quiesce", "unload")
        fresh = await self.receive()
        self.assertEqual((fresh["event"], fresh["method"]), ("unload", "get_messages"))
        await self.succeed(fresh, {**MESSAGE, "ref": "unload-ref"})
        edit = await self.receive()
        self.assertEqual((edit["event"], edit["target"], edit["params"]["text"]), ("unload", "unload-ref", "unload"))
        await self.succeed(edit, {**MESSAGE, "ref": "unload-edited"})
        await self.close_scope("quiesce", "unload")
        self.assertEqual(await self.receive(), {"type": "result", "id": "quiesce", "ok": True, "value": None})
        self.assertIsNone(await self.receive())
        self.assertEqual(await self.process, 0)

    async def open_scope(self, parent, event):
        call = await self.receive()
        self.assertEqual((call["event"], call["target"], call["method"]), (parent, "host", "scope_open"))
        await self.succeed(call, {"event": event, "tmp_dir": str(self.tmp / event)})

    async def close_scope(self, parent, event):
        call = await self.receive()
        self.assertEqual((call["event"], call["target"], call["method"], call["params"]),
                         (parent, "host", "scope_close", {"event": event}))
        await self.succeed(call)

    async def test_disable_cancels_only_the_target_plugin_and_updates_manifest(self):
        for name in ("these", "other"):
            plugin(self.root, f"{name}.py", f'''
                from telebox import listener, on_unload
                @listener({name!r})
                async def run(msg):
                    await msg.edit({name!r})
                @on_unload()
                async def unload(): pass
            ''')
        await self.start()
        await self.send(command("remove", "these"), command("keep", "other"))
        calls = {reply["event"]: reply for reply in (await self.receive(), await self.receive())}
        await self.send({"type": "manage", "id": "disable", "action": "disable", "plugin": "these", "scan": scan(self.root)})
        cancelled = await self.receive()
        self.assertEqual(cancelled, {"type": "call_cancel", "id": calls["remove"]["id"], "event": "remove"})
        aborted = await self.receive()
        self.assertEqual((aborted["id"], aborted["error"]["code"]), ("remove", "CANCELLED"))
        await self.open_scope("disable", "unload-these")
        await self.close_scope("disable", "unload-these")
        disabled = await self.receive()
        self.assertEqual(disabled["value"]["activeCommands"], ["other"])
        self.assertFalse(next(row for row in disabled["value"]["plugins"] if row["id"] == "these")["enabled"])
        await self.succeed(calls["keep"], {**MESSAGE, "ref": "edited-other"})
        self.assertEqual(await self.receive(), {"type": "result", "id": "keep", "ok": True, "value": None})

    async def test_reload_failure_publishes_manifest_when_old_generation_was_removed(self):
        plugin(self.root, "replace.py", '''
            from telebox import listener
            @listener("replace")
            async def run(msg): pass
        ''')
        await self.start()
        plugin(self.root, "replace.py", '''
            from telebox import listener, on_load
            @listener("replace")
            async def run(msg): pass
            @on_load()
            async def broken(): raise ValueError("private load details")
        ''')
        failed = await self.lifecycle("manage", action="reload", plugin="replace", scan=scan(self.root))
        self.assertTrue(failed["ok"])
        self.assertEqual(failed["value"]["activeCommands"], [])
        self.assertIn("code", failed["value"]["error"])
        self.assertNotIn("private load details", repr(failed))
        await self.send(command("removed", "replace"))
        self.assertEqual((await self.receive())["error"]["code"], "COMMAND_NOT_FOUND")

    async def test_listener_priority_stop_and_structured_failure(self):
        trace = self.root / "trace"
        plugin(self.root, "ordered.py", f'''
            from pathlib import Path
            from telebox import listener
            trace = Path({str(trace)!r})
            def record(value):
                with trace.open("a") as stream: stream.write(value)
            @listener(priority=-1)
            async def low(msg): record("low ")
            @listener(priority=10)
            async def first(msg): record("first ")
            @listener(priority=10)
            async def second(client, msg):
                assert msg.client is client
                record("second ")
                msg.stop_propagation()
                raise ValueError("not sent in the result")
            @listener(priority=100, filters=lambda msg: not msg.edited)
            async def top(msg):
                assert msg.edited is False
                record("top ")
        ''')
        await self.start()
        await self.send({"type": "event", "id": "update", "kind": "message", "outgoing": False, "edited": False,
                         "message": {**MESSAGE, "out": False, "edit_date": 123}})
        result = await self.receive()
        self.assertEqual(result["error"], {"code": "PLUGIN_ERROR", "message": "ValueError"})
        self.assertEqual(trace.read_text(), "top first second ")

    async def test_typed_and_raw_updates_share_scope_and_isolate_subscriber_errors(self):
        plugin(self.root, "updates.py", '''
            from telebox import client, plugins, raw
            from telebox._context import current_event
            typed = []
            @plugins.on("telegram.deleted_messages")
            async def deleted(update):
                assert isinstance(update, raw.types.UpdateDeleteMessages)
                assert update.messages == [42]
                typed.append((update, current_event.get()))
                raise ValueError("failed typed subscription")
            @plugins.on("telegram.raw_update")
            async def raw_update(update):
                if typed:
                    typed_update, typed_event = typed.pop()
                    assert update is typed_update and current_event.get() is typed_event
                await client.get_me()
        ''')
        ready = await self.start()
        self.assertEqual(set(ready["updates"]), {"deleted_messages", "raw_update"})
        payload = {"_": "updateDeleteMessages", "messages": [42], "pts": 10, "ptsCount": 1}
        for event, name, ok in (("typed-update", "deleted_messages", False), ("raw-only", None, True),
                                ("explicit-raw", "raw_update", True)):
            await self.send({"type": "event", "id": event, "kind": "update", "name": name, "update": payload})
            call = await self.receive()
            self.assertEqual((call["type"], call["event"], call["method"]), ("call", event, "get_me"))
            await self.succeed(call, ME)
            result = await self.receive()
            self.assertEqual((result["id"], result["ok"]), (event, ok))
            if not ok:
                self.assertEqual(result["error"], {"code": "PLUGIN_ERROR", "message": "ValueError"})

    async def test_malformed_named_update_is_rejected_before_dispatch(self):
        await self.start()
        await self.send({"type": "event", "id": "bad", "kind": "update", "name": ["poll"],
                         "update": {"_": "updateDeleteMessages", "messages": [], "pts": 1, "ptsCount": 1}})
        self.assertIsNone(await self.receive())
        self.assertEqual(await self.process, 1)

    async def test_detached_listener_cannot_borrow_a_later_listeners_active_turn(self):
        plugin(self.root, "detached.py", '''
            import asyncio
            from telebox import listener
            from telebox._context import TelegramError
            gate = asyncio.Event()
            orphan = None
            @listener(priority=1)
            async def first(msg):
                global orphan
                async def after_return():
                    await gate.wait()
                    await msg.edit("unexpected side effect")
                orphan = asyncio.create_task(after_return())
            @listener()
            async def second(msg):
                gate.set()
                try:
                    await orphan
                except TelegramError as error:
                    assert error.code == "EVENT_CLOSED"
                else:
                    raise AssertionError("detached listener escaped its turn")
        ''')
        await self.start()
        await self.send({"type": "event", "id": "update", "kind": "message", "outgoing": False, "edited": False,
                         "message": {**MESSAGE, "out": False}})
        self.assertEqual(await self.receive(), {"type": "result", "id": "update", "ok": True, "value": None})

    async def test_background_request_waits_for_activation_then_runs_in_new_event(self):
        plugin(self.root, "scheduled.py", '''
            from telebox import on_load, scheduler
            from telebox._context import current_event
            original = None
            async def work():
                event = current_event.get()
                assert event is not original and event.plugin_id == "scheduled"
                await event.call("client", "get_me", {})
            @on_load()
            async def started():
                global original
                original = current_event.get()
                await scheduler.add("now", work, delay=0)
        ''')
        await self.start(activate=False)
        activated = await self.lifecycle("activate")
        self.assertEqual(activated["value"]["loadedFiles"], ["scheduled.py"])
        admission = await self.receive()
        self.assertEqual((admission["type"], admission["plugin"]), ("background", "scheduled"))
        await self.succeed(admission)
        await self.send({"type": "event", "id": "background-event", "kind": "background", "plugin": "scheduled",
                         "task": admission["task"]})
        call = await self.receive()
        self.assertEqual((call["event"], call["method"]), ("background-event", "get_me"))
        await self.succeed(call, ME)
        self.assertEqual(await self.receive(), {"type": "result", "id": "background-event", "ok": True, "value": None})

    async def test_cancelled_conversation_wait_releases_individual_call_and_scope(self):
        plugin(self.root, "inbox.py", '''
            import asyncio
            from telebox import listener
            @listener("inbox")
            async def run(client, msg):
                async with client.conversation(msg.chat.id) as inbox:
                    waiting = asyncio.create_task(inbox.get_response())
                    # The host signals when the long poll is pending.
                    await msg.edit("interrupt")
                    waiting.cancel()
                    try:
                        await waiting
                    except asyncio.CancelledError:
                        pass
        ''')
        await self.start()
        await self.send(command("inbox-event", "inbox"))
        opened = await self.receive()
        self.assertEqual((opened["event"], opened["target"], opened["method"]),
                         ("inbox-event", "host", "conversation_open"))
        await self.succeed(opened, "stream")
        calls = {reply["method"]: reply for reply in (await self.receive(), await self.receive())}
        self.assertEqual(calls["conversation_next"]["params"], {"stream": "stream"})
        await self.succeed(calls["edit"], {**MESSAGE, "ref": "new"})
        cancel = await self.receive()
        self.assertEqual(cancel, {"type": "call_cancel", "id": calls["conversation_next"]["id"], "event": "inbox-event"})
        closed = await self.receive()
        self.assertEqual((closed["method"], closed["params"]), ("conversation_close", {"stream": "stream"}))
        await self.send({"type": "result", "id": calls["conversation_next"]["id"], "ok": True, "value": MESSAGE})
        await self.succeed(closed)
        self.assertEqual(await self.receive(), {"type": "result", "id": "inbox-event", "ok": True, "value": None})

    async def test_deferred_media_keeps_own_scope_until_transfer_finishes(self):
        plugin(self.root, "deferred.py", '''
            from telebox import listener
            from telebox._context import current_event
            @listener("save")
            async def save(msg):
                event = current_event.get()
                event._runtime.defer_transfer(event, lambda: msg.edit("deferred work"))
        ''')
        await self.start()
        await self.send(command("defer", "save"))
        call = await self.receive()
        self.assertEqual((call["type"], call["event"], call["target"]), ("call", "defer", MESSAGE["ref"]))
        await self.send({"type": "ping", "id": "live"})
        self.assertEqual((await self.receive())["active_tasks"], 1)
        await self.succeed(call, {**MESSAGE, "ref": "completed"})
        self.assertEqual(await self.receive(), {"type": "result", "id": "defer", "ok": True, "value": None})

    async def test_progress_callback_failure_cancels_its_call_without_blocking_probe(self):
        plugin(self.root, "progress.py", '''
            import asyncio
            from telebox import listener
            from telebox._context import current_event
            release = asyncio.Event()
            @listener("transfer")
            async def transfer(msg):
                event = current_event.get()
                async def progress(current, total, label):
                    assert (current, total, label) == (10, None, "label")
                    assert current_event.get() is event
                    await release.wait()
                    raise ValueError("stop transfer")
                await event.call("client", "download_media", {}, progress=progress, progress_args=("label",))
            @listener("release")
            async def unblock(msg): release.set()
        ''')
        await self.start()
        await self.send(command("download", "transfer"))
        call = await self.receive()
        self.assertTrue(call["progress"])
        await self.send({"type": "call_progress", "id": call["id"], "event": "download", "current": 10, "total": None},
                        {"type": "ping", "id": "live"})
        self.assertEqual((await self.receive())["id"], "live")
        await self.send(command("release-event", "release"))
        replies = {reply["id"]: reply for reply in (await self.receive(), await self.receive(), await self.receive())}
        self.assertEqual(replies[call["id"]], {"type": "call_cancel", "id": call["id"], "event": "download"})
        self.assertEqual(replies["download"]["error"], {"code": "PLUGIN_ERROR", "message": "ValueError"})
        self.assertTrue(replies["release-event"]["ok"])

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


class RuntimeModuleTest(unittest.TestCase):
    def test_packaged_entry_scans_then_serves_fd3_without_stdio_protocol(self):
        with tempfile.TemporaryDirectory() as directory:
            plugins = Path(directory) / "plugins"
            plugins.mkdir()
            plugin(plugins, "hello.py", '''
                from telebox import listener
                print("plugin import log")
                @listener("hello")
                async def hello(msg): pass
            ''')
            scan_result = subprocess.run([sys.executable, "-I", "-m", "telebox", "--scan", str(plugins)],
                                         cwd=directory, capture_output=True, text=True, timeout=5, check=True)
            manifest = json.loads(scan_result.stdout)
            self.assertEqual(manifest["commands"][0]["name"], "hello")
            host, guest = socket.socketpair()
            with host, guest:
                host.settimeout(5)
                # Keep the inherited socket descriptor, then exec with it in protocol slot 3.
                launch = "import os,sys; os.dup2(int(sys.argv[1]),3); os.execv(sys.executable,[sys.executable,*sys.argv[2:]])"
                with subprocess.Popen([sys.executable, "-c", launch, str(guest.fileno()), "-I", "-m", "telebox", str(plugins)],
                                      cwd=directory, pass_fds=(guest.fileno(),), stdin=subprocess.DEVNULL,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
                    try:
                        guest.close()
                        host.sendall(encode(init(Path(directory) / "spool", manifest)))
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

    def test_module_exits_cleanly_on_sigint_and_sigterm(self):
        for sig in (signal.SIGINT, signal.SIGTERM):
            with self.subTest(signal=sig.name), tempfile.TemporaryDirectory() as directory:
                plugins = Path(directory) / "plugins"
                plugins.mkdir()
                manifest = scan(plugins)
                host, guest = socket.socketpair()
                with host, guest:
                    host.settimeout(5)
                    launch = "import os,sys; os.dup2(int(sys.argv[1]),3); os.execv(sys.executable,[sys.executable,*sys.argv[2:]])"
                    with subprocess.Popen([sys.executable, "-c", launch, str(guest.fileno()), "-I", "-m", "telebox", str(plugins)],
                                          cwd=directory, pass_fds=(guest.fileno(),), stdin=subprocess.DEVNULL,
                                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
                        try:
                            guest.close()
                            host.sendall(encode(init(Path(directory) / "spool", manifest)))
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
