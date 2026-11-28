export type CreateWarning = {
  step: 'config' | 'runtime' | 'provider';
  message: string;
};

export const CREATE_WARNING_MESSAGES: Record<CreateWarning['step'], string> = {
  config: "The model and update settings could not be written to the agent. Set the model again from the agent's Model section.",
  runtime: 'Some Rev4a settings (system rules, shared skills, Control UI access) could not be applied. Recreate the agent to apply them again.',
  provider: 'The Rev4a provider could not be written, so the agent cannot use Gateway models yet. Run Sync All Agents on the Gateway page.',
};
