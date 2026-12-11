# /// script
# requires-python = ">=3.11"
# dependencies = ["paramiko>=3.5,<5"]
# ///
"""Deploy a Git-tracked website image while preserving the live runtime directory."""

import argparse
import contextlib
import datetime
import hashlib
import io
import json
import os
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1] if '__file__' in globals() else None
SITE = 'bilimusic-site'
FINGERPRINT = '.website-code-fingerprint'
PREVIOUS = SITE + '-previous'
NEXT = SITE + '-next'
LATEST = SITE + ':latest'
WORK_PREFIX = 'bilimusic-website-'
LOCAL = 'http://127.0.0.1:3180'
PUBLIC = 'https://bilimusic.cn'
MANIFESTS = {'/api/v1/releases': 'releases.json', '/api/v1/updater': 'updater.json'}
ENDPOINTS = ('/', '/plugins', *MANIFESTS, '/api/v1/plugin-stats', '/plugin-registry/index-v4.json')
REQUIRED = {'Dockerfile', 'package.json', 'package-lock.json', 'server.mjs',
            'public/index.html', 'public/plugins.html'}
CATALOG_FILES = {'music-lexicon-characters.json', 'data/music-lexicon/artist-songs.idx.json',
                 'data/music-lexicon/artist-songs.dat'}
HOST_CONFIG_FIELDS = (
    'NetworkMode', 'ReadonlyRootfs', 'CapDrop', 'SecurityOpt', 'CgroupnsMode', 'IpcMode',
    'Runtime', 'RestartPolicy', 'Memory', 'MemorySwap', 'ShmSize', 'LogConfig', 'Binds',
)
ENGINE_MANAGED_HOST_FIELDS = {'ConsoleSize', 'MaskedPaths', 'ReadonlyPaths'}
SAFE_REMOTE_ERRORS = {
    'Unsafe website root',
    'Configured root does not match the live website mount',
    'Unsafe website fingerprint file',
    'Invalid deployed website fingerprint',
    'Unexpected live website mount',
    'Website container is not running',
    'Website runtime files are missing or misplaced',
    'Unexpected live website network or bind options',
    'Live container settings differ from the supported website configuration',
    'Live container environment cannot be represented by an env file',
    'Live container changed during inspection',
    'Unexpected website archive member',
    'Website archive failed integrity verification',
    'Update the deployment adapter for the website Dockerfile',
    'An earlier cutover left a reserved container; inspect it before retrying',
    'Live container changed before cutover',
    'Invalid candidate container ID',
    'Candidate container has unsupported host settings',
    'Candidate container security or resource settings differ from the live container',
    'Website cutover failed; rollback verified',
    'Website cutover failed and rollback could not be verified',
    'Invalid deployment lock',
    'A website deployment or manifest publication is already running',
    'Invalid deployment request',
    'Website runtime root changed',
    'Website archive exceeds the upload limit',
    'Website archive transfer was interrupted',
    'Website deployment interrupted',
    *(f'Docker {command} failed' for command in
      ('container', 'image', 'stop', 'rename', 'start', 'tag', 'rm', 'build', 'create')),
    *(f'{scope} health check failed for {endpoint}' for scope in ('local', 'public')
      for endpoint in ENDPOINTS),
}
REMOTE_FAILURE = 'Website server verification or deployment failed'


class DeploymentError(RuntimeError):
    pass


def require(condition, message):
    if not condition:
        raise DeploymentError(message)


def validate_root(value):
    require(value and re.fullmatch(r'/opt/(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+', value)
            and all(part not in {'.', '..'} for part in value.split('/')), 'Unsafe website root')
    return Path(value)


def code_path(name):
    path = PurePosixPath(name)
    if (path.is_absolute() or not path.parts or str(path) != name
            or any(part in {'.', '..', 'node_modules', 'test', 'releases.json', 'updater.json',
                            '.DS_Store', 'apk-downloads', 'plugin-registry'}
                   or part.startswith('.env') for part in path.parts)):
        return False
    return (name in {'Dockerfile', '.dockerignore', 'package.json', 'package-lock.json'}
            or name in CATALOG_FILES
            or len(path.parts) == 1 and path.suffix == '.mjs'
            or len(path.parts) > 1 and path.parts[0] in {'public', 'scripts'})


