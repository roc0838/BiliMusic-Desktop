import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import deploy_website as website


class WebsiteCodeTests(unittest.TestCase):
    def test_catalog_data_is_allowed_in_the_deployment_archive(self):
        for name in ('music-lexicon-catalog.mjs', 'music-lexicon-characters.json',
                     'data/music-lexicon/artist-songs.idx.json', 'data/music-lexicon/artist-songs.dat'):
            self.assertTrue(website.code_path(name), name)
        self.assertFalse(website.code_path('data/music-lexicon/extra.json'))

    def test_fingerprint_is_independent_of_entry_order(self):
        files = {'public/index.html': b'html', 'server.mjs': b'code'}
        fingerprint = website.website_code_fingerprint(files)
        self.assertEqual(fingerprint, website.website_code_fingerprint(dict(reversed(list(files.items())))))
        self.assertNotEqual(fingerprint, website.website_code_fingerprint({**files, 'server.mjs': b'different'}))

    def test_tracked_archive_excludes_runtime_and_uncommitted_files(self):
        files = website.tracked_code(website.ROOT)
        excluded = ['releases.json', 'updater.json', '.env.example', 'test/temp.mjs',
                    'node_modules/x', 'public/.DS_Store', 'public/plugin-registry/index-v4.json',
                    'apk-downloads/fixture.apk', 'README.md']
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            def git(*args):
                subprocess.run(['git', '-C', directory, *args], capture_output=True, check=True)
            git('init', '-q')
            for name, content in {**files, **dict.fromkeys(excluded, b'fixture')}.items():
                path = root / 'website' / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(content)
            git('add', '-f', 'website')
            git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'initial')
            fingerprint = website.website_code_fingerprint(website.tracked_code(root))
            for name in ('releases.json', 'updater.json'):
                (root / 'website' / name).write_bytes(b'changed manifest')
            git('add', 'website/releases.json', 'website/updater.json')
            git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'manifests')
            (root / 'website/server.mjs').write_bytes(b'uncommitted')
            tracked = website.tracked_code(root)
            self.assertEqual(fingerprint, website.website_code_fingerprint(tracked))
            self.assertEqual(website.read_archive(website.archive_code(tracked), fingerprint), files)
            self.assertTrue(set(tracked).isdisjoint(excluded))
            dockerfile = website.dockerfile(tracked['Dockerfile'])
            for name in ('releases.json', 'updater.json', 'apk-downloads', 'public/plugin-registry'):
                self.assertIn(f'/runtime/{name}'.encode(), dockerfile)
            self.assertNotRegex(dockerfile, rb'(?m)^COPY .* (releases|updater)\.json')

    def test_archive_rejects_wrong_fingerprint_and_path(self):
        files = website.tracked_code(website.ROOT)
        with self.assertRaisesRegex(website.DeploymentError, 'integrity'):
            website.read_archive(website.archive_code(files), '0' * 64)
        for name in ('../outside', '/absolute', 'public/../escape', 'scripts/.env.local'):
            self.assertFalse(website.code_path(name))
            with self.assertRaisesRegex(website.DeploymentError, 'member'):
                website.read_archive(website.archive_code({**files, name: b'fixture'}), '0' * 64)


