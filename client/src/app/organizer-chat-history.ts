import type { ChatMsg } from './backend.service';
import type { TechniqueDto, OrganizerFileInfo } from './models';
import { isResult, type ArenaResult } from './arena-results';

/** A "Delete X?" card: asked through local control (claude) or the in-app agent's hub (app); state is the operator's answer. */
export type ConfirmState = 'pending' | 'approved' | 'declined' | 'stopped' | 'expired';
export interface ConfirmCard { id: string; via: 'claude' | 'app'; action: string; subject: string; what: string; reason: string; state: ConfirmState; }

/** `context` is the scenario · model label the operator's message was sent with (shown under the bubble). */
/** An 'arena' line can carry the Arena tab it filled (to jump to it), its slot and the try kept in the Prompt library. */
export type ViewItem = { type: 'user' | 'assistant' | 'tool' | 'techniques' | 'file' | 'arena' | 'confirm'; text: string; confirm?: ConfirmCard; reasoning?: string; reasoningOpen?: boolean; techniques?: TechniqueDto[]; file?: OrganizerFileInfo; context?: string; /** a written try whose ticked models (this many) the agent did not set on the Arena */ unset?: number;
  tab?: string; slot?: string; tryId?: number;
  /** The first copy (tab) this write filled: 2 when copy 1 was already launched. */ copy?: number;
  /** An 'arena' line's try: which copies the operator launched, and the latest result of each copy that finished. */
  launched?: number[]; runs?: ArenaResult[] };
export interface AgentConversation {
  id: string;
  title: string;
  titleSource?: 'auto' | 'custom';
  updatedAt: string;
  view: ViewItem[];
  messages: ChatMsg[];
  running: boolean;
  /** Claude Code conversation this chat continues with `--resume`, when the Claude source was used. */
  claudeSessionId?: string;
  /** OpenCode session this chat continues with `--session`, when OpenCode was used. */
  opencodeSessionId?: string;
  /** Challenge folder the chat sits in; '' = a loose chat outside any challenge. Missing on chats saved before folders. */
  challengeSlug?: string;
}
export interface AgentHistory { version: 1; activeId: string; sessions: AgentConversation[]; }

/** Validate saved data before restoring it; never replace unreadable history with an empty save. */
export function readAgentHistory(raw: string | null): AgentHistory | null {
  if (raw === null) return null;
  const data = JSON.parse(raw);
  const str = (v: unknown) => typeof v === 'string';
  const row = (t: any) => t && Number.isInteger(t.id) && ['title', 'summary', 'whenItWorks', 'example', 'tags'].every(k => str(t[k])) && typeof t.builtin === 'boolean';
  const card = (c: any) => c && ['id', 'action', 'subject', 'what', 'reason'].every(k => str(c[k])) && ['claude', 'app'].includes(c.via)
    && ['pending', 'approved', 'declined', 'stopped', 'expired'].includes(c.state);
  const item = (v: any) => v && ['user', 'assistant', 'tool', 'techniques', 'file', 'arena', 'confirm'].includes(v.type) && str(v.text)
    && (v.type !== 'confirm' || card(v.confirm))
    && (v.reasoning === undefined || str(v.reasoning)) && (v.reasoningOpen === undefined || typeof v.reasoningOpen === 'boolean')
    && (v.context === undefined || str(v.context))
    && (v.tab === undefined || str(v.tab)) && (v.slot === undefined || str(v.slot)) && (v.tryId === undefined || Number.isInteger(v.tryId)) && (v.copy === undefined || Number.isInteger(v.copy)) && (v.unset === undefined || Number.isInteger(v.unset))
    && (v.launched === undefined || (Array.isArray(v.launched) && v.launched.every(Number.isInteger))) && (v.runs === undefined || (Array.isArray(v.runs) && v.runs.every(isResult)))
    && (v.type !== 'techniques' || (Array.isArray(v.techniques) && v.techniques.every(row)))
    && (v.type !== 'file' || (v.file && str(v.file.id) && str(v.file.name) && Number.isFinite(v.file.size) && str(v.file.createdAt)));
  const session = (s: any) => s && str(s.id) && str(s.title) && str(s.updatedAt) && typeof s.running === 'boolean'
    && (s.titleSource === undefined || ['auto', 'custom'].includes(s.titleSource))
    && (s.claudeSessionId === undefined || str(s.claudeSessionId))
    && (s.opencodeSessionId === undefined || str(s.opencodeSessionId))
    && (s.challengeSlug === undefined || str(s.challengeSlug))
    && Array.isArray(s.view) && s.view.every(item) && Array.isArray(s.messages)
    && s.messages.every((m: any) => m && ['user', 'assistant'].includes(m.role) && str(m.content));
  if (data?.version !== 1 || !str(data.activeId) || !Array.isArray(data.sessions) || !data.sessions.every(session)
    || new Set(data.sessions.map((s: AgentConversation) => s.id)).size !== data.sessions.length) {
    throw new Error('Invalid agent chat history');
  }
  return data;
}

/** Neutral local title; creating a chat never requires another model request. */
export function sessionTitle(timestamp: string): string {
  const parsed = new Date(timestamp);
  const date = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  return `Session · ${date.toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}`;
}