def git(root, *args):
    return subprocess.check_output(['git', '-C', str(root), *args], stderr=subprocess.DEVNULL)


def tracked_code(root):
    files = {}
    for record in git(root, 'ls-tree', '-rz', 'HEAD', 'website/').split(b'\0'):
        if not record:
            continue
        entry, name = record.split(b'\t', 1)
        mode, kind, blob = entry.split()
        path = name.decode().removeprefix('website/')
        if code_path(path):
            require(kind == b'blob' and mode in {b'100644', b'100755'}, 'Unsafe tracked website file')
            files[path] = git(root, 'cat-file', 'blob', blob.decode())
    require(REQUIRED <= files.keys(), 'Incomplete tracked website code')
    return files


def website_code_fingerprint(files=None):
    if files is None:
        files = tracked_code(ROOT)
    digest = hashlib.sha256()
    for path, data in sorted(files.items()):
        digest.update(path.encode() + b'\0')
        digest.update(len(data).to_bytes(8, 'big'))
        digest.update(data)
    return digest.hexdigest()


def dockerfile(source):
    # Keep the checked-in Dockerfile usable for local builds with sample manifests.
    for name in MANIFESTS.values():
        field = b' ' + name.encode() + b' '
        require(source.count(field) == 1, 'Update the deployment adapter for the website Dockerfile')
        source = source.replace(field, b' ')
    directory = b'COPY public ./public\n'
    require(source.count(directory) == 1, 'Update the deployment adapter for the website Dockerfile')
    return source.replace(directory, directory + (
        b'RUN ln -s /runtime/releases.json /site/releases.json && '
        b'ln -s /runtime/updater.json /site/updater.json && '
        b'ln -s /runtime/apk-downloads /site/apk-downloads && '
        b'ln -s /runtime/public/plugin-registry /site/public/plugin-registry\n'
    ))


def archive_code(files):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w:gz') as archive:
        for path, data in sorted(files.items()):
            member = tarfile.TarInfo(path)
            member.size = len(data)
            member.mode = 0o644
            archive.addfile(member, io.BytesIO(data))
    return buffer.getvalue()


def read_archive(payload, fingerprint):
    files = {}
    with tarfile.open(fileobj=io.BytesIO(payload), mode='r:gz') as archive:
        for member in archive:
            require(member.isreg() and code_path(member.name) and member.name not in files,
                    'Unexpected website archive member')
            files[member.name] = archive.extractfile(member).read()
    require(REQUIRED <= files.keys() and website_code_fingerprint(files) == fingerprint,
            'Website archive failed integrity verification')
    dockerfile(files['Dockerfile'])
    return files


def docker(*args, optional=False):
    result = subprocess.run(['docker', *args], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            timeout=600, check=False)
    if optional and result.returncode:
        return None
    require(result.returncode == 0, f'Docker {args[0]} failed')
    return result.stdout


def inspect(kind, name, field, optional=False):
    result = docker(kind, 'inspect', '--format', '{{json .' + field + '}}', name, optional=optional)
    return json.loads(result) if result is not None else None


def runtime_root(configured, mount):
    root = validate_root(mount)
    # The local plugin deployment profile points to the registry releases under the website.
    require(configured in {root, root / '.plugin-releases'} and configured.is_dir()
            and configured.resolve() == configured and root.resolve() == root,
            'Configured root does not match the live website mount')
    return root


def normalized_host_config(config, error):
    allowed = set(HOST_CONFIG_FIELDS) | ENGINE_MANAGED_HOST_FIELDS | {'OomKillDisable'}
    # Docker represents the default OOM killer behavior as either null or false.
    oom_kill_disabled = config.get('OomKillDisable')
    require((oom_kill_disabled is None or oom_kill_disabled is False)
            and all(key in allowed or not value for key, value in config.items()), error)
    return {key: config.get(key) for key in HOST_CONFIG_FIELDS}


def validate_candidate_host_config(root, live, candidate):
    expected = normalized_host_config(live, 'Live container settings differ from the supported website configuration')
    actual = normalized_host_config(candidate, 'Candidate container has unsupported host settings')
    # The runtime bind is relocated so the candidate serves its image's code.
    expected['Binds'] = [f'{root}:/runtime:ro']
    require(expected == actual, 'Candidate container security or resource settings differ from the live container')


