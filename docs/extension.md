# Signing in through Nixie Link

Nixie signs in by adopting the YouTube session from a browser on the same computer. A Chromium
browser on Windows that has moved to App-Bound Encryption (Chrome 127 and later today, and any other
Chromium browser once it takes the same change) keeps its cookie database readable only by the browser
itself, so Nixie cannot read it without impersonating the browser. Nixie refuses that workaround.
Firefox everywhere, every browser on macOS and Linux, and a Windows Chromium browser still on the
older scheme are read from disk and need no extension. The Nixie Link extension asks the
browser for the same cookies through its normal extension API instead.

Nixie Link is a Chromium extension. It works in Chrome, Edge, Brave, Vivaldi and Chromium on Windows,
macOS and Linux. Firefox has no extension and needs none. On Linux it reaches only a browser installed
the traditional way: a snap or flatpak browser cannot launch the native host outside its confinement,
so neither sign-in path reaches it.

## Install

Nixie Link is not published to a browser marketplace. Install it only from its GitHub repository:
[NixiePlayer/nixie-link-extension](https://github.com/NixiePlayer/nixie-link-extension).

1. Install and start Nixie.
2. Download and unzip the latest `nixie-link-<version>.zip` GitHub release.
3. Open `chrome://extensions`, `edge://extensions`, `brave://extensions`, or the equivalent page.
4. Turn on **Developer mode**, select **Load unpacked**, and select the unzipped folder.
5. Confirm that the extension ID is `pgknibkmcmahfafgbkndpkkcpciigleb`.
6. Open Nixie Link from the toolbar and copy its pairing code.
7. Paste the code into the connected browser row on Nixie's sign-in screen, then select **Connect**.

The stable extension ID lets the browser find Nixie's native host. It does not authenticate unpacked
code. The private pairing code authenticates each cookie request. Download only from the named
repository and keep the pairing code private.

## Security and refresh

The extension sends no cookies in its connection hello. Nixie sends a fresh nonce and HMAC proof when
it needs current cookies, at most once a minute. The extension ignores a request without a valid proof
and encrypts each accepted payload with AES-256-GCM. The native relay cannot read that payload. Nixie
also binds each response to the socket that received its request and validates every cookie field.

Nixie protects its saved pairing value through Electron `safeStorage`. On Linux, pairing needs an
unlocked system keyring. Nixie refuses the insecure `basic_text` fallback.

Signing out of YouTube returns an authenticated empty set, which clears the copied Nixie session.
Nixie cannot tell a closed browser from a removed extension, so five minutes after the browser closes
it clears the session too, and signs in again by itself once the browser is back.
Resetting the pairing code or removing the extension makes refresh fail, which also clears the copied
extension session. Signing out inside Nixie clears its session and linked-account record immediately.

This protects against a simple replacement of the registered native host. It cannot protect against
malware that already runs as the same operating-system user and can read or alter the browser profile.
The extension is unpacked, and the Windows app is currently unsigned.

## Troubleshooting

| Message or state | Meaning and action |
| --- | --- |
| Specified native messaging host not found | Start Nixie once, then reload the extension. |
| Access to the specified native messaging host is forbidden | The extension ID is not the fixed ID that Nixie allows. Use the official repository copy. |
| Native host has exited | Nixie is not running, or its per-run local token is stale. Restart Nixie and reload the extension. |
| Extension pull timed out | The pairing code is wrong, was reset, or the browser closed. Copy the current code again. |
| Unlock a system keyring before pairing the extension | Linux has no secure keyring backend available. Start or unlock the desktop keyring and retry. |
| Not signed in to music.youtube.com | That browser profile holds no YouTube session. Sign in there, and the row offers the pairing field by itself. |
| Nixie goes back to the sign-in screen by itself | Open music.youtube.com in the linked browser. If it is signed out there too, the browser lost the session: see below. If it is signed in, check that the browser was not closed for more than five minutes. |

### Brave signs out of YouTube

Brave can lose a Google session a short time after sign-in, and Nixie follows it. Google binds its session
to the device in recent Chromium versions, and Brave failed to renew that binding
([brave-browser#61847](https://github.com/brave/brave-browser/issues/61847)). Brave 1.101.66 carries a fix,
so update first. If it still happens, set both `brave://flags/#enable-standard-device-bound-session-google`
and `brave://flags/#enable-standard-device-bound-session-credentials` to **Disabled**, restart Brave and
sign in to YouTube again. That turns off a protection against stolen cookies, so set them back once
Brave no longer needs it. Linking another browser avoids the problem as well.

A running Chromium browser can lock its cookie database on Windows, which can hide it from Nixie's
disk list. Nixie Link reads through the browser API and does not have that file-lock problem.
