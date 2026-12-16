export type ToolRiskLevel =
  | 'interactive'
  | 'read'
  | 'write'
  | 'command_safe'
  | 'command_sensitive'
  | 'network';

export type ToolConcurrencyMode = 'shared' | 'exclusive';

export interface ToolJsonSchemaProperty {
  type: string;
  description?: string;
  enum?: string[];
  items?: ToolJsonSchemaProperty;
  properties?: Record<string, ToolJsonSchemaProperty>;
  required?: string[];
}

export interface ToolJsonSchema {
  type: 'object';
  properties: Record<string, ToolJsonSchemaProperty>;
  required?: string[];
}

export interface LocalToolDefinition {
  name: string;
  description: string;
  defaultRisk: ToolRiskLevel;
  concurrency?: ToolConcurrencyMode;
  parameters: ToolJsonSchema;
}

/**
 * MVP local workspace toolset for Quiet Agent Harness.
 * All file tools are strictly clamped to the active WorkspaceProject.rootPath.
 */
export const MVP_WORKSPACE_TOOLS: LocalToolDefinition[] = [
  {
    name: 'read_file',
    description: 'Read a text file inside the bound local workspace.',
    defaultRisk: 'read',
    concurrency: 'shared',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path.' },
        startLine: { type: 'number', description: 'Optional 1-based start line.' },
        endLine: { type: 'number', description: 'Optional 1-based end line.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_dir',
    description: 'List directory entries inside the bound local workspace.',
    defaultRisk: 'read',
    concurrency: 'shared',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative directory path (default ".").' },
      },
    },
  },
  {
    name: 'grep_search',
    description: 'Search text or regex matches across files in the workspace.',
    defaultRisk: 'read',
    concurrency: 'shared',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search pattern.' },
        path: { type: 'string', description: 'Optional subdirectory to scope search.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a file in the bound local workspace.',
    defaultRisk: 'write',
    concurrency: 'exclusive',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path.' },
        content: { type: 'string', description: 'Full file content.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: 'Apply a targeted text replacement inside an existing workspace file.',
    defaultRisk: 'write',
    concurrency: 'exclusive',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workspace-relative file path.' },
        target: { type: 'string', description: 'Exact existing snippet to replace.' },
        replacement: { type: 'string', description: 'Replacement snippet.' },
      },
      required: ['path', 'target', 'replacement'],
    },
  },
  {
    name: 'run_command',
    description:
      'Execute a shell command in the workspace root directory. Set background: true for long-running builds, tests, dev servers, watchers, or scripts so it returns a taskId immediately and you can periodically inspect output with check_background_task. When OS sandbox isolation is active, commands run inside the workspace sandbox by default; set bypassSandbox: true (with an optional concise bypassReason) only when host execution outside the sandbox is strictly required (always requires explicit user approval).',
    defaultRisk: 'command_sensitive',
    concurrency: 'exclusive',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command string.' },
        background: {
          type: 'boolean',
          description:
            'Optional. Run as a managed background task and return taskId instead of blocking until exit. Use for long-running builds, tests, dev servers, watchers, or scripts so you can continue working and periodically check output progress.',
        },
        label: {
          type: 'string',
          description:
            'Optional short human-readable task name shown in the background task list.',
        },
        timeoutSeconds: {
          type: 'number',
          description:
            'Optional foreground timeout in seconds (5-300, default 30; ignored when background: true).',
        },
        waitSeconds: {
          type: 'number',
          description:
            'Optional startup wait in seconds when background: true (0-15, default 1) to capture startup output or detect immediate errors before returning taskId.',
        },
        bypassSandbox: {
          type: 'boolean',
          description:
            'Optional. Request running this command outside the OS sandbox on the host when network access, host toolchains/sockets, or paths outside the workspace are strictly required. Always requires explicit user approval.',
        },
        bypassReason: {
          type: 'string',
          description:
            'Optional concise reason explaining why this command must run outside the sandbox (displayed in the user approval prompt).',
        },
      },
      required: ['command'],
    },
  },
  {
    name: 'list_background_tasks',
    description:
      'List managed background shell tasks for the current conversation, showing taskId, status, elapsed duration, label, unread output size, and tail preview.',
    defaultRisk: 'read',
    concurrency: 'shared',
    parameters: {
      type: 'object',
      properties: {
        includeCompleted: {
          type: 'boolean',
          description: 'Whether to include completed, failed, or stopped tasks (default true).',
        },
      },
    },
  },
  {
    name: 'check_background_task',
    description:
      'Inspect the latest status and output progress of a background task started with run_command(background: true). Supports optional blocking wait (waitSeconds), regex/substring trigger (waitForPattern), incremental unread output (onlyNew), line tailing (tailLines), and line filtering (filter).',
    defaultRisk: 'read',
    concurrency: 'shared',
    parameters: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'Background task ID returned by run_command(background: true) (e.g. "bg_1").',
        },
        waitSeconds: {
          type: 'number',
          description:
            'Optional seconds to wait for new progress or task completion (0-30, default 0).',
        },
        waitForPattern: {
          type: 'string',
          description:
            'Optional regex or substring pattern to wait for in new output when waitSeconds > 0.',
        },
        onlyNew: {
          type: 'boolean',
          description:
            'When true, return only unread output arrived since the last check (default false).',
        },
        tailLines: {
          type: 'number',
          description:
            'Number of trailing lines to return when onlyNew is false (1-400, default 80).',
        },
        filter: {
          type: 'string',
          description: 'Optional regex or case-insensitive substring filter for output lines.',
        },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'stop_background_task',
    description:
      'Terminate a running background task by taskId (sends SIGTERM followed by SIGKILL if needed) and return its final status and tail output.',
    defaultRisk: 'command_safe',
    concurrency: 'exclusive',
    parameters: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'Background task ID to terminate (e.g. "bg_1").',
        },
      },
      required: ['taskId'],
    },
  },
];
