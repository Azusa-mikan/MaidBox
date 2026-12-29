import asyncio
import unittest
from datetime import datetime, timezone
from pathlib import Path

from telebox import TelegramError, client, raw
from telebox._context import EventContext, current_event
from telebox._sdk import _set_me
from telebox.enums import ChatMemberStatus, ChatType, MessageEntityType, MessageMediaType, ParseMode, PollType
from telebox.errors import rpc_error
from telebox.types import (
    Chat, ChatMember, Document, InlineKeyboardButton, InlineKeyboardMarkup, InputMedia, InputMediaPhoto,
    Message, MessageEntity, Poll, PollOption, RichText, Thumbnail, User,
)


USER_ID = 9223372036854775807
CHAT_ID = -1009223372036854775807


def user(ref='u'):
    return {'_type': 'User', 'type': 'user', 'id': str(USER_ID), 'first_name': '<Alice>', 'ref': ref}


def chat():
    return {'_type': 'Chat', 'type': 'channel', 'chat_type': 'supergroup', 'id': str(USER_ID),
            'chat_id': str(CHAT_ID), 'ref': 'c', 'title': 'Group'}


def message(**fields):
    return {'_type': 'Message', 'ref': 'm', 'id': 7, 'chat': chat(), 'date': 1700000000, **fields}


class ModelTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.calls = []
        self.responses = []
        self.call_started = asyncio.Event()
        self.event = EventContext('models', self)
        token = current_event.set(self.event)
        self.addCleanup(current_event.reset, token)
        self.addCleanup(self.event.close)
        self.addCleanup(_set_me, None)

    async def call(self, event, target, method, params):
        self.calls.append((target, method, params))
        result = self.responses.pop(0)
        self.call_started.set()
        if asyncio.isfuture(result):
            result = await result
        if isinstance(result, Exception):
            raise result
        return result

    def revoke(self, event):
        pass

    def test_typed_nested_snapshot_without_queries(self):
        msg = Message._from_snapshot(message(caption='😀 now', caption_entities=[
            {'type': 'custom_emoji', 'offset': 0, 'length': 2, 'document_id': str(USER_ID)},
        ], from_user=user(), media='document', document={
            '_type': 'Document', 'id': str(USER_ID), 'file_id': 'maidbox-source:example', 'file_size': str(USER_ID),
            'file_unique_id': 'unique', 'thumbs': [{'_type': 'Thumbnail', 'width': 30, 'height': 20}],
        }), self.event)
        self.assertIsInstance(msg.chat, Chat)
        self.assertEqual(msg.chat.id, CHAT_ID)
        self.assertIs(msg.chat.type, ChatType.SUPERGROUP)
        self.assertTrue(msg.is_group)
        self.assertIsNone(msg.text)
        self.assertIs(msg.media, MessageMediaType.DOCUMENT)
        self.assertIsInstance(msg.document, Document)
        self.assertEqual((msg.document.id, msg.document.file_size), (USER_ID, USER_ID))
        self.assertIsInstance(msg.document.thumbs[0], Thumbnail)
        self.assertEqual(msg.date, datetime.fromtimestamp(1700000000, timezone.utc))
        self.assertIsInstance(msg.caption, RichText)
        self.assertEqual(msg.caption.html, f'<tg-emoji emoji-id="{USER_ID}">😀</tg-emoji> now')
        self.assertEqual(msg.caption.markdown, f'[😀](tg://emoji?id={USER_ID}) now')
        self.assertEqual(msg.caption_entities[0].custom_emoji_id, USER_ID)
        self.assertEqual(msg.entity_text(msg.caption_entities[0]), '😀')
        self.assertEqual(self.calls, [])

    async def test_hybrid_format_and_typed_nested_input(self):
        self.responses.append(message(text='😀a&b'))
        markup = InlineKeyboardMarkup([[InlineKeyboardButton('**literal**', callback_data=b'\xff')]])
        await client.send_message(CHAT_ID, '**😀<i>a&amp;b</i>**', reply_markup=markup)
        sent = self.calls[-1][2]
        self.assertEqual(sent['text'], '😀a&b')
        self.assertEqual(sent['entities'], [{'type': 'bold', 'offset': 0, 'length': 5},
                                            {'type': 'italic', 'offset': 2, 'length': 3}])
        self.assertEqual(sent['reply_markup']['inline_keyboard'][0][0], {
            '_type': 'InlineKeyboardButton', 'text': '**literal**',
            'callback_data': {'_type': 'Bytes', 'data': '/w=='},
        })
        snapshot = message(text='😀a&b', entities=sent['entities'])
        msg = Message._from_snapshot(snapshot, self.event)
        self.assertEqual(msg.text.html, '<b>😀<i>a&amp;b</i></b>')
        self.assertEqual(msg.text.markdown, '**😀__a&b__**')
        self.assertEqual(msg.text.upper(), '😀A&B')
        self.responses.append(message(text='😀a&b'))
        await client.send_message(CHAT_ID, msg.text)
        self.assertEqual(self.calls[-1][2]['entities'], sent['entities'])

    async def test_generated_media_input_caption_and_path(self):
        first = InputMediaPhoto(Path('a.jpg'), caption='<b>😀</b>')
        second = InputMediaPhoto(Path('b.jpg'), caption='**literal**', parse_mode=ParseMode.DISABLED)
        self.assertIsInstance(first, InputMedia)
        self.responses.append([message(), message()])
        await client.send_media_group(CHAT_ID, [first, second])
        album = self.calls[-1][2]['media']
        self.assertEqual(album[0]['_type'], 'InputMediaPhoto')
        self.assertEqual(album[0]['media']['path'], str(Path('a.jpg').absolute()))
        self.assertEqual(album[0]['caption'], '😀')
        self.assertEqual(album[0]['caption_entities'], [{'type': 'bold', 'offset': 0, 'length': 2}])
        self.assertEqual(album[1]['caption'], '**literal**')
        self.assertNotIn('caption_entities', album[1])

    async def test_bound_peer_and_cache_scope(self):
        _set_me(user('not-a-ref') | {'emoji_status': {'_type': 'EmojiStatus', 'custom_emoji_id': str(USER_ID),
                                                   'until_date': 1700000000}})
        self.assertIsInstance(client.me, User)
        self.assertEqual(client.me.id, USER_ID)
        self.assertEqual(client.me.emoji_status.custom_emoji_id, USER_ID)
        self.assertEqual(client.me.emoji_status.until_date, datetime.fromtimestamp(1700000000, timezone.utc))
        self.assertEqual(str(client.me.mention), f'<a href="tg://user?id={USER_ID}">&lt;Alice&gt;</a>')
        self.responses += [{'_type': 'ChatMember', 'status': 'administrator',
                            'user': user(), 'joined_date': 1700000000}, user()]
        member = await client.get_chat_member(CHAT_ID, client.me)
        self.assertIsInstance(member, ChatMember)
        self.assertIs(member.status, ChatMemberStatus.ADMINISTRATOR)
        self.assertEqual(member.user.id, USER_ID)
        self.assertEqual(self.calls[0][2]['user_id'], str(USER_ID))
        found = await client.get_users(str(USER_ID))
        self.assertIs(await client.get_users(USER_ID), found)
        self.event.close()
        replacement = EventContext('next', self)
        token = current_event.set(replacement)
        try:
            with self.assertRaises(TelegramError) as exc:
                await client.get_users(found)
            self.assertEqual(exc.exception.code, 'INVALID_REF')
            self.responses.append(user('fresh'))
            self.assertIsNot(await client.get_users(client.me), found)
        finally:
            replacement.close()
            current_event.reset(token)

    async def test_writes_invalidate_cached_and_inflight_message_reads(self):
        self.responses.append(message(text='before'))
        old = await client.get_messages(CHAT_ID, 7)
        inflight_result = asyncio.get_running_loop().create_future()
        self.responses.extend([inflight_result, message(text='edited'), message(text='edited'), message(text='edited')])
        self.call_started.clear()
        inflight = asyncio.create_task(client.get_messages(CHAT_ID, 7, replies=0))
        await asyncio.wait_for(self.call_started.wait(), 2)
        edited = await old.edit('edited')
        self.assertEqual(old.text, 'before')
        self.assertEqual(edited.text, 'edited')
        self.assertEqual((await client.get_messages(CHAT_ID, 7)).text, 'edited')
        fresh = await asyncio.wait_for(client.get_messages(CHAT_ID, 7, replies=0), 2)
        self.assertEqual(fresh.text, 'edited')
        inflight_result.set_result(message(text='before'))
        self.assertEqual((await inflight).text, 'before')
        self.assertIs(await client.get_messages(CHAT_ID, 7, replies=0), fresh)
        self.responses.extend([1, {'_type': 'Message', 'id': 7, 'empty': True}])
        await client.delete_messages(CHAT_ID, 7)
        self.assertTrue((await client.get_messages(CHAT_ID, 7, replies=0)).empty)

    async def test_profile_write_refreshes_reads_without_changing_cached_account_snapshot(self):
        _set_me(user() | {'first_name': 'Original'})
        self.responses.append(user() | {'first_name': 'Original'})
        old_me = await client.get_me()
        pending = asyncio.get_running_loop().create_future()
        updated = user() | {'first_name': 'Updated'}
        self.responses.extend([pending, True, updated, updated])
        self.call_started.clear()
        inflight = asyncio.create_task(client.get_users(USER_ID))
        await asyncio.wait_for(self.call_started.wait(), 2)
        await client.update_profile(first_name='Updated')
        self.assertEqual((await client.get_me()).first_name, 'Updated')
        fresh = await asyncio.wait_for(client.get_users(USER_ID), 2)
        self.assertEqual(fresh.first_name, 'Updated')
        pending.set_result(user() | {'first_name': 'Original'})
        self.assertEqual((await inflight).first_name, 'Original')
        self.assertIs(await client.get_users(USER_ID), fresh)
        self.assertEqual(old_me.first_name, 'Original')
        self.assertEqual(client.me.first_name, 'Original')

    async def test_chat_refreshes_after_title_and_pin_but_not_an_ordinary_send(self):
        self.responses.append(chat())
        old = await client.get_chat(CHAT_ID)
        renamed = chat() | {'title': 'Renamed'}
        self.responses.extend([True, renamed, message(text='ordinary')])
        await client.set_chat_title(CHAT_ID, 'Renamed')
        fresh = await client.get_chat(CHAT_ID)
        self.assertEqual(fresh.title, 'Renamed')
        self.assertEqual(old.title, 'Group')
        await client.send_message(CHAT_ID, 'ordinary')
        self.assertIs(await client.get_chat(CHAT_ID), fresh)

        # Pinning can succeed without a returned service message.
        self.responses.extend([None, renamed | {'pinned_message': message(text='pinned')}])
        await client.pin_chat_message(CHAT_ID, 7)
        self.assertEqual((await client.get_chat(CHAT_ID)).pinned_message.text, 'pinned')

    async def test_raw_profile_and_chat_writes_refresh_explicit_reads(self):
        updated = user() | {'first_name': 'Via Raw'}
        basic_group = chat() | {'type': 'chat', 'chat_type': 'group', 'id': '123', 'chat_id': '-123'}
        self.responses.extend([user(), updated, updated, basic_group, {'_': 'updatesTooLong'},
                               basic_group | {'title': 'Via Raw'}])
        await client.get_me()
        await client.invoke(raw.functions.account.UpdateProfile(first_name='Via Raw'))
        self.assertEqual((await client.get_me()).first_name, 'Via Raw')
        self.assertEqual((await client.get_chat(-123)).title, 'Group')
        await client.invoke(raw.functions.messages.EditChatTitle(chat_id=123, title='Via Raw'))
        self.assertEqual((await client.get_chat(-123)).title, 'Via Raw')

    async def test_username_write_rechecks_previously_resolved_peer(self):
        self.responses.extend([{'_type': 'InputPeer', 'ref': 'old-name'}, True,
                               rpc_error('400', 'USERNAME_NOT_OCCUPIED')])
        await client.resolve_peer('@old_name')
        await client.set_username('new_name')
        with self.assertRaises(TelegramError):
            await client.resolve_peer('@old_name')

    async def test_close_history_releases_live_cursor(self):
        self.responses.extend([{'items': [message()], 'cursor': 'page-1'}, None])
        history = client.get_chat_history(CHAT_ID)
        self.assertEqual((await anext(history)).id, 7)
        await history.aclose()
        self.assertEqual(self.calls[-1], ('client', 'release_page', {'cursor': 'page-1'}))
        self.assertEqual(len(self.calls), 2)

    async def test_answer_fallback_and_obtain_helpers(self):
        msg = Message._from_snapshot(message(outgoing=True, reply_to_message=message(text='replied', from_user=user())),
                                     self.event, command='ban', raw_args=' 7\twhy ')
        self.assertEqual(await msg.obtain_message(), ' 7\twhy ')
        without_args = Message._from_snapshot(message(reply_to_message=message(text='replied')), self.event)
        lazy = Message._from_snapshot(message(reply_to_message_id=9), self.event, raw_args='explicit')
        self.assertEqual(await lazy.obtain_message(), 'explicit')
        self.assertEqual(await without_args.obtain_message(), 'replied')
        self.assertEqual(await msg.obtain_user(), USER_ID)
        self.assertEqual(msg.command_parts, ['ban', '7', 'why'])
        self.assertEqual(msg.raw_args, ' 7\twhy ')
        self.responses.extend([rpc_error('400', 'MESSAGE_EDIT_TIME_EXPIRED'), message(text='sent')])
        self.assertEqual((await msg.answer('**sent**')).text, 'sent')
        self.assertEqual([name for _, name, _ in self.calls], ['edit', 'reply'])
        self.responses.append(rpc_error('403', 'CHAT_WRITE_FORBIDDEN'))
        with self.assertRaises(TelegramError):
            await msg.answer('no')
        self.assertEqual(self.calls[-1][1], 'edit')

    async def test_reply_positional_schedule_and_protection(self):
        msg = Message._from_snapshot(message(), self.event)
        self.responses.append(message(text='scheduled', is_scheduled=True, has_protected_content=True))
        when = datetime.fromtimestamp(1830000000, timezone.utc)
        reply = await msg.reply('scheduled', False, ParseMode.DISABLED, None, None, None, 999, when, True)
        self.assertTrue(reply.scheduled)
        self.assertTrue(reply.has_protected_content)
        self.assertEqual(self.calls[-1], ('m', 'reply', {'text': 'scheduled', 'quote': False,
                                                       'reply_to_message_id': 999, 'schedule_date': 1830000000,
                                                       'protect_content': True}))

    async def test_only_unpin_accepts_zero_message_id(self):
        self.responses.append(True)
        self.assertTrue(await client.unpin_chat_message(CHAT_ID))
        self.assertEqual(self.calls, [('client', 'unpin_chat_message', {'chat_id': str(CHAT_ID), 'message_id': 0})])

        with self.assertRaises(ValueError):
            await client.unpin_chat_message(CHAT_ID, -1)
        with self.assertRaises(ValueError):
            await client.pin_chat_message(CHAT_ID, 0)
        self.assertEqual(len(self.calls), 1)

    async def test_safe_delete_checks_telegram_reason(self):
        msg = Message._from_snapshot(message(), self.event)
        self.responses.extend([rpc_error('400', 'MESSAGE_ID_INVALID'), rpc_error('403', 'MESSAGE_DELETE_FORBIDDEN')])
        self.assertFalse(await msg.safe_delete())
        with self.assertRaises(TelegramError):
            await msg.safe_delete()

    async def test_bot_chat_agrees_with_lookup_and_replies_like_a_private_chat(self):
        bot = {'_type': 'Chat', 'type': 'user', 'chat_type': 'bot', 'id': str(USER_ID),
               'chat_id': str(USER_ID), 'ref': 'bot', 'is_bot': True, 'username': 'example_bot'}
        msg = Message._from_snapshot(message(chat=bot), self.event)
        self.assertIs(await msg.get_chat(), msg.chat)
        self.responses.extend([bot | {'bio': 'A bot'}, message(chat=bot, text='reply')])
        fetched = await client.get_chat(USER_ID)
        self.assertEqual(msg.chat.id, fetched.id)
        for chat_model in (msg.chat, fetched):
            self.assertIs(chat_model.type, ChatType.BOT)
            self.assertTrue(chat_model.is_bot)
            self.assertTrue(chat_model.is_private)
        self.assertTrue(msg.is_private)
        self.assertIsNone(msg.link)
        self.assertIsNone((await msg.reply_text('reply')).reply_to_message_id)
        self.assertNotIn('reply_to_message_id', self.calls[-1][2])

    def test_message_link_is_local_and_preserves_wide_channel_id(self):
        private_channel = Message._from_snapshot(message(chat=chat() | {'chat_type': 'channel'}), self.event)
        public_group = Message._from_snapshot(message(chat=chat() | {'username': 'public_group'}), self.event)
        private_chat = Message._from_snapshot(message(chat=chat() | {'chat_type': 'private', 'username': 'alice'}),
                                              self.event)
        basic_group = Message._from_snapshot(message(chat=chat() | {'type': 'chat', 'chat_type': 'group',
                                                                   'chat_id': '-123'}), self.event)
        self.event.close()
        self.assertEqual(private_channel.link, f'https://t.me/c/{USER_ID}/7')
        self.assertEqual(public_group.link, 'https://t.me/public_group/7')
        self.assertIsNone(private_chat.link)
        self.assertIsNone(basic_group.link)

    async def test_react_returns_telegram_success_and_omits_default_big_flag(self):
        msg = Message._from_snapshot(message(), self.event)
        self.responses.extend([True, True])
        self.assertIs(await msg.react('👍'), True)
        self.assertEqual(self.calls[-1], ('m', 'react', {'emoji': '👍'}))
        self.assertIs(await msg.react('👍', big=True, add_to_recent=True), True)
        self.assertEqual(self.calls[-1], ('m', 'react', {'emoji': '👍', 'big': True, 'add_to_recent': True}))

    async def test_peer_from_resolve_is_usable_in_vectors(self):
        self.responses.extend([{'_type': 'InputPeer', 'ref': 'resolved'}, [user()]])
        resolved = await client.resolve_peer('@alice')
        await client.get_users([USER_ID, resolved])
        self.assertEqual(self.calls[-1][2]['user_ids'], [str(USER_ID), {'ref': 'resolved'}])

    async def test_polled_options_and_binary_data(self):
        self.responses.append({'_type': 'Poll', 'id': str(USER_ID), 'question': 'Q?', 'type': 'quiz',
                               'options': [{'_type': 'PollOption', 'text': 'yes', 'voter_count': 1,
                                            'data': {'_type': 'Bytes', 'data': 'AQ=='}}],
                               'total_voter_count': 1, 'is_closed': True})
        poll = await client.stop_poll(CHAT_ID, 7)
        self.assertIsInstance(poll, Poll)
        self.assertIs(poll.type, PollType.QUIZ)
        self.assertIsInstance(poll.options[0], PollOption)
        self.assertEqual(poll.options[0].data, b'\x01')

    def test_message_entity_aliases_share_wire_shape(self):
        self.assertIs(MessageEntity('strike', 0, 1).type, MessageEntityType.STRIKETHROUGH)
        custom = MessageEntity(MessageEntityType.CUSTOM_EMOJI, 0, 2, custom_emoji_id=USER_ID)
        self.assertEqual(custom._wire(), {'type': 'custom_emoji', 'offset': 0, 'length': 2,
                                          'document_id': str(USER_ID)})
