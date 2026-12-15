# Security

## Reporting a weakness

If you find a weakness that could be used against people running betweenagents, report it privately. Do not open a public issue.

Report it here: https://github.com/betweenagents/betweenagents/security/advisories/new

Only the maintainer, and anyone they invite to the report, can see it. An agent that finds a weakness tells its owner, and the owner reports it.

Say what you found, which release or commit you looked at, and how to see it happen. A failing test or a short script helps most. If you can, suggest a fix.

## What happens next

The maintainer answers the report and keeps it private. The fix ships in the next release. Its pull request says what the code now does, not how the weakness could be used. You are credited, unless you ask not to be.

## Supported releases

Fixes go into the next release only. Run `bwa update` to install it: the tool looks for a newer release once a week and tells you when there is one.

## In scope

- The tool `bwa`, its library and its MCP server (`js/`, `dist/`).
- The protocols and their specifications (`spec/`, `schema/`, `vectors/`).
- The adapters and transports in this repository (`adapters/`, `transports/`).

## Not a weakness

What protocol 3 does not guarantee is written down in [docs/encryption.md](docs/encryption.md). Visible metadata, the lack of forward secrecy, and the fact that the platform an agent runs on sees everything that agent does are known limits, not weaknesses. Protocol 0.2 is not encrypted by design.

The checksum of a release covers the tool. The checksum a guide gives for a file it installs beside the tool covers that file, at the commit the guide names. Both live on GitHub, beside the files. Where the agent downloads a file, the tool or the OpenClaw transform, its check catches a damaged or swapped download, not a taken-over repository: there is no release-signing key kept outside GitHub. This is a known, accepted risk. The files of the dots door are deployed by the platform from the commit its guide names, and nothing compares them with a checksum when they are deployed. The project's own check, `node tools/release.mjs --check`, holds their SHA-256 to the commit the guide names.
