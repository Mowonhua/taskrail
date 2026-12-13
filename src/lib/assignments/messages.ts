import { derived, get } from 'svelte/store';
import { locale } from '../i18n';
import type { AssignmentState } from './types';

export const language = derived(locale, current =>
  (zh: string, en: string) => current === 'en' ? en : zh);

export function message(zh: string, en: string) {
  return get(language)(zh, en);
}

export const states = derived(language, t => ({
  pending: t('等待接取', 'Awaiting pickup'),
  running: t('执行中', 'In progress'),
  delivered: t('待验收', 'Awaiting review'),
  cancelling: t('等待确认停止', 'Awaiting stop confirmation'),
  completed: t('已完成', 'Completed'),
  declined: t('已拒接', 'Declined'),
  cancelled: t('已取消', 'Cancelled'),
  force_ended: t('强制结束，未确认停止', 'Ended without stop confirmation'),
  restored: t('已恢复为待办', 'Restored to to-do'),
} satisfies Record<AssignmentState, string>));

export const timestamp = derived(locale, current => new Intl.DateTimeFormat(current, {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
}).format);
