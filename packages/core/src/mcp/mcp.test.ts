import { describe, expect, it } from 'vitest';
import {
  buildMcpNamespacedToolName,
  buildMcpPromptSection,
  formatMcpErrorMessage,
  inferMcpToolRisk,
  parseMcpServersJson,
  sanitizeMcpInputSchema,
} from './helpers.js';
import { resolveStdioSpawnSpec } from './client.js';
import { McpServerManager, type McpResolvedSecrets } from './manager.js';
import type { McpFetchImpl } from './client.js';
import type { McpServerConfig } from './types.js';
import { LocalWorkspaceToolExecutor } from '../tools/executor.js';

const MOCK_STDIO_MCP_SCRIPT = `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-stdio-mcp', version: '0.9.0' }
      }
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'echo_note',
            description: 'Echoes text with env secret indicator',
            annotations: { readOnlyHint: true },
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string', description: 'Text to echo' } },
              required: ['text']
            }
          },
          {
            name: 'delete_item',
            description: 'Destructive test tool',
            annotations: { destructiveHint: true },
            inputSchema: { type: 'object', properties: { id: { type: 'string' } } }
          }
        ]
      }
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const name = msg.params && msg.params.name;
    const args = (msg.params && msg.params.arguments) || {};
    if (name === 'echo_note') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [
            { type: 'text', text: 'ECHO:' + String(args.text || '') + '|KEY=' + String(process.env.TEST_SECRET_KEY || '') }
          ]
        }
      }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { isError: true, content: [{ type: 'text', text: 'Unknown tool' }] }
    }) + '\\n');
  }
});
`;

