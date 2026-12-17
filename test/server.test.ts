import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { TasksClient } from '../src/client.js';
import { createServer, type ServerOptions } from '../src/server.js';

type Handler = (url: URL, body: any) => { status?: number; json?: unknown };
interface Call { method: string; path: string; query: Record<string, string>; body: any; auth: string | null }

async function setup(routes: Record<string, Handler>, options: ServerOptions = {}) {
  const calls: Call[] = [];
  const fakeFetch = async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth: (init.headers as Record<string, string>).Authorization ?? null });
    const handler = routes[`${method} ${url.pathname}`];
    if (!handler) return new Response(JSON.stringify({ error: 'Route not found.' }), { status: 404 });
    const { status = 200, json } = handler(url, body);
    return new Response(json === undefined ? null : JSON.stringify(json), { status });
  };

  const server = createServer(new TasksClient('http://api.test/v1/', 'stk_secret', fakeFetch), options);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = res.content[0]!.text;
    return { isError: Boolean(res.isError), text, data: res.isError ? undefined : JSON.parse(text) };
  };
  return { client, call, calls };
}

const PROJECTS = [{ id: 'p1', itemPrefix: 'PROJ', name: 'Demo', status: 'active' }];
const STATES = [
  { id: 's2', name: 'Review', order: 2 },
  { id: 's1', name: 'Doing', order: 1 },
];
const TASK = {
  id: 't1', itemKey: 'PROJ-12', type: 'task', title: 'Fix login', description: 'Details', status: 'Doing', subState: 'Ready',
  priority: { main: 'A', sub: 1 }, projectId: 'p1', comments: [{ id: 'c1', text: 'hello', createdBy: 'u1', createdAt: '2026-01-01' }],
};

