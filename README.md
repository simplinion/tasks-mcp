# tasks-mcp

[MCP](https://modelcontextprotocol.io) server that lets AI coding agents — **Claude Code, Codex, opencode** and any other MCP client — work with [Simplinion Tasks](https://github.com/simplinion/tasks-backend): read a task, report progress, comment, log time, create subtasks and see the pull requests linked to it.

Together with the backend's GitHub integration this closes the loop without any extra glue:

1. the agent reads `PROJ-12` (`get_task`) and sets it **In Progress** (`update_task`),
2. works on a branch `PROJ-12-…` and opens a PR titled `PROJ-12: …`,
3. the PR is **linked to the task automatically** (by key), and
4. merging it **moves the task** to the state configured in the project's GitHub settings.

## Setup

1. In Tasks open your **profile → API tokens**, generate a token (`stk_…`) and copy it (it is shown once).
2. Configure your agent (below). Two variables are required:

| Variable | Meaning |
|---|---|
| `TASKS_API_URL` | Base URL of the API, e.g. `https://api.example.com/v1` |
| `TASKS_API_TOKEN` | Your `stk_…` token — the agent acts with **your** permissions |
| `TASKS_DEFAULT_PROJECT` | optional — project prefix/name/id used when a tool call names none |
| `TASKS_MCP_READONLY` | optional — `1` registers read tools only |

> The token has the same permissions as its owner. Prefer a dedicated token per agent/machine (revocable in the profile) and `TASKS_MCP_READONLY=1` where the agent should only read.

### Install

```sh
git clone git@github.com:simplinion/tasks-mcp.git && cd tasks-mcp
npm install && npm run build        # produces dist/index.js
```

Use `node /absolute/path/to/tasks-mcp/dist/index.js` as the command below. (Once the package is published to npm, `npx -y @simplinion/tasks-mcp` works too.)

### Claude Code

```sh
claude mcp add tasks \
  -e TASKS_API_URL=https://api.example.com/v1 -e TASKS_API_TOKEN=stk_... \
  -- node /absolute/path/to/tasks-mcp/dist/index.js
```

or in the project's `.mcp.json`:

```json
{ "mcpServers": { "tasks": {
  "command": "node", "args": ["/absolute/path/to/tasks-mcp/dist/index.js"],
  "env": { "TASKS_API_URL": "https://api.example.com/v1", "TASKS_API_TOKEN": "stk_..." } } } }
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.tasks]
command = "node"
args = ["/absolute/path/to/tasks-mcp/dist/index.js"]
env = { TASKS_API_URL = "https://api.example.com/v1", TASKS_API_TOKEN = "stk_..." }
```

### opencode (`opencode.json`)

```json
{ "mcp": { "tasks": {
  "type": "local",
  "command": ["node", "/absolute/path/to/tasks-mcp/dist/index.js"],
  "environment": { "TASKS_API_URL": "https://api.example.com/v1", "TASKS_API_TOKEN": "stk_..." },
  "enabled": true } } }
```

## Tools

| Tool | What it does |
|---|---|
| `whoami`, `list_projects`, `list_task_states` | orientation: who am I, project prefixes, workflow states |
| `list_tasks` | filter by project, state name, assignee (`me`), title text |
| `get_task` | description, checklist, recent comments, subtasks, linked PRs |
| `list_pull_requests` | PRs linked to a task with state and CI status |
| `update_task` | title, description, `status` (state name), `subState` (Ready / In Progress / Blocked / Done), assignee (a state change clears the assignee unless `assignee` is given) |
| `add_comment` | report results or ask a human a question |
| `log_time` | log minutes on a task |
| `create_task` | new task, or a subtask with `parent` |
| `link_pull_request` | link a PR by URL (normally automatic) |
| `propose_closure` | (agent tokens) propose closing a task straight as Done/Rejected; the creator confirms |

There is also a prompt, **`work-on-task`** (`key`), that walks an agent through the whole flow above.

## Tell the agent how to work with tasks

Add something like this to your repository's `AGENTS.md` / `CLAUDE.md`:

```md
## Tasks
Work is tracked in Simplinion Tasks (MCP server "tasks"). Tasks are addressed by key, e.g. PROJ-12.
- Start: `get_task`, then `update_task` with subState "In Progress".
- Branch `PROJ-12-short-slug`; PR title starts with `PROJ-12: ` — it links to the task automatically.
- Unclear requirements or blocked: `add_comment` with your question and set subState "Blocked". Don't guess.
- Don't set Done yourself: merging the PR moves the task on.
```

## Development

```sh
npm install
npm run typecheck
npm run build && npm test      # unit tests + a real stdio end-to-end test
```

Logs and diagnostics go to stderr; stdout is reserved for the MCP protocol.

## License

MIT
