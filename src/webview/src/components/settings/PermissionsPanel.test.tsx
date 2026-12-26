// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PermissionsPanel } from "./PermissionsPanel";

const projectRules = vi.hoisted(() => vi.fn());

vi.mock("../permissions/ProjectRulesList", () => ({
  ProjectRulesList: (props: { sessionId: string; t: (key: string) => string }) => {
    projectRules(props);
    return <div data-testid="project-rules-list" data-session-id={props.sessionId} />;
  },
}));

const t = (key: string) => key;

function panel(extra: Partial<Parameters<typeof PermissionsPanel>[0]> = {}) {
  return render(
    <PermissionsPanel
      t={t}
      sessionId="session-a"
      workspaceRoot="D:/Projects/alpha"
      {...extra}
    />,
  );
}

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("PermissionsPanel G-04 项目规则", () => {
  it("无项目会话传空 id，由共用清单显示无项目状态", () => {
    panel({ sessionId: "", workspaceRoot: "" });
    expect(screen.getByTestId("project-rules-list")).toHaveAttribute("data-session-id", "");
    expect(screen.getByRole("heading", { level: 1, name: "settings.section.permissions" })).toBeTruthy();
    expect(screen.getByText("settings.permissions.desc")).toBeTruthy();
    expect(screen.queryByText("g04.rules")).toBeNull();
    expect(screen.queryByText("g04.rulesHint")).toBeNull();
    expect(screen.queryByText("D:/Projects/alpha")).toBeNull();
  });

  it("当前会话与项目根直接传给共用清单，不重复实现加载或撤销", async () => {
    panel();
    await waitFor(() => expect(projectRules).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "session-a",
      t,
    })));
    expect(screen.getByRole("heading", { level: 1, name: "settings.section.permissions" })).toBeTruthy();
    expect(screen.getByText("settings.permissions.desc")).toBeTruthy();
    expect(screen.queryByText("g04.rules")).toBeNull();
    expect(screen.queryByText("g04.rulesHint")).toBeNull();
  });
});
