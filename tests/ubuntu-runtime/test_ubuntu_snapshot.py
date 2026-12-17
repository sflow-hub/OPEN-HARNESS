"""The Ubuntu snapshot helper: live CA bootstrap, the fixed signed snapshot, and the exact repair (fake APT tools)."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import support

HELPER = support.HELPERS / 'ubuntu-snapshot.sh'
SNAPSHOT = '20260929T180000Z'
CA = 'ca-certificates=20260601~26.04.1'
PINS = f'openssl=3.5.5-1ubuntu3.5\n{CA}\nlibheif1=1.21.2-3ubuntu0.5\n'
BASE = {'libc6': '2.43-2ubuntu2.4', 'libssl3t64': '3.5.5-1ubuntu3.5', 'openssl-provider-legacy': '3.5.5-1ubuntu3.5'}
LIVE = {'libssl3t64': '3.5.5-1ubuntu3.6', 'openssl-provider-legacy': '3.5.5-1ubuntu3.6', 'openssl': '3.5.5-1ubuntu3.6'}
INDEX = ' 500 {uri} {suite}/main amd64 Packages\n     release v=26.04,o=Ubuntu,a={suite},n=resolute,l=Ubuntu,c=main,b=amd64\n'
SUITES = ('resolute', 'resolute-updates', 'resolute-backports', 'resolute-security')
SOURCES = ('Types: deb\nURIs: http://ports.ubuntu.com/ubuntu-ports/\nSuites: resolute resolute-updates resolute-backports\n'
           'Components: main universe restricted multiverse\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n\n'
           'Types: deb\nURIs: http://ports.ubuntu.com/ubuntu-ports/\nSuites: resolute-security\n'
           'Components: main universe restricted multiverse\nSigned-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg\n')


def policy(uri=f'https://snapshot.ubuntu.com/ubuntu/{SNAPSHOT}', extra=''):
    indexes = ''.join(INDEX.format(uri=uri, suite=suite) for suite in SUITES) if uri else ''
    return f'Package files:\n 100 /var/lib/dpkg/status\n     release a=now\n{indexes}{extra}Pinned packages:\n'


# apt-get, apt-cache and dpkg-query over a JSON state: the live install of ca-certificates applies state['live'].
FAKE = '''
import json, os, sys
path = os.environ['FAKE_APT_STATE']
state = json.load(open(path))
tool, args = os.path.basename(sys.argv[0]), sys.argv[1:]
state['calls'].append([tool] + args)
snapshot = 'snapshot.ubuntu.com' in open(os.path.join(os.environ['OH_APT_ETC'], 'sources.list.d', 'ubuntu.sources')).read()
code = 0
if tool == 'dpkg-query':
    print(''.join(f'ii  {name} {version}\\n' for name, version in sorted(state['installed'].items())), end='')
elif tool == 'apt-cache':
    print(state['policy'], end='')
elif tool == 'apt-get' and state.get('package_errors'):
    print(state['package_errors'].pop(0), file=sys.stderr)
    code = 100
elif 'update' in args:
    value = state['update'].get('snapshot' if snapshot else 'live', 0)
    if isinstance(value, list):
        error = value.pop(0)
        if error:
            code = 100
            print(error, file=sys.stderr)
    else:
        code = value
elif 'install' in args:
    options = {i + 1 for i, arg in enumerate(args) if arg == '-o'}
    for name, separator, version in (arg.partition('=') for i, arg in enumerate(args) if ('=' in arg or arg == 'ca-certificates') and i not in options):
        if name == 'ca-certificates' and not snapshot:
            if separator and version != state['live_ca']:
                sys.exit(100)
            version = state['live_ca']
        if not (snapshot and name in state['ignore']):
            state['installed'][name] = version
        if name == 'ca-certificates' and not snapshot:
            for package, live in state['live'].items():
                state['installed'].pop(package) if live is None else state['installed'].update({package: live})
json.dump(state, open(path, 'w'))
sys.exit(code)
'''


class SnapshotHelper(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.dir)
        tools = self.dir / 'bin'
        tools.mkdir()
        for name in ('apt-get', 'apt-cache', 'dpkg-query', 'sleep'):
            (tools / name).write_text(f'#!{sys.executable}\n{FAKE}')
            (tools / name).chmod(0o755)
        (self.dir / 'etc/apt.conf.d').mkdir(parents=True)
        (self.dir / 'etc/sources.list.d').mkdir()
        self.conf = self.dir / 'etc/apt.conf.d/99-open-harness-snapshot'
        self.sources = self.dir / 'etc/sources.list.d/ubuntu.sources'
        self.env = dict(os.environ, PATH=f'{tools}:{os.environ["PATH"]}', OH_APT_ETC=str(self.dir / 'etc'),
                        FAKE_APT_STATE=str(self.dir / 'state.json'))

    def run_helper(self, snapshot=SNAPSHOT, pins=PINS, live=LIVE, index=None, update=None, ignore=(), live_ca='20260601~26.04.2', sources=SOURCES):
        (self.dir / 'pins.txt').write_text(pins)
        self.sources.write_text(sources)
        (self.dir / 'state.json').write_text(json.dumps({
            'installed': BASE, 'live': live, 'live_ca': live_ca, 'policy': index or policy(), 'update': update or {}, 'ignore': list(ignore),
            'calls': []}))
        result = subprocess.run(['sh', str(HELPER), snapshot, str(self.dir / 'pins.txt')],
                                capture_output=True, text=True, env=self.env)
        state = json.loads((self.dir / 'state.json').read_text())
        return result, state, [call[1:] for call in state['calls'] if call[0] == 'apt-get']

    def test_security_pins_override_vulnerable_base_versions(self):
        pins = PINS.replace('3.5.5-1ubuntu3.5', '3.5.5-1ubuntu3.7') + 'libssl3t64=3.5.5-1ubuntu3.7\nopenssl-provider-legacy=3.5.5-1ubuntu3.7\n'
        result, state, _ = self.run_helper(pins=pins)
        self.assertEqual(result.returncode, 0, result.stderr)
        for name in ('libssl3t64', 'openssl', 'openssl-provider-legacy'):
            self.assertEqual(state['installed'][name], '3.5.5-1ubuntu3.7')
        self.assertEqual(state['installed']['libc6'], BASE['libc6'])

    def test_bootstrap_changes_are_reinstalled_from_the_snapshot_exactly(self):
        result, state, apt = self.run_helper()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.conf.read_text().splitlines(), [
            'APT::Update::Error-Mode "any";', 'Acquire::Retries "3";', 'Acquire::Retries::Delay::Maximum "10";',
            'Acquire::http::Timeout "30";', 'Acquire::https::Timeout "30";'])
        self.assertEqual(self.sources.read_text(), SOURCES.replace('http://ports.ubuntu.com/ubuntu-ports/',
                         f'https://snapshot.ubuntu.com/ubuntu/{SNAPSHOT}/'))
        self.assertEqual(apt, [
            ['update'],
            ['install', '-y', '--no-install-recommends', 'ca-certificates'],
            ['update'],
            ['install', '-y', '--no-install-recommends', '--allow-downgrades', CA, 'libssl3t64=3.5.5-1ubuntu3.5',
             'openssl-provider-legacy=3.5.5-1ubuntu3.5', 'openssl=3.5.5-1ubuntu3.5']])
        self.assertEqual(state['installed'], {**BASE, 'ca-certificates': '20260601~26.04.1', 'openssl': '3.5.5-1ubuntu3.5'})
        self.assertIn(f'snapshot {SNAPSHOT}; 4 package(s) reinstalled', result.stdout)

    def test_nothing_is_reinstalled_when_the_bootstrap_only_adds_its_pin(self):
        result, state, apt = self.run_helper(live={}, live_ca=CA.split('=', 1)[1])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(apt), 3)
        self.assertEqual(state['installed'], {**BASE, 'ca-certificates': '20260601~26.04.1'})

    def test_amd64_archive_and_security_sources_are_pinned_directly(self):
        sources = SOURCES.replace('http://ports.ubuntu.com/ubuntu-ports/', 'http://archive.ubuntu.com/ubuntu/', 1)
        sources = sources.replace('http://ports.ubuntu.com/ubuntu-ports/', 'http://security.ubuntu.com/ubuntu/')
        result, _, _ = self.run_helper(sources=sources)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.sources.read_text(), SOURCES.replace('http://ports.ubuntu.com/ubuntu-ports/',
                         f'https://snapshot.ubuntu.com/ubuntu/{SNAPSHOT}/'))

    def test_foreign_source_uri_is_refused_before_bootstrap(self):
        result, _, apt = self.run_helper(sources=SOURCES.replace('ports.ubuntu.com', 'unexpected.invalid'))
        self.assertEqual((result.returncode, apt), (1, []))
        self.assertIn('unsupported Ubuntu source URI', result.stderr)

    def test_indexes_outside_the_snapshot_are_refused_before_the_repair(self):
        live_index = INDEX.format(uri='http://archive.ubuntu.com/ubuntu', suite='resolute')
        for index, message in ((policy(extra=live_index), 'not from the snapshot:  500 http://archive.ubuntu.com/ubuntu resolute/main'),
                               (policy(uri='https://snapshot.ubuntu.com/ubuntu/20260930T000000Z'), 'not from the snapshot'),
                               (policy(uri=''), 'APT has no package indexes')):
            with self.subTest(message=message):
                self.conf.unlink(missing_ok=True)
                result, _, apt = self.run_helper(index=index)
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
                self.assertEqual(len(apt), 3)

    def test_unexpected_bootstrap_changes_are_refused_before_the_repair(self):
        for live, message in (({**LIVE, 'libfoo1': '1.0-1'}, 'installed libfoo1, which the OS package list does not pin'),
                              ({**LIVE, 'libc6': None}, 'the CA bootstrap removed libc6')):
            with self.subTest(message=message):
                self.conf.unlink(missing_ok=True)
                result, _, apt = self.run_helper(live=live)
                self.assertEqual(result.returncode, 1)
                self.assertIn(message, result.stderr)
                self.assertEqual(len(apt), 3)

    def test_repair_must_reach_the_base_state_plus_the_pins(self):
        result, state, _ = self.run_helper(ignore=('libssl3t64',))
        self.assertEqual(result.returncode, 1)
        self.assertEqual(state['installed']['libssl3t64'], '3.5.5-1ubuntu3.6')
        self.assertIn('not the base state plus the pins', result.stderr)

    def test_rotated_live_ca_must_be_restored_to_its_snapshot_pin(self):
        result, state, _ = self.run_helper(ignore=('ca-certificates',))
        self.assertEqual(result.returncode, 1)
        self.assertEqual(state['installed']['ca-certificates'], '20260601~26.04.2')
        self.assertIn('not the base state plus the pins', result.stderr)

    def test_failed_snapshot_update_stops_the_step(self):
        result, _, apt = self.run_helper(update={'snapshot': 100})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(len(apt), 3)

    def test_gateway_failures_retry_the_same_snapshot_with_one_final_attempt(self):
        url = f'https://snapshot.ubuntu.com/ubuntu/{SNAPSHOT}/dists/resolute-updates/InRelease'
        for status, recovered in [(500, True), (502, True), (502, False)]:
            with self.subTest(status=status, recovered=recovered):
                self.conf.unlink(missing_ok=True)
                error = f'E: Failed to fetch {url}  {status}  Gateway failure [IP: 127.0.0.1 443]'
                result, state, apt = self.run_helper(update={'snapshot': [error, None if recovered else error]})
                self.assertEqual(result.returncode, 0 if recovered else 100, result.stderr)
                self.assertEqual([call for call in state['calls'] if call[0] == 'sleep'], [['sleep', '5']])
                self.assertEqual(apt[2:4], [['update'], ['-o', 'Acquire::Retries=0', 'update']])
                self.assertEqual(len(apt), 5 if recovered else 4)
                self.assertIn('retrying the signed index', result.stderr)

    def test_later_layer_refreshes_indexes_without_repeating_the_bootstrap(self):
        result, state, _ = self.run_helper()
        self.assertEqual(result.returncode, 0, result.stderr)
        result = subprocess.run(['sh', str(HELPER), '--update'], env=self.env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        final = json.loads((self.dir / 'state.json').read_text())
        self.assertEqual(final['calls'][len(state['calls']):], [['apt-get', 'update']])
        self.assertEqual(final['installed'], state['installed'])

    def test_package_retries_are_bounded_and_keep_the_original_pins(self):
        self.sources.write_text(SOURCES.replace('http://ports.ubuntu.com/ubuntu-ports/',
                                                f'https://snapshot.ubuntu.com/ubuntu/{SNAPSHOT}/'))
        state = self.dir / 'state.json'
        url = f'https://snapshot.ubuntu.com/ubuntu/{SNAPSHOT}/pool/main/c/curl/curl_1_amd64.deb'
        failure = f'E: Failed to fetch {url}  503  Service Unavailable [IP: 127.0.0.1 443]'
        disconnected = f'E: Failed to fetch {url}  Connection failed [IP: 127.0.0.1 443]'
        summary = 'E: Unable to fetch some archives, maybe run apt update or try with --fix-missing?'
        for action in ('install', 'build-dep'):
            args = [action, 'curl=1']
            command = ['apt-get', '-y', '--no-install-recommends', *args]
            retry = ['apt-get', '-o', 'Acquire::Retries=0', *command[1:]]
            error = f'{failure}\n{summary}'
            if action == 'build-dep':
                error += '\nE: Failed to process build dependencies'
            for failures, status, calls in [
                ([], 0, [command]),
                ([error.replace('503', '502')], 0, [command, ['sleep', '60'], retry]),
                ([disconnected + '\n' + error, error], 0, [command, ['sleep', '60'], retry, ['sleep', '180'], retry]),
                ([error] * 3, 100, [command, ['sleep', '60'], retry, ['sleep', '180'], retry]),
                ([error, 'E: Hash Sum mismatch'], 100, [command, ['sleep', '60'], retry]),
                ([error.replace('503', '404')], 100, [command]),
                ([error.replace('snapshot.ubuntu.com', 'example.test')], 100, [command]),
                ([error + '\nE: Hash Sum mismatch'], 100, [command]),
                (['E: The repository is not signed.'], 100, [command]),
                (['E: Sub-process /usr/bin/dpkg returned an error code (1)'], 100, [command]),
            ]:
                with self.subTest(action=action, failures=failures):
                    state.write_text(json.dumps({'calls': [], 'package_errors': failures, 'installed': {}, 'ignore': []}))
                    result = subprocess.run(['sh', str(HELPER), '--packages', *args], env=self.env,
                                            capture_output=True, text=True)
                    self.assertEqual(result.returncode, status, result.stderr)
                    self.assertEqual(json.loads(state.read_text())['calls'], calls)

    def test_invalid_signature_is_not_retried_or_repaired(self):
        result, state, apt = self.run_helper(update={'snapshot': ['E: The repository is not signed.']})
        self.assertEqual(result.returncode, 100, result.stderr)
        self.assertEqual(len(apt), 3)
        self.assertFalse(any(call[0] == 'sleep' for call in state['calls']))

    def test_bad_arguments_are_refused_before_any_apt_call(self):
        cases = [('latest', PINS, 'is not YYYYMMDDTHHMMSSZ'), (SNAPSHOT, 'openssl=3.5.5-1ubuntu3.5\n', 'exactly once'),
                 (SNAPSHOT, PINS + CA + '\n', 'exactly once')]
        for snapshot, pins, message in cases:
            with self.subTest(message=message, snapshot=snapshot):
                result, _, apt = self.run_helper(snapshot=snapshot, pins=pins)
                self.assertEqual((result.returncode, apt), (1, []))
                self.assertIn(message, result.stderr)
        self.conf.write_text('')
        result, _, apt = self.run_helper()
        self.assertEqual((result.returncode, apt), (1, []))
        self.assertIn('already exists', result.stderr)

    def test_signature_checks_are_not_relaxed(self):
        text = HELPER.read_text()
        for forbidden in ('allow-unauthenticated', 'trusted', 'insecure', 'check-valid-until', 'force-yes', 'verify-peer',
                          'cainfo', '--no-check'):
            self.assertNotIn(forbidden, text.lower())
        self.assertEqual(text.count('--allow-downgrades'), 1)
        self.assertIn('--allow-downgrades < "$work/repair"', text)


if __name__ == '__main__':
    unittest.main()
