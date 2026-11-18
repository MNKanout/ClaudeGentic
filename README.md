# Voice Orchestrator

Personal Mac app for talking to an orchestrator that manages Claude Code agents across projects. Personal use only.

## Requirements

- macOS on Apple Silicon, Node 24
- [uv](https://docs.astral.sh/uv/) for the local voice process (it installs Python 3.12 itself)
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

## Voice

The app starts a local Python voice process (`voice/`, Pipecat with Whisper and Kokoro) and talks to it over WebRTC on 127.0.0.1. Nothing leaves the Mac. Set it up once, which downloads the two speech models (about 2 GB) from Hugging Face:

```bash
cd voice && uv sync && uv run python models.py
```

Talk to the orchestrator as you would type to it: what you say is transcribed locally (Whisper), sent to the orchestrator, and its reply is spoken sentence by sentence (Kokoro). Talk over a reply and it stops at once; a reply still being written is cancelled. Spoken turns show as "You (spoken)" in the conversation. The Mute button on the dashboard stops the microphone.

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
npm run test:python
npm run test:barge-in   # starts the app with a fake microphone; about a minute
npm run test:voice-e2e  # full spoken run with the real orchestrator (uses your Max plan); about 2 minutes
```
