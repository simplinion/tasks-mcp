import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { TasksApiError, type TasksClient } from './client.js';
import { detailTask, summarizePullRequest, summarizeTask } from './format.js';

type Json = Record<string, any>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUB_STATES = ['Ready', 'In Progress', 'Blocked', 'Done'] as const;

export interface ServerOptions {
  /** When true only read tools are registered. */
  readOnly?: boolean;
  /** Project (item prefix, name or id) used when a tool call does not name one. */
  defaultProject?: string;
  version?: string;
}

const ok = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] });
const fail = (message: string) => ({ isError: true, content: [{ type: 'text' as const, text: message }] });

export function createServer(client: TasksClient, options: ServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: 'simplinion-tasks', version: options.version ?? '0.1.0' },
    {
      instructions:
        'Tools for Simplinion Tasks. Tasks are addressed by their key (e.g. PROJ-12). ' +
        'When you open a pull request for a task, put the key in the PR title and branch name — it is then linked automatically, ' +
        'and merging it moves the task on. Use update_task (subState) to report progress and add_comment to ask a human a question.',
    },
  );

  // ── helpers ────────────────────────────────────────────────────────────────

  let projectsCache: { at: number; items: Json[] } | null = null;
  const listProjects = async (): Promise<Json[]> => {
    if (projectsCache && Date.now() - projectsCache.at < 60_000) return projectsCache.items;
    const items = await client.get<Json[]>('/projects');
    projectsCache = { at: Date.now(), items };
    return items;
  };

  const resolveProject = async (ref: string | undefined): Promise<Json | undefined> => {
    const wanted = ref ?? options.defaultProject;
    if (!wanted) return undefined;
    const projects = await listProjects();
    const lower = wanted.toLowerCase();
    const found = projects.find(
      (p) => p.id === wanted || String(p.itemPrefix ?? '').toLowerCase() === lower || String(p.name ?? '').toLowerCase() === lower,
    );
    if (!found) {
      const known = projects.map((p) => `${p.itemPrefix} (${p.name})`).join(', ');
      throw new Error(`Project "${wanted}" not found. Available: ${known || 'none'}.`);
    }
    return found;
  };

  let me: Json | null = null;
  const currentUser = async (): Promise<Json> => (me ??= await client.get<Json>('/users/me'));

  const getTask = (key: string) => client.get<Json>(`/tasks/${encodeURIComponent(key)}`);

  /** Runs a tool body, turning API/validation errors into MCP tool errors the agent can read. */
  const guard =
    <A>(fn: (args: A) => Promise<unknown>) =>
    async (args: A) => {
      try {
        return ok(await fn(args));
      } catch (error) {
        if (error instanceof TasksApiError || error instanceof Error) return fail(error.message);
        return fail('Unexpected error.');
      }
    };

  const READ = { readOnlyHint: true, openWorldHint: false } as const;
  const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

  // ── read tools ─────────────────────────────────────────────────────────────

  server.registerTool(
    'whoami',
    { title: 'Current user', description: 'Return the user this token acts as.', inputSchema: {}, annotations: READ },
    guard(async () => {
      const u = await currentUser();
      return { id: u.id, displayName: u.displayName };
    }),
  );

  server.registerTool(
    'list_projects',
    { title: 'List projects', description: 'List the projects you can access, with their key prefix (e.g. PROJ).', inputSchema: {}, annotations: READ },
    guard(async () => (await listProjects()).map((p) => ({ id: p.id, prefix: p.itemPrefix, name: p.name, status: p.status }))),
  );

  server.registerTool(
    'list_task_states',
    {
      title: 'List task states',
      description: 'List the workflow states of a project, in order. Use these names with update_task.status.',
      inputSchema: { project: z.string().optional().describe('Project prefix, name or id (defaults to the configured default project).') },
      annotations: READ,
    },
    guard(async ({ project }) => {
      const p = await resolveProject(project);
      if (!p) throw new Error('Specify "project" (no default project configured).');
      const states = await client.get<Json[]>(`/projects/${p.id}/task-states`);
      return [...states].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((s) => ({ id: s.id, name: s.name, order: s.order }));
    }),
  );

  server.registerTool(
    'list_tasks',
    {
      title: 'List tasks',
      description: 'Find tasks of a project. Filter by workflow state name, assignee (use "me") and/or text in the title.',
      inputSchema: {
        project: z.string().optional().describe('Project prefix, name or id (defaults to the configured default project).'),
        state: z.string().optional().describe('Workflow state name.'),
        assignee: z.string().optional().describe('User id, or "me".'),
        query: z.string().optional().describe('Text contained in the title.'),
        limit: z.number().int().min(1).max(200).default(50),
      },
      annotations: READ,
    },
    guard(async ({ project, state, assignee, query, limit }) => {
      const p = await resolveProject(project);
      if (!p) throw new Error('Specify "project" (prefix, name or id) — no default project configured.');
      const filters: string[] = [];
      if (state) {
        const states = await client.get<Json[]>(`/projects/${p.id}/task-states`);
        const match = states.find((s) => String(s.name).toLowerCase() === state.toLowerCase());
        if (!match) throw new Error(`State "${state}" not found. Available: ${states.map((s) => s.name).join(', ')}.`);
        filters.push(`stateId:eq:${match.id}`);
      }
      if (assignee) filters.push(`assigneeId:eq:${assignee === 'me' ? (await currentUser()).id : assignee}`);
      if (query) filters.push(`title:contains:${query.replace(/[,:]/g, ' ')}`);

      const tasks = await client.get<Json[]>('/tasks', { projectId: p.id, filter: filters.join(','), limit });
      return { count: tasks.length, tasks: tasks.map(summarizeTask) };
    }),
  );

  server.registerTool(
    'get_task',
    {
      title: 'Get task',
      description: 'Full details of a task by key (e.g. PROJ-12): description, checklist, recent comments, subtasks and linked pull requests.',
      inputSchema: { key: z.string().describe('Task key like PROJ-12 (or its id).') },
      annotations: READ,
    },
    guard(async ({ key }) => {
      const task = await getTask(key);
      const [subtasks, pullRequests] = await Promise.all([
        client.get<Json[]>(`/tasks/${task.id}/subtasks`, { projectId: task.projectId }),
        // Git integration may be unavailable or not configured — that is not an error here.
        client.get<Json[]>(`/tasks/${task.id}/pull-requests`).catch(() => [] as Json[]),
      ]);
      return detailTask(task, { subtasks, pullRequests: pullRequests.map(summarizePullRequest) });
    }),
  );

  server.registerTool(
    'list_pull_requests',
    {
      title: 'List task pull requests',
      description: 'Pull requests linked to a task (state, CI status).',
      inputSchema: { key: z.string() },
      annotations: READ,
    },
    guard(async ({ key }) => {
      const task = await getTask(key);
      return (await client.get<Json[]>(`/tasks/${task.id}/pull-requests`)).map(summarizePullRequest);
    }),
  );

  if (!options.readOnly) {
    // ── write tools ──────────────────────────────────────────────────────────

    server.registerTool(
      'update_task',
      {
        title: 'Update task',
        description:
          'Change a task. status = workflow state name (see list_task_states); subState = progress inside the state ' +
          '(In Progress when you start, Blocked when you need a human, Done when finished). Only provided fields change. ' +
          'Changing the state (status, or subState Done which advances it) removes the assignee unless you pass assignee in the same call.',
        inputSchema: {
          key: z.string(),
          title: z.string().min(1).optional(),
          description: z.string().optional(),
          status: z.string().optional().describe('Workflow state name.'),
          subState: z.enum(SUB_STATES).optional(),
          assignee: z.string().nullable().optional().describe('User id, "me", or null to unassign.'),
        },
        annotations: WRITE,
      },
      guard(async ({ key, assignee, ...fields }) => {
        const body: Json = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
        if (assignee !== undefined) body.assigneeId = assignee === 'me' ? (await currentUser()).id : assignee;
        if (Object.keys(body).length === 0) throw new Error('Nothing to update: provide at least one field.');
        const path = `/tasks/${encodeURIComponent(key)}`;
        // The API resets subState to "Ready" whenever the state changes, so apply the state first and the subState after.
        if (body.status !== undefined && body.subState !== undefined) {
          const { subState, ...rest } = body;
          await client.patch<Json>(path, rest);
          return summarizeTask(await client.patch<Json>(path, { subState }));
        }
        return summarizeTask(await client.patch<Json>(path, body));
      }),
    );

    server.registerTool(
      'propose_closure',
      {
        title: 'Propose closing a task',
        description:
          'Propose closing a task straight as Done (the work is already done) or Rejected (the task has no reason to exist), ' +
          'skipping the rest of the workflow. Nothing changes until the creator of the task confirms it in Tasks, so give a ' +
          'reason and evidence (PRs, files, tasks). Only for agent tokens; people close tasks directly with update_task.',
        inputSchema: {
          key: z.string(),
          target: z.enum(['done', 'rejected']),
          reason: z.string().min(1).max(4000).describe('Why the task can be closed.'),
          evidence: z.array(z.string().max(300)).max(8).optional().describe('Up to 8 short pointers: PR links, file:line, task keys.'),
        },
        annotations: WRITE,
      },
      guard(async ({ key, target, reason, evidence }) => {
        const task = await getTask(key);
        const proposal = await client.post<Json>(`/tasks/${task.id}/closure-proposals`, {
          target,
          reason,
          ...(evidence && evidence.length > 0 ? { evidence } : {}),
        });
        return {
          id: proposal.id,
          target: proposal.target ?? target,
          status: proposal.status ?? 'pending',
          task: task.itemKey ?? task.id,
          note: 'Proposal sent. The creator of the task confirms or refuses it in Tasks; the task stays unchanged until then.',
        };
      }),
    );

    server.registerTool(
      'add_comment',
      {
        title: 'Comment on task',
        description: 'Add a comment. Use it to report results or ask a human a question (and set subState to Blocked).',
        inputSchema: { key: z.string(), text: z.string().min(1) },
        annotations: WRITE,
      },
      guard(async ({ key, text }) => {
        const task = await getTask(key);
        const comment = await client.post<Json>(`/items/${task.id}/comments`, { text });
        return { id: comment.id, task: task.itemKey ?? task.id };
      }),
    );

    server.registerTool(
      'log_time',
      {
        title: 'Log time',
        description: 'Log work time on a task.',
        inputSchema: { key: z.string(), minutes: z.number().int().min(1).max(1440), note: z.string().optional() },
        annotations: WRITE,
      },
      guard(async ({ key, minutes, note }) => {
        const task = await getTask(key);
        await client.post(`/tasks/${task.id}/log-time`, { durationMinutes: minutes, ...(note ? { note } : {}) });
        return { task: task.itemKey ?? task.id, loggedMinutes: minutes };
      }),
    );

    server.registerTool(
      'create_task',
      {
        title: 'Create task',
        description: 'Create a task in a project, or a subtask when "parent" is given.',
        inputSchema: {
          title: z.string().min(1),
          description: z.string().optional(),
          project: z.string().optional().describe('Project prefix, name or id (not needed for subtasks).'),
          parent: z.string().optional().describe('Key of the parent task — creates a subtask.'),
          status: z.string().optional().describe('Initial workflow state name.'),
          assignee: z.string().optional().describe('User id or "me".'),
        },
        annotations: WRITE,
      },
      guard(async ({ title, description, project, parent, status, assignee }) => {
        const assigneeId = assignee === undefined ? undefined : assignee === 'me' ? (await currentUser()).id : assignee;
        if (parent) {
          const parentTask = await getTask(parent);
          const sub = await client.post<Json>(
            `/tasks/${parentTask.id}/subtasks`,
            { title, ...(description ? { description } : {}), ...(assigneeId ? { assigneeId } : {}) },
            { projectId: parentTask.projectId },
          );
          return summarizeTask(sub);
        }
        const p = await resolveProject(project);
        if (!p) throw new Error('Specify "project" (no default project configured).');
        const task = await client.post<Json>('/tasks', {
          title,
          description,
          projectId: p.id,
          priority: { main: 'C', sub: 1 },
          ...(status ? { status } : {}),
          ...(assigneeId ? { assigneeId } : {}),
        });
        return summarizeTask(task);
      }),
    );

    server.registerTool(
      'link_pull_request',
      {
        title: 'Link pull request',
        description: 'Link a GitHub pull request to a task by URL (the repository must be added to the task’s project). Usually unnecessary: PRs mentioning the task key are linked automatically.',
        inputSchema: { key: z.string(), url: z.string().url() },
        annotations: WRITE,
      },
      guard(async ({ key, url }) => {
        const task = await getTask(key);
        return summarizePullRequest(await client.post<Json>(`/tasks/${task.id}/pull-requests`, { url }));
      }),
    );
  }

  // ── prompt ─────────────────────────────────────────────────────────────────

  server.registerPrompt(
    'work-on-task',
    {
      title: 'Work on a task',
      description: 'Start working on a Simplinion task: read it, implement it, open a PR that links back.',
      argsSchema: { key: z.string().describe('Task key, e.g. PROJ-12') },
    },
    ({ key }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: [
              `Work on task ${key} from Simplinion Tasks.`,
              `1. Call get_task("${key}") and read the description, checklist, comments and subtasks. Ask via add_comment (and set subState "Blocked") if the requirements are unclear — do not guess.`,
              `2. Call update_task with subState "In Progress".`,
              `3. Create a branch named "${key}-<short-slug>" and implement the task, following the repository's conventions. Run the tests.`,
              `4. Open a pull request whose title starts with "${key}: " so it links to the task automatically.`,
              `If the task turns out to be already done (already implemented or merged) or no longer needed, do not implement it: call propose_closure with target "done" or "rejected", a reason and evidence, and stop. The creator confirms.`,
              `5. Add a short comment on the task summarising what you did and anything a reviewer should know. Do not mark the task Done yourself — merging the PR moves it on.`,
            ].join('\n'),
          },
        },
      ],
    }),
  );

  return server;
}
