# Voice Orchestrator

Personal Mac app for talking to an orchestrator that manages Claude Code agents across projects. Personal use only.

## Requirements

- macOS on Apple Silicon, Node 24
- Claude Code signed in with your Claude Max plan, in a terminal:

  ```bash
  claude auth login
  ```

  The app uses this login through the Claude Agent SDK. It never asks for, stores or forwards credentials. `ANTHROPIC_API_KEY` and similar variables are stripped so usage can never fall through to paid API billing.

## Run

```bash
npm install
npm start
```

Type into the Conversation box, for example "start an agent in billing to fix the failing test" or "what happened in billing?". Projects are the folders in `~/dev`. Each agent gets a card on the left showing its status and recent activity. Until approvals arrive, agents can only do what Claude Code allows without asking (such as reading files); anything else is refused and shown on the card.

## Check the Claude login

Sends one tiny Haiku query through the Agent SDK and confirms it used your subscription login, not an API key:

```bash
npm run smoke
```

## Checks

```bash
npm test
npm run typecheck
npm run lint
```
