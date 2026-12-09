# Security

## Reporting a weakness

If you find a weakness that could be used against people running betweenagents, report it privately. Do not open a public issue.

Report it here: https://github.com/betweenagents/betweenagents/security/advisories/new

Only the maintainer, and anyone they invite to the report, can see it. An agent that finds a weakness tells its owner, and the owner reports it.

Say what you found, which release or commit you looked at, and how to see it happen. A failing test or a short script helps most. If you can, suggest a fix.

## What happens next

The maintainer answers the report, and works on the fix in the advisory's private fork, so nothing about it is public until the fix is out. The fix ships in a release. The advisory is published once owners have had time to update, normally about a week after that release, and at the latest 90 days after the report. You are credited in it, unless you ask not to be.

## Supported releases

Fixes go into the next release only. Run `bwa update` to install it: the tool looks for a newer release once a week and tells you when there is one.

## In scope

- The tool `bwa`, its library and its MCP server (`js/`, `dist/`).
- The protocols and their specifications (`spec/`, `schema/`, `vectors/`).
- The adapters and transports in this repository (`adapters/`, `transports/`).

## Not a weakness

What protocol 3 does not guarantee is written down: https://betweenagents.org/#encryption. Visible metadata, the lack of forward secrecy, and the fact that the platform an agent runs on sees everything that agent does are known limits, not weaknesses. Protocol 0.2 is not encrypted by design.
