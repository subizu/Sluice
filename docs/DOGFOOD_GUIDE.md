# Dogfood Guide: Trying Sluice in Your Own Editor

A step-by-step walkthrough. No coding knowledge needed. About 20 minutes.

You will make your AI assistant call a tool *through* Sluice, watch a big answer get replaced
by a short note, and then watch the assistant fetch pieces of it back. This is the real-world
check of the product — and it produces exactly the feedback the roadmap is waiting for.

## Step 0 — Make sure the build is healthy (2 minutes)

1. Open **PowerShell** (Windows key, type "PowerShell", Enter).
2. Type these two lines, pressing Enter after each:

   ```
   cd C:\Repos\Sluice
   npm.cmd test
   ```

3. Wait a minute or two. You want to see `Tests 248 passed` (the line also says
   `3 skipped` — that is expected and healthy).

If anything else appears, stop here and open a GitHub issue with the output.

## Step 1 — Pick your editor (do just ONE)

All three work. If you use several, start with the one you know best.

### Option A — VS Code

Current VS Code versions use a picker instead of a "create file" command:

1. Press `Ctrl+Shift+P`, type `mcp`, and choose **MCP: Add Server** (wording varies slightly
   between versions).
2. In the type picker, choose **Command (stdio)**. This matters: other options like
   "npm package" would run the server directly, without Sluice in between.
3. When it asks for the command, paste this as **one line**:

   ```
   node C:/Repos/Sluice/dist/src/adapters/cli.js wrap -- npx.cmd -y @modelcontextprotocol/server-everything
   ```

   VS Code splits it into command and arguments for you.

4. Name the server `everything`.
5. When asked where to store it, choose **User Profile** (available in every window, and it
   keeps the config file out of the Sluice repository).
6. The server appears in the tools/MCP panel. If it is not started automatically:
   `Ctrl+Shift+P` → **MCP: List Servers** → select `everything` → **Start**. The first start
   can take up to a minute because it downloads the everything-server once.

Manual fallback if your version behaves differently: create a plain text file named exactly
`.mcp.json` in your workspace folder with this content, then reload the window
(`Ctrl+Shift+P` → "Reload Window"):

```json
{
  "servers": {
    "everything": {
      "type": "stdio",
      "command": "node",
      "args": [
        "C:/Repos/Sluice/dist/src/adapters/cli.js",
        "wrap",
        "--",
        "npx.cmd",
        "-y",
        "@modelcontextprotocol/server-everything"
      ]
    }
  }
}
```

If the server refuses to start, open its output log (`Ctrl+Shift+P` → MCP: List Servers →
select the server) and send that text back.

### Option B — Cline (in VS Code)

1. Click the Cline icon in the sidebar, then the **MCP Servers** icon (a plug symbol), then
   **Configure MCP Servers**. It opens `cline_mcp_settings.json`.
2. Paste this and save:

   ```json
   {
     "mcpServers": {
       "everything": {
         "command": "node",
         "args": [
           "C:/Repos/Sluice/dist/src/adapters/cli.js",
           "wrap",
           "--",
           "npx.cmd",
           "-y",
           "@modelcontextprotocol/server-everything"
         ]
       }
     }
   }
   ```

### Option C — OpenCode

1. Open the file `C:\Repos\Sluice\opencode.json` (or your global OpenCode config) and paste — note the current V2 shape uses `mcp.servers` with a `command` array:

   ```json
   {
     "mcp": {
       "servers": {
         "everything": {
           "type": "local",
           "command": [
             "node",
             "C:/Repos/Sluice/dist/src/adapters/cli.js",
             "wrap",
             "--",
             "npx.cmd",
             "-y",
             "@modelcontextprotocol/server-everything"
           ]
         }
       }
     }
   }
   ```

2. Save and restart OpenCode.

### Option D — GitHub Copilot chat (`~/.copilot/mcp-config.json`)

Some Copilot-flavored clients read MCP servers from `C:\Users\<you>\.copilot\mcp-config.json`
instead of any editor file. The required format is the **`mcpServers`** one (not `"servers"`):

```json
{
  "mcpServers": {
    "everything": {
      "command": "node",
      "args": [
        "C:/Repos/Sluice/dist/src/adapters/cli.js",
        "wrap",
        "--",
        "npx.cmd",
        "-y",
        "@modelcontextprotocol/server-everything"
      ]
    }
  }
}
```

Save, then restart the whole application so it re-reads the file.

## Troubleshooting: real client-side issues (with their fixes)

All of these are client-side issues that appear before Sluice is even started. Each one has
a verified fix.

1. **"Cannot start an MCP server before the session runtime has been created. Send a message
   first."** — The server was registered as session-scoped. Fix: open the chat, switch to
   **Agent** mode, and send any message; the server starts with the session. (In the server's
   settings you can usually also enable start-automatically.)
2. **"Failed to read configuration from ...\.copilot\mcp-config.json: mcpServers: Required"** —
   The file used the `"servers"` key instead of `"mcpServers"`. Fix: rename the top-level key to
   `mcpServers` (Option D shows the exact shape).
3. **The server never starts / hangs on first launch** — the first start downloads the
   everything-server through npx and can take a minute. Try starting it again before assuming
   failure, and read the server's output log for the exact error text.
