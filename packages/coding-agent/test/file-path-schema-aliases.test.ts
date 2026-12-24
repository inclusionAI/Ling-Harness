import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createEditTool, createReadTool, createWriteTool } from "../src/core/tools/index.ts";

// Regression for the observed failure mode: callers sending `file_path` (and flat Edit args)
// were previously rejected at schema validation.
// These tests guard the model-facing schema boundary (prepare -> validate), independent of execute.

const tempDirs: string[] = [];

async function makeDir(): Promise<string> {
	const d = await mkdtemp(join(tmpdir(), "lc-file-path-schema-"));
	tempDirs.push(d);
	return d;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function call(name: string, args: Record<string, unknown>): ToolCall {
	return { type: "toolCall", id: "tc-1", name, arguments: args };
}

describe("file-path schema aliases", () => {
	it("Read accepts file_path (canonical) through schema validation", () => {
		const tool = createReadTool(process.cwd());
		expect(validateToolArguments(tool, call("Read", { file_path: "/tmp/x.txt" }))).toEqual({
			file_path: "/tmp/x.txt",
		});
	});

	it("Read rejects a bare path alias at validation (it must flow through prepareArguments)", () => {
		const tool = createReadTool(process.cwd());
		expect(() => validateToolArguments(tool, call("Read", { path: "/tmp/x.txt" }))).toThrow(
			/Validation failed for tool "Read"/,
		);
	});

	it("Read prepareArguments coerces the path alias to file_path and then validates", () => {
		const tool = createReadTool(process.cwd());
		const prepared = tool.prepareArguments!({ path: "/tmp/x.txt" });
		expect(prepared).toEqual({ file_path: "/tmp/x.txt" });
		expect(validateToolArguments(tool, call("Read", prepared))).toEqual({ file_path: "/tmp/x.txt" });
	});

	it("Edit accepts flat file_path/old_string/new_string through schema validation", () => {
		const tool = createEditTool(process.cwd());
		expect(
			validateToolArguments(tool, call("Edit", { file_path: "/tmp/x.txt", old_string: "a", new_string: "b" })),
		).toEqual({ file_path: "/tmp/x.txt", old_string: "a", new_string: "b" });
	});

	it("Edit accepts replace_all through schema validation", () => {
		const tool = createEditTool(process.cwd());
		expect(
			validateToolArguments(
				tool,
				call("Edit", { file_path: "/tmp/x.txt", old_string: "a", new_string: "b", replace_all: true }),
			),
		).toEqual({ file_path: "/tmp/x.txt", old_string: "a", new_string: "b", replace_all: true });
	});

	it("Edit prepareArguments rejects multi-edit edits[] (the flat form is single-edit per call)", () => {
		const tool = createEditTool(process.cwd());
		expect(() =>
			tool.prepareArguments!({
				path: "/tmp/x.txt",
				edits: [
					{ oldText: "a", newText: "b" },
					{ oldText: "c", newText: "d" },
				],
			}),
		).toThrow(/Multi-edit .* no longer supported/);
	});

	it("Write accepts file_path (canonical) through schema validation", () => {
		const tool = createWriteTool(process.cwd());
		expect(validateToolArguments(tool, call("Write", { file_path: "/tmp/x.txt", content: "hi" }))).toEqual({
			file_path: "/tmp/x.txt",
			content: "hi",
		});
	});

	it("end-to-end: Read executes through the prepared path alias", async () => {
		const cwd = await makeDir();
		const f = join(cwd, "e.txt");
		await writeFile(f, "hello\n", "utf8");
		const tool = createReadTool(cwd);
		const validated = validateToolArguments(tool, call("Read", tool.prepareArguments!({ path: "e.txt" })));
		const result = await tool.execute("tc", validated);
		expect(result.content[0]).toMatchObject({ type: "text" });
		expect((result.content[0] as { text?: string }).text).toContain("hello");
	});

	it("end-to-end: Edit executes a flat call with replace_all", async () => {
		const cwd = await makeDir();
		const f = join(cwd, "r.txt");
		await writeFile(f, "foo bar foo\n", "utf8");
		const tool = createEditTool(cwd);
		const validated = validateToolArguments(
			tool,
			call("Edit", { file_path: "r.txt", old_string: "foo", new_string: "qux", replace_all: true }),
		);
		await tool.execute("tc", validated);
		expect(await readFile(f, "utf8")).toBe("qux bar qux\n");
	});

	it("Edit coerces mixed {path, old_string, new_string} to flat (path symmetric with Read/Write)", () => {
		const tool = createEditTool(process.cwd());
		const prepared = tool.prepareArguments!({ path: "f.go", old_string: "a", new_string: "b" });
		expect(prepared).toEqual({ file_path: "f.go", old_string: "a", new_string: "b" });
		expect(validateToolArguments(tool, call("Edit", prepared))).toEqual({
			file_path: "f.go",
			old_string: "a",
			new_string: "b",
		});
	});

	it("Edit coerces camelCase {file_path, oldString, newString} to flat", () => {
		const tool = createEditTool(process.cwd());
		expect(tool.prepareArguments!({ file_path: "f.go", oldString: "a", newString: "b" })).toEqual({
			file_path: "f.go",
			old_string: "a",
			new_string: "b",
		});
	});

	it("Edit coerces the filePath path alias to file_path", () => {
		const tool = createEditTool(process.cwd());
		expect(tool.prepareArguments!({ filePath: "f.go", old_string: "a", new_string: "b" })).toEqual({
			file_path: "f.go",
			old_string: "a",
			new_string: "b",
		});
	});

	it("Read coerces filePath and file aliases to file_path", () => {
		const tool = createReadTool(process.cwd());
		expect(tool.prepareArguments!({ filePath: "/tmp/x" })).toEqual({ file_path: "/tmp/x" });
		expect(validateToolArguments(tool, call("Read", tool.prepareArguments!({ file: "/tmp/y" })))).toEqual({
			file_path: "/tmp/y",
		});
	});

	it("Read prepare strips redundant path aliases when file_path is present", () => {
		const tool = createReadTool(process.cwd());
		expect(tool.prepareArguments!({ file_path: "/tmp/x", path: "/tmp/legacy", filePath: "/tmp/camel" })).toEqual({
			file_path: "/tmp/x",
		});
	});
});
