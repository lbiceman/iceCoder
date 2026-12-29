import { AsyncLocalStorage } from 'node:async_hooks';

type Confirm = (name: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<boolean>;

// A shared MCP connection can handle multiple sessions concurrently. Never
// attach a session's UI callback, answer or opaque state to the connection.
const prompts = new AsyncLocalStorage<Confirm | undefined>();
export function withMcpInput<T>(confirm: Confirm | undefined, run: () => T) {
  return prompts.run(confirm, run);
}

export function canPromptMcp() {
  return !!prompts.getStore();
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function label(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit
    && !/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(value);
}

// The UI can consent to sending a single true value. No free text, URLs,
// credentials, model-generated values or implicit defaults are accepted.
export async function confirmMcpInput(server: string, tool: string, result: Record<string, unknown>, signal?: AbortSignal) {
  const confirm = prompts.getStore();
  const { inputRequests, requestState } = result;
  if (!confirm || !record(inputRequests) || Object.keys(inputRequests).length !== 1 ||
      (requestState !== undefined && (typeof requestState !== 'string' || requestState.length > 16384))) return;
  const [[id, input]] = Object.entries(inputRequests);
  if (!label(id, 128) || !record(input) || input.method !== 'elicitation/create' || !record(input.params)) return;
  const { mode, message, requestedSchema: schema } = input.params;
  if ((mode !== undefined && mode !== 'form') || !label(message, 1000) || !record(schema) ||
      schema.type !== 'object' || !record(schema.properties) || Object.keys(schema.properties).length !== 1) return;
  const [[field, spec]] = Object.entries(schema.properties);
  if (!/^[\p{L}\p{N}_.-]{1,80}$/u.test(field) || !record(spec) || spec.type !== 'boolean' ||
      (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some(k => k !== field))) ||
      Object.keys(spec).some(k => !['title','description','type','default'].includes(k))) return;
  const details = [spec.title, spec.description].filter(v => v !== undefined);
  if (!details.every(v => label(v, 400)) || signal?.aborted) return;
  const approved = await confirm('mcp_input', { server, tool, message, details, field }, signal).catch(() => false);
  if (!approved || signal?.aborted) return false;
  return { requestState, inputResponses: { [id]: { action: 'accept', content: { [field]: true } } } };
}
