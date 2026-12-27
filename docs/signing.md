# Signing and notarizing Nixie for macOS

This is the macOS half of the release. Notarization, stapling, Gatekeeper and the Developer ID
certificate are Apple's alone, and every command here needs a Mac to run on. Windows and Linux ship
unsigned today, which the last section covers.

Everything below assumes the repository as it stands: there is no `mac.identity` in the build
config and no entitlements file, because electron-builder finds the certificate in your keychain by
itself and the default entitlements it writes under `hardenedRuntime` are the three Electron needs
(`allow-jit`, `allow-unsigned-executable-memory`, `disable-library-validation`). Nothing here asks
you to override any of that.

## 1. Create the certificate (once, on your Mac)

1. You need a paid Apple Developer Program membership, with your Apple ID holding the Account
   Holder or Admin role on the team. Notarization is not available without it, and neither is the
   certificate type below.
2. Xcode, Settings, Accounts, select your Apple ID, select the team, **Manage Certificates**,
   **+**, **Developer ID Application**. Xcode generates the key pair and installs the identity into
   your login keychain.
3. Check it landed:

   ```sh
   security find-identity -v -p codesigning
   ```

   You want a line reading `Developer ID Application: Your Name (TEAMID)`. An
   `Apple Development` identity is not a substitute: for a non-MAS distribution build
   electron-builder looks for `Developer ID Application` and nothing else, so a build with only the
   development certificate fails to sign. Keep exactly one `Developer ID Application` identity in
   the keychain, otherwise electron-builder cannot choose between them.
4. Mint an app-specific password for notarization at account.apple.com, under Sign-In and Security,
   App-Specific Passwords. Your normal Apple ID password does not work.

Nothing from this step is committed. No certificate, no key, no identity name in the config.

## 2. Point the build at your credentials

Copy the template and fill it in:

```sh
cp electron-builder.env.example electron-builder.env
```

```sh
APPLE_ID=you@example.com
APPLE_TEAM_ID=XXXXXXXXXX
APPLE_APP_SPECIFIC_PASSWORD=xxxx-xxxx-xxxx-xxxx
NIXIE_RELEASE_GATES_ACCEPTED=auth,range,pcm,lyrics-rights
```

`electron-builder.env` is gitignored, is read by electron-builder's own CLI from the project root,
and is in electron-builder's default exclusion list, so it can never be packed into the app. A
variable already exported in your shell wins over the file. `pnpm release:gate` runs as a process of
its own and reads the same file through `--env-file-if-exists`.

The certificate is deliberately absent from that file. Locally the keychain identity from step 1 is
the signature. `CSC_LINK` and `CSC_KEY_PASSWORD` exist only for CI, where there is no keychain.

## 3. Build a signed and notarized release locally

```sh
pnpm dist
```

That runs the release gates, builds, signs with the keychain identity, notarizes, staples the
ticket to the app, and produces the DMG and ZIP for both architectures under `release/`. Each disk
image is then signed with the same identity, submitted to Apple in its own right, and stapled: it
is the file a reader double-clicks, and Gatekeeper judges it before the app inside it is ever
reached. The DMGs are named `Nixie-<version>-intel.dmg` and
`Nixie-<version>-applesilicon.dmg`, which `scripts/finish-dmgs.mjs` does after the build, since
electron-builder itself only knows them as `x64` and `arm64`. That same hook is what
notarizes them, and it renames first so the file Apple mints a ticket for is the file that ships.
The ZIPs beside them keep `arm64` in the name on purpose: that substring is how the updater tells
the two apart. `release/` ends up holding exactly what a release publishes, those four plus the two
ZIP blockmaps and `latest-mac.yml`, so a local build is the release rehearsed.

Verify the image first, in the order a reader meets it:

```sh
codesign --verify --strict --verbose=2 release/Nixie-<version>-applesilicon.dmg
xcrun stapler validate release/Nixie-<version>-applesilicon.dmg
spctl -a -vvv -t open --context context:primary-signature release/Nixie-<version>-applesilicon.dmg
```

