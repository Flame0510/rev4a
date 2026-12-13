import type { ClaudeContextStatus } from '@/lib/claude-context-cap';

/** Why the Claude context limit cannot be set: one copy for the route and the agent panel. */
export const CLAUDE_CONTEXT_UNAVAILABLE: Record<NonNullable<ClaudeContextStatus['reason']>, string> = {
  'not-claude': 'This agent is not connected to Claude.',
  'unsupported-version': 'Needs OpenClaw 2026.10.10 or later.',
  'unknown-version': 'Not available for this OpenClaw version yet.',
  'replace-mode': 'The model list of this agent is managed by hand (models.mode replace).',
  'include': 'The configuration of this agent uses $include; set the limit by hand.',
  'invalid-shape': 'The agent’s Anthropic model configuration could not be read safely.',
  'custom-fields': 'This agent has hand-written model settings Rev4a cannot rewrite safely; set the limit by hand.',
  'catalogue-missing': 'The agent’s Anthropic model catalogue is unavailable.',
};
