---
status: accepted
---

# ADR-016: Use a native Application Skill catalog as the primary source

Workflow will discover user-owned Application Skills from explicit Skill Roots through a native `LocalSkillCatalog`; Codex, Claude, and MCP skill loaders are not ownership boundaries or implicit sources. The existing `SkillCatalogProvider` remains an SPI so an MCP loader can be offered as an optional compatibility provider, while the existing Node Skill store remains separate. This avoids coupling the Electron product to another agent installation, preserves portable Agent Skills packages, and gives Workflow control over snapshots, trust, recovery, and audit.

## Considered options

- **Only `agent-skill-loader` MCP:** smaller initial diff, but local resource identity, process execution and recovery remain controlled by an external service.
- **Reuse Node `SkillStore`:** reuses UI and persistence, but conflates fixed pipeline templates with Agent-activated capability packages.
- **Implicitly scan Codex/Claude directories:** convenient, but violates explicit user ownership and creates surprising cross-product behavior.

## Consequences

Application Skill configuration, indexing and trust become first-class Workflow contracts. MCP remains interoperable but optional, and migrations must remove the experimental coupling between external scripts and Node Skill manifests.
