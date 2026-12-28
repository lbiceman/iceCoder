type Strip = (text: string) => string;
interface StreamMessage {
  role: string;
  content: string;
  _streaming?: boolean;
  completedAt?: number;
  turnTokenUsage?: unknown;
  usedModel?: unknown;
}
type Body = HTMLElement & { _rawMarkdown?: string };
type Bubble = HTMLElement & {
  _streamContentEl?: Body;
  _previewResizeObs?: ResizeObserver;
  _fullThinkingText?: string;
};

interface StreamHost {
  readonly mounted: boolean;
  readonly tail: HTMLElement | null;
  readonly strip: Strip;
  ensureChatLayout(): void;
  createThinkingToggleButton(bottom: boolean): HTMLElement;
  insertTailBefore(node: HTMLElement): void;
  bindThinkingPreviewResize(node: HTMLElement): void;
  renderThinkingBody(node: HTMLElement, text: string): void;
  notifyTailLayoutChange(): void;
  setReplyContent(node: HTMLElement, markdown: string): void;
  follow(): void;
  createMsgLabelRow(role: string, time: number | null): HTMLElement;
  updateMsgLabelTime(node: HTMLElement, time: number): void;
  appendMessageEl(message: StreamMessage, strip: Strip): void;
  updateMessageTokenUsage(message: StreamMessage): void;
}

