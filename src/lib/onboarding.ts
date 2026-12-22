import { invoke } from '@tauri-apps/api/core';
import { listAgents } from './collaboration/client';

export const guideSteps = [
  {
    id: 'comment', group: '待办讨论', title: '发表待办评论',
    hint: '每条待办都有独立的评论区，方便补充细节、回复他人和记录结论。',
    path: '右键点击待办 > 评论',
  },
  {
    id: 'cli', group: '接入 Agent', title: '安装 CLI 工具',
    hint: '命令行工具让外部 Agent 能够连接 Taskrail，读取待办并执行委托。',
    path: '设置 > 系统 > 命令行工具',
  },
  {
    id: 'skill', group: '接入 Agent', title: '安装 Taskrail Skill',
    hint: '让 Agent 了解如何参与讨论、接取委托和交付结果。',
    path: '设置 > 系统 > Agent Skill',
  },
  {
    id: 'agent', group: '接入 Agent', title: '接入你的 Agent',
    hint: '将你常用的 Agent 连接到 Taskrail，完成身份绑定和主动通知配置。',
    path: '设置 > Agent',
  },
  {
    id: 'mention', group: 'Agent 协作', title: '邀请 Agent 讨论',
    hint: '让 Agent 参与讨论，先听取建议，再决定是否委托执行。',
    path: '右键点击待办 > 评论 > @',
  },
  {
    id: 'delegate', group: 'Agent 协作', title: '委托 Agent 执行',
    hint: '将待办交给 Agent 执行，可以附带相关上下文和历史评论。',
    path: '右键点击待办 > 委托给',
  },
] as const;

export type GuideStep = typeof guideSteps[number]['id'];
export interface GuideProgress {
  collapsed: boolean;
  dismissed: boolean;
  completed: GuideStep[];
}

export interface CliCheck {
  installation: string;
  pathStatus: string;
}

export interface SkillCheck {
  locations: { status: string }[];
}

export function cliReady(status: CliCheck) {
  return status.installation === 'ok' && (status.pathStatus === 'ok' || status.pathStatus === 'development');
}

export function skillInstalled(overview: SkillCheck) {
  return overview.locations.some(location => ['current', 'outdated', 'modified'].includes(location.status));
}

export function detectGuideSetup(options: {
  guide: GuideProgress | undefined;
  desktop: boolean;
  showCliTools: boolean;
  hasTopics: boolean;
  onComplete: (step: GuideStep) => void;
}): void {
  const { guide, desktop, showCliTools, hasTopics, onComplete } = options;
  if (!guide || guide.collapsed || guide.dismissed) return;
  if (!hasTopics && !guide.completed.includes('agent')) {
    void listAgents().then(agents => {
      if (agents.some(agent => agent.hasValidCredential)) onComplete('agent');
    }).catch(() => {});
  }
  if (!desktop) return;
  if (showCliTools && !guide.completed.includes('cli')) {
    void invoke<CliCheck>('cli_status').then(status => {
      if (cliReady(status)) onComplete('cli');
    }).catch(() => {});
  }
  if (!guide.completed.includes('skill')) {
    void invoke<SkillCheck>('agent_skill', { request: { action: 'list' } }).then(result => {
      if (skillInstalled(result)) onComplete('skill');
    }).catch(() => {});
  }
}
