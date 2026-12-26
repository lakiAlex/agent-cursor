<h1><img src="docs/app-icon.png" width="44" height="44" align="absmiddle" alt=""> Agent Cursor</h1>

Agent Cursor is a lightweight, open-source Chrome extension that lets any AI agent in your terminal use your browser. Claude Code, Codex, Gemini CLI, Antigravity, Cursor or any other MCP client can open pages, click, type and scroll, and all you see on the page is a cursor moving like a person's.

![Agent Cursor in use: in the extension settings the cursor switches its style between macOS, modern pointer and dot, types a Claude label that then follows it, and opens the setup guide. Then a user asks their AI agent in the terminal to set up a treats table in a dashboard, and the cursor creates the table with name and price columns and inserts an empty cardboard box for 49.99](docs/demo.gif)

It has two parts: the extension, and a small bridge in Node.js with no dependencies. The agent starts the bridge as an MCP server, and the bridge talks to the extension over a WebSocket on 127.0.0.1.

## Why Agent Cursor

- **Works with any agent.** It is a standard MCP server, so every tool that supports MCP can use it. Agents without MCP can call it from the shell.
- **Only a cursor.** A macOS-style cursor glides to each target, clicks with a ripple and types. By default nothing else changes on the page or in the browser. An outline and banner can be turned on in Settings.
- **Your own browser.** The agent works in the Chrome you already use, with your logins and extensions.
- **Several agents at once.** Claude Code in one terminal and Antigravity in another can share the same browser, and the extension shows which ones are connected and what each did last.
- **Free and open source.** MIT licensed, no account and no telemetry. Nothing leaves your machine.

## Features

**Cursor**

- macOS arrow, modern pointer or dot, with adjustable size, fill and outline color and shadow.
- Moves along a slight curve with easing, at a speed you set.
- Click ripple in a color you pick, and a press animation.
- An optional label that follows the cursor, for example the agent's name.
- Fades out after a set time without activity, and is hidden in screenshots taken for the agent.
- Stays above modal dialogs and popovers.
- Optional activity indicator, off by default: a colored outline around the page and a banner at the top that says which agent is using the tab.

**Actions**

- Snapshot of the page that lists the interactive elements with short refs (`[e4] button "Send"`), so the agent clicks by ref instead of guessing coordinates.
- Click, double click, right click, hover, type, key presses and shortcuts, scroll, select options, wait for text or elements, and run JavaScript.
- Elements can be targeted by ref, CSS selector, visible text or x/y. Text matches prefer elements on screen.
- Screenshots scaled to CSS pixels, so the coordinates in the image are the coordinates to click.
- Video recording of the page, with the cursor and clicks, saved to the desktop as MP4.
- Tabs: list, open, switch, close, and navigate with back, forward and reload.

**Extension**

- Popup with the connection status, the connected agents, an on/off switch and a link to the setup guide. Each agent has a button that disconnects it.
- Settings page with a live preview of the cursor.
- Setup guide with the config for each tool. Enter your paths once and every example fills in.
- Light and dark mode, following the system.

## Install

