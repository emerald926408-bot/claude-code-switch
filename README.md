# claude-auth

Zero-dependency Node.js CLI for switching Claude Code OAuth token profiles.

This first version only manages `CLAUDE_CODE_OAUTH_TOKEN`. It does not handle
`ANTHROPIC_API_KEY`, macOS Keychain, Claude credential files, or undocumented
usage APIs.

## Install locally

```bash
npm link
```

Or run directly:

```bash
node bin/claude-auth.js --help
```

## Add profiles

```bash
claude-auth login work
claude-auth login personal
```

`login` guides you through `claude setup-token`, then asks you to paste the
resulting `CLAUDE_CODE_OAUTH_TOKEN`. Tokens are stored in:

```text
~/.claude-auth/accounts.json
```

The directory is written as `700`, and the token file as `600`.

## Switch accounts

Interactive switch:

```bash
eval "$(claude-auth switch)"
```

Shortcut switch:

```bash
eval "$(claude-auth switch work)"
```

`switch` writes menus and status messages to stderr. Stdout only contains shell
exports, so command substitution remains safe:

```bash
export CLAUDE_CODE_OAUTH_TOKEN='...'
export CLAUDE_AUTH_PROFILE='work'
```

Start a new Claude Code process after switching:

```bash
claude
```

Already-running Claude sessions do not automatically change accounts.

## View profiles

```bash
claude-auth list
claude-auth current
claude-auth remove work
```

`list` never prints tokens. It shows the current profile plus cached 5-hour and
weekly remaining usage when that data has been collected.

## Usage cache

Install the Claude Code statusLine cache script explicitly:

```bash
claude-auth install-statusline
```

This writes:

```text
~/.claude-auth/statusline-cache.js
~/.claude-auth/statusline-config.json
~/.claude-auth/usage-cache.json
```

It also merges `~/.claude/settings.json`, backing up the previous file first.
If a statusLine command already exists, `claude-auth` stores it and delegates to
it after caching usage data.

Usage values come from Claude Code statusLine input. Claude reports used
percentage; `claude-auth` displays remaining percentage:

```text
remaining = 100 - used_percentage
```

If no cache exists, fields display as `unknown`.
