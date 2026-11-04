#!/usr/bin/env python3
"""Disk preflight and retention for explicitly marked daily backups."""
import argparse
import hashlib
from pathlib import Path
import re
import shutil
import subprocess


def preflight(data, source):
    paths = [data / name for name in ('workspaces', 'users', 'manager', 'secrets', 'caddy')]
    paths += [source, data / 'postgres']
    size = sum(int(subprocess.check_output(['du', '-sb', str(p)]).split()[0])
               for p in paths if p.exists())
    required = size * 11 // 10 + 5 * 1024**3
    free = shutil.disk_usage(data).free
    if free < required:
        raise RuntimeError(f'Backup refused before stopping services: free={free}, required={required} bytes (includes 5 GiB reserve)')
    print(f'Backup disk preflight OK: free={free}, required={required} bytes')


def daily_archives(directory):
    result = []
    for marker in directory.glob('*.daily'):
        stem = marker.name[:-6]
        if not re.fullmatch(r'\d{8}T\d{6}Z', stem) or marker.is_symlink():
            continue
        archive, checksum = directory / (stem + '.tar.gpg'), directory / (stem + '.sha256')
        if all(p.is_file() and not p.is_symlink() for p in (archive, checksum)):
            result.append((archive, checksum, marker))
    return sorted(result, key=lambda entry: entry[0].name, reverse=True)


def prune(directory, keep=7):
    if keep < 1:
        raise ValueError('At least one daily backup must be retained')
    archives = daily_archives(directory)
    if len(archives) <= keep:
        return
    # Refuse deletion unless all retained copies have matching checksums.
    for archive, checksum, _ in archives[:keep]:
        expected = checksum.read_text().split()[0]
        if not re.fullmatch(r'[0-9a-f]{64}', expected):
            raise RuntimeError(f'Invalid checksum: {checksum.name}')
        with archive.open('rb') as stream:
            actual = hashlib.file_digest(stream, 'sha256').hexdigest()
        if actual != expected:
            raise RuntimeError(f'Checksum mismatch: {archive.name}; retention cancelled')
    freed = 0
    for archive, checksum, marker in archives[keep:]:
        freed += archive.stat().st_size
        archive.unlink()
        checksum.unlink()
        marker.unlink()
        print(f'Removed older daily backup: {archive.name}', flush=True)
    print(f'Daily retention: kept={keep}, removed={len(archives)-keep}, freed={freed} bytes')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['preflight', 'prune'])
    parser.add_argument('--data-root', type=Path, default=Path('/srv/smaartex-code'))
    parser.add_argument('--source-root', type=Path, default=Path('/opt/smaartex-code'))
    args = parser.parse_args()
    if args.action == 'preflight':
        preflight(args.data_root, args.source_root)
    else:
        prune(args.data_root / 'backups')
