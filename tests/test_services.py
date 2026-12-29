import asyncio
import logging
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path

import httpx
from pydantic import BaseModel, Field, ValidationError

from telebox._context import EventContext, current_event
from telebox._services import (
    Storage, _activate_services, close_services, config, data_dir, logger,
    resolve_service, service_scope, storage, tr,
)


class Preferences(BaseModel):
    count: int = Field(default=3, ge=1)


class ServicesTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        instance = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.plugins = instance / "maidbox_plugins"
        self.plugins.mkdir()
        self.instance_data = instance / "maidbox" / "data"
        for plugin in ("alpha", "beta"):
            self.addAsyncCleanup(close_services, plugin)

    @contextmanager
    def event(self, plugin, entry):
        event = EventContext("test-event", self)
        token = current_event.set(event)
        try:
            with service_scope(plugin, entry):
                _activate_services()
                yield
        finally:
            event.close()
            current_event.reset(token)

    def revoke(self, event):
        pass

    async def test_storage_is_private_and_explicitly_shared_and_survives_rename(self):
        entry = self.plugins / "first.py"
        with service_scope("alpha", entry):
            self.assertIsNone(storage.get("counter"))
            self.assertFalse(self.instance_data.exists())
        with self.event("alpha", entry):
            storage.set("counter", {"seen": [1, 2]})
            storage.shared["announcement"] = "你好"
            bound = resolve_service(Storage)
            self.assertIsInstance(bound, Storage)
            self.assertEqual(bound["counter"], {"seen": [1, 2]})
            with self.assertRaises(TypeError):
                storage["counter"] = object()
            self.assertEqual(storage["counter"], {"seen": [1, 2]})

        with self.event("beta", self.plugins / "package" / "__init__.py"):
            self.assertNotIn("counter", storage)
            self.assertEqual(storage.shared["announcement"], "你好")
            self.assertTrue(storage.shared.delete("announcement"))
            with self.assertRaises(RuntimeError):
                bound["counter"]

        await close_services("alpha")
        with self.event("alpha", self.plugins / "renamed.py"):
            self.assertEqual(storage["counter"], {"seen": [1, 2]})
            self.assertEqual(list(storage), ["counter"])
            self.assertNotIn("announcement", storage.shared)
            self.assertEqual(Path(data_dir), self.instance_data / "alpha")
            self.assertTrue(storage.delete("counter"))
            self.assertFalse(storage.delete("counter"))

    async def test_failed_candidate_cannot_change_previous_generation_data(self):
        old = self.plugins / "old.py"
        with self.event("alpha", old):
            storage["private"] = "previous"
            storage.shared["shared"] = "previous"
            config.save({"count": 6})
        await close_services("alpha")

        with self.event("beta", self.plugins / "manager.py"):
            with service_scope("alpha", self.plugins / "candidate.py"):
                self.assertEqual(storage["private"], "previous")
                self.assertEqual(config.load(Preferences).count, 6)
                with self.assertRaisesRegex(RuntimeError, "active plugin callback"):
                    storage["private"] = "candidate"
                with self.assertRaisesRegex(RuntimeError, "active plugin callback"):
                    del storage["private"]
                with self.assertRaisesRegex(RuntimeError, "active plugin callback"):
                    storage.shared["shared"] = "candidate"
                with self.assertRaisesRegex(RuntimeError, "active plugin callback"):
                    del storage.shared["shared"]
                with self.assertRaisesRegex(RuntimeError, "active plugin callback"):
                    config.save({"count": 1})
                self.assertEqual(config.load(Preferences, "candidate-default.yaml").count, 3)
        await close_services("alpha")

        with self.event("alpha", old):
            self.assertEqual(storage["private"], "previous")
            self.assertEqual(storage.shared["shared"], "previous")
            self.assertEqual(config.load(Preferences).count, 6)
            self.assertFalse((data_dir / "config" / "candidate-default.yaml").exists())

    async def test_yaml_default_is_copied_on_activation_not_during_candidate_import(self):
        package = self.plugins / "package"
        resources = package / "resources"
        resources.mkdir(parents=True)
        example = "# keep this author note\ncount: 6\n"
        (resources / "limits.yaml").write_text(example, encoding="utf-8")
        entry = package / "__init__.py"
        with service_scope("alpha", entry):
            self.assertEqual(config.load(Preferences, "limits.yaml").count, 6)
            self.assertEqual(config.load(Preferences, name="other.yml").count, 3)
            self.assertFalse(data_dir.exists())
        with self.event("alpha", entry):
            limits = data_dir / "config" / "limits.yaml"
            self.assertEqual(limits.read_text(encoding="utf-8"), example)
            self.assertEqual(config.load(name="other.yml"), {"count": 3})
            config.save(Preferences(count=8), name="limits")
            with self.assertRaises(ValidationError):
                config.save(Preferences.model_construct(count=0), name="limits")
            self.assertEqual(config.load(Preferences, name="limits").count, 8)
            self.assertEqual(config.load(Preferences, name="other.yml").count, 3)
            limits.write_text("count: 0\n", encoding="utf-8")
            with self.assertRaises(ValidationError):
                config.load(Preferences, name="limits")
            self.assertEqual(limits.read_text(encoding="utf-8"), "count: 0\n")
            with self.assertRaises(ValueError):
                config.load(name="../outside")

    async def test_http_client_is_native_isolated_and_closed_for_the_old_generation(self):
        entry = self.plugins / "alpha.py"
        suspended = asyncio.Event()
        with service_scope("alpha", entry):
            from telebox import http

            first = resolve_service(httpx.AsyncClient)
            self.assertIs(first, http)
            self.assertIsInstance(http, httpx.AsyncClient)
            http.headers["X-Plugin"] = "alpha"
            self.assertEqual(first.build_request("GET", "https://example.invalid").headers["X-Plugin"], "alpha")
            self.assertEqual(logger.name, "maidbox.plugin.alpha")
            self.assertIs(resolve_service(logging.Logger), logging.getLogger(logger.name))
            with self.assertRaises(LookupError):
                resolve_service(str)

            async def use_stale_scope():
                await suspended.wait()
                return resolve_service(httpx.AsyncClient)

            stale = asyncio.create_task(use_stale_scope())
        with service_scope("beta", self.plugins / "beta.py"):
            from telebox import http as second

            self.assertIs(resolve_service(httpx.AsyncClient), second)
            self.assertIsNot(first, second)
            self.assertNotIn("X-Plugin", second.headers)
        await close_services("alpha")
        suspended.set()
        with self.assertRaises(RuntimeError):
            await stale
        self.assertTrue(first.is_closed)
        self.assertFalse(second.is_closed)
        with service_scope("alpha", entry):
            self.assertIsNot(first, resolve_service(httpx.AsyncClient))

    async def test_locale_fallback_and_variable_substitution(self):
        locales = self.plugins / "resources" / "plugin" / "locales"
        locales.mkdir(parents=True)
        (locales / "zh.yaml").write_text("weather:\n  success: '{city}，你好'\n", encoding="utf-8")
        (locales / "en.yaml").write_text("bye: 'Bye, {name}'\n", encoding="utf-8")
        with service_scope("alpha", self.plugins / "plugin.py"):
            self.assertEqual(tr("weather.success", locale="zh-CN", city="北京"), "北京，你好")
            self.assertEqual(tr("bye", locale="zh-CN", name="Alice"), "Bye, Alice")
            self.assertEqual(tr("Welcome, {name}", name="Alice"), "Welcome, Alice")
            with self.assertRaises(ValueError):
                tr("hello", locale="../../unknown")
