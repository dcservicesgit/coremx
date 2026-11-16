#!/usr/bin/env python3
"""Audit the owned Outlook fixtures through a temporary, pinned lab connection."""
import argparse
import json
import os
from pathlib import Path
import socket
import subprocess

ROOT = Path(__file__).resolve().parents[2]
STATE = ROOT / '.cache/live-acceptance/windows'

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--label', required=True)
    parser.add_argument('--approve', choices=['plain', 'html', 'attachment', 'cold-attachment', 'direct-attachment', 'forward-attachment', 'rich-attachment', 'large-retry-attachment'])
    parser.add_argument('--recover-html-queue', action='store_true')
    parser.add_argument('--mapi-search', action='store_true', help='Read-only native MAPI search-folder audit')
    parser.add_argument('--mapi-ics-hierarchy', action='store_true', help='Read-only ICS folder download/state probe; not native cached-mode acceptance')
    parser.add_argument('--mapi-ics-content', action='store_true', help='Read-only ICS inbox/retained-fixture probe; not native cached-mode acceptance')
    parser.add_argument('--mapi-notification-probe', action='store_true', help='Read-only HTTPS notification keepalive timing')
    parser.add_argument('--probe-seconds', type=int, choices=[35,75], default=35)
    parser.add_argument('--recipients', choices=['restore-weekly-series', 'audit-calendar-recurrence', 'audit-calendar-trash', 'web-edit-calendar-location', 'quarantine-calendar-note', 'audit-calendar', 'web-edit-clean-contact-company-cycle', 'web-edit-keyboard-contact-company', 'web-edit-clean-contact-company', 'audit-contact-trash', 'web-edit-contact-company-cycle', 'web-edit-contact-company-third', 'web-edit-contact-company-again', 'web-edit-contact-company', 'audit-contacts', 'prepare', 'prepare-uncached-resolution', 'audit', 'approve', 'seed-reply-all', 'approve-reply-source', 'approve-reply-all', 'seed-count', 'approve-count', 'approve-directory', 'approve-resolution', 'approve-uncached-resolution', 'web-edit-metadata', 'web-clear-metadata', 'approve-change-key'])
    args = parser.parse_args()
    assert sum([bool(args.approve), args.recover_html_queue, bool(args.recipients), args.mapi_search, args.mapi_notification_probe, args.mapi_ics_hierarchy, args.mapi_ics_content]) <= 1, 'Run separate fixture mutation modes'
    assert args.label.replace('-', '').replace('_', '').isalnum(), 'Simple evidence label required'
    control = STATE.resolve() / 'outlook-audit-socks.sock'
    with socket.socket() as probe:
        assert probe.connect_ex(('127.0.0.1', 10991)) != 0, 'Preserve existing proxy'
    assert not control.exists(), 'Preserve existing control socket'
    config = ROOT / '.cache/live-acceptance/ssh_config'
    ssh = ['ssh', '-S', str(control), '-F', str(config)]
    command = ['node', 'scripts/lab/browser-deployed.cjs', '--login', '--passkey', '--outlook-recipient-audit' if args.recipients else '--outlook-store-audit']
    if args.mapi_search: command = ['node', 'scripts/lab/outlook-search-audit.cjs']
    if args.mapi_ics_hierarchy: command = ['node', 'scripts/lab/outlook-ics-hierarchy-audit.cjs']
    if args.mapi_ics_content: command = ['node', 'scripts/lab/outlook-ics-content-audit.cjs']
    if args.mapi_notification_probe: command = ['node', 'scripts/lab/outlook-notification-probe.cjs', '--seconds='+str(args.probe_seconds)]
    if args.approve:
        command.append({'plain':'--outlook-approve-self','html':'--outlook-approve-html-self','attachment':'--outlook-approve-attachment-self','cold-attachment':'--outlook-approve-cold-attachment-self','direct-attachment':'--outlook-approve-direct-attachment-self','forward-attachment':'--outlook-approve-forward-attachment-self','rich-attachment':'--outlook-approve-rich-attachment-self','large-retry-attachment':'--outlook-approve-large-retry-attachment-self'}[args.approve])
    if args.recover_html_queue: command.append('--outlook-recover-html-queue')
    if args.recipients: command.append('--outlook-recipients-mode=' + args.recipients)
    target = STATE / (args.label + '-browser.log')
    descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w') as log:
        subprocess.run(['ssh', '-fN', '-M', *ssh[1:], '-o', 'ExitOnForwardFailure=yes',
                        '-D127.0.0.1:10991', 'coremx-lab'], cwd=ROOT, check=True)
        try:
            subprocess.run(command, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT, check=True,
                           env={**os.environ, 'COREMX_OUTLOOK_CAMPAIGN_LABEL': args.label})
        finally:
            subprocess.run(ssh + ['-O', 'exit', 'coremx-lab'], cwd=ROOT,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for line in target.read_text().splitlines():
        try:
            result = json.loads(line)
        except ValueError:
            continue
        if isinstance(result, dict) and ('audit' in result or 'recipientAudit' in result or 'mapiSearchAudit' in result or 'icsHierarchyAudit' in result or 'icsContentAudit' in result or 'calendarTrashAudit' in result or 'calendarAudit' in result or 'contactsAudit' in result or 'contactTrashAudit' in result or 'notificationProbe' in result):
            print(json.dumps(result))

if __name__ == '__main__':
    main()