def runtime_options(root, config, container):
    error = 'Live container settings differ from the supported website configuration'
    config = normalized_host_config(config, error)
    expected = {
        'NetworkMode': 'host', 'ReadonlyRootfs': True, 'CapDrop': ['ALL'],
        'SecurityOpt': ['no-new-privileges'], 'CgroupnsMode': 'private', 'IpcMode': 'private',
        'Runtime': 'runc',
    }
    require(all(config.get(key) == value for key, value in expected.items())
            and config.get('RestartPolicy') == {'Name': 'unless-stopped', 'MaximumRetryCount': 0}
            and isinstance(config['Memory'], int) and config['Memory'] > 0
            and isinstance(config['MemorySwap'], int) and config['MemorySwap'] >= config['Memory']
            and container == {'User': '1000:1000', 'WorkingDir': '/site',
                              'Labels': None, 'Healthcheck': None},
            error)
    options = ['--network', 'host', '--restart', 'unless-stopped', '--read-only',
               '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', '1000:1000',
               '--cgroupns', 'private', '--ipc', 'private', '--runtime', 'runc',
               '--memory', str(config['Memory']), '--memory-swap', str(config['MemorySwap']),
               '--shm-size', str(config['ShmSize']),
               '--volume', f'{root}:/runtime:ro']
    logging = config['LogConfig']
    options.extend(['--log-driver', logging['Type']])
    for key, value in sorted(logging['Config'].items()):
        options.extend(['--log-opt', key + '=' + value])
    return options


def runtime_env(active, defaults):
    inherited = set(defaults or [])
    values = [entry for entry in active if entry not in inherited]
    require(all(re.fullmatch(r'[A-Za-z_][A-Za-z_0-9]*=[^\r\n\x00]*', entry) for entry in values),
            'Live container environment cannot be represented by an env file')
    return '\n'.join(values) + '\n'


def read_fingerprint(root):
    path = root / FINGERPRINT
    if not path.exists() and not path.is_symlink():
        return None
    require(stat.S_ISREG(path.lstat().st_mode), 'Unsafe website fingerprint file')
    value = path.read_bytes().strip()
    require(re.fullmatch(rb'[a-f0-9]{64}', value), 'Invalid deployed website fingerprint')
    return value.decode()


def live_mount(configured):
    mounts = inspect('container', SITE, 'Mounts')
    require(len(mounts) == 1 and mounts[0]['Type'] == 'bind' and not mounts[0]['RW']
            and mounts[0]['Destination'] in {'/site', '/runtime'}, 'Unexpected live website mount')
    return runtime_root(configured, mounts[0]['Source']), mounts[0]['Destination']


def live_website(configured):
    previous = inspect('container', SITE, 'Id')
    state = inspect('container', previous, 'State')
    require(state['Running'], 'Website container is not running')
    root, target = live_mount(configured)
    registry = root / 'public' / 'plugin-registry'
    require(all((root / manifest).is_file() and not (root / manifest).is_symlink()
                for manifest in MANIFESTS.values())
            and (root / 'apk-downloads').is_dir() and not (root / 'apk-downloads').is_symlink()
            and registry.resolve().is_relative_to(root)
            and (not registry.is_symlink() or not Path(os.readlink(registry)).is_absolute())
            and (registry / 'index-v4.json').is_file(), 'Website runtime files are missing or misplaced')
    config = inspect('container', previous, 'HostConfig')
    require(set(inspect('container', previous, 'NetworkSettings.Networks')) == {'host'}
            and config.get('Binds') == [f'{root}:{target}:ro'],
            'Unexpected live website network or bind options')
    fields = {key: inspect('container', previous, 'Config.' + key)
              for key in ('User', 'WorkingDir', 'Labels', 'Healthcheck')}
    fields['Labels'] = fields['Labels'] or None
    options = runtime_options(root, config, fields)
    image = inspect('container', previous, 'Image')
    environment = runtime_env(inspect('container', previous, 'Config.Env'),
                              inspect('image', image, 'Config.Env'))
    require(inspect('container', SITE, 'Id') == previous, 'Live container changed during inspection')
    return root, previous, image, options, environment


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def validate_response(path, response, expected):
    require(response.status == 200, 'Expected HTTP 200')
    if path in {'/', '/plugins'}:
        require(response.headers.get_content_type() == 'text/html' and b'BiliMusic' in response.read(65536),
                'Invalid website page')
        return
    value = json.load(response)
    require(isinstance(value, dict), 'Invalid website JSON')
    if path in MANIFESTS:
        platform_type = list if path.endswith('releases') else dict
        require(isinstance(value.get('version'), str) and value['version']
                and isinstance(value.get('platforms'), platform_type) and value['platforms']
                and (expected is None or value == expected[path]), 'Live release manifest does not match')
    elif path.endswith('plugin-stats'):
        require(value.get('available') is True and isinstance(value.get('counts'), dict)
                and isinstance(value.get('ratings'), dict), 'Plugin statistics are unavailable')
    else:
        require(value.get('schemaVersion') == 4 and isinstance(value.get('plugins'), list)
                and (expected is None or value == expected[path]), 'Plugin registry does not match')


