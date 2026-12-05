#!/usr/bin/env python3
"""Acquire pinned upstream skill DATA; never run upstream installers, hooks or scripts.
Python 3.10+. Default and release packs: Nature + license-filtered Scientific. Academic Research Skills (ARS)
acquisition remains development-only and requires an explicit license acknowledgment.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import tarfile
import tempfile
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
LOCK = ROOT / 'packages/shared/src/research-skill-sources.json'
DEST = ROOT / 'packages/desktop/resources/research-skills'
CACHE = ROOT / '.local/research-skill-cache'
MAX_ARCHIVE = 350 * 1024 * 1024
MAX_EXTRACTED = 150 * 1024 * 1024


def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def selected_skills(source, acknowledge=False):
    if source['id'] == 'academic':
        if not acknowledge:
            raise ValueError('ARS requires --acknowledge-noncommercial or --acknowledge-commercial-permission. The latter records your existing separate permission; it does not grant a license or authorize redistribution.')
        return source['skills']
    return [skill for skill in source['skills'] if skill['bundled']]


def cache_archive_path(source, cache_dir=CACHE):
    """Return the deterministic cache path for one lock entry.

    The archive digest is part of the filename as well as the integrity check;
    changing a lock entry therefore cannot accidentally reuse an older archive.
    """
    source_id = source['id']
    commit = source['commit']
    archive_sha = source['archiveSha256']
    if (
        not source_id
        or not commit
        or not archive_sha
        or any(character not in 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-' for character in source_id + commit)
        or len(archive_sha) != 64
        or any(character not in '0123456789abcdef' for character in archive_sha)
    ):
        raise ValueError('Unsafe source cache identity')
    root = Path(cache_dir)
    if root.exists() and (root.is_symlink() or not root.is_dir()):
        raise ValueError(f'Unsafe research skill cache directory: {root}')
    root = root.resolve()
    path = root / f'{source_id}-{commit}-{archive_sha}.tar.gz'
    if not path.resolve().is_relative_to(root) or path.is_symlink():
        raise ValueError(f'Unsafe research skill cache path: {path}')
    return path


def _verify_cached_archive(source, cache_dir):
    path = cache_archive_path(source, cache_dir)
    if path.is_symlink():
        raise ValueError(f'Unsafe cached archive symlink: {path}')
    if not path.exists():
        return path, False
    if not path.is_file():
        raise ValueError(f'Cached archive is not a regular file: {path}')
    if digest(path) != source['archiveSha256']:
        raise ValueError(f'Cached archive checksum mismatch; remove or replace explicitly: {path}')
    return path, True


def _download_archive(source, cache_dir):
    """Fetch and atomically cache one pinned archive, then return its path."""
    path, cached = _verify_cached_archive(source, cache_dir)
    if cached:
        print(f"Using cached {source['id']} @ {source['commit'][:12]}", flush=True)
        return path

    cache_root = path.parent
    cache_root.mkdir(parents=True, exist_ok=True)
    # Keep the temporary file beside the final path so os.replace is atomic on
    # the same filesystem. It is removed automatically if download/validation
    # fails, and the destination is never exposed until the SHA is verified.
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(prefix=f'.{path.name}.', suffix='.tmp', dir=cache_root, delete=False) as stream:
            temporary = Path(stream.name)
            url = f"https://codeload.github.com/{source['repository']}/tar.gz/{source['commit']}"
            print(f"Downloading {source['id']} @ {source['commit'][:12]}", flush=True)
            request = urllib.request.Request(url, headers={'User-Agent': 'Drone-research-skills/1'})
            total = 0
            with urllib.request.urlopen(request, timeout=90) as response:
                while block := response.read(1024 * 1024):
                    total += len(block)
                    if total > MAX_ARCHIVE:
                        raise ValueError('Archive exceeds size limit')
                    stream.write(block)
            stream.flush()
            os.fsync(stream.fileno())
        # Windows cannot replace an open NamedTemporaryFile. Close it before
        # checksum validation and publication, including before failure cleanup.
        if digest(temporary) != source['archiveSha256']:
            raise ValueError('Archive checksum mismatch; refuse unreviewed upstream content')
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    return path


def verify(source, destination, acknowledge=False, for_release=False):
    root = destination / source['id']
    receipt = json.loads((root / '.drone-pack.json').read_text(encoding='utf-8'))
    skills = selected_skills(source, acknowledge or receipt.get('licenseAuthorization') in ('noncommercial', 'separate-permission'))
    expected = [{'name': skill['name'], 'path': skill['path']} for skill in skills]
    if (
        receipt.get('version') != 1
        or receipt.get('commit') != source['commit']
        or receipt.get('archiveSha256') != source['archiveSha256']
        or receipt.get('skills') != expected
    ):
        raise ValueError(f"{source['id']}: missing or stale skill receipt; run skills:sync")
    if source['id'] == 'academic' and (receipt.get('layout') != 'pi-complete-v1' or receipt.get('licenseAuthorization') not in ('noncommercial', 'separate-permission')):
        raise ValueError('ARS Pi layout or license authorization missing')
    # Release basis for ARS is the explicit, recorded licenseAuthorization checked above: 'noncommercial'
    # (the CC BY-NC 4.0 grant to reproduce and Share for NonCommercial purposes; Drone is distributed free of
    # charge for noncommercial use and recipients are bound by the same terms) or 'separate-permission'.
    hashes = receipt.get('files', {})
    for item in expected:
        if item['path'] not in hashes:
            raise ValueError(f"Missing hash for {item['path']}")
    for license_file in source['licenseFiles']:
        if license_file not in hashes:
            raise ValueError(f'Missing license: {license_file}')
    for relative, expected_hash in hashes.items():
        relative_path = PurePosixPath(relative)
        if relative_path.is_absolute() or '..' in relative_path.parts or '\\' in relative or ':' in relative:
            raise ValueError('Unsafe receipt path')
        path = root.joinpath(*relative_path.parts)
        if not path.resolve().is_relative_to(root.resolve()) or path.is_symlink() or not path.is_file() or digest(path) != expected_hash:
            raise ValueError(f'Changed/missing upstream file: {relative}')
    if for_release:
        # Only immutable, receipted source files may leave this checkout.
        actual_files = set()
        canonical_root = root.resolve()
        for path in root.rglob('*'):
            rel = path.relative_to(root)
            if path.is_symlink() or path.resolve() != canonical_root / rel:
                raise ValueError(f'Redirected release resource: {rel}')
            if path.is_file():
                actual_files.add(rel.as_posix())
        extras = actual_files - (set(hashes) | {'.drone-pack.json'})
        if extras:
            raise ValueError(f'Unreceipted release files: {sorted(extras)}')
    for runtime_file in source.get('runtimeFiles', []):
        if hashes.get(runtime_file['path']) != runtime_file['sha256']:
            raise ValueError(f"Unpinned ARS runtime: {runtime_file['path']}")
    return len(expected), len(hashes)


def install(source, destination, acknowledge=False, commercial_permission=False, cache_dir=CACHE, offline=False):
    acknowledge = acknowledge or commercial_permission
    selected = selected_skills(source, acknowledge)
    prefixes = [str(PurePosixPath(skill['path']).parent) + '/' for skill in selected]
    if source['id'] == 'academic':
        # Full ordinary-file repository, not a hand-picked subset. Registration remains explicit.
        prefixes = ['']
    target = destination / source['id']
    if target.exists():
        try:
            count, files = verify(source, destination, acknowledge)
            print(f"{source['id']}: already verified, {count} skills / {files} files")
            return
        except (ValueError, OSError, KeyError):
            raise ValueError(f'{target} exists but is modified or stale. Move it aside explicitly before syncing; no local edits will be overwritten.')
    if offline:
        archive, cached = _verify_cached_archive(source, cache_dir)
        if not cached:
            raise ValueError(f"Offline mode requires a verified cached archive for {source['id']} @ {source['commit'][:12]}")
        print(f"Using cached {source['id']} @ {source['commit'][:12]}", flush=True)
    else:
        archive = _download_archive(source, cache_dir)
    destination.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.skill-stage-', dir=destination) as temporary:
        stage = Path(temporary)
        payload = stage / 'payload'
        payload.mkdir()
        extracted = 0
        hashes = {}
        seen = set()
        with tarfile.open(archive, 'r:gz') as bundle:
            for member in bundle:
                parts = PurePosixPath(member.name).parts
                if not parts or '..' in parts or member.name.startswith('/') or '\\' in member.name or ':' in member.name:
                    raise ValueError('Unsafe archive path')
                relative = '/'.join(parts[1:])
                included = relative in source['licenseFiles'] or any(relative.startswith(prefix) for prefix in prefixes)
                # The host never discovers .claude configuration, commands or extensions here.
                if source['id'] == 'academic' and relative == '.claude/CLAUDE.md':
                    included = True  # referenced documentation only, NOT an agent config path
                if not included or member.isdir():
                    continue
                if source['id'] == 'academic' and member.issym() and relative in {
                    'skills/deep-research', 'skills/academic-paper', 'skills/academic-paper-reviewer', 'skills/academic-pipeline'
                } and member.linkname == '../' + relative.split('/')[-1]:
                    # The Pi manifests use the real root trees. Omit only these redundant facade
                    # symlinks for Windows portability; no executable/config resources are registered.
                    continue
                if not member.isfile():
                    raise ValueError(f'Non-regular file refused: {relative}')
                if relative.casefold() in seen:
                    raise ValueError(f'Duplicate/case-colliding archive path: {relative}')
                seen.add(relative.casefold())
                extracted += member.size
                if member.size > 32 * 1024 * 1024 or extracted > MAX_EXTRACTED:
                    raise ValueError('Extracted files exceed size limit')
                path = payload.joinpath(*PurePosixPath(relative).parts)
                path.parent.mkdir(parents=True, exist_ok=True)
                with bundle.extractfile(member) as input_stream, path.open('wb') as output:
                    shutil.copyfileobj(input_stream, output)
                hashes[relative] = digest(path)
        receipt = {
            'version': 1, 'source': source['id'], 'repository': source['repository'],
            'commit': source['commit'], 'archiveSha256': source['archiveSha256'],
            'license': source['license'], 'noncommercialAcknowledged': source['id'] == 'academic' and acknowledge and not commercial_permission,
            'licenseAuthorization': ('separate-permission' if commercial_permission else 'noncommercial') if source['id'] == 'academic' else 'source-license',
            'layout': 'pi-complete-v1' if source['id'] == 'academic' else 'skills-v1',
            'skills': [{'name': skill['name'], 'path': skill['path']} for skill in selected],
            'files': hashes,
        }
        for required in source['licenseFiles'] + [skill['path'] for skill in selected]:
            if required not in hashes:
                raise ValueError(f'Missing required file in pinned archive: {required}')
        for runtime_file in source.get('runtimeFiles', []):
            if hashes.get(runtime_file['path']) != runtime_file['sha256']:
                raise ValueError(f"Runtime integrity mismatch: {runtime_file['path']}")
        (payload / '.drone-pack.json').write_text(json.dumps(receipt, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        os.rename(payload, target)  # publish the complete staged source, never a partial download
    count, files = verify(source, destination, acknowledge)
    print(f"{source['id']}: verified {count} skills / {files} files; upstream code was not executed")


RELEASE_SOURCES = ('nature', 'scientific', 'anthropic-office', 'openai-bio', 'bioskills')
ALL_SOURCES = (*RELEASE_SOURCES, 'academic')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sources', nargs='+', choices=ALL_SOURCES, default=list(RELEASE_SOURCES))
    authorization = parser.add_mutually_exclusive_group()
    authorization.add_argument('--acknowledge-noncommercial', action='store_true', help='Acknowledge the ARS CC BY-NC 4.0 NonCommercial terms; also the release basis (noncommercial distribution only, recipients are bound by the same terms)')
    authorization.add_argument('--acknowledge-commercial-permission', action='store_true', help='Record that a separately held permission from the upstream author covers this use instead of the noncommercial grant; this flag grants no license')
    parser.add_argument('--cache-dir', type=Path, default=CACHE, help=f'Pinned archive cache directory (default: {CACHE})')
    parser.add_argument('--offline', action='store_true', help='Restore from an existing verified archive cache; refuse network access and missing entries')
    parser.add_argument('--check', action='store_true', help='Offline checksum validation; no downloads or writes')
    parser.add_argument('--for-release', action='store_true', help='Verify the default permissive release sources; academic is development-only. This does not grant rights.')
    args = parser.parse_args()
    if args.for_release and (not args.check or set(args.sources) != set(RELEASE_SOURCES)):
        parser.error(f"--for-release requires --check --sources {' '.join(RELEASE_SOURCES)}")
    lock = json.loads(LOCK.read_text(encoding='utf-8'))
    for source in lock['sources']:
        if source['id'] not in args.sources:
            continue
        if args.check:
            count, files = verify(source, DEST, args.acknowledge_noncommercial, args.for_release)
            basis = ''
            if source['id'] == 'academic':
                receipt = json.loads((DEST / source['id'] / '.drone-pack.json').read_text(encoding='utf-8'))
                basis = f"; license basis: {receipt.get('licenseAuthorization')}"
            print(f"{source['id']}: OK ({count} skills, {files} files{basis})")
        else:
            install(
                source,
                DEST,
                args.acknowledge_noncommercial,
                args.acknowledge_commercial_permission,
                args.cache_dir,
                args.offline,
            )


if __name__ == '__main__':
    main()
