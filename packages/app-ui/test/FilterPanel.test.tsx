// 多条件筛选面板组件测试（S16：条件行增删/AND-OR/行级 reset/保存）。
import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { FilterCondition, FilterLogic } from "@jira/shared-ipc";
import { FilterPanel, JIRA_STATUS_OPTIONS } from "../src/components/FilterPanel";

// 受控包装：持有条件 state，模拟列表页真实交互。
function PanelHarness(props: {
  initial?: FilterCondition[];
  onSave?: (name: string) => void;
  onConditionsChange?: (conditions: FilterCondition[]) => void;
}): JSX.Element {
  const [conditions, setConditions] = useState<FilterCondition[]>(props.initial ?? []);
  const [logic, setLogic] = useState<FilterLogic>("AND");
  return (
    <FilterPanel
      conditions={conditions}
      logic={logic}
      onChange={(c, l) => {
        setConditions(c);
        setLogic(l);
        props.onConditionsChange?.(c);
      }}
      onSave={props.onSave}
      onClear={() => {
        setConditions([]);
        setLogic("AND");
      }}
    />
  );
}

function renderPanel(
  conditions: FilterCondition[],
  logic: FilterLogic,
): { onChange: ReturnType<typeof vi.fn>; onSave: ReturnType<typeof vi.fn> } {
  const onChange = vi.fn();
  const onSave = vi.fn();
  render(
    <FilterPanel
      conditions={conditions}
      logic={logic}
      onChange={onChange}
      onSave={onSave}
      onClear={() => onChange([], "AND")}
    />,
  );
  return { onChange, onSave };
}

