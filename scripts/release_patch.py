# /// script
# requires-python = ">=3.11"
# dependencies = ["paramiko>=3.5,<5"]
# ///
"""Build, validate, and publish a BiliMusic release or platform patch."""
import argparse
import datetime
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
import uuid
from collections import Counter
from pathlib import Path, PurePosixPath

import publish_release
import release_ohos_toolchain
from prepare_release import prepare
from release_build import ANDROID, TARGETS, build_target, checked_android_signature, local_plugin_roots, package_target, target_package_ids
from release_changelog import ROOT
from release_packages import ANDROID_CERTIFICATE, ANDROID_LARGE_IDS, digest, license_name, package_ids, require, stable_version, validate_ios_acl, verify_native

PRESETS = {
    'car': ('android-large',),
    'android-phone': ANDROID[:1],
    'android-all': ANDROID,
    'windows': ('windows', 'windows-arm64'),
    'linux': ('linux-x64',),
    'mac': ('mac',),
    'mac-intel': ('mac-intel',),
    'ios': ('ios',),
    'ohos': ('ohos',),
    'cloud-all': tuple(TARGETS),
    'all': tuple(TARGETS),
}
ALIASES = {'windows-x64': 'windows', 'mac-arm64': 'mac', 'harmony': 'ohos'}
DESKTOP_RUNNERS = {'mac': ('macos-15', 'dmg'), 'mac-intel': ('macos-15-intel', 'dmg'),
                   'windows': ('windows-latest', 'nsis'), 'windows-arm64': ('windows-11-arm', 'nsis'),
                   'linux-x64': ('ubuntu-22.04', 'appimage,deb')}


def target_ids(value):
    targets = PRESETS.get(value, tuple(ALIASES.get(item.strip(), item.strip()) for item in value.split(',')))
    require(targets and len(targets) == len(set(targets)) and all(target in TARGETS for target in targets),
            'Use a release target preset or a comma-separated list of distinct target IDs')
    return targets


def package_id_set(targets):
    return {key for target in targets for key in target_package_ids(target)}


def matrices(targets):
    android, desktop = [], []
    for target in targets:
        _, arch, rust, _ = TARGETS[target]
        if target in ANDROID:
            android.append({'id': target, 'rust': rust})
        if target in DESKTOP_RUNNERS:
            os_name, bundle = DESKTOP_RUNNERS[target]
            desktop.append({'id': target, 'arch': arch, 'rust': rust, 'os': os_name, 'bundle': bundle})
    return android, desktop


def build_number(value, manifest, targets, version):
    selected = package_id_set(targets)
    current, planned = stable_version(manifest['version']), stable_version(version)
    require(planned >= current, 'Refusing a version downgrade')
    if planned > current:
        require(selected == package_id_set(TARGETS), 'A new version requires all 9 targets and 11 release entries')
        require(value in ('auto', '1'), 'A new version requires build auto or 1')
        return 1, 0
    entries = {p['id']: p for p in manifest['platforms'] if p.get('version', manifest['version']) == version}
    require(manifest['version'] == version and selected <= entries.keys(),
            'A patch requires the current published version and matching targets')
    prior = [entries[key].get('build', 1) for key in selected]
    require(all(type(build) is int and 0 <= build <= 50 for build in prior), 'Invalid published build number')
    minimum = max(1, *prior)
    require(value == 'auto' or re.fullmatch(r'(?:[1-9]|[1-4][0-9]|50)', value), 'Use auto or a build number from 1 to 50')
    result = minimum + 1 if value == 'auto' else int(value)
    require(minimum < result <= 50, f'Patch build must exceed the selected platforms’ current build {minimum} and stay within 1–50')
    return result, max(prior)