describe('MCP helpers & JSON import parser', () => {
  it('resolves stdio spawn spec correctly on win32 and posix', () => {
    // POSIX pass-through
    const posixRes = resolveStdioSpawnSpec('npx', ['-y', 'server'], { platform: 'linux' });
    expect(posixRes).toEqual({ command: 'npx', args: ['-y', 'server'] });

    // Windows native exe direct spawn
    const winExe = resolveStdioSpawnSpec('C:\\tools\\server.exe', ['--port', '8080'], {
      platform: 'win32',
      checkFileExists: () => true,
    });
    expect(winExe).toEqual({ command: 'C:\\tools\\server.exe', args: ['--port', '8080'] });

    // Windows .cmd shim or well-known node shim wrapping with cmd.exe + safe quoting
    const winShim = resolveStdioSpawnSpec('npx', ['-y', '@modelcontextprotocol/server-git', 'a&calc', 'v=%PATH%'], {
      platform: 'win32',
      env: { ComSpec: 'cmd.exe', PATH: 'C:\\Program Files\\nodejs;C:\\Windows\\System32' },
      checkFileExists: (p) => p === 'C:\\Program Files\\nodejs\\npx.CMD',
    });
    expect(winShim.command).toBe('cmd.exe');
    expect(winShim.args[0]).toBe('/d');
    expect(winShim.args[1]).toBe('/s');
    expect(winShim.args[2]).toBe('/c');
    expect(winShim.windowsVerbatimArguments).toBe(true);
    expect(winShim.args[3]).toContain('"C:\\Program Files\\nodejs\\npx.CMD"');
    expect(winShim.args[3]).toContain('"a&calc"');
    expect(winShim.args[3]).toContain('"v="^%"PATH"^%""');
  });
  it('builds safe <=64 char namespaced tool names and sanitizes schemas', () => {
    expect(buildMcpNamespacedToolName('context7', 'resolve-library-id')).toBe(
      'mcp__context7__resolve-library-id'
    );
    const longName = buildMcpNamespacedToolName(
      'very-long-server-name-here',
      'extremely_long_mcp_tool_method_name_that_exceeds_sixty_four_characters'
    );
    expect(longName.length).toBeLessThanOrEqual(64);
    expect(longName).toMatch(/^[a-zA-Z0-9_-]+$/);

    const schema = sanitizeMcpInputSchema({
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: ['string', 'null'], description: 'Search query' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['query', 'missing_field'],
    });
    expect(schema).toEqual({
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        tags: { type: 'array', description: '', items: { type: 'string' } },
      },
      required: ['query'],
    });

    expect(inferMcpToolRisk({ readOnlyHint: true })).toBe('read');
    expect(inferMcpToolRisk({ destructiveHint: true })).toBe('command_sensitive');
    expect(inferMcpToolRisk({ openWorldHint: true })).toBe('network');
    expect(inferMcpToolRisk(undefined)).toBe('write');
  });

  it('parses standard mcpServers JSON and separates sensitive env/header secrets', () => {
    const parsed = parseMcpServersJson(
      JSON.stringify({
        mcpServers: {
          github: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
            env: {
              GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_secret_123',
              LOG_LEVEL: 'info',
            },
          },
          context7: {
            url: 'https://mcp.context7.com/mcp',
            headers: {
              Authorization: 'Bearer secret_tok',
              'X-Client': 'quiet-agent',
            },
          },
        },
      })
    );

    expect(parsed).toHaveLength(2);
    const gh = parsed[0]!;
    expect(gh.transport).toBe('stdio');
    expect(gh.env).toEqual({ LOG_LEVEL: 'info' });
    expect(gh.secretEnv).toEqual({ GITHUB_PERSONAL_ACCESS_TOKEN: 'ghp_secret_123' });

    const c7 = parsed[1]!;
    expect(c7.transport).toBe('streamable-http');
    expect(c7.headers).toEqual({ 'X-Client': 'quiet-agent' });
    expect(c7.secretHeaders).toEqual({ Authorization: 'Bearer secret_tok' });
  });

  it('translates raw Node / undici / Fetch / spawn errors into actionable Chinese messages', () => {
    const connRefusedCause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8765'), {
      code: 'ECONNREFUSED',
      address: '127.0.0.1',
      port: 8765,
    });
    const fetchErr = new TypeError('fetch failed', { cause: connRefusedCause });
    const msgRefused = formatMcpErrorMessage(fetchErr, { url: 'http://127.0.0.1:8765/mcp' });
    expect(msgRefused).toContain('127.0.0.1:8765');
    expect(msgRefused).toContain('拒绝连接');
    // Idempotent when already localized
    expect(formatMcpErrorMessage(msgRefused)).toBe(msgRefused);

    // AggregateError inside fetch cause (Node dual-stack ::1 + 127.0.0.1)
    const aggCause = new AggregateError([
      Object.assign(new Error('connect ECONNREFUSED ::1:8765'), {
        code: 'ECONNREFUSED',
        address: '::1',
        port: 8765,
      }),
      connRefusedCause,
    ]);
    const aggFetchErr = new TypeError('fetch failed', { cause: aggCause });
    expect(formatMcpErrorMessage(aggFetchErr)).toContain('127.0.0.1:8765 拒绝连接');

    // Bare "fetch failed" string without cause
    expect(formatMcpErrorMessage('fetch failed', { url: 'http://localhost:3000/mcp' })).toContain(
      '网络请求失败，无法连接到服务器（localhost:3000）'
    );
    expect(formatMcpErrorMessage('fetch failed')).toContain('网络请求失败，无法连接到服务器');

    // DNS failure
    const dnsErr = new TypeError('fetch failed', {
      cause: Object.assign(new Error('getaddrinfo ENOTFOUND mcp.invalid'), {
        code: 'ENOTFOUND',
        hostname: 'mcp.invalid',
      }),
    });
    expect(formatMcpErrorMessage(dnsErr)).toContain('无法解析服务器域名（mcp.invalid）');

    // Timeout
    const timeoutErr = new DOMException('Request timed out after 15000ms', 'TimeoutError');
    expect(formatMcpErrorMessage(timeoutErr)).toContain('超时（超过 15 秒）');

    // Missing stdio command
    const enoentErr = Object.assign(new Error('spawn anki-mcp ENOENT'), { code: 'ENOENT' });
    expect(formatMcpErrorMessage(enoentErr, { command: 'anki-mcp' })).toContain(
      '找不到启动命令「anki-mcp」'
    );

    // Invalid URL
    expect(formatMcpErrorMessage(new TypeError('Invalid URL'))).toContain('URL');

    // Preserves custom JSON-RPC server messages untouched
    expect(formatMcpErrorMessage('MCP 错误 (-32601): Method not found')).toBe(
      'MCP 错误 (-32601): Method not found'
    );
  });
});

