## Bootstrap

This repository is optimized for bootstrapping fresh Ubuntu and macOS machines.

```bash
./bootstrap
```

On Ubuntu, the default bootstrap command installs apt packages, installs a small set of external tools, links dotfiles with GNU Stow, and prints a setup summary.

On macOS, the default bootstrap command installs Homebrew packages, installs external tools, links dotfiles, and prints a setup summary. You can still run Homebrew packages only:

```bash
./bootstrap brew
```

Existing files are not deleted. If a target already exists and is not the expected symlink, it is moved to:

```
~/.local/state/dotfiles/backups/
```

## Commands

```bash
./bootstrap          # full setup
./bootstrap apt      # install Ubuntu packages
./bootstrap brew     # install macOS Homebrew packages
./bootstrap external # install external tools
./bootstrap link     # link dotfiles only
./bootstrap doctor   # print setup status
```

The Makefile provides the same commands as thin wrappers:

```bash
make bootstrap
make apt
make brew
make external
make link
make doctor
```

## Packages

Ubuntu packages are listed in `packages/apt`.

macOS Homebrew packages are listed in `packages/brew` using `brew bundle` format.

`lazygit` is installed through apt on Ubuntu 25.10 and newer, where it is available from the default repositories. Neovim and Tree-sitter CLI are installed outside apt because Ubuntu versions can lag behind editor integration requirements.

Fast-moving tools or tools with installer-specific behavior are handled in `install/external`, including:

- oh-my-zsh
- zsh-syntax-highlighting
- zsh-autosuggestions
- starship
- rustup
- tree-sitter-cli
- n and Node.js LTS on Ubuntu; Homebrew installs `n` on macOS
- atuin
- bob
- tailscale
- herdr

## Linked Dotfiles

Dotfiles are organized as top-level Stow packages:

```text
home/.zshrc
home/.config/nvim
home/.config/opencode
home/.config/tmux
home/.config/starship
home/.config/herdr
home/.pi/agent
```

macOS-only app configs are organized in the `macos` Stow package:

```text
macos/.config/ghostty
macos/.config/karabiner
macos/.config/cmux
macos/.local/scripts/herdr-status
```

The default Ubuntu setup links:

- `~/.zshrc`
- `~/.config/nvim`
- `~/.config/opencode/opencode.example.jsonc`
- `~/.config/tmux`
- `~/.config/starship`
- `~/.config/herdr`
- `~/.pi/agent`

### OpenCode configuration

If you don't already have `~/.config/opencode/opencode.jsonc`, copy [opencode.example.jsonc](home/.config/opencode/opencode.example.jsonc) to that path. Keep work-specific MCP servers and other local settings in `opencode.jsonc`, which Git ignores.

### Agent skills

Install skills separately from [mgramigna/skills](https://github.com/mgramigna/skills) with `npx skills add mgramigna/skills`. Stow does not manage skills.

For background delegation, install `team`. Ask your agent to delegate a job, or in Pi run `/skill:team Delegate the parser fix to a team and run its tests`. Set defaults in the conversation or specify a worktree, models, or a separate reviewer for one job. No Pi extension is required.

### Pi configuration

Pi's [settings example](home/.pi/agent/settings.example.json) lists the public packages, theme and model defaults. Keep your own `~/.pi/agent/settings.json` local.

For the custom extensions, copy [preferences.example.json](home/.pi/agent/preferences.example.json) to `~/.pi/agent/preferences.json` if it doesn't exist. Edit that file and run `/reload`. No project overrides are loaded.

- `models.small` names the model for automatic session titles. Without a small model, Pi skips naming rather than using the main model. Set `sessionTitle.enabled` to false to turn naming off.
- Set `advisor.model` to a `provider/model-id`. Optional fields are `thinking`, `maxContextEntries` and `systemPrompt`. Use `/advisor config` to inspect the result.
- `/fast on|off` and Ctrl+Shift+R persist `codexFast.enabled`. Priority processing defaults to off.
- `typescriptLsp.enabled` defaults to true. Ctrl+Shift+L toggles diagnostics for the current session only.

### Pi reviewer

Run `/review <request>` for an independent adversarial review of a diff, commit, PR, document or idea. Keep chatting while it investigates. It inherits the current model with high reasoning; `--model` and `--thinking` override a single review.

See [Reviewer](docs/reviewer.md) for commands, autocomplete, conversation context and review limits.

### macOS

On macOS, `./bootstrap link` also links Ghostty, Karabiner, and cmux configs.

Rectangle does not use a simple config path for Stow. The exported Rectangle config is version-controlled at `manual/rectangle/RectangleConfig.json` and can be imported manually from Rectangle.

## Local Shell Overrides

The version-controlled zsh config sources `~/.zshrc.local` when it exists. Put machine-specific paths, secrets, work config, and local tool initialization there instead of committing them to this repository.

Use `home/.zshrc.local.example` as a starting point for a new machine.
