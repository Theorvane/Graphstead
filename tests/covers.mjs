import test from "node:test";
import assert from "node:assert/strict";
import {
  COVER_HANDLE_LENGTH,
  COVER_PRESET_IDS,
  COVER_PRESETS,
  assetHexFromHandle,
  coverErrorMessage,
  coverErrorKey,
  coverKind,
  coverMediaPath,
  coverPresetBackground,
  creditRequiresPersistentByline,
  isCoverHandle,
  isKnownCover,
  isLegacyCover,
  legacyCoverFallback,
  publicCoverMediaPath,
  safeCreditLinks,
  safeCreditUrl,
} from "../frontend/domain/cover.ts";
import {
  COVER_RESOLVE_BATCH_SIZE,
  coverRequestGuard,
  coverTargetKey,
  freshCoverRequestId,
  resolveCoverEntries,
} from "../frontend/application/cover-requests.ts";

const EXACT_PRESETS = [
  "gradient-slate",
  "gradient-dawn",
  "gradient-ocean",
  "gradient-forest",
  "gradient-lavender",
  "gradient-mist",
  "gradient-aurora",
  "solid-sand",
  "solid-blue",
  "solid-moss",
  "solid-plum",
];

test("all 11 exact preset ids and backgrounds stay in parity", () => {
  assert.deepEqual([...COVER_PRESET_IDS], EXACT_PRESETS);
  assert.deepEqual(
    COVER_PRESETS.map((entry) => entry.id),
    EXACT_PRESETS,
  );
  assert.equal(COVER_PRESETS.length, 11);
  for (const preset of COVER_PRESETS) {
    assert.ok(preset.bg.trim().length > 0, preset.id);
    assert.equal(coverPresetBackground(preset.id), preset.bg);
    assert.equal(isKnownCover(preset.id), true);
    assert.equal(coverKind(preset.id), "preset");
  }
  assert.equal(coverPresetBackground("gradient-unknown"), undefined);
  assert.equal(coverPresetBackground("gradient-slate\n"), undefined);
});

test("cover handles require exact 38-character cover:<32 lowercase hex>", () => {
  const valid = "cover:9b109ace983c4e8b8bb57aff89529dac";
  assert.equal(valid.length, 38);
  assert.equal(COVER_HANDLE_LENGTH, 38);
  assert.equal(isCoverHandle(valid), true);
  assert.equal(assetHexFromHandle(valid), "9b109ace983c4e8b8bb57aff89529dac");
  assert.equal(coverKind(valid), "photo");
  assert.equal(isKnownCover(valid), true);
  const invalid = [
    "",
    "cover:",
    "cover:9b109ace983c4e8b8bb57aff89529da",
    "cover:9b109ace983c4e8b8bb57aff89529dac0",
    "cover:9B109ACE983C4E8B8BB57AFF89529DAC",
    "cover:9b109ace983c4e8b8bb57aff89529dac\n",
    " cover:9b109ace983c4e8b8bb57aff89529dac",
    "cover:g9b109ace983c4e8b8bb57aff89529da",
    "cover:9b109ace-83c4-e8b8-bb57-aff89529dac",
    "https://example.invalid/cover.webp",
    "data:image/webp;base64,AAAA",
    "url(https://example.invalid/x.webp)",
    "cover:\u00009b109ace983c4e8b8bb57aff89529dac",
    null,
    undefined,
    42,
  ];
  for (const value of invalid) {
    assert.equal(isCoverHandle(value), false, String(value));
    assert.equal(assetHexFromHandle(value), null, String(value));
  }
});

test("legacy values are compared/rendered neutrally and never interpreted", () => {
  assert.equal(coverKind(""), "none");
  assert.equal(coverKind(undefined), "none");
  assert.equal(coverKind(null), "none");
  assert.equal(coverKind("blue"), "legacy");
  assert.equal(isLegacyCover("blue"), true);
  assert.equal(isKnownCover("blue"), false);
  assert.equal(isKnownCover("https://example.invalid/x.png"), false);
  assert.deepEqual(legacyCoverFallback("blue"), { background: "var(--raised)" });
  assert.equal(legacyCoverFallback("gradient-ocean"), undefined);
  assert.equal(legacyCoverFallback("cover:9b109ace983c4e8b8bb57aff89529dac"), undefined);
  assert.equal(legacyCoverFallback(""), undefined);
});

test("safe credit links accept only approved HTTPS hosts without userinfo or ports", () => {
  const valid = "https://commons.wikimedia.org/wiki/File:Example.jpg";
  assert.equal(safeCreditUrl(valid, "commons", "source"), valid);
  assert.equal(
    safeCreditUrl("https://creativecommons.org/licenses/by/4.0/", "commons", "license"),
    "https://creativecommons.org/licenses/by/4.0/",
  );
  const rejected = [
    "http://commons.wikimedia.org/wiki/File:Example",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "https://user:pass@commons.wikimedia.org/wiki/File:Example",
    "https://commons.wikimedia.org:444/wiki/File:Example",
    "https://commons.wikimedia.org.evil.invalid/wiki/File:Example",
    "https://example.invalid/wiki/File:Example",
    "//commons.wikimedia.org/wiki/File:Example",
    "/wiki/File:Example",
    "https://commons.wikimedia.org/wiki/File:Example#fragment",
    "https://commons.wikimedia.org/wiki/File:Example\\evil",
    "https://commons.wikimedia.org/wiki/File:Example\n",
    " https://commons.wikimedia.org/wiki/File:Example",
    "",
    null,
  ];
  for (const value of rejected) {
    assert.equal(safeCreditUrl(value, "commons", "source"), null, String(value));
  }
  assert.equal(safeCreditUrl(valid, "curated", "source"), null);
  assert.equal(safeCreditUrl(valid, "pexels", "creator"), null);
  const credit = {
    provider: "commons",
    title: "Example",
    creator: "A",
    creator_url: "https://commons.wikimedia.org/wiki/User:A",
    source_url: valid,
    license: {
      name: "CC BY 4.0",
      version: "4.0",
      url: "https://creativecommons.org/licenses/by/4.0/",
    },
    attribution_text: "A · CC BY 4.0",
  };
  const links = safeCreditLinks(credit);
  assert.equal(links.creator, "https://commons.wikimedia.org/wiki/User:A");
  assert.equal(links.source, valid);
  assert.equal(links.license, "https://creativecommons.org/licenses/by/4.0/");
  const unsafe = safeCreditLinks({
    ...credit,
    source_url: "javascript:alert(1)",
    license: { name: "Bad", version: null, url: "http://creativecommons.org/x" },
  });
  assert.equal(unsafe.source, null);
  assert.equal(unsafe.license, null);
  assert.deepEqual(safeCreditLinks(null), { creator: null, source: null, license: null });
});

