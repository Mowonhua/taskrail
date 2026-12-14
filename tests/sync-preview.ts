import { mockIPC } from '@tauri-apps/api/mocks';
import { mount } from 'svelte';
import ServicePanel from '../src/lib/collaboration/ServicePanel.svelte';
import { createRemoteConnection } from '../src/lib/collaboration/connections';
import '../src/app.css';
import { applyTheme, builtInThemes } from '../src/lib/themes';

const params = new URLSearchParams(location.search);
const mobile = params.has('mobile');
const theme = builtInThemes.find(item => item.id === params.get('theme'));
if (!theme) throw new Error('未找到验收主题');
applyTheme(document.documentElement, theme, params.get('mode') === 'dark' ? 'dark' : 'light', false);
document.documentElement.classList.toggle('mobile-platform', mobile);

Object.defineProperty(window, 'isTauri', { value: true });
mockIPC((command, args) => {
  if (command === 'topic_service_info') {
    return { running: true, lan: true, urls: ['https://desktop.test:8443'], certificate: 'YQ==' };
  }
  if (command === 'topic_rpc' && (args as { request: { action: string } }).request.action === 'pairing_code') {
    return { id: 'device', purpose: 'pair', token: 'one-time-code', expires: 1900000000 };
  }
  if (command === 'plugin:taskrail-mobile|prepare') {
    return Promise.reject({ message: '局域网权限已拒绝，请在系统设置中允许后重试' });
  }
  throw new Error(`未预期的原生命令 ${command}`);
});
mount(ServicePanel, {
  target: document.getElementById('app')!,
  props: {
    page: params.has('account') ? 'account' : 'services',
    desktop: !mobile,
    connections: mobile ? ['studio', 'team', 'notes', 'mobile', 'work', 'home', 'lab'].map(name =>
      createRemoteConnection({ url: `https://${name}.test`, token: 'preview' }, {
        profile: { id: name, name, avatar: null, kind: 'user' },
        session: { id: name, token: 'preview', purpose: 'session', expires: 1900000000 },
      })
    ) : [],
    localProfile: { id: 'local', name: '本机用户', avatar: null, kind: 'user' },
  },
});
