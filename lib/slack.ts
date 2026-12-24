import { mcpToolId, type ToolInfo } from './agent-profile';

export const SLACK_TOOLS = [
  { name: 'list_channels', label: 'List Slack channels', description: 'List public or private channels visible to the Slack bot.' },
  { name: 'read_channel', label: 'Read Slack messages', description: 'Read messages in a channel the Slack bot has joined.' },
  { name: 'send_message', label: 'Send Slack messages', description: 'Post a message or thread reply as the Slack bot.' },
] as const;

export function slackToolCatalog(name: string): ToolInfo[] {
  return SLACK_TOOLS.map(tool => ({ id: mcpToolId(name, tool.name), name: tool.label, description: tool.description, group: 'mcp', available: true }));
}