test("persistent byline is only requested for licenses that require attribution", () => {
  const base = {
    provider: "curated",
    title: "T",
    creator: "C",
    creator_url: null,
    source_url: null,
    license: { name: "Graphstead Original Work", version: null, url: null },
    attribution_text: "C",
  };
  assert.equal(creditRequiresPersistentByline(base), false);
  assert.equal(
    creditRequiresPersistentByline({
      ...base,
      provider: "commons",
      license: { name: "CC BY 4.0", version: "4.0", url: null },
    }),
    true,
  );
  assert.equal(
    creditRequiresPersistentByline({ ...base, provider: "unsplash" }),
    true,
  );
  assert.equal(creditRequiresPersistentByline(null), false);
});

test("media paths use strict target fields and closed error keys localize", () => {
  const hex = "9b109ace983c4e8b8bb57aff89529dac";
  const cover = `cover:${hex}`;
  assert.equal(
    coverMediaPath("w", { kind: "note", id: "n1" }, cover, "banner"),
    `/api/covers/media/w/note/n1/${hex}/banner`,
  );
  assert.equal(
    coverMediaPath("w", { kind: "item", collection_id: "c1", id: "i1" }, cover, "card"),
    `/api/covers/media/w/item/i1/${hex}/card`,
  );
  assert.equal(
    coverMediaPath("w", { kind: "draft", nonce: "d1" }, cover, "card"),
    `/api/covers/media/w/draft/d1/${hex}/card`,
  );
  assert.equal(coverMediaPath("w", { kind: "note", id: "n1" }, "gradient-ocean", "banner"), null);
  assert.equal(
    publicCoverMediaPath("tok", "n1", cover),
    `/api/public/share/tok/notes/n1/cover/${hex}`,
  );
  assert.equal(publicCoverMediaPath("tok", "n1", "gradient-ocean"), null);
  assert.equal(coverTargetKey({ kind: "note", id: "n1" }), "note:n1");
  assert.equal(coverTargetKey({ kind: "item", collection_id: "c1", id: "i1" }), "item:c1:i1");
  assert.equal(coverTargetKey({ kind: "draft", nonce: "d1" }), "draft:d1");
  assert.equal(coverErrorKey("cover_changed"), "covers.errors.changed");
  assert.equal(coverErrorKey("cover_quota_exceeded"), "covers.errors.quota");
  assert.equal(coverErrorKey("unknown"), null);
  assert.equal(
    coverErrorMessage(new Error("cover_rate_limited"), (key) => `t:${key}`),
    "t:covers.errors.rateLimited",
  );
  assert.equal(
    coverErrorMessage(new TypeError("Failed to fetch"), (key) => `t:${key}`),
    "t:covers.offlineNotice",
  );
});

test("cover request guards cancel stale generations and abort superseded calls", async () => {
  const guard = coverRequestGuard();
  const first = guard.start();
  assert.equal(first.isCurrent(), true);
  const second = guard.start();
  assert.equal(first.isCurrent(), false);
  assert.equal(first.signal.aborted, true);
  assert.equal(second.isCurrent(), true);
  guard.cancel();
  assert.equal(second.isCurrent(), false);
  assert.equal(second.signal.aborted, true);
  const id = freshCoverRequestId();
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("batch resolve deduplicates entries and never exceeds 50 per call", async () => {
  const calls = [];
  const port = {
    async resolve(entries) {
      calls.push(entries.length);
      assert.ok(entries.length <= COVER_RESOLVE_BATCH_SIZE);
      return {
        entries: entries.map((entry) => ({
          ...entry,
          credit: {},
          width: 640,
          height: 360,
          media: { card: "/card", banner: "/banner" },
        })),
      };
    },
  };
  const requests = [];
  for (let i = 0; i < 120; i += 1) {
    requests.push({
      target: { kind: "item", collection_id: "c1", id: `item-${i}` },
      cover: `cover:${i.toString(16).padStart(32, "0")}`,
    });
  }
  requests.push({ ...requests[0] });
  const resolved = await resolveCoverEntries(port, requests);
  assert.deepEqual(calls, [50, 50, 20]);
  assert.equal(resolved.length, 120);

  calls.length = 0;
  let current = true;
  const stale = await resolveCoverEntries(
    {
      async resolve(entries) {
        calls.push(entries.length);
        current = false;
        return { entries: entries.map((entry) => ({ ...entry })) };
      },
    },
    requests,
    undefined,
    () => current,
  );
  assert.equal(calls.length, 1);
  assert.equal(stale.length, 0);
});
