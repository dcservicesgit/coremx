#!/usr/bin/env python3
"""Archive committed-source hashes and optionally verify the lab's deployed modules."""
import argparse
import datetime
import hashlib
import json
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[2]
EVIDENCE = ROOT / '.cache/live-acceptance/windows'
STAGE = EVIDENCE / 'staged-product'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--deployed-sha256', type=Path)
    parser.add_argument('--readiness', type=Path)
    args = parser.parse_args()
    assert (STAGE / '.owner').read_text().strip() == 'coremx-outlook-20261115', 'Wrong stage owner'
    manifest = json.loads((STAGE / 'inputs.json').read_text())
    revision = subprocess.check_output(['git', '-C', str(ROOT), 'rev-parse', 'HEAD'], text=True).strip()
    assert manifest.get('sourceCommit', revision) == revision, 'Preserve the frozen stage revision; restage before verifying a newer commit'
    manifest['sourceCommit'] = revision
    manifest['moduleSources'] = {}
    for name, expected in manifest['sha256'].items():
        assert re.fullmatch(r'[a-zA-Z0-9_-]+\.js', name), 'Unexpected module name'
        override = name.startswith('mapi') or name in ('health.js','calendar-codec.js','pim-body.js','calendar.js', 'store.js', 'http.js', 'webmail.js', 'outbox.js', 'mime.js', 'mail.js', 'search.js', 'activesync.js', 'message-flags.js')
        source = revision if override else manifest['baseline']
        data = subprocess.check_output(['git', '-C', str(ROOT), 'show', f'{source}:server/coremx/{name}'])
        assert hashlib.sha256(data).hexdigest() == expected, f'Committed source mismatch: {name}'
        assert hashlib.sha256((STAGE / 'coremx' / name).read_bytes()).hexdigest() == expected, f'Frozen module mismatch: {name}'
        manifest['moduleSources'][name] = source
    archive = EVIDENCE / 'stage-manifests'
    archive.mkdir(mode=0o700, exist_ok=True)
    target = archive / (revision + '.json')
    if target.exists():
        assert json.loads(target.read_text()) == manifest, 'Preserve the immutable stage manifest'
    else:
        target.write_text(json.dumps(manifest, indent=2) + '\n')
        target.chmod(0o600)
    if args.deployed_sha256:
        actual = {}
        for line in args.deployed_sha256.read_text().splitlines():
            digest, path = line.split(None, 1)
            name = Path(path).name
            assert re.fullmatch(r'[0-9a-f]{64}', digest) and name not in actual, 'Invalid deployed hash evidence'
            actual[name] = digest
        assert actual == manifest['sha256'], 'Deployed modules differ from the frozen committed stage'
        proof = {'sourceCommit': revision, 'at': datetime.datetime.now(datetime.timezone.utc).isoformat(),
                 'moduleCount': len(actual), 'allModuleHashesMatch': True,
                 'deployedSha256Evidence': args.deployed_sha256.name}
        if args.readiness:
            ready = False
            for line in args.readiness.read_text().splitlines():
                try:
                    result = json.loads(line)
                    ready |= all(result.get(key) is True for key in ('ready', 'storage', 'submission'))
                except (ValueError, AttributeError):
                    pass
            assert ready, 'Successful strict readiness evidence required'
            proof['strictReadinessEvidence'] = args.readiness.name
        deployed = archive / (revision + '-deployed.json')
        if deployed.exists():
            previous = json.loads(deployed.read_text())
            assert previous['sourceCommit'] == revision and previous['allModuleHashesMatch'] is True, 'Preserve prior deployment evidence'
        else:
            deployed.write_text(json.dumps(proof, indent=2) + '\n')
            deployed.chmod(0o600)
    elif args.readiness:
        raise ValueError('Readiness must accompany deployed hash verification')
    print(json.dumps({'sourceCommit': revision, 'moduleCount': len(manifest['sha256']),
                      'deployedVerified': bool(args.deployed_sha256)}))


if __name__ == '__main__':
    main()
