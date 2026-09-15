// Skill 管理页组件测试（S18：列表/删除二次确认/测试渲染）。
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge, SkillEntryView } from "../src/bridge";
import { SkillPage } from "../src/pages/SkillPage";

async function actEvent(event: () => void): Promise<void> {
  await act(async () => {
    event();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const entries: SkillEntryView[] = [
  {
    id: "commit.conventional",
    name: "默认提交规范",
    bindTo: "n12.commit",
    version: "1.0.0",
    level: "builtin",
    status: "enabled",
    isDefault: true,
    effective: true,
    manifest: {
      skillManifest: 1,
      id: "commit.conventional",
      name: "默认提交规范",
      version: "1.0.0",
      bindTo: "n12.commit",
    },
  },
  {
    id: "folder.review-helper",
    name: "导入的审查 Skill",
    bindTo: "n12.commit",
    version: "1.0.0",
    level: "user",
    status: "enabled",
    isDefault: false,
    effective: true,
    manifest: {
      skillManifest: 1,
      id: "folder.review-helper",
      name: "导入的审查 Skill",
      version: "1.0.0",
      bindTo: "n12.commit",
    },
  },
  {
    id: "commit.project",
    name: "项目提交 Skill",
    bindTo: "n12.commit",
    version: "1.0.0",
    level: "project",
    status: "enabled",
    isDefault: false,
    effective: true,
    manifest: {
      skillManifest: 1,
      id: "commit.project",
      name: "项目提交 Skill",
      version: "1.0.0",
      bindTo: "n12.commit",
    },
  },
  {
    id: "commit.trashed",
    name: "已删除用户 Skill",
    bindTo: "n12.commit",
    version: "1.0.0",
    level: "user",
    status: "trashed",
    isDefault: false,
    effective: false,
    manifest: {
      skillManifest: 1,
      id: "commit.trashed",
      name: "已删除用户 Skill",
      version: "1.0.0",
      bindTo: "n12.commit",
    },
  },
  {
    id: "transition.default",
    name: "默认走单规范",
    bindTo: "n16.transition",
    version: "1.0.0",
    level: "builtin",
    status: "trashed",
    isDefault: false,
    effective: false,
    manifest: {
      skillManifest: 1,
      id: "transition.default",
      name: "默认走单规范",
      version: "1.0.0",
      bindTo: "n16.transition",
    },
  },
];

function makeBridge(): { bridge: IpcBridge; calls: Array<{ channel: string; payload: unknown }> } {
  const calls: Array<{ channel: string; payload: unknown }> = [];
  const bridge: IpcBridge = {
    invoke: async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "skillRoot.list" || channel === "skillRoot.rescan") {
        return { ok: true, data: [] };
      }
      if (channel === "skill.list") return { ok: true, data: entries };
      if (
        channel === "skill.delete" ||
        channel === "skill.restore" ||
        channel === "skill.purge" ||
        channel === "skill.save" ||
        channel === "skill.setEnabled" ||
        channel === "skill.setDefault" ||
        channel === "skill.rebind"
      ) {
        return { ok: true, data: { ok: true } };
      }
      if (channel === "skill.export") {
        return { ok: true, data: JSON.stringify({ skillManifest: 1 }) };
      }
      if (channel === "skill.importDirectory") {
        return {
          ok: true,
          data: {
            canceled: false,
            imported: 1,
            conflicts: [],
            sourcePath: "/skills/review-helper",
            id: "folder.review-helper",
            bindTo: (payload as { bindTo: string }).bindTo,
          },
        };
      }
      if (channel === "skill.testRender") {
        return {
          ok: true,
          data: {
            schemaIssues: [],
            output: "fix(MX-1234): 样例",
            warnings: [],
            ruleResults: [],
            ok: true,
          },
        };
      }
      return { ok: true, data: {} };
    },
    on: () => () => undefined,
  };
  return { bridge, calls };
}

describe("SkillPage（S18）", () => {
  it("每次 list 返回新数组时只加载一次，避免 effect 自触发", async () => {
    const initialCalls: string[] = [];
    const bridge: IpcBridge = {
      invoke: async (channel) => {
        initialCalls.push(channel);
        if (channel === "skill.list") {
          return { ok: true, data: entries.map((entry) => ({ ...entry })) };
        }
        if (channel === "skillRoot.list" || channel === "skillRoot.rescan") {
          return { ok: true, data: [] };
        }
        if (channel === "applicationSkill.list") return { ok: true, data: [] };
        return { ok: true, data: {} };
      },
      on: () => () => undefined,
    };

    render(<SkillPage bridge={bridge} />);
    await screen.findByText("默认提交规范");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    expect(initialCalls.filter((channel) => channel === "skill.list")).toHaveLength(1);
    expect(initialCalls.filter((channel) => channel === "skillRoot.list")).toHaveLength(1);
    expect(initialCalls.filter((channel) => channel === "applicationSkill.list")).toHaveLength(1);
  });

  it("渲染分组列表与回收站", async () => {
    const { bridge } = makeBridge();
    render(<SkillPage bridge={bridge} />);
    expect(await screen.findByText("默认提交规范")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "n2.log-download（日志下载）" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "n3.log-analysis（日志分析）" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "n8.code-fix（代码修复）" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "n12.commit（提交）" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "n16.transition（走单）" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Application Skill Roots" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Node Skills" })).toBeTruthy();
    expect(screen.getByText(/默认走单规范/)).toBeTruthy(); // 回收站
    expect(screen.getAllByText("恢复")).toHaveLength(2);
  });

  it("删除二次确认弹窗 → 确认调用 skill.delete", async () => {
    const { bridge, calls } = makeBridge();
    render(<SkillPage bridge={bridge} />);
    await screen.findByText("默认提交规范");
    const delBtns = screen.getAllByText("删除");
    fireEvent.click(delBtns[0]);
    expect(await screen.findByText("确认删除（二次确认）")).toBeTruthy();
    await actEvent(() => fireEvent.click(screen.getByText("确认删除")));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "skill.delete",
        payload: { id: "commit.conventional", level: "builtin" },
      });
    });
  });

  it("已导入的 Skill 可直接修改导入节点", async () => {
    const { bridge, calls } = makeBridge();
    render(<SkillPage bridge={bridge} />);
    await screen.findByText("导入的审查 Skill");

    await actEvent(() =>
      fireEvent.change(screen.getByLabelText("修改 folder.review-helper 的导入节点"), {
        target: { value: "n8.code-fix" },
      }),
    );

    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "skill.rebind",
        payload: { id: "folder.review-helper", bindTo: "n8.code-fix", level: "user" },
      });
    });
  });

  it("所有 Node Skill 行级操作携带精确 level", async () => {
    const { bridge, calls } = makeBridge();
    render(<SkillPage bridge={bridge} />);

    const userRow = (await screen.findByText("导入的审查 Skill")).closest("tr");
    expect(userRow).not.toBeNull();
    await actEvent(() =>
      fireEvent.click(within(userRow!).getByRole("button", { name: "设为默认" })),
    );
    await actEvent(() => fireEvent.click(within(userRow!).getByRole("button", { name: "禁用" })));
    await actEvent(() => fireEvent.click(within(userRow!).getByRole("button", { name: "导出" })));

    fireEvent.click(within(userRow!).getByRole("button", { name: "编辑" }));
    await actEvent(() => fireEvent.click(screen.getByRole("button", { name: /保存/ })));

    const projectRow = (await screen.findByText("项目提交 Skill")).closest("tr");
    expect(projectRow).not.toBeNull();
    fireEvent.click(within(projectRow!).getByRole("button", { name: "编辑" }));
    await actEvent(() => fireEvent.click(screen.getByRole("button", { name: /保存/ })));

    const trashed = screen.getByText(/已删除用户 Skill/).parentElement;
    expect(trashed).not.toBeNull();
    await actEvent(() => fireEvent.click(within(trashed!).getByRole("button", { name: "恢复" })));
    await actEvent(() =>
      fireEvent.click(within(trashed!).getByRole("button", { name: "永久删除" })),
    );

    await vi.waitFor(() => {
      expect(calls).toEqual(
        expect.arrayContaining([
          {
            channel: "skill.setDefault",
            payload: { bindTo: "n12.commit", id: "folder.review-helper", level: "user" },
          },
          {
            channel: "skill.setEnabled",
            payload: { id: "folder.review-helper", enabled: false, level: "user" },
          },
          {
            channel: "skill.export",
            payload: { id: "folder.review-helper", level: "user" },
          },
          expect.objectContaining({
            channel: "skill.save",
            payload: expect.objectContaining({
              manifest: expect.objectContaining({ id: "folder.review-helper" }),
              level: "user",
            }),
          }),
          expect.objectContaining({
            channel: "skill.save",
            payload: expect.objectContaining({
              manifest: expect.objectContaining({ id: "commit.project" }),
              level: "project",
            }),
          }),
          {
            channel: "skill.restore",
            payload: { id: "commit.trashed", level: "user" },
          },
          {
            channel: "skill.purge",
            payload: { id: "commit.trashed", level: "user" },
          },
        ]),
      );
    });
  });

  it("选择 Skill 文件夹后按选定节点导入，并刷新列表", async () => {
    const { bridge, calls } = makeBridge();
    render(<SkillPage bridge={bridge} />);
    await screen.findByText("默认提交规范");

    fireEvent.change(screen.getByLabelText("Skill 文件夹导入节点"), {
      target: { value: "n2.log-download" },
    });
    fireEvent.click(screen.getByRole("button", { name: "选择 Skill 文件夹导入" }));

    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "skill.importDirectory",
        payload: { bindTo: "n2.log-download" },
      });
    });
    expect(
      await screen.findByText(/已从 \/skills\/review-helper 导入 folder.review-helper/),
    ).toBeTruthy();
  });

  it("新建编辑 → 测试渲染展示输出", async () => {
    const { bridge, calls } = makeBridge();
    render(<SkillPage bridge={bridge} />);
    await screen.findByText("默认提交规范");
    fireEvent.click(screen.getByText("＋ 新建 Skill"));
    expect(await screen.findByText("新建 Skill")).toBeTruthy();
    await actEvent(() => fireEvent.click(screen.getByText("测试渲染")));
    await vi.waitFor(() => {
      expect(calls.some((c) => c.channel === "skill.testRender")).toBe(true);
    });
    expect(await screen.findByText("测试渲染结果")).toBeTruthy();
    expect(screen.getByText(/fix\(MX-1234\)/)).toBeTruthy();
  });
});
