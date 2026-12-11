# /// script
# requires-python = ">=3.11"
# dependencies = ["paramiko>=3.5,<5"]
# ///
"""Resumable release workflow. No credentials are written to plans or reports."""
import argparse
import base64
import contextlib
import getpass
import hashlib
import http.client
import io
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import threading
import tarfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
import zipfile
from pathlib import Path


GITEE_ATTACHMENT_LIMIT = 100_000_000
GITEE_REPOSITORY_ATTACHMENT_LIMIT = 1_000_000_000
RELEASE_INDEX_FILES = ('SHA256SUMS.txt', 'build-info.json', 'updater.json')
MIRROR_FILES = {'website/releases.json', 'website/updater.json'}
WEBSITE_RANGE_BYTES = 2 * 1024 * 1024
WEBSITE_DOWNLOAD_ATTEMPTS = 4
WEBSITE_TRANSFER_ERRORS = (OSError, http.client.HTTPException)
SFTP_PART_BYTES = 8 * 1024 * 1024
SFTP_WORKERS = 8
SFTP_ATTEMPTS = 4
SFTP_IDLE_TIMEOUT = 35
SFTP_PART_TIMEOUT = 150


def require(value, message):
    if not value:
        raise ValueError(message)


def release_description(plan, existing, document_note):
    notes = plan['notes']
    if not plan.get('appendChangelog'):
        return notes + document_note
    title, _, changes = notes.partition('\n')
    marker = f'<!-- BiliMusic changelog: {plan["version"]} {plan["revision"]} -->'
    existing = existing or ''
    if marker in existing.splitlines():
        return existing
    _, _, rest = existing.partition('\n')
    if existing.split('\n', 1)[0] == title:
        existing = rest
    sections = (title, marker + '\n' + changes.strip() + document_note, existing.strip())
    return '\n\n'.join(section for section in sections if section) + '\n'


def release_content_type(name):
    return {'.apk': 'application/vnd.android.package-archive', '.zip': 'application/zip', '.json': 'application/json', '.txt': 'text/plain', '.md': 'text/markdown'}.get(Path(name).suffix.lower(), 'application/octet-stream')


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def save_json(path, value):
    path = Path(path)
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')
    temporary.replace(path)


@contextlib.contextmanager
def timed_stage(name):
    started = time.monotonic()
    status = 'failed'
    try:
        yield
        status = 'complete'
    finally:
        print(json.dumps({'timing': name, 'status': status, 'seconds': round(time.monotonic() - started, 1)}), flush=True)


@contextlib.contextmanager
def publication_lock(site, plan_digest, work, *, reserve=True):
    import fcntl
    owner = Path(site) / '.release-workflow-owner.json'
    with (Path(site) / '.release-workflow.lock').open('a') as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise RuntimeError('Another release phase is running; retry after it finishes') from None
        previous = json.loads(owner.read_text()) if owner.exists() else None
        require(not previous or previous.get('complete') or previous['planDigest'] == plan_digest, 'Another release plan is unfinished; resume that plan before starting a different release')
        if reserve:
            save_json(owner, {'planDigest': plan_digest, 'work': str(work), 'complete': False})
        yield owner


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, newurl):
        return None  # Never forward API authorization to an asset CDN.


WEBSITE_OPENER = urllib.request.build_opener(NoRedirect)


API_CREDENTIAL = re.compile(r'''
    \b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|private-token)["']?\s*[:=][^\r\n]*
    | \b(?:bearer|basic)\s+[a-z0-9._~+/-]+=*
    | \b(?:[\w-]*token|api[_-]?key|client[_-]?secret|password)["']?\s*[:=]\s*["']?[^"'\s,;&]+
    | \b(?:github_pat_|gh[pousr]_)[a-z0-9_]+
    | \beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+
    | \b[a-f0-9]{32,}\b
    | \b(?=[a-z0-9_~+/-]*[0-9])[a-z0-9_~+/-]{24,}\b=*
''', re.IGNORECASE | re.VERBOSE)


def api_error_detail(error, tokens):
    try:
        with error:
            body = json.loads(error.read(4096))
    except (OSError, http.client.HTTPException, ValueError, RecursionError):
        return ''
    if not isinstance(body, dict):
        return ''
    messages = [body.get('message')]
    errors = body.get('errors')
    if isinstance(errors, list) and errors and isinstance(errors[0], dict):
        for field in ('message', 'code'):
            detail = errors[0].get(field)
            if isinstance(detail, str) and detail.strip():
                messages.append(detail)
                break

    sanitized = []
    for message in messages:
        if not isinstance(message, str):
            continue
        for token in tokens:
            if token:
                message = message.replace(token, '[redacted]')
        message = API_CREDENTIAL.sub('[redacted]', message)
        message = ' '.join(''.join(char if char.isprintable() else ' ' for char in message).split())
        if message:
            sanitized.append(message)
    return ' | '.join(sanitized)[:200].rstrip()


class ApiError(RuntimeError):
    def __init__(self, channel, method, path, status, detail=''):
        self.status = status
        message = f'{channel} {method} {path}: HTTP {status}'
        super().__init__(f'{message} ({detail})' if detail else message)


class GiteeUploadRejected(RuntimeError):
    pass


