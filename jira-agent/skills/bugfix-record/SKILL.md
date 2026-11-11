---
name: bugfix-record
description: >-
  将已确认的缺陷修复信息保存到目标项目的用户修复记录，或按缺陷工单号查询已有记录。
  用户要求保存修复记录、补充到 bugfix、记录修复方案或查询本地修复记录时使用。
  仅处理本地文件，不重新分析或修改代码，不执行 Git 提交、Jira 查询、评论或走单。
---

# 本地修复记录

独立负责记录保存与查询。依据用户已提供或已核验的缺陷编号、问题描述、根因、方案、测试建议和实际提交信息写入本地文件；不能为填满表格编造根因、提交哈希、测试结果或提测单。只有查询需求时不修改文件，仅要求记录时不必重新运行分析修复流程。

本技能自带 [scripts/bugfix_records.py](scripts/bugfix_records.py)，仅依赖 Python 标准库。它不访问 Jira、不执行 Git、不加载密码，也不依赖其他技能的脚本。bug修复交给 `jira-bugfix`，代码提交交给 `git-commit`，走单交给 `jira-ready-to-release`，分别判断授权，保存记录不自动触发这些动作。

## 记录位置

1. `--bugfix-file`：用户明确指定的记录文件，优先级最高。
2. 否则在 `--cwd` 指定的目标项目根目录下，使用 `--bugfix-user` 或 `local.properties` 中的 `remote.sign.username`，去掉点和空白，生成 `doc/bugfix/bugfix_<用户名>.md`。
3. 无用户名时沿用历史位置 `doc/bugfix.md`；优先明确提供用户名，避免误写其他人的记录。

不把 Workflow 仓库根目录默认当作待修复项目。不读取 `remote.sign.password` 或其他认证字段作为输入，不把凭据、Token、原始敏感日志写入记录；用户名仅用于本地文件命名，不代表 Jira 授权。

## 保存内容

表头保留与走单包兼容的八列：

```text
| 走单日期 | DefectID | 提测单 | 修复commit | 问题描述 | Root Cause | Solution | Test Suggestion |
```

保留历史列名「走单日期」以兼容现有格式，本技能填入的是本次保存日期 `YYYY-MM-DD`，不证明已经走单。多个缺陷共用同一修复时每单各保存一行，使用相同的实际提交哈希，问题描述分别概括。

记录通过 UTF-8 JSON 文件传入，字段如下：

```json
{
  "defect_id": "SOC17MT6878GL-1234",
  "test_issue": "LAUNCHER-1234",
  "commit": "",
  "description": "已确认的问题描述",
  "root_cause": "已有证据支持的根因",
  "solution": "实际修复方案",
  "test_suggestion": "建议执行的回归步骤"
}
```

- `defect_id` 必须提供，保存为大写；不编造工单号。其他字段只能为字符串，不提供则留空，不得用未知值冒充已确认内容。
- `commit` 只填真实创建且已核对的修复提交；未提交留空，不将当前 HEAD 自动视为修复提交。
- 目标以 `LAUNCHER-` 开头时，`test_issue` 列留空；其他项目按用户实际提供的提测单填写，未知留空。
- 工单链接仅作为本地 Markdown 文本，不触发网络访问。竖线和多行内容会转义为表格兼容格式。
- 保存是明确的本地写操作。只有用户要求保存时执行，修复完成或生成说明本身不等于保存授权。

## 命令

```bash
RECORD=<本 SKILL.md 所在目录>/scripts/bugfix_records.py
PROJECT=<目标项目根目录>

# 预览路径和将要保存的内容，不创建目录或文件
python3 "$RECORD" append --from-file <record.json> --cwd "$PROJECT" --dry-run

# 按授权保存本地记录
python3 "$RECORD" append --from-file <record.json> --cwd "$PROJECT"

# 查询，不需要 Jira 凭据
python3 "$RECORD" get <defectID> --cwd "$PROJECT"
```

可在子命令后添加 `--bugfix-file <明确文件>` 或 `--bugfix-user <用户名>`。查询兼容 `bugfix-get` 别名；这些命令属于本地工具，不是新的宿主工作流阶段或 `jira-agent.skill.v1` 适配器。

## 数据保留与结果

- 只追加新记录，不删除、重排或改写历史行，不修复既有换行和字面量转义。
- 按缺陷工单号精确检查重复；已存在时保留旧记录，输出 `saved: false`、`duplicate: true`，不能将旧内容改成新的结论。
- 保存后读取文件核对新增内容。已有文件乱码、内容损坏或并发变化时明确失败并停止，不自动覆盖或重试。
- 报告实际记录文件与保存、已存在或失败结果。查询未找到返回 `found: false` 和退出码 3，不能声称记录已保存。
- 记录与代码提交是独立动作，本技能不会将记录加入 Git 暂存区或提交。走单包仍可独立读取和按授权回写同一数据格式，不依赖本技能源码。
