import assert from "node:assert";
import { describe, it } from "node:test";
import { Box } from "../src/components/box.ts";
import { Markdown } from "../src/components/markdown.ts";
import { Text } from "../src/components/text.ts";
import { flattenLines } from "../src/utils.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";

describe("flattenLines", () => {
	it("keeps every value identical after the read-through", () => {
		const lines = ["plain", "\x1b[31mred\x1b[0m", "", "tab\tsep"];
		const before = [...lines];
		flattenLines(lines);
		assert.deepStrictEqual(lines, before);
	});

	it("accepts an empty list", () => {
		flattenLines([]);
	});

	// The cached lines of a component are returned by reference; flattening must not substitute or
	// trim anything the renderer produced.
	it("does not change what components return", () => {
		const text = new Text("hello\n\x1b[1mbold\x1b[0m world", 0, 0);
		const textLines = text.render(20);
		assert.strictEqual(textLines.length, 2);
		assert.ok(textLines[0]?.startsWith("hello"));
		assert.ok(textLines[1]?.includes("\x1b[1mbold\x1b[0m world"));
		// Second render comes from the cache and must be identical.
		assert.deepStrictEqual(text.render(20), textLines);

		const box = new Box(1, 1);
		box.addChild(new Text("inner", 0, 0));
		const boxLines = box.render(12);
		assert.deepStrictEqual(box.render(12), boxLines);
		assert.ok(boxLines.join("\n").includes("inner"));

		const markdown = new Markdown("# Title\n\nbody with some words", 0, 0, defaultMarkdownTheme);
		const markdownLines = markdown.render(40);
		assert.deepStrictEqual(markdown.render(40), markdownLines);
		assert.ok(markdownLines.join("\n").includes("Title"));
		assert.ok(markdownLines.join("\n").includes("body"));
	});

	// Retained-memory regression: a cached line built by concatenation is kept as a tree of its parts
	// until something reads it whole. Run with `node --expose-gc --test test/flatten-lines.test.ts`.
	it("reduces the heap retained by cached lines", { skip: typeof globalThis.gc !== "function" }, async () => {
		const buildLines = (count: number): string[] => {
			const lines: string[] = [];
			for (let i = 0; i < count; i++) {
				let line = "";
				for (let j = 0; j < 40; j++) {
					line += `segment-${i}-${j}-${"x".repeat(60)}`;
				}
				lines.push(line);
			}
			return lines;
		};
		const retain = (flatten: boolean): number => {
			globalThis.gc?.();
			const before = process.memoryUsage().heapUsed;
			let kept: string[] = [];
			for (let round = 0; round < 10; round++) {
				const lines = buildLines(50);
				if (flatten) flattenLines(lines);
				kept = kept.concat(lines);
			}
			globalThis.gc?.();
			const retained = process.memoryUsage().heapUsed - before;
			assert.strictEqual(kept.length, 500);
			return retained;
		};

		const raw = retain(false);
		const flattened = retain(true);
		assert.ok(
			flattened * 1.5 < raw,
			`expected flattened lines to retain less heap (raw=${raw} flattened=${flattened})`,
		);
	});
});