describe("FilterPanel（S16）", () => {
  it("空条件提示 + 添加条件行", () => {
    render(<PanelHarness />);
    expect(screen.getByText(/空条件 = 不过滤/)).toBeTruthy();
    fireEvent.click(screen.getByText("＋ 添加条件"));
    expect(screen.getByLabelText("条件字段")).toBeTruthy();
    expect(screen.getByLabelText("操作符")).toBeTruthy();
  });

  it("行级 reset（✕）单独移除条件", () => {
    const { onChange } = renderPanel(
      [
        { id: "c1", field: "status", op: "eq", value: ["ASSIGNED"] },
        { id: "c2", field: "project", op: "eq", value: ["MX"] },
      ],
      "AND",
    );
    const removes = screen.getAllByRole("button", { name: "移除条件" });
    fireEvent.click(removes[0]);
    const next: FilterCondition[] = onChange.mock.calls[0][0];
    expect(next.map((c: FilterCondition) => c.id)).toEqual(["c2"]);
  });

  it("AND/OR 组合逻辑切换", () => {
    const { onChange } = renderPanel([], "AND");
    fireEvent.change(screen.getByLabelText("组合逻辑"), { target: { value: "OR" } });
    expect(onChange.mock.calls[0][1]).toBe("OR");
  });

  it("多值输入按逗号拆分", () => {
    const { onChange } = renderPanel([{ id: "c1", field: "priority", op: "eq", value: [] }], "AND");
    fireEvent.change(screen.getByLabelText("条件值"), {
      target: { value: "Open, In Progress" },
    });
    const next: FilterCondition[] = onChange.mock.calls[0][0];
    expect(next[0].value).toEqual(["Open", "In Progress"]);
  });

  it("Jira 状态提供完整预置列表并支持多选", () => {
    const onConditionsChange = vi.fn();
    render(
      <PanelHarness
        initial={[{ id: "c1", field: "status", op: "eq", value: [] }]}
        onConditionsChange={onConditionsChange}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "选择状态" }));
    const checkboxes = screen.getAllByRole<HTMLInputElement>("checkbox");
    expect(checkboxes.map((checkbox) => checkbox.value)).toEqual(JIRA_STATUS_OPTIONS);

    for (const status of ["ASSIGNED", "READY TO TEST", "CLOSED"]) {
      fireEvent.click(screen.getByRole("checkbox", { name: status }));
    }
    const next: FilterCondition[] = onConditionsChange.mock.calls.at(-1)![0];
    expect(next[0].value).toEqual(["ASSIGNED", "READY TO TEST", "CLOSED"]);
  });

  it("Jira 状态支持一键全选与清除", () => {
    const { onChange } = renderPanel(
      [{ id: "c1", field: "status", op: "eq", value: ["ASSIGNED"] }],
      "AND",
    );
    fireEvent.click(screen.getByRole("button", { name: "选择状态" }));
    fireEvent.click(screen.getByRole("button", { name: "全选" }));
    expect(onChange.mock.calls.at(-1)![0][0].value).toEqual(JIRA_STATUS_OPTIONS);

    fireEvent.click(screen.getByRole("button", { name: "清除状态" }));
    expect(onChange.mock.calls.at(-1)![0][0].value).toEqual([]);
  });

  it("可重复添加独立的 Jira 状态条件", () => {
    render(<PanelHarness />);
    fireEvent.click(screen.getByRole("button", { name: "＋ 添加条件" }));
    fireEvent.click(screen.getByRole("button", { name: "＋ 添加条件" }));
    expect(screen.getAllByRole("button", { name: "选择状态" })).toHaveLength(2);
  });

  it("范围操作符按 ~ 拆分起止", () => {
    const { onChange } = renderPanel(
      [{ id: "c1", field: "updatedRange", op: "range", value: ["", ""] }],
      "AND",
    );
    fireEvent.change(screen.getByLabelText("条件值"), {
      target: { value: "2026-02-01~2026-02-28" },
    });
    const next: FilterCondition[] = onChange.mock.calls[0][0];
    expect(next[0].value).toEqual(["2026-02-01", "2026-02-28"]);
  });

  it("字段切换重置操作符", () => {
    const { onChange } = renderPanel([{ id: "c1", field: "status", op: "eq", value: [] }], "AND");
    fireEvent.change(screen.getByLabelText("条件字段"), { target: { value: "keyword" } });
    const next: FilterCondition[] = onChange.mock.calls[0][0];
    expect(next[0].op).toBe("contains");
  });

  it("保存筛选器回调名称", async () => {
    const { onSave } = renderPanel([], "AND");
    fireEvent.change(screen.getByLabelText("筛选器名称"), { target: { value: "我的崩溃单" } });
    fireEvent.click(screen.getByText("保存"));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith("我的崩溃单"));
    expect((await screen.findByRole("status")).textContent).toContain("筛选器「我的崩溃单」已保存");
  });

  it("保存失败时显示错误并保留名称", async () => {
    const onSave = vi.fn(async () => {
      throw new Error("存储不可用");
    });
    render(<PanelHarness onSave={onSave} />);
    fireEvent.change(screen.getByLabelText("筛选器名称"), { target: { value: "我的崩溃单" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect((await screen.findByRole("alert")).textContent).toContain("筛选器保存失败：存储不可用");
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>("筛选器名称").value).toBe("我的崩溃单"),
    );
  });

  it("本地状态字段走枚举选择", () => {
    renderPanel([{ id: "c1", field: "localStatus", op: "eq", value: [] }], "AND");
    const sel = screen.getByLabelText("条件值");
    expect(sel.tagName).toBe("SELECT");
    expect(screen.getByText("active")).toBeTruthy();
  });

  it("受控集成：添加→编辑→移除→清空", () => {
    render(<PanelHarness />);
    fireEvent.click(screen.getByText("＋ 添加条件"));
    fireEvent.click(screen.getByRole("button", { name: "选择状态" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "ASSIGNED" }));
    expect(screen.getByText("已选择 1 个状态")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "移除条件" }));
    expect(screen.getByText(/空条件 = 不过滤/)).toBeTruthy();
    fireEvent.click(screen.getByText("＋ 添加条件"));
    fireEvent.click(screen.getByText("清空"));
    expect(screen.getByText(/空条件 = 不过滤/)).toBeTruthy();
  });
});
