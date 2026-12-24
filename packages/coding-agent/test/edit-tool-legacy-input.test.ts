import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { createEditToolDefinition } from "../src/core/tools/edit.ts";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-edit-legacy-input-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0, tempDirs.length).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("edit tool prepareArguments", () => {
	it("exposes the flat schema, not the legacy fields", () => {
		const definition = createEditToolDefinition(process.cwd());
		const props = definition.parameters.properties as Record<string, unknown>;
		expect(props).toHaveProperty("file_path");
		expect(props).toHaveProperty("old_string");
		expect(props).toHaveProperty("new_string");
		expect(props).toHaveProperty("replace_all");
		expect(props).not.toHaveProperty("path");
		expect(props).not.toHaveProperty("edits");
		expect(props).not.toHaveProperty("oldText");
		expect(props).not.toHaveProperty("newText");
	});

	it("passes flat input through", () => {
		const definition = createEditToolDefinition(process.cwd());
		const input = { file_path: "file.txt", old_string: "before", new_string: "after" };
		const prepared = definition.prepareArguments!(input);
		expect(prepared).toEqual({ file_path: "file.txt", old_string: "before", new_string: "after" });
	});

	it("preserves replace_all and strips legacy aliases", () => {
		const definition = createEditToolDefinition(process.cwd());
		const prepared = definition.prepareArguments!({
			file_path: "file.txt",
			old_string: "before",
			new_string: "after",
			replace_all: true,
			path: "ignored.txt",
			edits: [{ oldText: "x", newText: "y" }],
		});
		expect(prepared).toEqual({ file_path: "file.txt", old_string: "before", new_string: "after", replace_all: true });
	});

	it("folds legacy top-level oldText/newText into the flat form", () => {
		const definition = createEditToolDefinition(process.cwd());
		const prepared = definition.prepareArguments!({
			path: "file.txt",
			oldText: "before",
			newText: "after",
		});
		expect(prepared).toEqual({ file_path: "file.txt", old_string: "before", new_string: "after" });
	});

	it("folds a single-element legacy edits[] into the flat form", () => {
		const definition = createEditToolDefinition(process.cwd());
		const prepared = definition.prepareArguments!({
			path: "file.txt",
			edits: [{ oldText: "a", newText: "b" }],
		});
		expect(prepared).toEqual({ file_path: "file.txt", old_string: "a", new_string: "b" });
	});

	it("parses a JSON-stringified single-edit edits[] into the flat form", () => {
		const definition = createEditToolDefinition(process.cwd());
		const prepared = definition.prepareArguments!({
			path: "file.txt",
			edits: JSON.stringify([{ oldText: "a", newText: "b" }]),
		});
		expect(prepared).toEqual({ file_path: "file.txt", old_string: "a", new_string: "b" });
	});

	it("rejects multi-edit edits[] with guidance to split into multiple calls", () => {
		const definition = createEditToolDefinition(process.cwd());
		expect(() =>
			definition.prepareArguments!({
				path: "file.txt",
				edits: [
					{ oldText: "a", newText: "b" },
					{ oldText: "c", newText: "d" },
				],
			}),
		).toThrow(/Multi-edit .* no longer supported/);
	});

	it("passes non-object input through unchanged", () => {
		const definition = createEditToolDefinition(process.cwd());
		expect(definition.prepareArguments!(null)).toBe(null);
		expect(definition.prepareArguments!(undefined)).toBe(undefined);
		expect(definition.prepareArguments!("garbage")).toBe("garbage");
	});

	it("prepared legacy args execute correctly", async () => {
		const dir = await createTempDir();
		const filePath = join(dir, "legacy.txt");
		await writeFile(filePath, "before\n", "utf8");

		const definition = createEditToolDefinition(dir);
		const prepared = definition.prepareArguments!({
			path: "legacy.txt",
			oldText: "before",
			newText: "after",
		});

		const result = await definition.execute("tool-1", prepared, undefined, undefined, {} as ExtensionContext);
		expect(result.content).toEqual([{ type: "text", text: "Successfully replaced 1 block(s) in legacy.txt." }]);
		expect(await readFile(filePath, "utf8")).toBe("after\n");
	});

	it("prepared flat args with replace_all execute correctly", async () => {
		const dir = await createTempDir();
		const filePath = join(dir, "replace-all.txt");
		await writeFile(filePath, "foo bar foo baz\n", "utf8");

		const definition = createEditToolDefinition(dir);
		const prepared = definition.prepareArguments!({
			file_path: "replace-all.txt",
			old_string: "foo",
			new_string: "qux",
			replace_all: true,
		});

		const result = await definition.execute("tool-2", prepared, undefined, undefined, {} as ExtensionContext);
		expect(getText(result)).toContain("Successfully replaced");
		expect(await readFile(filePath, "utf8")).toBe("qux bar qux baz\n");
	});
});

function getText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((c) => c.type === "text")
		.map((c) => c.text ?? "")
		.join("\n");
}
