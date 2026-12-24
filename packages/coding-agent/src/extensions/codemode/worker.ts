/**
 * Worker entry for the codemode sandbox in bundled builds. The Bun binary build compiles this file
 * as a separate entrypoint because the pi-codemode worker file is not on disk there;
 * `getCodemodeWorkerSpecifier()` in config.ts resolves it.
 */
import "@earendil-works/pi-codemode/worker";
