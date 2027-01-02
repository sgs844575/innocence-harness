import { describe, expect, it } from "vitest";
import { sanitizeDiagnosticText } from "./diagnosticSanitizer";

const BS = "\\";
const probeCases = [
  ["win drive path", `EPERM: operation not permitted, rename 'C:${BS}tmp${BS}plugins${BS}.install-abc' -> 'C:${BS}tmp${BS}plugins${BS}installed-0123456789abcdef'`, "redact"],
  ["posix path", "ENOENT: no such file, open '/home/user/.innocence/skills/review/SKILL.md'", "redact"],
  ["bearer", "Authorization: Bearer abc.def", "redact"],
  ["token kv", "open '/home/u/x' token=abc", "redact"],
  ["env ref", "uses ${HOME}/bin", "redact"],
  ["sh -c", "sh -c 'print secret'", "redact"],
  ["npm run args", "npm run build --token=abc", "redact"],
  ["node script", "node script.js --api-key=abc", "redact"],
  ["python -m", "python -m pytest -q", "redact"],
  ["git -c", "git -c http.extraheader=AUTH x", "redact"],
  ["curl header", 'command: curl -H "Authorization: Bearer x" https://h/x', "redact"],
  ["run cue", "run --verbose deploy.sh", "redact"],
  ["compat node", "Node 22 required", "keep"],
  ["compat bash", "Requires bash 4 or newer", "keep"],
  ["compat java", "Java 17 required", "keep"],
  ["desc make", "Make sure the repo is clean", "keep"],
  ["desc go", "Go to settings", "keep"],
  ["desc git helper", "Git helper for teams", "keep"],
  ["desc docker", "Docker helper", "keep"],
  ["desc python", "Python 3 tools", "keep"],
  ["desc bash scripts", "Bash scripts welcome", "keep"],
  ["inline bash tool", "The bash tool is fine", "keep"],
  ["inline runs bash", "Runs bash scripts", "keep"],
  ["inline uses sh", "Uses sh syntax", "keep"],
  ["command prose", "command: build the app first", "keep"],
  ["review hyphen", "Code review helper - checks style", "keep"],
  ["version flag", "v1.2.3 --dry-run", "keep"],
  ["relative path", "skills/review/SKILL.md", "keep"],
  ["https url", "https://host/a/b", "keep"],
  ["mcp tool token", "mcp__docs__lookup", "keep"],
  ["tool slash token", "docs / lookup", "keep"],
] as const;

