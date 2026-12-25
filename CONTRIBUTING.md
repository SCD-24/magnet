# Contributing to Magnet

This page says how to report a problem, how to send a change, and what we need from you before we
look at a pull request.

Magnet is source-available under the [PolyForm Noncommercial License 1.0.0](LICENSE). We also sell
commercial licenses (see [COMMERCIAL.md](COMMERCIAL.md)). That is why a pull request needs a
contributor agreement.

## Report a bug or ask for a feature

Anyone with a GitHub account can open an issue at <https://github.com/SCD-24/magnet/issues>. Search
first, because someone may have reported it already. Use the issue template that fits, or a blank
issue when none does. You do not need to sign anything to open an issue.

For a bug, tell us:

- the commit of `main` you run, and whether you use `deploy/install.sh` (local or domain), plain
  Docker Compose or the Helm chart;
- what you did, what you expected and what happened;
- the log lines that matter, with passwords, tokens and keys removed.

For a feature, tell us:

- the problem you want solved;
- who it affects;
- what you tried.

## Ask a question or share an idea

Anyone with a GitHub account can start a discussion at
<https://github.com/SCD-24/magnet/discussions>.

- Questions go in [Q&A](https://github.com/SCD-24/magnet/discussions/categories/q-a).
- An idea that is not yet a concrete request goes in
  [Ideas](https://github.com/SCD-24/magnet/discussions/categories/ideas). When it is concrete, open
  a feature request issue.

## Report a security problem

Do not open an issue or a pull request for it. Report it privately as described in
[SECURITY.md](SECURITY.md).

## Send a pull request

We take pull requests only from collaborators: accounts the owner has invited to this repository. A
pull request from anyone else is closed without review. If you are not a collaborator and want a
change, open an issue and describe it. We decide there whether to make it.

If you are a collaborator:

1. For anything larger than a small fix, open an issue first and wait for an answer. We may say no,
   and it is better to hear that before you do the work.
2. Work on a branch off `main` in this repository, not in a fork. Keep one change per pull request.
3. Run the checks listed under [What to run](#what-to-run).
4. Open the pull request and fill in the template. On the `Agent:` line write `human`, or
   `outside Magnet: <tool>` if an AI tool wrote the change.
5. Post the agreement comment from the next section.

We review a pull request only after everyone who wrote it has agreed to the contributor agreement.
A pull request without the agreement comment is not reviewed and may be closed. We are a small team,
so a review can take a while, and we do not merge every pull request.

## Contributor agreement

Read [CLA.md](CLA.md) before you agree. In short:

- you keep the copyright in your change;
- you allow us to use it in Magnet and to license it under any license, including commercial ones;
- we keep offering it under the license Magnet has on the day you send it, which today is the
  PolyForm Noncommercial License;
- you give us a license to any patent of yours that the change needs;
- you confirm that the change is yours to give and, if you have an employer, that your employer has
  approved the agreement.

This summary is not the agreement. The text in CLA.md is what counts.

To agree, post this comment on your pull request from your own GitHub account:

```text
I have read the Magnet Individual Contributor License Agreement, version 1.0, in CLA.md, and I agree to it.
```

Post it on every pull request. Everyone who wrote a commit in the pull request posts it. Please do
not edit or delete the comment later. If you do, we ask you to post it again.

### If your employer owns your work

If you wrote the change as part of your job, or your contract gives your employer the rights to what
you write, do not post the comment. Email glenn.chon@gmail.com before you open the pull request. We
send a company agreement, and a person who may sign for the company signs it. The same applies if you
are under 18: email us first.

### Code you did not write

Send only code you wrote yourself. If you want to include someone else's code, open an issue first,
say where the code comes from and which license it has, and wait for our answer.

## What to run

You need the tools listed under [Prerequisites](README.md#prerequisites). Then:

```sh
pnpm install
pnpm lint
pnpm typecheck
pnpm test
```

If your change touches the database or a service, also run the integration tests. The steps are in
the README under [Integration tests](README.md#integration-tests).

In the pull request, list what you ran and what you did not run. GitHub Actions also runs CI on
every pull request. The local merge gate is still required before merge.

We read the whole change before we run any of it. Our agents only read the diff, install
dependencies with install scripts turned off, and run lint, typecheck and tests in a throwaway
sandbox with no network. We run the [merge gate](docs/conventions/merge-gate.md) only after that
reading, on a throwaway machine that holds no GitHub credentials, or the owner runs it. Details are
in [Outside contributions](docs/conventions/outside-contributions.md#running-the-code).

## Code of conduct

Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