def check_endpoints(origins, expected=None):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    for origin in origins:
        for path in ENDPOINTS:
            try:
                request = urllib.request.Request(origin + path, headers={'Cache-Control': 'no-cache'})
                with opener.open(request, timeout=5) as response:
                    validate_response(path, response, expected)
            except Exception:
                scope = 'local' if origin == LOCAL else 'public'
                raise DeploymentError(f'{scope} health check failed for {path}') from None


def await_health(container, expected):
    deadline = time.monotonic() + 40
    while True:
        try:
            require(inspect('container', SITE, 'Id') == container
                    and inspect('container', container, 'State')['Running'], 'Website container stopped')
            check_endpoints((LOCAL, PUBLIC), expected)
            return
        except DeploymentError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(2)


def save_fingerprint(root, fingerprint):
    with tempfile.NamedTemporaryFile(mode='w', dir=root, prefix='.website-fingerprint-', delete=False) as handle:
        path = Path(handle.name)
        try:
            handle.write(fingerprint + '\n')
            handle.close()
            path.replace(root / FINGERPRINT)
        finally:
            path.unlink(missing_ok=True)


def replace_container(root, previous, candidate, rollback, fingerprint, expected):
    old_latest = inspect('image', LATEST, 'Id', optional=True)
    rollback_needed = False
    tagged = False
    try:
        require(inspect('container', SITE, 'Id') == previous, 'Live container changed before cutover')
        rollback_needed = True
        docker('stop', '--time', '10', previous)
        docker('rename', previous, PREVIOUS)
        docker('rename', candidate, SITE)
        docker('start', candidate)
        await_health(candidate, expected)
        docker('tag', inspect('container', candidate, 'Image'), LATEST)
        tagged = True
        save_fingerprint(root, fingerprint)
    except BaseException:
        if not rollback_needed:
            docker('rm', candidate)
            raise
        try:
            docker('rm', '--force', candidate)
            if inspect('container', previous, 'Name') != '/' + SITE:
                docker('rename', previous, SITE)
            require(inspect('container', previous, 'Image') == inspect('image', rollback, 'Id'),
                    'Backup image does not match the previous container')
            if not inspect('container', previous, 'State')['Running']:
                docker('start', previous)
            await_health(previous, expected)
            if tagged:
                if old_latest:
                    docker('tag', old_latest, LATEST)
                else:
                    docker('image', 'rm', LATEST)
        except Exception:
            raise DeploymentError('Website cutover failed and rollback could not be verified') from None
        raise DeploymentError('Website cutover failed; rollback verified') from None


def cleanup_deployment(previous, rollback, candidate_image):
    docker('rm', previous)
    tags = docker('image', 'ls', SITE, '--format', '{{.Tag}}').decode().splitlines()
    for tag in tags:
        if re.fullmatch(r'rollback-[0-9]{14}-[0-9a-f]{8}', tag) and SITE + ':' + tag != rollback:
            docker('image', 'rm', SITE + ':' + tag)
    docker('image', 'rm', candidate_image)
    cutoff = time.time() - 24 * 60 * 60
    for directory in Path(tempfile.gettempdir()).glob(WORK_PREFIX + '*'):
        info = directory.lstat()
        if stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and info.st_mtime < cutoff:
            shutil.rmtree(directory)


