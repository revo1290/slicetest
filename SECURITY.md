# Security policy

## Supported versions

While slicetest is at 0.x, security fixes are released for the latest published minor series. Install the newest patch in that series. Earlier minor series do not receive backports. The [release list](https://github.com/revo1290/slicetest/releases) and [changelog](CHANGELOG.md) show available updates. The [1.0 planning issue](https://github.com/revo1290/slicetest/issues/17) tracks the support policy for 1.x.

## Report a vulnerability privately

Sign in to GitHub, go to [Security advisories](https://github.com/revo1290/slicetest/security/advisories) and select **Report a vulnerability**. Reports in English and Japanese are welcome. Keep vulnerability details out of public issues, pull requests and discussions.

Include the affected slicetest version, the environment and configuration involved, the impact, and the smallest safe reproduction you can share. Remove credentials, personal data and production URLs from attachments and logs.

報告は日本語でも受け付けています。[Security advisories](https://github.com/revo1290/slicetest/security/advisories) の **Report a vulnerability** から非公開で送ってください。

## Response and disclosure

- Maintainers aim to acknowledge reports within seven calendar days. The time needed for investigation and a fix depends on the report.
- Maintainers discuss scope and impact with the reporter in the private GitHub advisory, then prepare and verify a fix.
- Maintainers coordinate disclosure with the reporter, request a CVE through GitHub when eligible and publish a GitHub Security Advisory with affected versions, fixed versions and any available workarounds. The [changelog](CHANGELOG.md) links to the advisory when the fix is released.

For host access, network behavior and data retention, see the [security model](docs/security-model.md).
