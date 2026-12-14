export type CreateWarning = {
  step: 'config' | 'runtime' | 'provider' | 'token';
  message: string;
};

export const CREATE_WARNING_MESSAGES: Record<CreateWarning['step'], string> = {
  config: "The agent's workspace or its model and update settings could not be written. Check the model in the agent's Model section; OpenClaw may then show its own update notice, which you can ignore (update agents from Rev4a).",
  runtime: 'Some Rev4a settings (system rules, shared skills, Control UI access) could not be applied. Recreate the agent to apply them again.',
  provider: 'The Rev4a provider could not be written, so the agent cannot use Gateway models yet. Run Sync All Agents on the Gateway page.',
  token: 'The gateway token was changed while the agent was being created and the new one could not be applied. Save the token again on the Agents page (Gateway token, Save & Sync).',
};
