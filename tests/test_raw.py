import unittest

from telebox import Chat, User, errors, raw
from telebox._context import EventContext, TelegramError, current_event
from telebox._raw import _decode, _opaque_ref, decode_result, encode_request
from telebox.enums import ChatType


class _Runtime:
    def revoke(self, event):
        pass


class RawCodecTests(unittest.TestCase):
    def setUp(self):
        self.event = EventContext('event', _Runtime())
        token = current_event.set(self.event)
        self.addCleanup(current_event.reset, token)

    def test_typed_refs_use_current_supergroup_and_user_models(self):
        channel = Chat(id=-100123, type=ChatType.CHANNEL)._bind(self.event, 'broadcast')
        supergroup = Chat(id=-100456, type=ChatType.SUPERGROUP)._bind(self.event, 'supergroup')
        group = Chat(id=-789, type=ChatType.GROUP)._bind(self.event, 'group')
        user = User(id=100)._bind(self.event, 'user')
        get_messages = raw.functions.channels.GetMessages
        for chat, ref in ((channel, 'broadcast'), (supergroup, 'supergroup')):
            request = get_messages(channel=chat, id=[raw.types.InputMessageID(id=1)])
            self.assertEqual(encode_request(request)['channel'], {'ref': ref})
        for entity in (group, user):
            with self.assertRaisesRegex(TypeError, 'InputChannel'):
                encode_request(get_messages(channel=entity, id=[]))

        get_users = raw.functions.users.GetUsers
        self.assertEqual(encode_request(get_users(id=[user]))['id'], [{'ref': 'user'}])
        with self.assertRaisesRegex(TypeError, 'InputUser'):
            encode_request(get_users(id=[supergroup]))
        self.event.close()
        with self.assertRaises(TelegramError) as error:
            encode_request(get_users(id=[user]))
        self.assertEqual(error.exception.code, 'INVALID_REF')

    def test_numeric_precision_vectors_and_result_family(self):
        wide = (1 << 63) - 1
        request = raw.functions.messages.ForwardMessages(from_peer=wide, id=[4], random_id=[wide], to_peer='me')
        payload = encode_request(request)
        self.assertEqual(payload['fromPeer'], str(wide))
        self.assertEqual(payload['randomId'], [str(wide)])
        self.assertEqual(encode_request(raw.functions.messages.SendVote(peer='me', msg_id=5, options=[b'\x00\xff']))['options'],
                         ['AP8='])
        with self.assertRaises(ValueError):
            encode_request(raw.functions.messages.ForwardMessages(from_peer='me', to_peer='me', id=[4], random_id=[wide + 1]))
        with self.assertRaises(TelegramError) as error:
            _decode({'_': 'chatOnlines', 'onlines': 4}, 'Document', False, self.event)
        self.assertEqual(error.exception.code, 'INVALID_RESULT')
        with self.assertRaises(TelegramError):
            _decode(wide, 'long', False, self.event)

    def test_nested_flags_and_opaque_kind_must_match(self):
        upload = _opaque_ref('InputFile', {'ref': 'file'}, self.event)
        send = raw.functions.messages.SendMedia
        with self.assertRaisesRegex(ValueError, 'grouped'):
            encode_request(send(peer='me', message='', media=raw.types.InputMediaUploadedPhoto(file=upload, live_photo=True)))
        request = send(peer='me', message='', media=raw.types.InputMediaUploadedPhoto(file=upload))
        self.assertEqual(encode_request(request)['media']['file'], {'ref': 'file'})
        with self.assertRaisesRegex(TypeError, 'InputPeer'):
            encode_request(send(peer=upload, message='', media=raw.types.InputMediaDice(emoticon='🎲')))
        with self.assertRaises(TypeError):
            send(peer='me', message='', media=raw.types.InputMediaDice(emoticon='🎲'), allow_paid_stars=99)
        self.assertFalse(hasattr(raw.types, 'InputMediaInvoice'))
        self.assertFalse(hasattr(raw.functions, 'auth'))

    def test_lazy_classes_have_stable_identity_across_raw_decode(self):
        request = raw.functions.messages.GetOnlines(peer='me')
        decoded = decode_result(request, {'_': 'chatOnlines', 'onlines': 8}, self.event)
        self.assertIs(type(decoded), raw.types.ChatOnlines)
        self.assertEqual(decoded.onlines, 8)
        self.assertIs(type(request), raw.functions.messages.GetOnlines)

    def test_authentication_update_variants_never_decode(self):
        for tag in ('updateServiceNotification', 'updateNewAuthorization', 'updateLoginToken', 'updateSentPhoneCode',
                    'updateNewBotConnection', 'updateWalletState'):
            with self.subTest(tag=tag), self.assertRaises(TelegramError) as error:
                _decode({'_': tag, 'message': 'private'}, 'Update', False, self.event)
            self.assertEqual(error.exception.code, 'INVALID_RESULT')
        result = _decode([None, {'_': 'updateDeleteMessages', 'messages': [42], 'pts': 1, 'ptsCount': 1}],
                         'Update', True, self.event)
        self.assertIsNone(result[0])
        self.assertIsInstance(result[1], raw.types.UpdateDeleteMessages)
        self.assertEqual(result[1].messages, [42])
        empty = _decode(None, 'Updates', False, self.event)
        update_set = _decode({'_': 'updatesTooLong'}, 'Updates', False, self.event)
        self.assertIsNone(empty)
        self.assertIsInstance(empty, raw.base.Updates)
        self.assertIsInstance(update_set, raw.base.Updates)
        self.assertNotIsInstance(result[1], raw.base.Updates)


class RawRPCErrorTests(unittest.TestCase):
    def test_nested_code_classes_and_numeric_reason_captures(self):
        cut = errors.rpc_error('420', 'FLOOD_WAIT_17')
        self.assertIsInstance(cut, errors.FloodWait)
        self.assertIsInstance(cut, errors.FloodError)
        self.assertEqual((cut.code, cut.message, cut.value), (420, 'FLOOD_WAIT_17', 17))
        positional = errors.rpc_error(400, 'FILE_REFERENCE_3_EXPIRED')
        self.assertIsInstance(positional, errors.FileReferenceExpiredError)
        self.assertEqual(positional.value, 3)
        self.assertIsInstance(errors.rpc_error(-503, 'Timeout'), TimeoutError)

    def test_local_failures_and_unrecognized_rpc_reasons(self):
        local = errors.rpc_error('INVALID_REF', 'FLOOD_WAIT_17')
        self.assertIs(type(local), TelegramError)
        self.assertIsInstance(errors.rpc_error(400, 'NOT_YET_CATALOGUED'), errors.BadRequestError)
        self.assertIsInstance(errors.rpc_error(405, 'NOT_YET_CATALOGUED'), errors.RPCError)
        self.assertIs(errors.TelegramError, TelegramError)
