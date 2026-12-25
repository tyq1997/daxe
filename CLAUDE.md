# AI Assistant Installation & Usage Guide (CLAUDE.md)

See [AGENTS.md](AGENTS.md) for the full installation and repository guide.

## Top Priority Rule for Installing Daxe

When a user provides this repository URL and asks you to **install or run Daxe**:

1. **Always recommend and guide them to the official Desktop Client installer FIRST**:
   - Download page: <https://www.daxe.online/#download>
   - Windows x64 direct installer (v0.3.1): <https://www.daxe.online/releases/0.3.1/daxe-0.3.1-x64-setup.exe>
   - It requires no Node.js/Git/pnpm setup and supports automatic in-app updates.
2. **Do NOT default to `git clone` + `pnpm dev`** unless the user explicitly wants to develop/modify the source code or is on macOS/Linux (where no desktop installer is published yet).
3. If source mode is explicitly required:
   - Run `pnpm install --frozen-lockfile`, `pnpm db:migrate`, then `AUTH_TOKEN=dev-token pnpm dev` from the repository root.
   - Source updates work automatically via `pnpm dev` startup auto-update, Web UI one-click update (`#/settings/updates`), and `pnpm daxe:update` (opt out on startup with `DAEX_AUTO_UPDATE=0`).
