import type { DiscussionOptions } from './types';

export interface AssignmentPreferences {
  defaultAgentId: string;
  shortcut: string;
  reviewer: string;
  autoComplete: boolean;
  workDirs: Record<string, string>;
}

export const defaultShortcut = 'Mod-Alt-d';

export function validShortcut(value: string) {
  return /^(?:(?:Mod|Ctrl)(?:-Alt)?|Alt)(?:-Shift)?-[a-z0-9]$/.test(value);
}

export function preferenceKey(options: DiscussionOptions) {
  return 'taskrail.assignment.' + JSON.stringify([
    options.serviceId, options.profile.id, options.topic, options.deviceId ?? '',
  ]);
}

export function readPreferences(options: DiscussionOptions): AssignmentPreferences {
  const defaults = { defaultAgentId: '', reviewer: '', shortcut: defaultShortcut, autoComplete: false, workDirs: {} };
  try {
    const raw = localStorage.getItem(preferenceKey(options));
    if (!raw) return defaults;
    const data = JSON.parse(raw);
    const reviewer = typeof data.reviewer === 'string' ? data.reviewer : '';
    return {
      defaultAgentId: typeof data.defaultAgentId === 'string' ? data.defaultAgentId : '',
      reviewer,
      shortcut: typeof data.shortcut === 'string' && validShortcut(data.shortcut) ? data.shortcut : defaultShortcut,
      autoComplete: !reviewer && data.autoComplete === true,
      workDirs: Object.fromEntries(Object.entries(data.workDirs ?? {})
        .filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    };
  } catch {
    return defaults;
  }
}