def push_gitee_source(repository, source, login, token, checkout):
    require(re.fullmatch(r'[\w.-]+/[\w.-]+', repository) and re.fullmatch(r'[0-9a-f]{40}', source),
            'Invalid Gitee repository or source')
    remote = f'https://gitee.com/{repository}.git'
    with tempfile.TemporaryDirectory(prefix='bilimusic-gitee-') as directory:
        askpass = Path(directory) / 'askpass'
        askpass.write_text(
            '#!/bin/sh\ncase "$1" in\n'
            '  "Username for "*) printf "%s\\n" "$BILIMUSIC_GITEE_LOGIN" ;;\n'
            '  "Password for "*) printf "%s\\n" "$BILIMUSIC_GITEE_PASSWORD" ;;\n'
            '  *) exit 1 ;;\nesac\n'
        )
        askpass.chmod(0o700)
        env = {key: value for key, value in os.environ.items()
               if not key.startswith('GIT_TRACE') and key not in ('GIT_CURL_VERBOSE', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT')}
        env.update(GIT_ASKPASS=str(askpass), GIT_TERMINAL_PROMPT='0', LC_ALL='C',
                   BILIMUSIC_GITEE_LOGIN=login, BILIMUSIC_GITEE_PASSWORD=token)

        def git(*args, allow_failure=False):
            result = subprocess.run(
                ['git', '-c', 'credential.helper=', '-c', 'http.followRedirects=false',
                 '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=BiliMusic Release',
                 '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com', *args],
                cwd=directory, env=env, text=True, capture_output=True, timeout=300,
            )
            require(allow_failure or result.returncode == 0, f'Gitee source synchronization failed at git {args[0]}')
            return result

        git('init', '--quiet')
        git('fetch', '--no-tags', str(checkout), source)
        git('update-ref', 'refs/heads/release-source', source)
        for attempt in range(3):
            git('fetch', '--no-tags', remote, '+refs/heads/main:refs/remotes/gitee/main')
            main = 'refs/remotes/gitee/main'
            if git('merge-base', '--is-ancestor', source, main, allow_failure=True).returncode == 0:
                return
            tip = source
            if git('merge-base', '--is-ancestor', main, source, allow_failure=True).returncode != 0:
                git('merge-base', source, main)
                history = git('rev-list', '--parents', f'{source}..{main}').stdout.splitlines()
                for line in history:
                    commit, *parents = line.split()
                    require(1 <= len(parents) <= 2, 'Gitee main has unexpected commit ancestry')
                    if len(parents) == 2:
                        # A previous synchronization merged a GitHub source that is now in this source's history.
                        require(git('merge-base', '--is-ancestor', parents[1], source, allow_failure=True).returncode == 0,
                                'Gitee main has divergent merge commits')
                    paths = set(git('diff', '--name-only', '-z', parents[-1], commit).stdout.split('\0')) - {''}
                    require(paths <= MIRROR_FILES, 'Gitee main has commits outside the release manifests')
                git('checkout', '--detach', main)
                merged = git('merge', '--no-commit', '--no-ff', source, allow_failure=True)
                conflicts = set(git('diff', '--name-only', '--diff-filter=U', '-z').stdout.split('\0')) - {''}
                require(merged.returncode == 0 or (conflicts and conflicts <= MIRROR_FILES),
                        'Cannot merge the release source into Gitee main')
                # Leave Gitee's live manifests at its current baseline until publication activates the new ones.
                mirrors = git('ls-files', '-z', '--', *sorted(MIRROR_FILES)).stdout.rstrip('\0').split('\0')
                if mirrors != ['']:
                    git('restore', '--source=HEAD', '--staged', '--worktree', '--', *mirrors)
                git('commit', '--no-gpg-sign', '-m', 'Sync BiliMusic source for release [skip ci]')
                tip = git('rev-parse', 'HEAD').stdout.strip()
            result = git('push', remote, f'{tip}:refs/heads/main', allow_failure=True)
            if result.returncode == 0:
                return
            if attempt == 2:
                raise RuntimeError('Gitee main push failed. Check repository write access and branch rules.')


def public_download(url, expected=None, destination=None):
    require(url.startswith('https://'), 'Downloads must use HTTPS')
    for attempt in range(3):
        try:
            hasher, size = hashlib.sha256(), 0
            deadline = time.monotonic() + 180
            request = urllib.request.Request(url, headers={'User-Agent': 'BiliMusic-release-verification'})
            with urllib.request.urlopen(request, timeout=120) as response:
                require(response.url.startswith('https://'), 'Unsafe download redirect')
                temporary = Path(str(destination) + '.download-tmp') if destination else None
                output = temporary.open('wb') if temporary else None
                try:
                    while chunk := response.read(128 * 1024):
                        require(time.monotonic() < deadline, 'Download exceeded time limit')
                        size += len(chunk)
                        require(size <= (expected['size'] if expected else 64 * 1024 * 1024), 'Unexpected download size')
                        hasher.update(chunk)
                        if output:
                            output.write(chunk)
                finally:
                    if output:
                        output.close()
            result = {'url': url, 'size': size, 'sha256': hasher.hexdigest()}
            if expected:
                require(size == expected['size'] and (not expected.get('sha256') or result['sha256'] == expected['sha256']), 'Download SHA-256 mismatch')
            if destination:
                temporary.replace(destination)
            return result
        except Exception:
            if destination:
                Path(str(destination) + '.download-tmp').unlink(missing_ok=True)
            if attempt == 2:
                safe_url = urllib.parse.urlsplit(url)._replace(query='', fragment='').geturl()
                raise RuntimeError('Could not verify public download: ' + safe_url) from None
            time.sleep(2)


def stage_website_apks(site, work, manifest):
    directory = Path(site) / 'apk-downloads'
    packages = {p['file']: p for p in manifest.get('platforms', [])
                if p.get('status') == 'available' and re.fullmatch(r'[a-zA-Z0-9_.-]+\.apk', p.get('file', ''))
                and any(c.get('id') == 'gitee' and c.get('url') for c in p.get('channels', []))}

    def matches(path, package):
        if not path.is_file() or path.stat().st_size != package['size']:
            return False
        with path.open('rb') as file:
            return hashlib.file_digest(file, 'sha256').hexdigest() == package['sha256']

    for name, package in packages.items():
        destination = directory / name
        if matches(destination, package):
            os.chmod(destination, 0o644)
            continue
        source = Path(work) / 'assets' / name
        require(matches(source, package), 'Website APK missing or changed: ' + name)
        directory.mkdir(exist_ok=True)
        temporary = directory / (name + '.tmp')
        temporary.unlink(missing_ok=True)
        os.link(source, temporary)
        os.chmod(temporary, 0o644)
        temporary.replace(destination)


def deploy_site(site, work, candidate, previous, run, get):
    """Replace only the manifest, preserving the site and PostgreSQL counters."""
    path, backup = Path(site) / 'releases.json', Path(work) / 'previous-live-releases.json'
    current = json.loads(path.read_text())
    require(current in (previous, candidate), 'Live website changed concurrently; refusing deployment')
    stage_website_apks(site, work, candidate)
    before = get('/api/v1/download-stats')['total']
    if not backup.exists():
        require(current == previous, 'Missing rollback manifest for already-active candidate')
        shutil.copy2(path, backup)
    def healthy():
        require(get('/api/v1/releases') == candidate, 'Website manifest mismatch')
        require(get('/api/v1/health')['status'] == 'ok', 'Website health check failed')
        require(get('/api/v1/download-stats')['total'] >= before, 'Download counters changed unexpectedly')
    if current == candidate:
        healthy()
        return {'version': candidate['version'], 'downloadCountPreserved': True, 'resumed': True}
    try:
        temporary = path.with_suffix('.json.publish-tmp')
        save_json(temporary, candidate)
        temporary.replace(path)
        run(['docker', 'restart', 'bilimusic-site'])
        for attempt in range(15):
            try:
                healthy()
                return {'version': candidate['version'], 'downloadCountPreserved': True, 'resumed': False}
            except Exception:
                if attempt == 14:
                    raise
                time.sleep(1)
    except Exception:
        shutil.copy2(backup, path)
        run(['docker', 'restart', 'bilimusic-site'])
        raise RuntimeError('Website validation failed; previous manifest restored') from None


def release_downloads(plan):
    """Include distinct installer URLs and desktop updater archives."""
    changed = set(plan.get('changedPlatforms', ()))
    result = {}
    for package in plan['manifest']['platforms']:
        for channel in package['channels']:
            url = channel['url']
            entry = result.get(url)
            if entry:
                require(all(entry['platform'][key] == package[key] for key in ('file', 'size', 'sha256')),
                        'Conflicting checksums for a shared installer')
            result[url] = {'platform': package, 'channel': channel,
                           'changed': package['id'] in changed or bool(entry and entry['changed'])}
    for key, package in (plan.get('updater') or {}).get('platforms', {}).items():
        name = Path(urllib.parse.urlsplit(package['url']).path).name
        require(package['url'] == release_url(plan, 'gitee', name), 'Unexpected updater download URL')
        entry = {'id': key, 'file': name, **package}
        for channel in ('github', 'gitee'):
            url = release_url(plan, channel, name)
            if url in result:
                require(all(result[url]['platform'][field] == entry[field] for field in ('size', 'sha256')),
                        'Installer and updater checksums differ')
                continue
            result[url] = {'platform': entry, 'channel': {'id': channel, 'url': url},
                           'changed': package != (plan.get('previousUpdater') or {}).get('platforms', {}).get(key)}
    return result


def release_url(plan, channel, name, version=None):
    host = 'https://github.com/' if channel == 'github' else 'https://gitee.com/'
    tag = 'v' + version if version else plan['tag']
    return host + plan['repos'][channel] + '/releases/download/' + tag + '/' + urllib.parse.quote(name)


def attachment_path(url):
    return urllib.parse.unquote(urllib.parse.urlsplit(url).path)


def updater_attachment_paths(feed):
    paths = {attachment_path(entry['url']) for entry in feed['platforms'].values()}
    paths.discard('')
    return paths | {path + '.sig' for path in paths}


def website_downloads(plan):
    return {'https://' + plan['siteHost'] + '/downloads/apk/' + p['file']: p
            for p in plan['manifest']['platforms'] if p.get('status') == 'available'
            and re.fullmatch(r'[\w.-]+\.apk', p['file'])
            and any(c['id'] == 'gitee' for c in p['channels'])}


def website_response(url, start, end):
    request = urllib.request.Request(url, headers={
        'User-Agent': 'BiliMusic-release-verification', 'Accept-Encoding': 'identity',
        'Range': f'bytes={start}-{end}',
    })
    return WEBSITE_OPENER.open(request, timeout=30)


def check_website_response(response, url, start, end, size):
    require(response.url == url and response.headers.get('Content-Encoding', 'identity') == 'identity',
            'Unexpected website APK URL or content encoding')
    width = end - start + 1
    if response.status == 206:
        require(response.headers.get('Content-Range') == f'bytes {start}-{end}/{size}',
                'Website APK Content-Range mismatch')
    else:
        require(response.status == 200 and response.headers.get('Content-Range') is None,
                'Unexpected website APK HTTP response')
        width = size
    length = response.headers.get('Content-Length')
    require(length is None or length == str(width), 'Website APK Content-Length mismatch')


def retry_website_transfer(attempt, error):
    if isinstance(error, urllib.error.HTTPError) and error.code not in (408, 429, 500, 502, 503, 504):
        raise RuntimeError(f'Website APK HTTP {error.code}') from None
    if attempt == WEBSITE_DOWNLOAD_ATTEMPTS - 1:
        raise RuntimeError('Website APK transfer retries exhausted') from None
    time.sleep(2 ** attempt)


def stream_website_apk(url, size, first_response):
    hasher, offset = hashlib.sha256(), 0
    for attempt in range(WEBSITE_DOWNLOAD_ATTEMPTS):
        try:
            with (first_response if attempt == 0 else website_response(url, offset, size - 1)) as response:
                check_website_response(response, url, offset, size - 1, size)
                if response.status == 200:
                    hasher, offset = hashlib.sha256(), 0
                deadline = time.monotonic() + 240
                while chunk := response.read1(min(128 * 1024, size - offset + 1)):
                    if time.monotonic() > deadline:
                        raise TimeoutError()
                    offset += len(chunk)
                    require(offset <= size, 'Website APK size mismatch')
                    hasher.update(chunk)
                if offset == size:
                    return hasher.hexdigest()
                raise http.client.IncompleteRead(b'')
        except WEBSITE_TRANSFER_ERRORS as error:
            retry_website_transfer(attempt, error)


def website_range(url, start, end, size, *, allow_stream=False):
    for attempt in range(WEBSITE_DOWNLOAD_ATTEMPTS):
        try:
            with website_response(url, start, end) as response:
                check_website_response(response, url, start, end, size)
                if response.status == 200 and allow_stream:
                    return stream_website_apk(url, size, response)
                require(response.status == 206, 'Website APK server stopped honoring Range')
                width = end - start + 1
                deadline = time.monotonic() + 90
                data = bytearray()
                while chunk := response.read1(min(128 * 1024, width - len(data) + 1)):
                    if time.monotonic() > deadline:
                        raise TimeoutError()
                    data.extend(chunk)
                    require(len(data) <= width, 'Website APK range size mismatch')
                if len(data) != width:
                    raise http.client.IncompleteRead(b'')
                return data
        except WEBSITE_TRANSFER_ERRORS as error:
            retry_website_transfer(attempt, error)


def download_website_apk(url, package):
    size = package['size']
    require(url.startswith('https://') and type(size) is int and size > 0, 'Invalid website APK URL or size')
    first = website_range(url, 0, min(size, WEBSITE_RANGE_BYTES) - 1, size, allow_stream=True)
    if isinstance(first, str):
        sha256 = first
    else:
        hasher = hashlib.sha256(first)
        with ThreadPoolExecutor(max_workers=6) as pool:
            offsets = range(WEBSITE_RANGE_BYTES, size, WEBSITE_RANGE_BYTES)
            for chunk in pool.map(lambda start: website_range(url, start, min(start + WEBSITE_RANGE_BYTES, size) - 1, size), offsets):
                hasher.update(chunk)
        sha256 = hasher.hexdigest()
    require(sha256 == package['sha256'], 'Website APK SHA-256 mismatch: ' + package['file'])
    return {'url': url, 'size': size, 'sha256': sha256, 'verification': 'full-download'}


def verify_website_downloads(plan, **policy):
    changed = set(plan['changedPlatforms'])
    changed_files = {p['file'] for p in plan['manifest']['platforms'] if p['id'] in changed}
    def check(item):
        url, package = item
        full = policy.get('full_audit') or policy.get('verify_all_unchanged') or package['file'] in changed_files
        if full:
            return download_website_apk(url, package)
        request = urllib.request.Request(url, method='HEAD', headers={'User-Agent': 'BiliMusic-release-verification'})
        try:
            with urllib.request.urlopen(request, timeout=20) as response:
                require(response.url == url and response.status == 200
                        and response.headers.get('Content-Length') == str(package['size'])
                        and response.headers.get('ETag') == '"' + package['sha256'] + '"', 'Website APK metadata mismatch')
        except (OSError, ValueError):
            raise RuntimeError('Website APK HEAD failed: ' + package['file']) from None
        return {'url': url, 'size': package['size'], 'sha256': package['sha256'], 'verification': 'historical-public-head'}
    with ThreadPoolExecutor(max_workers=4) as pool:
        return list(pool.map(check, website_downloads(plan).items()))


def download_method(entry, *, full_audit=False, verify_all_unchanged=False, strict_github=False):
    github = entry['channel']['id'] == 'github'
    if full_audit or (github and strict_github) or (not entry['changed'] and verify_all_unchanged):
        return 'full-download'
    if github:
        return 'github-digest-and-public-headers'
    return 'full-download' if entry['changed'] else 'historical-public-head'


def cached_downloads_valid(plan, proof, upload_report, full_audit=False, **policy):
    modern = 'changedPlatforms' in plan
    expected = release_downloads(plan) if modern else {
        c['url']: {'platform': p, 'channel': c} for p in plan['manifest']['platforms'] for c in p['channels']}
    results = proof.get('results', [])
    if proof.get('planDigest') != fingerprint(plan) or len(results) != len(expected) or {r.get('url') for r in results} != set(expected):
        return False
    for result in results:
        entry = expected[result['url']]
        package, channel = entry['platform'], entry['channel']
        if (result.get('size'), result.get('sha256')) != (package['size'], package['sha256']):
            return False
        method = result.get('verification', 'full-download')
        if modern:
            required = download_method(entry, full_audit=full_audit, **policy)
            # Lightweight checks are cheap and are repeated on resume.
            if method != 'full-download' or required != 'full-download' or channel['id'] == 'github':
                return False
        elif method == 'uploaded-hash-and-public-headers':
            receipt = upload_report.get('verifiedAssets', {}).get(channel['id'] + ':' + package['file'])
            if full_audit or not receipt or result.get('uploadProof') != receipt:
                return False
        elif method != 'full-download':
            return False
    return True


class Publisher:
    def __init__(self, plan, secrets, work):
        self.plan, self.secrets, self.work = plan, secrets, Path(work)
        self.report_lock = threading.RLock()
        self.work.mkdir(parents=True, exist_ok=True)
        self.opener = urllib.request.build_opener(NoRedirect)
        self.report = json.loads((self.work / 'report.json').read_text()) if (self.work / 'report.json').exists() else {}
        require(not self.report or self.report['planDigest'] == fingerprint(plan), 'A different release plan already owns this staging directory')
        self.report.pop('complete', None)
        self.report.update(version=plan['version'], source=plan['source'], revision=plan['revision'], planDigest=fingerprint(plan))

    def record(self, stage, result, **details):
        with self.report_lock:
            self.report[stage] = result
            save_json(self.work / 'report.json', self.report)
        print(json.dumps({'stage': stage, 'status': 'verified', **details}, ensure_ascii=False), flush=True)

    def base(self, channel):
        host = 'https://api.github.com/repos/' if channel == 'github' else 'https://gitee.com/api/v5/repos/'
        return host + self.plan['repos'][channel]

    def api(self, channel, path, method='GET', payload=None, binary=None, multipart=None):
        url = path if path.startswith('https://') else self.base(channel) + path
        allowed = ('https://api.github.com/', 'https://uploads.github.com/') if channel == 'github' else ('https://gitee.com/api/v5/',)
        require(url.startswith(allowed), 'Unexpected authenticated API host')
        headers = {'Authorization': 'Bearer ' + self.secrets[channel], 'User-Agent': 'BiliMusic-release-workflow', 'Accept': 'application/json'}
        body = None
        if payload is not None:
            if channel == 'gitee' and method in ('POST', 'PUT', 'PATCH'):
                body = urllib.parse.urlencode(payload).encode()
                headers['Content-Type'] = 'application/x-www-form-urlencoded'
            else:
                body = json.dumps(payload).encode()
                headers['Content-Type'] = 'application/json'
        if binary is not None:
            body, headers['Content-Type'] = binary, release_content_type(urllib.parse.parse_qs(urllib.parse.urlsplit(url).query).get('name', [''])[0])
        if multipart:
            name, data = multipart
            boundary = 'BiliMusic' + uuid.uuid4().hex
            body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\nContent-Type: {release_content_type(name)}\r\n\r\n'.encode() + data + f'\r\n--{boundary}--\r\n'.encode())
            headers['Content-Type'] = 'multipart/form-data; boundary=' + boundary
        if body is not None:
            headers['Content-Length'] = str(len(body))
        try:
            upload_timeout = max(180, min(900, 60 + len(body or b'') / (128 * 1024)))
            with self.opener.open(urllib.request.Request(url, data=body, headers=headers, method=method), timeout=upload_timeout) as response:
                raw = response.read()
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as error:
            detail = api_error_detail(error, self.secrets.values())
            raise ApiError(channel, method, urllib.parse.urlparse(url).path, error.code, detail) from None

    def release(self, channel):
        try:
            release = self.api(channel, '/releases/tags/' + self.plan['tag'])
            if release is None:
                raise ApiError(channel, 'GET', '/releases/tags/' + self.plan['tag'], 404)
        except ApiError as error:
            if error.status != 404:
                raise
            require('previousUpdater' not in self.plan, 'Platform patches require an existing published release')
            # New versions start as public prereleases so package URLs can be
            # verified before promotion and before the website is switched.
            self.api(channel, '/commits/' + self.plan['source'])
            try:
                tag = self.api(channel, '/commits/' + self.plan['tag'])
                if tag is None:
                    raise ApiError(channel, 'GET', '/commits/' + self.plan['tag'], 404)
                require(tag['sha'] == self.plan['source'], 'Existing tag points at a different source')
            except ApiError as tag_error:
                if tag_error.status != 404 and not (channel == 'github' and tag_error.status == 422):
                    raise
            release = self.api(channel, '/releases', 'POST', {
                'tag_name': self.plan['tag'], 'target_commitish': self.plan['source'],
                'name': 'BiliMusic ' + self.plan['version'], 'body': '安装包正在验证，完成后正式开放下载。',
                'prerelease': True if channel == 'github' else 'true',
            })
        require(not release.get('draft') and release['tag_name'] == self.plan['tag'], 'Expected a public release for this version')
        if release.get('prerelease'):
            require(self.api(channel, '/commits/' + self.plan['tag'])['sha'] == self.plan['source'], 'Prerelease source mismatch')
        return release

    def ensure_gitee_source(self, checkout):
        source = self.plan['source']
        path = '/commits/' + source
        try:
            commit = self.api('gitee', path)
        except ApiError as error:
            if error.status != 404:
                raise
        else:
            require(commit and commit.get('sha') == source, 'Gitee source commit mismatch')
            return
        account = self.api('gitee', 'https://gitee.com/api/v5/user')
        require(account and account.get('login'), 'Cannot identify the Gitee release account')
        push_gitee_source(self.plan['repos']['gitee'], source, account['login'], self.secrets['gitee'], checkout)
        for attempt in range(6):
            try:
                commit = self.api('gitee', path)
            except ApiError as error:
                if error.status != 404 or attempt == 5:
                    raise
                time.sleep(2 ** attempt)
                continue
            require(commit and commit.get('sha') == source, 'Gitee source commit mismatch after synchronization')
            return

    def list_assets(self, channel, release):
        if channel == 'github':
            assets = []
            for page in range(1, 101):
                suffix = '' if page == 1 else f'&page={page}'
                rows = self.api(channel, f'/releases/{release["id"]}/assets?per_page=100' + suffix)
                assets.extend(rows)
                if len(rows) < 100:
                    return assets
            raise ValueError('GitHub release attachment inventory is too large')
        return list(self.gitee_pages(f'/releases/{release["id"]}/attach_files'))

    def gitee_pages(self, path):
        seen = set()
        page = 1
        while True:
            rows = self.api('gitee', f'{path}?per_page=100&page={page}')
            require(isinstance(rows, list), 'Invalid Gitee attachment inventory: ' + path)
            for row in rows:
                require(row['id'] not in seen, 'Gitee inventory pagination repeated an entry: ' + path)
                seen.add(row['id'])
                yield row
            if len(rows) < 100:
                return
            page += 1

    def gitee_assets(self, documents):
        return [asset for asset in self.plan['assets']
                if asset['binary'] or not documents or asset['name'] in RELEASE_INDEX_FILES] + ([documents] if documents else [])

    def gitee_capacity(self, assets):
        inventory = [(release, self.list_assets('gitee', release)) for release in self.gitee_pages('/releases')]
        used = sum(existing['size'] for _, attachments in inventory for existing in attachments)
        current = {existing['name']: existing['size'] for release, attachments in inventory
                   if release['tag_name'] == self.plan['tag'] for existing in attachments}
        # A metadata replacement removes its verified original before reupload.
        # Same-sized binary names need no additional space; staging verifies the hash.
        additional = sum(max(0, asset['size'] - current.get(asset['name'], 0)) for asset in assets)
        projected = used + additional
        return {'releaseAttachmentBytes': used, 'additionalBytes': additional,
                'projectedBytes': projected, 'limitBytes': GITEE_REPOSITORY_ATTACHMENT_LIMIT,
                'attachmentCount': len(assets), 'inventory': 'release-attachments',
                'fitsVisibleInventory': projected <= GITEE_REPOSITORY_ATTACHMENT_LIMIT}, inventory

    def gitee_prune_manifests(self, *, on_server):
        site = Path(self.plan['siteRoot'])
        for name, endpoint, keys in (
            ('releases.json', '/api/v1/releases', ('previous', 'manifest')),
            ('updater.json', '/api/updater', ('previousUpdater', 'updater')),
        ):
            optional = name == 'updater.json'
            manifests = [self.plan[key] for key in keys if self.plan.get(key) is not None]
            if on_server:
                try:
                    installed = json.loads((site / name).read_text())
                except FileNotFoundError:
                    require(optional and 'previousUpdater' not in self.plan, 'Live website ' + name + ' is missing')
                else:
                    require(installed in manifests or (optional and 'previousUpdater' not in self.plan),
                            'Live website ' + name + ' changed since planning')
                    manifests.append(installed)
            else:
                url = 'https://' + self.plan['siteHost'] + endpoint
                manifests.extend(self.public_prune_manifest(url, optional))
            for channel in ('gitee', 'github'):
                if channel == 'github' and not on_server:
                    url = 'https://raw.githubusercontent.com/' + self.plan['repos'][channel] + '/main/website/' + name
                    manifests.extend(self.public_prune_manifest(url, optional))
                    continue
                try:
                    value = self.api(channel, '/contents/website/' + name + '?ref=main')
                except ApiError as error:
                    if not (optional and error.status == 404):
                        raise
                else:
                    manifests.append(json.loads(base64.b64decode(value['content'])))
            yield manifests

    def public_prune_manifest(self, url, optional):
        request = urllib.request.Request(url, headers={'Cache-Control': 'no-cache', 'User-Agent': 'BiliMusic-release-workflow'})
        try:
            with self.opener.open(request, timeout=20) as response:
                return [] if optional and response.status == 204 else [json.load(response)]
        except urllib.error.HTTPError as error:
            require(optional and error.code == 404, 'Cannot read live release manifest: ' + url)
            return []

    def gitee_prune_candidates(self, inventory, *, on_server):
        downloads, updaters = self.gitee_prune_manifests(on_server=on_server)
        protected_tags = {self.plan['tag']}
        for manifest in (*downloads, *updaters):
            version = manifest['version']
            require(isinstance(version, str) and version, 'Invalid release manifest version')
            protected_tags.update((version, 'v' + version))
        protected_paths = {attachment_path(channel['url']) for manifest in downloads
                           for package in manifest['platforms'] for channel in package.get('channels', [])}
        for updater in updaters:
            protected_paths.update(updater_attachment_paths(updater))
        protected_paths.discard('')
        protected_names = {path.rsplit('/', 1)[-1] for path in protected_paths}
        protected_names.update(package['file'] for manifest in downloads
                               for package in manifest['platforms'] if package.get('file'))
        protected_names = {urllib.parse.unquote(name) for name in protected_names}
        old = [(release, attachments) for release, attachments in inventory if release['tag_name'] not in protected_tags]
        if all(release.get('created_at') for release, _ in old):
            old.sort(key=lambda row: (datetime.fromisoformat(row[0]['created_at']).timestamp(), row[0]['id']))
        else:
            old.sort(key=lambda row: row[0]['id'])
        for release, attachments in old:
            eligible = [asset for asset in sorted(attachments, key=lambda asset: asset['id'])
                        if asset['size'] > 0 and urllib.parse.unquote(asset['name']) not in protected_names
                        and not any(attachment_path(asset[key]) in protected_paths
                                    for key in ('browser_download_url', 'download_url', 'url') if asset.get(key))]
            if eligible:
                yield release, eligible

    def prune_gitee_for_capacity(self, groups):
        for release, assets in groups:
            deleted, freed = [], 0
            try:
                for asset in assets:
                    try:
                        self.delete_asset('gitee', release, asset)
                    except ApiError as error:
                        if error.status != 404:
                            raise
                    else:
                        deleted.append(asset['name'])
                        freed += asset['size']
            finally:
                if deleted:
                    event = {'tag': release['tag_name'], 'deletedFiles': deleted, 'freedBytes': freed}
                    self.record('giteePrePrune', self.report.get('giteePrePrune', []) + [event], **event)

    def check_gitee_capacity(self, documents, *, mode='check'):
        assets = self.gitee_assets(documents)
        for asset in assets:
            require(asset['size'] <= GITEE_ATTACHMENT_LIMIT,
                    f'Gitee attachment exceeds 100 MB: {asset["name"]} ({asset["size"]:,} bytes)')
        result, inventory = self.gitee_capacity(assets)
        needed = result['projectedBytes'] - result['limitBytes']
        if mode in ('preview', 'prune'):
            groups, reclaimable, planned = [], 0, 0
            if needed > 0:
                for release, eligible in self.gitee_prune_candidates(inventory, on_server=mode == 'prune'):
                    reclaimable += sum(asset['size'] for asset in eligible)
                    selected = []
                    for asset in eligible:
                        if planned >= needed:
                            break
                        selected.append(asset)
                        planned += asset['size']
                    if selected:
                        groups.append((release, selected))
            if mode == 'preview':
                result.update(reclaimableBytes=reclaimable,
                              wouldPruneReleases=[release['tag_name'] for release, _ in groups],
                              fitsAfterPruning=needed <= planned)
                needed -= planned
            elif groups:
                self.prune_gitee_for_capacity(groups)
                result, _ = self.gitee_capacity(assets)
                needed = result['projectedBytes'] - result['limitBytes']
        self.record('giteeCapacity', result)
        print(json.dumps({'giteeCapacity': result}), flush=True)
        require(mode == 'before-transfer' or needed <= 0,
                f'Gitee needs {needed:,} more bytes. '
                'Review superseded attachments and preserve files referenced by live manifests, then rerun.')
        return result

    def delete_asset(self, channel, release, asset):
        path = f'/releases/assets/{asset["id"]}' if channel == 'github' else f'/releases/{release["id"]}/attach_files/{asset["id"]}'
        self.api(channel, path, 'DELETE')

    def public_url(self, channel, name, version=None):
        return release_url(self.plan, channel, name, version)

    def github_download_proofs(self, downloads):
        inventories, proofs = {}, {}
        for url, entry in downloads.items():
            if entry['channel']['id'] != 'github':
                continue
            package = entry['platform']
            version = package.get('version', self.plan['version'])
            require(url == self.public_url('github', package['file'], version), 'Unexpected GitHub public URL')
            if version not in inventories:
                release = self.api('github', '/releases/tags/v' + version)
                require(release and release['tag_name'] == 'v' + version and not release.get('draft'),
                        'GitHub release unavailable: ' + version)
                inventories[version] = (release['id'], {a['name']: a for a in self.list_assets('github', release)})
            release_id, assets = inventories[version]
            asset = assets.get(package['file'])
            require(asset and asset.get('state') == 'uploaded' and asset['size'] == package['size']
                    and asset.get('digest') == 'sha256:' + package['sha256'],
                    'GitHub official digest or size mismatch: ' + package['file'])
            proofs[url] = {'channel': 'github', 'name': package['file'], 'size': asset['size'],
                           'sha256': package['sha256'], 'releaseId': release_id, 'assetId': asset['id'],
                           'updatedAt': asset.get('updated_at'), 'method': 'server-sha256'}
        return proofs

    def asset_matches(self, channel, release, existing, asset):
        if existing['size'] != asset['size']:
            return False
        identity = {'channel': channel, 'releaseId': release['id'], 'assetId': existing['id'],
                    'name': existing.get('name', asset['name']), 'size': existing['size'],
                    'updatedAt': existing.get('updated_at')}
        key = channel + ':' + asset['name']
        if channel == 'github' and existing.get('digest'):
            if existing['digest'] != 'sha256:' + asset['sha256'] or existing.get('state') != 'uploaded':
                return False
            method = 'server-sha256'
        else:
            with self.report_lock:
                cached = self.report.get('verifiedAssets', {}).get(key)
            if cached and all(cached.get(k) == v for k, v in identity.items()) and cached.get('sha256') == asset['sha256'] and cached.get('method') == 'downloaded-sha256':
                return True
            result = self.download_attachment(channel, release, existing)
            if result['size'] != asset['size'] or result['sha256'] != asset['sha256']:
                return False
            method = 'downloaded-sha256'
        with self.report_lock:
            self.report.setdefault('verifiedAssets', {})[key] = identity | {'sha256': asset['sha256'], 'method': method}
            save_json(self.work / 'report.json', self.report)
        return True

    def download_attachment(self, channel, release, existing, destination=None):
        # Immutable API IDs avoid cached filename redirects and bypass the
        # server's unreliable connection to the github.com web frontend.
        path = f'/releases/assets/{existing["id"]}' if channel == 'github' else f'/releases/{release["id"]}/attach_files/{existing["id"]}/download'
        url = self.base(channel) + path
        request = urllib.request.Request(url, headers={'Authorization': 'Bearer ' + self.secrets[channel], 'User-Agent': 'BiliMusic-release-workflow', 'Accept': 'application/octet-stream'})
        expected = {'size': existing['size'], 'sha256': (existing.get('digest') or '').removeprefix('sha256:') or None}
        try:
            with self.opener.open(request, timeout=60) as response:
                data = response.read(expected['size'] + 1)
                sha256 = hashlib.sha256(data).hexdigest()
                require(len(data) == expected['size'] and (not expected['sha256'] or sha256 == expected['sha256']), 'Attachment data mismatch')
                if destination:
                    temporary = Path(str(destination) + '.download-tmp')
                    temporary.write_bytes(data)
                    temporary.replace(destination)
                return {'size': len(data), 'sha256': sha256}
        except urllib.error.HTTPError as error:
            if error.code not in (301, 302, 303, 307, 308):
                raise RuntimeError(channel + ' attachment download HTTP ' + str(error.code)) from None
            return public_download(error.headers['Location'], expected, destination)

    def stage_asset(self, channel, release, asset, source_dir=None):
        data = ((source_dir or self.work / 'assets') / asset['name']).read_bytes()
        require(len(data) == asset['size'] and hashlib.sha256(data).hexdigest() == asset['sha256'], 'Staged asset corrupted')
        for attempt in range(3):
            try:
                existing = next((a for a in self.list_assets(channel, release) if a['name'] == asset['name']), None)
                # A cancelled GitHub upload can leave an empty starter entry.
                # Remove only that unusable placeholder in an unpublished release.
                if existing and channel == 'github' and release.get('prerelease') and existing.get('state') == 'starter' and existing['size'] == 0:
                    self.delete_asset(channel, release, existing)
                    existing = None
                if existing and self.asset_matches(channel, release, existing, asset):
                    return
                if existing:
                    require(not asset['binary'], 'Binary name is already used; choose a revision-specific filename')
                    backup = self.work / 'original-assets' / channel
                    backup.mkdir(parents=True, exist_ok=True)
                    proof = json.loads((self.work / 'metadata-backup-proof.json').read_text())
                    require(proof['planDigest'] == fingerprint(self.plan), 'Metadata backup belongs to another plan')
                    original = next((x for x in proof['results'] if x['channel'] == channel and x['name'] == asset['name']), None)
                    require(original and (original['id'] == existing['id'] or existing.get('state') not in ('uploaded', None)), 'Metadata attachment changed concurrently')
                    saved = (backup / asset['name']).read_bytes()
                    require(len(saved) == original['size'] and hashlib.sha256(saved).hexdigest() == original['sha256'], 'Original metadata backup missing or corrupted')
                    self.delete_asset(channel, release, existing)
                if channel == 'github':
                    url = f'https://uploads.github.com/repos/{self.plan["repos"][channel]}/releases/{release["id"]}/assets?name=' + urllib.parse.quote(asset['name'])
                    self.api(channel, url, 'POST', binary=data)
                else:
                    try:
                        self.api(channel, f'/releases/{release["id"]}/attach_files', 'POST', multipart=(asset['name'], data))
                    except ApiError as error:
                        if error.status in (400, 413, 422):
                            raise GiteeUploadRejected(f'{error}; {asset["name"]} ({asset["size"]:,} bytes). '
                                                      'Check Gitee repository attachment usage and upload limits.') from None
                        raise
                existing = next((a for a in self.list_assets(channel, release) if a['name'] == asset['name']), None)
                require(existing and self.asset_matches(channel, release, existing, asset), 'Uploaded asset verification failed')
                print(json.dumps({'uploaded': asset['name'], 'channel': channel}), flush=True)
                return
            except GiteeUploadRejected:
                raise
            except Exception:
                if attempt == 2:
                    raise
                time.sleep(2)

    def check_ci(self):
        for platform, evidence in self.plan['ciRuns'].items():
            run = evidence['run'] if isinstance(evidence, dict) else evidence
            data = self.api('github', f'/actions/runs/{run}')
            source = self.plan.get('platformSources', {}).get(platform, self.plan['source'])
            require(data['conclusion'] == 'success', 'Build failed: ' + platform)
            if data['head_sha'] != source:
                # workflow_dispatch may check out a pinned source_ref rather
                # than the workflow's own head. Verify the actual CI output.
                require(isinstance(evidence, dict) and data.get('event') == 'workflow_dispatch', 'Build provenance mismatch: ' + platform)
                artifacts = self.api('github', f'/actions/runs/{run}/artifacts?per_page=100')['artifacts']
                matches = [a for a in artifacts if a['name'] == evidence['artifact'] and not a['expired']]
                require(len(matches) == 1, 'CI artifact missing or ambiguous: ' + platform)
                raw = self.ci_archive(matches[0]['id'])
                with zipfile.ZipFile(io.BytesIO(raw)) as archive:
                    require(archive.testzip() is None, 'Corrupt CI artifact')
                    notice = json.loads(archive.read(evidence['notice']))
                    require(notice['sourceCommit'] == source and notice['version'] == self.plan['version'], 'CI source notice mismatch: ' + platform)
                    package = archive.read(evidence['package'])
                    package_hash = hashlib.sha256(package).hexdigest()
                    require(any(a['binary'] and a['size'] == len(package) and a['sha256'] == package_hash for a in self.plan['assets']), 'CI package mismatch: ' + platform)
        self.record('ci', self.plan['ciRuns'])

    def ci_archive(self, artifact_id):
        request = urllib.request.Request(self.base('github') + f'/actions/artifacts/{artifact_id}/zip', headers={'Authorization': 'Bearer ' + self.secrets['github'], 'User-Agent': 'BiliMusic-release-workflow'})
        try:
            response = self.opener.open(request, timeout=60)
        except urllib.error.HTTPError as error:
            require(error.code == 302 and error.headers.get('Location', '').startswith('https://'), 'Unexpected CI artifact response')
            # The signed CDN URL must never receive the API bearer token.
            response = urllib.request.urlopen(error.headers['Location'], timeout=120)
        with response:
            raw = response.read(64 * 1024 * 1024 + 1)
        require(len(raw) <= 64 * 1024 * 1024, 'CI artifact exceeds size limit')
        return raw

    def stage(self):
        with timed_stage('giteeCapacityOnServer'):
            self.check_gitee_capacity(self.documentation_bundle(), mode='prune')
        with timed_stage('ciProvenance'):
            self.check_ci()
        channels = ('github', 'gitee')
        def upload_channel(channel):
            with timed_stage('binaryUpload:' + channel):
                release = self.release(channel)
                for asset in self.plan['assets']:
                    if asset['binary']:
                        self.stage_asset(channel, release, asset)
                return release
        with ThreadPoolExecutor(max_workers=2) as pool:
            releases = dict(zip(channels, pool.map(upload_channel, channels), strict=True))
        self.record('staged', {'binaryAssets': sum(a['binary'] for a in self.plan['assets']) * len(releases)})
        if 'originalMetadata' not in self.report:
            originals = []
            for channel, release in releases.items():
                for existing in self.list_assets(channel, release):
                    asset = next((a for a in self.plan['assets'] if a['name'] == existing['name'] and not a['binary']), None)
                    if not asset:
                        continue
                    if channel == 'github' and existing.get('digest') == 'sha256:' + asset['sha256']:
                        continue
                    originals.append({'channel': channel, 'name': existing['name'], 'id': existing['id'], 'size': existing['size'], 'sha256': (existing.get('digest') or '').removeprefix('sha256:') or None, 'url': self.public_url(channel, existing['name'])})
            self.record('originalMetadata', originals)

    def documentation_bundle(self, source_dir=None):
        members = [a for a in self.plan['assets'] if not a['binary'] and a['name'] not in RELEASE_INDEX_FILES]
        if not members:
            return None
        archive_name = f'RELEASE_DOCUMENTS-{self.plan["revision"]}.tar.xz' if 'previousUpdater' in self.plan else 'RELEASE_DOCUMENTS.tar.xz'
        path = self.work / 'assets' / archive_name
        source_dir = source_dir or path.parent
        path.parent.mkdir(exist_ok=True)
        with tarfile.open(path, 'w:xz', preset=6) as archive:
            for asset in sorted(members, key=lambda a: a['name']):
                data = (source_dir / asset['name']).read_bytes()
                require(len(data) == asset['size'] and hashlib.sha256(data).hexdigest() == asset['sha256'], 'Documentation input changed')
                info = tarfile.TarInfo(asset['name']); info.size = len(data); info.mode = 0o644
                archive.addfile(info, io.BytesIO(data))
        raw = path.read_bytes()
        self.record('documentationBundle', {'name': path.name, 'size': len(raw), 'sha256': hashlib.sha256(raw).hexdigest(),
                                           'members': [{k: a[k] for k in ('name', 'size', 'sha256')} for a in members]})
        return {'name': path.name, 'size': len(raw), 'sha256': hashlib.sha256(raw).hexdigest(), 'binary': False}

    def finish_release(self):
        verification = json.loads((self.work / 'download-verification.json').read_text())
        require(verification['planDigest'] == fingerprint(self.plan), 'Download verification belongs to another plan')
        downloads = verification['results']
        if 'changedPlatforms' in self.plan:
            expected = release_downloads(self.plan)
            require(len(downloads) == len(expected) and {d['url'] for d in downloads} == set(expected),
                    'Expected every installer and updater download to be verified')
            github_proofs = self.github_download_proofs(expected)
            for result in downloads:
                entry = expected[result['url']]
                package, channel = entry['platform'], entry['channel']['id']
                require(result['url'] == self.public_url(channel, package['file'], package.get('version', self.plan['version'])),
                        'Unexpected public download URL')
                require((result['size'], result['sha256']) == (package['size'], package['sha256']), 'Public download proof mismatch')
                require(result['verification'] == download_method(entry, **self.download_policy), 'Public download proof uses the wrong verification method')
                if channel == 'github':
                    require(result.get('uploadProof') == github_proofs[result['url']], 'GitHub digest proof missing or changed')
            self.record('downloads', downloads)
        else:
            self.verify_legacy_downloads(downloads)
        releases = {channel: self.release(channel) for channel in ('github', 'gitee')}
        documents = self.documentation_bundle()
        def upload_metadata(channel):
            release = releases[channel]
            assets = self.gitee_assets(documents) if channel == 'gitee' else self.plan['assets']
            with timed_stage('metadataUpload:' + channel):
                for asset in assets:
                    if not asset['binary']:
                        self.stage_asset(channel, release, asset)
            title = next(line[2:] for line in self.plan['notes'].splitlines() if line.startswith('# '))
            document_note = f'\n许可及独立签名文件收录于 `{documents["name"]}`。\n' if documents else ''
            body = release_description(self.plan, release.get('body'), document_note if channel == 'gitee' else '')
            self.api(channel, f'/releases/{release["id"]}', 'PATCH', {'tag_name': self.plan['tag'], 'name': title, 'body': body, 'prerelease': 'false'} if channel == 'gitee' else {'name': title, 'body': body, 'prerelease': False, 'make_latest': 'true'})
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(upload_metadata, releases))
        self.record('releaseMetadata', {'channels': ['github', 'gitee'], 'assets': len(self.plan['assets'])})

    download_policy = {}

    def verify_legacy_downloads(self, downloads):
        expected_count = len({c['url'] for p in self.plan['manifest']['platforms'] for c in p['channels']})
        require(len(downloads) == expected_count and len({d['url'] for d in downloads}) == expected_count, 'Expected every manifest download to be verified')
        for package in self.plan['manifest']['platforms']:
            for channel in package['channels']:
                require(channel['url'] == self.public_url(channel['id'], package['file'], package.get('version', self.plan['version'])), 'Unexpected public download URL')
                match = next((d for d in downloads if d['url'] == channel['url']), None)
                require(match and match['size'] == package['size'] and match['sha256'] == package['sha256'], 'Public download proof mismatch')
                require(match.get('verification', 'full-download') in ('full-download', 'uploaded-hash-and-public-headers'), 'Unknown download verification method')
                if match.get('verification') == 'uploaded-hash-and-public-headers':
                    receipt = self.report.get('verifiedAssets', {}).get(channel['id'] + ':' + package['file'])
                    require(receipt and match.get('uploadProof') == receipt and receipt['sha256'] == package['sha256'] and receipt['size'] == package['size'], 'Upload digest proof missing or changed')
        self.record('downloads', downloads)

    def mirror(self, channel):
        path = '/contents/website/releases.json'
        current = self.api(channel, path + '?ref=main')
        value = json.loads(base64.b64decode(current['content']))
        if value == self.plan['manifest']:
            return
        require(value == self.plan['previous'], 'Update mirror changed concurrently: ' + channel)
        content = (json.dumps(self.plan['manifest'], ensure_ascii=False, indent=2) + '\n').encode()
        self.api(channel, path, 'PUT', {'message': f'Publish {self.plan["version"]} {self.plan["revision"]} download manifest [skip ci]', 'branch': 'main', 'sha': current['sha'], 'content': base64.b64encode(content).decode()})

    def activate_updater(self):
        updater = self.plan.get('updater')
        if updater is None:
            return
        previous = self.plan.get('previousUpdater')
        site_feed = Path(self.plan['siteRoot']) / 'updater.json'
        if previous is not None:
            require(site_feed.exists() and json.loads(site_feed.read_text()) in (previous, updater), 'Live updater changed concurrently')
        # Every archive/signature was uploaded and hash-verified before exposing this feed.
        for channel in ('github', 'gitee'):
            path = '/contents/website/updater.json'
            try:
                current = self.api(channel, path + '?ref=main')
            except ApiError as error:
                if error.status != 404:
                    raise
                current = {}
            installed = json.loads(base64.b64decode(current['content'])) if current.get('content') else None
            if installed == updater:
                continue
            require(previous is None or installed == previous, 'Update feed changed concurrently: ' + channel)
            payload = {'message': f'Publish {self.plan["version"]} signed updater [skip ci]', 'branch': 'main',
                       'content': base64.b64encode((json.dumps(updater, ensure_ascii=False, indent=2) + '\n').encode()).decode()}
            if current.get('sha'):
                payload['sha'] = current['sha']
            self.api(channel, path, 'PUT' if current.get('sha') or channel == 'github' else 'POST', payload)
        temporary = site_feed.with_suffix('.json.publish-tmp')
        save_json(temporary, updater)
        temporary.replace(site_feed)
        self.record('updater', {'version': updater['version'], 'platforms': list(updater['platforms'])})

    site_filing_pending = False

    def get_site(self, path):
        raw = subprocess.check_output(['curl', '--resolve', self.plan['siteHost'] + ':443:127.0.0.1', '-fsS', '--max-time', '10', 'https://' + self.plan['siteHost'] + path], stderr=subprocess.PIPE, timeout=15)
        return json.loads(raw)

    def activate(self, verify_public=True, mirror=True):
        require(len(self.report.get('downloads', [])) >= 8, 'Cannot activate before eight downloads are verified')
        expected_urls = set(release_downloads(self.plan)) if 'changedPlatforms' in self.plan else {
            c['url'] for p in self.plan['manifest']['platforms'] for c in p['channels']}
        require({d['url'] for d in self.report['downloads']} == expected_urls, 'Cannot activate before every manifest download is verified')
        run = lambda args: subprocess.check_output(args, stderr=subprocess.PIPE, timeout=60)
        result = deploy_site(self.plan['siteRoot'], self.work, self.plan['manifest'], self.plan['previous'], run, self.get_site)
        self.record('website', result)
        if mirror:
            self.activate_mirrors(verify_public)

    def activate_mirrors(self, verify_public=True):
        self.activate_updater()
        for channel in ('github', 'gitee'):
            self.mirror(channel)
            self.record('mirror-' + channel, {'version': self.plan['version']})
        endpoints = ['https://' + self.plan['siteHost'] + '/api/v1/releases',
                     'https://gitee.com/' + self.plan['repos']['gitee'] + '/raw/main/website/releases.json',
                     'https://raw.githubusercontent.com/' + self.plan['repos']['github'] + '/main/website/releases.json']
        if self.site_filing_pending:
            self.record('websitePublic', {'status': 'pending-icp-filing', 'url': endpoints[0], 'serverManifestVerified': True})
            endpoints = endpoints[1:]
        if not verify_public:
            return
        for attempt in range(40):
            states = []
            for url in endpoints:
                try:
                    with urllib.request.urlopen(url, timeout=15) as response:
                        states.append(json.load(response) == self.plan['manifest'])
                except Exception:
                    states.append(False)
            if all(states):
                self.record('publicManifests', {'urls': endpoints, 'sha256': fingerprint(self.plan['manifest'])})
                return
            if attempt == 0:
                print(json.dumps({'stage': 'publicManifests', 'status': 'waiting for CDN caches'}), flush=True)
            time.sleep(10)
        raise RuntimeError('Public mirror caches not yet consistent; rerun to resume, old packages retained')

    def verify_manifest_proof(self):
        proof = json.loads((self.work / 'public-manifest-verification.json').read_text())
        require(proof.get('planDigest') == fingerprint(self.plan), 'Manifest verification belongs to another plan')
        urls = ['https://gitee.com/' + self.plan['repos']['gitee'] + '/raw/main/website/releases.json',
                'https://raw.githubusercontent.com/' + self.plan['repos']['github'] + '/main/website/releases.json']
        if not self.site_filing_pending:
            urls.insert(0, 'https://' + self.plan['siteHost'] + '/api/v1/releases')
        results = proof.get('results', [])
        require(len(results) == len(urls) and {r.get('url') for r in results} == set(urls), 'Every public manifest must be verified')
        require(all(r.get('manifest') == self.plan['manifest'] for r in results), 'Public manifest contents differ from the release')
        self.record('publicManifests', {'urls': urls, 'sha256': fingerprint(self.plan['manifest']), 'verifiedBy': 'publishing-workstation'})
        if 'changedPlatforms' in self.plan:
            files = {} if self.site_filing_pending else website_downloads(self.plan)
            checked = proof.get('websiteDownloads', [])
            require(len(checked) == len(files) and {r['url'] for r in checked} == set(files)
                    and all((r['size'], r['sha256']) == (files[r['url']]['size'], files[r['url']]['sha256']) for r in checked),
                    'Public website APK verification is incomplete')
            changed = {p['file'] for p in self.plan['manifest']['platforms'] if p['id'] in self.plan['changedPlatforms']}
            require(all(r['verification'] == ('full-download' if files[r['url']]['file'] in changed
                        or self.download_policy.get('full_audit') or self.download_policy.get('verify_all_unchanged')
                        else 'historical-public-head') for r in checked), 'Wrong public website verification method')
            self.record('websiteDownloads', checked)
            feeds = proof.get('updaterResults', [])
            feed_urls = [] if self.plan.get('updater') is None else [
                'https://gitee.com/' + self.plan['repos']['gitee'] + '/raw/main/website/updater.json',
                'https://raw.githubusercontent.com/' + self.plan['repos']['github'] + '/main/website/updater.json']
            if feed_urls and not self.site_filing_pending:
                feed_urls.insert(0, 'https://' + self.plan['siteHost'] + '/api/updater')
            require(len(feeds) == len(feed_urls) and {r['url'] for r in feeds} == set(feed_urls)
                    and all(r['manifest'] == self.plan['updater'] for r in feeds), 'Public updater feeds differ from the release')
            self.record('updaterPublic', {'urls': feed_urls})

    def prune(self, keep_superseded=False, prune_gitee_stale=False):
        require('publicManifests' in self.report, 'Cannot remove old assets before all update sources are verified')
        new = {a['name'] for a in self.plan['assets']} | {p['file'] for p in self.plan['manifest']['platforms']}
        def updater_files(feed):
            return {Path(path).name for path in updater_attachment_paths(feed)} if feed else set()
        new |= updater_files(self.plan.get('updater'))
        old = ({p['file'] for p in self.plan['previous']['platforms']} | updater_files(self.plan.get('previousUpdater'))) - new
        removed = []
        if not keep_superseded:
            if prune_gitee_stale:
                require(not self.site_filing_pending and 'websiteDownloads' in self.report and 'updaterPublic' in self.report,
                        'Gitee cleanup requires all three public sources')
            channels = ('gitee',) if 'changedPlatforms' in self.plan else ('github', 'gitee')
            for channel in channels:
                release = self.release(channel)
                for asset in self.list_assets(channel, release):
                    name = asset['name']
                    stale = (prune_gitee_stale and channel == 'gitee' and name not in new
                             and re.fullmatch(r'BiliMusic_[\w.-]+\.(?:apk|ipa|hap|dmg|exe|AppImage|deb|app\.tar\.gz)(?:\.sig)?', name))
                    if name in old or stale:
                        self.delete_asset(channel, release, asset)
                        removed.append({'channel': channel, 'file': name})
        self.record('removedSupersededBinaries', removed)
        self.report.pop('lastFailure', None)
        self.record('complete', {'version': self.plan['version'], 'source': self.plan['source'], 'verifiedDownloadCount': len(self.report['downloads']), 'downloadCountPreserved': True})


def remote_main(work, phase, site_filing_pending=False, keep_superseded=False, prune_gitee_stale=False, **policy):
    secrets = json.loads(sys.stdin.readline())  # Encrypted SSH stdin; never persisted.
    if phase == 'preprune':
        request = json.loads(sys.stdin.readline())
        plan, documents = request['plan'], request['documents']
    else:
        plan = json.loads((Path(work) / 'plan.json').read_text())
    publisher = Publisher(plan, secrets, work)
    publisher.download_policy = policy
    filing_receipt = Path(work) / 'site-filing-pending.json'
    if filing_receipt.exists():
        require(json.loads(filing_receipt.read_text())['planDigest'] == fingerprint(plan), 'Filing acknowledgement belongs to another plan')
        site_filing_pending = True
    publisher.site_filing_pending = site_filing_pending
    try:
        with publication_lock(plan['siteRoot'], fingerprint(plan), work, reserve=phase != 'preprune') as owner:
            if phase == 'preprune':
                publisher.check_gitee_capacity(documents, mode='prune')
            elif phase == 'reserve':
                site = Path(plan['siteRoot'])
                require(json.loads((site / 'releases.json').read_text()) in (plan['previous'], plan['manifest']),
                        'Website release changed since planning')
                publisher.check_gitee_capacity(publisher.documentation_bundle(), mode='prune')
                publisher.check_ci()
            elif phase == 'stage':
                publisher.stage()
            elif phase == 'activate':
                publisher.finish_release()
                publisher.activate(verify_public=False, mirror=False)
            elif phase == 'mirrors':
                require('website' in publisher.report, 'Verify the website before mirroring the release')
                publisher.activate_mirrors(verify_public=False)
            else:
                publisher.verify_manifest_proof()
                publisher.prune(keep_superseded, prune_gitee_stale)
                save_json(owner, {'planDigest': fingerprint(plan), 'work': work, 'complete': True})
    except Exception as error:
        publisher.report['lastFailure'] = {'type': type(error).__name__, 'message': str(error)}
        save_json(Path(work) / 'report.json', publisher.report)
        raise


def release_token(channel):
    cli, names = {'github': ('gh', ('GH_TOKEN', 'GITHUB_TOKEN')), 'gitee': ('gitee', ('GITEE_TOKEN',))}[channel]
    for name in names:
        if token := os.environ.get(name, '').strip():
            return token
    try:
        token = subprocess.check_output([cli, 'auth', 'token'], text=True, stderr=subprocess.DEVNULL).strip()
    except (OSError, subprocess.CalledProcessError):
        token = ''
    require(token, f'Set {names[0]} or sign in with {cli} before publishing')
    return token


def connect_release_ssh(host, user, *, password_prompt=None):
    import paramiko
    ssh = paramiko.SSHClient()
    key = os.environ.get('RELEASE_SSH_PRIVATE_KEY')
    known_hosts = os.environ.get('RELEASE_SSH_KNOWN_HOSTS')
    try:
        ssh.set_missing_host_key_policy(paramiko.RejectPolicy())
        if known_hosts:
            with tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / 'known_hosts'
                path.write_text(known_hosts + '\n')
                ssh.load_host_keys(str(path))
        else:
            ssh.load_system_host_keys()
        options = dict(username=user, timeout=15, banner_timeout=15, auth_timeout=15, channel_timeout=15)
        if key:
            options.update(pkey=paramiko.Ed25519Key.from_private_key(io.StringIO(key)), allow_agent=False, look_for_keys=False)
        try:
            ssh.connect(host, **options)
        except paramiko.SSHException as error:
            if key or not sys.stdin.isatty() or (not isinstance(error, paramiko.AuthenticationException)
                                                    and 'No authentication methods available' not in str(error)):
                raise
            ssh.connect(host, **options, password=(password_prompt or getpass.getpass)('SSH password: '),
                        allow_agent=False, look_for_keys=False)
    except Exception:
        ssh.close()
        raise RuntimeError('Release SSH connection failed. Check host, user, pinned host key and authentication.') from None
    return ssh


def release_input_parts(asset):
    return [(offset, min(SFTP_PART_BYTES, asset['size'] - offset))
            for offset in range(0, asset['size'], SFTP_PART_BYTES)]


def remote_release_inputs(work, phase, assets):
    work = Path(work)
    if phase == 'inspect':
        ready, checkpoints = [], {}
        for asset in assets:
            name = asset['name']
            path = work / 'assets' / name
            if path.is_file() and path.stat().st_size == asset['size']:
                digest = hashlib.sha256()
                with path.open('rb') as stream:
                    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                        digest.update(chunk)
                if digest.hexdigest() == asset['sha256']:
                    ready.append(name)
                    continue
            parts = work / 'parts' / name
            parts.mkdir(mode=0o700, parents=True, exist_ok=True)
            checkpoints[name] = [offset for offset, size in release_input_parts(asset)
                                 if (part := parts / str(offset)).is_file() and part.stat().st_size == size]
        return {'ready': ready, 'checkpoints': checkpoints}

    for asset in assets:
        name = asset['name']
        parts = work / 'parts' / name
        digest = hashlib.sha256()
        with tempfile.NamedTemporaryFile(dir=work / 'assets', delete=False) as stream:
            temporary = Path(stream.name)
            try:
                for offset, size in release_input_parts(asset):
                    with (parts / str(offset)).open('rb') as part:
                        data = part.read(size + 1)
                    require(len(data) == size, 'Invalid release SFTP part size: ' + name)
                    stream.write(data)
                    digest.update(data)
                if digest.hexdigest() != asset['sha256']:
                    # A future run will repair this asset while keeping other checkpoints.
                    shutil.rmtree(parts)
                    raise ValueError('Release SFTP SHA-256 mismatch: ' + name)
                stream.close()
                os.chmod(temporary, 0o644)
                temporary.replace(work / 'assets' / name)
                shutil.rmtree(parts)
            finally:
                temporary.unlink(missing_ok=True)
    return {'assembled': len(assets)}


def upload_release_part(connect, source, destination, offset, size):
    from paramiko import SSHException

    with source.open('rb') as stream:
        stream.seek(offset)
        data = stream.read(size)
    require(len(data) == size, 'Local release asset changed during upload')

    for attempt in range(SFTP_ATTEMPTS):
        try:
            with connect() as ssh:
                # Bound the lifetime even if an SFTP subsystem or channel window stops responding.
                transport_socket = ssh.get_transport().sock

                def abort_part():
                    with contextlib.suppress(OSError):
                        transport_socket.shutdown(socket.SHUT_RDWR)

                deadline = threading.Timer(SFTP_PART_TIMEOUT, abort_part)
                deadline.start()
                try:
                    with ssh.open_sftp() as sftp:
                        sftp.get_channel().settimeout(SFTP_IDLE_TIMEOUT)
                        temporary = destination + '.upload-' + uuid.uuid4().hex
                        sftp.putfo(io.BytesIO(data), temporary, file_size=size)
                        sftp.posix_rename(temporary, destination)
                    return
                finally:
                    deadline.cancel()
        except (OSError, EOFError, SSHException, RuntimeError):
            if attempt == SFTP_ATTEMPTS - 1:
                raise RuntimeError('Release SFTP part retries exhausted: ' + source.name
                                   + ' at byte ' + str(offset)) from None
            time.sleep(2 ** attempt)


@contextlib.contextmanager
def release_input_lock(ssh, work):
    command = shlex.join(['flock', '-n', work + '/.stage-inputs.lock', 'sh', '-c',
                          "printf 'locked\\n'; cat >/dev/null"])
    stdin, stdout, _ = ssh.exec_command(command, timeout=SFTP_IDLE_TIMEOUT)
    try:
        require(stdout.readline().strip() == 'locked', 'Another uploader owns these staged release inputs')
        yield
    finally:
        stdin.channel.close()


def stage_inputs(ssh, connect, work, bundle, plan, site_filing_pending, *, before_transfer=None):
    started = time.monotonic()
    mkdir = shlex.join(['mkdir', '-m', '700', '-p', work + '/assets'])
    require(ssh.exec_command(mkdir, timeout=SFTP_IDLE_TIMEOUT)[1].channel.recv_exit_status() == 0,
            'Cannot stage release directory')
    with release_input_lock(ssh, work):
        script = work + '/publish_release.py'
        with ssh.open_sftp() as sftp:
            sftp.get_channel().settimeout(SFTP_IDLE_TIMEOUT)
            sftp.put(str(Path(__file__).resolve()), script + '.tmp')
            sftp.posix_rename(script + '.tmp', script)
        if before_transfer:
            before_transfer()

        def remote(phase, assets):
            command = shlex.join(['python3', script, '--remote-work', work, '--remote-input-phase', phase])
            stdin, stdout, stderr = ssh.exec_command(command, timeout=120)
            stdin.write(json.dumps(assets) + '\n')
            stdin.channel.shutdown_write()
            output = stdout.read()
            error = stderr.read()
            if stdout.channel.recv_exit_status():
                if b'Release SFTP SHA-256 mismatch' in error:
                    raise ValueError('Release SFTP SHA-256 mismatch while assembling assets')
                raise RuntimeError('Cannot ' + phase + ' staged release inputs')
            return json.loads(output)

        state = remote('inspect', plan['assets'])
        pending = [asset for asset in plan['assets'] if asset['name'] not in state['ready']]
        jobs = []
        reused_parts = 0
        for asset in pending:
            name = asset['name']
            checkpoints = set(state['checkpoints'][name])
            for offset, size in release_input_parts(asset):
                if offset in checkpoints:
                    reused_parts += 1
                else:
                    jobs.append((bundle / name, f'{work}/parts/{name}/{offset}', offset, size))

        with ThreadPoolExecutor(max_workers=SFTP_WORKERS) as pool:
            parts = [pool.submit(upload_release_part, connect, *job) for job in jobs]
            for completed, part in enumerate(as_completed(parts), 1):
                try:
                    part.result()
                except Exception:
                    for queued in parts:
                        queued.cancel()
                    raise
                print(json.dumps({'stagedParts': completed, 'totalParts': len(parts)}), flush=True)
        remote('assemble', pending)
        with ssh.open_sftp() as sftp:
            sftp.get_channel().settimeout(SFTP_IDLE_TIMEOUT)
            sftp.put(str(bundle / 'release-plan.json'), work + '/plan.json.tmp')
            sftp.posix_rename(work + '/plan.json.tmp', work + '/plan.json')
            if site_filing_pending:
                with sftp.open(work + '/site-filing-pending.json', 'w') as acknowledgement:
                    acknowledgement.write(json.dumps({'planDigest': fingerprint(plan), 'status': 'pending-icp-filing'}))
    print(json.dumps({'stagedInputs': len(plan['assets']), 'uploaded': len(pending),
                      'reused': len(state['ready']), 'resumedParts': reused_parts,
                      'seconds': round(time.monotonic() - started, 1)}), flush=True)


def download_policy(args):
    return dict(full_audit=args.full_download_audit, verify_all_unchanged=args.verify_all_unchanged,
                strict_github=args.strict_github_full_download)


def local_main(args):
    from release_packages import validate_bundle
    bundle = Path(args.bundle).resolve()
    plan = validate_bundle(bundle)
    plan.update(repos={'github': 'licpp/BiliMusic-Desktop', 'gitee': 'yoaker/BiliMusic-Desktop'}, siteHost='bilimusic.cn', siteRoot=args.site_root)
    require(args.site_root.startswith('/opt/'), 'Explicit /opt website directory required')
    if not args.preflight_only:
        save_json(bundle / 'release-plan.json', plan)
    print(json.dumps({'stage': 'localPackages', 'status': 'verified', 'source': plan['source']}), flush=True)
    if args.plan_only:
        return
    with timed_stage('giteeCapacityBeforeTransfer'), tempfile.TemporaryDirectory() as directory:
        token = release_token('gitee')
        inspector = Publisher(plan, {'gitee': token}, directory)
        documents = inspector.documentation_bundle(bundle)
        capacity_mode = 'preview' if args.preflight_only else 'before-transfer'
        try:
            capacity = inspector.check_gitee_capacity(documents, mode=capacity_mode)
        except (urllib.error.URLError, TimeoutError):
            inspector.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect)
            try:
                capacity = inspector.check_gitee_capacity(documents, mode=capacity_mode)
            except (urllib.error.URLError, TimeoutError):
                raise RuntimeError('Gitee capacity API is unavailable') from None
        if args.preflight_only:
            return capacity
    secrets = {'github': release_token('github'), 'gitee': token}
    with timed_stage('giteeSource'):
        inspector.ensure_gitee_source(Path(__file__).resolve().parents[1])
    password = None
    password_lock = threading.Lock()

    def prompt_password(prompt):
        nonlocal password
        with password_lock:
            if password is None:
                password = getpass.getpass(prompt)
            return password

    def connect():
        return connect_release_ssh(args.ssh_host, args.ssh_user, password_prompt=prompt_password)

    ssh = connect()
    work = args.site_root + '/.release-' + plan['version'] + '-' + fingerprint(plan)[:12]
    try:
        def run_phase(phase):
            cmd = shlex.join(['python3', work + '/publish_release.py', '--remote-work', work, '--remote-phase', phase, *[
                '--' + name.replace('_', '-') for name in (
                    'site_filing_pending', 'keep_superseded', 'prune_gitee_stale', 'full_download_audit',
                    'verify_all_unchanged', 'strict_github_full_download') if getattr(args, name)]])
            stdin, stdout, stderr = ssh.exec_command(cmd, timeout=2400)
            stdin.write(json.dumps(secrets) + '\n')
            if phase == 'preprune':
                stdin.write(json.dumps({'plan': plan, 'documents': documents}) + '\n')
            stdin.flush()
            stdin.channel.shutdown_write()
            for line in stdout:
                print(line, end='', flush=True)
            status = stdout.channel.recv_exit_status()
            stderr.read()
            with ssh.open_sftp() as sftp:
                sftp.get(work + '/report.json', str(bundle / 'release-report.json'))
            if status:
                report = json.loads((bundle / 'release-report.json').read_text())
                raise RuntimeError(report.get('lastFailure', {}).get('message', 'Remote workflow failed; rerun to resume'))
        preprune = None if capacity['fitsVisibleInventory'] else lambda: run_phase('preprune')
        stage_inputs(ssh, connect, work, bundle, plan, args.site_filing_pending, before_transfer=preprune)
        if args.github_upload_local:
            run_phase('reserve')
            with timed_stage('githubRunnerUpload'), tempfile.TemporaryDirectory() as directory:
                publisher = Publisher(plan, secrets, directory)
                release = publisher.release('github')
                for asset in plan['assets']:
                    if asset['binary']:
                        publisher.stage_asset('github', release, asset, bundle)
        run_phase('stage')
        if getattr(args, 'stage_only', False):
            print(json.dumps({'stage': 'stagedOnly', 'status': 'ready for activation'}), flush=True)
            return
        previous_bundle = Path(args.previous_bundle).resolve() if args.previous_bundle else bundle.parent / ('BiliMusic-' + plan['previous']['version'] + '-release')
        subprocess.run(['node', str(Path(__file__).with_name('backup_release_metadata.mjs')), str(bundle / 'release-report.json'), str(bundle), str(previous_bundle)], check=True)
        metadata_proof = json.loads((bundle / 'metadata-backup-proof.json').read_text())
        with ssh.open_sftp() as sftp:
            for channel in ('github', 'gitee'):
                directory = work + '/original-assets/' + channel
                ssh.exec_command('mkdir -p ' + shlex.quote(directory))[1].channel.recv_exit_status()
                for item in metadata_proof['results']:
                    if item['channel'] == channel:
                        sftp.put(str(bundle / 'original-assets' / channel / item['name']), directory + '/' + item['name'])
            sftp.put(str(bundle / 'metadata-backup-proof.json'), work + '/metadata-backup-proof.json')
        verification = bundle / 'download-verification.json'
        cached = json.loads(verification.read_text()) if verification.exists() else {}
        expected = release_downloads(plan)
        uploaded_report = json.loads((bundle / 'release-report.json').read_text())
        policy = download_policy(args)
        valid = cached_downloads_valid(plan, cached, uploaded_report, **policy)
        with timed_stage('publicDownloads'):
            if not valid:
                with tempfile.TemporaryDirectory() as directory:
                    publisher = Publisher(plan, secrets, directory)
                    proofs = publisher.github_download_proofs(expected)
                    input_path = Path(directory) / 'verification-input.json'
                    save_json(input_path, [{'platform': entry['platform'], 'channel': entry['channel'],
                                           'method': download_method(entry, **policy), 'githubProof': proofs.get(url),
                                           'historical': not entry['changed']}
                                          for url, entry in expected.items()])
                    subprocess.run(['node', str(Path(__file__).with_name('verify_release_downloads.mjs')),
                                    str(bundle / 'release-plan.json'), str(verification), fingerprint(plan),
                                    '--verification-input', str(input_path)], check=True)
            else:
                print(json.dumps({'stage': 'publicDownloads', 'status': 'reused verified proof'}), flush=True)
        with ssh.open_sftp() as sftp:
            sftp.put(str(verification), work + '/download-verification.json')
        with timed_stage('activate'):
            run_phase('activate')
        public_proof = bundle / 'public-manifest-verification.json'
        activated = json.loads((bundle / 'release-report.json').read_text())
        filing_pending = args.site_filing_pending or activated.get('websitePublic', {}).get('status') == 'pending-icp-filing'
        checked_site = []
        if not filing_pending:
            with timed_stage('websiteDownloads'):
                checked_site = verify_website_downloads(plan, **policy)
        with timed_stage('mirrors'):
            run_phase('mirrors')
        subprocess.run(['node', str(Path(__file__).with_name('verify_release_manifests.mjs')), str(bundle / 'release-plan.json'), str(public_proof), fingerprint(plan)] + (['filing-pending'] if filing_pending else []), check=True)
        proof = json.loads(public_proof.read_text())
        proof['websiteDownloads'] = checked_site
        save_json(public_proof, proof)
        with ssh.open_sftp() as sftp:
            sftp.put(str(public_proof), work + '/public-manifest-verification.json')
        with timed_stage('finalize'):
            run_phase('finalize')
        report = json.loads((bundle / 'release-report.json').read_text())
        require(report.get('complete', {}).get('verifiedDownloadCount') == len(expected), 'Incomplete release report')
        print(json.dumps({'report': str(bundle / 'release-report.json'), 'status': 'complete'}), flush=True)
        return report
    finally:
        ssh.close()


