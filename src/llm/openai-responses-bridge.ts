/**
 * OpenAI Responses API 桥接（Bedrock Mantle GPT-5.4/5.5 等仅支持此 API）。
 */

import OpenAI from 'openai';
import type {
  LLMOptions,
  LLMResponse,
  StreamCallback,
  ToolDefinition,
  UnifiedMessage,
} from './types.js';
import { finishToolStream, incompleteToolStream, type ToolFragment } from './stream-tool-calls.js';
import { collapseUnifiedSystemMessages } from './openai-message-utils.js';
import {
  applyReasoningEffortToResponsesParams,
  parseReasoningEffort,
} from './reasoning-effort.js';
import { prepareToolsForChatCompletions } from './tool-offering.js';
import {
  cleanText,
  resolveContentText as resolveText,
} from './text-sanitize.js';

export type OpenAiApiMode = 'chat_completions' | 'responses';

export function resolveOpenAiApiMode(model: string, apiMode?: string): OpenAiApiMode {
  if (apiMode === 'responses' || apiMode === 'chat_completions') return apiMode;
  // Bedrock Mantle 上 OpenAI GPT-5.4/5.5 仅支持 Responses API
  if (/^openai\.gpt-5\.(4|5)$/i.test(model)) return 'responses';
  return 'chat_completions';
}

function convertToResponsesInput(
  messages: UnifiedMessage[],
  _supportsVision: boolean,
  _model: string,
): OpenAI.Responses.ResponseInput {
  const stripped = messages.map((m) => {
    if (m.role === 'assistant' && m.reasoningContent !== undefined) {
      const { reasoningContent: _r, ...rest } = m;
      return rest;
    }
    return m;
  });
  const collapsed = collapseUnifiedSystemMessages(stripped);
  const items: OpenAI.Responses.ResponseInputItem[] = [];

  for (const msg of collapsed) {
    switch (msg.role) {
      case 'system':
        items.push({ role: 'system', content: resolveText(msg.content) });
        break;
      case 'user': {
        if (Array.isArray(msg.content)) {
          const hasImage = msg.content.some((b) => b.type === 'image' && b.imageUrl);
          if (hasImage) {
            const parts: OpenAI.Responses.ResponseInputContent[] = [];
            for (const block of msg.content) {
              if (block.type === 'text' && block.text) {
                parts.push({ type: 'input_text', text: cleanText(block.text) });
              } else if (block.type === 'image' && block.imageUrl) {
                parts.push({
                  type: 'input_image',
                  image_url: block.imageUrl,
                  detail: 'auto',
                });
              }
            }
            items.push({ role: 'user', content: parts });
          } else {
            items.push({ role: 'user', content: resolveText(msg.content) });
          }
        } else {
          items.push({ role: 'user', content: resolveText(msg.content) });
        }
        break;
      }
      case 'assistant': {
        const text = resolveText(msg.content);
        if (text) {
          items.push({ role: 'assistant', content: text });
        }
        if (msg.toolCalls?.length) {
          for (const tc of msg.toolCalls) {
            items.push({
              type: 'function_call',
              call_id: tc.id,
              name: tc.name,
              arguments: JSON.stringify(tc.arguments),
            });
          }
        }
        break;
      }
      case 'tool':
        if (msg.toolCallId) {
          items.push({
            type: 'function_call_output',
            call_id: msg.toolCallId,
            output: resolveText(msg.content),
          });
        }
        break;
      default:
        items.push({ role: 'user', content: resolveText(msg.content) });
        break;
    }
  }

  return items;
}

function convertResponsesTools(tools: ToolDefinition[]): OpenAI.Responses.FunctionTool[] {
  return tools.map((tool) => ({
    type: 'function' as const,
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    strict: false,
  }));
}

function buildResponsesParams(
  messages: UnifiedMessage[],
  options: LLMOptions,
  model: string,
  defaultParams: Record<string, unknown>,
  supportsVision: boolean,
  stream: boolean,
  promptCacheKey?: string,
): OpenAI.Responses.ResponseCreateParams {
  const resolvedModel = options.model || model;
  const params: Record<string, unknown> = {
    model: resolvedModel,
    input: convertToResponsesInput(messages, supportsVision, resolvedModel),
    stream,
  };

  if (defaultParams.temperature !== undefined) params.temperature = defaultParams.temperature;
  if (defaultParams.maxTokens !== undefined) params.max_output_tokens = defaultParams.maxTokens;
  if (defaultParams.topP !== undefined) params.top_p = defaultParams.topP;

  if (options.temperature !== undefined) params.temperature = options.temperature;
  if (options.maxTokens !== undefined) params.max_output_tokens = options.maxTokens;
  if (options.topP !== undefined) params.top_p = options.topP;

  const prepared = prepareToolsForChatCompletions(options.tools);
  if (prepared?.length) {
    params.tools = convertResponsesTools(prepared);
  }

  applyReasoningEffortToResponsesParams(params, parseReasoningEffort(options.reasoningEffort));

  if (promptCacheKey) params.prompt_cache_key = promptCacheKey;

  return params as OpenAI.Responses.ResponseCreateParams;
}

