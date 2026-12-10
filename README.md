<div align="center">

# ClaudeGentic

**Talk to your Claude Code agents.**<br>
A voice-first orchestrator for macOS: one main agent, a lead per project, helpers on demand.

[![CI](https://github.com/MNKanout/ClaudeGentic/actions/workflows/ci.yml/badge.svg)](https://github.com/MNKanout/ClaudeGentic/actions/workflows/ci.yml)
![Platform: macOS on Apple Silicon](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Apple%20Silicon-555)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![Status: prototype](https://img.shields.io/badge/status-prototype-orange)

[![You talk to the main boss, which hands the work to a lead agent in each of your projects](docs/images/hero.jpg)](https://www.linkedin.com/feed/update/urn:li:ugcPost:7536166958065451009/)

[**▶ Watch the 40-second demo**](https://www.linkedin.com/feed/update/urn:li:ugcPost:7536166958065451009/)

</div>

> [!WARNING]
> **This is a prototype.** I built it for my own use, and I may not have the time to keep testing it or to fix all of its quirks. Please be advised: things may break, and updates may be slow or stop. You're welcome to use it as you like, fork it, or build on top of it.

## Why

Working on several projects with Claude Code means juggling several terminals. ClaudeGentic puts one agent in charge. You say what you need, out loud or typed, and it hands the work to the right project, keeps track of who is doing what, and tells you when something needs your decision.

"Fix the failing test in billing, and what is the website agent up to?" is one sentence, not two terminals.

## Features

- **Voice-first, and local.** Speech-to-text (Parakeet) and text-to-speech (Kokoro) run on your Mac with MLX, so your audio never leaves it and voice costs zero tokens. Talk over it at any time and it stops at once.
- **One boss, many projects.** A main agent hands work to one lead agent per project, and each lead can bring in its own helper sub-agents. When they finish, the boss reports back and asks for the decisions it needs.
- **See the whole team.** The Flow view shows the chain from you to every helper, with work moving down and results moving back up.
- **You stay in control.** Manual, Accept edits and Auto modes, per agent. Approve or deny a risky action with a click, or just by saying so. Only your own words or clicks can approve.
- **Locked to their folders.** Agents can only touch their own project, and their shell commands run in the macOS sandbox.
- **Your Claude Code plugins.** See every installed plugin with its skills, commands and tool servers, and turn it on for agents with one switch.
- **Local mode.** One switch runs everything on a model served by LM Studio instead of Claude.
- **A built-in code view.** Browse each project and see exactly what your agents changed: the full file, the changes only, or side by side.
- **No API key.** It runs on your Claude Pro or Max subscription, with its own login, and strips pay-as-you-go API keys from every session.

## A closer look

<table>
  <tr>
    <td width="50%"><img src="docs/images/local-voice.jpg" alt="Speech runs on the Mac: zero bytes of audio sent to the cloud, zero tokens spent on voice"></td>
    <td width="50%"><img src="docs/images/code-view.jpg" alt="The read-only code view showing a project's README"></td>
  </tr>
  <tr>
    <td><sub>Speech runs on your Mac: no audio leaves it, and no tokens are spent on it.</sub></td>
    <td><sub>The read-only code view shows what your agents changed.</sub></td>
  </tr>
</table>

## How it works

```mermaid
flowchart TB
  you(["🎙️ You"])
  subgraph mac["On your Mac, with MLX"]
    stt["Parakeet: speech-to-text"]
    tts["Kokoro: text-to-speech"]
  end
  boss["Main boss (orchestrator)"]
  you -- speech --> stt -- text --> boss
  boss -- reply --> tts -- voice --> you
  boss --> a["Lead: billing"] & b["Lead: website"] & c["Lead: api"]
  a --> ah["Helpers"]
  b --> bh["Helpers"]
  c --> ch["Helpers"]
```

The app is an Electron app in TypeScript and React. Every agent is a Claude Code session run through the Claude Agent SDK, locked to its project folder. The voice process is a Python Pipecat pipeline that runs Parakeet and Kokoro on the Mac's GPU, and the app starts it only while you use voice.

## Download

You need a Mac with Apple Silicon (macOS 13.5 or later), [Claude Code](https://docs.claude.com/en/docs/claude-code/overview) installed, and a Claude Pro or Max subscription.

1. Download `ClaudeGentic-<version>-arm64.dmg` from the [latest release](https://github.com/MNKanout/ClaudeGentic/releases/latest).
2. Open it and drag **ClaudeGentic** onto **Applications**.
3. Open the app. It isn't notarized by Apple yet, so macOS stops it the first time. Open **System Settings → Privacy & Security** and click **Open Anyway**.
4. Sign in when the app asks. It then offers to set up voice: about 4 GB, downloaded once.

## Quick start (from source)

You need a Mac with Apple Silicon, Node 24 and a Claude Pro or Max subscription. The first setup downloads about 3 GB of speech models, once.

1. Install [uv](https://docs.astral.sh/uv/), which runs the voice process:

   ```bash
   curl -LsSf https://astral.sh/uv/install.sh | sh
   ```

2. Get the code and install its packages:

   ```bash
   git clone https://github.com/MNKanout/ClaudeGentic.git
   cd ClaudeGentic
   npm install
   ```

3. Set up the voice process and download its speech models:

   ```bash
   cd voice && uv sync && uv run python models.py && cd ..
   ```

4. Start the app:

   ```bash
   npm start
   ```

5. Sign in with your Claude account when the app asks. The app keeps its own login, separate from your Claude Code one.
6. Click **+** next to **Projects** and pick a folder.
7. Type to the main boss, or click the waveform next to Send to talk to it (macOS asks for the microphone the first time). Try "start an agent in my-project to explain what it does".

## Documentation

The [full guide](docs/usage.md) explains everything in detail:

- [What you need](docs/usage.md#what-you-need) and the [first run](docs/usage.md#first-run)
- [Talking, approvals and permission modes](docs/usage.md#using-it)
- [Projects](docs/usage.md#projects), [chats](docs/usage.md#chats) and [plugins](docs/usage.md#plugins)
- [Local mode](docs/usage.md#local-mode) with LM Studio
- [The config file](docs/usage.md#the-config-file)

## Built with

[Electron](https://www.electronjs.org/) · [React](https://react.dev/) · [TypeScript](https://www.typescriptlang.org/) · [Vite](https://vite.dev/) · [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) · [Pipecat](https://www.pipecat.ai/) · [MLX](https://github.com/ml-explore/mlx) · [Parakeet](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) · [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M)

## Development

```bash
npm test                     # unit tests (Vitest)
npm run typecheck
npm run lint
npm run test:python          # voice process tests (pytest)
```

CI runs the lint, type check and unit tests on every push and pull request. The Python tests run locally only, because MLX needs the Mac's GPU.

`npm run smoke` sends one tiny Haiku query through your Claude plan. The end-to-end tests start the app with a fake microphone (a WAV file made with `say`) and drive it over the Chrome DevTools Protocol. `test:voice-e2e` and `test:permissions-e2e` also use your Claude plan, and run agents only in the throwaway folder `~/dev/vo-sandbox`:

```bash
npm run smoke                 # one tiny Haiku query: checks the login, not an API key
npm run test:barge-in         # talking over the app stops its speech in time; about a minute
npm run test:voice-e2e        # a full spoken run with the real orchestrator; about 2 minutes
npm run test:permissions-e2e  # spoken approvals and mode changes; about 2 minutes
npm run test:local-model-e2e  # the Claude | Local switch, against a stand-in LM Studio; about 2 minutes
```

`node scripts/local-model-probe.mjs` checks what Claude Code sends to a local model server: only the dummy token, never your login. Add `--url http://localhost:1234 --model <id>` to run it against LM Studio itself.

## License

MIT. See [LICENSE](LICENSE).
