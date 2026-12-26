// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import type {
  PermissionChoice,
  PermissionResponseOptions,
  PermissionResult,
  PermissionRuleList,
  PermissionRulesApi,
  PermissionSource,
} from "../../../../shared/ipc";
import { createT, zhCN } from "../../lib/i18n";
import { PermissionCard } from "../PermissionCard";
import { ToolRow } from "../chat/ToolRow";
import type { ToolRowModel } from "../chat/toolRows";
import { ProjectRulesList } from "./ProjectRulesList";

const t = (key: string): string => zhCN[key] ?? key;

function apiWith(result: PermissionRuleList): PermissionRulesApi {
  return {
    onChatPermissionSettled: () => () => {},
    chatPendingPermissions: async () => [],
    previewPermissionRule: vi.fn<PermissionRulesApi["previewPermissionRule"]>(),
    listPermissionRules: vi.fn(async () => result),
    revokePermissionRule: vi.fn(async (): Promise<PermissionResult> => ({ ok: true })),
  };
}

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("G-04 QA signed-prototype states", () => {
  it.each([
    ["zh-CN", "没有可用工作区", "打开一个项目后，可在这里查看和撤销项目规则。"],
    ["en-US", "No workspace available", "Open a project to view and revoke its project rules."],
  ] as const)("shows the signed no-project state instead of a read error (%s)", async (locale, title, description) => {
    const api = apiWith({ ok: false, reasonCode: "noWorkspace" });
    render(<ProjectRulesList t={createT(locale)} sessionId="" api={api} />);
    await flush();

    expect(screen.getByText(title)).toBeTruthy();
    expect(screen.getByText(description)).toBeTruthy();
    expect(screen.queryByText(createT(locale)("permission.rules.loadFailed"))).toBeNull();
    expect(screen.queryByRole("button", { name: /revoke|撤销/ })).toBeNull();
    expect(api.revokePermissionRule).not.toHaveBeenCalled();
  });

  it("renders the saved-allow receipt on the timeline row for the successful save", async () => {
    const api = apiWith({ ok: false, reasonCode: "noWorkspace" });
    const preview = vi.fn<PermissionRulesApi["previewPermissionRule"]>(async () => ({
      ok: true,
      token: "preview-token",
      project: "fixture",
      file: ".innocence/config.json",
      kind: "allow",
      spec: "Read(docs/guide.md)",
      path: "docs/guide.md",
    }));
    api.previewPermissionRule = preview;
    const onRespond = vi.fn<(
      requestId: string,
      choice: PermissionChoice,
      options?: PermissionResponseOptions,
    ) => Promise<PermissionResult>>(async (): Promise<PermissionResult> => ({ ok: true }));
    const request = {
      sessionId: "session-1",
      messageId: "message-1",
      requestId: "request-1",
      toolName: "Read",
      args: { path: "docs/guide.md" },
      resource: { action: "read" as const, kind: "path" as const, scope: "docs/guide.md" },
    };
    const savedRow: ToolRowModel = {
      id: "call-1",
      toolName: "Read",
      verbKey: "tool.verb.read",
      title: "guide.md",
      detail: "docs",
      filePath: "docs/guide.md",
      running: false,
      isError: false,
      resultText: "approved contents",
    };

    function Timeline(): React.JSX.Element {
      const [source, setSource] = useState<PermissionSource | undefined>();
      const respond = async (
        requestId: string,
        choice: PermissionChoice,
        options?: PermissionResponseOptions,
      ): Promise<PermissionResult> => {
        const result = await onRespond(requestId, choice, options);
        if (result.ok) setSource("savedAllow");
        return result;
      };
      return (
        <>
          {source === undefined ? <PermissionCard t={t} request={request} onRespond={respond} api={api} /> : null}
          <ToolRow t={t} row={{ ...savedRow, permissionSource: source }} />
        </>
      );
    }

    render(<Timeline />);
    fireEvent.click(screen.getByRole("button", { name: "预览项目规则" }));
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "保存并允许" }));
    await flush();

    expect(onRespond).toHaveBeenCalledWith("request-1", "allow", { save: { token: "preview-token" } });
    expect(screen.queryByTestId("permission-card")).toBeNull();
    const receipt = screen.getByTestId("permission-receipt");
    expect(receipt).toHaveAttribute("data-permission-source", "savedAllow");
    expect(receipt).toHaveTextContent(zhCN["permission.receipt.savedAllow"]);
    expect(receipt).not.toHaveTextContent(zhCN["permission.receipt.projectAllow"]);

    const matched = render(<ToolRow t={t} row={{ ...savedRow, permissionSource: "projectAllow" }} />);
    expect(screen.getAllByTestId("permission-receipt")).toHaveLength(2);
    expect(screen.getByText(zhCN["permission.receipt.projectAllow"])).toBeTruthy();
    expect(screen.getByText(zhCN["permission.receipt.projectAllow"])).not.toBe(receipt);
    matched.unmount();
  });
});
