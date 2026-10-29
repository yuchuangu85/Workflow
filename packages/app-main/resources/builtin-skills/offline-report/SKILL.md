---
name: offline-report
description: Build a local Markdown report from bundled guidance and a template without network access or third-party Python dependencies.
---

# Offline Report

Read `references/report-guide.txt` and `assets/report-template.md` before using
the declared `build-report` Tool. Pass a nonempty `title` (at most 120 characters).
The Tool reads both bundled resources and returns a `report.md` artifact.

Execution requires a configured Python runtime, explicit Trust Grant, and a
prepared environment. Importing or discovering this Skill does not grant code
execution permission. No network, secrets, or external processes are required.
