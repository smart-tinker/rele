import ast
import asyncio
import json
import pathlib
import re
import sys
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
PROBE = ROOT / 'scripts/shared-protocol-probe.py'
HELPERS = {'safe_error_type', 'safe_failure_code', 'safe_engine_driver_stage', 'safe_engine_driver_operation', 'safe_engine_driver_diagnostic', 'safe_failure_location', 'public_failure_location', 'safe_native_start_failure', 'record_cleanup_error', 'cleanup_failure_message', 'public_console_report', 'EngineDriver', 'safe_shell_start_evidence', 'shell_start_evidence'}


def load_helpers(test):
    module = ast.parse(PROBE.read_text(encoding='utf-8'))
    functions = [node for node in module.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.name in HELPERS]
    missing = HELPERS - {function.name for function in functions}
    test.assertEqual(missing, set(), f'missing testable cleanup diagnostics: {sorted(missing)}')
    namespace = {'Path': pathlib.Path, '__file__': str(PROBE), 're': re, 'json': json, 'time': time, 'asyncio': asyncio, 'ENGINE_READ_TIMEOUT_SECONDS': 1, 'ENGINE_WAIT_READ_TIMEOUT_SECONDS': 1, 'ENGINE_CANCEL_READ_TIMEOUT_SECONDS': 1}
    exec(compile(ast.Module(body=functions, type_ignores=[]), str(PROBE), 'exec'), namespace)
    return namespace


