import {
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
  createExtensionRuntime,
  getAgentDir,
  type AgentSession,
  type ResourceLoader,
} from '@earendil-works/pi-coding-agent';
import { SYSTEM_PROMPT, type ChatAgent, type ChatStreamEvent } from './chatContext.js';
import type { ChatStore } from './chatStore.js';

/**
 * 基于 pi coding agent SDK 的对话引擎。
 *
 * - 模型与 API Key 全部走 pi 默认配置（~/.pi/agent/models.json / auth.json），
 *   本项目不复制、不落盘任何密钥。
 * - 关闭所有内置工具（read/bash/edit/write），只把服务器生成的实时市场快照放进提示词，
 *   因此模型无法读写服务器文件或执行命令。
 * - 每轮新建一个内存会话，并带上最近几轮对话，避免市场快照在历史中无限累积。
 */

const CHAT_TIMEOUT_MS = Number(process.env.PT_CHAT_TIMEOUT_MS ?? 120_000);
const MAX_HISTORY_TURNS = 4;

interface Turn {
  question: string;
  answer: string;
}

function createLoader(systemPrompt: string): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

function thinkingLevel(): 'off' | 'low' | 'medium' | 'high' {
  const raw = process.env.PT_CHAT_THINKING;
  return raw === 'off' || raw === 'medium' || raw === 'high' ? raw : 'low';
}

function safeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = raw
    .replace(/sk-[A-Za-z0-9_-]+/g, '***')
    .replace(/Bearer\s+\S+/gi, 'Bearer ***')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 240);
}

async function withTimeout<T>(task: Promise<T>, onTimeout: () => void, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new Error(`AI 响应超时（${Math.round(ms / 1000)} 秒）`));
    }, ms);
  });
  try {
    return await Promise.race([task, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createPiChatAgent(store?: ChatStore): ChatAgent {
  // 没有注入持久化存储时退回进程内历史（主要方便独立调用/测试）
  const histories = new Map<string, Turn[]>();
  let runtimePromise: Promise<ModelRuntime> | null = null;
  let modelPromise: Promise<Awaited<ReturnType<ModelRuntime['getAvailable']>>[number]> | null = null;

  async function getRuntime(): Promise<ModelRuntime> {
    runtimePromise ??= ModelRuntime.create();
    return runtimePromise;
  }

  async function getModel(runtime: ModelRuntime) {
    modelPromise ??= (async () => {
      const wanted = process.env.PT_CHAT_MODEL?.trim();
      if (wanted) {
        const slash = wanted.indexOf('/');
        const provider = slash > 0 ? wanted.slice(0, slash) : '';
        const id = slash > 0 ? wanted.slice(slash + 1) : wanted;
        const model = provider ? runtime.getModel(provider, id) : undefined;
        if (!model) throw new Error(`PT_CHAT_MODEL 指定的模型不存在：${wanted}`);
        console.log(`[ai] 使用模型 ${model.provider}/${model.id}`);
        return model;
      }
      const available = await runtime.getAvailable();
      const model = available[0];
      if (!model) throw new Error('没有可用模型，请检查 ~/.pi/agent/models.json 与密钥配置');
      console.log(`[ai] 使用模型 ${model.provider}/${model.id}`);
      return model;
    })();
    return modelPromise;
  }

  async function createSession(): Promise<AgentSession> {
    const runtime = await getRuntime();
    const model = await getModel(runtime);
    const cwd = process.cwd();
    const agentDir = getAgentDir();
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime: runtime,
      model,
      thinkingLevel: thinkingLevel(),
      resourceLoader: createLoader(SYSTEM_PROMPT),
      sessionManager: SessionManager.inMemory(cwd),
      settingsManager: SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: true, maxRetries: 1 },
      }),
      noTools: 'all',
      tools: [],
    });
    return session;
  }

  async function run(
    userName: string,
    prompt: string,
    question: string | undefined,
    onEvent?: (event: ChatStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<string> {
    const recent = store ? store.recentTurns(userName, MAX_HISTORY_TURNS) : (histories.get(userName) ?? []).slice(-MAX_HISTORY_TURNS);
    const historyBlock = recent.length
      ? `【最近对话】\n${recent.map((t) => `用户：${t.question}\n助手：${t.answer}`).join('\n\n')}\n\n`
      : '';
    const session = await createSession();
    let streamedAnswer = '';
    const unsubscribe = onEvent
      ? session.subscribe((event) => {
          if (event.type !== 'message_update') return;
          const update = event.assistantMessageEvent;
          if (update.type === 'thinking_delta') onEvent({ type: 'thinking', delta: update.delta });
          else if (update.type === 'text_delta') {
            streamedAnswer += update.delta;
            onEvent({ type: 'answer', delta: update.delta });
          }
        })
      : undefined;
    const abort = () => {
      session.abort().catch(() => {});
    };
    const onAbort = () => abort();
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await withTimeout(session.prompt(historyBlock + prompt), abort, CHAT_TIMEOUT_MS);
      const reply = session.getLastAssistantText()?.trim() || streamedAnswer.trim();
      if (!reply) throw new Error('AI 未返回内容');
      // 有持久化存储时由接口层统一落库，避免重复写；内存模式仍然自己记
      if (!store) {
        histories.set(
          userName,
          [...(histories.get(userName) ?? []), { question: question ?? '', answer: reply }].slice(-MAX_HISTORY_TURNS),
        );
      }
      return reply;
    } catch (err) {
      throw new Error(safeError(err));
    } finally {
      unsubscribe?.();
      signal?.removeEventListener('abort', onAbort);
      session.dispose();
    }
  }

  return {
    async ask(userName, prompt, question) {
      return run(userName, prompt, question);
    },

    async stream(userName, prompt, question, onEvent, signal) {
      return run(userName, prompt, question, onEvent, signal);
    },

    async reset(userName) {
      histories.delete(userName);
      store?.clear(userName);
    },

    dispose() {
      histories.clear();
      store?.clearAll();
    },
  };
}