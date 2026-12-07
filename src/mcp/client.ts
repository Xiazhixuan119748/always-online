import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { tool, jsonSchema, type CoreTool } from 'ai';
import type { SourcesConfig } from '../config/index.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('mcp-manager');

interface ConnectedMcpServer {
  name: string;
  client: Client;
  tools: Record<string, CoreTool>;
}

/**
 * Dynamic MCP Client Manager.
 * Connects to any stdio MCP servers configured in `config/sources.yaml`
 * and exposes their tools cleanly to the Vercel AI SDK harness.
 */
export class McpManager {
  private servers: ConnectedMcpServer[] = [];

  async connectAll(configs: SourcesConfig['mcpServers']): Promise<void> {
    for (const cfg of configs) {
      await this.connectSingle(cfg);
    }
  }

  async connectSingle(cfg: SourcesConfig['mcpServers'][number]): Promise<boolean> {
    if (this.servers.some((s) => s.name === cfg.name)) {
      return true;
    }
    try {
      const transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args,
        env: { ...process.env, ...(cfg.env ?? {}) } as Record<string, string>,
      });
      const client = new Client({
        name: 'always-online',
        version: '0.1.0',
      });
      await client.connect(transport);
      const listed = await client.listTools();
      const tools: Record<string, CoreTool> = {};

      for (const t of listed.tools) {
        const namespaced = `mcp_${cfg.name}_${t.name}`;
        tools[namespaced] = tool({
          description: `[MCP:${cfg.name}] ${t.description ?? t.name}`,
          parameters: jsonSchema(t.inputSchema as Parameters<typeof jsonSchema>[0]),
          execute: async (args) => {
            const res = await client.callTool({
              name: t.name,
              arguments: (args ?? {}) as Record<string, unknown>,
            });
            return JSON.stringify(res.content);
          },
        });
      }

      this.servers.push({ name: cfg.name, client, tools });
      log.info(`Connected MCP server "${cfg.name}" (${Object.keys(tools).length} tools)`);
      return true;
    } catch (err) {
      log.error(`Failed to connect MCP server "${cfg.name}"`, { error: String(err) });
      return false;
    }
  }

  async disconnect(name: string): Promise<void> {
    const idx = this.servers.findIndex((s) => s.name === name);
    if (idx === -1) return;
    const [srv] = this.servers.splice(idx, 1);
    try {
      await srv.client.close();
    } catch {
      // ignore close errors
    }
    log.info(`Disconnected MCP server "${name}"`);
  }

  getAiSdkTools(): Record<string, CoreTool> {
    const merged: Record<string, CoreTool> = {};
    for (const srv of this.servers) {
      Object.assign(merged, srv.tools);
    }
    return merged;
  }

  async closeAll(): Promise<void> {
    for (const srv of this.servers) {
      try {
        await srv.client.close();
      } catch {
        // ignore close errors on shutdown
      }
    }
    this.servers = [];
  }
}