`spctl` must report `accepted` with `source=Notarized Developer ID`. An image that is signed but
carries no ticket is rejected the same way an unsigned one is, and `-t open` with that context is
the assessment macOS actually makes on a downloaded disk image, which `-t install` and `-t exec` do
not stand in for.

Then the app inside it:

```sh
codesign -dv --verbose=4 "release/mac-arm64/Nixie (Beta).app" 2>&1 | grep -E "Authority|Runtime"
spctl -a -vvv -t install "release/mac-arm64/Nixie (Beta).app"
xcrun stapler validate "release/mac-arm64/Nixie (Beta).app"
```

`spctl` must report `source=Notarized Developer ID` here too. `stapler validate` must report that
the ticket is present, which is what lets a downloaded copy open on a Mac that is offline or behind
a firewall. `release/mac-arm64` is the arm64 slice and `release/mac` the x64 one, and both ship, so
run all six against each. Mounting the image with `hdiutil attach` and running the app checks
against `/Volumes/Nixie (Beta) <version>-arm64/Nixie (Beta).app` is the same thing done to the copy that
actually ships, and worth it once before a release.

`pnpm dist` makes four submissions, an app and an image per architecture, and the two images go up
together rather than one after the other, so the wait is roughly three round trips rather than
four. It is still minutes of waiting on Apple, so this is not the command for ordinary iteration. The first submission a team ever makes is the exception
worth knowing about before you sit through it: with no history behind the account Apple vets it
apart from the routine path, and hours rather than minutes is normal. Every submission after it
goes at the usual speed. Run a long one under `caffeinate -is pnpm dist`, since a Mac that sleeps
mid-wait drops the connection `notarytool` is holding open.

That dropped connection is a failure mode of its own, and it does not mean what it says:

```
⨯ Failed to notarize via notarytool.  Failed with unexpected result:
Error: HTTPError(statusCode: nil, error: ... Code=-1001 "The request timed out."
```

`-1001` is this Mac giving up on the HTTPS poll, not Apple rejecting the build. The submission
carries on server side, and its id is in the failing URL, so ask about it rather than assume the
worst:

```sh
xcrun notarytool info <submission-id> --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" \
  --password "$APPLE_APP_SPECIFIC_PASSWORD"
```

`Accepted` there means Apple did its part and only the packaging was lost. `xcrun stapler staple`
attaches the ticket to the file already sitting in `release/`, whichever submission was dropped:
the app, which is what `scripts/staple.mjs` never got to do, or the disk image, which is
`scripts/finish-dmgs.mjs`. Re-running `pnpm dist` is safe either way: it submits afresh, which by
then is the fast path.

## 4. Local builds that skip all of it

```sh
pnpm package:mac
```

builds an ad-hoc signed app directory and never contacts Apple, even with the credentials sitting in
`electron-builder.env`. It builds no disk image either, since `--dir` is only the app directory, so
`dmg.sign` has nothing to reach and needs no switch of its own. `mac.notarize` is `false` in the
config and only `pnpm dist` turns it on
with `-c.mac.notarize=true`. That direction is the one that works: electron-builder coerces only
`mac.identity` from a string to a boolean, so a `false` passed as a CLI flag would arrive as the
truthy string `"false"`, while the skip test is a strict `=== false`.

Ad-hoc rather than unsigned because macOS refuses notifications from a bundle whose signature does
not validate. `pnpm dev` is unaffected and needs nothing from this document: `scripts/dev-app-name.mjs`
re-signs the renamed development bundle ad-hoc for that same reason, and a trusted signature would
buy nothing there and be wiped by the next `pnpm install`.

## 5. GitHub Actions

The workflow at `.github/workflows/release.yml` already consumes everything below. There is no
keychain-creation step to write: electron-builder imports `CSC_LINK` into a temporary keychain of
its own.