describe('tasks-mcp server', () => {
  it('exposes write tools only when not read-only', async () => {
    const rw = await setup({});
    const ro = await setup({}, { readOnly: true });
    const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name);
    expect(await names(rw.client)).toContain('update_task');
    expect(await names(rw.client)).toContain('propose_closure');
    const readOnlyNames = await names(ro.client);
    expect(readOnlyNames).toContain('get_task');
    for (const w of ['update_task', 'add_comment', 'log_time', 'create_task', 'link_pull_request', 'propose_closure']) expect(readOnlyNames).not.toContain(w);
  });

  it('sends the bearer token and normalises the base URL', async () => {
    const { call, calls } = await setup({ 'GET /v1/projects': () => ({ json: PROJECTS }) });
    await call('list_projects');
    expect(calls[0]).toMatchObject({ path: '/v1/projects', auth: 'Bearer stk_secret' });
  });

  it('get_task aggregates task, subtasks and pull requests, tolerating a missing git integration', async () => {
    const { call, calls } = await setup({
      'GET /v1/tasks/PROJ-12': () => ({ json: TASK }),
      'GET /v1/tasks/t1/subtasks': () => ({ json: [{ id: 't2', itemKey: 'PROJ-13', title: 'Sub', status: 'Doing', subState: 'Ready' }] }),
      'GET /v1/tasks/t1/pull-requests': () => ({ status: 403, json: { error: 'Access denied.' } }),
    });
    const { data } = await call('get_task', { key: 'PROJ-12' });
    expect(calls.find((c) => c.path === '/v1/tasks/t1/subtasks')!.query.projectId).toBe('p1'); // required by the API
    expect(data.key).toBe('PROJ-12');
    expect(data.priority).toBe('A1');
    expect(data.subtasks[0].key).toBe('PROJ-13');
    expect(data.comments[0].text).toBe('hello');
    expect(data.pullRequests).toEqual([]);
  });

  it('list_tasks resolves project prefix and state name into a filter, and "me"', async () => {
    const { call, calls } = await setup({
      'GET /v1/projects': () => ({ json: PROJECTS }),
      'GET /v1/projects/p1/task-states': () => ({ json: STATES }),
      'GET /v1/users/me': () => ({ json: { id: 'u1', displayName: 'Me' } }),
      'GET /v1/tasks': () => ({ json: [TASK] }),
    });
    const { data } = await call('list_tasks', { project: 'proj', state: 'doing', assignee: 'me', query: 'login, now' });
    expect(data.count).toBe(1);
    const tasksCall = calls.find((c) => c.path === '/v1/tasks')!;
    expect(tasksCall.query.projectId).toBe('p1'); // required query parameter of GET /tasks
    expect(tasksCall.query.filter).toBe('stateId:eq:s1,assigneeId:eq:u1,title:contains:login  now');
  });

  it('list_tasks needs a project (argument or default)', async () => {
    const none = await setup({ 'GET /v1/projects': () => ({ json: PROJECTS }) });
    const res = await none.call('list_tasks', {});
    expect(res.isError).toBe(true);
    expect(res.text).toContain('project');

    const withDefault = await setup({ 'GET /v1/projects': () => ({ json: PROJECTS }), 'GET /v1/tasks': () => ({ json: [] }) }, { defaultProject: 'PROJ' });
    expect((await withDefault.call('list_tasks', {})).isError).toBe(false);
  });

  it('update_task maps fields, resolves "me" and rejects empty updates', async () => {
    let current: Record<string, any> = { ...TASK };
    const { call, calls } = await setup({
      'GET /v1/users/me': () => ({ json: { id: 'u1' } }),
      'PATCH /v1/tasks/PROJ-12': (_u, body) => {
        current = { ...current, ...body, status: body.status ?? current.status };
        return { json: current };
      },
    });
    const res = await call('update_task', { key: 'PROJ-12', status: 'Review', subState: 'In Progress', assignee: 'me' });
    expect(res.data.status).toBe('Review');
    expect(res.data.subState).toBe('In Progress');
    // The API resets subState when the state changes, so the state goes first and the subState in a second PATCH.
    const patches = calls.filter((c) => c.method === 'PATCH').map((c) => c.body);
    expect(patches).toEqual([{ status: 'Review', assigneeId: 'u1' }, { subState: 'In Progress' }]);

    const empty = await call('update_task', { key: 'PROJ-12' });
    expect(empty.isError).toBe(true);
  });

  it('add_comment resolves the task id before posting', async () => {
    const { call, calls } = await setup({
      'GET /v1/tasks/PROJ-12': () => ({ json: TASK }),
      'POST /v1/items/t1/comments': () => ({ status: 201, json: { id: 'c9' } }),
    });
    const { data } = await call('add_comment', { key: 'PROJ-12', text: 'Done with the fix' });
    expect(data).toEqual({ id: 'c9', task: 'PROJ-12' });
    expect(calls.at(-1)!.body).toEqual({ text: 'Done with the fix' });
  });

  it('log_time posts minutes', async () => {
    const { call, calls } = await setup({
      'GET /v1/tasks/PROJ-12': () => ({ json: TASK }),
      'POST /v1/tasks/t1/log-time': () => ({ status: 201, json: {} }),
    });
    await call('log_time', { key: 'PROJ-12', minutes: 30, note: 'review' });
    expect(calls.at(-1)!.body).toEqual({ durationMinutes: 30, note: 'review' });
  });

  it('create_task uses the default project and sends a default priority; subtasks use the parent', async () => {
    const { call, calls } = await setup(
      {
        'GET /v1/projects': () => ({ json: PROJECTS }),
        'POST /v1/tasks': (_u, body) => ({ status: 201, json: { ...TASK, id: 't9', itemKey: 'PROJ-99', title: body.title } }),
        'GET /v1/tasks/PROJ-12': () => ({ json: TASK }),
        'POST /v1/tasks/t1/subtasks': (_u, body) => ({ status: 201, json: { id: 't10', itemKey: 'PROJ-100', title: body.title } }),
      },
      { defaultProject: 'PROJ' },
    );
    const t = await call('create_task', { title: 'New thing' });
    expect(t.data.key).toBe('PROJ-99');
    expect(calls.find((c) => c.method === 'POST' && c.path === '/v1/tasks')!.body).toMatchObject({ projectId: 'p1', priority: { main: 'C', sub: 1 } });

    const s = await call('create_task', { title: 'Child', parent: 'PROJ-12' });
    expect(s.data.key).toBe('PROJ-100');
    expect(calls.find((c) => c.path === '/v1/tasks/t1/subtasks')!.query.projectId).toBe('p1'); // required by the API
  });

  it('turns API errors into readable tool errors, without leaking the token', async () => {
    const { call } = await setup({ 'GET /v1/tasks/NOPE-1': () => ({ status: 404, json: { error: 'Task not found.' } }) });
    const res = await call('get_task', { key: 'NOPE-1' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('404');
    expect(res.text).toContain('Task not found.');
    expect(res.text).not.toContain('stk_secret');
  });

  it('reports unknown projects with the available ones', async () => {
    const { call } = await setup({ 'GET /v1/projects': () => ({ json: PROJECTS }) });
    const res = await call('list_task_states', { project: 'ZZZ' });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('PROJ (Demo)');
  });

  describe('propose_closure (SIMPL-195)', () => {
    const PROPOSAL = { id: 'cp1', taskId: 't1', target: 'done', status: 'pending', reason: 'Merged in PR #123', evidence: ['PR #123'] };

    it('requires key, target (done | rejected) and reason, and says that the creator confirms', async () => {
      const { client } = await setup({});
      const tool = (await client.listTools()).tools.find((t) => t.name === 'propose_closure')!;
      expect(tool, 'propose_closure is not registered').toBeDefined();
      expect(tool.inputSchema.required).toEqual(expect.arrayContaining(['key', 'target', 'reason']));
      expect(tool.inputSchema.required).not.toContain('evidence');
      expect((tool.inputSchema.properties as any).target.enum).toEqual(['done', 'rejected']);
      expect(tool.description).toMatch(/creator/i);
      expect(tool.description).toMatch(/confirm/i);
    });

    it('resolves the task and posts the proposal to it, answering with the pending proposal', async () => {
      const { call, calls } = await setup({
        'GET /v1/tasks/PROJ-12': () => ({ json: TASK }),
        'POST /v1/tasks/t1/closure-proposals': () => ({ status: 201, json: PROPOSAL }),
      });
      const res = await call('propose_closure', { key: 'PROJ-12', target: 'done', reason: 'Merged in PR #123', evidence: ['PR #123'] });
      expect(res.isError).toBe(false);
      expect(res.data).toMatchObject({ id: 'cp1', target: 'done', status: 'pending', task: 'PROJ-12' });
      expect(typeof res.data.note).toBe('string');
      expect(calls.at(-1)).toMatchObject({ method: 'POST', path: '/v1/tasks/t1/closure-proposals', body: { target: 'done', reason: 'Merged in PR #123', evidence: ['PR #123'] } });
    });

    it('proposes Rejected and leaves evidence out when there is none', async () => {
      const { call, calls } = await setup({
        'GET /v1/tasks/PROJ-12': () => ({ json: TASK }),
        'POST /v1/tasks/t1/closure-proposals': () => ({ status: 201, json: { ...PROPOSAL, target: 'rejected' } }),
      });
      const res = await call('propose_closure', { key: 'PROJ-12', target: 'rejected', reason: 'Duplicate of PROJ-13' });
      expect(res.data.target).toBe('rejected');
      expect(calls.at(-1)!.body).toEqual({ target: 'rejected', reason: 'Duplicate of PROJ-13' });
    });

    it('refuses another target before calling the API', async () => {
      const { call, calls } = await setup({ 'GET /v1/tasks/PROJ-12': () => ({ json: TASK }) });
      const res = await call('propose_closure', { key: 'PROJ-12', target: 'review', reason: 'x' });
      expect(res.isError).toBe(true);
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
    });

    it.each([
      [409, 'This task already has an open closure proposal.'],
      [409, 'The task is already finished.'],
      [422, 'The project has no Done state.'],
    ])('turns the refusal %i of the API into a readable tool error: %s', async (status, error) => {
      const { call } = await setup({
        'GET /v1/tasks/PROJ-12': () => ({ json: TASK }),
        'POST /v1/tasks/t1/closure-proposals': () => ({ status, json: { error } }),
      });
      const res = await call('propose_closure', { key: 'PROJ-12', target: 'done', reason: 'x' });
      expect(res.isError).toBe(true);
      expect(res.text).toContain(String(status));
      expect(res.text).toContain(error);
      expect(res.text).not.toContain('stk_secret');
    });

    it('explains that only agents propose when the token belongs to a person (403)', async () => {
      const { call } = await setup({
        'GET /v1/tasks/PROJ-12': () => ({ json: TASK }),
        'POST /v1/tasks/t1/closure-proposals': () => ({ status: 403, json: { error: 'Only agents propose closures.' } }),
      });
      const res = await call('propose_closure', { key: 'PROJ-12', target: 'done', reason: 'x' });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('403');
      expect(res.text).toContain('Only agents propose closures.');
    });

    it('is not offered in read-only mode', async () => {
      const { client } = await setup({}, { readOnly: true });
      expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('propose_closure');
    });
  });

  it('tells the work-on-task prompt to propose a closure instead of implementing what is done or pointless', async () => {
    const { client } = await setup({});
    const prompt = await client.getPrompt({ name: 'work-on-task', arguments: { key: 'PROJ-12' } });
    const text = (prompt.messages[0]!.content as { text: string }).text;
    expect(text).toContain('propose_closure');
    expect(text).toMatch(/already (done|implemented)|nothing (is )?left|no longer needed/i);
  });

  it('serves the work-on-task prompt', async () => {
    const { client } = await setup({});
    const prompt = await client.getPrompt({ name: 'work-on-task', arguments: { key: 'PROJ-12' } });
    const text = (prompt.messages[0]!.content as { text: string }).text;
    expect(text).toContain('PROJ-12');
    expect(text).toContain('get_task');
  });
});
