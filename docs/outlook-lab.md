# Classic Outlook acceptance lab

On 15 November 2026 the user explicitly authorized the existing Windows VM on the local Proxmox testserver for Office installation and Outlook testing. This expands the earlier CoreMX fixture scope; the historical statement that Windows VM 100 was unchanged applied to the preceding campaigns.

## Owned test changes

- Proxmox node: pinned `root@192.168.11.101`, hostname `testserver`.
- Windows VM: **100**, `central-lab-win25`, hostname `CENTRAL-WIN25`, Windows Server 2025 Standard Evaluation, `192.168.11.50`.
- A new disk snapshot, **`coremx-before-office-20261115`**, preserves the pre-install state. The original `clean-windows-20261109` snapshot remains. Do not restore either snapshot without coordinating other work on this shared test/build guest.
- Office LTSC Professional Plus 2024 x64, English UK, installed from Microsoft's Office CDN using the official signed ODT `16.0.20430.20146`. Classic Outlook is **`16.0.17932.21140`**. Microsoft signatures were checked before running the downloader/extracted setup and on the installed Outlook executable.
- After first launch the vendor licensing report showed **`OOB_GRACE`, 29 days / 43,197 minutes remaining**. No activation, KMS override, purchased key or grace reset was performed. This records the observed initial state; it does not provide a permanent Office licence.
- Account `coremx-outlook` is a separate non-administrator, expires after 14 days, and belongs to Remote Desktop Users. Its generated credential is restricted campaign state. Existing Administrator access and profiles are retained.
- NLA remains required. A dedicated RDP firewall rule permits only the Proxmox node IP, reached through a workstation loopback SSH tunnel. The previous RDP/service settings are retained at `C:\CoreMXLab\Outlook\desktop-before.json`.
- Windows hosts mappings for `mail.coremx.test` and `autodiscover.alpha.coremx.test` point to the owned CoreMX VM. Original hosts content is preserved. The lab CA is trusted only in the test user's certificate store; its displayed fingerprint was checked before consent.
- Only Windows VM 100 gains HTTPS access through the owned mail VM's lab firewall. Existing public-SMTP egress restrictions remain. No public DNS, production mailbox or internet SMTP destination is changed.

## Installation and desktop tools

`scripts/lab/windows-guest.py` launches PowerShell through the trusted Proxmox guest agent. Obtain the Windows SSH **public** host key through that channel before using `--ssh`; the campaign stores it in ignored `windows/known_hosts`. Never disable SSH host verification. Scripts refuse an unexpected node/VM/Windows hostname.

The guarded setup scripts are `install-outlook.ps1`, `prepare-outlook-desktop.ps1`, `register-outlook-desktop.ps1`, `prepare-outlook-network.ps1` and `verify-outlook-install.ps1`. Installation refuses an existing Office product and never removes one or forces applications closed. A second installation is deliberately rejected. The verifier reads licensing status after first launch, when Office has provisioned its default initial licensing state.

The desktop runner uses an owned scheduled task in the existing interactive test-user session. `outlook-desktop.py` submits private JSON actions, waits for matching results and writes screenshots/UI trees to restricted ignored campaign files. It supports inspection, launch, input and invocation; legacy Office controls use their observed bounds when UI Automation cannot invoke them. Windows credential prompts can require keyboard input through the RDP client. Passwords must travel through private files/stdin, never shell arguments or logs. RDP certificates are pinned using fingerprints read over trusted Windows SSH. Local RDP tools were extracted into the workspace cache; host system packages were not installed.

`start-outlook-transport.py` reopens the recorded owned desktop using the restricted credential, existing display authorization and pinned RDP certificate. It refuses existing recorded processes or an occupied tunnel listener. `stage-outlook-mapi.py` freezes the accepted baseline plus current `mapi*.js`, `store.js`, `http.js` and `webmail.js` overrides into restricted ignored staging. Deploy that frozen module tree when unrelated mobile work is present in the shared checkout; do not rsync the mixed working tree into the mail guest.

After committing and freezing a tested stage, `verify-outlook-stage.py` compares every frozen module with its exact committed baseline/override source and archives an immutable hash manifest. Its optional `--deployed-sha256` input compares the complete lab module hash listing; `--readiness` additionally requires the successful strict-HTTPS readiness result. These restricted manifests record the deployed composition precisely without including concurrent work or credentials.

