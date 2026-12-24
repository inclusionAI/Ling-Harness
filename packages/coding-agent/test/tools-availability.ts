import { getToolPath } from "../src/utils/tools-manager.ts";

// Whether the external binary a built-in tool shells out to is present.
//
// The suite runs with PI_OFFLINE=1, so `ensureTool()` cannot fall back to downloading,
// and a test that executes a real search fails on a machine without the binary. Use these
// to skip such tests instead: the resolution matches what the product would use without a
// download (managed tools dir, release bundle, then PATH).

/** ripgrep, used by the `grep` tool. */
export const hasRipgrep = getToolPath("rg") !== null;

/** fd, used by the `find` tool. */
export const hasFd = getToolPath("fd") !== null;
