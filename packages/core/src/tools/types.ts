export type ToolRiskLevel =
  | 'interactive'
  | 'read'
  | 'write'
  | 'command_safe'
  | 'command_sensitive'
  | 'network';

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
      'Execute a shell command in the workspace root directory. When OS sandbox isolation is active, commands run inside the workspace sandbox by default; set bypassSandbox: true (with an optional concise bypassReason) only when host execution outside the sandbox is strictly required (always requires explicit user approval).',
    defaultRisk: 'command_sensitive',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command string.' },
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
];