class CleanupDiagnostics(unittest.TestCase):
    def test_native_start_failure_reports_only_synthetic_operation_exit_and_reason(self):
        helpers = load_helpers(self)
        self.assertTrue('safe_native_start_failure' in helpers, 'native start failure classifier is missing')

        async def observe(operation, status, reason_code, exit_code):
            encoded = json.dumps({
                'status': status,
                'reasonCode': reason_code,
                'message': 'private child detail',
                'path': 'C:\\\\private\\\\fixture',
            })
            program = 'import sys; sys.stdout.write(sys.argv[1]); sys.exit(int(sys.argv[2]))'
            process = await asyncio.create_subprocess_exec(
                sys.executable, '-c', program, encoded, str(exit_code),
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            stdout, _ = await process.communicate()
            self.assertEqual(process.returncode, exit_code)
            failure = helpers['safe_native_start_failure'](operation, process.returncode, stdout)
            return helpers['public_console_report']({
                'result': 'failed',
                'failureType': 'AssertionError',
                'nativeStartFailure': failure,
                'exception': 'private child detail',
                'stderrTail': ['private child detail at C:\\\\private\\\\fixture'],
            })

        async def run():
            start = await observe('start', 'uncertain', 'uncertain', 17)
            restart = await observe('restart', 'refused', 'clients-open', 23)
            unknown = helpers['safe_native_start_failure']('start', 31, b'private malformed child output')
            unknown_reason = helpers['safe_native_start_failure'](
                'restart', 29, json.dumps({'status': 'refused', 'reasonCode': 'private-path:C:\\fixture'}).encode())
            self.assertEqual(start['nativeStartFailure'], {
                'operation': 'start', 'exitCode': 17, 'status': 'uncertain', 'reasonCode': 'uncertain',
            })
            self.assertEqual(restart['nativeStartFailure'], {
                'operation': 'restart', 'exitCode': 23, 'status': 'refused', 'reasonCode': 'clients-open',
            })
            self.assertEqual(unknown, {
                'operation': 'start', 'exitCode': 31, 'status': 'unknown', 'reasonCode': 'unknown',
            })
            self.assertEqual(unknown_reason, {
                'operation': 'restart', 'exitCode': 29, 'status': 'refused', 'reasonCode': 'unknown',
            })
            self.assertIsNone(helpers['safe_native_start_failure']('stop', 17, b'{}'))
            for report in (start, restart):
                serialized = json.dumps(report)
                for private in ('private child detail', 'C:\\\\private', 'exception', 'stderrTail', 'path', 'message'):
                    self.assertNotIn(private, serialized)

        asyncio.run(run())

    def test_failure_location_reports_only_probe_function_and_line(self):
        helpers = load_helpers(self)

        class Stdin:
            def write(self, value):
                return None

            async def drain(self):
                return None

        class Process:
            def __init__(self):
                self.stdout = asyncio.StreamReader()
                self.stdout.feed_data(b'{"stopped":true}\n')
                self.stdin = Stdin()
                self.returncode = None

        async def close():
            try:
                await helpers['EngineDriver'](Process()).close()
            except (RuntimeError, AssertionError) as error:
                location = helpers['safe_failure_location'](error)
            else:
                self.fail('EngineDriver.close must reject the incomplete close acknowledgement')
            self.assertEqual(location['function'], 'close')
            self.assertIsInstance(location['line'], int)
            self.assertGreater(location['line'], 0)
            errors = []
            await helpers['record_cleanup_error'](
                errors, 'engine.close', 'engine-driver-process', helpers['EngineDriver'](Process()).close, 101, 202)
            report = helpers['public_console_report']({
                'result': 'failed',
                'failureLocation': {**location, 'path': 'C:\\private\\runner'},
                'cleanupErrors': errors,
                'exception': 'C:\\private\\runner and synthetic conversation',
            })
            self.assertEqual(report['failureLocation'], location)
            self.assertEqual(report['cleanupErrors'][0]['failureLocation']['function'], 'close')
            self.assertIsInstance(report['cleanupErrors'][0]['failureLocation']['line'], int)
            self.assertNotIn('private', json.dumps(report))
            self.assertNotIn('synthetic conversation', json.dumps(report))
            self.assertNotIn(str(PROBE.parent), json.dumps(report))

        asyncio.run(close())

    def test_engine_eof_preserves_only_the_driver_exit_code(self):
        helpers = load_helpers(self)

        class Process:
            def __init__(self):
                self.stdout = asyncio.StreamReader()
                self.stdout.feed_eof()
                self.returncode = 23

        async def read_eof():
            driver = helpers['EngineDriver'](Process())
            with self.assertRaisesRegex(RuntimeError, '^Shared Engine driver exited before responding$') as raised:
                await driver.read()
            self.assertEqual(getattr(raised.exception, 'engine_driver_exit_code', None), 23)

        asyncio.run(read_eof())

    def test_command_eof_reports_only_bounded_operation_and_keeps_cleanup_separate(self):
        helpers = load_helpers(self)

        class Stdin:
            def __init__(self):
                self.writes = []

            def write(self, value):
                self.writes.append(value)

            async def drain(self):
                return None

        class Process:
            def __init__(self):
                self.stdout = asyncio.StreamReader()
                self.stdout.feed_eof()
                self.stdin = Stdin()
                self.returncode = 17

        cases = (
            ('wait', {'status': 'running', 'threadId': 'PRIVATE_THREAD'}, 'wait-running'),
            ('wait', {'status': 'waiting_approval', 'requestId': 'PRIVATE_APPROVAL'}, 'wait-approval'),
            ('wait', {}, 'wait-completion'),
            ('cancel', {'requestId': 'PRIVATE_REQUEST'}, 'cancel'),
            ('snapshot', {}, 'other'),
            ('snapshot', {'processId': 4242}, 'snapshot-process'),
            ('ingest', {'platform': 'slack', 'eventId': 'PRIVATE_EVENT', 'text': 'PRIVATE_PARAMETER'}, 'ingest'),
            ('private-dispatch-operation', {'requestId': 'PRIVATE_REQUEST', 'text': 'PRIVATE_PARAMETER'}, 'other'),
        )

        async def run():
            for action, fields, expected_operation in cases:
                process = Process()
                driver = helpers['EngineDriver'](process)
                with self.assertRaises(RuntimeError) as raised:
                    await driver.command(action, **fields)
                self.assertEqual(len(process.stdin.writes), 1)
                self.assertEqual(json.loads(process.stdin.writes[0]), {'action': action, **fields})

                error = raised.exception
                cleanup_errors = []

                async def fail_cleanup():
                    raise AssertionError('PRIVATE_CLEANUP_DETAIL')

                await helpers['record_cleanup_error'](
                    cleanup_errors, 'engine.close', 'engine-driver-process', fail_cleanup, 101, 202)
                report = helpers['public_console_report']({
                    'result': 'failed',
                    'failureType': helpers['safe_error_type'](error),
                    'failureCode': helpers['safe_failure_code'](error),
                    'engineDriverExitCode': getattr(error, 'engine_driver_exit_code', None),
                    'engineDriverOperation': getattr(error, 'engine_driver_operation', None),
                    'cleanupErrors': cleanup_errors,
                    'exception': 'PRIVATE_PRIMARY_DETAIL',
                    'requestId': 'PRIVATE_REQUEST',
                    'threadId': 'PRIVATE_THREAD',
                })
                self.assertEqual(report.get('engineDriverOperation'), expected_operation)
                self.assertEqual(report['failureCode'], 'engine-driver-exited-before-response')
                self.assertEqual(report['engineDriverExitCode'], 17)
                self.assertEqual(report['cleanupErrors'][0]['operation'], 'engine.close')
                self.assertEqual(report['cleanupErrors'][0]['errorType'], 'AssertionError')
                serialized = json.dumps(report)
                for private in ('PRIVATE_', 'private-dispatch-operation', 'requestId', 'threadId'):
                    self.assertNotIn(private, serialized)

            for invalid_operation in ('private-dispatch-operation', 'WAIT-RUNNING'):
                unknown = helpers['public_console_report']({
                    'result': 'failed', 'engineDriverOperation': invalid_operation})
                self.assertEqual(unknown.get('engineDriverOperation'), 'other')
                self.assertNotIn(invalid_operation, json.dumps(unknown))

        asyncio.run(run())

    def test_startup_eof_reports_only_allowlisted_connect_candidate_status_and_readiness_diagnostics(self):
        helpers = load_helpers(self)

        class Process:
            def __init__(self):
                self.stdout = asyncio.StreamReader()
                self.stdout.feed_data((
                    '{"probeStage":"codex-connect"}\n'
                    '{"probeDiagnostic":{"kind":"codex-connect-error","errorClass":"SharedCodexError","errorCode":"shared-cli-unavailable","message":"private failure"}}\n'
                    '{"probeDiagnostic":{"kind":"windows-desktop-candidates","candidates":[{"source":"desktop-install","version":"0.166.0-alpha.6","result":"candidate-resolution-failed","path":"C:\\\\private","message":"private failure"},{"source":"private-host","version":"C:\\\\private","result":"private result"}]}}\n'
                    '{"probeDiagnostic":{"kind":"windows-owner-status","outcome":"command-failed","message":"private failure"}}\n'
                    '{"probeDiagnostic":{"kind":"windows-owner-readiness","outcome":"listener-not-ready","path":"private/path"}}\n'
                    '{"probeDiagnostic":{"kind":"windows-owner-status","outcome":"private-outcome","message":"private failure"}}\n'
                ).encode())
                self.stdout.feed_eof()
                self.returncode = 1

        async def read_eof():
            driver = helpers['EngineDriver'](Process())
            with self.assertRaises(RuntimeError) as raised:
                await driver.read()
            report = helpers['public_console_report']({
                'result': 'failed',
                'failureType': 'RuntimeError',
                'failureCode': 'engine-driver-exited-before-response',
                'engineDriverStage': getattr(raised.exception, 'engine_driver_stage', None),
                'engineDriverDiagnostics': getattr(raised.exception, 'engine_driver_diagnostics', []),
                'exception': 'private failure',
                'stderrTail': ['C:\\\\private and private failure'],
            })
            self.assertEqual(report['engineDriverStage'], 'codex-connect')
            self.assertEqual(report['engineDriverDiagnostics'], [
                {'kind': 'codex-connect-error', 'errorClass': 'SharedCodexError', 'errorCode': 'shared-cli-unavailable'},
                {'kind': 'windows-desktop-candidates', 'candidates': [
                    {'source': 'desktop-install', 'version': '0.166.0-alpha.6', 'result': 'candidate-resolution-failed'},
                ], 'discovered': [], 'discoveryTruncated': False},
                {'kind': 'windows-owner-status', 'outcome': 'command-failed'},
                {'kind': 'windows-owner-readiness', 'outcome': 'listener-not-ready'},
            ])
            serialized = json.dumps(report)
            for private in ('private failure', 'private-host', 'C:\\\\private', 'message', 'path', 'exception', 'stderrTail'):
                self.assertNotIn(private, serialized)

        asyncio.run(read_eof())

    def test_desktop_selection_start_survives_eof_allowlisted_and_redacted(self):
        helpers = load_helpers(self)

        class Process:
            def __init__(self):
                self.stdout = asyncio.StreamReader()
                self.stdout.feed_data((
                    '{"probeStage":"windows-desktop-selection"}\n'
                    '{"probeDiagnostic":{"kind":"windows-desktop-selection","outcome":"candidate-resolution-start","message":"PRIVATE_MESSAGE","path":"PRIVATE_PATH"}}\n'
                    '{"probeDiagnostic":{"kind":"windows-desktop-selection","outcome":"candidate-resolution-failed","message":"PRIVATE_MESSAGE","path":"PRIVATE_PATH"}}\n'
                ).encode())
                self.stdout.feed_eof()
                self.returncode = 1

        async def read_eof():
            driver = helpers['EngineDriver'](Process())
            with self.assertRaises(RuntimeError) as raised:
                await driver.read()
            report = helpers['public_console_report']({
                'result': 'failed',
                'failureType': 'RuntimeError',
                'engineDriverStage': getattr(raised.exception, 'engine_driver_stage', None),
                'engineDriverDiagnostics': getattr(raised.exception, 'engine_driver_diagnostics', []),
                'exception': 'PRIVATE_MESSAGE',
                'stderrTail': ['PRIVATE_PATH'],
            })
            self.assertEqual(report['engineDriverStage'], 'windows-desktop-selection')
            self.assertEqual(report['engineDriverDiagnostics'], [
                {'kind': 'windows-desktop-selection', 'outcome': 'candidate-resolution-start'},
            ])
            serialized = json.dumps(report)
            for private in ('PRIVATE_MESSAGE', 'PRIVATE_PATH', 'message', 'path', 'exception', 'stderrTail',
                            'candidate-resolution-failed'):
                self.assertNotIn(private, serialized)

        asyncio.run(read_eof())

    def test_native_start_phase_is_allowlisted_and_redacted(self):
        safe = load_helpers(self)['safe_engine_driver_diagnostic']
        self.assertEqual(safe({'kind': 'windows-native-start', 'phase': 'receipt-wait', 'reason': 'uncertain',
                               'path': 'private/path', 'message': 'private failure'}),
                         {'kind': 'windows-native-start', 'phase': 'receipt-wait', 'reason': 'uncertain'})
        self.assertIsNone(safe({'kind': 'windows-native-start', 'phase': 'private', 'reason': 'uncertain'}))
        self.assertIsNone(safe({'kind': 'windows-native-start', 'phase': 'lock', 'reason': 'private'}))

    def test_owner_start_diagnostic_is_allowlisted_and_redacted(self):
        helpers = load_helpers(self)
        for outcome in ('timeout', 'output-limit', 'spawn-error', 'nonzero-exit', 'exit-unconfirmed', 'invalid-receipt', 'other'):
            self.assertEqual(helpers['safe_engine_driver_diagnostic']({
                'kind': 'windows-owner-start', 'outcome': outcome, 'path': 'private/path', 'message': 'private failure',
            }), {'kind': 'windows-owner-start', 'outcome': outcome})
        self.assertIsNone(helpers['safe_engine_driver_diagnostic']({
            'kind': 'windows-owner-start', 'outcome': 'private-outcome',
        }))

    def test_owner_executable_diagnostic_is_allowlisted_and_redacted(self):
        helpers = load_helpers(self)
        outcomes = ('timeout', 'output-limit', 'spawn-error', 'nonzero-exit', 'exit-unconfirmed', 'invalid-output', 'unsupported-version',
                    'path-resolution-error', 'path-mismatch', 'other')
        for outcome in outcomes:
            self.assertEqual(helpers['safe_engine_driver_diagnostic']({
                'kind': 'windows-owner-executable', 'outcome': outcome,
                'path': 'private/path', 'message': 'private failure',
            }), {'kind': 'windows-owner-executable', 'outcome': outcome})
        self.assertIsNone(helpers['safe_engine_driver_diagnostic']({
            'kind': 'windows-owner-executable', 'outcome': 'private-outcome', 'path': 'private/path',
        }))
        report = helpers['public_console_report']({
            'result': 'failed',
            'engineDriverDiagnostics': [
                {'kind': 'windows-owner-executable', 'outcome': 'timeout', 'path': 'private/path'},
                {'kind': 'windows-owner-executable', 'outcome': 'exit-unconfirmed', 'path': 'private/path'},
                {'kind': 'windows-owner-executable', 'outcome': 'unsupported-version', 'message': 'private failure'},
                {'kind': 'windows-owner-executable', 'outcome': 'path-mismatch', 'message': 'private failure'},
            ],
        })
        self.assertEqual(report['engineDriverDiagnostics'], [
            {'kind': 'windows-owner-executable', 'outcome': 'timeout'},
            {'kind': 'windows-owner-executable', 'outcome': 'exit-unconfirmed'},
            {'kind': 'windows-owner-executable', 'outcome': 'unsupported-version'},
            {'kind': 'windows-owner-executable', 'outcome': 'path-mismatch'},
        ])
        for private in ('private/path', 'private failure'):
            self.assertNotIn(private, json.dumps(report))
        unknown_report = helpers['public_console_report']({
            'result': 'failed',
            'engineDriverDiagnostics': [{
                'kind': 'windows-owner-executable', 'outcome': 'private-outcome',
                'path': 'private/path', 'message': 'private failure',
            }],
        })
        self.assertEqual(unknown_report['engineDriverDiagnostics'], [])
        for private in ('private-outcome', 'private/path', 'private failure'):
            self.assertNotIn(private, json.dumps(unknown_report))

    def test_public_report_preserves_bounded_prefilter_discovery_only(self):
        helpers = load_helpers(self)
        report = helpers['public_console_report']({
            'result': 'failed',
            'engineDriverDiagnostics': [{
                'kind': 'windows-desktop-candidates',
                'candidates': [],
                'discovered': [
                    {'source': 'desktop-install', 'version': '0.174.0-alpha.17',
                     'result': 'unsupported-version', 'path': 'private/path',
                     'processId': 12345, 'message': 'private failure'},
                    {'source': 'standard', 'result': 'version-unconfirmed',
                     'executable': 'private/path'},
                    {'source': 'private-host', 'version': '0.1.2',
                     'result': 'private result'},
                ],
                'discoveryTruncated': True,
                'path': 'private/path',
            }],
        })
        self.assertEqual(report['engineDriverDiagnostics'], [{
            'kind': 'windows-desktop-candidates',
            'candidates': [],
            'discovered': [
                {'source': 'desktop-install', 'version': '0.174.0-alpha.17',
                 'result': 'unsupported-version'},
                {'source': 'standard', 'result': 'version-unconfirmed'},
            ],
            'discoveryTruncated': True,
        }])
        serialized = json.dumps(report)
        for private in ('private', 'private-host', '0.1.2', '12345', 'message', 'path', 'executable', 'processId'):
            self.assertNotIn(private, serialized)

    def test_engine_eof_waits_for_the_process_exit_code(self):
        helpers = load_helpers(self)

        class Process:
            def __init__(self):
                self.stdout = asyncio.StreamReader()
                self.stdout.feed_eof()
                self.returncode = None

            async def wait(self):
                await asyncio.sleep(0)
                self.returncode = 23
                return self.returncode

        async def read_eof():
            driver = helpers['EngineDriver'](Process())
            with self.assertRaisesRegex(RuntimeError, '^Shared Engine driver exited before responding$') as raised:
                await driver.read()
            self.assertEqual(getattr(raised.exception, 'engine_driver_exit_code', None), 23)

        asyncio.run(read_eof())

    def test_engine_eof_preserves_allowlisted_startup_stage(self):
        helpers = load_helpers(self)

        class Process:
            def __init__(self):
                self.stdout = asyncio.StreamReader()
                self.stdout.feed_data(b'{"probeStage":"shared-codex-resolved"}\n')
                self.stdout.feed_eof()
                self.returncode = 0

        async def read_eof():
            driver = helpers['EngineDriver'](Process())
            with self.assertRaisesRegex(RuntimeError, '^Shared Engine driver exited before responding$') as raised:
                await driver.read()
            self.assertEqual(getattr(raised.exception, 'engine_driver_stage', None), 'shared-codex-resolved')

        asyncio.run(read_eof())

    def test_ready_response_clears_startup_stage(self):
        helpers = load_helpers(self)

        class Process:
            def __init__(self):
                self.stdout = asyncio.StreamReader()
                self.stdout.feed_data(b'{"probeStage":"ready"}\n{"ready":true}\n')
                self.returncode = None

        async def read_ready():
            driver = helpers['EngineDriver'](Process())
            self.assertEqual(await driver.read(), {'ready': True})
            self.assertIsNone(driver.startup_stage)

        asyncio.run(read_ready())

    def test_engine_driver_consumes_shared_resolver_completion_stage(self):
        helpers = load_helpers(self)

        class Process:
            def __init__(self):
                self.stdout = asyncio.StreamReader()
                self.stdout.feed_data(b'{"probeStage":"shared-codex-resolved"}\n{"ready":true}\n')
                self.returncode = None

        async def read_ready():
            driver = helpers['EngineDriver'](Process())
            self.assertEqual(await driver.read(), {'ready': True})
            self.assertEqual(driver.startup_stage, 'shared-codex-resolved')

        asyncio.run(read_ready())

    def test_failure_code_only_maps_known_static_native_failures(self):
        helpers = load_helpers(self)
        self.assertEqual(
            helpers['safe_failure_code'](AssertionError('Native background terminals are not confirmed empty through EOF')),
            'native-background-terminals-not-empty',
        )
        self.assertEqual(
            helpers['safe_failure_code'](AssertionError('Native cancellation queue is not confirmed empty through EOF')),
            'native-cancellation-queue-not-empty',
        )
        self.assertEqual(
            helpers['safe_failure_code'](RuntimeError('Shared Engine driver exited before responding')),
            'engine-driver-exited-before-response',
        )
        self.assertIsNone(helpers['safe_failure_code'](AssertionError('private path and conversation text')))
        self.assertIsNone(helpers['safe_failure_code'](RuntimeError('private path and conversation text')))

    def test_engine_driver_stage_only_maps_known_startup_stages(self):
        helpers = load_helpers(self)
        self.assertEqual(helpers['safe_engine_driver_stage']('native-diagnostics'), 'native-diagnostics')
        self.assertEqual(helpers['safe_engine_driver_stage']('shared-codex-resolution'), 'shared-codex-resolution')
        self.assertEqual(helpers['safe_engine_driver_stage']('shared-codex-resolved'), 'shared-codex-resolved')
        self.assertIsNone(helpers['safe_engine_driver_stage']('codex-websocket-open'))
        self.assertEqual(helpers['safe_engine_driver_stage']('windows-owner-start'), 'windows-owner-start')
        self.assertEqual(helpers['safe_engine_driver_stage']('windows-socket-verification'), 'windows-socket-verification')
        self.assertEqual(helpers['safe_engine_driver_stage']('engine-close-request'), 'engine-close-request')
        self.assertEqual(helpers['safe_engine_driver_stage']('engine-close-ack'), 'engine-close-ack')
        self.assertIsNone(helpers['safe_engine_driver_stage']('C:\\private\\runner'))

    def test_successful_cleanup_leaves_no_error(self):
        helpers = load_helpers(self)
        errors = []

        async def close():
            return None

        asyncio.run(helpers['record_cleanup_error'](errors, 'engine.close', 'engine-driver-process', close, 101, 202))
        self.assertEqual(errors, [])
        self.assertIsNone(helpers['cleanup_failure_message'](None, errors))
        self.assertIsNone(helpers['cleanup_failure_message'](TimeoutError('primary failure'), errors))

    def test_failed_cleanup_records_bounded_category_and_process_metadata(self):
        helpers = load_helpers(self)
        errors = []

        async def close():
            raise TimeoutError('C:\\private\\runner path and synthetic conversation')

        asyncio.run(helpers['record_cleanup_error'](errors, 'engine.close', 'engine-driver-process', close, 101, 202))
        self.assertEqual(len(errors), 1)
        error = errors[0]
        self.assertEqual(error['operation'], 'engine.close')
        self.assertEqual(error['errorType'], 'TimeoutError')
        self.assertEqual(error['resource'], 'engine-driver-process')
        self.assertEqual((error['processPid'], error['ownerPid']), (101, 202))
        self.assertIsInstance(error['elapsedMs'], int)
        self.assertGreaterEqual(error['elapsedMs'], 0)
        self.assertNotIn('private', json.dumps(errors))
        self.assertNotIn('synthetic conversation', json.dumps(errors))
        self.assertEqual(helpers['cleanup_failure_message'](None, errors), 'Isolated fixture cleanup failed: engine.close')
        self.assertIsNone(helpers['cleanup_failure_message'](TimeoutError('primary failure'), errors))

    def test_engine_close_cleanup_preserves_allowlisted_driver_failure_diagnostics(self):
        helpers = load_helpers(self)

        class Process:
            def __init__(self):
                self.returncode = 23

        errors = []

        async def record():
            driver = helpers['EngineDriver'](Process())
            driver.startup_stage = 'native-diagnostics'
            await helpers['record_cleanup_error'](errors, 'engine.close', 'engine-driver-process', driver.close, 101, 202)

        asyncio.run(record())
        self.assertEqual(errors[0]['errorType'], 'AssertionError')
        self.assertEqual(errors[0]['engineDriverExitCode'], 23)
        self.assertEqual(errors[0]['engineDriverStage'], 'native-diagnostics')

        report = helpers['public_console_report']({'result': 'failed', 'cleanupErrors': errors})
        self.assertEqual(report['cleanupErrors'][0]['errorType'], 'AssertionError')
        self.assertEqual(report['cleanupErrors'][0]['engineDriverExitCode'], 23)
        self.assertEqual(report['cleanupErrors'][0]['engineDriverStage'], 'native-diagnostics')
        self.assertNotIn('processPid', json.dumps(report))
        self.assertNotIn('ownerPid', json.dumps(report))

    def test_engine_close_ignores_a_late_wait_response_before_the_close_ack(self):
        helpers = load_helpers(self)

        class Stdin:
            def __init__(self):
                self.writes = []

            def write(self, value):
                self.writes.append(value)

            async def drain(self):
                return None

        class Process:
            def __init__(self):
                self.stdout = asyncio.StreamReader()
                self.stdout.feed_data(
                    b'{"action":"wait","done":true}\n'
                    b'{"action":"close","stopped":true,"runtimeProcessId":123,"backendAlive":true}\n'
                )
                self.stdin = Stdin()
                self.returncode = None

            async def wait(self):
                self.returncode = 0
                return self.returncode

        async def close():
            process = Process()
            await helpers['EngineDriver'](process).close()
            self.assertEqual(len(process.stdin.writes), 1)
            self.assertEqual(json.loads(process.stdin.writes[0]), {'action': 'close'})
            self.assertEqual(process.returncode, 0)

        asyncio.run(close())

    def test_engine_close_read_timeout_preserves_the_safe_close_stage(self):
        helpers = load_helpers(self)

        class Stdout:
            def __init__(self):
                self.first = True

            async def readline(self):
                if self.first:
                    self.first = False
                    return b'{"action":"snapshot"}\n'
                raise TimeoutError()

        class Stdin:
            def write(self, value):
                return None

            async def drain(self):
                return None

        class Process:
            def __init__(self):
                self.stdout = Stdout()
                self.stdin = Stdin()
                self.returncode = None

        async def close():
            with self.assertRaises(TimeoutError) as raised:
                await helpers['EngineDriver'](Process()).close()
            self.assertEqual(getattr(raised.exception, 'engine_driver_stage', None), 'engine-close-request')

        asyncio.run(close())

    def test_read_timeout_then_close_ack_failure_preserves_primary_and_records_cleanup(self):
        helpers = load_helpers(self)
        helpers['ENGINE_READ_TIMEOUT_SECONDS'] = .01

        class Stdout:
            def __init__(self):
                self.first = True

            async def readline(self):
                if self.first:
                    self.first = False
                    await asyncio.sleep(.02)
                return b'{"action":"close","stopped":false,"backendAlive":true}\n'

        class Stdin:
            def __init__(self):
                self.writes = []

            def write(self, value):
                self.writes.append(value)

            async def drain(self):
                return None

        class Process:
            def __init__(self):
                self.stdout = Stdout()
                self.stdin = Stdin()
                self.returncode = None
                self.wait_calls = 0

            async def wait(self):
                self.wait_calls += 1
                self.returncode = 0
                return self.returncode

        async def run():
            process = Process()
            driver = helpers['EngineDriver'](process)
            try:
                await driver.read(.01)
            except TimeoutError as error:
                primary = error
                primary_location = helpers['safe_failure_location'](error)
            else:
                self.fail('the primary read timeout must occur before cleanup')

            errors = []
            await helpers['record_cleanup_error'](
                errors, 'engine.close', 'engine-driver-process', driver.close, 101, 202)

            self.assertIs(type(primary), TimeoutError)
            self.assertEqual(primary_location['function'], 'read')
            self.assertEqual(len(errors), 1)
            cleanup = errors[0]
            self.assertEqual(cleanup['operation'], 'engine.close')
            self.assertEqual(cleanup['resource'], 'engine-driver-process')
            self.assertEqual(cleanup['engineDriverStage'], 'engine-close-ack')
            self.assertEqual(cleanup['failureLocation']['function'], 'close')
            self.assertGreaterEqual(cleanup['elapsedMs'], 0)
            self.assertLessEqual(cleanup['elapsedMs'], 600000)
            self.assertEqual((cleanup['processPid'], cleanup['ownerPid']), (101, 202))
            self.assertIsNone(helpers['cleanup_failure_message'](primary, errors))
            self.assertEqual(
                helpers['cleanup_failure_message'](None, errors),
                'Isolated fixture cleanup failed: engine.close',
            )
            self.assertEqual([json.loads(value)['action'] for value in process.stdin.writes], ['close'])
            self.assertEqual(process.wait_calls, 0)

            report = helpers['public_console_report']({
                'result': 'failed',
                'failureType': type(primary).__name__,
                'failureLocation': primary_location,
                'cleanupErrors': errors,
            })
            self.assertEqual(report['failureType'], 'TimeoutError')
            self.assertEqual(report['failureLocation']['function'], 'read')
            self.assertEqual(report['cleanupErrors'][0]['engineDriverStage'], 'engine-close-ack')
            self.assertNotIn('processPid', json.dumps(report))
            self.assertNotIn('ownerPid', json.dumps(report))

        asyncio.run(run())

    def test_valid_engine_close_ack_then_process_exit_timeout_has_safe_phase(self):
        helpers = load_helpers(self)

        class Stdin:
            def __init__(self):
                self.writes = []

            def write(self, value):
                self.writes.append(value)

            async def drain(self):
                return None

        class Process:
            def __init__(self):
                self.stdout = asyncio.StreamReader()
                self.stdout.feed_data(b'{"action":"close","stopped":true,"backendAlive":true}\n')
                self.stdin = Stdin()
                self.returncode = None
                self.wait_calls = 0

            async def wait(self):
                self.wait_calls += 1
                raise TimeoutError('private process wait detail')

        async def run():
            process = Process()
            driver = helpers['EngineDriver'](process)
            errors = []
            await helpers['record_cleanup_error'](
                errors, 'engine.close', 'engine-driver-process', driver.close, 101, 202)

            self.assertEqual([json.loads(value)['action'] for value in process.stdin.writes], ['close'])
            self.assertEqual(process.wait_calls, 1)
            self.assertIsNone(process.returncode)
            self.assertEqual(len(errors), 1)
            cleanup = errors[0]
            self.assertEqual(cleanup['errorType'], 'TimeoutError')
            self.assertEqual(cleanup['engineDriverStage'], 'engine-close-process-exit')
            self.assertLessEqual(cleanup['elapsedMs'], 600000)
            self.assertEqual((cleanup['processPid'], cleanup['ownerPid']), (101, 202))
            primary = RuntimeError('synthetic primary failure')
            self.assertIsNone(helpers['cleanup_failure_message'](primary, errors))
            report = helpers['public_console_report']({'result': 'failed', 'cleanupErrors': errors})
            self.assertEqual(report['cleanupErrors'][0]['engineDriverStage'], 'engine-close-process-exit')
            serialized = json.dumps(report)
            for private in ('processPid', 'ownerPid', 'private process wait detail', 'synthetic primary failure'):
                self.assertNotIn(private, serialized)

        asyncio.run(run())

    def test_engine_close_labels_nonzero_process_exit_after_valid_ack(self):
        helpers = load_helpers(self)

        class Stdin:
            def __init__(self):
                self.writes = []

            def write(self, value):
                self.writes.append(value)

            async def drain(self):
                return None

        class Process:
            def __init__(self):
                self.stdout = asyncio.StreamReader()
                self.stdout.feed_data(b'{"action":"close","stopped":true,"backendAlive":true}\n')
                self.stdin = Stdin()
                self.returncode = None
                self.wait_calls = 0

            async def wait(self):
                self.wait_calls += 1
                self.returncode = 1
                return self.returncode

        async def run():
            process = Process()
            driver = helpers['EngineDriver'](process)
            with self.assertRaises(AssertionError) as raised:
                await driver.close()

            self.assertEqual([json.loads(value)['action'] for value in process.stdin.writes], ['close'])
            self.assertEqual(process.wait_calls, 1)
            self.assertEqual(process.returncode, 1)
            self.assertEqual(getattr(raised.exception, 'engine_driver_exit_code', None), 1)
            self.assertEqual(
                getattr(raised.exception, 'engine_driver_stage', None),
                'engine-close-process-exit',
            )

        asyncio.run(run())

    def test_engine_close_fails_closed_without_a_close_ack(self):
        helpers = load_helpers(self)

        class Stdin:
            def write(self, value):
                return None

            async def drain(self):
                return None

        class Process:
            def __init__(self, response):
                self.stdout = asyncio.StreamReader()
                self.stdout.feed_data((json.dumps(response) + '\n').encode())
                self.stdin = Stdin()
                self.returncode = None
                self.wait_calls = 0

            async def wait(self):
                self.wait_calls += 1
                self.returncode = 0
                return self.returncode

        async def close():
            for response in (
                {'stopped': True, 'backendAlive': True},
                {'action': 'close', 'stopped': False, 'backendAlive': True},
                {'action': 'close', 'stopped': True, 'backendAlive': 'unknown'},
            ):
                with self.subTest(response=response):
                    process = Process(response)
                    with self.assertRaisesRegex(RuntimeError, 'invalid close response') as raised:
                        await helpers['EngineDriver'](process).close()
                    expected_stage = 'engine-close-ack' if response.get('action') == 'close' else 'engine-close-request'
                    self.assertEqual(raised.exception.engine_driver_stage, expected_stage)
                    self.assertEqual(process.wait_calls, 0)

        asyncio.run(close())

    def test_engine_close_bounds_total_wait_while_stale_replies_continue(self):
        helpers = load_helpers(self)
        helpers['ENGINE_READ_TIMEOUT_SECONDS'] = .01

        class Stdout:
            def __init__(self):
                self.read_count = 0

            async def readline(self):
                self.read_count += 1
                await asyncio.sleep(.001)
                if self.read_count < 100:
                    return b'{"action":"snapshot"}\n'
                return b'{"action":"close","stopped":true,"backendAlive":true}\n'

        class Stdin:
            def write(self, _value):
                return None

            async def drain(self):
                return None

        class Process:
            def __init__(self):
                self.stdout = Stdout()
                self.stdin = Stdin()
                self.returncode = None
                self.wait_calls = 0

            async def wait(self):
                self.wait_calls += 1
                self.returncode = 0
                return self.returncode

        async def close():
            process = Process()
            with self.assertRaises(TimeoutError) as raised:
                await helpers['EngineDriver'](process).close()
            self.assertEqual(raised.exception.engine_driver_stage, 'engine-close-request')
            self.assertLess(process.stdout.read_count, 100)
            self.assertEqual(process.wait_calls, 0)

        asyncio.run(close())

    def test_console_report_exposes_only_bounded_allowlisted_fields(self):
        helpers = load_helpers(self)
        report = {
            'result': 'failed',
            'failureType': 'TimeoutError',
            'failureCode': 'native-cancellation-queue-not-empty',
            'engineDriverExitCode': 23,
            'engineDriverStage': 'native-diagnostics',
            'checks': {'first': True, 'second': False},
            'cleanupErrors': [{
                'operation': 'native.stop', 'errorType': 'TimeoutError', 'elapsedMs': 900000,
                'resource': 'native-owner', 'processPid': 101, 'ownerPid': 202,
            }],
            'retainedFixture': 'C:\\private\\runner',
            'exception': "TimeoutError('private path and conversation text')",
            'stderrTail': ['private path and conversation text'],
        }
        output = helpers['public_console_report'](report)
        self.assertEqual(output, {
            'result': 'failed',
            'failureType': 'TimeoutError',
            'failureCode': 'native-cancellation-queue-not-empty',
            'engineDriverExitCode': 23,
            'engineDriverStage': 'native-diagnostics',
            'checksPassed': 1,
            'checksFailed': 1,
            'cleanupErrors': [{
                'operation': 'native.stop', 'errorType': 'TimeoutError', 'elapsedMs': 600000,
                'resource': 'native-owner',
            }],
            'retainedFixture': True,
        })
        serialized = json.dumps(output)
        self.assertNotIn('private', serialized)
        self.assertNotIn('conversation text', serialized)
        self.assertNotIn('processPid', serialized)
        self.assertNotIn('ownerPid', serialized)
        self.assertNotIn('exception', serialized)
        self.assertNotIn('stderrTail', serialized)

        report['engineDriverExitCode'] = 'C:\\private\\runner'
        self.assertNotIn('engineDriverExitCode', helpers['public_console_report'](report))

        report['engineDriverStage'] = 'C:\\private\\runner'
        self.assertNotIn('engineDriverStage', helpers['public_console_report'](report))

        report['failureCode'] = 'engine-driver-exited-before-response'
        self.assertEqual(helpers['public_console_report'](report)['failureCode'], 'engine-driver-exited-before-response')

        report['failureCode'] = 'private path and conversation text'
        self.assertNotIn('failureCode', helpers['public_console_report'](report))

    def test_starting_cancel_native_lookup_uses_exact_event_request(self):
        module = ast.parse(PROBE.read_text(encoding='utf-8'))
        function = next(node for node in ast.walk(module)
                        if isinstance(node, ast.AsyncFunctionDef) and node.name == 'held_request_evidence')
        scope = {'asyncio': asyncio, 'records': [], 'provider_trace': [], 'actions': []}
        exec(compile(ast.Module(body=[function], type_ignores=[]), str(PROBE), 'exec'), scope)
        held_request_evidence = scope['held_request_evidence']

        class Engine:
            def __init__(self, requests):
                self.requests = requests
                self.calls = []

            async def command(self, action, **fields):
                self.calls.append((action, fields))
                if action == 'snapshot':
                    return {'requests': self.requests, 'approvals': []}
                if action == 'findRequest':
                    if fields != {'requestId': 'cancel-request', 'eventId': 'cancel'}:
                        raise AssertionError('native lookup did not use the exact cancel request')
                    return {'nativeRequest': {
                        'state': 'not_found', 'turnAssigned': False, 'queuedSubmissionFound': False,
                        'mixed': False, 'finalAnswerPresent': False, 'requestId': 'private-id',
                        'text': 'private fixture content',
                    }}
                raise AssertionError(f'unexpected engine command: {action}')

        class Peer:
            events = []

            async def call(self, method, params):
                return {'thread': {'status': {'type': 'idle'}}}

        async def read(requests):
            engine = Engine(requests)
            evidence = await held_request_evidence(engine, Peer(), 'fixture-thread', event_id='cancel')
            return evidence, engine.calls

        requests = [
            {'id': 'cancel-request', 'eventId': 'cancel', 'status': 'starting', 'turnId': None},
            {'id': 'following-request', 'eventId': 'after-shell-cancel', 'status': 'queued', 'turnId': None},
        ]
        evidence, calls = asyncio.run(read(requests))
        self.assertEqual(calls, [('snapshot', {}), ('findRequest', {'requestId': 'cancel-request', 'eventId': 'cancel'})])
        self.assertEqual(evidence['nativeRequest'], {
            'state': 'not_found', 'turnAssigned': False, 'queuedSubmissionFound': False,
            'mixed': False, 'finalAnswerPresent': False,
        })
        self.assertNotIn('private-id', json.dumps(evidence))
        self.assertNotIn('private fixture content', json.dumps(evidence))

        duplicated = requests + [{'id': 'duplicate-cancel', 'eventId': 'cancel', 'status': 'starting', 'turnId': None}]
        evidence, calls = asyncio.run(read(duplicated))
        self.assertEqual(calls, [('snapshot', {})])
        self.assertNotIn('nativeRequest', evidence)

    def test_stale_cancel_queue_snapshot_is_drained_before_close_ack(self):
        helpers = load_helpers(self)

        class Stdin:
            def __init__(self):
                self.writes = []

            def write(self, value):
                self.writes.append(value)

            async def drain(self):
                return None

        class Stdout:
            def __init__(self):
                self.first = True
                self.responses = [
                    b'{"action":"snapshot","requests":[{"id":"cancel-request","eventId":"cancel","status":"starting","turnId":null},{"id":"following-request","eventId":"after-shell-cancel","status":"queued","turnId":null}],"approvals":[]}\n',
                    b'{"action":"close","stopped":true,"backendAlive":true}\n',
                ]
                self.read_actions = []
                self.read_requests = []

            async def readline(self):
                if self.first:
                    self.first = False
                    raise TimeoutError()
                response = self.responses.pop(0)
                value = json.loads(response)
                self.read_actions.append(value['action'])
                self.read_requests.extend(value.get('requests', []))
                return response

        class Process:
            def __init__(self):
                self.stdout = Stdout()
                self.stdin = Stdin()
                self.returncode = None

            async def wait(self):
                self.returncode = 0
                return self.returncode

        async def close_after_snapshot_timeout():
            process = Process()
            driver = helpers['EngineDriver'](process)
            with self.assertRaises(TimeoutError) as primary:
                await driver.command('snapshot')

            errors = []
            await helpers['record_cleanup_error'](
                errors, 'engine.close', 'engine-driver-process', driver.close)

            self.assertEqual(errors, [])
            self.assertIs(type(primary.exception), TimeoutError)
            self.assertEqual(process.stdout.read_actions, ['snapshot', 'close'])
            self.assertEqual([json.loads(value)['action'] for value in process.stdin.writes], ['snapshot', 'close'])
            self.assertEqual([(row['id'], row['eventId'], row['status']) for row in process.stdout.read_requests], [
                ('cancel-request', 'cancel', 'starting'),
                ('following-request', 'after-shell-cancel', 'queued'),
            ])
            self.assertIsNone(helpers['cleanup_failure_message'](primary.exception, errors))
            self.assertEqual(driver.startup_stage, 'engine-close-ack')
            self.assertEqual(process.returncode, 0)

        asyncio.run(close_after_snapshot_timeout())

    def test_cancel_shell_start_diagnostics_correlate_request_approval_and_provider_action(self):
        helpers = load_helpers(self)
        expected = {
            'requestCorrelation': 'matched',
            'requestStatus': 'starting',
            'approvalCorrelation': 'matched',
            'approvalStatus': 'pending',
            'approvalMethod': 'commandExecution',
            'approvalAccepted': True,
            'providerCorrelation': 'matched',
            'providerActions': [{'action': 'shell', 'result': 'sent'}],
            'providerActionsTruncated': False,
            'shellActionSent': True,
            'shellChildReady': True,
        }
        public = helpers['public_console_report']({'result': 'failed', 'shellStartEvidence': expected})
        self.assertEqual(public.get('shellStartEvidence'), expected,
            'public report must retain the bounded shell-start evidence')

        build = helpers.get('shell_start_evidence')
        self.assertTrue(callable(build), 'shared probe must expose request-correlated shell-start evidence')
        cancel = {'id': 'private-cancel-request', 'eventId': 'cancel', 'status': 'starting'}
        other = {'id': 'private-other-request', 'eventId': 'other', 'status': 'running'}
        cancel_approval = {'id': 'private-cancel-approval', 'requestId': cancel['id'],
            'method': 'item/commandExecution/requestApproval', 'status': 'pending'}
        other_approval = {'id': 'private-other-approval', 'requestId': other['id'],
            'method': 'item/commandExecution/requestApproval', 'status': 'pending'}
        snapshot = {'requests': [other, cancel], 'approvals': [other_approval, cancel_approval]}
        other_record = {'input': [
            {'role': 'user', 'content': [{'type': 'input_text', 'text': 'old shared-cancel-request in history'}]},
            {'role': 'user', 'content': [{'type': 'input_text', 'text': 'private other request is current'}]},
        ]}
        cancel_record = {'input': [{'role': 'user', 'content': [{'type': 'input_text',
            'text': 'private cancel body shared-cancel-request'}]}]}
        other_shell = {'index': 2, 'action': 'shell', 'result': 'sent', 'callId': 'private-call'}
        cancel_hold = {'index': 1, 'action': 'hold', 'result': 'sent', 'callId': 'private-call'}

        request, approvals, evidence = build(
            snapshot, [other_record, cancel_record], [other_shell, cancel_hold],
            approval_accepted=False, ready_file_exists=True)
        self.assertTrue(request is not None and request.get('eventId') == 'cancel', 'select exactly the synthetic cancel request')
        self.assertTrue(len(approvals) == 1 and approvals[0].get('requestId') == request.get('id'), 'correlate approval by request ID')
        self.assertEqual(evidence, {
            'requestCorrelation': 'matched',
            'requestStatus': 'starting',
            'approvalCorrelation': 'matched',
            'approvalStatus': 'pending',
            'approvalMethod': 'commandExecution',
            'approvalAccepted': False,
            'providerCorrelation': 'matched',
            'providerActions': [{'action': 'hold', 'result': 'sent'}],
            'providerActionsTruncated': False,
            'shellActionSent': False,
            'shellChildReady': False,
        }, 'history text and permuted indexes must not attribute the other request shell action to cancel')

        _, _, shell_evidence = build(
            snapshot, [cancel_record], [{'index': 999, 'action': 'approval', 'result': 'sent'}],
            approval_accepted=True, ready_file_exists=True)
        self.assertFalse(shell_evidence['shellActionSent'], 'approval-only provider action is not a shell start')
        self.assertFalse(shell_evidence['shellChildReady'], 'an unrelated ready file does not prove the approval action started a shell')
        direct_snapshot = {'requests': [cancel], 'approvals': []}
        _, _, direct_shell = build(direct_snapshot, [cancel_record], [{'index': 0, 'action': 'shell', 'result': 'sent'}],
            approval_accepted=False, ready_file_exists=True)
        self.assertTrue(direct_shell['shellChildReady'])

        public = helpers['public_console_report']({
            'result': 'failed',
            'shellStartEvidence': {
                **shell_evidence,
                'requestId': 'private-cancel-request',
                'providerActions': [
                    {'action': 'shell', 'result': 'sent', 'command': 'private command', 'path': 'private/path'},
                    {'action': 'raw-private-value', 'result': 'private provider body'},
                ],
                'raw': 'private provider body',
            },
        })
        self.assertTrue(public.get('shellStartEvidence', {}).get('providerActions') == [{'action': 'shell', 'result': 'sent'}],
            'public output must include only allowlisted provider action fields')
        serialized = json.dumps(public)
        private_values = ('private-cancel-request', 'private-cancel-approval', 'shared-cancel-request',
            'private command', 'private/path', 'private provider body', 'private-call')
        self.assertFalse(any(private in serialized for private in private_values), 'public output leaked private fixture data')

        many_actions = [{'action': 'hold', 'result': 'sent'}] * 10
        bounded = helpers['public_console_report']({'result': 'failed', 'shellStartEvidence': {
            **shell_evidence, 'providerActions': many_actions,
        }})['shellStartEvidence']
        self.assertTrue(len(bounded['providerActions']) == 8 and bounded['providerActionsTruncated'],
            'public provider actions must stay bounded')

        duplicate = {'requests': [cancel, {**cancel, 'id': 'private-duplicate'}], 'approvals': [cancel_approval]}
        request, approvals, evidence = build(
            duplicate, [cancel_record], [cancel_hold], approval_accepted=False, ready_file_exists=False)
        self.assertTrue(request is None, 'duplicate cancel requests must not be matched')
        self.assertTrue(approvals == [], 'ambiguous requests must not expose approval identities')
        self.assertEqual(evidence['requestCorrelation'], 'ambiguous')
        self.assertEqual(evidence['approvalCorrelation'], 'ambiguous')

        cases = (
            ('approval-only', snapshot, [cancel_record],
             [{'index': 999, 'action': 'approval', 'result': 'sent', 'callId': 'private-approval-call'}]),
            ('duplicate-cancel', duplicate, [cancel_record],
             [{'index': 999, 'action': 'shell', 'result': 'sent', 'callId': 'private-duplicate-call'}]),
            ('missing-cancel', {'requests': [other], 'approvals': [other_approval]}, [cancel_record],
             [{'index': 999, 'action': 'shell', 'result': 'sent', 'callId': 'private-missing-call'}]),
            ('foreign-record-with-stale-marker', {'requests': [cancel], 'approvals': []}, [other_record],
             [{'index': 1, 'action': 'shell', 'result': 'sent', 'callId': 'private-foreign-call'}]),
        )
        for scenario, candidate_snapshot, candidate_records, candidate_trace in cases:
            with self.subTest(scenario=scenario):
                _, _, candidate = build(
                    candidate_snapshot, candidate_records, candidate_trace,
                    approval_accepted=False, ready_file_exists=True)
                self.assertFalse(candidate['shellActionSent'], 'only a unique cancel request with a sent shell action is a shell start')
                self.assertFalse(candidate['shellChildReady'], 'a ready file cannot repair missing or ambiguous request correlation')

if __name__ == '__main__':
    unittest.main()
