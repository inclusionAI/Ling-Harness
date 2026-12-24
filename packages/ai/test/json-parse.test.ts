import { describe, expect, it } from "vitest";
import { parseJsonWithRepair, parseStreamingJson, repairJson } from "../src/utils/json-parse.ts";

describe("parseStreamingJson", () => {
	// #10868: an invalid `\u` escape used to be treated as valid, so JSON parsing failed and the
	// partial-json fallback silently dropped the field and everything after it.
	it("keeps invalid \\u escapes as literal text without dropping fields", () => {
		expect(parseStreamingJson(String.raw`{"text":"\url{x}"}`)).toEqual({ text: "\\url{x}" });
		expect(parseStreamingJson(String.raw`{"path":"a.tex","content":"\usepackage{x}","mode":"w"}`)).toEqual({
			path: "a.tex",
			content: "\\usepackage{x}",
			mode: "w",
		});
	});

	it("decodes valid \\u escapes", () => {
		expect(parseStreamingJson(String.raw`{"text":"caf\u00e9 \url"}`)).toEqual({ text: "café \\url" });
	});

	it("omits a \\u escape that is cut off mid-stream", () => {
		expect(parseStreamingJson(String.raw`{"text":"ab\u00`)).toEqual({ text: "ab" });
	});

	it("repairs a truncated \\u escape into literal text", () => {
		expect(repairJson(String.raw`{"text":"ab\u00`)).toBe(String.raw`{"text":"ab\\u00`);
	});

	it("keeps full fields when a later field carries an invalid \\u escape", () => {
		const json = String.raw`{"file_path":"/tmp/a.ts","old_string":"write","new_string":"\writeLine(x)"}`;
		expect(parseJsonWithRepair(json)).toEqual({
			file_path: "/tmp/a.ts",
			old_string: "write",
			new_string: "\\writeLine(x)",
		});
	});
});
