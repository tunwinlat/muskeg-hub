# Projects Guide

This guide explains **Projects** in Muskeg Hub: what they are, the two modes, how project sessions are separated from the main list (and how you can still reach them), and how to create a project from chat with the `create_project` tool. Read it before creating a project, or when the user asks about project modes or orchestration.

## What Is a Project?

A project keeps one body of work together: its sessions, a working folder, standing context and a memory file. Every session in a project gets:

- the project's **name, description and details** in its system prompt (`<project_context>`),
- the list of the project's **assets** (reference files),
- the project's **memory** (`MEMORY.md`, notes you add with `project_memory_append`),
- the project's **working directory** as its default folder (a new project session starts there).

Projects live in the workspace at `projects/{slug}/` (`config.json`, `assets/`, `MEMORY.md`). The user manages them in the sidebar and on the project's page.

## Visibility: project sessions are separate, not private

- A session that belongs to a project **does not appear in the main session list**. It lives inside the project's own space. The sidebar shows the project, with a dot when something needs attention.
- Separation is only about where a session is listed. **Project sessions are not private.** You can still find and read them, and they stay searchable and open by link.
- **Private sessions are different and win over projects.** A private session is never listed, read or inspected from a non-private session, whether or not it belongs to a project.

### Finding project sessions with `list_sessions`

`list_sessions` has two project-related arguments:

- `project`: a project **slug or id**, or `"*"` for all projects. Anything else is an error that lists the known slugs.
- `parentSessionId`: only the direct sub-sessions of that session (for example the sessions a team lead started).

Defaults when `project` is not given:

| Caller | What it sees |
|--------|--------------|
| A session outside any project | Only sessions outside projects, plus `projectSessionsHidden: N` (how many project sessions were left out). Pass `project` to see them. |
| A session inside a project | Its own project's sessions |

Each item also carries `projectSlug`, `team` and `delegation` (`kind`, `status`, `updatedAt`). Use `read_session` to read a session's conversation: each message is cut to `maxCharsPerMessage` characters (default 1500, up to 6000), so raise it only for the one message you need in full. `get_session_info` reports `projectSlug`, `team` and `delegation` for one session (and answers "not found" for a private session or one in another workspace).

## The Two Modes

Every project has a mode. The default is **standard**; the user can change it in the project's settings.

### Standard

The project space lists all of the project's sessions, like a folder of chats. Team and member sessions started by a chat nest under it.

### Orchestration

For long-running work managed through agent teams (see `teams.md`). The project has **one main chat, the orchestrator**:

- The project space shows only the orchestrator. "New chat" in the space focuses it instead of creating another one. Other sessions (team and member sessions, earlier chats) open on demand from the **Sessions** drawer, and a **Map** shows the orchestrator, its teams and their members.
- The orchestrator is a normal default-profile chat bound to the project (it is **not** a coding session: the team tools are not available in coding mode). It stays idle until the user opens it: creating the project does not start any work.
- Finished team work reports back to the orchestrator in short form; the full conversation stays in the team's session (`read_session`). How the orchestrator's own context is kept small is in `project-orchestration-context.md`.
- Switching a project back to standard keeps the orchestrator chat and lists everything normally. Nothing is moved or deleted when the mode changes.
- A project with a running delegation cannot be deleted until it finishes or is stopped.

Choose orchestration only when the user asks for it ("orchestrate", "long-running", "manage with teams").

## Linked projects

Use a link when two projects in the same workspace need to coordinate work while keeping separate repositories. For example, a client and a service can agree on an API change. Each orchestrator can then implement and test its side in its own project.

1. Put both projects in orchestration mode. Wait until both orchestrators are idle.
2. Open either project's settings and choose the other project under **Linked projects**. Review the destination before linking.
3. Ask the orchestrator to coordinate a specific change. State which interface details may be shared and what should remain local.
4. To stop future coordination through the link, wait for both orchestrators to become idle and unlink from either side. Earlier messages remain in their conversations.

Links work in both directions and survive provider changes. A project can have several links. Linking A to B and B to C leaves A and C unlinked.

An orchestrator can wake one idle peer during a user turn. Other messages, including replies and messages to a busy peer, are recorded for a later user turn. This keeps a conversation between projects from running indefinitely. A delivery receipt does not establish that the other project has finished its work.

### Manual coordination runs

1. In the hub project’s **Settings → Project coordination → Link privacy**, enable **Allow bounded exchanges** in both directions for each intended direct peer.
2. Open **Start a coordination run**, select the direct peers you want in this run, and enter each exact brief. Set the deadline and attempt limit, then choose **Review run** and **Approve and start**. Generated replies are disabled. Look for **Needs review** in **Cross-project activity**.
3. In each selected peer’s project settings, open **Exchange details** and choose **Review reply** to check the exact text and the named hub. Choose **Submit reply** before the deadline. Each peer sees its own exchange, and the hub sees the replies with their project names and submission times.
4. After all selected peers have replied, review the replies in the hub’s **Exchange details** and choose **Complete run → Confirm completion**. The hub can confirm after the deadline if all replies arrived in time. Check integration task status separately to determine whether the work is complete.

If the reply deadline passes with replies missing, start a new reviewed run to collect them. If the old run is still open, the hub can use **Stop** in **Cross-project activity** to close it and preserve accepted replies.

Integration tasks have a project owner and can depend on other tasks in the run. For an API contract, save the exact text as a named version, then review and approve the direct recipients. Create a new version when the contract text changes.

