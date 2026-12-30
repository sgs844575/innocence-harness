import { spawn, type ChildProcess } from "node:child_process";
import { win32 } from "node:path";

export interface CommandShell {
  file: string;
  args: string[];
}

const cmdFile = /^(?:.*[\\/])?cmd(?:\.exe)?$/i;
function standardCmd({ file, args }: CommandShell) {
  return cmdFile.test(file) && args.length === 3 &&
    args[0]?.toLowerCase() === "/d" && args[1]?.toLowerCase() === "/s" && args[2]?.toLowerCase() === "/c";
}

/** 项目授权依据是完整命令原文。只对已知启动模板采用相应的参数传递方式。 */
export function spawnCommand(
  command: string, cwd: string, shell?: CommandShell, platform: NodeJS.Platform = process.platform,
): ChildProcess {
  const windows = platform === "win32";
  const cmd = windows && (shell ? standardCmd(shell) : cmdFile.test(process.env.comspec || "cmd.exe"));
  // cmd 会自行回退到系统目录。无法验证为普通盘符起点时，禁止执行获准命令。
  if (cmd && /^[\\/]{2}/.test(cwd)) {
    throw new Error("cmd 不支持此网络或扩展工作目录，未执行命令。");
  }
  const options = {
    cwd, windowsHide: true,
    env: { ...process.env, ...(windows ? {} : { shell: "/bin/sh" }) },
    // 非交互命令独享一组，停止时只向这组发送信号。
    ...(!windows && { detached: true }),
  };
  if (!shell) return spawn(command, { ...options, shell: true });
  if (cmd) {
    // 等同系统默认解释器的 /s /c 调用。外层引号由 cmd 去掉，内部引号不做反斜杠转义。
    return spawn(shell.file, [...shell.args, '"' + command + '"'], {
      ...options, shell: false, windowsVerbatimArguments: true,
      // 解释器会将自身名称里的正斜杠当作开关。可执行文件和命令原文均保持不变。
      argv0: shell.file.replaceAll("/", "\\"),
    });
  }
  return spawn(shell.file, [...shell.args, command], { ...options, shell: false });
}

/** 只描述可信的语法名称，不拼入安装位置、自定义程序名或启动参数。 */
export function shellSyntax(shell?: CommandShell, platform: NodeJS.Platform = process.platform): string {
  const file = shell?.file ?? (platform === "win32" ? process.env.comspec || "cmd.exe" : "sh");
  const name = win32.basename(file).toLowerCase().replace(/\.exe$/, "");
  switch (name) {
    case "cmd": return "Use cmd.exe syntax, including %NAME% for environment variables.";
    case "powershell": case "pwsh":
      return "Use " + name + " syntax, including $env:NAME for environment variables.";
    case "bash": case "sh": case "zsh": case "ksh": case "dash": case "fish":
      return "Use " + name + " syntax.";
    case "wsl":
      if (shell?.args[0] === "-e" && shell.args[1] === "bash") return "Use bash syntax inside wsl.";
  }
  return "Use the syntax of the configured command interpreter.";
}
