# Workspace repositories and migrating sessions

A workspace repository holds a Team's notes (memory, state, design docs) and references the code
repository as a git submodule, for example:

```
workspace/
  code/        submodule: the code repository
  team/        Team memory (MEMORY.md, state.md, ...)
  docs/
```

## Launching sessions from a workspace

- **Local, any vendor**: start the session with the workspace checkout as its folder. Every CLI
  sees `team/`, `docs/` and the code under `code/`. A worktree session started in the workspace
  root gets a worktree of the workspace (git leaves its submodules empty); start it in `code/` to
  get a worktree of the code repository instead.
- **Cloud, any vendor**: pick the workspace repository (the repository picker takes any
  `owner/name`). The vendors' clouds check out that repository and may not fetch a private
  submodule, so a cloud session started on a repository whose `.gitmodules` names GitHub
  repositories is told, with its first prompt, which repositories it references and where
  (`workspaceRepos` / `workspaceNote` in `packages/server/src/cloud-setup.ts`). Code-only cloud
  threads can still start on the code repository directly.
- **Team memory**: a Team's memory folder (Team pane, Environment, Memory folder; `TeamConfig.memoryDir`)
  can point at the workspace checkout's `team/`, so Team memory is versioned there. Unset, it stays
  in `<dataDir>/teams/<lead id>/memory`. Outputs and `team.json` stay in Somnio's data folder.

## Migrating sessions (`sessions.migrate`)

Session menu, Migrate: give a folder, and for a Team a repository and a memory folder; Preview runs
a dry run and lists what each session would do, Migrate applies it. The session named and every
session nested under it move together; ids stay, so nesting, subagents and Team links stay.

| What | What happens |
|---|---|
| Local session in the session's folder (or inside it) | Moves to the same place under the new folder. The next message starts its CLI there. |
| Claude | Its transcript and the folder beside it (subagents) are copied to the new folder's project in Somnio's Claude home, where `--resume` finds it. The old copy stays. |
| Codex | Moves; Codex finds the conversation by id from any folder. |
| Other CLIs | Stay where they are: they keep conversations by folder and Somnio can't carry them yet. |
| A session with no conversation yet | Moves. |
| A working session (running or waiting on the person) | Stays; migrate it when its turn ends. |
| Cloud sessions, worktree sessions, sessions in other folders | Stay. |
| Repository | Becomes the Team's first repository: new cloud threads start there. Running cloud sessions keep theirs. |
| Memory folder | Memory files are copied into it (a file it already has is never overwritten, and is listed as kept), then the Team's memory lives there. The old folder is left as it was. |

Nothing is deleted, so a migration can be previewed and run again.
