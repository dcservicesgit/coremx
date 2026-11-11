#!/usr/bin/env python3
"""Owned CoreMX VM provisioning. Execute on the pinned development Proxmox node."""
import fcntl
import hashlib
import json
import os
import shutil
from pathlib import Path
import subprocess
import sys
import urllib.request
import urllib.parse

VMID = '991101'
NAME = 'coremx-lab-20261111'
ROOT = Path('/root/central-lab/coremx-20261111')

def run(*args, timeout=120):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(f'{args[0]} failed: {result.stderr.strip()}')
    return result.stdout.strip()

def owned():
    cfg = json.loads(run('pvesh', 'get', f'/nodes/testserver/qemu/{VMID}/config', '--output-format', 'json'))
    assert cfg['name'] == NAME and cfg.get('tags') == 'coremx-lab', 'Foreign VM identity'
    return cfg

def baseline():
    path = Path('/etc/pve/qemu-server/100.conf')
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None

def download(url, target, limit):
    if target.exists():
        return
    partial = target.with_suffix(target.suffix + '.partial')
    try:
        with urllib.request.urlopen(url, timeout=60) as response, partial.open('wb') as stream:
            origin = urllib.parse.urlparse(response.url)
            assert origin.scheme == 'https' and origin.hostname in ('cloud.debian.org', 'chuangtzu.ftp.acc.umu.se'), 'Unexpected image origin: ' + response.url
            total = 0
            while chunk := response.read(1024 * 1024):
                total += len(chunk)
                assert total <= limit, 'Oversized cloud image'
                stream.write(chunk)
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)

