// Skill 管理页组件测试（S18：列表/删除二次确认/测试渲染）。
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge, SkillEntryView } from "../src/bridge";
import { SkillPage } from "../src/pages/SkillPage";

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
      if (channel === "skill.list") return { ok: true, data: entries };
      if (
        channel === "skill.delete" ||
        channel === "skill.restore" ||
        channel === "skill.setEnabled" ||
        channel === "skill.setDefault"
      ) {
        return { ok: true, data: { ok: true } };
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
  it("渲染分组列表与回收站", async () => {
    const { bridge } = makeBridge();
    render(<SkillPage bridge={bridge} />);
    expect(await screen.findByText("默认提交规范")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "n12.commit（提交）" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "n16.transition（走单）" })).toBeTruthy();
    expect(screen.getByText(/默认走单规范/)).toBeTruthy(); // 回收站
    expect(screen.getByText("恢复")).toBeTruthy();
  });

  it("删除二次确认弹窗 → 确认调用 skill.delete", async () => {
    const { bridge, calls } = makeBridge();
    render(<SkillPage bridge={bridge} />);
    await screen.findByText("默认提交规范");
    const delBtns = screen.getAllByText("删除");
    fireEvent.click(delBtns[0]);
    expect(await screen.findByText("确认删除（二次确认）")).toBeTruthy();
    fireEvent.click(screen.getByText("确认删除"));
    await vi.waitFor(() => {
      expect(calls.some((c) => c.channel === "skill.delete")).toBe(true);
    });
  });

  it("选择 Skill 文件夹后按选定节点导入，并刷新列表", async () => {
    const { bridge, calls } = makeBridge();
    render(<SkillPage bridge={bridge} />);
    await screen.findByText("默认提交规范");

    fireEvent.change(screen.getByLabelText("Skill 文件夹导入节点"), {
      target: { value: "n16.transition" },
    });
    fireEvent.click(screen.getByRole("button", { name: "选择 Skill 文件夹导入" }));

    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "skill.importDirectory",
        payload: { bindTo: "n16.transition" },
      });
    });
    expect(await screen.findByText(/已从 \/skills\/review-helper 导入 folder.review-helper/)).toBeTruthy();
  });

  it("新建编辑 → 测试渲染展示输出", async () => {
    const { bridge, calls } = makeBridge();
    render(<SkillPage bridge={bridge} />);
    await screen.findByText("默认提交规范");
    fireEvent.click(screen.getByText("＋ 新建 Skill"));
    expect(await screen.findByText("新建 Skill")).toBeTruthy();
    fireEvent.click(screen.getByText("测试渲染"));
    await vi.waitFor(() => {
      expect(calls.some((c) => c.channel === "skill.testRender")).toBe(true);
    });
    expect(await screen.findByText("测试渲染结果")).toBeTruthy();
    expect(screen.getByText(/fix\(MX-1234\)/)).toBeTruthy();
  });
});