1. Keychain Access, **My Certificates**, right-click `Developer ID Application: ...`, **Export**,
   save as `.p12`, set a password. Exporting from that tab is what includes the private key.
2. Encode it:

   ```sh
   base64 -i DeveloperID.p12 | pbcopy
   ```

3. Repository Settings, Secrets and variables, Actions, add:

   - `CSC_LINK`, the base64 blob
   - `CSC_KEY_PASSWORD`, the `.p12` password
   - `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`
   - `NIXIE_RELEASE_GATES_ACCEPTED`, `auth,range,pcm,lyrics-rights`

4. Delete the `.p12` from disk.
5. Cut a release with `pnpm release:patch` (or `:minor`, `:major`), read what it is about to publish
   with `pnpm release:notes`, then `pnpm release:push`. The tag arriving on the remote is what runs
   the workflow, there is nothing to start from the Actions tab. Everything before that push is
   local and free to redo: `pnpm release:retag` moves the tag onto a fix committed after the bump,
   and the version stays the one nobody has seen. After the push it is a fact, and the only way out
   of a bad release is the next one.

No token has to be created for the publish itself. `GH_TOKEN` is the `secrets.GITHUB_TOKEN` Actions
mints for the run, and it reaches one job alone: the workflow-level permission is `contents: read`,
and only the `publish` job raises it to `contents: write` and sets `GH_TOKEN`, so the three platform
builds run with a token that cannot write a release. The Windows and Linux jobs need none of the
secrets above, and the Windows one is deliberately not given `CSC_LINK`. Every build step runs
`--publish never` and uploads workflow artifacts instead: electron-builder must not do the
publishing, since it runs a publisher per architecture and a draft is not keyed to its tag, which is
what produced two drafts for one tag in v0.1.1. `publish` downloads every artifact, verifies the
exact twelve-file list, and only then creates the draft (or reuses one that is still a draft, and
refuses a published one), uploads into it, and attaches the generated notes and publishes it in one
edit. The release stays a draft, invisible to every installed copy, until that last edit.

## Certificate maintenance

Expiry costs nothing that is already shipped. The signature carries a secure timestamp, so
Gatekeeper judges whether the certificate was valid when the app was signed rather than whether it
is valid today, and the notarization ticket is Apple's own and outlives the certificate either way.
An installed copy keeps opening indefinitely. What expiry costs is the ability to sign something
new, which is to say the next release and nothing else.

Renewal is a yearly job. A Developer ID Application certificate issued under
`Developer ID Certification Authority, OU=G2` is valid for roughly a year: the one issued on
Oct 29 2026 runs to Nov 28 2027. The G2 intermediate itself runs to `Sep 17 2031`, so the yearly
term is Apple's policy for the leaf, not truncation by the CA. Apple's original
`Developer ID Certification Authority` expires `Feb 1 22:12:15 2027 GMT`, and every certificate it
issued stops working on that same second, whatever its own dates said.

Read the issuer and the dates of what you hold rather than assume:

```sh
security find-certificate -c "Developer ID Application" -p | openssl x509 -noout -issuer -dates
```

The issuer must carry `OU=G2`. `codesign -dv` cannot tell the two apart: it prints only common
names, and both intermediates are named `Developer ID Certification Authority`. To check the chain
of a build, extract it with `codesign -d --extract-certificates <app>`, which writes `codesign0`
(the leaf), `codesign1` and `codesign2` into the current directory, and read the leaf with
`openssl x509 -inform DER -in codesign0 -noout -issuer`.

Renew through the developer portal rather than Xcode, since only the portal lets you choose the
intermediary:

1. Keychain Access, Certificate Assistant, **Request a Certificate From a Certificate Authority**,
   your email address, CA email empty, **Saved to disk**.
2. Certificates, Identifiers & Profiles, Certificates, **+**, **Developer ID Application**,
   **Continue**. The next page asks for the Developer ID Certificate Intermediary: choose
   **G2 Sub-CA**, never Previous Sub-CA, which issues a certificate that dies with the old CA. The
   "Intermediate Certificates" links at the foot of the first page are downloads of the
   intermediates, not that choice, and Xcode installs G2 by itself.