function extractReasoningFromOutput(
  output: OpenAI.Responses.ResponseOutputItem[],
): string | undefined {
  const parts: string[] = [];
  for (const item of output) {
    if (item.type !== 'reasoning') continue;
    const reasoning = item as OpenAI.Responses.ResponseReasoningItem;
    if (reasoning.content) {
      for (const c of reasoning.content) {
        if (c.text) parts.push(c.text);
      }
    }
    for (const s of reasoning.summary) {
      if (s.text) parts.push(s.text);
    }
  }
  return parts.length > 0 ? parts.join('') : undefined;
}

/** A Responses terminal frame carries the entire authoritative output. Never
 * assemble executable arguments from speculative deltas or failed responses. */
function convertResponsesResponse(
  response: OpenAI.Responses.Response,
  providerName: string,
): LLMResponse {
  const truncated = response.status === 'incomplete' && response.incomplete_details?.reason === 'max_output_tokens';
  if ((response.status !== 'completed' && !truncated) || response.error || !Array.isArray(response.output)) {
    throw incompleteToolStream();
  }
  const calls = new Map<number, ToolFragment>();
  let content = '';
  for (const item of response.output) {
    if (item.type === 'message') {
      for (const part of item.content) if (part.type === 'output_text') content += part.text;
    }
    if (item.type !== 'function_call' || truncated) continue;
    if ((item.status && item.status !== 'completed') || !item.call_id?.trim() ||
        !item.name?.trim() || !item.arguments?.trim()) throw incompleteToolStream();
    calls.set(calls.size, {id:item.call_id, name:item.name, json:item.arguments});
  }
  const toolCalls = finishToolStream(calls, 'stop');
  const reasoningContent = extractReasoningFromOutput(response.output);
  const usage = response.usage;

  return {
    content: content || response.output_text || '',
    reasoningContent,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    usage: {
      inputTokens: usage?.input_tokens ?? 0,
      outputTokens: usage?.output_tokens ?? 0,
      totalTokens: usage?.total_tokens ?? 0,
      provider: providerName,
      cacheReadTokens: usage?.input_tokens_details?.cached_tokens ?? undefined,
    },
    finishReason: truncated ? 'length' : toolCalls.length ? 'tool_calls' : 'stop',
  };
}

export async function responsesChat(
  client: OpenAI,
  messages: UnifiedMessage[],
  options: LLMOptions,
  ctx: {
    providerName: string;
    model: string;
    defaultParams: Record<string, unknown>;
    supportsVision: boolean;
    reqOpts: { signal?: AbortSignal; timeout: number; headers?: Record<string, string> };
    promptCacheKey?: string;
  },
): Promise<LLMResponse> {
  const params = buildResponsesParams(
    messages,
    options,
    ctx.model,
    ctx.defaultParams,
    ctx.supportsVision,
    false,
    ctx.promptCacheKey,
  );
  const response = await client.responses.create(
    params as OpenAI.Responses.ResponseCreateParamsNonStreaming,
    ctx.reqOpts,
  );
  return convertResponsesResponse(response, ctx.providerName);
}

export async function responsesStream(
  client: OpenAI,
  messages: UnifiedMessage[],
  callback: StreamCallback,
  options: LLMOptions,
  ctx: {
    providerName: string;
    model: string;
    defaultParams: Record<string, unknown>;
    supportsVision: boolean;
    reqOpts: { signal?: AbortSignal; timeout: number; headers?: Record<string, string> };
    promptCacheKey?: string;
    onStreamActivity?: () => void;
  },
): Promise<LLMResponse> {
  const params = buildResponsesParams(
    messages,
    options,
    ctx.model,
    ctx.defaultParams,
    ctx.supportsVision,
    true,
    ctx.promptCacheKey,
  );
  const stream = await client.responses.create(
    { ...params, stream: true } as OpenAI.Responses.ResponseCreateParamsStreaming,
    ctx.reqOpts,
  );

  let final: LLMResponse | undefined;
  let fullContent = '';
  let reasoningContent = '';
  for await (const event of stream) {
    ctx.onStreamActivity?.();
    if (final) throw incompleteToolStream();
    if (event.type === 'response.output_text.delta' && event.delta) {
      fullContent += event.delta;
      callback(event.delta, false);
    } else if (event.type === 'response.reasoning_text.delta' && event.delta) {
      reasoningContent += event.delta;
      callback({ channel: 'reasoning', delta: event.delta }, false);
    } else if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      if (event.type !== 'response.' + event.response.status) throw incompleteToolStream();
      final = convertResponsesResponse(event.response, ctx.providerName);
    } else if (event.type === 'response.failed' || event.type === 'error') {
      throw incompleteToolStream();
    }
  }
  if (!final) throw incompleteToolStream();
  callback('', true);
  return {
    ...final,
    content: final.content || fullContent,
    reasoningContent: final.reasoningContent || reasoningContent || undefined,
  };
}
