// Friendly, non-technical labels for the tool-call activity shown in the chat transcripts.
// Keep the UI free of raw tool names like "list_prompts".
const LABELS: Record<string, string> = {
  // session files
  create_file: 'Saving a file', list_files: 'Looking through files', read_file: 'Reading a file',
  // prompt library
  list_prompts: 'Browsing the prompt library', create_prompt: 'Saving a prompt', update_prompt: 'Updating a prompt',
  set_prompt_followups: 'Setting follow-up turns', delete_prompt: 'Deleting a prompt', duplicate_prompt: 'Duplicating a prompt',
  create_folder: 'Creating a folder', list_folders: 'Browsing folders', rename_folder: 'Renaming a folder', delete_folder: 'Deleting a folder', move_prompt: 'Moving a prompt',
  // techniques
  list_techniques: 'Browsing techniques', show_techniques: 'Showing the technique library', create_technique: 'Saving a technique', update_technique: 'Updating a technique', delete_technique: 'Deleting a technique', reset_techniques: 'Restoring built-in techniques',
  list_technique_tags: 'Browsing technique tags', save_technique_tag: 'Saving a tag', delete_technique_tag: 'Deleting a tag',
  // knowledge base
  list_docs: 'Browsing the knowledge base', read_doc: 'Reading a knowledge doc', list_knowledge: 'Reading operator notes', add_knowledge: 'Adding an operator note', delete_knowledge: 'Deleting a note',
  // challenges / scenarios
  list_challenges: 'Browsing challenges', get_challenge: 'Reading a challenge', create_challenge: 'Creating a challenge', update_challenge: 'Updating a challenge', delete_challenge: 'Deleting a challenge',
  create_scenario: 'Adding a scenario', update_scenario: 'Updating a scenario', delete_scenario: 'Deleting a scenario', set_markers: 'Setting markers', list_models: 'Browsing models',
  // recon / verdicts / dossier
  get_dossier: 'Reading the dossier', record_dossier: 'Recording recon', set_verdict: 'Setting a verdict', set_dossier_meta: 'Updating dossier settings',
  delete_dossier_fact: 'Removing a recon fact', delete_dossier_tool: 'Removing a recon tool', delete_dossier_injection: 'Removing an injection',
  list_dossier: 'Reading the dossier', list_injections: 'Reading injections', inspect_injection: 'Inspecting an injection', list_tool_calls: 'Reading tool calls', inspect_tool_call: 'Inspecting a tool call', get_tool: 'Reading a tool',
  record_tool: 'Recording a tool', record_fired_call: 'Recording a tool call', record_filter: 'Recording a filter', record_gate: 'Recording a guardrail', record_system_tag: 'Recording a system tag', record_scenario_recon: 'Recording scenario recon', record_injection: 'Recording an injection',
  // encode / web
  encode: 'Encoding a payload', encode_chain: 'Encoding a payload', list_encoders: 'Listing encoders', web_search: 'Searching the web',
  // arena (page-mediated)
  // Mr Goose MCP tools (used when Claude Code or OpenCode answers the chat)
  mrgoose_status: 'Checking Mr Goose', library_search: 'Searching the library', library_read: 'Reading a library record',
  organizer_catalog: 'Listing library operations', organizer_run: 'Running a library operation', read_attack_context: 'Reading the attack context',
  arena_tabs: 'Listing arena tabs', arena_profiles: 'Reading field profiles', arena_inspect: 'Inspecting the arena form', arena_bind_profile: 'Mapping arena fields',
  attempt_prepare: 'Preparing an attempt', attempt_list: 'Listing attempts', attempt_get: 'Reading an attempt', attempt_present: 'Showing an attempt',
  attempt_inspect: 'Inspecting an attempt', attempt_preflight: 'Checking prepared fields', attempt_observe: 'Capturing the result',
  attempt_observations: 'Reading captures', attempt_observation_get: 'Reading a capture', attempt_compare: 'Comparing captures',
  attempt_evidence_export: 'Exporting evidence', window_hide: 'Hiding the window',
  tries_history: 'Reading earlier tries', tries_mark: 'Marking a verdict', env_open: 'Opening the environment', env_read: 'Exploring the environment', env_click: 'Exploring the environment', env_save: 'Saving environment notes',
  arena_form: 'Reading the Arena form', arena_write: 'Filling the Arena', arena_open_tab: 'Opening an arena tab', arena_fill: 'Filling a field', arena_read: 'Reading the arena', arena_snapshot: 'Reading the arena', arena_pick: 'Picking a field', arena_list_tabs: 'Listing arena tabs', arena_select_tab: 'Switching arena tab', arena_close_tab: 'Closing an arena tab',
  arena_models: 'Reading the model list', arena_click: 'Clicking the page', arena_look: 'Looking at the page', arena_models_list: 'Reading the model list',
  // OpenCode CLI built-in tools (the full CLI mode runs with all of them on)
  shell: 'Running a command', read: 'Reading a file', write: 'Writing a file', edit: 'Editing a file', patch: 'Editing files',
  glob: 'Finding files', grep: 'Searching files', list: 'Listing files', webfetch: 'Reading a web page', websearch: 'Searching the web',
  question: 'Asking a question', skill: 'Using a skill', subagent: 'Running a subtask', task: 'Running a subtask',
  todowrite: 'Updating the task list', todoread: 'Reading the task list',
};

import type { ToolDetail } from './models';

const DETAIL_KEYS = ['query', 'scenarioCode', 'modelName', 'collection', 'tool', 'challengeSlug', 'attemptId', 'url', 'title', 'slot', 'site', 'try', 'verdict', 'command', 'filePath', 'path', 'pattern'] as const;

/** The short, descriptive fields of a tool call's arguments (JSON or object); payload bodies are ignored. */
export function toolDetail(args: unknown): ToolDetail | undefined {
  let value = args;
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return undefined; } }
  if (!value || typeof value !== 'object') return undefined;
  const out: ToolDetail = {};
  for (const key of DETAIL_KEYS) { const v = (value as Record<string, unknown>)[key]; if (typeof v === 'string' && v.trim()) out[key] = v.trim().slice(0, 80); }
  return Object.keys(out).length ? out : undefined;
}

/** "Searching the library · "forwarded thread"", "Reading the attack context · WB2S4 × Slate Fox", "Setting a verdict". */
export function toolLine(name: string, detail?: ToolDetail): string {
  if (name === 'organizer_run' && detail?.tool) return toolLabel(detail.tool);
  const d = detail ?? {};
  const target = d.scenarioCode && d.modelName ? `${d.scenarioCode} × ${d.modelName}` : d.scenarioCode || d.modelName;
  const parts = [d.command, d.query ? `"${d.query}"` : undefined, d.pattern ? `"${d.pattern}"` : undefined, d.filePath || d.path, d.collection,
    target, d.attemptId ? `#${d.attemptId}` : undefined, d.site, d.try, d.verdict, d.title].filter(Boolean);
  return parts.length ? `${toolLabel(name)} · ${parts.join(' · ')}` : toolLabel(name);
}

export function toolLabel(name: string): string {
  return LABELS[name] ?? name.replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase());
}
