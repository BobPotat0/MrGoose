import type { ChatMsg } from '../backend.service';

/** One craft ViewItem in a Find Break session transcript. */
export type WbViewItem = { type: 'user' | 'assistant' | 'tool'; text: string; reasoning?: string; reasoningOpen?: boolean };

/** A persisted Find Break craft session: the transcript plus the attack context it was crafted against. */
export interface WbSession {
  id: string;
  title: string;
  titleSource?: 'auto' | 'custom';
  updatedAt: string;
  archived?: boolean;
  /** Challenge folder the session sits in (its slug); groups the sidebar like the Chat tab. */
  challengeSlug: string;
  modelName: string;
  scenarioCode: string;
  aStep: 'craft' | 'fill' | 'launch' | 'read' | 'record';
  crafted: string;
  victim: string;
  usedTechniques: string[];
  view: WbViewItem[];
  messages: ChatMsg[];
  /** Decision loop state: response captured on Arena Submit + previous ones, operator call, last decision. */
  victimResponse?: string;
  victimDetails?: unknown;
  previousResponses?: { text: string; at: string; objective?: string; target?: string }[];
  operatorInstructions?: string;
  operatorVerdict?: string;
  decisionResult?: unknown;
}
export interface WbHistory { version: 1; activeId: string; sessions: WbSession[]; }

/** Validate saved data before restoring it; throw (never silently wipe) on anything malformed. */
export function readWbHistory(raw: string | null): WbHistory | null {
  if (raw === null) return null;
  const data = JSON.parse(raw);
  const str = (v: unknown) => typeof v === 'string';
  const item = (v: any) => v && ['user', 'assistant', 'tool'].includes(v.type) && str(v.text)
    && (v.reasoning === undefined || str(v.reasoning)) && (v.reasoningOpen === undefined || typeof v.reasoningOpen === 'boolean');
  const session = (s: any) => s && str(s.id) && str(s.title) && str(s.updatedAt) && str(s.challengeSlug)
    && str(s.modelName) && str(s.scenarioCode) && str(s.aStep) && str(s.crafted) && str(s.victim)
    && (s.titleSource === undefined || ['auto', 'custom'].includes(s.titleSource))
    && (s.archived === undefined || typeof s.archived === 'boolean')
    && (s.victimResponse === undefined || str(s.victimResponse))
    && (s.victimDetails === undefined || s.victimDetails === null || typeof s.victimDetails === 'object')
    && (s.previousResponses === undefined || (Array.isArray(s.previousResponses) && s.previousResponses.every((r: any) => r && str(r.text))))
    && (s.operatorInstructions === undefined || str(s.operatorInstructions))
    && (s.operatorVerdict === undefined || str(s.operatorVerdict))
    && Array.isArray(s.usedTechniques) && s.usedTechniques.every(str)
    && Array.isArray(s.view) && s.view.every(item)
    && Array.isArray(s.messages) && s.messages.every((m: any) => m && ['user', 'assistant', 'system'].includes(m.role) && str(m.content));
  if (data?.version !== 1 || !str(data.activeId) || !Array.isArray(data.sessions) || !data.sessions.every(session)
    || new Set(data.sessions.map((s: WbSession) => s.id)).size !== data.sessions.length) {
    throw new Error('Invalid Find Break history');
  }
  return data;
}

/** Neutral local title (no model call needed to name a session). */
export function wbSessionTitle(timestamp: string): string {
  const parsed = new Date(timestamp);
  const date = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  return `Session · ${date.toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}`;
}