class DeploymentTests(unittest.TestCase):
    def test_created_candidate_can_differ_in_engine_managed_host_fields(self):
        root = Path('/opt/site')
        live = {
            'NetworkMode': 'host', 'ReadonlyRootfs': True, 'CapDrop': ['ALL'],
            'SecurityOpt': ['no-new-privileges'], 'CgroupnsMode': 'private', 'IpcMode': 'private',
            'Runtime': 'runc', 'RestartPolicy': {'Name': 'unless-stopped', 'MaximumRetryCount': 0},
            'Memory': 512 * 1024**2, 'MemorySwap': 1024**3, 'ShmSize': 64 * 1024**2,
            'LogConfig': {'Type': 'json-file', 'Config': {'max-size': '10m'}},
            'Binds': ['/opt/site:/site:ro'], 'OomKillDisable': None, 'Privileged': False,
            'MaskedPaths': ['/proc/kcore'], 'ReadonlyPaths': ['/proc/sys'], 'ConsoleSize': [24, 80],
        }
        candidate = {
            **live, 'Binds': ['/opt/site:/runtime:ro'], 'OomKillDisable': False,
            'MaskedPaths': None, 'ReadonlyPaths': None, 'ConsoleSize': [0, 0],
        }
        website.validate_candidate_host_config(root, live, candidate)
        self.assertEqual(live['Binds'], ['/opt/site:/site:ro'])
        for field, value in {
            'ReadonlyRootfs': False, 'CapDrop': [], 'SecurityOpt': [],
            'Privileged': True, 'CapAdd': ['SYS_ADMIN'], 'Devices': [{'PathOnHost': '/dev/fixture'}],
            'OomKillDisable': True, 'Memory': 0, 'Binds': ['/opt/site:/runtime:rw'],
        }.items():
            with self.subTest(field=field), self.assertRaises(website.DeploymentError):
                website.validate_candidate_host_config(root, live, {**candidate, field: value})

    def test_remote_error_summary_uses_only_known_safe_messages(self):
        for message in ('Candidate container has unsupported host settings',
                        'public health check failed for /api/v1/updater',
                        'Website cutover failed; rollback verified'):
            self.assertEqual(website.safe_remote_error(message), message)
            self.assertEqual(website.safe_remote_error(message + ' /opt/private'), website.REMOTE_FAILURE)
        self.assertEqual(website.safe_remote_error('unexpected remote output'), website.REMOTE_FAILURE)

    def test_unsafe_roots_are_rejected(self):
        for value in ('', '/tmp/site', '/opt', '/opt/../temp', '/opt/site/..',
                      '/opt/site//nested', '/opt/site;command', '/opt/site\n'):
            with self.subTest(value=value), self.assertRaisesRegex(website.DeploymentError, 'Unsafe'):
                website.validate_root(value)
        self.assertEqual(website.validate_root('/opt/site'), Path('/opt/site'))

    def test_if_changed_exits_before_taking_locks(self):
        fingerprint = 'a' * 64
        with (patch.object(website, 'live_mount', return_value=(Path('/opt/site'), '/site')),
              patch.object(website, 'live_website') as inspect_live,
              patch.object(website, 'read_fingerprint', return_value=fingerprint),
              patch.object(website, 'deployment_locks') as locks,
              patch.object(website, 'deploy') as deploy):
            self.assertEqual(website.remote('/opt/site', fingerprint, '1', '0', '0'), 'fingerprint unchanged')
        inspect_live.assert_not_called()
        locks.assert_not_called()
        deploy.assert_not_called()

    def test_dry_run_checks_health_without_mutating_server(self):
        expected = {'fixture': {}}
        with (patch.object(website, 'live_mount', return_value=(Path('/opt/site'), '/site')),
              patch.object(website, 'live_website', return_value=(Path('/opt/site'),)),
              patch.object(website, 'read_runtime_manifests', return_value=expected),
              patch.object(website, 'read_fingerprint', return_value=None),
              patch.object(website, 'check_endpoints') as endpoints,
              patch.object(website, 'deployment_locks') as locks,
              patch.object(website, 'deploy') as deploy):
            self.assertEqual(website.remote('/opt/site', 'a' * 64, '1', '1', '0'), 'deployment needed')
        endpoints.assert_called_once_with((website.LOCAL, website.PUBLIC), expected)
        locks.assert_not_called()
        deploy.assert_not_called()

    def test_candidate_health_failure_restores_and_verifies_old_container(self):
        inspections = {
            ('image', website.LATEST, 'Id'): 'old-latest',
            ('container', website.SITE, 'Id'): 'old',
            ('container', 'old', 'Name'): '/' + website.PREVIOUS,
            ('container', 'old', 'Image'): 'old-image',
            ('image', 'backup', 'Id'): 'old-image',
            ('container', 'old', 'State'): {'Running': False},
        }
        expected = {'fixture': {}}
        with (patch.object(website, 'inspect', side_effect=lambda *args, **_: inspections[args]),
              patch.object(website, 'docker') as docker,
              patch.object(website, 'save_fingerprint') as marker,
              patch.object(website, 'await_health', side_effect=[website.DeploymentError('failed'), None]) as health):
            with self.assertRaisesRegex(website.DeploymentError, 'rollback verified'):
                website.replace_container(Path('/opt/site'), 'old', 'new', 'backup', 'digest', expected)
        self.assertEqual(docker.call_args_list, [
            call('stop', '--time', '10', 'old'), call('rename', 'old', website.PREVIOUS),
            call('rename', 'new', website.SITE), call('start', 'new'),
            call('rm', '--force', 'new'), call('rename', 'old', website.SITE), call('start', 'old'),
        ])
        self.assertEqual(health.call_args_list, [call('new', expected), call('old', expected)])
        marker.assert_not_called()

    def test_health_rejects_stale_manifest_and_unavailable_stats(self):
        response = Mock(status=200)
        path = '/api/v1/releases'
        live = {'version': '1.0.0', 'platforms': [{'id': 'fixture'}]}
        with patch.object(json, 'load', return_value=live):
            website.validate_response(path, response, {path: live})
            with self.assertRaisesRegex(website.DeploymentError, 'does not match'):
                website.validate_response(path, response, {path: {**live, 'version': '2.0.0'}})
        with patch.object(json, 'load', return_value={'available': False, 'counts': {}, 'ratings': {}}):
            with self.assertRaisesRegex(website.DeploymentError, 'unavailable'):
                website.validate_response('/api/v1/plugin-stats', response, None)


class WorkflowTests(unittest.TestCase):
    def test_website_workflow_security_and_initial_push_paths(self):
        workflows = website.ROOT / '.github/workflows'
        definition = (workflows / 'website-deploy.yml').read_text()
        triggers = definition.split('\non:\n', 1)[1].split('\npermissions:', 1)[0]
        self.assertNotRegex(triggers, r'pull_request(?:_target)?')
        self.assertRegex(triggers, r'(?m)^    branches: \[main\]$')
        for excluded in ('releases.json', 'updater.json', 'README.md'):
            self.assertIn(f"'!website/{excluded}'", triggers)
        self.assertNotIn('scripts/deploy_website.py', triggers)
        self.assertIn('permissions: { contents: read }', definition)
        self.assertEqual(definition.count('permissions:'), 1)
        guard = "if: github.ref == 'refs/heads/main' && github.repository == 'licpp/BiliMusic-Desktop'"
        test, deploy = definition.split('\n  deploy:\n')
        for job in (test, deploy):
            self.assertIn(guard, job)
        self.assertNotIn('secrets.', test)
        self.assertIn('needs: test', deploy)
        self.assertIn('environment: release-production', deploy)
        self.assertIn('default: true', triggers)
        self.assertRegex(deploy, r'(?m)^          RELEASE_SSH_KNOWN_HOSTS: .*secrets.RELEASE_SSH_KNOWN_HOSTS')
        release = (workflows / 'release-publish.yml').read_text()
        self.assertLess(release.index('python scripts/deploy_website.py'),
                        release.index('      - name: Prepare and verify release candidate'))


if __name__ == '__main__':
    unittest.main()
