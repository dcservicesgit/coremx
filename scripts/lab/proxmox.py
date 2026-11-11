#!/usr/bin/env python3
"""Invoke only the pinned CoreMX development-node fixture, without SSH configuration overrides."""
import argparse
from pathlib import Path
import shlex
import subprocess

parser = argparse.ArgumentParser()
parser.add_argument('action', choices=('inventory', 'create', 'finish', 'status'))
args = parser.parse_args()
command = ['python3', '-', args.action]
if args.action == 'create':
    command.append((Path.home() / '.ssh/id_ed25519.pub').read_text().strip())
subprocess.run(['ssh', '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=8', 'root@192.168.11.101', shlex.join(command)],
    input=Path(__file__).with_name('proxmox-node.py').read_text(), text=True, check=True)