3. Upload the request, download the `.cer`, and double-click it into the login keychain.

Two things then have to be right.

The certificate must be issued under the **same team**. The designated requirement baked into every
signed copy pins `certificate leaf[subject.OU]` to the team id and tests the intermediate by marker
OID (`1.2.840.113635.100.6.2.6`), which both the original CA and G2 carry. So a same-team renewal
satisfies the identical requirement and the intermediate change is invisible, which is what keeps
`electron-updater` accepting the new build on every installed copy. A certificate from a different
team produces an app that Squirrel.Mac refuses as an update, stranding every install on its current
version with no remote way to fix it. Read the requirement off a build with `codesign -d -r-` if
there is ever any doubt.

Then **delete the expired identity from the keychain**. Renewal leaves two `Developer ID
Application` identities in it, and step 1 requires exactly one, since nothing here names the
certificate and electron-builder cannot choose between them. `security find-identity -v -p
codesigning` is the check, and the build failure when there are two reads nothing like a
certificate problem.

Nothing in `electron-builder.env` changes: `APPLE_ID`, `APPLE_TEAM_ID` and the app-specific
password all survive a renewal. Export the new certificate for CI as in step 5 and update
`CSC_LINK`, plus `CSC_KEY_PASSWORD` if the new `.p12` takes a different password. Renew a few weeks
early rather than on the day, since certificates overlap happily and the alternative is doing this
under pressure with a release waiting.

## Windows and Linux: unsigned, on purpose

Neither platform is signed, and `pnpm package:win`, `pnpm package:linux` and the two release jobs
need no credentials at all. The Windows job deliberately sets no `CSC_LINK` either: the secret holds
a macOS Developer ID certificate, and electron-builder picking it up there fails the build rather
than producing anything useful.

Linux costs nothing for it. An AppImage carries no signature anybody checks, and nothing on a Linux
desktop refuses one for the lack of it.

Windows costs one warning. SmartScreen shows the blue "Windows protected your PC" box on a first
download and the reader has to choose **More info** and then **Run anyway**. That is Microsoft
reporting an absence of reputation rather than a finding about the file, and reputation accrues per
build as installs happen, which means every new version starts most of the way back at the
beginning. The updater is unaffected: electron-updater verifies a signature only when the build
declares a `publisherName`, and an unsigned build declares none, so an installed copy updates itself
exactly as a macOS one does.

Adopting Windows signing is three things, in this order:

1. **A certificate.** An OV code signing certificate is issued to a verified organisation and is the
   cheaper option; an EV certificate is the one that starts with SmartScreen reputation rather than
   earning it, costs more, and since June 2023 has to live on a FIPS 140-2 Level 2 token or in a
   cloud HSM, which a GitHub Actions runner cannot hold. In practice that means a signing service
   (Azure Trusted Signing, SignPath, DigiCert KeyLocker) rather than a `.p12` in a secret.
2. **`WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD`** on the Windows release job, which is how
   electron-builder reaches a `.pfx` the way `CSC_LINK` reaches a `.p12`. They are named apart from
   the macOS pair precisely so one platform's certificate never reaches the other's build. A signing
   service is configured instead through `win.signtoolOptions`, or a custom `sign` hook.
3. **Knowing what changes for installed copies.** A signed build declares a `publisherName`, and
   from that release on electron-updater starts verifying it against every update it downloads. A
   later release signed under a different name, or an unsigned one, is then refused as an update,
   which strands installs with no remote fix. So this is a one-way door: take it with a certificate
   that will be renewed under the same subject, exactly as the macOS certificate has to be renewed
   under the same team.

`scripts/staple.mjs` already returns early unless the platform is `darwin` rather than relying on
electron-builder not calling it, so adding Windows signing does not accidentally send a `.exe` to
`xcrun stapler`.
