import { configDefaults, defineConfig } from "vitest/config";

// 退出验收会检查整个打包目录的进程。必须等真实界面验收关闭应用后再运行。
const exitTest = "tests/packaged-exit.acceptance.test.ts";

export default defineConfig({
  test: {
    setupFiles: ["./vitest.setup.ts"],
    projects: [
      { extends: true, test: { name: "suite", exclude: [...configDefaults.exclude, exitTest] } },
      { extends: true, test: { name: "exit", include: [exitTest], sequence: { groupOrder: 1 } } },
    ],
  },
});