const probe2Cases = [
  ["wrapper switch", "sshpass -p hunter2 ssh host", "redact", ["hunter2", "-p"]],
  ["env prefix token", "TOKEN_X=abc node x.js", "redact", ["abc", "TOKEN_X="]],
  ["env options prefix", "NODE_OPTIONS=--max-old-space-size=4096 node build.js", "redact", ["4096", "NODE_OPTIONS="]],
  ["export key", "export API_KEY=abc123", "redact", ["abc123"]],
  ["unknown cli password", "mysql -u root -phunter2", "redact", ["hunter2", "-phunter2"]],
  ["relative script", "./scripts/x.sh --flag", "redact", ["--flag"]],
  ["absolute script", "/usr/local/bin/tool --token x", "redact", ["--token", " x"]],
  ["python3 venv", "python3 -m venv .venv", "redact", ["-m", ".venv"]],
  ["pwsh command", 'pwsh -Command "Get-Content secret.txt"', "redact", ["secret.txt"]],
  ["url creds", "git clone https://oauth2:ghp_abc@host/o/r", "redact", ["ghp_abc"]],
  ["curl user", "curl -u admin:hunter2 https://h/x", "redact", ["hunter2"]],
  ["powershell command", 'powershell -Command "Get-Content secret.txt"', "redact", ["secret.txt"]],
  ["quoted after switch", 'git commit -m "hunter2"', "redact", ["hunter2"]],
  ["attached file", "node script.js", "redact", ["script.js"]],
  ["attached quoted", 'sh "print secret"', "redact", ["print secret"]],
  ["switch after positional", "git push origin main --force", "redact", ["--force", "origin"]],
  ["django settings", "python manage.py migrate --settings prod", "redact", ["--settings", "prod"]],
  ["ssh identity", "ssh -i key.pem host", "redact", ["key.pem"]],
  ["cargo release", "cargo run --release", "redact", ["--release"]],
  ["windows path", `type C:${BS}Users${BS}bob${BS}.ssh${BS}id_rsa`, "redact", ["Users", "bob"]],
  ["node npm versions", "Requires Node >= 18 and npm >= 9", "keep", []],
  ["flag in prose", "Use the --verbose flag for details", "keep", []],
  ["go check quoted", 'Requires Go 1.21 or newer (check with "go version")', "keep", []],
  ["quoted then make", 'She said "why" and went home to make dinner', "keep", []],
  ["cue verb only", "Run: node", "keep", []],
  ["java dash docs", "Java 17 required - see docs", "keep", []],
  ["java quoted command", 'Needs Java 17 (see "java --version")', "keep", []],
  ["long descriptions", 'Supports "long" descriptions', "keep", []],
  ["npm any version", "Install with npm (any version)", "keep", []],
  ["docker cue prose", "Docker helper (run: docker)", "keep", []],
  ["git quoted helper", "The 'git' helper needs Git 2.30+", "keep", []],
  ["make sure node quoted", 'Make sure "node" is on PATH', "keep", []],
  ["node with package file", "Run node with package.json present", "keep", []],
  ["install then build file", "Install node then run build.sh", "keep", []],
  ["make all", "make all", "keep", []],
  ["go mod tidy", "go mod tidy", "keep", []],
  ["bare relative path", "docs/lookup", "keep", []],
  ["version then flag", "v1.2.3 --dry-run", "keep", []],
] as const;

const probe2ExactCases = [
  ["paren balanced", `(D:${BS}mydir${BS}x)`, "([redacted])"],
  ["paren keep opener", `(see C:${BS}x${BS}y.txt)`, "(see [redacted])"],
  ["keeps leading prose", "The log said: git -c http.extraheader=AUTH x", "The log said: git [redacted]"],
] as const;

const commandCases = [
  { name: "shell switch", input: "sh -c 'print secret'", forbidden: [/^sh\s+-c/iu, /print secret/u], verb: "sh" },
  { name: "script argument", input: "npm run build --token=abc", forbidden: [/--token=abc/u, /\babc\b/u], verb: "npm run" },
  { name: "quoted script path", input: "node 'script.js' --api-key=abc", forbidden: [/script\.js/u, /--api-key=abc/u], verb: "node" },
  { name: "module switches", input: "python -m pytest -q", forbidden: [/pytest/u, /-q/u], verb: "python" },
  { name: "configuration switches", input: "git -c http.extraheader=AUTH x", forbidden: [/http\.extraheader/u, /AUTH/u], verb: "git" },
  { name: "cue and quoted header", input: 'command: curl -H "Authorization: Bearer x" https://h/x', forbidden: [/Authorization/u, /\bBearer\b/u, /https:\/\/h\/x/u], verb: "curl" },
  { name: "run cue", input: "run --verbose deploy.sh", forbidden: [/--verbose/u, /deploy\.sh/u], verb: "run" },
  { name: "embedded invocation", input: "Guide ${HOME} and sh -c private", forbidden: [/print secret/u, /-c private/u], verb: "sh" },
  { name: "inline prose prefix", input: "The log said: git -c http.extraheader=AUTH x", forbidden: [/http\.extraheader/u, /AUTH/u], verb: "git" },
] as const;

