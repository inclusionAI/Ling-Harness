import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { VERSION } from "../src/config.ts";
import { type ChangelogEntry, normalizeChangelogLinks, parseChangelog } from "../src/utils/changelog.ts";

const entry: ChangelogEntry = {
	major: 0,
	minor: 79,
	patch: 0,
	content: "",
};

function changelogWith(content: string): string {
	const directory = mkdtempSync(join(tmpdir(), "lingcode-changelog-"));
	const file = join(directory, "CHANGELOG.md");
	writeFileSync(file, content, "utf-8");
	return file;
}

describe("normalizeChangelogLinks", () => {
	test("rewrites package-relative changelog links to tag-pinned GitHub source links", () => {
		const markdown = [
			"[Project Trust](README.md#project-trust)",
			"[Extensions](docs/extensions.md#project_trust)",
			"[Examples](examples/extensions/)",
			"[Root README](../../README.md#supply-chain-hardening)",
		].join("\n");

		expect(normalizeChangelogLinks(markdown, entry)).toBe(
			[
				"[Project Trust](https://github.com/inclusionAI/ling-harness/blob/v0.79.0/packages/coding-agent/README.md#project-trust)",
				"[Extensions](https://github.com/inclusionAI/ling-harness/blob/v0.79.0/packages/coding-agent/docs/extensions.md#project_trust)",
				"[Examples](https://github.com/inclusionAI/ling-harness/tree/v0.79.0/packages/coding-agent/examples/extensions/)",
				"[Root README](https://github.com/inclusionAI/ling-harness/blob/v0.79.0/README.md#supply-chain-hardening)",
			].join("\n"),
		);
	});

	test("canonicalizes old upstream URLs without pinning them to our tags", () => {
		const markdown = [
			"[#5167](https://github.com/earendil-works/pi-mono/pull/5167)",
			"[#4163](https://github.com/badlogic/pi-mono/issues/4163)",
			"[Agent README](https://github.com/badlogic/pi-mono/blob/main/packages/agent/README.md)",
			"[External](https://example.com/docs)",
			"[Local anchor](#settings)",
		].join("\n");

		expect(normalizeChangelogLinks(markdown, "0.79.0")).toBe(
			[
				"[#5167](https://github.com/earendil-works/pi/pull/5167)",
				"[#4163](https://github.com/earendil-works/pi/issues/4163)",
				"[Agent README](https://github.com/earendil-works/pi/blob/main/packages/agent/README.md)",
				"[External](https://example.com/docs)",
				"[Local anchor](#settings)",
			].join("\n"),
		);
	});
});

describe("parseChangelog", () => {
	test("parses released sections as versioned entries", () => {
		const path = changelogWith(
			["# Changelog", "", "## [1.2.0] - 2026-01-01", "", "- Added a thing.", "", "## [1.1.0]", "", "- Older."].join(
				"\n",
			),
		);

		expect(parseChangelog(path).map((e) => `${e.major}.${e.minor}.${e.patch}`)).toEqual(["1.2.0", "1.1.0"]);
	});

	test("reports the [Unreleased] section at the current package version", () => {
		const path = changelogWith(["# Changelog", "", "## [Unreleased]", "", "- Not shipped yet."].join("\n"));

		const entries = parseChangelog(path);
		expect(entries).toHaveLength(1);
		const [major, minor, patch] = VERSION.split(".").map((part) => Number.parseInt(part, 10));
		expect(entries[0]).toMatchObject({ major, minor, patch });
		expect(entries[0].content).toContain("Not shipped yet.");
	});

	test("drops a section whose body is only its header", () => {
		const path = changelogWith(
			["# Changelog", "", "## [Unreleased]", "", "## [1.0.0]", "", "- Real entry."].join("\n"),
		);

		expect(parseChangelog(path)).toEqual([{ major: 1, minor: 0, patch: 0, content: "## [1.0.0]\n\n- Real entry." }]);
	});

	test("returns nothing for a missing file", () => {
		expect(parseChangelog(join(tmpdir(), "lingcode-no-such-changelog", "CHANGELOG.md"))).toEqual([]);
	});
});