def main():
    assert os.geteuid() == 0 and run('hostname') == 'testserver', 'Wrong development node'
    lock = open('/run/lock/coremx-lab.lock', 'w')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    action = sys.argv[1]
    assert action in ('inventory', 'create', 'finish', 'status')
    if action == 'inventory':
        print(json.dumps({'node': 'testserver', 'vmid': VMID,
            'guests': json.loads(run('pvesh', 'get', '/cluster/resources', '--type', 'vm', '--output-format', 'json')),
            'windows_config_sha256': baseline()}))
        return
    if ROOT.exists():
        assert (ROOT / '.owner').read_text().strip() == NAME, 'Foreign lab directory'
    else:
        ROOT.mkdir(mode=0o700)
        (ROOT / '.owner').write_text(NAME + '\n')
    if action == 'status':
        owned()
        print(json.dumps({'status': json.loads(run('pvesh', 'get', f'/nodes/testserver/qemu/{VMID}/status/current', '--output-format', 'json')),
            'config': owned(), 'windows_config_sha256': baseline()}))
        return
    if action == 'finish':
        cfg = owned()
        assert not cfg.get('scsi0') and cfg.get('unused0') == f'local-lvm:vm-{VMID}-disk-0', 'Unexpected partial VM layout'
        iso = ROOT / 'seed.iso'
        assert iso.is_file()
        target = Path('/var/lib/vz/template/iso') / f'{NAME}-seed.iso'
        if target.exists():
            assert target.read_bytes() == iso.read_bytes(), 'Foreign seed ISO'
        else:
            shutil.copy2(iso, target)
        before = baseline()
        run('qm', 'set', VMID, '--scsi0', f'local-lvm:vm-{VMID}-disk-0', '--boot', 'order=scsi0', '--ide2', f'local:iso/{target.name},media=cdrom')
        run('qm', 'resize', VMID, 'scsi0', '40G')
        run('qm', 'set', VMID, '--boot', 'order=scsi0')
        assert baseline() == before, 'Existing Windows configuration changed'
        run('qm', 'start', VMID)
        print(json.dumps({'vmid': VMID, 'name': NAME, 'resumed_partial_provisioning': True, 'windows_config_sha256': before}))
        return
    before = baseline()
    assert not Path(f'/etc/pve/qemu-server/{VMID}.conf').exists(), 'VMID is occupied; inspect status instead'
    free_kib = next(int(line.split()[1]) for line in Path('/proc/meminfo').read_text().splitlines() if line.startswith('MemAvailable:'))
    assert free_kib > 9 * 1024 * 1024 and os.getloadavg()[0] < 10, 'Insufficient lab headroom'
    key = sys.argv[2]
    assert key.startswith('ssh-ed25519 ') and '\n' not in key, 'Expected public SSH key'
    base = 'https://cloud.debian.org/images/cloud/trixie/latest/'
    image = ROOT / 'debian-13-genericcloud-amd64.qcow2'
    sums = ROOT / 'SHA512SUMS'
    download(base + 'SHA512SUMS', sums, 1024 * 1024)
    expected = next(line.split()[0] for line in sums.read_text().splitlines()
        if line.split()[-1].lstrip('*').removeprefix('./') == image.name)
    download(base + image.name, image, 1024 * 1024 * 1024)
    with image.open('rb') as stream:
        actual = hashlib.file_digest(stream, 'sha512').hexdigest()
    assert actual == expected, 'Cloud image checksum mismatch'
    seed = ROOT / 'seed'
    seed.mkdir(mode=0o700, exist_ok=True)
    firewall = '''#!/usr/sbin/nft -f
flush ruleset
table inet coremx_lab {
 chain input { type filter hook input priority 0; policy drop;
  iifname "lo" accept
  ct state established,related accept
  ip protocol icmp accept
  meta l4proto ipv6-icmp accept
  udp sport 67 udp dport 68 accept
  ip saddr 192.168.11.101 tcp dport { 22, 443 } accept
 }
 chain output { type filter hook output priority 0; policy accept;
  oifname != "lo" tcp dport { 25, 465, 587 } reject
 }
}
'''
    cloud = {'hostname': 'coremx-lab', 'manage_etc_hosts': True,
        'users': [{'name': 'coremxlab', 'groups': 'sudo', 'sudo': 'ALL=(ALL) NOPASSWD:ALL',
            'shell': '/bin/bash', 'lock_passwd': True, 'ssh_authorized_keys': [key]}],
        'ssh_pwauth': False, 'disable_root': True, 'package_update': True,
        'packages': ['qemu-guest-agent', 'ca-certificates', 'curl', 'xz-utils', 'openssl', 'nginx', 'rsync', 'python3', 'nftables'],
        'write_files': [{'path': '/etc/nftables.conf', 'permissions': '0600', 'content': firewall}],
        'runcmd': [['systemctl', 'enable', '--now', 'nftables'], ['systemctl', 'enable', '--now', 'qemu-guest-agent'],
            ['systemctl', 'disable', '--now', 'nginx'], ['touch', '/var/lib/cloud/coremx-ready']]}
    (seed / 'user-data').write_text('#cloud-config\n' + json.dumps(cloud) + '\n')
    (seed / 'meta-data').write_text(f'instance-id: {NAME}\nlocal-hostname: coremx-lab\n')
    iso = ROOT / 'seed.iso'
    run('genisoimage', '-quiet', '-output', str(iso), '-volid', 'cidata', '-joliet', '-rock', str(seed))
    run('qm', 'create', VMID, '--name', NAME, '--tags', 'coremx-lab', '--memory', '6144', '--cores', '4',
        '--cpu', 'host', '--ostype', 'l26', '--scsihw', 'virtio-scsi-pci', '--serial0', 'socket', '--vga', 'serial0',
        '--agent', 'enabled=1', '--onboot', '0', '--net0', 'virtio,bridge=vmbr0,firewall=1')
    owned()
    run('qm', 'importdisk', VMID, str(image), 'local-lvm', timeout=240)
    target = Path('/var/lib/vz/template/iso') / f'{NAME}-seed.iso'
    assert not target.exists(), 'Seed ISO already exists'
    shutil.copy2(iso, target)
    run('qm', 'set', VMID, '--scsi0', f'local-lvm:vm-{VMID}-disk-0', '--boot', 'order=scsi0', '--ide2', f'local:iso/{target.name},media=cdrom')
    run('qm', 'resize', VMID, 'scsi0', '40G')
    run('qm', 'set', VMID, '--boot', 'order=scsi0')
    assert baseline() == before, 'Existing Windows configuration changed'
    evidence = {'vmid': VMID, 'name': NAME, 'image_sha512': actual,
        'windows_config_sha256': before, 'cores': 4, 'memory_mib': 6144, 'disk_gib': 40,
        'smtp_egress': 'blocked in guest; loopback fixtures only'}
    (ROOT / 'provision.json').write_text(json.dumps(evidence, indent=2) + '\n')
    run('qm', 'start', VMID)
    print(json.dumps(evidence))

if __name__ == '__main__':
    main()
