# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities **privately** through GitHub Security Advisories:

**<https://github.com/SCD-24/magnet/security/advisories/new>**

**Do not open a public issue, pull request or discussion for a vulnerability.** Public reports put
every user at risk before a fix exists. If you are unsure whether something is a security problem,
report it privately anyway.

## What to include

A good report helps us reproduce and fix the problem quickly. Where you can, include:

- A description of the vulnerability and its impact (what an attacker could do).
- The affected component, file or endpoint, and the commit SHA of `main` you tested.
- Step-by-step instructions to reproduce, or a proof of concept.
- Your environment (for example Docker Compose or Helm, and any relevant configuration).
- Any suggested fix or mitigation, if you have one.

Please do not include real user data, credentials or secrets you found while testing. Redact them.

## What to expect

Magnet is maintained by a small team. We will make a best-effort attempt to acknowledge your report
within 7 days. We have no hard SLAs for triage, fixes or disclosure, but we will keep you informed
of progress and agree a coordinated disclosure date with you. We are happy to credit you in the
advisory unless you prefer to stay anonymous.

## Supported versions

Only the latest commit on the `main` branch is supported, and security fixes are made there. Version
tags (`v*`, the first is `v0.1.0`) mark a commit and do not get fixes of their own. Please verify an
issue against current `main` before reporting it.

## Scope

In scope:

- The code in this repository.
- The Docker Compose configuration (`docker-compose.yml`, `deploy/compose`) and the Helm chart
  (`deploy/helm`) shipped in this repository.

Out of scope:

- Any hosted instance of Magnet. Automated scanning, load testing or other active testing of a
  hosted instance is not permitted without our prior written permission.
- Social engineering, phishing, and physical attacks against maintainers or users.
- Vulnerabilities in third-party dependencies that do not affect Magnet. Please report those to the
  upstream project.
- Findings that need an already-compromised host, or a deliberately insecure configuration.

## Test keys in this repository

Five files contain private keys on purpose. They are test fixtures. No deployment uses them, and
they protect nothing:

- `crates/service-kit/src/fixtures/openssl-vm-ca.key`
- `services/policy-guard/src/oidc/rsa_keys.json`
- `packages/service-kit/src/__fixtures__/test-allowed.key`
- `packages/service-kit/src/__fixtures__/test-other.key`
- `packages/service-kit/src/__fixtures__/test-server.key`

They are excluded from GitHub secret scanning in `.github/secret_scanning.yml`. Reports about these
five keys are out of scope. A private key anywhere else in the repository is not a known test key:
please report it.

## Safe harbour

We support good-faith security research. If you act in good faith and follow this policy, we will
not pursue or support legal action against you for your research. Good faith means that you:

- Make a reasonable effort to avoid privacy violations, data destruction and service disruption.
- Only access the data you need to demonstrate the vulnerability, and stop when you have.
- Do not exploit a vulnerability beyond what is needed to prove it.
- Give us a reasonable time to fix the issue before you disclose it publicly.

This is not a legal authorisation to break any law or to test systems we do not control, and it
does not bind third parties.