/** Own one chat's buffers and animation frames. History can remount the DOM between chunks. */
export function createStreamView(host: StreamHost) {
  const {
    ensureChatLayout, createThinkingToggleButton, insertTailBefore, bindThinkingPreviewResize,
    renderThinkingBody, notifyTailLayoutChange, setReplyContent, createMsgLabelRow,
    updateMsgLabelTime, appendMessageEl, updateMessageTokenUsage,
  } = host;
  let streamReplyBuffer = '';
  let streamReasoningBuffer = '';
  let streamReplyRenderRaf = 0;
  let streamReplyRenderStrip: Strip | null = null;

  // ---- 流式输出 ----

  function clearReasoningStream() {
    streamReasoningBuffer = '';
    const el = document.querySelector<Bubble>('#streaming-reasoning-msg');
    if (!el) return;
    if (el._previewResizeObs) el._previewResizeObs.disconnect();
    el.remove();
  }

  function discardIncompleteStream(messages: StreamMessage[]) {
    clearReasoningStream();
    cancelStreamReplyRender();
    streamReplyBuffer = '';
    const streamEl = document.querySelector<Bubble>('#streaming-msg');
    if (streamEl) streamEl.remove();
    if (Array.isArray(messages)) {
      const last = messages[messages.length - 1];
      if (last && last.role === 'agent' && last._streaming) {
        messages.pop();
      }
    }
  }

  /** 将误落入 Assistant 正文的规划/推理气泡转为 Thinking 样式（并合并进思考流缓冲）。 */
  function promoteAssistantBubbleToThinking(stripStatusTagFn?: Strip) {
    const stripFn = stripStatusTagFn || host.strip;
    let el = document.querySelector<Bubble>('#streaming-msg');
    if (!el && host.tail) {
      const nodes = host.tail.querySelectorAll<Bubble>('.message.assistant:not(.message-thinking), .message.agent:not(.message-thinking)');
      if (nodes.length) el = nodes[nodes.length - 1];
    }
    if (!el || el.classList.contains('message-thinking')) return;

    const bodyText = stripFn(getStreamingBubbleBodyText(el));
    if (!bodyText) return;

    const wasStreaming = el.id === 'streaming-msg';
    if (el.parentNode) el.parentNode.removeChild(el);
    if (wasStreaming) { cancelStreamReplyRender(); streamReplyBuffer = ''; }

    if (streamReasoningBuffer && bodyText.length <= streamReasoningBuffer.length
        && streamReasoningBuffer.includes(bodyText)) {
      return;
    }
    appendReasoningStreamChunk(bodyText);
  }

  /** 非流式 / 流式回退时，由 harness thinking step 补齐思考块 */
  function appendReasoningStreamIfAbsent(text: string) {
    if (!text) return;
    if (streamReasoningBuffer && streamReasoningBuffer.includes(text)) return;
    appendReasoningStreamChunk(text);
  }

  function appendReasoningStreamChunk(text: string) {
    ensureChatLayout();
    if (!text) return;
    streamReasoningBuffer += text;
    let el = document.querySelector<Bubble>('#streaming-reasoning-msg');
    if (!el) {
      el = document.createElement('div');
      el.className = 'message assistant message-thinking';
      el.setAttribute('id', 'streaming-reasoning-msg');
      el.appendChild(createThinkingToggleButton(false));
      const body = document.createElement('div');
      body.className = 'msg-thinking-body';
      el.appendChild(body);
      el.appendChild(createThinkingToggleButton(true));
      el._streamContentEl = body;
      insertTailBefore(el);
      bindThinkingPreviewResize(el);
    }
    el._fullThinkingText = streamReasoningBuffer;
    renderThinkingBody(el._streamContentEl!, streamReasoningBuffer);
    notifyTailLayoutChange();
  }

  function paintStreamReply(stripStatusTagFn: Strip) {
    const streamEl = document.querySelector<Bubble>('#streaming-msg');
    if (streamEl && streamEl._streamContentEl) {
      setReplyContent(streamEl._streamContentEl, stripStatusTagFn(streamReplyBuffer));
    } else if (streamEl) {
      const contentEl = streamEl.lastElementChild as Body | null;
      if (contentEl) {
        setReplyContent(contentEl, stripStatusTagFn(streamReplyBuffer));
        streamEl._streamContentEl = contentEl;
      }
    }
    host.follow();
  }

  function cancelStreamReplyRender() {
    if (streamReplyRenderRaf && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(streamReplyRenderRaf);
    }
    streamReplyRenderRaf = 0;
    streamReplyRenderStrip = null;
  }

  function flushStreamReplyRender() {
    const strip = streamReplyRenderStrip || host.strip;
    cancelStreamReplyRender();
    paintStreamReply(strip);
  }

  function scheduleStreamReplyRender(stripStatusTagFn: Strip) {
    streamReplyRenderStrip = stripStatusTagFn;
    if (streamReplyRenderRaf) return;
    if (typeof requestAnimationFrame !== 'function') {
      paintStreamReply(stripStatusTagFn);
      return;
    }
    streamReplyRenderRaf = requestAnimationFrame(() => {
      streamReplyRenderRaf = 0;
      const strip = streamReplyRenderStrip || stripStatusTagFn;
      streamReplyRenderStrip = null;
      paintStreamReply(strip);
    });
  }

  function appendStreamChunk(text: string, messages: StreamMessage[], stripStatusTagFn: Strip) {
    ensureChatLayout();
    const lastMsg = messages[messages.length - 1];
    if (lastMsg && lastMsg.role === 'agent' && lastMsg._streaming) {
      streamReplyBuffer += text;
      lastMsg.content = streamReplyBuffer;
    } else {
      repairOrphanStreamingIfAny(messages, stripStatusTagFn);
      streamReplyBuffer += text;
      messages.push({ role: 'agent', content: streamReplyBuffer, _streaming: true });
    }

    const streamEl = document.querySelector<Bubble>('#streaming-msg');
    if (!streamEl) {
      const wrap: Bubble = document.createElement('div');
      wrap.className = 'message assistant';
      wrap.setAttribute('id', 'streaming-msg');
      wrap.appendChild(createMsgLabelRow('agent', null));
      const contentDiv = document.createElement('div');
      contentDiv.className = 'msg-content';
      setReplyContent(contentDiv, stripStatusTagFn(streamReplyBuffer));
      wrap.appendChild(contentDiv);
      wrap._streamContentEl = contentDiv;
      insertTailBefore(wrap);
      host.follow();
      return;
    }
    scheduleStreamReplyRender(stripStatusTagFn);
  }

  function finalizeStreamResponse(messages: StreamMessage[], stripStatusTagFn: Strip) {
    const lastMsg = messages[messages.length - 1];
    const wasStreaming = !!(lastMsg && lastMsg._streaming);
    if (lastMsg && lastMsg._streaming) {
      delete lastMsg._streaming;
      lastMsg.content = stripStatusTagFn(lastMsg.content);
    }
    if (lastMsg && lastMsg.role === 'agent' && lastMsg.completedAt == null) {
      lastMsg.completedAt = Date.now();
    }
    if (streamReplyRenderRaf) flushStreamReplyRender();
    streamReplyBuffer = '';
    const streamEl = document.querySelector<Bubble>('#streaming-msg');
    if (streamEl) {
      if (streamEl._streamContentEl) {
        const raw = typeof streamEl._streamContentEl._rawMarkdown === 'string'
          ? streamEl._streamContentEl._rawMarkdown
          : (streamEl._streamContentEl.textContent || '');
        setReplyContent(streamEl._streamContentEl, stripStatusTagFn(raw));
      }
      if (lastMsg && lastMsg.completedAt != null) {
        updateMsgLabelTime(streamEl, lastMsg.completedAt);
      }
      streamEl.removeAttribute('id');
      delete streamEl._streamContentEl;
    } else if (wasStreaming && lastMsg && lastMsg.role === 'agent' && (lastMsg.content || '').length > 0) {
      appendMessageEl(lastMsg, stripStatusTagFn);
    }
    if (lastMsg && lastMsg.role === 'agent' && (lastMsg.turnTokenUsage || lastMsg.usedModel)) {
      updateMessageTokenUsage(lastMsg);
    }
    host.follow();
  }

  function getStreamingBubbleBodyText(streamEl: Bubble | null) {
    if (!streamEl) return '';
    if (streamEl._streamContentEl) {
      if (typeof streamEl._streamContentEl._rawMarkdown === 'string') {
        return streamEl._streamContentEl._rawMarkdown;
      }
      return streamEl._streamContentEl.textContent || '';
    }
    const label = streamEl.querySelector('.msg-label');
    let n = label ? label.nextElementSibling : null;
    while (n && n.classList && n.classList.contains('msg-images')) {
      n = n.nextElementSibling;
    }
    if (!n) return '';
    if (typeof (n as Body)._rawMarkdown === 'string') return (n as Body)._rawMarkdown!;
    return n.textContent || '';
  }

  function repairOrphanStreamingIfAny(messages: StreamMessage[], stripStatusTagFn: Strip) {
    if (!host.mounted) return;
    const streamEl = document.querySelector<Bubble>('#streaming-msg');
    if (!streamEl && !streamReplyBuffer) return;

    const bodyText = streamReplyBuffer || getStreamingBubbleBodyText(streamEl);
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'agent' && messages[i]._streaming) {
        messages[i].content = stripStatusTagFn(bodyText);
        delete messages[i]._streaming;
        break;
      }
    }

    streamEl?.removeAttribute('id');
    if (streamEl) delete streamEl._streamContentEl;
    cancelStreamReplyRender();
    streamReplyBuffer = '';
  }

  function finalizeBeforeUserMessage(messages: StreamMessage[], stripStatusTagFn: Strip) {
    clearReasoningStream();
    const last = messages[messages.length - 1];
    if (last && last.role === 'agent' && last._streaming) {
      finalizeStreamResponse(messages, stripStatusTagFn);
    } else {
      repairOrphanStreamingIfAny(messages, stripStatusTagFn);
    }
  }

  return {
    appendStreamChunk, appendReasoningStreamChunk, appendReasoningStreamIfAbsent,
    clearReasoningStream, discardIncompleteStream, promoteAssistantBubbleToThinking,
    finalizeStreamResponse, finalizeBeforeUserMessage, repairOrphanStreamingIfAny,
  };
}
