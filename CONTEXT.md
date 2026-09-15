# Workflow Agent Context

This context defines the language used when Workflow discovers and activates user-owned Agent skills independently of any external coding-agent installation.

## Language

**Application Skill**:
A user-owned capability package that Workflow can discover and activate without depending on Codex or Claude skill directories.
_Avoid_: Codex Skill, Claude Skill, plugin Skill

**Node Skill**:
A Workflow-managed template and validation policy bound to a fixed task-pipeline node rather than activated by an Agent Run.
_Avoid_: Application Skill, Agent Skill

**Standard Skill**:
An Application Skill whose package identity and layout conform to the open Agent Skills specification.
_Avoid_: Workflow Skill, executable Skill

**Legacy Skill**:
An Application Skill that Workflow may expose as read-only because it does not yet satisfy the Standard Skill contract.
_Avoid_: invalid Skill, unsafe Skill

**Skill Root**:
A user-configured directory under which Workflow discovers one or more Application Skills.
_Avoid_: Skill path, plugin directory

**Skill Package**:
A directory containing `SKILL.md` together with optional scripts and supporting resources that belong to one Application Skill.
_Avoid_: Skill file, prompt folder

**Skill Activation**:
The immutable selection and content snapshot of an Application Skill for one Agent Run.
_Avoid_: Skill installation, global enablement

**Pinned Skill**:
An Application Skill the user requires for a specific Agent Run, whose activation failure must not be silently replaced by another Skill.
_Avoid_: default Skill, preferred Skill

**Bundle Hash**:
The content identity of one Skill Package snapshot, covering its instructions, manifest, scripts, references, and assets.
_Avoid_: Skill version, file timestamp

**Script Tool**:
The permission-controlled capability through which an Agent Run may execute a declared Skill Package script and receive its result.
_Avoid_: shell access, automatic script execution

**Tool Entrypoint**:
A Skill Package script explicitly declared as callable by an Agent Run under a structured input, output, and capability contract.
_Avoid_: helper script, executable file

**Trust Level**:
The user grant that determines whether a Skill Package is read-only, may run as trusted local code, or must use a strong sandbox.
_Avoid_: enabled status, tool allow-list

**Trust Grant**:
A user approval bound to one Skill Package Bundle Hash, capability set, source location, and runtime backend.
_Avoid_: permanent trust, path approval

**Prepared Environment**:
A validated Python environment bound to a Skill Package Bundle Hash before an Agent Run begins.
_Avoid_: global Python, automatic dependency installation

**Runtime Backend**:
The execution boundary selected for a Script Tool, such as trusted local Python or a strongly isolated container runner.
_Avoid_: Python path, trust level

**Staged Input**:
Task data copied or projected into an Agent Run so a Script Tool does not receive unrestricted access to application state.
_Avoid_: workspace access, process environment
