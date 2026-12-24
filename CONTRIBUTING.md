# Contributing to Ling-Harness

This guide exists to save both sides time.

## Philosophy

First things first: **Ling-Harness's core is minimal**.

If your feature does not belong in the core, it should be an extension. PRs that bloat the core will likely be rejected.

Ling-Harness's core exists to be minimal and to be extensible so that it can be influenced and manipulated by extensions. Even hook points for extensions should be well considered and discussed to avoid adding unmaintainable bloat and complex interactions.

## The One Rule

**You must understand your code.** If you cannot explain what your changes do and how they interact with the rest of the system, your PR will be closed.

Using AI to write code is fine. Submitting AI-generated slop without understanding it is not.

If you use an agent, run it from the Ling-Harness root directory so it picks up `AGENTS.md` automatically. Your agent must follow the rules and guidelines in that file.

## Contributor License Agreement

Ling-Harness accepts contributions under Ant Group's unified Contributor License Agreement. The
agreement, and the phrase that signs it, are in [CLA.md](CLA.md).

You sign once, on your first pull request; the signature then covers your later contributions to
this repository. The CLA assistant comments on that first pull request with what to post, and a
pull request cannot be merged until it is signed. If you contribute on behalf of a company, sign
the [corporate CLA](corporate_cla/README.md) instead.

Signing certifies that you wrote the change, or otherwise have the right to submit it, and grants
Ant Group the rights needed to distribute your contribution under this project's license. You keep
the copyright to your contribution — the CLA is a license, not a copyright assignment.

## Quality Bar For Issues

Keep it short, concrete, and worth reading.

- Keep it concise. If it does not fit on one screen, it is too long.
- Write in your own voice (do not use an LLM to generate text; if you must, follow up with a clearly AI-labelled comment).
- State the bug or request clearly.
- Explain why it matters.
- If you want to implement the change yourself, say so.

Issues that are reproducible and clearly written are the ones that get actioned.

## Before Submitting a PR

Before submitting a PR:

```bash
npm run check
./test.sh
```

Both must pass. `./test.sh` runs offline: put [ripgrep](https://github.com/BurntSushi/ripgrep)
and [fd](https://github.com/sharkdp/fd) on `PATH` so the grep/find tools use them; without a
binary the corresponding tests skip.

Do not edit `CHANGELOG.md`. Changelog entries are added by maintainers.

If you are adding a new provider to `packages/ai`, see
[`.lingcode/skills/add-llm-provider.md`](.lingcode/skills/add-llm-provider.md) for the full checklist and test matrix.

## Tracker Etiquette

Issues and PRs are reviewed as maintainer time allows. Low-signal reports, duplicates, and
unactionable issues may be closed without discussion. Automated submissions and large volumes of
low-effort reports are not welcome and may result in a block. Human review is the final gate;
tooling helps group and summarise, but does not make decisions.

## Where can I learn about plans?

Larger changes are discussed in issues before implementation.