1. Download [agent-cursor.zip](https://github.com/lakiAlex/agent-cursor/releases/latest/download/agent-cursor.zip) from the [latest release](https://github.com/lakiAlex/agent-cursor/releases/latest) and unzip it, or clone the repository:

   ```sh
   git clone https://github.com/lakiAlex/agent-cursor.git
   ```

2. In your browser open the extensions page (`chrome://extensions`, or `edge://extensions`, `brave://extensions` and so on), turn on **Developer mode**, click **Load unpacked** and select the `agent-cursor` folder.

3. Add the MCP server to your agent. It needs Node.js 22 or later. Replace `/path/to/agent-cursor` with where you unzipped or cloned it.

**Claude Code**

```sh
claude mcp add --scope user agent-cursor -- node /path/to/agent-cursor/bridge/server.js
```

**Codex** in `~/.codex/config.toml`:

```toml
[mcp_servers.agent-cursor]
command = "node"
args = ["/path/to/agent-cursor/bridge/server.js"]
```

**Gemini CLI** in `~/.gemini/settings.json`, **Antigravity** in `~/.gemini/config/mcp_config.json`, **Cursor** in `~/.cursor/mcp.json`, **Claude Desktop** in `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "agent-cursor": {
      "command": "node",
      "args": ["/path/to/agent-cursor/bridge/server.js"]
    }
  }
}
```

**VS Code** (Copilot agent mode) in `.vscode/mcp.json`:

```json
{
  "servers": {
    "agent-cursor": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/agent-cursor/bridge/server.js"]
    }
  }
}
```

Desktop apps do not load your shell's PATH. If Node comes from nvm, fnm or asdf, use the full path from `which node` instead of `node`.

Restart the agent after adding the server. The extension's setup guide (popup, How to connect) has the same steps in more detail.

**Without MCP.** Any agent that can run shell commands can use the bridge directly:

```sh
node bridge/server.js tools
node bridge/server.js call snapshot
node bridge/server.js call click '{"ref":"e4"}'
node bridge/server.js call type '{"ref":"e1","text":"hello","submit":true}'
node bridge/server.js call screenshot
```

## Compatible browsers

Agent Cursor works in browsers built on Chromium that can load unpacked extensions.

| Browser | Status |
| --- | --- |
| Google Chrome | Tested |
| Chromium | Tested |
| Helium | Chromium based, should work |
| Aside | Chromium based, should work |
| Microsoft Edge | Chromium based, should work |
| Brave | Chromium based, should work |
| Arc | Chromium based, should work |
| Dia | Chromium based, should work |
| Opera | Chromium based, should work |
| Vivaldi | Chromium based, should work |
| Firefox | Not supported |
| Safari | Not supported |

The extensions page is `chrome://extensions` in most of them. Some have their own address, such as `edge://extensions`, `brave://extensions`, `opera://extensions` and `vivaldi://extensions`.

## Tools

| Tool | What it does |
| --- | --- |
| `status` | Connection and the current agent tab |
| `tabs_list` | All open tabs, the agent tab marked |
| `tab_open`, `tab_switch`, `tab_close` | Open, select or close tabs |
| `navigate` | Go to a URL, or back, forward, reload |
| `snapshot` | Interactive elements and headings, with refs |
| `screenshot` | Image of the visible page, without the cursor |
| `get_text` | Text of the page or of one element |
| `click`, `hover` | By ref, CSS selector, visible text or x/y |
| `type` | Click a field and type, with clear and submit options |
| `press` | Keys and combos: Enter, Tab, Escape, Meta+a |
| `scroll` | By pixels, or an element into view |
| `select_option` | Pick an option in a native select |
| `wait_for` | Wait for text or a selector to appear or go away, or a number of seconds |
| `evaluate` | Run JavaScript in the page |
| `move_cursor` | Only move the visible cursor |
| `record_start`, `record_stop` | Record the page to an MP4 on the desktop |

The agent acts on the agent tab: the tab that was active when it started, or the last one it opened or switched to.

## Recording

Ask the agent to record what it does, for example "open example.com, record, click through the menu and stop". The bridge tells the agent how to record when it connects, so no extra explanation is needed. The video is saved to the desktop.

- Only the page is recorded, with the agent cursor and clicks. Tabs, address bar and scrollbars are left out.
- The page area is sized to 16:9, as large as the screen allows, and the window goes back to its earlier size afterwards.
- H.264 MP4 at 60 fps, without sound, in the pixels of the screen. A 16-inch MacBook Pro gives about 3300x1870.
- On a 2560x1440 screen without Retina the video is 2560x1440. The browser's bars take some of that height, so the bottom edge of the page is below the window while recording. It is in the video.
- The recording follows the agent when it changes tab, and stops by itself after 30 minutes.
- Chrome shows its "started debugging this browser" bar while recording. The bar is not in the video. Cancel on the bar stops the recording and saves it.
- If you use [Shotnix](https://github.com/OMARVII/Shotnix) on this Mac, the clicks, cursor path and times when the page changed are saved for it with each recording. Its Auto Zoom and Speed Up Idle Moments then work on the video. The time between the agent's actions counts as idle, also when something on the page is moving. Typing does not, and neither does a wait with `wait_for` and `seconds`.
- Everything on the page is in the video, including your account name on sites where you are signed in.
- From the command line, keep `node bridge/server.js serve` running in one terminal and call `record_start` and `record_stop` from another. Without it the recording ends when the first call exits.

## Input modes

- **Synthetic** (default). Events are dispatched inside the page, and Chrome shows nothing. Works on most sites. Some sites ignore input that is not from a real user, and native select dropdowns cannot be opened by a click (`select_option` handles them).
- **Trusted.** Real mouse and keyboard input through the Chrome debugger API. Works everywhere, but Chrome shows its "started debugging this browser" bar. Starting Chrome with `--silent-debugger-extension-api` hides the bar.

Switch in Settings, Behaviour.

## How it works

```
AI agent  --MCP over stdio-->  bridge/server.js  --WebSocket 127.0.0.1:47615-->  extension
```

- The first bridge that starts opens the port. Bridges started by other agents connect through it, and when it exits another one takes over.
- Each bridge reports the agent's name and version from the MCP handshake, which the extension lists under Connections.
- The port accepts only the extension (a `chrome-extension://` origin) and local processes without an origin. Web pages cannot connect to it.
- The port can be changed with the `AGENT_CURSOR_PORT` environment variable and the matching setting in the extension.

## Project layout

| Path | Contents |
| --- | --- |
| `bridge/server.js` | MCP server, the shared hub and the command line, with no dependencies |
| `bridge/mp4.js` | Writes recordings to MP4 |
| `bridge/shotnix.js` | Saves clicks, cursor path and page changes for Shotnix |
| `background.js` | Connection to the bridge, tabs, screenshots, recording and trusted input |
| `recorder.html`, `recorder.js`, `recorder-worker.js` | Encode recordings to video |
| `content.js` | The cursor overlay and the page actions |
| `cursor-shapes.js` | Cursor shapes and default settings |
| `options.html`, `options.js`, `docs.js` | Settings page and setup guide |
| `popup.html`, `popup.js` | Toolbar popup |
| `ui.css`, `ui.js`, `docs.css` | Shared styles and the connection list |
| `icons/` | Extension icon. `icon.svg` is the artwork. |

## FAQ

**Is it free?** Yes. It is free and open source under the MIT license.

**Which browsers does it work in?** Browsers built on Chromium: Google Chrome, Microsoft Edge, Brave, Arc, Opera, Vivaldi, Dia, Helium, Aside and Chromium. Firefox and Safari are not supported. See [Compatible browsers](#compatible-browsers) for which ones are tested.

**Can the agent use any page?** Any normal website. Chrome does not let extensions run on `chrome://` pages or the Chrome Web Store.

**Why does chrome://extensions list connection errors?** The extension keeps trying to reach the bridge, which only runs while an agent uses it. The errors stop once an agent starts and can be cleared with Clear all.

**Does anything leave my machine?** No. The agent, the bridge and the extension talk over 127.0.0.1 only.

## License

Agent Cursor is released under the [MIT License](LICENSE).