def add_verification_arguments(parser):
    parser.add_argument('--full-download-audit', action='store_true', help='Download and hash every public installer')
    parser.add_argument('--verify-all-unchanged', action='store_true', help='Download and hash all unchanged public installers')
    parser.add_argument('--strict-github-full-download', action='store_true', help='Download and hash all GitHub installers in addition to checking their official digest')


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bundle')
    parser.add_argument('--ssh-host')
    parser.add_argument('--ssh-user', default='root')
    parser.add_argument('--site-root', default='/opt/bilimusic-site')
    preview = parser.add_mutually_exclusive_group()
    preview.add_argument('--plan-only', action='store_true')
    preview.add_argument('--preflight-only', action='store_true', help='Check packages, Gitee capacity and reclaimable space without transferring or deleting files')
    parser.add_argument('--stage-only', action='store_true', help='Upload and verify binaries without activating release or website')
    parser.add_argument('--site-filing-pending', action='store_true', help='Publish verified site configuration while explicitly recording public access pending ICP filing')
    add_verification_arguments(parser)
    parser.add_argument('--keep-superseded', action='store_true', help='Keep superseded installer assets during post-publish cleanup')
    parser.add_argument('--previous-bundle', help='Optional original release directory used to reuse verified metadata backups')
    parser.add_argument('--prune-gitee-stale', action='store_true', help='Remove unreferenced Gitee installers after verifying all public sources')
    parser.add_argument('--github-upload-local', action='store_true', help='Upload GitHub binaries from the current machine after acquiring the publishing lease')
    parser.add_argument('--remote-work', help=argparse.SUPPRESS)
    parser.add_argument('--remote-input-phase', choices=['inspect', 'assemble'], help=argparse.SUPPRESS)
    parser.add_argument('--remote-phase', choices=['preprune', 'reserve', 'stage', 'activate', 'mirrors', 'finalize'], help=argparse.SUPPRESS)
    return parser.parse_args(argv)


if __name__ == '__main__':
    args = parse_args()
    try:
        if args.remote_work and args.remote_input_phase:
            print(json.dumps(remote_release_inputs(args.remote_work, args.remote_input_phase, json.loads(sys.stdin.readline()))))
        elif args.remote_work:
            require(args.remote_phase, 'Remote phase is required')
            require(not args.preflight_only and not args.plan_only, 'Preview requires a local release bundle')
            remote_main(args.remote_work, args.remote_phase, args.site_filing_pending, args.keep_superseded,
                        args.prune_gitee_stale, **download_policy(args))
        else:
            require(args.bundle and (args.plan_only or args.preflight_only or args.ssh_host), 'Provide --bundle and --ssh-host (or --plan-only / --preflight-only)')
            local_main(args)
    except Exception as error:
        print(f'{type(error).__name__}: {error}', file=sys.stderr)
        sys.exit(1)
