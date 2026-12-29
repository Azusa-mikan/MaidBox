import asyncio
from contextvars import ContextVar


class TelegramError(Exception):
    def __init__(self, code: int | str, message: str, value: int | str | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.value = value


current_event = ContextVar("current_event", default=None)
current_event_var = current_event


def _observe(task):
    if not task.cancelled():
        task.exception()


class EventContext:
    def __init__(self, event_id, runtime):
        self.id = event_id
        self._runtime = runtime
        self.active = True
        self.stopped = False
        self.tmp_dir: str | None = None
        self.plugin_id: str | None = None
        self.cache = {}
        self._flights = {}
        self._pending = set()

    def _check_active(self):
        if not self.active or current_event.get() is not self:
            raise TelegramError("EVENT_CLOSED", "No active bridge event")

    async def call(self, target: str, method: str, params: dict, *, progress=None, progress_args=()) -> object:
        self._check_active()
        if progress is None:
            value = await self._runtime.call(self, target, method, params)
        else:
            value = await self._runtime.call(self, target, method, params, progress=progress, progress_args=progress_args)
        self._check_active()
        return value

    async def singleflight(self, key, factory, *, cache_if=None):
        self._check_active()
        if key in self.cache:
            return self.cache[key]
        task = self._flights.get(key)
        if task is None:
            async def query():
                try:
                    self._check_active()
                    value = await factory()
                    self._check_active()
                    if cache_if is None or cache_if():
                        self.cache[key] = value
                    return value
                finally:
                    self._flights.pop(key, None)

            task = self._flights[key] = asyncio.create_task(query())
            task.add_done_callback(_observe)
        value = await asyncio.shield(task)
        self._check_active()
        return value

    def close(self):
        if self.active:
            self.active = False
            self._runtime.revoke(self)
            self.cache.clear()
            for task in self._flights.values():
                task.cancel()
            self._flights.clear()
