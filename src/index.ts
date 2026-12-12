#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { TasksClient } from './client.js';
import { createServer } from './server.js';

const apiUrl = process.env.TASKS_API_URL?.trim();
const token = process.env.TASKS_API_TOKEN?.trim();

if (!apiUrl || !token) {
  // stdout is reserved for the MCP protocol, so diagnostics go to stderr.
  console.error('tasks-mcp: set TASKS_API_URL (e.g. https://api.example.com/v1) and TASKS_API_TOKEN (stk_… from your profile).');
  process.exit(1);
}

const server = createServer(new TasksClient(apiUrl, token), {
  readOnly: /^(1|true|yes)$/i.test(process.env.TASKS_MCP_READONLY ?? ''),
  defaultProject: process.env.TASKS_DEFAULT_PROJECT?.trim() || undefined,
});

await server.connect(new StdioServerTransport());
