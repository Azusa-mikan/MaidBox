from __future__ import annotations

import inspect
from collections.abc import Callable, Coroutine
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, TypeVar, get_type_hints

from ._scan import MAX_PRIORITY, MIN_PRIORITY, command_name, listener_delivery

if TYPE_CHECKING:
    from . import filters as filter_api
    from ._registry import _Generation
    from ._sdk import Message

F = TypeVar("F", bound=Callable[..., Coroutine[object, object, object]])
MARKER = "__maidbox_declarations__"
TELEGRAM_EVENT_PREFIX = "telegram."
TELEGRAM_UPDATES = frozenset({"deleted_messages", "chat_member_updated", "chat_join_request", "user_status",
                              "poll", "raw_update"})


@dataclass(frozen=True, slots=True)
class Declaration:
    kind: str
    value: str | None = None
    filters: filter_api.Filter | None = None
    priority: int = 0
    outgoing: bool = False
    edited: bool = False
    description: str = ""
    parameters: str = ""


def declare(declaration: Declaration) -> Callable[[F], F]:
    def decorate(func: F) -> F:
        if not inspect.iscoroutinefunction(func):
            raise TypeError("plugin callback must be async")
        setattr(func, MARKER, (*getattr(func, MARKER, ()), declaration))
        return func
    return decorate


def listener(command: str | None = None, *, filters: filter_api.FilterLike | None = None,
             priority: int = 0, description: str = "", parameters: str = "", outgoing: bool | None = None,
             edited: bool | None = None, **conditions: object) -> Callable[[F], F]:
    """Declare a command or message listener; explicit direction/edit booleans are predicates."""
    from .filters import conditions as make_conditions, normalize

    if command is not None and not command_name(command):
        raise ValueError("invalid or reserved command name")
    if type(priority) is not int or not MIN_PRIORITY <= priority <= MAX_PRIORITY:
        raise ValueError("invalid listener priority")
    if any(value is not None and type(value) is not bool for value in (outgoing, edited)):
        raise TypeError("listener direction and edit conditions must be boolean or None")
    if not isinstance(description, str) or not isinstance(parameters, str):
        raise TypeError("description and parameters must be strings")
    custom = normalize(filters)
    delivery = listener_delivery(custom is not None, outgoing, edited, conditions)
    for key, value in (("outgoing", outgoing), ("edited", edited)):
        if value is not None:
            conditions[key] = value
    if conditions:
        extra = make_conditions(**conditions)
        custom = extra if custom is None else custom & extra
    kind = "commands" if command is not None else "listeners"
    return declare(Declaration(kind, command, custom, priority, *delivery, description, parameters))


def cron(expression: str) -> Callable[[F], F]:
    """Declare a statically scheduled job."""
    if not isinstance(expression, str) or not expression.strip():
        raise ValueError("cron requires a non-empty expression")
    return declare(Declaration("cronTasks", expression))


def on_load() -> Callable[[F], F]:
    """Run when the selected worker activates this plugin, before business events."""
    return declare(Declaration("on_load"))


def on_unload() -> Callable[[F], F]:
    """Run after this plugin stops receiving work and its tasks have drained."""
    return declare(Declaration("on_unload"))


@dataclass(slots=True)
class Handler:
    _owner: _Generation
    func: Callable[..., Coroutine[object, object, object]]
    declaration: Declaration
    inputs: tuple[tuple[inspect.Parameter, object], ...]

    @classmethod
    def bind(cls, owner: _Generation, func, declaration: Declaration) -> Handler:
        from ._sdk import Client, Message

        if declaration.kind == "event":
            if declaration.value and declaration.value.startswith(TELEGRAM_EVENT_PREFIX):
                inspect.signature(func).bind(object())  # Native subscribers receive one decoded update.
            return cls(owner, func, declaration, ())
        parameters = list(inspect.signature(func).parameters.values())
        hints = get_type_hints(func)
        accepts_message = declaration.kind in {"commands", "listeners"}
        bare = [p for p in parameters if p.name not in hints and p.default is p.empty]
        supplied = {}
        if bare:
            typed = {hints[p.name] for p in parameters if p.name in hints}
            if len(bare) == 1:
                values = [value for value in (Message, Client) if value not in typed][:1]
            else:
                values = [value for value in (Client, Message) if value not in typed]
            if not accepts_message or len(bare) != len(values):
                raise TypeError("annotate injectable callback parameters")
            supplied.update((p.name, value) for p, value in zip(bare, values))
        inputs = []
        for p in parameters:
            if p.kind in {p.VAR_POSITIONAL, p.VAR_KEYWORD}:
                raise TypeError("callback parameters cannot be variadic")
            annotation = hints.get(p.name, supplied.get(p.name, p.empty))
            if annotation is Message and not accepts_message:
                raise TypeError("this callback has no Message to inject")
            inputs.append((p, annotation))
        return cls(owner, func, declaration, tuple(inputs))

    @property
    def plugin_id(self) -> str:
        return self._owner.spec.id

    @property
    def path(self) -> Path:
        return self._owner.path

    @property
    def filters(self) -> filter_api.Filter | None:
        return self.declaration.filters

    @property
    def priority(self) -> int:
        return self.declaration.priority

    @property
    def outgoing(self) -> bool:
        return self.declaration.outgoing

    @property
    def edited(self) -> bool:
        return self.declaration.edited

    async def invoke_event(self, *args: object, **kwargs: object) -> None:
        if self._owner.phase == "active":
            with self._owner.work():
                await self.func(*args, **kwargs)

    async def invoke(self, message: Message | None = None) -> object:
        from ._sdk import Client, Message, client
        from ._services import resolve_service

        with self._owner.scope(lifecycle=self.declaration.kind in {"on_load", "on_unload"}):
            args, kwargs = [], {}
            for p, annotation in self.inputs:
                if annotation is Message:
                    if message is None:
                        raise TypeError("missing Message for callback")
                    value = message
                elif annotation is Client:
                    value = client
                else:
                    try:
                        value = resolve_service(annotation)
                    except LookupError:
                        if p.default is p.empty:
                            raise TypeError(f"unsupported injection for parameter {p.name!r}") from None
                        value = p.default
                if p.kind == p.POSITIONAL_ONLY:
                    args.append(value)
                else:
                    kwargs[p.name] = value
            return await self.func(*args, **kwargs)
