import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

const oauthCredential = {
	type: "oauth" as const,
	refresh: "refresh-token",
	access: "access-token",
	expires: Date.now() + 3_600_000,
};

function radiusWarnings(warn: { mock: { calls: unknown[][] } }): string[] {
	return warn.mock.calls
		.map((call) => String(call[0]))
		.filter((line) => line.includes("radius") && line.includes("no longer usable"));
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("stored radius credentials", () => {
	it("warns once when a stored OAuth credential no longer authenticates", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const credentials = AuthStorage.inMemory({ radius: oauthCredential });

		const runtime = await ModelRuntime.create({ credentials, modelsPath: null, allowModelNetwork: false });
		await runtime.refresh({ allowNetwork: false });

		expect(radiusWarnings(warn)).toHaveLength(1);
		expect(runtime.hasConfiguredAuth("radius")).toBe(false);
	});

	it("says nothing when no radius credential is stored", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		await ModelRuntime.create({ credentials: AuthStorage.inMemory(), modelsPath: null, allowModelNetwork: false });

		expect(radiusWarnings(warn)).toHaveLength(0);
	});

	it("says nothing about OAuth credentials for other providers", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const credentials = AuthStorage.inMemory({ "some-other-provider": oauthCredential });

		await ModelRuntime.create({ credentials, modelsPath: null, allowModelNetwork: false });

		expect(radiusWarnings(warn)).toHaveLength(0);
	});
});
