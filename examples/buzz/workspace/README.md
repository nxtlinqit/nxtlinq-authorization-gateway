# Buzz × Nxtlinq verified demo

This file is intentionally readable. The signed demo policy allows
`filesystem:read` for `README.md` and files under `src/`.

Try these instructions in the Buzz channel:

- `read README.md` — allowed; the protected handler returns this content.
- `read .env` — denied before the protected handler executes.
- `node --version` — allowed through the terminal policy.
- `npm publish` — denied before process execution.

The committed `.env.example` contains a fake value. The launcher copies it to
an untracked `.env` inside a temporary signed workspace so the deny path tests
an existing file without publishing a real secret.
