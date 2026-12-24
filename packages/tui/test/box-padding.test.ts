import assert from "node:assert";
import { describe, it } from "node:test";
import { Box } from "../src/components/box.ts";
import type { Component } from "../src/tui.ts";
import { visibleWidth } from "../src/utils.ts";

/** A child whose lines the test owns, so content changes and cache reuse are observable. */
class StubChild implements Component {
	lines: string[];
	renders = 0;
	lastWidth: number | undefined;

	constructor(lines: string[]) {
		this.lines = lines;
	}

	render(width: number): string[] {
		this.renders++;
		this.lastWidth = width;
		return this.lines;
	}

	invalidate(): void {}
}

describe("Box padding", () => {
	// The cache compares child lines before padding, so every returned line must still be padded
	// to the full box width and carry the background. (Upstream b485fa312 moved the padding from
	// the cached child line to the written result.)
	it("pads and backgrounds content lines to the box width", () => {
		const box = new Box(1, 0, (text) => `[${text}]`);
		box.addChild(new StubChild(["ab", "日本語", ""]));

		assert.deepStrictEqual(box.render(10), ["[ ab       ]", "[ 日本語   ]", "[          ]"]);
	});

	it("renders children at the content width", () => {
		const child = new StubChild(["x"]);
		const box = new Box(2, 0);
		box.addChild(child);

		box.render(11);

		assert.strictEqual(child.lastWidth, 7);
	});

	it("does not grow lines that are already at the full width", () => {
		const box = new Box(1, 0);
		box.addChild(new StubChild(["exactlyten"]));
		const lines = box.render(12);

		assert.deepStrictEqual(lines, [" exactlyten "]);
		assert.strictEqual(visibleWidth(lines[0]!), 12);
	});

	it("reuses the cached lines while the child keeps returning the same content", () => {
		const child = new StubChild(["cached"]);
		const box = new Box(1, 1);
		box.addChild(child);

		const first = box.render(14);
		const second = box.render(14);

		assert.strictEqual(second, first);
		assert.strictEqual(child.renders, 2);
	});

	it("rebuilds the output when the child's content changes", () => {
		const child = new StubChild(["before"]);
		const box = new Box(1, 0);
		box.addChild(child);

		const first = box.render(14);
		child.lines = ["after"];
		const second = box.render(14);

		assert.notStrictEqual(second, first);
		assert.deepStrictEqual(first, [" before       "]);
		assert.deepStrictEqual(second, [" after        "]);
	});
});
