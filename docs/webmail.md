# Webmail portal

`/mail` is the default signed-in workspace. It uses Central's existing passkey session, API transport and CentralFW ingress. The generated Nuxt application is static; there is no Node/Nitro listening port. `/coremx` manages domains, mailbox assignment/quota, aliases, device credentials, provisioning policies and account-only wipe requests. Central's passkey enrollment and recovery pages remain available.

The interface follows the familiar OWA arrangement: a narrow application rail, folder sidebar, paged message list and reading pane, with search across the top and a **New mail** action. Mail, Calendar, Contacts, Mail review and Delivery queue have labelled navigation icons. Sign-in, mail, administration and security omit product logos, wordmarks and promotional copy. The mobile folder drawer opens from the menu and closes through its backdrop.

The mail view includes conversation links, unread/starred filters, archive/move/trash actions and labels. Search supports phrases and mail properties, for example `from:maya@example.com`, `subject:launch`, `has:attachment`, `after:2026-09-01`, and `(launch OR review) NOT draft`. `/` focuses search; `C` opens the composer.

Appearance uses white/grey light mode, charcoal dark mode and blue actions on desktop and mobile. Controls have compact spacing, small corners and system typography. The sun/moon button switches modes and saves the mailbox preference. Settings → Appearance also offers “Use device setting”, which follows system changes automatically. Preferences are stored in the encrypted mailbox collection; a browser cache applies the choice to the administration and passkey pages and restores it while the mailbox loads. CoreMX supplies neutral house-theme tokens so shared components use the same palette.

HTML messages use matching dark reading colours in dark mode. “Show original colours” restores the message's own colours without changing the surrounding interface or relaxing the iframe sandbox and remote-image restrictions.

The composer supports To/Cc/Bcc, reply/reply-all/forward, signatures, attachments, server-side draft autosave and retry-safe sending. Closing saves a changed draft; discarding asks for confirmation. A send acknowledgement means the message is in the durable outbox. Postfix performs delivery; CoreMX creates the Sent copy after submission succeeds.

The Delivery queue shows pending, sending and failed submissions, their attempt count, SMTP errors and recipients already accepted. Retry restarts the attempt window. Cancel restores a draft; recipients already accepted cannot be recalled. Failed submissions keep their quota reservation until resolved. Automatic retries stop at 20 attempts or five days, and SMTP 5xx failures require intervention.

Administrators can remove aliases and unoccupied domains, change mailbox owners and issue protocol-specific device passwords. Owner changes revoke existing device passwords. Device provisioning and account wipe apply to ActiveSync; MAPI credentials are separately revocable.

Calendar provides a month view, timezone-aware event editing, recurrence, guests, invitation responses and organizer handling of proposed times. Contacts has personal contact editing; recipient suggestions combine those contacts with the organization directory. Mailbox-specific settings store timezone, density and signature.

Editing an event created by a native client preserves its binary time-zone rules. The time-zone field shows “Original device time zone”; selecting an IANA name explicitly replaces that rule. Large message previews are bounded and offer a chunked download of the original message. Truncated drafts cannot be edited through the preview.

## Data boundaries

Every `mail.*` controller operation rechecks the Central passkey session and mailbox ownership. Being an administrator permits mailbox administration but does not grant webmail access to another user's messages. Reads, searches, conversation lookups, uploads, attachments, drafts, contacts and calendar operations select the mailbox collection before filtering. Native devices use separate revocable credentials and provisioning keys.

Drafts and uploaded attachment chunks use the encryptedkv chunk and transaction store. Upload references belong to one mailbox, expire after one hour and are bounded to 64 MiB of active uploads per mailbox. API chunks contain at most 384 KiB before base64 encoding; complete messages are limited to 32 MiB. The browser caps individual attachments at 24 MiB to allow for MIME encoding overhead.

HTML is sanitized on the server and rendered in a sandboxed, separate-origin iframe with a restrictive content security policy. Scripts, forms and embedded active content are removed. External images are blocked; selected raster CID images can be embedded. Attachment downloads use an octet-stream Blob and an explicit download action. Mail content does not enter the portal DOM through `v-html`.

## Browser verification

After composing and installing portal dependencies:

```sh
npm install --prefix .cache/browser playwright --ignore-scripts --no-audit --no-fund
mkdir -p .cache/browser/tmp
TMPDIR="$PWD/.cache/browser/tmp" node .cache/browser/node_modules/playwright/cli.js install chromium
TMPDIR="$PWD/.cache/browser/tmp" npm run test:browser
```

The browser test compiles the real Vue page and connects it to a temporary encrypted MailStore through Playwright bindings. Assets are fulfilled in memory. It verifies desktop reading, reply/send, delivery-queue cancellation and draft restoration, draft save, contact creation, calendar creation, mobile layouts and drawer dismissal, both colour modes, system appearance changes, saved preferences after reload and HTML reading colours. Test mail is synthetic; SMTP is not connected. Screenshots are written to `.cache/screenshots/`.

The separate owned Proxmox lab campaign runs `node scripts/lab/browser-deployed.cjs --login --passkey --minimal-ui` through the actual TLS/CentralFW endpoint. It checks unbranded sign-in, mail with existing message content, mobile overflow, administration and security, together with password/MFA denial of mailbox access and passkey acceptance. Its authenticator is emulated; physical-device acceptance remains open. See [live acceptance](live-acceptance.md) for setup and limits. Screenshots and logs remain in ignored `.cache/live-acceptance/`.

## Inbound mail review

New inbound senders are held for approval by default. Open **Mail review** for a safe text preview, then allow one message, allow future mail from the sender, discard, or block. Sender rules are managed in the same screen. Held messages count against quota and remain out of Inbox and native-client synchronization until approved. See [inbound review and endpoint](inbound-review.md).
