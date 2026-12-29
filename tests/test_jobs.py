import asyncio
import importlib.util
import tempfile
import unittest
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from telebox._context import EventContext, TelegramError, current_event
from telebox._jobs import _cron_next, close_jobs, delay_delete, restore_jobs, run_job, scheduler
from telebox._services import _activate_services, close_services, service_scope, storage


class Host:
    def __init__(self):
        self.ready = asyncio.Event()
        self.due = asyncio.Queue()
        self.rejection = None
        self.calls = []

    async def wait_background_ready(self, plugin_id):
        await self.ready.wait()

    async def request_background(self, plugin_id, task):
        self.due.put_nowait((plugin_id, task, current_event.get()))
        if self.rejection is not None:
            raise TelegramError(self.rejection, "test rejection")

    async def call(self, event, target, method, params):
        self.calls.append((event.id, target, method, params))
        return 1

    def revoke(self, event):
        pass


class JobsTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        instance = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.plugins = instance / "maidbox_plugins"
        self.plugins.mkdir()
        self.host = Host()
        self.entry = self.plugins / "reminders.py"
        for plugin in ("reminders", "other"):
            self.addAsyncCleanup(close_services, plugin)
            self.addAsyncCleanup(close_jobs, plugin)

    @contextmanager
    def event(self, event_id, *, plugin="reminders", entry=None):
        event = EventContext(event_id, self.host)
        token = current_event.set(event)
        try:
            with service_scope(plugin, entry or self.entry):
                _activate_services()
                yield event
        finally:
            event.close()
            current_event.reset(token)

    async def due(self):
        plugin, task, inherited = await asyncio.wait_for(self.host.due.get(), 2)
        self.assertEqual(plugin, "reminders")
        self.assertIsNone(inherited)
        return task

    async def test_update_invalidates_old_firing_and_callback_runs_in_new_event(self):
        received = []

        async def callback():
            received.append(current_event.get().id)

        self.host.ready.set()
        with self.event("command"):
            await scheduler.add("notify", callback, delay=0)
            with self.assertRaises(ValueError):
                await scheduler.add("notify", callback, delay=0)
            old = await self.due()
            updated = await scheduler.update("notify", delay=0)
            self.assertEqual(scheduler.get("notify"), updated)
            self.assertEqual(scheduler.list(), (updated,))
        task = await self.due()
        self.assertNotEqual(old, task)
        with self.event("foreign", plugin="other", entry=self.plugins / "other.py"):
            self.assertIsNone(scheduler.get("notify"))
        with self.event("background-old"):
            await run_job("reminders", old)
        with self.event("background-new"):
            await run_job("reminders", task)
            await run_job("reminders", task)
            self.assertFalse(await scheduler.remove("notify"))
        self.assertEqual(received, ["background-new"])
        with self.assertRaises(TelegramError) as closed:
            scheduler.list()
        self.assertEqual(closed.exception.code, "EVENT_CLOSED")

    async def test_removed_and_unloaded_timers_do_not_dispatch(self):
        async def callback():
            self.fail("A canceled background callback ran")

        with self.event("command"):
            await scheduler.add("cancel", callback, delay=0)
            self.assertTrue(await scheduler.remove("cancel"))
            await scheduler.add("unload", callback, delay=0)
        await asyncio.sleep(0)
        await close_jobs("reminders")
        self.host.ready.set()
        await asyncio.sleep(0)
        self.assertTrue(self.host.due.empty())
        with self.event("reload"):
            await restore_jobs()
            self.assertEqual(scheduler.list(), ())

    @staticmethod
    def load_plugin(entry):
        source = "from telebox._services import storage\nasync def remind():\n    storage['ran'] = True\n"
        entry.write_text(source, encoding="utf-8")
        spec = importlib.util.spec_from_file_location("maidbox_plugins.reminders", entry)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    async def test_persistent_reminder_survives_rename_and_is_consumed_before_callback(self):
        module_name = "maidbox_plugins.reminders"
        original = self.load_plugin(self.entry)
        with patch.dict("sys.modules", {module_name: original}):
            with self.event("old"):
                await scheduler.add("saved", original.remind, run_at=datetime.now(UTC) - timedelta(seconds=5),
                                    persistent=True)
                await scheduler.add("temporary", original.remind, interval=3600)
        await close_jobs("reminders")
        await close_services("reminders")
        self.entry = self.plugins / "new_file_name.py"
        renamed = self.load_plugin(self.entry)
        with patch.dict("sys.modules", {module_name: renamed}):
            with self.event("on-load"):
                await restore_jobs()
                self.assertTrue(scheduler.get("saved").persistent)
                self.assertIsNone(scheduler.get("temporary"))
            self.assertTrue(self.host.due.empty())
            self.host.ready.set()
            task = await self.due()
            with self.event("restored-background"):
                await run_job("reminders", task)
                self.assertTrue(storage["ran"])
                self.assertIsNone(scheduler.get("saved"))
            await close_jobs("reminders")
            with self.event("next-load"):
                await restore_jobs()
                self.assertIsNone(scheduler.get("saved"))

    async def test_host_admission_rejection_skips_single_fire(self):
        async def callback():
            self.fail("An unadmitted callback ran")

        self.host.rejection = "IPC_BUSY"
        self.host.ready.set()
        with self.event("command"):
            await scheduler.add("skip", callback, delay=0)
        task = await self.due()
        with self.event("background"):
            await run_job("reminders", task)
            self.assertIsNone(scheduler.get("skip"))

    async def test_refused_persistent_reminder_survives_bounded_retries_but_admitted_one_does_not_replay(self):
        module = self.load_plugin(self.entry)
        with patch.dict("sys.modules", {module.__name__: module}):
            self.host.rejection = "IPC_BUSY"
            self.host.ready.set()
            with patch("telebox._jobs._BUSY_RETRY_DELAYS", (0, 0, 0)):
                with self.event("on-load"):
                    await scheduler.add("saved", module.remind, delay=0, persistent=True)
                attempts = [await self.due() for _ in range(4)]
                self.assertEqual(attempts, [attempts[0]] * 4)
                with self.event("after-refusals"):
                    self.assertIsNone(scheduler.get("saved").next_run)
                    self.assertTrue(self.host.due.empty())
            await close_jobs("reminders")

            self.host.rejection = None
            with self.event("restored"):
                await restore_jobs()
                self.assertTrue(scheduler.get("saved").persistent)
            self.assertNotEqual(await self.due(), attempts[0])
            await close_jobs("reminders")
            with self.event("next-load"):
                await restore_jobs()
                self.assertIsNone(scheduler.get("saved"))
                self.assertNotIn("ran", storage)

    async def test_delay_delete_uses_scalar_ids_in_background(self):
        self.host.ready.set()
        chat_id = -10012345678901234
        with self.event("original"):
            await delay_delete(chat_id, 42, 0)
            self.assertEqual(self.host.calls, [])
        task = await self.due()
        with self.event("delete-background"):
            await run_job("reminders", task)
        self.assertEqual(len(self.host.calls), 1)
        event, target, method, params = self.host.calls[0]
        self.assertEqual((event, target, method), ("delete-background", "client", "delete_messages"))
        self.assertEqual(params["chat_id"], str(chat_id))
        self.assertEqual(params["message_ids"], 42)
        self.assertNotIn("ref", params)

    async def test_invalid_schedules_and_non_durable_callbacks_are_rejected(self):
        async def local():
            pass

        with self.event("command"):
            with self.assertRaises(ValueError):
                await scheduler.add("nested", local, delay=0, persistent=True)
            with self.assertRaises(ValueError):
                await scheduler.add("two", local, delay=1, cron="0 8 * * *")
            with self.assertRaises(ValueError):
                await scheduler.add("nan", local, interval=float("nan"))
            with self.assertRaises(ValueError):
                await scheduler.add("naive", local, run_at=datetime.now())

    def test_five_field_cron_and_seconds_first(self):
        start = datetime(2026, 1, 1, 8, 0, 10, tzinfo=UTC)
        with patch("telebox._jobs._local_timezone", return_value=UTC):
            self.assertEqual(_cron_next("1 8 * * *", start.timestamp()), start.replace(minute=1, second=0))
            self.assertEqual(_cron_next("15 * * * * *", start.timestamp()), start.replace(second=15))
