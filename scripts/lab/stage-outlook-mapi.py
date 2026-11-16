#!/usr/bin/env python3
"""Freeze the owned Outlook modules without deploying concurrent mobile work."""
import hashlib
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[2]
DEST = ROOT / '.cache/live-acceptance/windows/staged-product'
BASELINE = 'a475f7e'
OWNER = 'coremx-outlook-20261115'

def main():
    DEST.mkdir(parents=True, exist_ok=True, mode=0o700)
    marker = DEST / '.owner'
    if marker.exists(): assert marker.read_text().strip() == OWNER, 'Wrong stage owner'
    else:
        assert not list(DEST.iterdir()), 'Preserve existing stage'
        marker.write_text(OWNER+'\n')
    modules = DEST / 'coremx'
    modules.mkdir(exist_ok=True)
    baseline = subprocess.check_output(['git','-C',str(ROOT),'rev-parse',BASELINE],text=True).strip()
    revision = subprocess.check_output(['git','-C',str(ROOT),'rev-parse','HEAD'],text=True).strip()
    paths = subprocess.check_output(['git','-C',str(ROOT),'ls-tree','-r','--name-only',baseline,'server/coremx'],text=True).splitlines()
    data = {}
    for name in paths:
        p = Path(name)
        assert p.parent.as_posix() == 'server/coremx', 'Unexpected module tree'
        data[p.name] = subprocess.check_output(['git','-C',str(ROOT),'show',f'{baseline}:{name}'])
    current = subprocess.check_output(['git','-C',str(ROOT),'ls-tree','-r','--name-only',revision,'server/coremx'],text=True).splitlines()
    overrides = {'calendar-codec.js','pim-body.js','calendar.js','store.js','http.js','webmail.js','outbox.js','mime.js','search.js','activesync.js','message-flags.js','mail.js'}
    # Every override comes from one committed revision. Dirty/untracked mobile
    # or performance work must never enter an otherwise verified Outlook stage.
    for name in current:
        p = Path(name)
        if p.parent.as_posix() == 'server/coremx' and (p.name.startswith('mapi') or p.name in overrides):
            data[p.name] = subprocess.check_output(['git','-C',str(ROOT),'show',f'{revision}:{name}'])
    for old in modules.iterdir():
        assert old.is_file(), 'Unexpected stage content'
        if old.name not in data: old.unlink()
    for name,value in data.items(): (modules/name).write_bytes(value)
    report = {'baseline':baseline,'sourceCommit':revision,'overrides':'committed mapi*.js, store.js, http.js, webmail.js, outbox.js, mime.js, search.js, activesync.js, message-flags.js, mail.js',
        'sha256':{name:hashlib.sha256(value).hexdigest() for name,value in sorted(data.items())}}
    (DEST/'inputs.json').write_text(json.dumps(report,indent=2)+'\n')
    print('Frozen Outlook modules with baseline',baseline[:7],'; concurrent mobile modules excluded')

if __name__ == '__main__': main()