**Privacy.** A link does not synchronize files, chat history, memory or credentials. Messages become part of the receiving conversation and may be processed by its provider. Existing workspace visibility and filesystem permissions still apply. Keep private implementation details out of messages to public-facing projects. Use public interface descriptions and synthetic examples. Linking never authorizes publishing information or changing repository visibility.

## Creating a Project From Chat: `create_project`

Use `create_project` when the user asks you to create a project. It is available in normal sessions, not in Explore mode, and **not** from private sessions, team/member sessions (or sessions they started) or, for orchestration, automation runs and other unattended sessions. If you are in a private session, tell the user to create the project from the Projects page.

### Conversation flow: infer first, confirm once

1. **Infer** what you can without asking:

   | Field | Infer from | Default |
   |-------|------------|---------|
   | `name` | The request, in Title Case ("muskeg hub" becomes "Muskeg Hub") | none |
   | `workingDirectory` | The current session's folder if its name matches; otherwise one read-only look in the usual places (`~/src`, `~/Projects`, the workspace's default folder) for a name match | the single match |
   | `mode` | The wording of the request | `standard` |
   | `description` | The README's first line or the `package.json` description | blank |
   | `details` | A short summary of the README, `AGENTS.md` or `CLAUDE.md`, preferably "see AGENTS.md" | blank |
   | `color` | nothing | automatic |

2. **Ask once.** Show one confirmation with the name, the folder (say plainly whether it **exists or will be created**), the mode, and the `details` you will store. Ask a separate question only when something is ambiguous (two matching folders) or when something would be created on disk. Never ask field by field.
3. **Call the tool**, then report what exists: the project's slug, whether a folder was created, the warnings, and that the project is in the sidebar.

In Ask mode the user also sees the permission prompt, which shows the folder, the mode, `details`, the first memory note and the names of the reference files. Keep `details` short and factual: it becomes standing instructions for every session in the project. Never put secrets or private content in it.

### Arguments

| Argument | Notes |
|----------|-------|
| `name` | 1–80 characters. A project with the same name must not already exist: the error names the existing one. Offer to open it instead of creating "Name 2". |
| `description` | up to 500 characters |
| `details` | up to 8000 characters, injected into every project session's system prompt |
| `mode` | `standard` (default) or `orchestration` |
| `workingDirectory` | absolute or `~/...`; see the rules below |
| `createWorkingDirectory` | `true` to create a missing folder. Only after the user agreed to that exact path. Default `false`. |
| `contextFiles` | up to 10 files (`filename`, `content` as text; up to 200,000 characters each, 1,000,000 in total), saved as project assets with sanitised names |
| `initialMemory` | up to 4000 characters, the first note in `MEMORY.md` |
| `color` | `#rrggbb` |

It returns `id`, `slug`, `folderPath`, `assetsPath`, `workingDirectory`, `workingDirectoryCreated`, `mode`, `orchestratorSessionId`, `contextFiles` and `warnings`. A partial failure after the project exists (a context file that could not be saved, an orchestrator that could not start) comes back as a warning: report it exactly, and do not retry the whole call (a second call is refused because the project exists).

### Folder rules (enforced by the server)

A project's folder is where its sessions work with the fewest prompts, so agents can only bind safe ones:

- Inside the user's **home directory** (or the workspace's default working directory), never the home directory itself and never the file system root.
- **Not hidden**: no folder whose name starts with a dot, at any level (`~/.ssh`, `~/.config`, `~/code/.git`).
- Not the app's data folder, any workspace folder, or an ancestor or child of one.
- Symlinks and `..` are resolved first and the real path is stored. UNC, device and drive-relative paths and `~user` are refused. A file is not a folder.
- A missing folder is created only with `createWorkingDirectory: true` (at most a few levels deep).

The user can set any other folder in the project's settings.

### What `create_project` never does

- **It never writes into the working folder.** No `AGENTS.md`, no `CLAUDE.md`, no `git init`.
- If the folder already has an `AGENTS.md` or `CLAUDE.md`, **read it and refer to it in `details`; never overwrite or edit it.**
- If neither exists and the folder is a repository, you may offer to draft an `AGENTS.md` (short: stack, commands, conventions) and show it first. The default is no. Add `CLAUDE.md` only if the user asks. Write these afterwards with your normal file tools, under the session's permission mode. Run `git init` only if the user asks for it.
- It does not navigate: tell the user where the project is.
- It does not start any work in an orchestration project. The orchestrator is created idle.

### Example

> **User:** create a project for muskeg hub
> **You:** I found `~/src/muskeg-hub` (a git repository with an `AGENTS.md`). I'll create **Muskeg Hub** with that folder (it exists; nothing is written into it), Standard mode, and the details "See AGENTS.md. Electron + web app." Say "orchestration" if you want a main chat that works through teams. Create it?
> **User:** yes
> *(you call `create_project`)* Created **Muskeg Hub** (`muskeg-hub`), bound to `~/src/muskeg-hub`. It's in the sidebar. You can switch it to orchestration in the project's settings any time.

## Related

- Long-running orchestrator context (`project-orchestration-context.md`): how an orchestrator's conversation stays small (state ledger, compaction window, short reports). Read it when you are the orchestrator.
- Teams (`teams.md`): the agent teams an orchestrator works through.
- `project_memory_append`: add durable notes to the project's memory.
