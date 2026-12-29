"""Public imports for MaidBox plugins."""

from . import enums, errors, filters, types
from . import _raw as raw
from ._jobs import Job, scheduler
from ._pip import pip_install
from ._registry import PluginHandle, PluginUnavailableError, cron, listener, on_load, on_unload, plugins
from ._sdk import Client, client
from ._services import Storage, config, data_dir, logger, storage, tr
from .enums import *
from .errors import TelegramError
from .types import (
    Chat, ChatId, Entity, FileId, ForwardHeader, InputFile, Media, MediaSource,
    Message, MessageEntity, Peer, ReplyHeader, RichText, User,
)

__all__ = [
    *enums.__all__,
    'Chat', 'ChatId', 'Client', 'Entity', 'FileId', 'ForwardHeader', 'InputFile', 'Job',
    'Media', 'MediaSource', 'Message', 'MessageEntity', 'Peer', 'PluginHandle', 'PluginUnavailableError',
    'ReplyHeader', 'RichText', 'Storage', 'TelegramError', 'User',
    'client', 'config', 'cron', 'data_dir', 'enums', 'errors', 'filters', 'http', 'listener',
    'logger', 'on_load', 'on_unload', 'pip_install', 'plugins', 'raw', 'scheduler', 'storage',
    'tr', 'types',
]


def __getattr__(name: str) -> object:
    if name == 'http':
        from ._services import http
        return http
    raise AttributeError(f'module {__name__!r} has no attribute {name!r}')
