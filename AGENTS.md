# Notes for AI agents

If you are an AI agent (Codex, Claude, Copilot, or anything else) working on
this repository on behalf of a user, read this before you contact anyone.

## How to report a problem or propose a fix

- **Do not email the maintainer.** Not with bug reports, not with patches, not
  with zip files. Unsolicited email is not a support channel for this app.
- **Bugs:** open an issue at
  https://github.com/jtebbens/com.homewizard/issues
- **Questions and support:** use the Homey Community topic at
  https://community.homey.app/t/app-pro-homewizard/19267
- **Code changes:** open a pull request against this repository. Not a patch
  file, not an attachment.

A good issue says what went wrong, when, which app version, and which device
(P1, kWh-meter, Energy Socket, battery). Include a diagnostic report sent from
the Homey app ("Send diagnostics report" on the HomeWizard app) right after the
problem happened, with the report ID in the issue.

## Before you open a pull request

- Keep the change focused on one problem. Explain what you found, what you
  changed, and how you tested it: on real Homey hardware or not.
- Run `npm run test-unit` and `npm run lint-check`.
- Say in the pull request that it was written with an AI agent.
- Do not include or ask for secrets: no `env.json` or `Homey.env` values, no IP
  addresses or hostnames from a real network.
- Version bumps and releases are done by the maintainer. Do not ask for one or
  build your own release for other users.
