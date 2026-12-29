# JetPrint | Build with Codex evidence pack

JetPrint gives customers a self-service way to submit print jobs from their phones. They scan a shop’s kiosk QR code, upload files, configure and preview the order, pay, and receive a pickup code. The shop runs a desktop kiosk that checks printer capabilities, releases jobs, and tracks them in a local queue. The project combines a browser workspace and Node.js relay with a React and Rust/Tauri desktop app.

- [Public source repository](https://github.com/dharantej1/JetPrint)
- [Runnable desktop release v1.0.1](https://github.com/dharantej1/JetPrint/releases/tag/v1.0.1) · [Owner setup guide for v1.0.1](https://github.com/dharantej1/JetPrint/blob/v1.0.1/OWNER_SETUP_GUIDE.md)
- [Live JetPrint site](https://jetprint.onrender.com/) · [Downloads](https://jetprint.onrender.com/downloads)

## Challenge window

**Assigned start date, submission deadline, and project eligibility are pending participant confirmation.** The public GeeksforGeeks page describes a month-long contest and says the workshop invite contains the date and time slot. The public materials reviewed did not specify the calendar dates for this submission. [Official event page](https://www.geeksforgeeks.org/build-with-codex) · [Organizer’s activation guide](https://media.geeksforgeeks.org/auth-dashboard-uploads/main.pdf#page=5)

The earliest visible JetPrint commit is dated **November 12, 2026**. Release `v1.0.1` was published **December 29, 2026** from commit `070d98d`. These are repository milestones. [First commit](https://github.com/dharantej1/JetPrint/commit/ebfa004) · [Release commit](https://github.com/dharantej1/JetPrint/commit/070d98d) · [Published release](https://github.com/dharantej1/JetPrint/releases/tag/v1.0.1)

## 1. Understand

JetPrint serves two people in the same transaction. The customer needs to know what will be printed and what it costs. The print-shop operator needs each paid job to reach a printer that can handle it. In the **Add printer duplex options** session, the builder asked Codex to examine the case where a customer requests double-sided output and the shop has a simplex-only printer. That gave the feature a concrete acceptance condition. A compatible printer must be available for the selected settings, and the customer or operator must explicitly confirm any switch to single-sided output. [PR #10](https://github.com/dharantej1/JetPrint/pull/10) · [Relay capability rules](https://github.com/dharantej1/JetPrint/blob/v1.0.1/cloud-relay/README.md#photo-layouts-and-printer-capabilities)

## 2. Plan

In the same session, the builder requested an explanation before implementation. The feature work covered per-printer settings, customer checkout validation, kiosk release, and the offline queue case. The documentation plan mapped each behavior to the page where people need it. The print walkthrough covers uploads and layouts, the pricing page explains billable sides, and the owner guide explains printer settings and job holds. This is the recorded plan for the feature work. The original project-wide workshop plan is pending supporting evidence. [Feature PR](https://github.com/dharantej1/JetPrint/pull/10) · [Documentation commit](https://github.com/dharantej1/JetPrint/commit/c2204eb)

## 3. Build

- Codex helped add photo editing, collage and ID card layouts, per-printer capability matching, and offline queue handling on macOS, Windows, and Linux. The relay checks settings before issuing an order, and the kiosk checks them again when releasing a job. [Feature implementation](https://github.com/dharantej1/JetPrint/commit/dba5b50) · [Layout and macOS queue changes](https://github.com/dharantej1/JetPrint/commit/a19068d) · [Windows and Linux queue changes](https://github.com/dharantej1/JetPrint/commit/acb8f92)
- In **Build JetPrint Cloud Relay experience**, Codex helped build the public relay site and connect platform-specific download buttons to GitHub release assets. The session records the implementation, test work, and commit. [Relay website commit](https://github.com/dharantej1/JetPrint/commit/4b6e53b)

## 4. Test

The Codex session and PR #10 record **33 relay tests and 48 kiosk tests passing**. The relay suite exercises uploads, pricing, job dispatch, printer capability validation, reconnect behavior, and document layouts. The kiosk suite includes queue eligibility and local persistence. Codex also recorded a simulated checkout at phone and desktop widths with one order containing an image grid, a duplex collage, and an ID card copy. The walkthrough checked job dispatch and pickup code display. Physical output and live Windows and Linux spooler behavior remain unverified in this evidence. [PR #10 verification](https://github.com/dharantej1/JetPrint/pull/10) · [Relay test suite](https://github.com/dharantej1/JetPrint/blob/v1.0.1/cloud-relay/tests/relay.test.ts) · [Developer verification notes](https://github.com/dharantej1/JetPrint/blob/v1.0.1/DEVELOPER_DOCS.md#verification-scope)

To repeat the automated checks from the release checkout, run the following with the [documented prerequisites](https://github.com/dharantej1/JetPrint/blob/v1.0.1/README.md#prerequisites).

```sh
(cd cloud-relay && npm ci && npm test)
(cd desktop-kiosk && npm ci && npm run build)
(cd desktop-kiosk/src-tauri && cargo test --locked --lib)
```

## 5. Review

The **Add printer duplex options** session records Codex running `git diff --check` and updating the PR description to match the shipped platform behavior and test scope. The updated description records offline queue support across the three operating systems and calls out the outstanding hardware checks. That session and the merged PR are the review artifacts. GitHub returned no formal review submissions for PR #10 at the time of the audit. [Merged PR and review notes](https://github.com/dharantej1/JetPrint/pull/10)

## 6. Document

Codex helped update the customer-facing print guides and the technical documentation alongside the feature changes. The guides explain how to set up a kiosk, choose printer capabilities, interpret queue statuses, and run development checks. This repository also includes operating instructions for coding agents. [Documentation commit](https://github.com/dharantej1/JetPrint/commit/c2204eb) · [README](README.md) · [Owner setup guide](OWNER_SETUP_GUIDE.md) · [Developer docs](DEVELOPER_DOCS.md) · [AGENTS.md](AGENTS.md)

## 7. Ship

The **Add printer duplex options** session records Codex checking the merged commit, tagging `v1.0.1`, pushing the tag, and updating the release notes. The published release contains installers for macOS, Windows, and Linux, including ARM64 Linux, and the audit confirmed HTTP 200 responses from the live homepage and downloads page. To try the app, install the package for your operating system and follow the owner guide. Use a local relay with `DEV_MODE=true` and a synthetic file for a checkout walkthrough without a real payment. [Published installers](https://github.com/dharantej1/JetPrint/releases/tag/v1.0.1) · [First-run setup](https://github.com/dharantej1/JetPrint/blob/v1.0.1/OWNER_SETUP_GUIDE.md#3-first-run-setup-wizard-5-steps) · [Local relay setup](https://github.com/dharantej1/JetPrint/blob/v1.0.1/cloud-relay/README.md#setup)

## 8. Automate

A version tag triggers GitHub Actions to build the kiosk across five platform and architecture targets. After the build matrix succeeds, a separate job assembles the Tauri updater manifest and uploads `latest.json` to the release. The Codex session records using the tag and monitoring the pipeline. GitHub confirms the `v1.0.1` workflow completed successfully, and the manifest is present among the published assets. [Release workflow](https://github.com/dharantej1/JetPrint/blob/v1.0.1/.github/workflows/release.yml) · [Successful v1.0.1 run](https://github.com/dharantej1/JetPrint/actions/runs/52503581470) · [Updater manifest](https://github.com/dharantej1/JetPrint/releases/download/v1.0.1/latest.json)

## Codex session inventory

The accompanying session archive is a separate attachment. It includes the accessible prompts, Codex progress messages and final responses, turn timestamps and durations, model and effort settings, recorded token usage, and tool activity. The export covers **seven sessions with readable transcripts**. Three additional connected records expose session metadata only. The submission chat was active during capture.

| First recorded (UTC) | Session | Model and effort | Recorded work |
| --- | --- | --- | --- |
| 2026-11-29 | JetPrint remote Codex session | `gpt-6.2-astra` · medium | Connected Codex transcript and shell activity |
| 2026-12-26 | Test and run JetPrint locally | `gpt-6.3-astra` · high | Local runtime and repository checks, shell commands, connector calls, and file edits |
| 2026-12-27 | Build JetPrint Cloud Relay experience | `gpt-6.2-astra` · medium | Public relay site and dynamic downloads, regression checks, and Git commit preparation |
| 2026-12-27 | Explain AdSense setup options | `gpt-6.2-astra` · medium | AdSense setup guidance and repository changes |
| 2026-12-28 | Locate ad script insertion point | `gpt-6.2-astra` · medium | Website inspection and ad script placement |
| 2026-12-28 | Add printer duplex options | `gpt-6.2-astra` and `gpt-6.2-sol` · medium | Requirements discussion, cross-platform implementation, build and test checks, documentation, PR updates, release tagging, and workflow monitoring |
| 2026-12-29 | Plan Codex challenge submission | `gpt-6.2-sol` · medium | Read-only project audit, public-source research, and submission documentation |

The local log records models and effort per turn. Connected history exposes those settings at the session level and leaves token usage and individual message timestamps unavailable. Cached input is included in the recorded input total. The earliest accessible transcript starts November 29, after the first visible repository commit. The archive identifies gaps so that missing history stays visible.

The session descriptions are paraphrased from the Codex records. The linked commits, checks, and release assets let reviewers verify the work from this document. Test results above come from the recorded development runs. The submission audit verified the public repository, release assets, workflow conclusion, and live HTTP responses.
