# Inbound approval and sender rules

Inbound mail is **held for approval by default**. This applies to both Postfix/LMTP and the experimental native SMTP adapter. Internal draft/Sent operations are unaffected. Existing inbox messages are not moved.

Users open **Mail review** in `/mail` to see a text preview and attachment names/sizes, then choose:

- **Allow this email:** atomically release that message into Inbox. Future messages from the sender still require approval.
- **Always allow sender:** release the selected email and save an exact-address allow rule. Future matching native messages enter Inbox automatically only when SPF or DKIM authenticates the visible From domain; other already-held messages still require their own review.
- **Block sender and discard:** remove the selected held message and save a block rule. Future matching inbound messages are rejected. Other existing held messages remain available for individual review/discard.
- **Discard email:** remove the selected held message without creating a sender rule.

Users can also add/remove allow/block rules explicitly. Removing a rule restores the hold default. Sender comparisons are case-normalised exact email addresses; domain wildcards are not supported. Allow rules match a single usable visible `From` address. A block matching either that address or the SMTP envelope sender takes precedence. Missing/ambiguous `From` remains held. The native interface verifies SPF for MAIL FROM and HELO, and verifies DKIM against DNS keys using the original SMTP bytes. A native allow rule additionally requires an SPF pass for the exact visible From domain or a DKIM pass from that exact domain covering the complete body. Failed, missing, ambiguous or unaligned authentication leaves mail held, even for an allowed address. Explicit approval still releases a selected message. The review preview and approved message display the verification results and inbound TLS status. Sender-supplied Authentication-Results headers cannot set these results. This is an exact-domain approval policy, not DMARC policy enforcement. On the optional Postfix/LMTP path, authentication remains the responsibility of the upstream filter; CoreMX cannot reconstruct the original peer IP from that socket and retains the existing sender-rule behavior.

## Persistence and limits

Held original MIME and metadata use the existing encrypted KV/blob store in mailbox-scoped `quarantine` records. They are excluded from Inbox, search and native-client message synchronization until approved. Calendar invitation changes are applied only on release. Quarantine bytes reserve mailbox quota; approval converts the reservation to message usage in the same commit. Discard releases the reservation. Unreferenced bytes are physically reclaimed by the existing opt-in offline blob maintenance, not immediately erased from backups.

Each mailbox may hold 500 messages and 1,000 sender rules. At capacity, incoming mail receives a temporary error; accepted messages are not silently dropped. Held messages persist until the owner acts; no automatic expiry, notification email, bulk release, attachment download from quarantine or administrative cross-mailbox reading is implemented. The text preview is capped at 128 KiB and uses escaped text, with no remote image requests or active HTML.

## Authenticated endpoint

Uses the existing Central WebSocket API: controller `coremx`, handle **`mail.inbound`**, with `data.mailbox`. It requires the current passkey session and mailbox ownership. Administrators do not gain permission to read somebody else's held mail. This is not an unauthenticated HTTP allow/block URL.

| `data.action` | Additional fields | Result |
| --- | --- | --- |
| `list` (default) | `offset` (optional) | 50 held summaries, total, sender rules; no raw blob IDs |
| `read` | `id` | Safe text preview and attachment metadata |
| `approve` | `id` | Release one message |
| `allowSender` | `id` | Release one message and allow future sender mail |
| `blockSender` | `id` | Discard one message and block sender |
| `discard` | `id` | Discard one message |
| `rule` | `sender`, `value: "allow"` or `"block"` | Add/update an exact-address rule |
| `removeRule` | `sender` | Remove the rule |

Rule lookup is local to the mailbox at delivery time. Native SMTP can reject an envelope block at RCPT; visible-From blocks are checked after DATA. LMTP returns a per-recipient failure after receiving the message. Because Postfix may have already accepted public SMTP responsibility by then, its subsequent handling can produce a bounce. Moving all rejection to the public SMTP transaction requires integrating these checks into that public ingress; the current Postfix socket-map lookup checks recipient existence only.
