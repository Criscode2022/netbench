import type { MessageKey } from './i18n/i18n';

/** What Eve is doing right now, for the line beside the typing dots. */
export interface EveActivity {
  key: MessageKey;
  /** The id or name of the device a tool works on, when the call has one. */
  device?: string;
}

const TOOL_KEYS: Record<string, MessageKey> = {
  run_check: 'agent.doing.check',
  get_path: 'agent.doing.path',
  get_lab_state: 'agent.doing.read',
  get_device: 'agent.doing.readDevice',
  apply_device_config: 'agent.doing.configure',
  apply_lab_patch: 'agent.doing.patch',
  build_lab: 'agent.doing.build',
  builder: 'agent.doing.build',
  list_commands: 'agent.doing.commands',
};

/** Keys whose text has a place for the device, and what to say when the call does not name one. */
const WITHOUT_DEVICE: Partial<Record<MessageKey, MessageKey>> = {
  'agent.doing.readDevice': 'agent.doing.read',
  'agent.doing.configure': 'agent.doing.patch',
};

function toolActivity(tool: string, input: unknown): EveActivity {
  const key = TOOL_KEYS[tool] ?? 'agent.doing.tool';
  const fields = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const device = typeof fields['deviceId'] === 'string' ? fields['deviceId'] : '';
  const plain = WITHOUT_DEVICE[key];
  if (!plain) return { key };
  return device ? { key, device } : { key: plain };
}

/**
 * The next activity after one event of Eve's stream. A local model needs 10 to 20 s before its first word, and these
 * events arrive long before it.
 */
export function nextActivity(current: EveActivity | null, type: string, data: Record<string, unknown>): EveActivity | null {
  switch (type) {
    case 'turn.started':
    case 'step.started':
    case 'action.result':
      return { key: 'agent.doing.thinking' };
    case 'message.appended':
      return { key: 'agent.doing.writing' };
    case 'actions.requested': {
      const actions = Array.isArray(data['actions']) ? (data['actions'] as Record<string, unknown>[]) : [];
      const last = actions.at(-1);
      return last ? toolActivity(String(last['toolName'] ?? last['name'] ?? ''), last['input']) : current;
    }
    default:
      return current;
  }
}
