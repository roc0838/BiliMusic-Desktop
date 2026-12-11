import hashlib
import io
import json
import os
import sys
import tarfile
import tempfile
import unittest
import urllib.error
import urllib.request
from email.message import Message
from pathlib import Path
from unittest.mock import patch
from urllib.response import addinfourl

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import release_ohos_toolchain as toolchain


GITHUB_API = 'https://api.github.com/repos/licpp/bilimusic-ci-toolchains'


def http_response(request, data, status=200, *, location=None):
    headers = Message()
    if location:
        headers['Location'] = location
    response = addinfourl(io.BytesIO(data), headers, request.full_url, status)
    response.msg = ''
    return response


class GitHubToolchainTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.destination = Path(folder) / 'archive'
        self.data = b'pinned DevEco CLI archive'
        self.pin = toolchain.toolchain_pin() | {'bytes': len(self.data), 'sha256': hashlib.sha256(self.data).hexdigest()}
        self.release_url = f'{GITHUB_API}/releases/tags/ohos-{self.pin["sdkVersion"]}'
        self.asset = {'name': self.pin['filename'], 'size': self.pin['bytes'], 'url': f'{GITHUB_API}/releases/assets/42'}
        self.enterContext(patch.dict(os.environ, {'OHOS_TOOLCHAIN_REPO': ''}))

    def test_gets_exact_asset_and_strips_authorization_on_cross_host_redirect(self):
        storage = 'https://release-assets.githubusercontent.com/archive?signature=test'

        def open_https(request):
            headers = {key.lower(): value for key, value in request.header_items()}
            if request.full_url == storage:
                self.assertNotIn('authorization', headers)
                return http_response(request, self.data)
            self.assertEqual(headers['authorization'], 'Bearer test-token')
            self.assertEqual(headers['x-github-api-version'], '2022-11-28')
            self.assertEqual(headers['user-agent'], 'BiliMusic-Release')
            if request.full_url == self.release_url:
                self.assertEqual(headers['accept'], 'application/vnd.github+json')
                other = self.asset | {'name': self.pin['filename'] + '.bak', 'url': self.asset['url'] + '0'}
                return http_response(request, json.dumps({'assets': [other, self.asset]}).encode())
            self.assertEqual(request.full_url, self.asset['url'])
            self.assertEqual(headers['accept'], 'application/octet-stream')
            return http_response(request, b'', 302, location=storage)

        with patch.object(urllib.request.HTTPSHandler, 'https_open', side_effect=open_https) as open_mock:
            toolchain.fetch_toolchain_from_github(self.destination, self.pin, 'test-token')
        self.assertEqual([call.args[0].full_url for call in open_mock.call_args_list],
                         [self.release_url, self.asset['url'], storage])
        self.assertEqual(self.destination.read_bytes(), self.data)

    def test_rejects_invalid_repository_before_network_access(self):
        with patch.dict(os.environ, {'OHOS_TOOLCHAIN_REPO': 'owner/repo\n'}), \
                patch.object(urllib.request, 'build_opener') as build_opener:
            with self.assertRaisesRegex(ValueError, 'must be owner/repo'):
                toolchain.fetch_toolchain_from_github(self.destination, self.pin, 'test-token')
        build_opener.assert_not_called()

    def test_rejects_wrong_asset_size_oversized_body_and_wrong_checksum(self):
        self.destination.write_bytes(b'previous archive')
        for asset, data, message, requests in (
            (self.asset | {'size': self.pin['bytes'] + 1}, self.data, 'asset size mismatch', 1),
            (self.asset, self.data + b'x', 'Oversized', 2),
            (self.asset, bytes(len(self.data)), 'SHA-256 mismatch', 2),
        ):
            with self.subTest(message=message):
                metadata = io.BytesIO(json.dumps({'assets': [asset]}).encode())
                with patch.object(urllib.request, 'build_opener') as build_opener:
                    open_mock = build_opener.return_value.open
                    open_mock.side_effect = [metadata, io.BytesIO(data)]
                    with self.assertRaisesRegex(ValueError, message):
                        toolchain.fetch_toolchain_from_github(self.destination, self.pin, 'test-token')
                    self.assertEqual(open_mock.call_count, requests)
                self.assertEqual(self.destination.read_bytes(), b'previous archive')

    def test_retries_a_short_transfer_and_a_timeout_with_fresh_requests(self):
        metadata = json.dumps({'assets': [self.asset]}).encode()
        with patch.object(urllib.request, 'build_opener') as build_opener, patch.object(toolchain.time, 'sleep'):
            opener = build_opener.return_value
            opener.open.side_effect = [io.BytesIO(metadata), io.BytesIO(self.data[:-1]),
                                       io.BytesIO(metadata), TimeoutError(),
                                       io.BytesIO(metadata), io.BytesIO(self.data)]
            toolchain.fetch_toolchain_from_github(self.destination, self.pin, 'test-token')
        self.assertEqual(opener.open.call_count, 6)
        self.assertEqual(self.destination.read_bytes(), self.data)

    def test_stops_after_three_failed_attempts(self):
        with patch.object(urllib.request, 'build_opener') as build_opener, patch.object(toolchain.time, 'sleep'):
            opener = build_opener.return_value
            opener.open.side_effect = urllib.error.URLError('unavailable')
            with self.assertRaises(urllib.error.URLError):
                toolchain.fetch_toolchain_from_github(self.destination, self.pin, 'test-token')
        self.assertEqual(opener.open.call_count, 3)
        self.assertFalse(self.destination.exists())


class InstallToolchainTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.cache = self.root / 'cache.enc'
        self.destination = self.root / 'SDK'
        self.pin = toolchain.toolchain_pin()
        self.enterContext(patch.object(toolchain, 'toolchain_pin', return_value=self.pin))
        self.sftp = self.enterContext(patch.object(toolchain, 'fetch_toolchain', side_effect=self.write_archive))
        self.github = self.enterContext(patch.object(toolchain, 'fetch_toolchain_from_github', side_effect=self.write_archive))
        self.crypt = self.enterContext(patch.object(toolchain, 'crypt_archive'))
        self.print = self.enterContext(patch.object(toolchain, 'print', create=True))

    def write_archive(self, archive, *_):
        with tarfile.open(archive, 'w:gz') as package:
            for name in ('tools/hvigor/bin/hvigorw', 'sdk/default/openharmony/native/llvm/bin/clang'):
                package.addfile(tarfile.TarInfo(name))
            content = json.dumps({'apiVersion': self.pin['apiVersion'], 'version': self.pin['sdkVersion'][1:]}).encode()
            metadata = tarfile.TarInfo('sdk/default/openharmony/native/oh-uni-package.json')
            metadata.size = len(content)
            package.addfile(metadata, io.BytesIO(content))

    def test_unset_token_uses_sftp(self):
        with patch.dict(os.environ, {}, clear=True):
            toolchain.install_toolchain(self.cache, self.destination, 'host', 'user')
        self.github.assert_not_called()
        self.assertEqual(self.sftp.call_args.args[1:], ('host', 'user'))
        self.assertTrue((self.destination / 'tools/hvigor/bin/hvigorw').is_file())

    def test_http_error_falls_back_to_sftp(self):
        self.github.side_effect = urllib.error.HTTPError(GITHUB_API, 404, 'test', {}, None)
        with patch.dict(os.environ, {'OHOS_TOOLCHAIN_GITHUB_TOKEN': 'test-token'}, clear=True):
            toolchain.install_toolchain(self.cache, self.destination, 'host', 'user')
        self.assertEqual(self.sftp.call_args.args[1:], ('host', 'user'))
        self.assertIn('HTTP 404', self.print.call_args_list[0].args[0])
        self.assertIn('Falling back to Aliyun SFTP', self.print.call_args_list[0].args[0])

    def test_network_error_without_ssh_fails_cleanly(self):
        self.github.side_effect = urllib.error.URLError('private redirect URL')
        with patch.dict(os.environ, {'OHOS_TOOLCHAIN_GITHUB_TOKEN': 'test-token'}, clear=True):
            with self.assertRaisesRegex(RuntimeError, 'network error.*Configure release SSH host and user'):
                toolchain.install_toolchain(self.cache, self.destination, None, None)
        self.sftp.assert_not_called()
        self.assertFalse(self.destination.exists())

    def test_integrity_error_does_not_fall_back(self):
        self.github.side_effect = ValueError('HarmonyOS toolchain archive SHA-256 mismatch')
        with patch.dict(os.environ, {'OHOS_TOOLCHAIN_GITHUB_TOKEN': 'test-token'}, clear=True):
            with self.assertRaisesRegex(ValueError, 'SHA-256 mismatch'):
                toolchain.install_toolchain(self.cache, self.destination, 'host', 'user')
        self.sftp.assert_not_called()

    def test_github_works_without_ssh_and_skips_encrypted_cache(self):
        self.cache.write_bytes(b'existing encrypted cache')
        with patch.dict(os.environ, {'OHOS_TOOLCHAIN_GITHUB_TOKEN': 'test-token'}, clear=True):
            toolchain.install_toolchain(self.cache, self.destination, None, None)
        self.assertEqual(self.github.call_args.args[1:], (self.pin, 'test-token'))
        self.sftp.assert_not_called()
        self.crypt.assert_not_called()
        self.assertRegex(self.print.call_args_list[0].args[0],
                         r'^Fetched HarmonyOS toolchain from private GitHub release in \d+\.\d+s$')

    def test_github_download_is_cached_when_ssh_key_is_available(self):
        env = {'OHOS_TOOLCHAIN_GITHUB_TOKEN': 'test-token', 'RELEASE_SSH_PRIVATE_KEY': 'test-key'}
        with patch.dict(os.environ, env, clear=True):
            toolchain.install_toolchain(self.cache, self.destination, 'host', 'user')
        self.sftp.assert_not_called()
        self.crypt.assert_called_once_with(self.github.call_args.args[0], self.cache, self.pin, encrypt=True)