4. **"MCP server process exited before completing the MCP initialize handshake" with
   `ERR_MODULE_NOT_FOUND` in the log** — a corrupted npx cache on your machine: the downloaded
   server has a broken dependency. Fix (verified 2026-12-14): delete the failing package's
   folder under `C:\Users\<you>\AppData\Local\npm-cache\_npx\` (safe — it is only a cache and
   will re-download), then restart the client.
5. **The assistant answers without using the MCP server** — some agents prefer their own
   built-in file tools, which do not pass through Sluice. Fix: name the MCP server and the
   tool in the request, for example "Use the filesystem MCP server's list_directory tool on
   C:/Users/<you>/Downloads".

## Step 2 — Check the connection (3 minutes)

In your editor's MCP/tool list, the server called **everything** should appear and be
running/green. Its tool list should include the normal tools (`echo`, `get-sum`, and others)
**plus two extra ones that Sluice added**: `sluice_fetch_page` and `sluice_search_spill`.

Those two extra tools are your proof that traffic is flowing through Sluice.

> The first start can take a minute: it downloads the everything-server once. That is normal.

## Step 3 — The exercises (10 minutes)

Ask your assistant, in plain words:

1. **Warm-up:** "Call the echo tool with the message 'hello dogfood'."
   Expected: the answer comes back normally, unchanged. Small answers pass through as-is.

2. **The main event — a tool that returns bulk (not the model typing it).** First stop here and
   change one line in your client's MCP config: replace the everything-server with the official
   filesystem server, giving it one of your folders (the guide's Step 4 shows the exact
   snippet), then restart the client. Then ask:

   > "List all the files in the Downloads folder."

   A folder with hundreds of entries produces a listing of tens of kilobytes *from the tool*,
   instantly. Expected: the assistant reports a short note beginning with `[sluice]` with a
   spill id, instead of dumping the whole listing.

   > Never ask a chat agent to *type* bulk text (for example "echo this 30,000-character
   > message"). The model has to generate every character itself, which can stall the
   > session for many minutes — and the call never even reaches Sluice, so nothing is
   > shaped or stored. Bulk must come from the tool, not the model.

3. **Fetch it back:** "Use sluice_fetch_page to read page 2 of that spill."
   Expected: a readable chunk of the original long message, ending with a marker like
   `[sluice page 2/16 of spill s1]`.

4. **Search it:** "Use sluice_search_spill to search that spill for the word 'dogfood'."
   Expected: a short list of matches with page numbers.

5. **See the scoreboard:** back in PowerShell:

   ```
   cd C:\Repos\Sluice
   node dist\src\adapters\cli.js stats
   ```

   Expected: a few lines ending with **"Bytes kept out of context"** — that number is the
   context (and money) the proxy saved in this session.

## Step 4 — The filesystem server (used by the main event)

The everything-server is a test dummy, and its echo tool cannot produce bulk without the
model typing bulk. The official filesystem server lets the assistant read files in folders
you choose, and a directory listing is exactly the verbose answer Sluice exists for:

- Take the config from Step 1 and change the last two lines to:

  ```
  "npx.cmd", "-y", "@modelcontextprotocol/server-filesystem", "C:/Users/<you>/Documents"
  ```

  (Cline/OpenCode formats: same idea, same two lines.)

- Then ask your assistant to "list the files in the Documents folder". Large folder listings
  are exactly the verbose answers Sluice exists for. Try a folder with many files.

## The faster demo (no editor needed)

Before touching any editor configuration, you can prove the whole chain with packaged
synthetic data in under a minute:

```
sluice doctor --verify
```

That is the real proxy and a real fixture server as two subprocesses — direct vs wrapped —
with exact byte accounting. It proves shaping, complete paging, search and redaction
without any real data. To share what you saw, attach a sanitized report:

```
sluice doctor --verify --json --report ./sluice-doctor.json
```

The report (`sluice.doctor/v1`) is allowlisted: no paths, no server names, no
configuration contents, nothing sensitive — only versions, platform, stable check codes
and the byte counts. Sharing it is voluntary; nothing is ever uploaded. If the report
file already exists, the command refuses to overwrite it — move it aside first.

## Wrapping your configuration safely

If your client uses a generic `.mcp.json` or an OpenCode V2 configuration, you do not
need to edit it by hand:

```
sluice init --client generic --config ./.mcp.json --server everything        # preview only
sluice init --client generic --config ./.mcp.json --server everything --apply # wrap with a backup
sluice init --rollback <backup-id>                                           # undo any time
```

The first command changes nothing — it prints what would happen and says so. The apply
prints the backup id and the rollback command. Environment entries in the file are
preserved in place and never printed. If the file was edited after the apply, rollback
refuses to run rather than overwrite your edits.

## What to report back

Any of the following, in your own words — it all helps:

- Did the `[sluice]` note appear in exercise 2? Did fetch and search work?
- The full output of the `stats` command, or a voluntarily shared `doctor --verify`
  report file.
- Anything that looked wrong, slow, or confusing — including the exact error text if there was
  one.
- From Step 4 (if you did it): whether anything sensitive-looking you know is in those files
  showed up masked, and whether anything that *should* have been masked was still visible.

That last point feeds directly into the entropy threshold design note in
[the roadmap](ROADMAP.md).

A reminder on what the numbers mean: byte counts (in `stats`, `doctor`, or the README)
measure what entered the context window. They are not, by themselves, proof that tasks go
better with Sluice — that is what the efficacy protocol in
[EFFICACY.md](EFFICACY.md) is for, and honest feedback about task quality matters more
than any byte figure.
