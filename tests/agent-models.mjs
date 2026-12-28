import test from "node:test";
import assert from "node:assert/strict";
import { ko } from "../frontend/presentation/i18n/locales/ko.ts";
import { en } from "../frontend/presentation/i18n/locales/en.ts";
import { allowedSettings, searchSettings } from "../frontend/domain/settings-index.ts";

for (const { agent } of [ko, en]) {
  test(agent.accountConsent, () => {
    for (const key of [
      "accountConsent",
      "retryModels",
      "connectRequired",
      "selectInChatHint",
      "catalogOnlyTestNotice",
      "clearModel",
      "chooseModelRequired",
      "selectionFailed",
      "automatic",
      "noModel",
      "noModels",
    ])
      assert(agent[key]?.trim());
    assert(
      !allowedSettings({ signedIn: true, owner: true, member: true }).some((e) =>
        ["agent.model", "agent.effort", "agent.external"].includes(e.id),
      ),
    );
    assert.deepEqual(
      Object.keys(agent)
        .filter((k) => k.startsWith("effort_"))
        .sort(),
      ["high", "low", "max", "medium", "xhigh"].map((e) => "effort_" + e),
    );
  });
}
test("member provider search", () => {
  const caps = { signedIn: true, member: true };
  const entries = allowedSettings(caps);
  const labels = Object.fromEntries(entries.map((e) => [e.id, { label: e.id, tabLabel: e.tab }]));
  for (const q of ["provider", "공급자"])
    assert(searchSettings(q, caps, labels).some((x) => x.id === "agent.provider"));
  assert(!allowedSettings({ signedIn: true }).some((e) => e.id.startsWith("agent.")));
});
