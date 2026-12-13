import { expect, it } from 'vitest';
import { editDraft, recipients, selectMention } from './mentions';

it('同名账户只提及所选身份，删掉对应标签后不借用其他同名文本', () => {
  const user = { id: 'one', name: '青', kind: 'user', avatar: null } as const;
  const agent = { ...user, id: 'two', kind: 'agent' } as const;
  const people = [user, agent];
  const draft = selectMention({ body: '@青 ', mentions: [] }, agent, 0, 0);
  expect(recipients(draft, people)).toEqual(['two']);
  expect(recipients(draft, [user])).toEqual([]);
  const both = selectMention(draft, user, 3, 3);
  const remaining = editDraft(both, '@青 @青 ', 0, 3);
  expect(recipients(remaining, people)).toEqual(['one']);
  const typed = editDraft(remaining, '@青 @青 ', 0, 2);
  expect(recipients(typed, people)).toEqual([]);
});
