import asyncio
import os
import sys
import textwrap
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from telebox import filters
from telebox._context import current_event
from telebox._registry import PluginUnavailableError, Registry, plugins
from telebox._scan import scan, validate_manifest


class RegistryTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        instance = TemporaryDirectory()
        self.addCleanup(instance.cleanup)
        self.root = Path(instance.name) / "maidbox_plugins"
        self.root.mkdir()
        self.calls = []

    def source(self, file, source):
        path = self.root / file
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(textwrap.dedent(source), encoding="utf-8")
        return path

    def registry(self, manifest=None):
        registry = Registry(self.root, scan(self.root) if manifest is None else manifest)
        self.addAsyncCleanup(registry.close)
        return registry

    async def run_plugin(self, id, path, handlers, *, activating):
        self.calls.append(("load" if activating else "unload", id))
        token = current_event.set(SimpleNamespace(active=True))
        try:
            for handler in handlers:
                await handler.invoke()
        finally:
            current_event.reset(token)

    async def drain(self, id):
        self.calls.append(("drain", id))

    def statuses(self, registry):
        return {row["id"]: row["status"] for row in registry.ready()["plugins"]}

    async def test_package_entry_controls_import_and_handler_readiness(self):
        marker = self.root / "imported"
        self.source("box/__init__.py", f"""
            from pathlib import Path
            from .handlers import callback
            Path({str(marker)!r}).touch()
        """)
        self.source("box/handlers.py", """
            from telebox._registry import listener
            @listener(command='packagecmd', description='package help', parameters='<name>')
            async def callback(): pass
            @listener(priority=-2, outgoing=True, edited=True)
            async def after(): pass
            @listener(priority=3)
            async def before(): pass
        """)
        self.source("box/unused.py", """
            from telebox._registry import listener
            raise RuntimeError('never import this')
            @listener('not_imported')
            async def dormant(): pass
        """)
        self.source("box/invalid.py", "def invalid(:")
        manifest = validate_manifest(scan(self.root))
        self.assertFalse(marker.exists())
        self.assertEqual({cmd["file"] for cmd in manifest["commands"]}, {"box/handlers.py", "box/unused.py"})
        self.assertIn({"file": "box/handlers.py", "handler": "callback", "name": "packagecmd",
                       "description": "package help\n<name>"}, manifest["commands"])
        registry = self.registry(manifest)
        self.assertTrue(marker.exists())
        self.assertNotIn("maidbox_plugins.box.unused", sys.modules)
        self.assertEqual(registry.ready()["loadedFiles"], ["box/__init__.py"])
        self.assertEqual(registry.ready()["activeCommands"], ["packagecmd"])
        self.assertEqual(registry.ready()["failures"], [])
        await registry.activate(self.run_plugin)
        self.assertEqual([handler.func.__name__ for handler in registry.listeners], ["before", "after"])
        self.assertEqual(registry.ready()["listeners"][1],
                         {"file": "box/handlers.py", "handler": "after", "priority": -2,
                          "outgoing": True, "edited": True})

    async def test_reload_recovers_transitive_dependencies_without_touching_unrelated(self):
        def location(version, city, file="location.py"):
            return self.source(file, f"""
                from telebox._services import logger
                __plugin_meta__ = {{'id': 'location', 'version': {version!r}}}
                async def get_city(): return ({city!r}, logger.name)
            """)

        provider = location("1", "A")
        self.source("middle.py", """
            from location import get_city
            from telebox._registry import on_unload
            __plugin_meta__ = {'dependencies': {'location': '>=1'}}
            async def city(): return await get_city()
            @on_unload()
            async def farewell():
                assert (await get_city())[1] == 'maidbox.plugin.location'
        """)
        self.source("top.py", """
            from maidbox_plugins.middle import city
            from telebox._registry import plugins
            __plugin_meta__ = {'dependencies': {'middle': ''}}
            async def both(): return (await city(), await plugins.get('location').get_city())
        """)
        self.source("other.py", "value = object()")
        registry = self.registry()
        self.assertEqual(self.calls, [])
        await registry.activate(self.run_plugin)
        self.assertLess(self.calls.index(("load", "location")), self.calls.index(("load", "middle")))
        self.assertLess(self.calls.index(("load", "middle")), self.calls.index(("load", "top")))
        old_handle = plugins.get("location")
        old_function = old_handle.get_city
        unrelated_value = plugins.get("other").value
        self.assertEqual(await plugins.get("top").both(), (("A", "maidbox.plugin.location"),) * 2)

        # Equal length and mtime prevent a timestamp-based .pyc loader from seeing the change.
        stamp = provider.stat().st_mtime_ns
        location("2", "B")
        os.utime(provider, ns=(stamp, stamp))
        self.calls.clear()
        await registry.manage("reload", "location", self.run_plugin, self.drain)
        self.assertEqual(self.calls, [("drain", "top"), ("unload", "top"), ("drain", "middle"),
                                      ("unload", "middle"), ("drain", "location"), ("unload", "location"),
                                      ("load", "location"), ("load", "middle"), ("load", "top")])
        self.assertIs(plugins.get("other").value, unrelated_value)
        self.assertEqual(await plugins.get("top").both(), (("B", "maidbox.plugin.location"),) * 2)
        with self.assertRaises(PluginUnavailableError):
            await old_function()
        with self.assertRaises(PluginUnavailableError):
            _ = old_handle.get_city

        await registry.manage("disable", "location", self.run_plugin, self.drain)
        self.assertEqual(self.statuses(registry), {"location": "disabled", "middle": "blocked",
                                                 "top": "blocked", "other": "active"})
        self.assertIsNone(plugins.get("location"))
        provider.unlink()
        location("3", "C", file="lookup/__init__.py")
        await registry.close()
        registry = self.registry()
        await registry.activate(self.run_plugin)
        self.assertEqual(self.statuses(registry)["location"], "disabled")
        self.assertIsNone(plugins.get("top"))
        await registry.manage("enable", "location", self.run_plugin, self.drain)
        self.assertEqual(await plugins.get("top").both(), (("C", "maidbox.plugin.location"),) * 2)
        self.assertEqual(registry.active_path("location"), self.root / "lookup/__init__.py")

    async def test_cycles_versions_and_missing_provider_recover_independently(self):
        self.source("cycle_a.py", "__plugin_meta__ = {'dependencies': {'cycle_b': ''}}")
        self.source("cycle_b.py", "__plugin_meta__ = {'dependencies': {'cycle_a': '>=2'}}")
        self.source("optional.py", "__plugin_meta__ = {'dependencies': {'new_dep': ''}}")
        self.source("fine.py", "value = object()")
        registry = self.registry()
        await registry.activate(self.run_plugin)
        self.assertEqual(self.statuses(registry), {"cycle_a": "blocked", "cycle_b": "blocked",
                                                 "fine": "active", "optional": "blocked"})
        self.source("cycle_a.py", "__plugin_meta__ = {'version': '1'}")
        await registry.manage("reload", "cycle_a", self.run_plugin, self.drain)
        self.assertEqual(self.statuses(registry)["cycle_b"], "blocked")
        self.assertIn("requires >=2", (await registry.manage("info", "cycle_b", self.run_plugin,
                                                              self.drain))["plugin"]["reason"])
        self.source("cycle_a.py", "__plugin_meta__ = {'version': '2'}")
        await registry.manage("reload", "cycle_a", self.run_plugin, self.drain)
        self.assertEqual(self.statuses(registry)["cycle_b"], "active")
        self.source("new_dep.py", "value = 42")
        await registry.manage("enable", "new_dep", self.run_plugin, self.drain)
        self.assertEqual(self.statuses(registry)["optional"], "active")

    async def test_explicit_filters_receive_outgoing_and_edited_messages(self):
        self.source("listeners.py", """
            from telebox import filters, listener
            @listener()
            async def default(): pass
            @listener(filters=filters.outgoing)
            async def expression_outgoing(): pass
            @listener(filters=filters.edited)
            async def expression_edited(): pass
            @listener(outgoing=True)
            async def keyword_outgoing(): pass
            @listener(edited=True)
            async def keyword_edited(): pass
            @listener(filters=filters.edited, outgoing=False)
            async def edited_incoming(): pass
        """)
        registry = self.registry()
        await registry.activate(self.run_plugin)
        manifest = {row["handler"]: row for row in registry.ready()["listeners"]}

        async def matching(*, outgoing, edited):
            message = SimpleNamespace(outgoing=outgoing, edited=edited, edit_date=None)
            selected = set()
            for handler in registry.listeners:
                row = manifest[handler.func.__name__]
                if (outgoing and not row["outgoing"]) or (edited and not row["edited"]):
                    continue
                if await filters.matches(handler.filters, None, message):
                    selected.add(row["handler"])
            return selected

        self.assertEqual(await matching(outgoing=False, edited=False), {"default"})
        self.assertEqual(await matching(outgoing=True, edited=False), {"keyword_outgoing", "expression_outgoing"})
        self.assertEqual(await matching(outgoing=False, edited=True),
                         {"keyword_edited", "expression_edited", "edited_incoming"})
        self.assertEqual(await matching(outgoing=True, edited=True), {"expression_edited", "expression_outgoing"})

    async def test_telegram_subscriptions_advertise_and_scope_only_active_handlers(self):
        self.source("polls.py", """
            from telebox import logger, plugins
            observations = []
            @plugins.on('telegram.poll')
            async def poll(update): observations.append((update.total_voters, logger.name))
            @plugins.on('telegram.poll')
            async def count(update): observations.append(update.total_voters + 1)
            @plugins.on('telegram.chat_join_request')
            async def invalid(): raise AssertionError('bad signature')
        """)
        self.source("status.py", """
            from telebox import plugins
            @plugins.on('telegram.user_status')
            async def status(update): pass
            @plugins.on('app.status')
            async def custom(): pass
        """)
        with self.assertRaisesRegex(ValueError, "unsupported Telegram update"):
            plugins.on("telegram.misspelled")
        registry = self.registry()
        await registry.activate(self.run_plugin)
        self.assertEqual(registry.ready()["updates"], ["poll", "user_status"])
        self.assertTrue(any(row.get("handler") == "invalid" for row in registry.ready()["failures"]))
        observations = plugins.get("polls").observations
        handlers = registry.events["telegram.poll"]
        update = SimpleNamespace(total_voters=2)
        for handler in handlers:
            await handler.invoke_event(update)
        self.assertEqual(observations, [(2, "maidbox.plugin.polls"), 3])
        with self.assertRaisesRegex(ValueError, "cannot be emitted"):
            await plugins.emit("telegram.poll", update)
        await registry.manage("disable", "polls", self.run_plugin, self.drain)
        self.assertEqual(registry.ready()["updates"], ["user_status"])
        for handler in handlers:
            await handler.invoke_event(update)
        self.assertEqual(observations, [(2, "maidbox.plugin.polls"), 3])
        await registry.manage("disable", "status", self.run_plugin, self.drain)
        self.assertNotIn("updates", registry.ready())

    async def test_injection_and_custom_events_use_subscriber_services(self):
        self.source("user.py", """
            import logging
            from telebox._registry import listener, on_load, on_unload, plugins
            from telebox._sdk import Client, Message, client
            stats = []
            @listener('mixed')
            async def receive(message: Message, *, log: logging.Logger, bot: Client):
                stats.append((message, log.name, bot is client))
            @listener('bare')
            async def pyrogram(bot, msg): stats.append((bot is client, msg))
            @on_load()
            async def load(log: logging.Logger): stats.append(('load', log.name))
            @on_unload()
            async def unload(log: logging.Logger): stats.append(('unload', log.name))
            @plugins.on('test.counter')
            async def pushed(value):
                from telebox._services import logger
                stats.append((value, logger.name))
        """)
        registry = self.registry()
        await registry.activate(self.run_plugin)
        marker = object()
        await registry.commands["mixed"].invoke(marker)
        await registry.commands["bare"].invoke(marker)
        stats = plugins.get("user").stats
        with self.assertRaisesRegex(RuntimeError, "active MaidBox event"):
            await plugins.emit("test.counter", 41)
        token = current_event.set(SimpleNamespace(active=True))
        try:
            await plugins.emit("test.counter", 42)
        finally:
            current_event.reset(token)
        await registry.shutdown(self.run_plugin, self.drain)
        self.assertEqual(stats, [("load", "maidbox.plugin.user"), (marker, "maidbox.plugin.user", True),
                                 (True, marker), (42, "maidbox.plugin.user"), ("unload", "maidbox.plugin.user")])
        self.assertNotIn("maidbox_plugins", sys.modules)

    async def test_shutdown_reports_hook_failure_after_unloading_dependencies(self):
        self.source("base.py", """
            from telebox._registry import on_unload
            stats = []
            @on_unload()
            async def unload(): stats.append('base unloaded')
        """)
        self.source("consumer.py", """
            from telebox._registry import on_unload
            __plugin_meta__ = {'dependencies': {'base': ''}}
            @on_unload()
            async def unload(): raise ValueError('private details')
        """)
        registry = self.registry()
        await registry.activate(self.run_plugin)
        handle = plugins.get("base")
        stats = handle.stats
        with self.assertRaisesRegex(RuntimeError, r"^consumer: on_unload failed \(ValueError\)$"):
            await registry.shutdown(self.run_plugin, self.drain)
        self.assertEqual(stats, ["base unloaded"])
        with self.assertRaises(PluginUnavailableError):
            _ = handle.stats
        self.assertNotIn("maidbox_plugins", sys.modules)

    async def test_disable_drains_running_optional_api_before_unload(self):
        self.source("provider.py", """
            from telebox._registry import on_unload
            order = []
            @on_unload()
            async def unload(): order.append('unload')
            async def wait(started, blocker):
                started.set()
                try:
                    await blocker.wait()
                finally:
                    order.append('cancelled')
        """)
        registry = self.registry()
        await registry.activate(self.run_plugin)
        provider = plugins.get("provider")
        order = provider.order
        started, blocker = asyncio.Event(), asyncio.Event()
        consumer = asyncio.create_task(provider.wait(started, blocker))
        try:
            await asyncio.wait_for(started.wait(), 1)
            await registry.manage("disable", "provider", self.run_plugin, self.drain)
            self.assertTrue(consumer.cancelled())
            self.assertEqual(order, ["cancelled", "unload"])
        finally:
            consumer.cancel()
            await asyncio.gather(consumer, return_exceptions=True)

    async def test_load_failure_isolated_and_old_manifest_cannot_enable_new_command(self):
        self.source("failed.py", """
            from telebox._registry import on_load
            @on_load()
            async def fail(): raise RuntimeError('private details')
        """)
        self.source("child.py", "__plugin_meta__ = {'dependencies': {'failed': ''}}")
        self.source("changed.py", "from telebox._registry import listener\n@listener('old')\nasync def run(): pass\n")
        self.source("packages.py", "__requires__ = ['library>=1']")
        manifest = scan(self.root)
        self.source("changed.py", "from telebox._registry import listener\n@listener('new')\nasync def run(): pass\n")
        with patch("telebox._registry.pip_install") as install:
            registry = self.registry(manifest)
            install.assert_called_once_with("library>=1")
        self.assertEqual(registry.ready()["activeCommands"], [])
        await registry.activate(self.run_plugin)
        self.assertEqual(self.statuses(registry), {"failed": "failed", "child": "blocked",
                                                 "changed": "active", "packages": "active"})
        self.assertNotIn("private details", str(registry.ready()))
        await registry.manage("reload", "changed", self.run_plugin, self.drain)
        self.assertEqual(registry.ready()["activeCommands"], ["new"])

    async def test_bad_change_preserves_active_generation_and_duplicate_ids_do_not_import(self):
        self.source("safe.py", "value = object()")
        marker = self.root / "duplicate_imported"
        for file in ("a.py", "b.py"):
            self.source(file, f"""
                from pathlib import Path
                __plugin_meta__ = {{'id': 'duplicate'}}
                Path({str(marker)!r}).touch()
            """)
        manifest = scan(self.root)
        self.assertEqual({row["file"] for row in manifest["failures"]}, {"a.py", "b.py"})
        self.assertEqual(manifest["files"], ["safe.py"])
        registry = self.registry(manifest)
        await registry.activate(self.run_plugin)
        self.assertFalse(marker.exists())
        value = plugins.get("safe").value
        self.source("safe.py", "def invalid(:")
        with self.assertRaisesRegex(PluginUnavailableError, "declarations"):
            await registry.manage("reload", "safe", self.run_plugin, self.drain)
        self.assertIs(plugins.get("safe").value, value)
        self.assertEqual(self.calls, [("load", "safe")])
