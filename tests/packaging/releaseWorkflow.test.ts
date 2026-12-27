import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const workflow = parse(readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8"));

describe("桌面发行流水线", () => {
  it("仅版本标签触发，构建无写入权限，发布等待验证完成", () => {
    expect(workflow.on).toEqual({ push: { tags: ["v[0-9]+.[0-9]+.[0-9]+"] } });
    expect(workflow.permissions).toEqual({ contents: "read" });
    const { build, publish } = workflow.jobs;
    expect(build.permissions).toBeUndefined();
    expect(build.if).toContain("!github.event.deleted");
    expect(publish.needs).toBe("build");
    expect(publish.permissions).toEqual({ contents: "write" });
    expect(build.steps[0].with["persist-credentials"]).toBe(false);
    expect(JSON.stringify(build)).not.toContain("secrets.");
    expect(JSON.stringify(publish)).not.toContain("actions/checkout");
    for (const step of [...build.steps, ...publish.steps]) {
      if (step.uses) expect(step.uses).toMatch(/^actions\/[a-z-]+@[a-f0-9]{40}$/);
      if (step.run) expect(step.run).not.toContain("${{");
    }
  });

  it("制作后验证同一份程序，发布前核对校验清单和远程标签", () => {
    const { build, publish } = workflow.jobs;
    const commands = JSON.stringify(build.steps);
    expect(commands).toMatch(/npm ci.*releaseAssets\.ts version.*npm run make.*npm run package:smoke.*tests\/packaged-exit.*releaseAssets\.ts stage.*7z\.exe t.*upload-artifact/);
    expect(commands).not.toMatch(/npm run package[" ]/);
    expect(JSON.stringify(publish.steps)).toMatch(/download-artifact.*sha256sum.*GITHUB_SHA.*gh release create.*--verify-tag/);
  });
});
