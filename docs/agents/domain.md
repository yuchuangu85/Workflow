# Domain Docs

This repository uses a single-context domain documentation layout.

## Before exploring

Read the following documents when they are relevant to the work:

- `CONTEXT.md` for the repository's domain vocabulary.
- Relevant ADRs under `docs/adr/`.

If either location does not exist, proceed silently. Domain documents are created lazily when terminology or architectural decisions are resolved.

## Current layout

```text
/
├── CONTEXT.md
├── docs/
│   └── adr/
└── packages/
```

## Use the glossary vocabulary

When naming domain concepts in issue titles, plans, tests, code, or documentation, use the terms defined in `CONTEXT.md`.

If a required concept is missing, first determine whether existing terminology already covers it. Record genuine vocabulary gaps through the domain-modeling workflow.

## Flag ADR conflicts

If proposed work contradicts an accepted ADR, surface the conflict explicitly instead of silently overriding the decision.