The `--outlook-device` flag on `browser-deployed.cjs --login --passkey` issues a separate MAPI credential for **`admin@alpha.coremx.test`** through the actual passkey-authenticated administration API. It refuses to overwrite an existing credential. `--revoke-outlook-device` explicitly revokes it. Neither flag prints its secret.

The initial campaign credential was revoked after acceptance readback. For a later campaign, verify its `.revoked` marker, archive the old private credential/marker together and issue a fresh device password; update the synthetic Outlook account's remembered password. Retaining an old Windows credential does not keep a revoked device usable. Local RDP/X display processes were stopped at the end of the initial campaign and must be reopened for interactive tests.

## Protocol diagnostics and deployment

`install-outlook-diagnostics.sh` enables an owned nginx access log containing paths, method/status, MAPI request type/capability and user-agent metadata. Authentication headers, cookies and message bodies are excluded. The previous nginx site is retained under `/var/lib/coremx-lab-checkpoints/outlook-diagnostics-20261115`.

`deploy-outlook-mapi.sh` deploys only CoreMX product modules from `incoming/outlook-coremx` into the owned mail VM, retaining the original modules and configuration. It enables explicit `coremx.mapiDiagnostics: true` for this fixture and waits for a new application PID plus strict-TLS readiness. Those diagnostics contain operation IDs/status, numeric flags, property tags and counts; they omit bodies, credentials, cookies, distinguished names and property-name strings. Normal deployments leave the flag unset/false.

The campaign compares actual Outlook requests with Microsoft's [MAPI/HTTP specification](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxcmapihttp/d502edcf-0b22-42f2-8500-019f00d60245), [NSPI processing rules](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxnspi/fdad11ee-3b5d-41a8-852e-fc32f4a3eabe) and [named-property processing](https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-oxcprpt/6dc2435e-67ef-4403-80ca-002b1f081116). Copies of official specification downloads remain ignored research inputs.

Native startup/message-open crashes remain tracked as OL-019. On this guest only, the campaign enabled the per-application `Windows Error Reporting\LocalDumps\OUTLOOK.EXE` key with a limit of three dumps under `C:\CoreMXLab\OutlookClient\CrashDumps`. That directory permits only SYSTEM, Administrators and the isolated test user. Previous key existence/settings are retained in `C:\CoreMXLab\Outlook\wer-outlook-before.json` and, if it existed, `wer-outlook-before.reg`. Restore the prior key (or remove only the owned per-application key when it did not exist) when crash capture is no longer needed. Dumps can contain mailbox data and credentials; keep them private and never commit or publish them. Microsoft-signed SDK Debugging Tools `10.0.26100.9457` were installed using the SDK installer's `OptionId.WindowsDesktopDebuggers` feature, with other SDK components excluded.

## Acceptance boundary

Office installation, first launch, the initial grace state, actual private-domain Autodiscover/authentication, creation of an Exchange profile and online Inbox opening have been observed. At 15:19:06Z on 15 November, normal Outlook displayed both retained incoming-message rows and the folder tree. Opening an item still fails; actual send/receive, cached/offline synchronization, notification delivery, attachment/PIM workflows and production compatibility remain unaccepted. Consult the [completion tracker](outlook-bugs.md), [MAPI gaps](mapi.md) and [acceptance ledger](live-acceptance.md) before making a client-support claim.

Cached mode currently stops at `RopSynchronizationConfigure` (`0x70`). The synthetic profile was then switched to online mode using Account Settings → Change → clear **Use Cached Exchange Mode**; that setting is retained. Online-mode Inbox listing now works, while message opening remains a blocker. Re-enable cached mode through the same UI when qualifying synchronization; online-mode results cannot establish offline support.

A separate owned profile `CoreMX-Online-20261115` was added to compare fresh client state with the retained original `Outlook` profile. Setup succeeds; opening properties subsequently hangs. A private full dump (`profile-properties-hang.dmp`, approximately 675 MiB) is retained inside the ACL-restricted Windows dump directory, counting toward its three-dump limit. Microsoft SDK CDB captured it before recovery of only the verified test-user Outlook process. Symbol lookup stalled during thread stacks; avoid online symbol lookup when collecting future live dumps. Both profiles and mailbox contents remain preserved.
