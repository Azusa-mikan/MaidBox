# pyright: reportUnnecessaryTypeIgnoreComment=true
"""Expected consumer diagnostics; a stale ignore signals an overly broad public API."""

import telebox
from telebox import Message, client, listener, raw, storage

from consumer import inspect_message


def removed_exports() -> tuple[object, ...]:
    return (
        telebox.command,  # pyright: ignore[reportAttributeAccessIssue]
        telebox.listen,  # pyright: ignore[reportAttributeAccessIssue]
        telebox.ME_ID,  # pyright: ignore[reportAttributeAccessIssue]
        telebox.Channel,  # pyright: ignore[reportAttributeAccessIssue]
        telebox.ChatSummary,  # pyright: ignore[reportAttributeAccessIssue]
        telebox.not_a_public_name,  # pyright: ignore[reportAttributeAccessIssue]
    )


async def wrong_arguments(message: Message) -> None:
    client.get_chat_history('me', limit='10')  # pyright: ignore[reportArgumentType]
    raw.functions.messages.GetOnlines(peer=object())  # pyright: ignore[reportArgumentType]
    await client.save_file('picture.jpg', file_id='not-an-upload-handle')  # pyright: ignore[reportArgumentType]
    await client.send_message('me', 123)  # pyright: ignore[reportArgumentType]
    listener('inspect', priority='first')  # pyright: ignore[reportArgumentType]
    await inspect_message(message, client, cache=storage, session=client)  # pyright: ignore[reportArgumentType]