def read_runtime_manifests(root):
    manifest_paths = {**MANIFESTS, '/plugin-registry/index-v4.json': 'public/plugin-registry/index-v4.json'}
    return {endpoint: json.loads((root / path).read_bytes()) for endpoint, path in manifest_paths.items()}


def deploy(root, previous, image, options, environment, fingerprint, files):
    expected = read_runtime_manifests(root)
    check_endpoints((LOCAL, PUBLIC), expected)
    require(all(inspect('container', name, 'Id', optional=True) is None for name in (NEXT, PREVIOUS)),
            'An earlier cutover left a reserved container; inspect it before retrying')
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%d%H%M%S')
    rollback = SITE + ':rollback-' + stamp + '-' + os.urandom(4).hex()
    candidate_image = SITE + ':candidate-' + fingerprint[:12]
    with tempfile.TemporaryDirectory(prefix=WORK_PREFIX) as directory:
        base = Path(directory)
        context = base / 'context'
        context.mkdir()
        files['Dockerfile'] = dockerfile(files['Dockerfile'])
        for name, data in files.items():
            target = context / name
            target.parent.mkdir(exist_ok=True, parents=True)
            target.write_bytes(data)
        # Use the existing container's runtime overrides when it was launched without a persistent env file.
        env_file = base / 'container.env'
        with os.fdopen(
                os.open(env_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as handle:
            handle.write(environment)
        docker('tag', image, rollback)
        docker('build', '--tag', candidate_image, str(context))
        candidate = docker('create', '--name', NEXT, *options, '--env-file', str(env_file),
                           candidate_image).decode().strip()
        require(re.fullmatch(r'[a-f0-9]{64}', candidate), 'Invalid candidate container ID')
        try:
            old_config = inspect('container', previous, 'HostConfig')
            new_config = inspect('container', candidate, 'HostConfig')
            validate_candidate_host_config(root, old_config, new_config)
        except BaseException:
            docker('rm', candidate)
            raise
        replace_container(root, previous, candidate, rollback, fingerprint, expected)
        try:
            cleanup_deployment(previous, rollback, candidate_image)
        except (DeploymentError, OSError):
            return 'deployed with cleanup pending'
    return 'deployed'


def decision(recorded, fingerprint, if_changed, dry_run):
    if if_changed and recorded == fingerprint:
        return 'fingerprint unchanged'
    return 'deployment needed' if dry_run else 'upload'


@contextlib.contextmanager
def deployment_locks(root):
    import fcntl

    with contextlib.ExitStack() as stack:
        # Serialize with both website deploys and existing release manifest activation.
        for filename in ('.website-deploy.lock', '.release-workflow.lock'):
            descriptor = os.open(root / filename, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            handle = stack.enter_context(os.fdopen(descriptor, 'rb'))
            require(stat.S_ISREG(os.fstat(handle.fileno()).st_mode), 'Invalid deployment lock')
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise DeploymentError('A website deployment or manifest publication is already running') from None
        yield


def remote(configured, fingerprint, changed, dry, size):
    configured = validate_root(configured)
    require(re.fullmatch(r'[a-f0-9]{64}', fingerprint) and changed in {'0', '1'} and dry in {'0', '1'},
            'Invalid deployment request')
    root, _ = live_mount(configured)
    status = decision(read_fingerprint(root), fingerprint, changed == '1', dry == '1')
    if dry == '1':
        verified_root, *_ = live_website(configured)
        require(root == verified_root, 'Website runtime root changed')
        check_endpoints((LOCAL, PUBLIC), read_runtime_manifests(root))
    if status != 'upload':
        return status
    with deployment_locks(root):
        locked_root, *live = live_website(configured)
        require(root == locked_root, 'Website runtime root changed')
        status = decision(read_fingerprint(root), fingerprint, changed == '1', False)
        if status == 'upload':
            print('upload', flush=True)
            size = int(size)
            require(0 < size <= 64 * 1024 * 1024, 'Website archive exceeds the upload limit')
            payload = sys.stdin.buffer.read(size)
            require(len(payload) == size, 'Website archive transfer was interrupted')
            status = deploy(root, *live, fingerprint, read_archive(payload, fingerprint))
    return status


def safe_remote_error(message):
    return message if message in SAFE_REMOTE_ERRORS else REMOTE_FAILURE


def cli():
    import logging

    from publish_release import connect_release_ssh
    from release_patch import deployment

    parser = argparse.ArgumentParser(description=__doc__)
    switches = parser.add_mutually_exclusive_group()
    switches.add_argument('--if-changed', action='store_true')
    switches.add_argument('--force', action='store_true')
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    host, user, root = deployment(os.environ)
    validate_root(root)
    require(host and user, 'Configure release SSH host and user')
    if os.getenv('GITHUB_ACTIONS') == 'true':
        require(all(os.getenv(name) for name in ('RELEASE_SSH_PRIVATE_KEY', 'RELEASE_SSH_HOST',
                                                'RELEASE_SSH_USER', 'RELEASE_SSH_KNOWN_HOSTS',
                                                'RELEASE_SITE_ROOT')), 'Missing release-production SSH configuration')
    elif not os.getenv('RELEASE_SSH_KNOWN_HOSTS'):
        path = Path.home() / '.ssh' / 'known_hosts'
        require(path.is_file(), 'A pinned SSH known_hosts file is required')
        os.environ['RELEASE_SSH_KNOWN_HOSTS'] = path.read_text()

    require(os.environ.get('RELEASE_SSH_KNOWN_HOSTS', '').strip(), 'A pinned SSH known_hosts file is required')
    files = tracked_code(ROOT)
    fingerprint = website_code_fingerprint(files)
    payload = archive_code(files)
    read_archive(payload, fingerprint)
    logging.disable(logging.CRITICAL)
    if_changed = args.if_changed or (args.dry_run and not args.force)
    command = shlex.join(['python3', '-u', '-c', Path(__file__).read_text(), '_remote', root,
                          fingerprint, str(int(if_changed)), str(int(args.dry_run)), str(len(payload))])
    with connect_release_ssh(host, user) as ssh:
        stdin, stdout, _ = ssh.exec_command(command, timeout=900)
        status = stdout.readline().strip()
        if status == 'upload' and not args.dry_run:
            stdin.write(payload)
            stdin.flush()
            stdin.channel.shutdown_write()
            status = stdout.readline().strip()
        exit_code = stdout.channel.recv_exit_status()
    messages = {
        'fingerprint unchanged': 'Fingerprint matches the live website. Skipped image build and container replacement.',
        'deployment needed': 'Deployment needed. Archive, SSH, Docker, runtime mounts and live health verified.',
        'deployed': 'Website deployed. Local and public health checks passed.',
        'deployed with cleanup pending': 'Website deployed and healthy. Old image or container cleanup needs attention.',
    }
    if exit_code != 0 or status not in messages:
        raise DeploymentError(safe_remote_error(status.removeprefix('failure: ')))
    title = 'Website dry run' if args.dry_run else 'Website deployment'
    summary = f'{title} · {messages[status]}\n\nCode fingerprint `{fingerprint}`'
    print(summary, flush=True)
    if path := os.getenv('GITHUB_STEP_SUMMARY'):
        with Path(path).open('a') as handle:
            handle.write(f'### {summary}\n')


def interrupted(signum, frame):
    raise DeploymentError('Website deployment interrupted')


if __name__ == '__main__':
    is_remote = sys.argv[1:2] == ['_remote']
    try:
        if is_remote:
            signal.signal(signal.SIGTERM, interrupted)
            signal.signal(signal.SIGHUP, interrupted)
            print(remote(*sys.argv[2:]), flush=True)
        else:
            cli()
    except DeploymentError as error:
        details = safe_remote_error(str(error)) if is_remote else str(error)
        message = f'failure: {details}'
        print(message, flush=True)
        if not is_remote and (path := os.getenv('GITHUB_STEP_SUMMARY')):
            with Path(path).open('a') as handle:
                handle.write(f'### Website deployment failed\n\n{error}\n')
        sys.exit(1)
    except Exception:
        print('failure: Website deployment could not finish', flush=True)
        sys.exit(1)
