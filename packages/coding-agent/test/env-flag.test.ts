import { afterEach, describe, expect, it } from "vitest";
import { envFlagEnabled, isTruthyEnvFlag } from "../src/utils/env-flag.ts";

const FLAG = "LINGCODE_TEST_ENV_FLAG";
const original = process.env[FLAG];

afterEach(() => {
	if (original === undefined) delete process.env[FLAG];
	else process.env[FLAG] = original;
});

describe("isTruthyEnvFlag", () => {
	it("accepts every on word, case-insensitively and trimmed", () => {
		for (const value of ["1", "true", "TRUE", "on", "ON", "yes", "Yes", " on ", " yes\t"]) {
			expect(isTruthyEnvFlag(value)).toBe(true);
		}
	});

	it("rejects off words, unknown values, empty values, and no value", () => {
		for (const value of ["0", "false", "off", "no", "maybe", "", "   ", undefined]) {
			expect(isTruthyEnvFlag(value)).toBe(false);
		}
	});
});

describe("envFlagEnabled", () => {
	it("maps both word lists to booleans", () => {
		for (const value of ["1", "true", "on", "yes", " On "]) {
			process.env[FLAG] = value;
			expect(envFlagEnabled(FLAG)).toBe(true);
			expect(envFlagEnabled(FLAG, false)).toBe(true);
		}
		for (const value of ["0", "false", "off", "no", " NO "]) {
			process.env[FLAG] = value;
			expect(envFlagEnabled(FLAG)).toBe(false);
			expect(envFlagEnabled(FLAG, true)).toBe(false);
		}
	});

	it("falls back for unset and unknown values", () => {
		delete process.env[FLAG];
		expect(envFlagEnabled(FLAG)).toBe(true);
		expect(envFlagEnabled(FLAG, false)).toBe(false);

		process.env[FLAG] = "maybe";
		expect(envFlagEnabled(FLAG)).toBe(true);
		expect(envFlagEnabled(FLAG, false)).toBe(false);
	});
});
