import { defineSkill } from "../define";

/**
 * Workspace initialization (/init): the prompt-command counterpart of the
 * workspace-instructions injection plugin — the model explores the project
 * and writes AGENTS.md by default, or updates a legacy AGENT.md in place,
 * which the plugin then injects into the first turn of every new session in
 * this workspace. Body in English per the prompt-content rule.
 */
export const projectInitSkill = defineSkill(
  "init",
  "Initialize the workspace instruction file AGENTS.md: explore the project, then write the behavior-changing rules future sessions need",
  `# Initialize the workspace instruction file (AGENTS.md)

You are running the /init command. Your task is to create or update the workspace instruction file that every NEW session in this workspace automatically loads as its workspace instructions.

Target:
- Workspace root: the session's current workspace.
- Instruction file: AGENTS.md at the workspace root (the current default file name).
- Existing candidates, in load order: AGENTS.md, agents.md, AGENT.md, agent.md. The application loads the first non-empty one; one file per directory.
- Only the current workspace: never write a user-home-level instruction file.

Process:
1. If an existing candidate file is present, read it first and update it in place with the Edit tool instead of replacing it wholesale.
   - If it has a legacy singular name (AGENT.md or agent.md) and no plural-named file exists, keep updating that file. Do not create a second instruction file. Offer to rename it to AGENTS.md, and rename only after the user explicitly confirms.
   - If several candidates exist, update the first one in the load order and mention the others.
2. Never rename, move, or delete an existing instruction file without the user's explicit confirmation.
3. Inspect the repository before writing. Prefer read-only exploration: Read, Glob, Grep, and safe shell commands such as directory listings, git status, and build-manifest inspection.
4. Keep the file practical and short enough for future agents to read in one pass.
5. Include only project-specific facts a fresh session would otherwise get wrong: build/typecheck/test invocations (especially the non-guessable ones), architecture boundaries and layer rules, coding and editing conventions, platform pitfalls, and verification steps required before declaring work complete.
6. Cut directory listings, dependency inventories, and generic craftsmanship advice — the code and manifests already say those.
7. Ask the user only if a repository-specific decision cannot be inferred and would materially change the file.

After creating or editing the file: summarize the sections you wrote and mention the file path. When the updated file keeps a legacy singular name, add one sentence saying that the file still works and new sessions keep loading it, that AGENTS.md is the current default file name, and that you can rename it on request. Remind the user that new sessions in this workspace load the file automatically as workspace instructions.
`,
);
