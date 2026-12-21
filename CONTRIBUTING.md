# Contributing

## Development

Requirements: Node.js 22 and pnpm.

```bash
pnpm install
cp .env.example .env
pnpm dev
```

## Checks

```bash
pnpm typecheck
pnpm test
pnpm build
```

## Guidelines

- Keep secrets out of git, fixtures, docs, and screenshots.
- Use synthetic ids in tests (`oc_test…`, `ou_test…`).
- Follow the module layout in `ARCHITECTURE.md`.
- Prefer small, reviewable pull requests.
