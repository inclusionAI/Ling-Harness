# Development

See [AGENTS.md](../../../AGENTS.md) for additional guidelines.

## Setup

Requires Node.js 22.19 or newer and [ripgrep](https://github.com/BurntSushi/ripgrep) on `PATH`
(the test suite runs offline and cannot download ripgrep on demand, so the grep tests skip
without it).

```bash
git clone https://github.com/inclusionAI/ling-harness
cd ling-harness
npm install --ignore-scripts
npm run build
```

`packages/ai/src/providers/data/` holds the generated model catalog and is committed, so a
checkout builds without network access and without a generation step. Regenerating it
(`npm run generate-models`) fetches from models.dev and the providers that publish their own
lists; treat its output like any other change and review the diff.

Run from source:

```bash
/path/to/lingcode/lingcode-test.sh
```

The script can be run from any directory. Ling-Harness keeps the caller's current working directory.

## Forking / Rebranding

Configure via `package.json`:

```json
{
  "piConfig": {
    "name": "lingcode",
    "configDir": ".lingcode"
  }
}
```

Change `name`, `configDir`, and `bin` field for your fork. Affects CLI banner, config paths, and environment variable names.

## Path Resolution

Three execution modes: npm install, standalone binary, tsx from source.

**Always use `src/config.ts`** for package assets:

```typescript
import { getPackageDir, getThemeDir } from "./config.js";
```

Never use `__dirname` directly for package assets.

## Debug Command

`/debug` (hidden) writes to `~/.lingcode/agent/lingcode-debug.log`:
- Rendered TUI lines with ANSI codes
- Last messages sent to the LLM

## Testing

```bash
./test.sh                         # Run non-LLM tests (no API keys needed)
npm test                          # Run all tests
npm test -- test/specific.test.ts # Run specific test
```

## Project Structure

```
packages/
  ai/           # LLM provider abstraction
  agent/        # Agent loop and message types  
  tui/          # Terminal UI components
  coding-agent/ # CLI and interactive mode
```
