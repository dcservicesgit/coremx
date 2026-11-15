#!/usr/bin/env python3
"""Record reproducible public release inputs; never include local runtime secrets."""
import hashlib
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[2]
RELEASE = ROOT / '.cache/live-acceptance/release'
def git(repo, *args):
    return subprocess.check_output(['git', '-C', str(repo), *args], text=True).strip()
def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()
central = ROOT / '.cache/live-acceptance/central-source'
files = ['centralfw/Cargo.toml', 'centralfw/Cargo.lock', 'centralfw/src/ekv_connector/codec.rs',
    'centralfw/src/ekv_connector/mod.rs', 'server/modules/encryptedkv.js', 'server/modules/ekvConnector.js',
    'server/modules/encryptedkv_cluster.js', 'server/test/ekv-connector.test.js', 'server/modules/applicationProfile.js',
    'portal/components/authRegisterAuthenticator.vue', 'portal/pages/admin/auth/logout.vue', 'portal/layouts/default.vue',
    'portal/components/E2EEUnlock.vue', 'portal/utils/secretsUnlockFlow.test.js',
    'server/modules/s3.js', 'server/test/s3-cancellation.test.js', 'portal/components/authLogin.vue']
runtime = ROOT / '.cache/live-acceptance/runtime-source/dccore-coreengine/dccengine'
product_files = ['server/coremx/store.js', 'server/coremx/checkpoint.js', 'server/coremx/blob-catalog.js', 'server/coremx/health.js', 'server/coremx/http.js', 'server/coremx/s3-blobs.js', 'server/applications/coremx.js', 'portal/pages/admin/auth/passkeysetup.vue',
    'portal/pages/mail/index.vue', 'portal/pages/coremx/index.vue', 'portal/pages/admin/auth/index.vue',
    'portal/assets/coremx-webmail.css', 'portal/assets/coremx-shell.css', 'portal/plugins/vuetify.ts',
    'portal/layouts/default.vue', 'portal/layouts/light.vue', 'portal/components/CentralAuthShell.vue']
product_files += sorted(str(path.relative_to(ROOT)) for path in (ROOT / 'server/coremx').glob('mapi*.js'))
product_files += ['test/mapi.test.js', 'scripts/lab/install-outlook.ps1',
    'scripts/lab/verify-outlook-install.ps1', 'scripts/lab/prepare-outlook-desktop.ps1',
    'scripts/lab/prepare-outlook-network.ps1', 'scripts/lab/register-outlook-desktop.ps1',
    'scripts/lab/outlook-desktop-action.ps1', 'scripts/lab/outlook-desktop.py',
    'scripts/lab/windows-guest.py', 'scripts/lab/install-outlook-diagnostics.sh',
    'scripts/lab/deploy-outlook-mapi.sh', 'scripts/lab/outlook-device-deployed.cjs',
    'scripts/lab/protocol-deployed.cjs', 'scripts/lab/browser-deployed.cjs',
    'scripts/lab/start-outlook-transport.py', 'scripts/lab/stage-outlook-mapi.py', 'test/http.test.js', 'server/coremx/webmail.js']
manifest = {'coremx_revision': git(ROOT, 'rev-parse', 'HEAD'),
    'central_revision': git(central, 'rev-parse', 'HEAD'),
    'central_patch_sha256': digest(RELEASE / 'central-integration.patch'),
    'central_patched_sources': {name: digest(central / name) for name in files},
    'coremx_product_sources': {name: digest(ROOT / name) for name in product_files},
    'runtime_revision': (RELEASE / 'runtime-revision.txt').read_text().strip(),
    'runtime_patch_sha256': digest(RELEASE / 'runtime-durable.patch'),
    'runtime_sources': {name: digest(runtime / name) for name in ['Cargo.toml', 'Cargo.lock', 'src/kvstore.rs', 'src/kvstore/kv_wshandling.rs', 'src/kvstore/kv_writer.rs', 'src/kvstore/atomic_set.rs']},
    'artifact_sha256': {
        'centralfw': digest(central / 'releases/centralfw-x86_64-unknown-linux-musl'),
        'coremx-mx': digest(ROOT / 'releases/coremx-mx-x86_64-unknown-linux-musl'),
        'dccengine': digest(RELEASE / 'bin/dccengine')},
    'artifact_target': 'x86_64-unknown-linux-musl',
    'qualification': 'Inputs frozen; release and deployed acceptance results recorded separately'}
for component in ['central', 'runtime']:
    revision_file = RELEASE / (component + '-integration-revision.txt')
    if revision_file.exists():
        manifest[component + '_integration_revision'] = revision_file.read_text().strip()
s3_revision = RELEASE / 'central-s3-revision.txt'
if s3_revision.exists():
    manifest['central_s3_integration_revision'] = s3_revision.read_text().strip()
ui_revision = RELEASE / 'central-ui-revision.txt'
if ui_revision.exists():
    manifest['central_ui_integration_revision'] = ui_revision.read_text().strip()
reports = ['deployed-mailflow.json', 'deployed-bounded-load.json', 'deployed-protocol.json',
    'deployed-mapi.json', 'deployed-recovery-readback.json', 'reboot-template-readiness.json',
    'deployed-domains.json', 'domain-dns-reboot.json']
manifest['acceptance_report_sha256'] = {name: digest(RELEASE.parent / name)
    for name in reports if (RELEASE.parent / name).exists()}
manifest['s3_qualification_sha256'] = {name: digest(RELEASE.parent / name) for name in [
    's3-all-final.log', 's3-live-all-final.log', 's3-central-regressions.log', 's3-real-kv-smoke.log',
    's3-composition-final.log', 's3-http-central.log', 's3-http-coremx.log', 's3-http-real.log',
    's3-http-compose.log'] if (RELEASE.parent / name).exists()}
manifest['minimal_ui_qualification_sha256'] = {name: digest(RELEASE.parent / name) for name in [
    'minimal-webmail-browser-ready.log', 'minimal-shared-auth-vitest.log', 'minimal-portal-generate.log',
    'minimal-deployed-browser.log', 'minimal-coremx-regressions.log', 'minimal-backup-inventory.json',
    'minimal-signin.png', 'minimal-signin-dark.png',
    'minimal-deployed-mail.png', 'minimal-deployed-mobile.png',
    'minimal-deployed-administration.png', 'minimal-deployed-security.png']
    if (RELEASE.parent / name).exists()}
RELEASE.mkdir(parents=True, exist_ok=True)
manifest['outlook_lab_qualification_sha256'] = {name: digest(RELEASE.parent / 'windows' / name) for name in [
    'verified-install.json', 'coremx-outlook-regressions.log', 'mapi-replica-tests.log',
    'mapi-replica-deploy.log', 'replica-client-diagnostics.log',
    'replica-after-request-summary.log', 'replica-after-request.png',
    'online-client-diagnostics.log', 'online-after-request-summary.log', 'online-after-request.png',
    'post-outlook-webmail.log', 'revoke-outlook-device.log', 'desktop-transport-cleanup.json']
    if (RELEASE.parent / 'windows' / name).exists()}
(RELEASE / 'inputs.json').write_text(json.dumps(manifest, indent=2) + '\n')
print(json.dumps(manifest, indent=2))
