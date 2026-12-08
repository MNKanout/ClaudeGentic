# ClaudeGentic

A Mac app for talking to an orchestrator that starts and checks Claude Code agents in your projects. You speak, it answers out loud, and you can talk over it at any time: it stops at once. Speech runs locally on the Mac; only Claude runs in the cloud, through your Claude Max login. Open source under the MIT license.

> [!WARNING]
> **This is a prototype.** I built it for my own use, and I may not have the time to keep testing it or to fix all of its quirks. Please be advised: things may break, and updates may be slow or stop. You're welcome to use it as you like, fork it, or build on top of it.

## Quick start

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

The sections below explain each step, Local mode, plugins and every setting.

## What you need

- A Mac with Apple Silicon (built on a MacBook Air M4, 16 GB) and Node 24.
- [uv](https://docs.astral.sh/uv/), the Python package manager. It runs the voice process and installs Python 3.12 for it. Install it once:

  ```bash
  curl -LsSf https://astral.sh/uv/install.sh | sh
  ```

  The app looks for it in `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` and your `PATH`.

- **Claude Code** with a Claude Pro or Max subscription. On first start, the app asks you to sign in with its own login inside `~/.claudegentic/claude`, so your global `~/.claude` login is never touched. Claude agents still follow your own setup in `~/.claude`: the deny and ask rules in `~/.claude/settings.json` apply to them, and your global `~/.claude/CLAUDE.md` is linked into the app's Claude folder so they read it. Hooks in `~/.claude` are not run, since a hook could act outside an agent's folder. All paid API key and cloud backend environment variables (`ANTHROPIC_*`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENAI_*`, `AWS_BEARER_TOKEN_BEDROCK`) are stripped from every session, so usage never bills a pay-as-you-go API key.

## First run

Install the app's packages, then set up the voice process and download its speech models (Parakeet TDT 0.6b v3 for MLX, about 2.5 GB, and Kokoro-82M for MLX, about 0.34 GB) from Hugging Face. `uv run python models.py whisper` downloads the earlier Whisper large-v3-turbo model (about 1.6 GB) instead. This takes a few minutes, once:

```bash
npm install
cd voice && uv sync && uv run python models.py && cd ..
```

After updating the app, the next voice start installs the new Python packages (it needs the network once).

Then start the app:

```bash
npm start
```

The app opens with voice off: the microphone isn't touched and the voice process isn't running. As in Claude, two icons sit next to Send in the chat box. The **mic** is dictation: speak, and your words land in the box for you to edit and send; the app says nothing. The **waveform** is voice mode: a spoken conversation. In voice mode the mic becomes a mute switch: click it to mute the microphone without ending voice mode (the mic shows crossed out, in red), and again to unmute. Voice mode always starts unmuted. While the microphone is recording, the chat box shows a pulsing red dot and a live waveform that moves with your voice, so you can see it's listening (the sound is only measured in the window, never stored). Either one starts the voice process (macOS asks for microphone access the first time: click Allow; `uv run` in `voice/`, about 10 seconds). Turning it off again stops the voice process: the microphone is released (the macOS mic indicator goes away), nothing is spoken, and its memory (about 2 GB) is freed. Typing works either way. Quitting stops it too, so no Python process is left behind. If the voice process crashes, the app starts it again up to three times, then shows the error on the dashboard. If the models are missing, the dashboard says how to download them.

## Using it

- **Talk or type.** Say what you want, for example "start an agent in billing to fix the failing test" or "what is billing doing?". With nothing picked in the sidebar you're at **Home**, talking to the orchestrator, which follows your global `~/.claude/CLAUDE.md` and starts agents in your projects. For a task across several projects ("check disk space in all of them") it starts one agent per project, within the agent limit. Pick a project in the sidebar to talk to it directly: your words go to its latest running agent, or start a new one there. Each project folds open to show its agents; pick one to talk to just that agent.
- **Talk over it.** Speak while the app is talking and its speech stops at once; a reply still being written is cancelled. What the microphone picks up of the app's own voice (laptop speakers), and the "Thank you." that speech-to-text writes for a short sound with no words in it, isn't taken as something you said, though it can still stop the app's speech. The voice log notes each one it ignored. Turning voice mode off stops listening and speaking altogether.
- **Talk to a project or one agent directly.** Pick a project, or one of its agents, in the sidebar (or click an agent's card in the Agents view). It's a conversation with that agent: what you say or type goes straight to it, as your own words, and in voice mode its answer is read to you. A short answer is read as it is; a long one is summarized in a few sentences (a quick call to the fast model on the app's own login), then you hear "Do you want more details?". Say yes ("sure", "tell me more") and the whole answer is read in parts, asking "Want more?" after each; say no and it stops; anything else goes to the agent. When the summary ends with the agent's own question, there's no offer, so your answer goes to the agent. Code isn't read aloud, and it never sends you to the screen. Nothing is relayed in between. Pick Home (or the × in the chat header) to talk to the orchestrator again.
- **Announcements.** The app says when another agent is done, and when an agent stopped with an error. It never starts these while you are talking: it waits until you finish. Anything it reads out, an agent's answer included, goes through the same check, so its own voice coming back through the microphone can't approve anything.
- **Approvals.** In Manual mode an agent asks before anything risky. The request shows on its card and in the transcript ("billing wants to run npm."), and the window plays a soft bell, with voice on or off; it isn't read out, so a lead whose helpers ask many things in a row doesn't keep you listening (one bell every few seconds at most). Click Allow or Deny on the card, or say "allow billing" or "deny billing": the app reads that request out ("billing wants to run npm. Answer yes or no for billing."), then say yes or no, or the same words again. Typed, "allow billing" and "deny billing" answer at once. Only your own words or clicks can approve, and a bare yes only answers a request the app just read out. A reply the app may have heard while it was talking (its own voice coming back) can't approve anything; it asks again instead. A request that stops waiting (answered, or its agent stopped) isn't read out late if the voice process still holds it.
- **Permission modes.** Manual (asks first), Accept edits (may change files in its project), and Auto (Claude's safety classifier decides). Set the global mode in Settings, or one agent's mode on its card or by voice: "switch billing to accept edits", "set everything to manual". Bypass (never asks) can only be set by clicking an agent's card and confirming, or for a project in the config file. Never by voice and never globally. Switching an agent to a looser mode while it waits for you drops its waiting requests ("not run yet", never a no), and it tries them again under the new mode, which decides or asks again; the app never allows them itself. A stricter mode leaves them waiting.
- **Settings.** The Settings button at the top opens the panel. "Agents at once" (1 to 12, 4 by default) caps how many agents run at the same time, because each one is its own Claude Code process. At the limit, the agent that finished the longest ago is closed to make room (its card keeps the last result); if every agent is still working, the new one is refused and the orchestrator says so. The global mode, plus the orchestrator and default agent model and thinking effort, are set here too. Each setting is saved to the config file.
- **Leads, helpers and modes.** A lead's helpers always work in its mode: switch the lead, even while its helpers are working, and they switch with it. "Default mode for new agents" in Settings is the mode new leads (and so their helpers) start in, unless their project has its own. A mode set on a lead's card or by voice is for that lead: Start again on its card keeps it, and the next lead starts in the default. Tell the app a lead's mode in a short turn of its own, at Home or while talking to a lead, with its name, project or chat: "switch Atlas to auto", "can you put billing in manual mode", "use accept edits for Atlas", "set the jobagento chat to auto please". Speech-to-text spellings such as "odo" or "otto" count as Auto. The app reads these itself; if the orchestrator gets the request instead, it tells you the words to say. A helper defined in a project's own `.claude/agents` files can set a looser mode of its own (Accept edits or Auto); its calls are then decided under the lead's mode instead: under Manual it asks you, under Accept edits it may change files in the folder (not hidden ones such as `.git` or `.claude`) and asks about the rest.
- **Model and thinking effort.** Pick the model and thinking effort for the orchestrator and default agents in Settings, switch the active orchestrator or targeted agent live from the bar above the chat input, or override an individual agent's model and thinking effort on its card. You can also ask at Home: "start an agent in billing on Opus with high effort". The orchestrator says what the agent runs on, for example if a model doesn't have that effort level. Supported models and effort levels come directly from the Claude SDK.
- **Projects.** Use + next to Projects in the sidebar to add a folder, from anywhere on your Mac. Only folders you add are projects. Agents work in one project folder and are locked in: in every mode, Bypass included, their file tools can't read or change anything outside their own folder, and their shell commands run in the macOS sandbox, which can't read your home folder (or other disks) outside it or write anywhere outside it. System folders such as `/usr` stay readable so programs run, and so do `~/.gitconfig`, `~/.config/git` and the folders where tools are installed for you (`~/.local/bin`, `~/.nvm`, `~/.cargo/bin` and the like). A command that names a path outside is refused without asking: no answer can take an agent out of its folder. Agents start no tool servers (MCP) from files, whether a project's `.mcp.json`, your Claude settings or plugins: a tool server is its own program and would run outside the sandbox, and `.mcp.json` is a file an agent could write for the next agent in that folder. The only ones they start are those of plugins you allowed in the Plugins view. Other commands are asked about as usual, and even if you allow one, the sandbox still keeps it inside. One cost: tools that keep a cache in your home folder fail inside an agent for now, for example `npm install` (`~/.npm`) and `uv run` (`~/.cache/uv`). The home folder itself, a folder that holds it, `~/.claudegentic`, `~/.claude` and `~/.gemini` can't be added. Removing a project (× on its row) stops its agents; the folder itself is not touched.
- **Chats.** Work that isn't about a project, such as a plugin like JobAgento, goes in a chat. Use + next to Chats in the sidebar and pick a plugin you turned on for agents, or a chat without a plugin; or ask the orchestrator ("find me new jobs with JobAgento"). The app makes each chat's folder in `~/.claude/claudegentic` (`jobagento`, or `chat`, `chat-2`…), and its agents are locked in it exactly like in a project. A plugin has one chat, used again each time. Only the app makes these folders, and checks before every agent start that the folder is still a plain folder right there; you still can't add a project in or around `~/.claude`. Removing a chat keeps its folder and files.
- **Who works for whom.** Three levels: you talk to the main boss (the orchestrator at Home); it gives each project or chat's work to that project's one lead (a mini boss), starting it if needed; and the lead hands parts to its own helpers (Claude Code's sub agents), which work in the same folder and give their full results back to it. When a lead finishes, and you aren't talking to it directly, its report (findings, the decisions it needs, next steps) goes up to the main boss, which tells you at your next pause, without cutting you off, and asks for the decisions. Your answer goes back down the same way. A lead you're talking to directly answers you itself. A report is only ever read to you: while the main boss answers one, it can't start or message any agent. A lead whose helpers are still working reports once they're done.
- **Flow.** The Agents view shows the chain as a Flow (or as cards, with the switch at the top): you, the main boss, each lead and its helpers. Links light up with dots moving down as work is handed down and up as results come back, and agents at work glow. Click a lead or helper to talk to that lead, or the main boss to go Home.
- **Projects and Agents views.** The switch at the top picks what the middle shows. **Agents**: a card for every agent (or the picked project's), each with its own little robot that shows whether it's working, waiting for you, done or stopped, and its own made-up name that goes with its robot (the one with a propeller might be Whirly, the one with a leaf Sprout). No two agents share a name, an agent keeps its name when started again, and you can ask the orchestrator about an agent by name ("what is Whirly doing?"). Spoken approvals and announcements still use the project's name. **Projects**: at Home, a tile per project; with a project picked, its code, like VS Code. On the left, what changed since the last commit (M modified, A added, D deleted) and the project's files; pick a file to see it. A changed file can be shown three ways: **Full file** (the whole file, changes marked), **Changes only** (the changed parts with a few lines around them) or **Side by side** (old and new). The view only reads: nothing here can change a file. It refreshes when the project's agents finish, or with the refresh button. A folder that isn't a git project shows its files, without changes.
- **Folding panels.** The buttons at both ends of the top bar fold the sidebar and the chat away, so the middle gets the whole window (Cmd+B and Cmd+Alt+B, as in VS Code). The Plugins list and the code view's file tree fold to a thin strip with the button at their top. The app remembers what you folded.
- **Plugins.** The Plugins entry in the sidebar shows what's installed in your Claude Code, like VS Code's Extensions: your plugins (whether they're on in Claude Code, and what each adds: skills, commands, agents, hooks and tool servers, marked when one can drive a browser), the tool servers you added outside plugins, and Claude Code's built-in tools with what they can reach here. No key or token is ever shown, only whether a server uses one. Each plugin's page has a switch, **Agents in this app**: turning it on asks again in the Mac's own dialog, which says what the plugin runs outside the folder lock (its programs and hook scripts, that its hooks can approve some of its tool calls, and that a setup step may download things the first time). Agents you start afterwards load its skills, commands, agents, hooks and tool servers, and may read (never write) its own folder and its data folder; everything else outside their project stays locked. An update to the plugin turns it off until you allow it again. An allowed plugin's online servers (JobAgento's own, say) have a **Sign in** button: it opens the server's sign-in page in your browser and comes back to the app, which keeps the login encrypted with your Mac's keychain in `~/.claudegentic`, where agents can't read it. Agents reach those servers through the app, which adds the login (and refreshes it when it runs out), so the token never reaches an agent, a command line or the window. The page shows whether each one answers (connected, with how many tools, or not signed in). Agents never start a sign-in themselves: without one, they see a tool that tells them to ask you to sign in from Plugins.
- **Appearance.** In Settings, pick the theme (System follows your Mac's light or dark mode; Light; Dark: neon violet and teal) and the UI size (90%, 100%, 110% or 125%, code view included). Both are saved in the config file (`theme`, `uiScale`). Cmd + and Cmd − still zoom until the app restarts.
- **Speech recognition.** In Settings, pick Parakeet (default, much faster) or Whisper (the earlier model). Switching restarts voice; a model downloads the first time it is used. Saved as `speechToText`.
- **Account.** At the top of Settings, you can see your Claude plan, or sign out.
- **The transcript** on the right shows what you said (marked "spoken") or typed, the orchestrator's replies, and the app's own lines (approvals, confirmations, announcements). Errors are red.

## The config file

`~/.claudegentic/config.json` is created with the defaults on first start, and read at startup: restart the app after changing it by hand. The Settings panel saves its own changes to it (`maxAgents`, `theme`, `uiScale`, `speechToText`, `projects`, the models, and `defaultPermissionMode` whenever the global mode changes), so leave it alone while the app is running. If it is invalid, the app uses the defaults and shows the problem on the dashboard. Agents are not allowed to touch this folder.

The app used to be called Voice Orchestrator. On its first start under the new name it moves `~/.voice-orchestrator` to `~/.claudegentic`, `~/.claude/voice-orchestrator` to `~/.claude/claudegentic` and its window data (`~/Library/Application Support/Voice Orchestrator`) to `ClaudeGentic`, and points the chats at their new folders. A folder moves only when the new one doesn't exist yet; nothing is merged or deleted. Plugin sign-ins (and possibly the Claude login) have to be done again, since the Mac's keychain keeps them under the app's name.

```json
{
  "orchestratorModel": "haiku",
  "defaultPermissionMode": "manual",
  "maxAgents": 4,
  "theme": "system",
  "uiScale": 1,
  "projects": [
    { "path": "/Users/me/dev/billing", "permissionMode": "acceptEdits" },
    { "path": "/Users/me/work/website" }
  ],
  "kokoroVoice": "af_heart",
  "speechToText": "parakeet",
  "whisperModel": "mlx-community/whisper-large-v3-turbo"
}
```

- `orchestratorModel`: the model the Claude orchestrator uses, such as `haiku` or `sonnet`.
- `orchestratorEffort`: optional thinking effort (`low`, `medium`, `high`, `xhigh`, `max`) for the Claude orchestrator.
- `agentModel`: optional default model for newly started Claude agents (Claude Code's default when omitted).
- `agentEffort`: optional default thinking effort for newly started Claude agents.
- `defaultPermissionMode`: the global mode at startup (the last one set), `manual`, `acceptEdits` or `auto`.
- `maxAgents`: how many agents may run at once, 1 to 12.
- `theme`: `system` (follow the Mac), `light` or `dark`.
- `uiScale`: how big the UI is drawn: `0.9`, `1`, `1.1` or `1.25`.
- `projects`: the project folders you added (with + in the sidebar), each with an optional mode that wins over the global mode. This is the only place besides a card click where `bypass` is allowed. Files from before keep the projects they gave a mode to, and their `workspace` is dropped.
- `backend`: what everything runs on, `claude` (your Max plan, the default) or `local` (see below).
- `localModel`: the LM Studio model everything runs on in Local mode, kept while on Claude for the next switch.
- `localModelUrl`: where LM Studio serves its Anthropic-compatible API, `http://localhost:1234` by default. Only an address on this Mac is accepted (`localhost`, `127.0.0.1` or `[::1]`): not another device on your network either, because LM Studio serves plain http and your prompts and code would cross the Wi-Fi unencrypted.
- `kokoroVoice`: an English Kokoro voice, such as `af_heart`, `am_michael` or `bf_emma`.
- `speechToText`: the speech-to-text model, `parakeet` or `whisper`.
- `whisperModel`: the Whisper model used when `speechToText` is `whisper`. Only the pinned one is supported.

An agent's mode comes from its own setting (card or voice) first, then its project's entry here, then the global mode.

### Local mode

The **Claude | Local** switch at the top of the sidebar decides what everything runs on. In Local mode the orchestrator, the spoken summaries and every agent run on one model served by LM Studio instead of your Max plan; speech (Parakeet and Kokoro) is on your Mac either way. Start LM Studio's server with the model loaded at a context of 64k or more (an agent's instructions and tools take about 25k, and Claude Code compacts well before the end), then pick **Local** and the model. The app asks first: everything starts again on it, and running agents stop. Every Model menu then offers only that model. A chat's conversation is picked up only on the model it ran on, so switching starts chats fresh, with their threads still shown.

A local session gets only `ANTHROPIC_BASE_URL` (the `localModelUrl`), a dummy `ANTHROPIC_AUTH_TOKEN`, the model for every role (helpers included), and the model's context (the one LM Studio has it loaded with, at least 64k) with replies capped at 4k tokens, so Claude Code compacts a long conversation before LM Studio would refuse it. It also goes straight to LM Studio, never through a proxy, and with Claude Code's own usage reports, error reports and feature-flag checks turned off, so Claude Code itself sends nothing off your Mac. What an agent does can still go online, as on Claude: fetching a web page, or a plugin's tool server. Your Max login is never sent. Agents never run in Auto: their calls ask as in Manual. The app still refuses a settings file that sets `ANTHROPIC_*` in `"env"` (in Local mode also a proxy, or turning that reporting back on), an API key, and any address off this Mac.

## Checks

```bash
npm test                     # unit tests (Vitest)
npm run typecheck
npm run lint
npm run test:python          # voice process tests (pytest)
```

`npm run smoke` sends one tiny Haiku query through your Max plan. The other three start the app with a fake microphone (a WAV file made with `say`) and drive it over the Chrome DevTools Protocol; the last two also use your Max plan and run agents only in the throwaway folder `~/dev/vo-sandbox`:

```bash
npm run smoke                 # one tiny Haiku query: checks the login, not an API key
npm run test:barge-in         # talking over the app stops its speech in time; about a minute
npm run test:voice-e2e        # a full spoken run with the real orchestrator; about 2 minutes
npm run test:permissions-e2e  # spoken approvals and mode changes; about 2 minutes
npm run test:local-model-e2e  # the Claude | Local switch, against a stand-in LM Studio; about 2 minutes
```

`node scripts/local-model-probe.mjs` checks what Claude Code sends to a local model server: only the dummy token, never your login. Add `--url http://localhost:1234 --model <id>` to run it against LM Studio itself.

`docs/live-test.md` is the short checklist for a real microphone and laptop speakers, which a fake microphone can't cover.

## License

MIT. See [LICENSE](LICENSE).
