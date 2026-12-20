# Inline aggregate checking

Inline `model.aggregate([...])` calls are checked with the TypeScript 7.1 API:

- `typescript/sync` for project and CLI checking
- `typescript/async` plus `API.fromLSPConnection` for editor sessions
- `typescript/ast` and `typescript/ast/is` for walking `.ts` files

The checker finds `*.aggregate(...)` calls whose receiver has `__doc`, converts
that document type into a walker schema, evaluates literal or `const` pipelines,
and runs `checkPipeline`. `$lookup` targets come from other model types in the
same program.

## CLI

```bash
npx strict-mongo-check --project tsconfig.json
```

## Editor

TypeScript 7.1 exposes the running language server through
`TypeScriptSDK.initializeAPIConnection()`. The VS Code extension in
`plugin/vscode` opens that pipe with `typescript/async`, reads the current
language-server snapshot (including unsaved edits), and publishes diagnostics,
hover text, and completions.

Load the unpacked extension from `plugin/vscode` after `pnpm run build`.

## API

```ts
import { checkProject } from 'strict-mongo/check';
import { createLanguageServerSession } from 'strict-mongo/check-session';

const result = await checkProject({ tsconfigPath: './tsconfig.json' });

const session = await createLanguageServerSession({ pipe });
const file = await session.check(fileName);
```

`tsc` types the common inline subset through `ApplyPipeline`. This checker adds
walker-depth diagnostics for `$cond`, `$map`, `$facet`, and `$lookup` result
shapes, so those pipelines can stay in `.ts` files.
