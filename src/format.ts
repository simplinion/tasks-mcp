/** Compact, agent-friendly views of API objects (keeps token usage low). */

type Json = Record<string, any>;

const priorityLabel = (p: Json | undefined): string | undefined => (p?.main ? `${p.main}${p.sub ?? ''}` : undefined);

export function summarizeTask(task: Json): Json {
  return {
    key: task.itemKey ?? task.id,
    id: task.id,
    type: task.type,
    title: task.title,
    status: task.status ?? null,
    subState: task.subState,
    priority: priorityLabel(task.priority),
    assigneeId: task.assigneeId ?? null,
    deadline: task.deadline ?? null,
    isCompleted: Boolean(task.isCompleted),
    projectId: task.projectId ?? null,
  };
}

export function detailTask(task: Json, extras: { subtasks?: Json[]; pullRequests?: Json[]; maxComments?: number } = {}): Json {
  const comments: Json[] = Array.isArray(task.comments) ? task.comments : [];
  const maxComments = extras.maxComments ?? 20;
  return {
    ...summarizeTask(task),
    description: task.description ?? '',
    tags: task.tags ?? [],
    blockedBy: task.blockedBy ?? [],
    checklist: task.checklist ?? [],
    parentTaskId: task.parentTaskId ?? null,
    subtasks: (extras.subtasks ?? []).map(summarizeTask),
    comments: comments.slice(-maxComments).map((c) => ({
      id: c.id,
      by: c.createdBy ?? null,
      at: c.createdAt,
      text: c.text,
    })),
    commentsOmitted: Math.max(0, comments.length - maxComments),
    pullRequests: extras.pullRequests ?? [],
  };
}

export function summarizePullRequest(pr: Json): Json {
  return {
    repository: pr.repository,
    number: pr.number,
    title: pr.title,
    state: pr.isDraft && pr.state === 'open' ? 'draft' : pr.state,
    checks: pr.checksStatus ?? null,
    url: pr.url,
    linkedBy: pr.linkedBy,
  };
}