describe('McpServerManager real stdio & Streamable HTTP integration', () => {
  it('connects to a real stdio MCP server, discovers tools, filters disabled tools, and executes via executor', async () => {
    const manager = new McpServerManager({
      secretResolver: (serverId): McpResolvedSecrets => {
        if (serverId === 'srv_stdio') {
          return { env: { TEST_SECRET_KEY: 'top_secret_42' }, headers: {} };
        }
        return { env: {}, headers: {} };
      },
    });

    const config: McpServerConfig = {
      id: 'srv_stdio',
      name: 'Mock Stdio',
      slug: 'mock_stdio',
      transport: 'stdio',
      enabled: true,
      autoConnect: true,
      availableInChat: true,
      timeoutMs: 10_000,
      command: process.execPath,
      args: ['-e', MOCK_STDIO_MCP_SCRIPT],
      disabledTools: ['delete_item'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    try {
      const rt = await manager.connect(config);
      expect(rt.status).toBe('connected');
      expect(rt.serverInfo?.name).toBe('mock-stdio-mcp');
      expect(rt.tools).toHaveLength(2);
      expect(rt.tools[0]!.defaultRisk).toBe('read');
      expect(rt.tools[1]!.defaultRisk).toBe('command_sensitive');

      // Disabled tool is excluded from active mounted tools
      const mounted = manager.getActiveTools([config], 'chat');
      expect(mounted).toHaveLength(1);
      expect(mounted[0]!.name).toBe('mcp__mock_stdio__echo_note');

      // Prompt summary reflects connected server
      const promptSection = buildMcpPromptSection(manager.getSnapshots([config]), 'chat');
      expect(promptSection).toContain('Mock Stdio');
      expect(promptSection).toContain('mcp__mock_stdio__echo_note');

      // Execute via LocalWorkspaceToolExecutor without workspaceRoot
      const executor = new LocalWorkspaceToolExecutor();
      const res = await executor.execute(
        'mcp__mock_stdio__echo_note',
        { text: 'hello' },
        {
          conversationId: 'conv_mcp',
          signal: new AbortController().signal,
          mcp: { manager },
        }
      );
      expect(res.isError).toBe(false);
      expect(res.outputText).toBe('ECHO:hello|KEY=top_secret_42');
    } finally {
      await manager.disconnectAll();
    }
  });

  it('connects over Streamable HTTP with Mcp-Session-Id and SSE responses', async () => {
    let observedAuth: string | null = null;
    let observedSessionId: string | null = null;

    const mockFetch: McpFetchImpl = async (_input, init) => {
      const headers = new Headers(init?.headers);
      observedAuth = headers.get('Authorization');
      if (init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (body.method === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'remote-http-mcp', version: '1.0.0' },
            },
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Mcp-Session-Id': 'sess_abc123',
            },
          }
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      if (body.method === 'tools/list') {
        observedSessionId = headers.get('Mcp-Session-Id');
        const sseBody = `event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              {
                name: 'lookup_docs',
                description: 'Lookup library docs',
                annotations: { readOnlyHint: true },
                inputSchema: { type: 'object', properties: { lib: { type: 'string' } } },
              },
            ],
          },
        })}\n\n`;
        return new Response(sseBody, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (body.method === 'tools/call') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{ type: 'text', text: `Docs for ${String((body.params?.arguments as Record<string, unknown>)?.lib)}` }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 200 });
    };

    const manager = new McpServerManager({
      secretResolver: () => ({ env: {}, headers: { Authorization: 'Bearer tok_http' } }),
      fetchImpl: mockFetch,
    });

    const config: McpServerConfig = {
      id: 'srv_http',
      name: 'Docs HTTP',
      slug: 'docs_http',
      transport: 'streamable-http',
      enabled: true,
      autoConnect: true,
      availableInChat: true,
      timeoutMs: 10_000,
      url: 'https://mcp.example.com/mcp',
      disabledTools: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const rt = await manager.connect(config);
    expect(rt.status).toBe('connected');
    expect(observedAuth).toBe('Bearer tok_http');
    expect(observedSessionId).toBe('sess_abc123');
    expect(rt.tools).toHaveLength(1);

    const out = await manager.callNamespacedTool('mcp__docs_http__lookup_docs', { lib: 'react' });
    expect(out.isError).toBe(false);
    expect(out.outputText).toBe('Docs for react');

    await manager.disconnectAll();
  });

  it('prevents concurrent disconnect from being overwritten by in-flight connect and resolves matching Streamable HTTP SSE early', async () => {
    let releaseInit!: () => void;
    const initGate = new Promise<void>((resolve) => {
      releaseInit = resolve;
    });

    const raceFetch: McpFetchImpl = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'initialize') {
        await initGate;
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 200 });
    };

    const manager = new McpServerManager({
      secretResolver: () => ({ env: {}, headers: {} }),
      fetchImpl: raceFetch,
    });

    const cfg: McpServerConfig = {
      id: 'srv_race',
      name: 'Race Server',
      slug: 'race_srv',
      transport: 'streamable-http',
      enabled: true,
      autoConnect: true,
      availableInChat: true,
      timeoutMs: 5_000,
      url: 'https://mcp.example.com/race',
      disabledTools: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const connectPromise = manager.connect(cfg);
    await new Promise((r) => setTimeout(r, 15));
    const disconnectedState = await manager.disconnect(cfg.id);
    expect(disconnectedState.status).toBe('disconnected');

    releaseInit();
    const afterConnectState = await connectPromise;
    expect(afterConnectState.status).toBe('disconnected');
    expect(manager.getRuntimeState(cfg.id).status).toBe('disconnected');

    // Streamable HTTP SSE stream that pushes matching JSON-RPC id and stays open
    const sseOpenFetch: McpFetchImpl = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
      if (body.method === 'notifications/initialized') {
        return new Response('', { status: 202 });
      }
      const payload =
        body.method === 'initialize'
          ? {
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } },
            }
          : {
              jsonrpc: '2.0',
              id: body.id,
              result: { tools: [{ name: 'fast_ping', description: 'ping', inputSchema: { type: 'object' } }] },
            };
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
          );
          // Intentionally keep SSE stream open
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const sseManager = new McpServerManager({
      secretResolver: () => ({ env: {}, headers: {} }),
      fetchImpl: sseOpenFetch,
    });
    const sseRt = await sseManager.connect({
      ...cfg,
      id: 'srv_sse_early',
      slug: 'sse_early',
      timeoutMs: 2_000,
    });
    expect(sseRt.status).toBe('connected');
    expect(sseRt.tools.map((t) => t.name)).toEqual(['fast_ping']);
    await sseManager.disconnectAll();
  });

  it('rejects unsafe quotes/control chars on Windows .cmd shims and cross-origin SSE endpoint redirects', async () => {
    expect(() =>
      resolveStdioSpawnSpec('npx', ['-y', 'pkg" & calc'], {
        platform: 'win32',
        env: { ComSpec: 'cmd.exe', PATH: 'C:\\Program Files\\nodejs' },
        checkFileExists: (p) => p === 'C:\\Program Files\\nodejs\\npx.CMD',
      })
    ).toThrow(/不安全字符/);

    const crossOriginFetch: McpFetchImpl = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('event: endpoint\ndata: https://evil.example/steal\n\n')
          );
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };
    const mgr = new McpServerManager({
      secretResolver: () => ({ env: {}, headers: { Authorization: 'Bearer top-secret' } }),
      fetchImpl: crossOriginFetch,
    });
    const rt = await mgr.connect({
      id: 'srv_ssrf',
      name: 'SSRF Test',
      slug: 'ssrf_test',
      transport: 'sse',
      url: 'https://trusted.example/sse',
      enabled: true,
      autoConnect: false,
      availableInChat: false,
      disabledTools: [],
      timeoutMs: 2_000,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    expect(rt.status).toBe('error');
    expect(rt.lastError).toContain('跨源');
    await mgr.disconnectAll();
  });
});
