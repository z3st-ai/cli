# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately
through GitHub: open the repository's **Security** tab and choose
**Report a vulnerability**
([github.com/z3st-ai/cli/security/advisories/new](https://github.com/z3st-ai/cli/security/advisories/new)).

Include what an attacker can do, the steps to reproduce, and the Zest version,
operating system and shell.

## Scope

Zest runs commands, edits files and drives a browser on behalf of a model, so
these are in scope in particular:

- Any way for repository content, web pages, generated designs, model output or
  MCP server responses to cause an action the permission mode should have
  blocked or asked about.
- Escapes from the workspace boundary (symbolic links, path tricks, Windows
  device or stream paths).
- Credentials appearing in logs, session files, error messages or requests to
  the wrong host.
- Project configuration taking effect in a workspace the user has not trusted.

Running Zest in `unrestricted` mode, or approving an operation when asked, is
the user's decision and not a vulnerability.

## Supported versions

Zest has not had a release yet. Once it does, security fixes go to the latest
release.
