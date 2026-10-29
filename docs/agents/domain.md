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
│   ├── README.md       # 文档总览与分类索引
│   ├── adr/            # 架构决策记录
│   ├── agents/         # Agent / 贡献协作约定
│   ├── architecture/   # 系统架构、流程图与历史开发依赖图
│   ├── contracts/      # IPC、配置、错误码与外部接口契约
│   ├── design/         # 产品、任务、可观测性与生命周期设计
│   ├── governance/     # 领域与案例治理
│   ├── planning/       # 未完成需求 TODO 与补充 backlog
│   ├── quality/        # 验证、测试、评测与兼容性
│   └── security/       # 威胁模型与安全边界
└── packages/
```

`docs/README.md` 是所有文档的唯一导航入口。新增或移动 Markdown 文档时，必须将其放入匹配职责的分类目录，并同步更新该索引。

## Use the glossary vocabulary

When naming domain concepts in issue titles, plans, tests, code, or documentation, use the terms defined in `CONTEXT.md`.

If a required concept is missing, first determine whether existing terminology already covers it. Record genuine vocabulary gaps through the domain-modeling workflow.

## Flag ADR conflicts

If proposed work contradicts an accepted ADR, surface the conflict explicitly instead of silently overriding the decision.
