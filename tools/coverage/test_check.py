"""Run with python -B -m unittest discover -s tools/coverage."""

import json
import tempfile
import unittest
from pathlib import Path

import check


class AuditTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.data = tuple(check.read_json(check.DATA / name) for name in ('upstream.json', 'policy.json', 'samples.json'))

    def write(self, name, data):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(data, encoding='utf-8')

    def review(self, **kwargs):
        return check.audit(check.Sources(self.root), *self.data, **kwargs)

    def test_field_overlap_keeps_upstream_contract_and_all_behavior_requirements(self):
        baseline, policy, _ = self.data
        name = 'Message.command'
        supporting = '命令参数分词不能覆盖宿主命令名。'
        policy['supporting_fields'][name] = supporting
        self.write('telebox/_sdk.py', 'class Message:\n    command: str | None = None\n')
        row = self.review()['rows'][f'field.{name}']
        self.assertEqual(row['expected'], baseline['fields'][name])
        self.assertEqual(row['annotation'], 'str | None')
        self.assertIn(policy['extra_fields'][name], row['requirement'])
        self.assertIn(supporting, row['requirement'])
        self.assertEqual(row['state'], 'unverified')
        self.assertEqual(row['unverified'], ['behavior'])

    def test_named_method_does_not_prove_adapter_or_behavior(self):
        self.write('telebox/_sdk.py', 'class Client:\n'
                   '    async def update_profile(self, first_name=None, last_name=None, bio="") -> bool:\n'
                   '        return await self.request(first_name, last_name, bio)\n')
        self.write(check.SCHEMA, json.dumps({'methods': {'update_profile': {'domain': 'accounts'}}}))
        self.write(check.DISPATCH, 'const rules = {\n  update_profile: [() => accounts.update_profile, []],\n};\n')
        key = 'Client.update_profile'
        absent = self.review()['rows'][key]
        self.assertEqual(absent['state'], 'missing')
        self.write('host/accounts.ts', 'export async function update_profile(p, s) { return s.api.updateProfile(p); }\n')
        present = self.review()['rows'][key]
        self.assertEqual(present['implementation'], 'present')
        self.assertEqual(present['comparison']['defaults'], 'differs')
        self.assertEqual(set(present['unverified']), {'behavior', 'result', 'compatibility'})

    def write_deleted_event_route(self):
        self.write('telebox/_plugin_handlers.py', 'TELEGRAM_EVENT_PREFIX = "telegram."\n'
                   'TELEGRAM_UPDATES = frozenset({"deleted_messages"})\n')
        self.write('telebox/_registry.py', 'from ._plugin_handlers import TELEGRAM_EVENT_PREFIX, TELEGRAM_UPDATES\n'
                   'class _Plugins:\n'
                   '    def on(self, event):\n'
                   '        return event.removeprefix(TELEGRAM_EVENT_PREFIX) in TELEGRAM_UPDATES\n')
        self.write('telebox/_runtime.py', 'class Runtime:\n'
                   '    async def _dispatch_update(self, context, frame):\n'
                   '        return _decode(frame["update"], "Update", False, context)\n')
        self.write('host/manifest.ts', 'const updateNames = ["deleted_messages"] as const;\n')
        self.write('host/supervisor.ts', 'const subscribe = () => this.host.updates(dispatch);\n')
        self.write('host/worker.ts', 'const project = (update, scope) => this.options.api.snapshotUpdate(update, scope);\n')
        self.write('host/api.ts', "export { snapshotUpdate, updateName } from './codec';\n")
        self.write('host/codec.ts', 'export function updateName(value) {\n'
                   '  if (value instanceof Api.UpdateDeleteMessages) return "deleted_messages";\n}\n'
                   'export function snapshotUpdate(value, scope) {\n'
                   '  return {name: updateName(value), update: rawResult(value, "Update", scope)};\n}\n')
        self.write(check.RAW_HOST, 'export const RAW_OUTPUTS = {\n'
                   '  "updateDeleteMessages": {"name":"UpdateDeleteMessages","result":"Update","fields":[]},\n};\n')

    def test_named_event_without_safe_projection_is_missing(self):
        self.write_deleted_event_route()
        key = 'event.deleted_messages'
        self.assertEqual(self.review()['rows'][key]['state'], 'unverified')
        self.write(check.RAW_HOST, 'export const RAW_OUTPUTS = {};\n')
        broken = self.review()['rows'][key]
        self.assertEqual(broken['state'], 'missing')
        self.assertIn('no allowlisted Update type', ' '.join(broken['issues']))

    def test_invoke_tracks_codec_instead_of_expect_allowlist_in_api(self):
        self.write('telebox/_sdk.py', 'class Client:\n    async def invoke(self, request):\n'
                   '        return await self.request(request)\n')
        self.write('telebox/_raw.py', 'def encode_request(request): return request.encode()\n'
                   'def decode_result(request, result, event): return request.decode(result, event)\n')
        self.write(check.RAW_SCHEMA, 'RAW_REQUESTS = {"test": {"name": "Test"}}\n')
        self.write(check.RAW_HOST, 'export const RAW_REQUESTS = {\n  "test": {"name":"Test"},\n};\n')
        self.write('host/api.ts', "import { invoke } from './codec';\n"
                   'export async function handleCall(method, p, scope) {\n'
                   '  if (method === "invoke") { keys(p, ["request"]); return await invoke(p.request, scope); }\n}\n')
        self.write('host/codec.ts', "import { RAW_REQUESTS } from './generated';\n"
                   'export async function invoke(value, scope) {\n'
                   '  const tag = value._;\n'
                   '  if (!own(RAW_REQUESTS, tag)) throw new Error("unknown request");\n'
                   '  const rule = RAW_REQUESTS[tag];\n'
                   '  return rawResult(await invokeNative(construct(rule, value), scope), rule.result, scope);\n}\n')
        self.assertEqual(self.review()['rows']['Client.invoke']['state'], 'unverified')
        self.write('host/codec.ts', 'export async function invoke(value, scope) {\n  return invokeNative(value, scope);\n}\n')
        broken = self.review()['rows']['Client.invoke']
        self.assertEqual(broken['state'], 'missing')
        self.assertIn('missing guarded Raw allowlist', ' '.join(broken['issues']))

    def test_evidence_is_specific_to_candidate_and_missing_cannot_pass(self):
        self.write_deleted_event_route()
        first = self.review()
        behavior = {'verdict': 'pass', 'reviewer': 'independent review', 'artifact': 'sanitized fixture log',
                    'assertion': 'deletion handler preserved both IDs'}
        evidence = {'candidate': first['candidate'], 'entries': {'Client.send_message': {'behavior': behavior},
                                                               'event.deleted_messages': {'behavior': behavior}}}
        reviewed = self.review(evidence=evidence)
        self.assertEqual(reviewed['rows']['event.deleted_messages']['state'], 'verified')
        self.assertEqual(reviewed['rows']['Client.send_message']['state'], 'missing')
        self.write('host/transport.ts', 'export const MAX_FRAME = 17;\n')
        stale = self.review(evidence=evidence)
        self.assertNotEqual(stale['candidate'], first['candidate'])
        self.assertEqual(stale['rows']['event.deleted_messages']['state'], 'unverified')
        self.assertTrue(stale['gate_blocked'])

    def test_services_require_runtime_exports_not_type_only_declarations(self):
        file = 'telebox/_services.py'
        data_dir = '    data_dir = ScopedPath()\n'
        services = ('from typing import TYPE_CHECKING\n'
                    'if TYPE_CHECKING:\n    logger: Logger\n    data_dir: Path\n    http: AsyncClient\n'
                    'else:\n    logger = ScopedLogger()\n' + data_dir +
                    'def _http():\n    return active_scope().http\n'
                    'def __getattr__(name):\n    if name == "http":\n        return _http()\n'
                    '    raise AttributeError(name)\n')
        self.write(file, services)
        rows = self.review()['rows']
        for service in ('logger', 'http', 'data_dir'):
            self.assertEqual(rows[f'framework.{service}']['state'], 'unverified')
        self.write(file, services.replace(data_dir, ''))
        self.assertEqual(self.review()['rows']['framework.data_dir']['state'], 'missing')

    def test_reexport_requires_the_adapter_to_exist(self):
        self.write('host/accounts.ts', "export { source as get_chat_invite_link } from './accounts-invites';\n")
        self.assertIsNone(check.Sources(self.root).handler_path('get_chat_invite_link', 'host/accounts.ts'))
        self.write('host/accounts-invites.ts', 'export async function source() { return await clients.getInvite(); }\n')
        self.assertEqual(check.Sources(self.root).handler_path('get_chat_invite_link', 'host/accounts.ts'), 'host/accounts-invites.ts')

    def test_batch_contract_evidence_is_not_live_evidence(self):
        report = check.Report(check.Sources(self.root))
        report.add('raw.example', 'raw_request', 'safe fixture', implementation='present')
        report.add('event.example', 'event', 'separate event fixture')
        fact = {'verdict': 'pass', 'reviewer': 'reviewer', 'artifact': 'local report',
                'assertion': 'constructor and decoder round-tripped for every selected request', 'level': 'contract'}
        check.evidence_for(report, {'candidate': 'current', 'batches': [
            {'dimension': 'behavior', 'raw_group': 'raw_request', 'evidence': fact}]}, 'current')
        self.assertEqual(report.rows['raw.example']['behavior_level'], 'contract')
        self.assertFalse(report.rows['raw.example']['live_verified'])
        self.assertEqual(report.rows['event.example']['unverified'], ['behavior'])

    def test_sample_evidence_cannot_cover_unverified_prerequisites(self):
        first = self.review()
        key = 'sample.third_party.netease.callback_audio'
        evidence = {'candidate': first['candidate'], 'entries': {key: {'behavior': {
            'verdict': 'pass', 'reviewer': 'independent reviewer', 'artifact': 'synthetic integration fixture',
            'assertion': 'clicked first callback and returned audio metadata to the correct thread'}}}}
        row = self.review(evidence=evidence)['rows'][key]
        self.assertEqual(row['state'], 'unverified')
        self.assertIn('Client.request_callback_answer', row['blocked_by'])

    def test_typed_raw_constructor_and_exclusion_errors_remain_visible(self):
        version = {'teleproto': 'test', 'layer': 1}
        baseline = {'test': {'fields': [['required', '', 'int']], 'result': 'Bool'}}
        rule = {'name': 'Test', 'result': 'Bool', 'vector': False, 'fields': [['required', 'int', False, False]]}
        manifest_rule = {**rule, 'status': 'allowed', 'reason': 'safe business request',
                         'declaration': {'input': {'required': ['int', False]}, 'output': 'Bool'}}
        manifest = {'teleprotoVersion': 'test', 'schemaLayer': 1, 'requests': {'test': manifest_rule}}
        self.write(check.RAW_SCHEMA, f'import json\nRAW_REQUESTS = json.loads({json.dumps({"test": rule})!r})\n')
        self.write(check.RAW_HOST, 'export const RAW_REQUESTS = {\n'
                   f'  "test": {json.dumps(rule)[:-1]}, ctor: fields => new Api.Test(fields)}},\n}};\n')
        self.write(check.RAW_STUB, 'class functions:\n    class Test(Request[bool]):\n'
                   '        def __init__(_obj, /, *, required: int) -> None: ...\n')
        report = check.Report(check.Sources(self.root))
        check.reconcile_raw(report, baseline, manifest, version, {})
        self.assertEqual(report.rows['raw.test']['implementation'], 'present')
        self.write(check.RAW_SCHEMA, f'import json\nRAW_REQUESTS = json.loads(source_text({json.dumps({"test": rule})!r}))\n')
        report = check.Report(check.Sources(self.root))
        check.reconcile_raw(report, baseline, manifest, version, {})
        self.assertEqual(report.rows['raw.test']['implementation'], 'missing')
        self.write(check.RAW_SCHEMA, f'RAW_REQUESTS = {{"test": {rule!r}}}\n')
        manifest_rule['status'] = 'excluded'
        report = check.Report(check.Sources(self.root))
        check.reconcile_raw(report, baseline, manifest, version, {})
        self.assertEqual(report.rows['raw.test']['implementation'], 'missing')
        self.assertIn('Excluded request is exposed', report.rows['raw.test']['issues'])

    def test_raw_upgrade_reports_each_drift_kind(self):
        baseline = {'keep': {'result': 'Bool'}, 'change': {'result': 'Bool'}, 'remove': {'result': 'Bool'}}
        actual = {'keep': {'result': 'Bool'}, 'change': {'result': 'int'}, 'add': {'result': 'Bool'}}
        self.assertEqual(check.native_diff(baseline, actual), {'added': ['add'], 'removed': ['remove'], 'changed': ['change']})
