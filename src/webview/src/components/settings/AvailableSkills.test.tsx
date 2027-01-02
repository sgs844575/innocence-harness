// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { SkillValidationRow } from "../../../../shared/skillSettingsIpc";
import { AvailableSkills } from "./AvailableSkills";
import { createT } from "../../lib/i18n";
afterEach(cleanup);
const row = (index: number): SkillValidationRow => ({
  id: `file:skills/skill-${index}.md`, name: `skill-${index}`, description: "Workflow", source: "file",
  file: `skills/skill-${index}.md`, enabled: true, loadable: true, diagnostics: [], state: "active",
});
const skills = Array.from({ length: 23 }, (_, n) => row(n));
it("bounds rendered rows, disables edge controls, and clamps a shrinking result set", () => {
  const { rerender } = render(<AvailableSkills skills={skills} query="" label={(key) => key} busy={false} onDetails={() => {}} />);
  expect(screen.getAllByRole("listitem")).toHaveLength(10);
  expect(screen.getByLabelText("previous")).toBeDisabled();
  fireEvent.click(screen.getByLabelText("next"));
  expect(screen.queryByText("skill-0")).toBeNull();
  fireEvent.click(screen.getByLabelText("next"));
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  expect(screen.getByLabelText("next")).toBeDisabled();
  rerender(<AvailableSkills skills={skills.slice(0, 2)} query="" label={(key) => key} busy={false} onDetails={() => {}} />);
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(screen.queryByLabelText("pagination")).toBeNull();
});
it("renders the signed-off other-sources heading in both locales", () => {
  const { rerender } = render(<AvailableSkills skills={[skills[0]]} query="" label={(key) => createT("zh-CN")(`settings.skills.${key}`)} busy={false} onDetails={() => {}} />);
  expect(screen.getByRole("region", { name: "其他来源" })).toBeTruthy();
  rerender(<AvailableSkills skills={[skills[0]]} query="" label={(key) => createT("en-US")(`settings.skills.${key}`)} busy={false} onDetails={() => {}} />);
  expect(screen.getByRole("region", { name: "Other sources" })).toBeTruthy();
});
it("keeps status and validation details without management controls even for a managed skill in scope", () => {
  const managed = { ...skills[0], source: "user" as const, managedId: "skill-0", id: "user:skills/skill-0.md" };
  render(<AvailableSkills skills={[managed]} query="" label={(key) => key} busy={false} onDetails={() => {}} />);
  expect(screen.getByText("state.active")).toBeTruthy();
  expect(screen.getByRole("button", { name: /validation · skill-0/ })).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByRole("button", { name: "delete skill-0" })).toBeNull();
  expect(screen.getByTestId("skill-validation-row").querySelector("[data-skill-switch-hitarea]")).toBeNull();
});
