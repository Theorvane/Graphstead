---
name: Bug report
about: Report a reproducible defect with expected behavior and acceptance checks
title: ""
labels: "type:bug,state:triage"
assignees: ""
---

## Problem and impact
Who is affected, severity/frequency, and any safe workaround? Do not include private notes or credentials.

## Environment and revision
Commit SHA/version, browser/OS, local or authorized target, relevant configuration with secrets removed.

## Reproduction
1. Give minimal steps and synthetic input.
2. Describe the observed result; attach sanitized errors or evidence.

## Expected behavior
State the expected observable result and the contract it follows.

## Scope and acceptance checks
- [ ] A regression check reproduces the defect before the fix and passes afterward.
- [ ] Relevant existing behavior still passes; specify commands or manual observations.

## Dependencies, phase gates and risks
Link related issues/PRs; note compatibility, permissions/security/data impact, integration risks and gates.

## Implementation and evidence
Owner: TBD. Issue-linked branch and early draft PR: TBD. Record tested SHA, checks/results and independent Code Reviewer actual-head evidence in the PR.

## Branch, triage and conventions
Select priority and area labels; identify owner/blockers. Branch from current dev
using fix/issue-<number>-<summary>, open an early draft PR to dev, and use a
Conventional Commit PR title. Preserve acceptance and release/permission phase gates.
