---
status: accepted
---

# ADR-017: Execute Skill scripts only through a trust-tiered Tool Runtime

Workflow will never infer commands from `SKILL.md` or treat every script as executable. A Python file becomes a Script Tool only when a Standard Skill declares it in `skill.json`; calls use a JSON stdin/stdout contract, immutable Skill Activation snapshot, explicit capability intersection and a Trust Grant bound to the Bundle Hash and Runtime Backend. `read-only` is the default, `trusted-local` is explicitly identified as non-sandboxed local code, and strong isolation uses an optional container backend.

## Considered options

- **Inject Python source into the LLM only:** safe from code execution but does not satisfy real Skill invocation.
- **Run arbitrary paths with shell access:** flexible but makes prompt injection equivalent to code execution and cannot be audited reliably.
- **Claim local subprocess restrictions are a sandbox:** portable but misleading; a normal Python process can still access the user's network and files.

## Consequences

Environment preparation is an explicit pre-run action, dependency installation is forbidden inside Agent Runs, permission expansion invalidates trust, and non-idempotent interrupted tools require human confirmation before replay.

## Explicit Runtime Extension

The unified Application Skill implementation adds explicitly declared Node and
Shell adapters while preserving Python as the backward-compatible default.
Non-Python execution requires configured interpreters and `externalProcess`
authority; it does not infer commands from Markdown or silently install packages.
The same snapshot, content-bound grant and recovery constraints apply. See
[the current contract](../architecture/unified-application-skills.md).
