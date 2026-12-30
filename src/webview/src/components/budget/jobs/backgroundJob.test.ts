import { describe, expect, it } from "vitest";
import { backgroundOptions, confirmedReceipt, receiptSession } from "./backgroundJob";

const receipt = { status: "working", jobId: "bg-1", sessionId: "chat" } as const;
const session = { id: "chat", title: "Job", createdAt: 1, updatedAt: 2, messageCount: 1, workspaceRoot: "D:/Work" };

describe("后台提交与会话身份", () => {
  it("保留显式零停止额，关闭两项时不附带新会话预算", () => {
    expect(backgroundOptions("", { warnAt: null, stopAt: null })).toEqual({ workspaceRoot: "" });
    expect(backgroundOptions("D:/Work", { warnAt: null, stopAt: 0 })).toEqual({
      workspaceRoot: "D:/Work", budget: { warnAt: null, stopAt: 0 },
    });
  });

  it("只认同一份启动回执中的有效作业号和会话号", () => {
    expect(confirmedReceipt(receipt)).toEqual(receipt);
    for (const bad of [null, {}, { ...receipt, status: "failed" }, { ...receipt, jobId: "" },
      { ...receipt, sessionId: "../moved" }, { ...receipt, jobId: 3 }]) expect(confirmedReceipt(bad)).toBeUndefined();
  });

  it("会话删除、变更根、重复或仅同名时不猜测", () => {
    expect(receiptSession([session], receipt, "D:/Work")).toEqual(session);
    expect(receiptSession([session], receipt, "")).toBeUndefined();
    for (const rows of [[], [{ ...session, aux: true }], [session, session], [{ ...session, id: "another" }]]) {
      expect(receiptSession(rows, receipt, "D:/Work")).toBeUndefined();
    }
  });
});

it("无项目的作业只接受该次回执实际分配的目录，不能替换已确认的项目", () => {
  const result = { ...receipt, temporaryRoot: session.workspaceRoot };
  expect(confirmedReceipt(result)).toEqual(result);
  expect(confirmedReceipt({ ...result, temporaryRoot: 12 })).toBeUndefined();
  expect(receiptSession([session], result, "")).toEqual(session);
  expect(receiptSession([session], result, "D:/Other")).toBeUndefined();
  expect(receiptSession([{ ...session, workspaceRoot: "D:/Other" }], result, "")).toBeUndefined();
});