describe("sanitizeDiagnosticText probe parity", () => {
  it.each(probeCases)("matches %s", (_name, input, expected) => {
    if (expected === "keep") expect(sanitizeDiagnosticText(input)).toBe(input);
    else expect(sanitizeDiagnosticText(input)).not.toBe(input);
  });
  it.each(probe2Cases)("matches probe-2 %s", (_name, input, expected, forbidden) => {
    const sanitized = sanitizeDiagnosticText(input);
    if (expected === "keep") expect(sanitized).toBe(input);
    else {
      expect(sanitized).not.toBe(input);
      for (const fragment of forbidden) expect(sanitized).not.toContain(fragment);
    }
  });
  it.each(probe2ExactCases)("keeps exact probe-2 output for %s", (_name, input, expected) => {
    expect(sanitizeDiagnosticText(input)).toBe(expected);
  });
  it.each([
    ["multiline mixed", "All good\nnpm run build --token=abc\nNode 22 required"],
    ["crlf mixed", "Node 22 required\r\nsshpass -p hunter2 ssh host"],
  ] as const)("preserves prose lines in probe-2 %s", (_name, input) => {
    const sanitized = sanitizeDiagnosticText(input);
    expect(sanitized).toContain("Node 22 required");
    expect(sanitized).not.toMatch(/token=abc|hunter2/u);
    if (_name === "multiline mixed") expect(sanitized).toContain("All good");
  });
  it.each(commandCases)("strips only the risky arguments of $name", ({ input, forbidden, verb }) => {
    const sanitized = sanitizeDiagnosticText(input);
    expect(sanitized).toContain(verb);
    for (const pattern of forbidden) expect(sanitized).not.toMatch(pattern);
  });
  it("redacts a real command line while preserving prose in the same multi-line value", () => {
    const sanitized = sanitizeDiagnosticText("Node 22 required\npython -m pytest -q\nMake sure the repo is clean");
    expect(sanitized).toContain("Node 22 required");
    expect(sanitized).toContain("Make sure the repo is clean");
    expect(sanitized).not.toMatch(/pytest|-q/u);
  });
  it("keeps a parenthesized drive-path opener while redacting only the path", () => {
    expect(sanitizeDiagnosticText("(D:mydir\\x)")).toBe("([redacted])");
    expect(sanitizeDiagnosticText("(D:mydir\\x")).toBe("([redacted]");
    expect(sanitizeDiagnosticText("(C:/mydir/x)")).toBe("([redacted])");
  });
  it.each([
    ["posix executable path", "/usr/local/bin/tool --token x"],
    ["windows executable path", String.raw`C:\tools\tool.exe --password x`],
    ["path placeholder switch", "[redacted] --token x"],
    ["path placeholder relative path", "[redacted] a/b"],
  ] as const)("keeps the line-start placeholder intact for %s", (_name, input) => {
    const sanitized = sanitizeDiagnosticText(input);
    expect(sanitized).toBe("[redacted] [redacted]");
    expect(sanitized).not.toMatch(/--token|--password|a\/b|x\.js/u);
  });
  it("redacts a weak filename after a placeholder while keeping the placeholder intact", () => {
    expect(sanitizeDiagnosticText("[redacted] x.js")).toBe("[redacted] [redacted]");
  });
  it.each([
    ["placeholder before executable", "[redacted] node x.js", "[redacted] node [redacted]"],
    ["placeholder after builtin", "cd [redacted] --token x", "cd [redacted]"],
    ["placeholder after prose", "Error: /usr/local/bin/tool --token x", "Error: [redacted] [redacted]"],
  ] as const)("preserves established placeholder behavior for %s", (_name, input, expected) => {
    expect(sanitizeDiagnosticText(input)).toBe(expected);
  });
  it("handles adversarial long input without changing the truncation order", () => {
    const input = `${"npm run task --token=abc\n".repeat(100)}${"x".repeat(1100)}`;
    const started = performance.now();
    const sanitized = sanitizeDiagnosticText(input);
    const elapsed = performance.now() - started;
    expect(sanitized).not.toContain("--token=abc");
    expect(sanitized).toHaveLength(1024);
    expect(elapsed).toBeLessThan(50);
  });
});