def read_json(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def public_manifest(endpoint, fallback, allow_fallback):
    try:
        request = urllib.request.Request('https://bilimusic.cn' + endpoint, headers={'Cache-Control': 'no-cache', 'User-Agent': 'BiliMusic-release-patch'})
        with urllib.request.urlopen(request, timeout=20) as response:
            require(response.url == request.full_url, 'Unexpected release manifest redirect')
            result = json.load(response)
            require(isinstance(result, dict), 'Invalid public release manifest')
            return result
    except (OSError, ValueError):
        require(allow_fallback, 'Cannot read the live release manifest: ' + endpoint)
        print('Using checked-in baseline for ' + endpoint, flush=True)
        return read_json(ROOT / 'website' / fallback)


def deployment(env, path=None):
    values = [env.get(key) for key in ('RELEASE_SSH_HOST', 'RELEASE_SSH_USER', 'RELEASE_SITE_ROOT')]
    if not all(values):
        path = path or Path.home() / '.config/BiliMusic/plugin-signing/deploy.json'
        if path.exists():
            try:
                info = path.lstat()
                require(stat.S_ISREG(info.st_mode) and info.st_mode & 0o077 == 0, 'Insecure deployment configuration permissions')
                config = read_json(path)
                user, sep, host = config.get('websiteSsh', '').rpartition('@')
                values = [values[0] or (host if sep else host or None), values[1] or user, values[2] or config.get('websiteRoot')]
            except (OSError, ValueError, AttributeError):
                raise ValueError('Check deploy.json format and permissions (0600)') from None
    return tuple(values)


def source_commit():
    return subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()


def resolve_staged_source(value, source):
    if not value:
        return ''
    result = source if value == 'head' else value
    require(re.fullmatch(r'[a-f0-9]{40}', result) and result == source,
            '--prebuilt-ohos must be head or the exact 40-character checkout SHA')
    return result


def staged_ohos_path(version, source):
    stable_version(version)
    require(re.fullmatch(r'[a-f0-9]{40}', source), 'Invalid staged HarmonyOS commit SHA')
    return PurePosixPath('/opt/bilimusic-release-staging', version, source, 'patch-ohos')


def staged_ohos_files(version):
    name = f'BiliMusic_{version}_{TARGETS["ohos"][3]["ohos"]}'
    return {'build-info.json': 64 * 1024, 'THIRD_PARTY_LICENSES-ohos.json': 10 * 1024 * 1024,
            name: 100_000_000}


def validate_staged_ohos(directory, version, source):
    files = staged_ohos_files(version)
    require(directory.is_dir() and not directory.is_symlink()
            and {item.name for item in directory.iterdir()} == files.keys(),
            'Expected the exact patch-ohos artifact files')
    for name, limit in files.items():
        info = (directory / name).lstat()
        require(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= limit, 'Invalid staged HarmonyOS file: ' + name)
    metadata = read_json(directory / 'build-info.json')
    require((metadata['version'], metadata['source'], metadata.get('target')) == (version, source, 'ohos')
            and len(metadata['platforms']) == 1, 'Staged HarmonyOS artifact does not match the checkout')
    package = metadata['platforms'][0]
    name = next(name for name in files if name.endswith('.hap'))
    path = directory / name
    require((package['platform'], package['architecture'], package['file'], package['version'], package['source'])
            == ('HarmonyOS NEXT', 'arm64', name, version, source), 'Invalid staged HarmonyOS package metadata')
    require(type(package['build']) is int and 1 <= package['build'] <= 50
            and (package['bytes'], package['sha256']) == (path.stat().st_size, digest(path)),
            'Staged HarmonyOS build number, size or SHA-256 is invalid')
    notice = read_json(directory / 'THIRD_PARTY_LICENSES-ohos.json')
    require((notice['version'], notice['sourceCommit']) == (version, source), 'Staged HarmonyOS dependency notices mismatch')
    verify_native(path, package['platform'], version, ANDROID_CERTIFICATE, package['architecture'], package['build'])


def check_staging_directories(sftp, path, create=False):
    for part in [*reversed(path.parents), path]:
        if part == PurePosixPath('/'):
            continue
        try:
            info = sftp.lstat(str(part))
        except FileNotFoundError:
            if not create or part == PurePosixPath('/opt'):
                raise
            try:
                sftp.mkdir(str(part), mode=0o700)
            except OSError:
                # A concurrent upload may have created the parent.
                pass
            info = sftp.lstat(str(part))
        require(stat.S_ISDIR(info.st_mode) and (part == PurePosixPath('/opt') or info.st_mode & 0o022 == 0),
                'Unsafe release staging directory: ' + str(part))


def staged_remote_files(sftp, path, files):
    entries = {entry.filename: entry for entry in sftp.listdir_attr(str(path))}
    require(entries.keys() == files.keys(), 'Unexpected files in staged HarmonyOS directory')
    for name, limit in files.items():
        entry = entries[name]
        require(stat.S_ISREG(entry.st_mode) and 0 < entry.st_size <= limit, 'Invalid staged HarmonyOS file: ' + name)


def transfer_staged_ohos(args, version, source):
    requested = resolve_staged_source(args.prebuilt_ohos or 'head', source)
    if os.getenv('GITHUB_ACTIONS') == 'true':
        require(requested == os.getenv('GITHUB_SHA'), 'Checkout does not match the workflow source')
    path = staged_ohos_path(version, requested)
    files = staged_ohos_files(version)
    local = args.staged_dir.absolute()
    if args.upload_staged_target:
        validate_staged_ohos(local, version, source)
    else:
        require(not os.path.lexists(local), 'Staged artifact output already exists')
    host, user, _ = deployment(os.environ)
    require(host and user, 'Configure release SSH host and user')
    with publish_release.connect_release_ssh(host, user) as ssh, ssh.open_sftp() as sftp:
        sftp.get_channel().settimeout(120)
        if args.upload_staged_target:
            check_staging_directories(sftp, path.parent, create=True)
            temporary = path.with_name('.upload-' + uuid.uuid4().hex)
            sftp.mkdir(str(temporary), mode=0o700)
            written = []
            try:
                for name in files:
                    remote = str(temporary / name)
                    written.append(remote)
                    sftp.put(str(local / name), remote, confirm=True)
                    sftp.chmod(remote, 0o600)
                # SFTP rename only succeeds when the destination does not exist.
                sftp.rename(str(temporary), str(path))
            except Exception:
                for remote in written:
                    try:
                        sftp.remove(remote)
                    except FileNotFoundError:
                        pass
                sftp.rmdir(str(temporary))
                raise
        else:
            check_staging_directories(sftp, path)
            staged_remote_files(sftp, path, files)
            local.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(dir=local.parent) as directory:
                fragment = Path(directory) / 'patch-ohos'
                fragment.mkdir()
                for name in files:
                    sftp.get(str(path / name), str(fragment / name))
                validate_staged_ohos(fragment, version, source)
                require(not os.path.lexists(local), 'Staged artifact output already exists')
                fragment.rename(local)
    print(f'{"Uploaded" if args.upload_staged_target else "Fetched"} staged HarmonyOS artifact {path}', flush=True)


def cleanup_staged_ohos(host, user, version, source):
    path = staged_ohos_path(version, source)
    files = staged_ohos_files(version)
    with publish_release.connect_release_ssh(host, user) as ssh, ssh.open_sftp() as sftp:
        sftp.get_channel().settimeout(120)
        try:
            check_staging_directories(sftp, path)
        except FileNotFoundError:
            return
        # Retrying cleanup after a partial deletion is safe. Never recurse.
        entries = sftp.listdir_attr(str(path))
        require(all(entry.filename in files and stat.S_ISREG(entry.st_mode) for entry in entries),
                'Unexpected files in staged HarmonyOS directory')
        for entry in entries:
            sftp.remove(str(path / entry.filename))
        sftp.rmdir(str(path))
    print(f'Cleaned staged HarmonyOS artifact {path}', flush=True)


def copy_verified(source, destination):
    require(source.is_file() and not source.is_symlink(), 'Missing package input: ' + source.name)
    if not destination.exists():
        try:
            os.link(source, destination)
        except OSError:
            shutil.copy2(source, destination)
    else:
        require(digest(source) == digest(destination), 'Conflicting build artifact: ' + source.name)


def collect_artifacts(directory, destination, targets, version, build, source):
    directory = Path(directory)
    if (directory / 'build-info.json').exists():
        locations = [(directory, read_json(directory / 'build-info.json'))]
    else:
        locations = []
        for target in targets:
            fragment = directory / ('patch-' + target)
            metadata = read_json(fragment / 'build-info.json')
            require(metadata.get('target') == target
                    and {key for p in metadata['platforms'] for key in package_ids(p)} == set(target_package_ids(target)),
                    'Artifact does not match planned target: ' + target)
            locations.append((fragment, metadata))
        require({p.name for p in directory.glob('patch-*')} == {'patch-' + t for t in targets}, 'Unexpected build artifact')
    combined = [package for _, metadata in locations for package in metadata['platforms']]
    keys = [key for package in combined for key in package_ids(package)]
    require(set(keys) == package_id_set(targets) and len(keys) == len(set(keys)), 'Build artifacts must match the requested target set')
    if 'android-large' in targets:
        require(any(package_ids(package) == ANDROID_LARGE_IDS for package in combined),
                'The large-screen release requires one universal APK for both update IDs')
    destination.mkdir(exist_ok=False)
    for fragment, metadata in locations:
        require((metadata['version'], metadata['source']) == (version, source), 'Artifact source or version differs from the release plan')
        for package in metadata['platforms']:
            require((package['version'], package['source'], package['build']) == (version, source, build), 'Package source, version or build differs from the release plan')
            name = package['file']
            require(re.fullmatch(r'BiliMusic_[\w.-]+', name), 'Unsafe build artifact name')
            original = fragment / name
            require(original.is_file() and original.stat().st_size == package['bytes'] and digest(original) == package['sha256'],
                    'Package size or SHA-256 differs from build metadata: ' + name)
            if name.endswith('.apk'):
                checked_android_signature(original)
            copy_verified(original, destination / name)
            notice = license_name(package, metadata['platforms'])
            if metadata.get('target'):
                notice = 'THIRD_PARTY_LICENSES-' + package_ids(package)[0] + '.json'
            copy_verified(fragment / notice, destination / license_name(package, combined))
            if 'ios' in package_ids(package):
                acl = fragment / 'ios-bridge-acl.json'
                if metadata.get('target') == 'ios' or acl.exists():
                    validate_ios_acl(acl, package)
                    copy_verified(acl, destination / acl.name)
            if name.endswith('.dmg'):
                ota = original.with_suffix('.app.tar.gz')
                copy_verified(ota, destination / ota.name)
                copy_verified(Path(str(ota) + '.sig'), destination / (ota.name + '.sig'))
            if name.endswith('.exe'):
                copy_verified(Path(str(original) + '.sig'), destination / (name + '.sig'))
    copy_verified(ROOT / 'THIRD_PARTY_NOTICES.md', destination / 'THIRD_PARTY_NOTICES.md')
    copy_verified(ROOT / 'licenses/qrc-codec-MIT.txt', destination / 'qrc-codec-MIT.txt')
    recorded_at = subprocess.check_output(['git', 'show', '-s', '--format=%cI', source], cwd=ROOT, text=True).strip()
    publish_release.save_json(destination / 'build-info.json',
                              {'version': version, 'source': source, 'platforms': combined, 'packagedAt': recorded_at,
                               'validation': {'androidCertificateSha256': ANDROID_CERTIFICATE}})


def feedback_preview(bundle, feedback_id):
    build = read_json(bundle / 'build-info.json')
    manifest = read_json(bundle / 'candidate-releases.json')
    number = build['platforms'][0]['build']
    version = build['version']
    selected = {key for p in build['platforms'] for key in package_ids(p)}
    summaries = dict.fromkeys(change['text'] for note in manifest.get('updateNotes', [])
                              if note['version'] == version and any(note['builds'].get(key) == number for key in selected)
                              for change in note['changes'])
    summary = '；'.join(list(summaries)[:3]) if summaries else '此构建包含本轮修复与内部维护。'
    body = f'感谢你的反馈！相关更新已随 BiliMusic {version}.{number} 发布。更新摘要：{summary}\n可以在应用内检查更新，或前往 https://bilimusic.cn/ 下载对应安装包。若问题仍然存在，欢迎继续回复。'
    reply_id = uuid.uuid5(uuid.NAMESPACE_URL, f'https://bilimusic.cn/{feedback_id}/{version}/{build["packageRevision"]}')
    return {'id': str(feedback_id), 'replyId': str(reply_id), 'reply': body}


def feedback_writeback(host, user, payload, dry_run):
    ssh = publish_release.connect_release_ssh(host, user)
    try:
        stdin, stdout, stderr = ssh.exec_command('docker exec -i bilimusic-site node --input-type=module', timeout=30)
        script = Path(__file__).with_name('release_feedback.mjs').read_text()
        stdin.write(script + '\nawait runFeedback(' + json.dumps(dict(payload, dryRun=dry_run), ensure_ascii=True) + ')\n')
        stdin.flush()
        stdin.channel.shutdown_write()
        result = stdout.read()
        stderr.read()
        require(stdout.channel.recv_exit_status() == 0, 'Feedback check failed. Verify the feedback UUID, tracking and the website database service.')
        status = json.loads(result)['feedback']
        require(status in (('read-only',) if dry_run else ('resolved', 'already-resolved-by-this-release')), 'Unexpected feedback result')
        print(json.dumps({'feedback': status, **({'replyPreview': payload['reply']} if dry_run else {})}, ensure_ascii=False), flush=True)
    finally:
        ssh.close()


def summarize(markdown):
    print(markdown, flush=True)
    if path := os.getenv('GITHUB_STEP_SUMMARY'):
        with Path(path).open('a', encoding='utf-8') as handle:
            handle.write(markdown + '\n')


def publication_summary(report):
    capacity = report['giteeCapacity']
    checks = Counter((item['channel'], item['verification']) for item in report['downloads'])
    rows = '\n'.join(f'| {channel} | {method} | {count} |' for (channel, method), count in sorted(checks.items()))
    removed = report['removedSupersededBinaries']
    files = '\n'.join(f'- `{item["file"]}`' for item in removed)
    return (f'### 发布报告\n\n源码 `{report["source"]}`\n\n'
            f'官网 APK 直链已核验 {len(report["websiteDownloads"])} 个。'
            f'下载清单已核验 {len(report["publicManifests"]["urls"])} 处，更新清单已核验 {len(report["updaterPublic"]["urls"])} 处。\n\n'
            '| 来源 | 公开下载校验 | 数量 |\n| --- | --- | ---: |\n' + rows + '\n\n'
            f'Gitee 附件上传前 {capacity["releaseAttachmentBytes"]:,} B，预计新增 {capacity["additionalBytes"]:,} B。'
            f'已清理 {len(removed)} 个失效附件。\n' + files)


def publisher_args(args, bundle, host, user, root):
    switches = ['--bundle', str(bundle), '--site-root', root or '/opt/bilimusic-site']
    if args.dry_run:
        switches += ['--preflight-only']
    else:
        require(host and user and root, 'Configure release SSH host, user and site root')
        switches += ['--ssh-host', host, '--ssh-user', user, '--prune-gitee-stale']
        if os.getenv('GITHUB_ACTIONS') == 'true':
            switches += ['--github-upload-local']
    for name in ('verify_all_unchanged', 'strict_github_full_download', 'full_download_audit'):
        if getattr(args, name):
            switches.append('--' + name.replace('_', '-'))
    return publish_release.parse_args(switches)


def publish_patch(args, bundle):
    arguments = deployment(os.environ)
    host, user, _ = arguments
    preview = feedback_preview(bundle, args.feedback) if args.feedback else None
    if preview or os.getenv('GITHUB_ACTIONS') == 'true':
        require(host and user, 'Configure release SSH host and user')
        if preview:
            feedback_writeback(host, user, preview, True)
        else:
            ssh = publish_release.connect_release_ssh(host, user)
            ssh.close()
            print('Release SSH connection verified', flush=True)
    with publish_release.timed_stage('releasePreflight' if args.dry_run else 'publishPatch'):
        report = publish_release.local_main(publisher_args(args, bundle, *arguments))
    if args.dry_run:
        summary = f'Gitee 容量预检通过。现有 {report["releaseAttachmentBytes"]:,} B，新增 {report["additionalBytes"]:,} B，预计合计 {report["projectedBytes"]:,} B。'
        if tags := report.get('wouldPruneReleases'):
            summary += f'正式发布时需先清理 {", ".join(tags)} 的失效附件。共可回收 {report["reclaimableBytes"]:,} B。'
        summarize(summary)
    else:
        if (bundle / 'staged-ohos.json').exists():
            staged = read_json(bundle / 'staged-ohos.json')
            complete = report['complete']
            require((staged['version'], staged['source']) == (complete['version'], complete['source']),
                    'Published release does not match the staged HarmonyOS package')
            try:
                cleanup_staged_ohos(host, user, staged['version'], staged['source'])
            except (OSError, ValueError, RuntimeError) as error:
                raise RuntimeError('Release is published, but staged HarmonyOS cleanup failed. Resume the candidate to retry cleanup.') from error
        summarize(publication_summary(report))
        if preview:
            feedback_writeback(host, user, preview, False)
            summarize('已处理关联反馈。')


def main(args):
    if args.fetch_ohos_toolchain or args.install_ohos_toolchain:
        host, user, _ = deployment(os.environ)
        if args.fetch_ohos_toolchain:
            release_ohos_toolchain.fetch_toolchain(args.fetch_ohos_toolchain, host, user)
        else:
            cache, destination = args.install_ohos_toolchain
            release_ohos_toolchain.install_toolchain(cache, destination, host, user)
        return
    version = read_json(ROOT / 'package.json')['version']
    source = source_commit()
    if args.upload_staged_target or args.fetch_staged_target:
        require(args.staged_dir is not None, 'A staging transfer needs --staged-dir')
        transfer_staged_ohos(args, version, source)
        return
    if args.build_target or args.package_target:
        require(args.output and re.fullmatch(r'(?:[1-9]|[1-4][0-9]|50)', args.build), 'Target build needs --build N and --output')
        target, build = args.build_target or args.package_target, int(args.build)
        if args.build_target:
            build_target(target, version, build)
        if args.package_target:
            package_target(target, version, build, source, args.output.resolve(), args.notice.resolve() if args.notice else None)
        return
    if args.resume_bundle:
        require(not args.prebuilt_ohos, 'A resume uses the staged source recorded in the candidate')
        publish_patch(args, args.resume_bundle)
        return
    targets = target_ids(args.targets)
    staged_source = resolve_staged_source(args.prebuilt_ohos, source)
    require(not staged_source or 'ohos' in targets, '--prebuilt-ohos requires the ohos target')
    cloud = os.getenv('GITHUB_ACTIONS') == 'true'
    if cloud:
        require(source == os.getenv('GITHUB_SHA'), 'Checkout does not match the workflow source')
    local_fallback = os.getenv('GITHUB_ACTIONS') != 'true' and (args.dry_run or args.plan_only)
    previous = public_manifest('/api/v1/releases', 'releases.json', local_fallback)
    build, before = build_number(args.build, previous, targets, version)
    if args.plan_only:
        android, desktop = matrices(targets)
        details = {'android': android, 'desktop': desktop,
                   'build': build, 'current': before, 'version': version, 'source': source,
                   'target_count': len(targets), 'entries': len(package_id_set(targets)),
                   'macos_verify': bool({'mac', 'mac-intel'} & set(targets)),
                   'ios': 'ios' in targets, 'ohos': 'ohos' in targets and not staged_source,
                   'prebuilt_ohos': staged_source, 'baseline': publish_release.fingerprint(previous)}
        if output := os.getenv('GITHUB_OUTPUT'):
            with Path(output).open('a', encoding='utf-8') as handle:
                for key, value in details.items():
                    handle.write(f'{key}={value if isinstance(value, str) else json.dumps(value, separators=(",", ":"))}\n')
        before_label = f'{version}.{before}' if previous['version'] == version else previous['version']
        summarize(f'### 发布计划\n\nBiliMusic {before_label} → {version}.{build} · {", ".join(targets)}')
        print(json.dumps(details), flush=True)
        return
    if args.baseline_digest:
        require(publish_release.fingerprint(previous) == args.baseline_digest, 'Live release changed since the cloud planning job')
    require(not subprocess.check_output(['git', 'status', '--porcelain', '--untracked-files=no'], cwd=ROOT, text=True).strip(),
            'Commit changes before packaging so the release records its exact source')
    updater = public_manifest('/api/updater', 'updater.json', local_fallback) if previous['version'] == version else None
    scope = args.targets if args.targets in PRESETS else '-'.join(targets)
    if len(scope) > 25:
        scope = publish_release.fingerprint(targets)[:12]
    revision = f'build{build}-{scope}'
    default_output = ROOT / 'artifacts/release-patch' / f'{version}-{revision}-{source[:12]}'
    work = (args.output or default_output).resolve()
    if work.exists() and any(work.iterdir()):
        require(args.output is None, 'Output already exists. Use a new directory or --resume-bundle.')
        # Each fresh run may rebuild; preserve any prior bundles for inspection and resumption.
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%d-%H%M%S-%f')
        work = work.with_name(work.name + '-' + stamp)
    work.mkdir(parents=True, exist_ok=True)
    fragments = args.prebuilt_dir
    if staged_source:
        require(fragments is not None, '--prebuilt-ohos publication requires --prebuilt-dir')
    if fragments is None:
        local_plugin_roots()
        fragments = work / 'artifacts'
        # The existing mobile build entry points stamp tracked Tauri configs.
        configs = [ROOT / 'src-tauri' / f'tauri.{name}.conf.json'
                   for name, target in [('android', 'android'), ('ios', 'ios')] if target in targets]
        original_configs = {path: path.read_bytes() for path in configs}
        try:
            for target in targets:
                with publish_release.timed_stage('build-' + target):
                    build_target(target, version, build)
                    package_target(target, version, build, source, fragments / ('patch-' + target))
        finally:
            for path, data in original_configs.items():
                if path.read_bytes() != data:
                    path.write_bytes(data)
    aggregate = work / 'packages'
    collect_artifacts(fragments, aggregate, targets, version, build, source)
    bundle = prepare(aggregate, previous, None, work / 'bundle', revision, previous, updater)
    if staged_source:
        publish_release.save_json(bundle / 'staged-ohos.json', {'source': staged_source, 'version': version})
    candidate = read_json(bundle / 'candidate-releases.json')
    selected = package_id_set(targets)
    previous_builds = {p['id']: p.get('build', 1) for p in previous['platforms']} if previous['version'] == version else dict.fromkeys(selected, 0)
    package_rows = '\n'.join(f'- `{p["id"]}` · build {previous_builds[p["id"]]} → {p["build"]} · {p["size"]:,} B · `{p["file"]}`'
                             for p in candidate['platforms'] if p['id'] in selected)
    summarize(f'### {"Dry run" if args.dry_run else "正式发布"} · BiliMusic {version}.{build}\n\n'
              f'{package_rows}\n\n其余 {len(candidate["platforms"]) - len(selected)} 个平台沿用线上清单。')
    print(f'Candidate bundle: {bundle}', flush=True)
    publish_patch(args, bundle)


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--targets', default='car')
    parser.add_argument('--build', default='auto')
    parser.add_argument('--prebuilt-dir', type=Path)
    parser.add_argument('--prebuilt-ohos', default='', help='Commit SHA or head identifying a staged HarmonyOS package')
    parser.add_argument('--staged-dir', type=Path, help='Local patch-ohos fragment directory')
    parser.add_argument('--feedback', type=uuid.UUID)
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--output', type=Path)
    parser.add_argument('--resume-bundle', type=Path)
    parser.add_argument('--plan-only', action='store_true')
    parser.add_argument('--baseline-digest', help=argparse.SUPPRESS)
    target = parser.add_mutually_exclusive_group()
    target.add_argument('--build-target', choices=TARGETS, help=argparse.SUPPRESS)
    target.add_argument('--fetch-staged-target', choices=['ohos'])
    target.add_argument('--upload-staged-target', choices=['ohos'])
    target.add_argument('--package-target', choices=TARGETS, help=argparse.SUPPRESS)
    target.add_argument('--fetch-ohos-toolchain', type=Path, metavar='ARCHIVE')
    target.add_argument('--install-ohos-toolchain', nargs=2, type=Path, metavar=('CACHE', 'DESTINATION'))
    parser.add_argument('--notice', type=Path, help=argparse.SUPPRESS)
    publish_release.add_verification_arguments(parser)
    return parser.parse_args(argv)


if __name__ == '__main__':
    try:
        main(parse_args())
    except subprocess.CalledProcessError:
        sys.exit('Release command failed. See the preceding stage output.')
    except (OSError, ValueError, RuntimeError) as error:
        if isinstance(error, OSError):
            sys.exit('Release I/O failed. Check the selected artifacts, network and deployment configuration.')
        sys.exit(str(error))
