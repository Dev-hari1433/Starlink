# Publishing Starlink in the Microsoft Store

Windows 11 blocks unsigned programs when Smart App Control is on. A program from
the Store is signed by Microsoft, so this is the free way around that: no
certificate to buy. Signing the installer yourself is described at the end.

## 1. Register (free, once)

- [ ] Open <https://storedeveloper.microsoft.com>, choose **Get started for free**
      and **Individual developer**, and sign in with a personal Microsoft account.
- [ ] Confirm who you are with an identity document and a selfie.
- [ ] An individual account is for publishing that is not part of a business. For
      a business, register a company account instead.

## 2. Reserve the name

- [ ] In [Partner Center](https://partner.microsoft.com/dashboard), open **Apps and
      games**, **New product**, **MSIX or PWA app**, and reserve a name.
      "Starlink" is a registered trademark of SpaceX, and the Store rejects names
      that infringe one. Expect to need another name here; it also has to replace
      `DISPLAY_NAME` in `app/windows/packaging/package.ps1`.
- [ ] Open **Product management**, **Product identity**. Copy three values into the
      repository on GitHub under **Settings**, **Secrets and variables**,
      **Actions**, **Variables**. Capital letters and spaces matter.

| Partner Center | GitHub variable |
|---|---|
| Package/Identity/Name | `MSIX_IDENTITY_NAME` |
| Package/Identity/Publisher (`CN=...`) | `MSIX_PUBLISHER` |
| Package/Properties/PublisherDisplayName | `MSIX_PUBLISHER_NAME` |

- [ ] Run the workflow **CI** again. The artifact `starlink-windows` now also holds
      `starlink-store.msix`. It is not signed on purpose: Microsoft signs it after
      the review.

## 3. First submission, for testers only

Do this before anything is public. Once a product has had a public audience, it
can't be limited to a private one any more.

- [ ] Under **Engage**, **Customer groups**, create a **known user group** with the
      Microsoft account addresses of your testers, and your own.
- [ ] Start a submission. **Pricing and availability**: free, visibility **Private
      audience**, and choose the group.
- [ ] **Packages**: upload `starlink-store.msix`.
- [ ] **Properties**: category Utilities & tools. The app uses the network, so give
      the address of a privacy policy.
- [ ] **Age ratings**: answer the questions. People can send each other files
      without moderation.
- [ ] **Store listing**: description and at least one screenshot.
- [ ] **Submission options**: say why the app needs `runFullTrust`:

      > Desktop app written with Flutter and Rust. It needs full trust to read and
      > write the files and folders that the person picks anywhere on the computer,
      > and to keep a tray icon while transfers run.

- [ ] Add notes for the reviewers: the app needs a second device. They can install it
      on two computers, or use `receive` and `send` on one.
- [ ] Submit, wait for the review, and have a tester install it from the link under
      **Product identity** while signed in to the Store with the listed account.

## 4. Later versions, and testing them first

- [ ] Raise `version` in `app/pubspec.yaml`. The Store needs a first number of at
      least 1 and keeps the fourth number for itself.
- [ ] **Package flights**: on the overview of the app, **New package flight**, choose
      the known user group and upload the new `starlink-store.msix`. Testers get it,
      everyone else keeps the version they have.
- [ ] When it is good, upload the same file in a normal submission.

## What the package contains

`app/windows/packaging/msix/AppxManifest.xml` asks for `internetClient`,
`privateNetworkClientServer` and `runFullTrust`, nothing else. It also lets the app
through the firewall on private networks, without a question. The app keeps its
state in `%LOCALAPPDATA%\Starlink`; for a packaged app, Windows keeps that folder
with the package and deletes it with the app. "Send with Starlink" in Explorer is
part of the installer version only.

## Outside the Store: signing the installer

CI signs every program, every library, the installer, its uninstaller and the MSIX
when it finds credentials, and then checks each signature with
`signtool verify /pa /all`. Without credentials it says `SKIPPED signing` in the log.

**A certificate file**, from a certificate authority that Windows trusts:
set the secrets `WINDOWS_CERT_PFX_BASE64` and `WINDOWS_CERT_PASSWORD`.

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes('certificate.pfx')) | Set-Clipboard
```

**Azure Artifact Signing**: set the secrets `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and
`AZURE_CLIENT_SECRET`, and the variables `AZURE_SIGNING_ENDPOINT`,
`AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE` and `AZURE_SIGNING_SUBJECT` (the
subject of the certificate, `CN=...`).

Two things to know before paying for anything:

* A certificate that you make yourself does not help. Smart App Control accepts only
  certificates from authorities that Windows trusts.
* Azure Artifact Signing gives public certificates to individuals in the USA and
  Canada only (checked in January 2027). Certificate authorities have no such limit,
  but most now keep the key in their cloud or on a USB stick, and not in a `.pfx`
  file. Ask for one that works with `signtool`; `app/windows/packaging/sign.ps1` is
  the only file to change for it.

On your own computer, with the Windows SDK and Inno Setup 6:

```powershell
cd app
flutter build windows --release
pwsh windows/packaging/package.ps1     # build/windows/packages
```