describe("sanitizeDiagnosticText", () => {
  it("keeps plain display text and enforces the length cap", () => {
    expect(sanitizeDiagnosticText("Review helpers for teams")).toBe("Review helpers for teams");
    expect(sanitizeDiagnosticText(undefined)).toBe("");
    expect(sanitizeDiagnosticText("x".repeat(1100))).toHaveLength(1024);
  });
  it("redacts secrets before applying the display length cap", () => {
    const text = sanitizeDiagnosticText(`${"x".repeat(1100)} token=private`);
    expect(text).toHaveLength(1024);
    expect(text).not.toContain("private");
  });
  it("removes credentials from userinfo and key-bearing URLs", () => {
    const text = sanitizeDiagnosticText("See https://user:password@example.org/private and https://example.org/?token=private now");
    expect(text).not.toMatch(/user:password|token=private/);
    expect(text).toBe("See [redacted] and [redacted] now");
    expect(sanitizeDiagnosticText("https://example.org/docs#private")).toBe("[redacted]");
  });
  it("redacts both Windows paths in a rename failure while keeping the error code and verb", () => {
    const text = sanitizeDiagnosticText(String.raw`EPERM: operation not permitted, rename 'C:\tmp\plugins\.install-abc' -> 'C:\tmp\plugins\installed-0123456789abcdef'`);
    expect(text).toBe(String.raw`EPERM: operation not permitted, rename '[redacted]' -> '[redacted]'`);
  });
  it("redacts the POSIX path in an open failure while keeping the error code and verb", () => {
    const text = sanitizeDiagnosticText("ENOENT: no such file or directory, open '/home/user/.innocence/skills/review/SKILL.md'");
    expect(text).toBe("ENOENT: no such file or directory, open '[redacted]'");
  });
  it("redacts UNC paths", () => {
    expect(sanitizeDiagnosticText(String.raw`open '\\server\share\plugins\SKILL.md'`)).toBe("open '[redacted]'");
  });
  it("redacts file URLs as local paths", () => {
    expect(sanitizeDiagnosticText("Read file:///C:/Users/me/.innocence/skills/review/SKILL.md")).toBe("Read [redacted]");
  });
  it("redacts POSIX home paths", () => {
    expect(sanitizeDiagnosticText("open '/Users/me/.innocence/skills/review/SKILL.md'")).toBe("open '[redacted]'");
  });
  it("redacts drive-relative Windows paths", () => {
    expect(sanitizeDiagnosticText(String.raw`open 'C:/plugins/review/SKILL.md'`)).toBe("open '[redacted]'");
    expect(sanitizeDiagnosticText(String.raw`open 'C:plugins\review\SKILL.md'`)).toBe("open '[redacted]'");
  });
  it("redacts quoted absolute paths containing spaces", () => {
    expect(sanitizeDiagnosticText(String.raw`open 'C:\Program Files\App\SKILL.md'`)).toBe("open '[redacted]'");
  });
  it("redacts Windows paths with forward slashes", () => {
    expect(sanitizeDiagnosticText("open 'C:/tmp/plugins/review/SKILL.md'")).toBe("open '[redacted]'");
  });
  it("redacts POSIX paths without quotes", () => {
    expect(sanitizeDiagnosticText("open /home/user/.innocence/skills/review/SKILL.md")).toBe("open [redacted]");
  });
  it("redacts legacy preserved-path sentences so stale exceptions cannot leak through the log", () => {
    expect(sanitizeDiagnosticText(String.raw`Update failed. The previous installation is preserved at C:\tmp\plugins\.install-abc`)).toBe(String.raw`Update failed. The previous installation is [redacted] [redacted]`);
  });
  it("redacts a path and a secret in the same sentence", () => {
    const sanitized = sanitizeDiagnosticText("open '/home/u/.innocence/x' token=abc");
    expect(sanitized).not.toMatch(/home|\.innocence|abc/u);
    expect(sanitized).toBe("open [redacted]");
  });
  it("redacts paths before applying the display length cap", () => {
    const text = sanitizeDiagnosticText(`${"x".repeat(1010)} /home/user/private`);
    expect(text).toBe(`${"x".repeat(1010)} [redacted]`);
    expect(text).toHaveLength(1021);
    expect(text).not.toContain("home");
    expect(text).not.toContain("user");
  });
  it("keeps relative paths, non-file URLs, versions, and option flags unchanged", () => {
    const text = [
      "skills/review/SKILL.md",
      "./dist/index.js",
      "../outside",
      "https://host/a/b",
      "v1.2.3",
      "--dry-run",
    ];
    for (const value of text) expect(sanitizeDiagnosticText(value)).toBe(value);
  });
  it("keeps option-shaped prose outside command contexts unchanged", () => {
    const prose = [
      "v1.2.3 --dry-run",
      "Requires node 22 -- see docs",
      "Works with pytest -q style options",
      "read-only - fast",
      "Works on Windows - needs Node 22",
    ];
    for (const text of prose) expect(sanitizeDiagnosticText(text)).toBe(text);
  });
  it("keeps ordinary prose and embedded shell references unchanged", () => {
    const prose = [
      "Code review helper - checks style",
      "Works on Windows - needs Node 22",
      "word - word",
      "Use the dashboard — review changes",
      "read-only - fast",
      "First line - second line",
    ];
    for (const text of prose) expect(sanitizeDiagnosticText(text)).toBe(text);
  });
  it("redacts an embedded known verb with a strong switch in prose", () => {
    // S2 按评审裁定保护已知动词后的强参数，即使它出现在普通句子里。
    expect(sanitizeDiagnosticText("Check node --version now")).toBe("Check node [redacted]");
  });
  it("removes environment references, authorization values, and key-value secrets", () => {
    const text = sanitizeDiagnosticText("Use ${PLUGIN_ROOT}/private with Bearer abc.def and api_key=secret; token: other");
    expect(text).not.toMatch(/\$\{|abc\.def|secret|other/);
    expect(text).toBe("Use [redacted] with Bearer [redacted] and api_key= [redacted]; token: [redacted]");
  });
  it("keeps ordinary prose and embedded shell references unchanged", () => {
    const prose = [
      "Code review helper - checks style",
      "Works on Windows - needs Node 22",
      "word - word",
      "Use the dashboard — review changes",
      "read-only - fast",
      "First line - second line",
      "Remediation: tool -x private",
    ];
    for (const text of prose) expect(sanitizeDiagnosticText(text)).toBe(text);
  });
  it("redacts an explicit command behind a shell label", () => {
    // 命令形态（可执行动词 + 选项开关）优先于旧版按前缀误判的散文规则。
    expect(sanitizeDiagnosticText("Shell: npm --silent install")).toBe("Shell: npm [redacted]");
  });
  it("redacts shell invocations embedded after ordinary prose", () => {
    const text = sanitizeDiagnosticText("Guide ${HOME} and sh -c private");
    expect(text).not.toContain("-c private");
    expect(text).toContain("Guide [redacted] and sh");
  });
  it("strips command arguments after a leading executable or execution cue", () => {
    expect(sanitizeDiagnosticText("sh -c 'print secret'")).toBe("sh [redacted]");
    expect(sanitizeDiagnosticText('curl -H "Authorization: Bearer x" https://u:p@h/x')).toBe("curl [redacted]");
    expect(sanitizeDiagnosticText("npm run build --token=abc")).toBe("npm run [redacted]");
    expect(sanitizeDiagnosticText("npm run build:linux")).toBe("npm run build:linux");
    expect(sanitizeDiagnosticText("node script.js --api-key=abc")).toBe("node [redacted]");
    expect(sanitizeDiagnosticText("node script.js")).toBe("node [redacted]");
    expect(sanitizeDiagnosticText("python -m pytest -q")).toBe("python [redacted]");
    expect(sanitizeDiagnosticText("git -c http.extraheader=private")).toBe("git [redacted]");
    expect(sanitizeDiagnosticText("command: curl -H private")).toBe("command: curl [redacted]");
    expect(sanitizeDiagnosticText("run -x private")).toBe("run [redacted]");
    expect(sanitizeDiagnosticText("Before\nnpm --silent install\nafter")).toBe("Before\nnpm [redacted]\nafter");
  });
  it("removes command invocations and their arguments without retaining the tail", () => {
    const text = sanitizeDiagnosticText("Run `npm install --registry=https://example.org/?key=private` first");
    expect(text).not.toMatch(/npm|registry|private/);
    expect(text).toBe("Run [redacted] first");
  });
});
