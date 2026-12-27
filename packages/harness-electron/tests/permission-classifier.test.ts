import { describe, expect, it } from "vitest";
import type { PermissionVerdictService, PermissionVerdictSubject } from "@innocenceharness/harness-ai-runtime";
import { PermissionEngine, type PermissionClassificationInput } from "@innocenceharness/harness-permissions";
import { createPermissionClassifier } from "../src/permission-classifier";

function input(toolName = "Bash", scope = "cmd", args: Record<string, unknown> = { command: scope }): PermissionClassificationInput {
  return {
    request: { toolName, resource: { action: "execute", kind: "command", scope }, args },
    tool: { readOnly: false, sideEffect: "process" },
    recentDenials: [],
  };
}

function verdictService(
  behavior: (subject: PermissionVerdictSubject) => Promise<{ decision: "allow" | "deny" | "ask"; reason: string }>,
) {
  const subjects: PermissionVerdictSubject[] = [];
  const service: PermissionVerdictService = {
    classify: async (req) => {
      subjects.push(req.subject);
      return { verdict: await behavior(req.subject), metadata: {} as never };
    },
  };
  return { service, subjects };
}

const lazyModel = async () => ({}) as never;

describe("permission verdict classifier adapter (S3)", () => {
  it("maps verdicts onto classifications with reason passthrough", async () => {
    const { service } = verdictService(async () => ({ decision: "deny", reason: "circumvention" }));
    const classifier = createPermissionClassifier({ model: lazyModel, verdictService: service });
    expect(await classifier.classify(input())).toEqual({ decision: "deny", reason: "circumvention" });
  });

  it("service failure resolves to undefined (fail-closed to the human ask)", async () => {
    const { service } = verdictService(async () => {
      throw new Error("provider down");
    });
    const logs: string[] = [];
    const classifier = createPermissionClassifier({
      model: lazyModel,
      verdictService: service,
      log: (_level, msg) => logs.push(msg),
    });
    expect(await classifier.classify(input())).toBeUndefined();
    expect(logs.length).toBeGreaterThan(0);
  });

  it("slow verdicts hit the bounded timeout and escalate", async () => {
    const { service } = verdictService(
      () => new Promise((resolve) => setTimeout(() => resolve({ decision: "allow", reason: "late" }), 60)),
    );
    const classifier = createPermissionClassifier({ model: lazyModel, verdictService: service, timeoutMs: 10 });
    expect(await classifier.classify(input())).toBeUndefined();
  });

  it("does not cache ask verdicts: identical legacy asks classify each time, arg key order does not matter", async () => {
    const { service, subjects } = verdictService(async () => ({ decision: "ask", reason: "borderline" }));
    const classifier = createPermissionClassifier({ model: lazyModel, verdictService: service });
    await classifier.classify(input());
    await classifier.classify(input());
    await classifier.classify(input("Bash", "cmd", { command: "cmd", extra: 1 }));
    await classifier.classify(input("Bash", "cmd", { extra: 1, command: "cmd" }));
    expect(subjects).toHaveLength(4);
  });

  it("caches allow/deny verdicts by request signature regardless of arg key order", async () => {
    const { service, subjects } = verdictService(async () => ({ decision: "allow", reason: "safe" }));
    const classifier = createPermissionClassifier({ model: lazyModel, verdictService: service });
    await classifier.classify(input());
    await classifier.classify(input());
    await classifier.classify(input("Bash", "cmd", { command: "cmd", extra: 1 }));
    await classifier.classify(input("Bash", "cmd", { extra: 1, command: "cmd" }));
    expect(subjects).toHaveLength(2);
  });

  it("evicts oldest signatures beyond the cache limit", async () => {
    const { service, subjects } = verdictService(async (subject) => ({
      decision: "allow" as const,
      reason: subject.resource.scope,
    }));
    const classifier = createPermissionClassifier({ model: lazyModel, verdictService: service });
    for (let i = 0; i < 129; i += 1) {
      await classifier.classify(input("Bash", `cmd${i}`));
    }
    // 129 个不同签名：首个（cmd0）已被挤出 128 上限，再次出现必须重新分类。
    await classifier.classify(input("Bash", "cmd0"));
    expect(subjects).toHaveLength(130);
    // 仍在缓存内的签名不再触发服务调用。
    await classifier.classify(input("Bash", "cmd128"));
    expect(subjects).toHaveLength(130);
  });

  it("failures are not cached: a later working verdict classifies afresh", async () => {
    let fail = true;
    const { service, subjects } = verdictService(async () => {
      if (fail) throw new Error("transient");
      return { decision: "allow", reason: "recovered" };
    });
    const classifier = createPermissionClassifier({ model: lazyModel, verdictService: service });
    expect(await classifier.classify(input())).toBeUndefined();
    fail = false;
    expect(await classifier.classify(input())).toEqual({ decision: "allow", reason: "recovered" });
    expect(subjects).toHaveLength(2);
  });

  it("a replayed ask after a human deny asks twice without caching the ask verdict", async () => {
    // 安全不变量：ask 结果不进入缓存；重放必须再次经过判定与人工询问，
    // 不能因先前的无意见或人工拒绝而自动放行。
    let verdictCount = 0;
    const { service } = verdictService(async () => {
      verdictCount += 1;
      return { decision: "ask", reason: "borderline" };
    });
    const classifier = createPermissionClassifier({ model: lazyModel, verdictService: service });
    const deciderRequests: unknown[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (req) => {
          deciderRequests.push(req);
          return "deny";
        },
      },
      classifier,
    });
    const meta = { readOnly: false, sideEffect: "process" as const };
    const first = await engine.resolve(input().request, meta);
    expect(first).toMatchObject({ decision: "deny", via: "ask" });
    // 服务此刻翻脸也想 allow：无意见不缓存，第二次必须重新分类并继续交给人类。
    const second = await engine.resolve(input().request, meta);
    expect(second).toMatchObject({ decision: "deny", via: "ask" });
    expect(deciderRequests).toHaveLength(2);
    expect(verdictCount).toBe(2);
  });
});
