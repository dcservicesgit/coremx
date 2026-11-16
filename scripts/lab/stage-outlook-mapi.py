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
    paths = subprocess.check_output(['git','-C',str(ROOT),'ls-tree','-r','--name-only',baseline,'server/coremx'],text=True).splitlines()
    data = {}
    for name in paths:
        p = Path(name)
        assert p.parent.as_posix() == 'server/coremx', 'Unexpected module tree'
        data[p.name] = subprocess.check_output(['git','-C',str(ROOT),'show',f'{baseline}:{name}'])
    for p in (ROOT/'server/coremx').glob('mapi*.js'): data[p.name] = p.read_bytes()
    for name in ['store.js','http.js','webmail.js','outbox.js','mime.js','search.js','activesync.js','message-flags.js']: data[name] = (ROOT/'server/coremx'/name).read_bytes()
    # mail.js also contains concurrent mobile work. Deploy only its committed bytes.
    data['mail.js'] = subprocess.check_output(['git','-C',str(ROOT),'show','HEAD:server/coremx/mail.js'])
    for old in modules.iterdir():
        assert old.is_file(), 'Unexpected stage content'
        if old.name not in data: old.unlink()
    for name,value in data.items(): (modules/name).write_bytes(value)
    report = {'baseline':baseline,'overrides':'mapi*.js, store.js, http.js, webmail.js, outbox.js, mime.js, search.js, activesync.js, message-flags.js; committed mail.js',
        'sha256':{name:hashlib.sha256(value).hexdigest() for name,value in sorted(data.items())}}
    (DEST/'inputs.json').write_text(json.dumps(report,indent=2)+'\n')
    print('Frozen Outlook modules with baseline',baseline[:7],'; concurrent mobile modules excluded')

if __name__ == '__main__': main()
