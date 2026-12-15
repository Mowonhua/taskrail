<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { resolveResource } from '@tauri-apps/api/path';
  import { clipboard } from '../clipboard';
  import { errorMessage } from '../errors';
  import { t } from '../i18n';
  import ProjectIcon from '../ProjectIcon.svelte';
  import { platformCapabilities } from '../platform';
  import Toast from '../Toast.svelte';
  import { topicErrorCode } from '../topics/errors';
  import ActionDialog from './ActionDialog.svelte';
  import {
    cancelAgentPairing, getAgentBinding, getTopicServiceInfo, issueAgentPairing,
    revokeAgentSession, rotateAgentSession,
    type AgentBinding, type AgentPairing, type Profile, type RemoteService, type SignedIn,
  } from './client';
  import { normalizeServiceUrl, validateCertificate } from './connections';

  type Transport = 'stdio' | 'http';
  type Endpoint = { url: string; certificate?: string };

  let {
    profile, remote, initialTransport, copyOnOpen, pairing = $bindable(), busy = $bindable(false),
    onCredentialChange, onHttpIssued, onAccessError,
  }: {
    profile: Profile;
    remote: RemoteService | null;
    initialTransport: Transport;
    copyOnOpen: boolean;
    pairing: AgentPairing | null;
    busy: boolean;
    onCredentialChange: (valid: boolean) => void;
    onHttpIssued: (signedIn: SignedIn) => void;
    onAccessError: (cause: unknown) => void;
  } = $props();

  const id = $props.id();
  let transport = $state<Transport>('stdio');
  let binding = $state<AgentBinding | null>(null);
  let bindingError = $state(false);
  let endpoint = $state<Endpoint | null>(null);
  let endpointHint = $state('');
  let clock = $state(Date.now());
  let expired = $state(false);
  let dialog = $state<'preview' | 'cancel' | 'revoke' | 'rotate' | null>(null);
  let dialogBindingId: string | null = null;
  let notice = $state<{ message: string } | null>(null);
  let tabs: HTMLDivElement;
  let disposed = false;
  let reading = false;
  let revision = 0;
  const transports = ['stdio', 'http'] as const;
  const notificationLabels: Record<NonNullable<AgentBinding['notificationStatus']>, string> = {
    pending: '主动通知待配置',
    authorization: '主动通知需要授权',
    unsupported: '宿主不支持主动通知',
    verifying: '主动通知等待验证',
    verified: '主动通知正常',
    error: '主动通知连接异常',
  };

  const remaining = $derived(Math.max(0, Math.ceil((binding?.expires ?? 0) - clock / 1000)));
  const waiting = $derived(binding?.state === 'pending' && remaining > 0);
  const paired = $derived(binding?.state === 'paired');
  const httpIssued = $derived(binding?.state === 'http');
  const notificationStatus = $derived(binding?.notificationStatus ?? 'pending');
  const timedOut = $derived(expired || (binding?.state === 'pending' && !waiting));
  const hasCode = $derived(waiting && pairing?.bindingId === binding?.bindingId && !!pairing?.code);
  const address = $derived(endpoint ? endpoint.url + (transport === 'http' ? '/mcp' : '') : '');
  const missingCertificate = $derived(endpoint?.url.startsWith('https:') && !endpoint.certificate);
  const usable = $derived(!!endpoint && (transport === 'http' || !missingCertificate));
  const bindingId = $derived(
    paired || waiting ? binding?.bindingId || $t('<绑定 ID>') : $t('<绑定 ID>'),
  );
  const copyLabel = $derived(
    transport === 'stdio' && (timedOut || (waiting && !hasCode)) ? $t('重新生成并复制')
      : transport === 'stdio' && hasCode ? $t('重新复制指引')
      : $t('复制接入指引'),
  );
  const config = $derived(transport === 'stdio'
    ? '{\n  "command": "taskrail-agent",\n  "args": ' + JSON.stringify(['mcp', '--binding', bindingId]) + '\n}'
    : JSON.stringify({ url: address, headers: { Authorization: 'Bearer <AGENT_TOKEN>' } }, null, 2));

  function notify(message: string): void {
    notice = { message };
  }

  function reportError(cause: unknown): void {
    const code = topicErrorCode(cause);
    if (code === 'UNAUTHORIZED' || code === 'TOPIC_FORBIDDEN') {
      pairing = null;
      onAccessError(cause);
    } else {
      notify(errorMessage(cause));
    }
  }

  function applyBinding(next: AgentBinding): void {
    const previousExpiry = binding?.state === 'pending' ? binding.expires : pairing?.expires;
    if (next.state === 'none' && previousExpiry && previousExpiry * 1000 <= Date.now()) expired = true;
    if (next.state !== 'none') expired = false;
    if ((dialog === 'cancel' && (next.state !== 'pending' || next.bindingId !== dialogBindingId))
      || (dialog === 'revoke' && (next.state !== binding?.state || next.bindingId !== dialogBindingId))
      || (dialog === 'rotate' && next.state !== 'http')) closeDialog();
    binding = next;
    bindingError = false;
    if (pairing && (next.state !== 'pending' || pairing.bindingId !== next.bindingId)) pairing = null;
    onCredentialChange(next.state === 'paired' || next.state === 'http');
  }

  async function readEndpoint(target: RemoteService | null): Promise<Endpoint | null> {
    if (target) return { url: normalizeServiceUrl(target.url), certificate: validateCertificate(target.certificate) };
    const service = await getTopicServiceInfo();
    if (!service.running || !service.urls[0]) return null;
    return { url: normalizeServiceUrl(service.urls[0]), certificate: validateCertificate(service.certificate) };
  }

  async function refreshEndpoint(target: RemoteService | null, current: () => boolean): Promise<Endpoint | null> {
    try {
      const next = await readEndpoint(target);
      if (!current()) return null;
      endpoint = next;
      endpointHint = next ? '' : platformCapabilities().android
        ? $t('本机服务只能在桌面端开启。请在服务设置中连接可供 Bot 访问的服务。')
        : $t('请在设置的「服务」中开启本机服务。Bot 在另一台设备上运行时请选择「局域网」。');
      return next;
    } catch (cause) {
      if (current()) {
        endpoint = null;
        endpointHint = errorMessage(cause);
      }
      return null;
    }
  }

  async function refresh(): Promise<void> {
    if (disposed || reading || busy) return;
    reading = true;
    const version = revision;
    const target = remote;
    const current = () => !disposed && version === revision && target === remote;
    try {
      await Promise.all([
        refreshEndpoint(target, current),
        getAgentBinding(profile.id, target).then(next => {
          if (current()) applyBinding(next);
        }).catch(cause => {
          if (!current()) return;
          bindingError = true;
          if (topicErrorCode(cause) === 'UNAUTHORIZED' || topicErrorCode(cause) === 'TOPIC_FORBIDDEN') reportError(cause);
        }),
      ]);
    } finally {
      reading = false;
    }
  }

  onMount(() => {
    transport = initialTransport;
    if (copyOnOpen) void copyGuide('stdio');
    else void refresh();
    const timer = setInterval(() => void refresh(), 2000);
    const countdown = setInterval(() => { clock = Date.now(); }, 1000);
    return () => {
      disposed = true;
      clearInterval(timer);
      clearInterval(countdown);
    };
  });

  async function run(action: (target: RemoteService | null, current: () => boolean) => Promise<void>): Promise<void> {
    if (disposed || busy) return;
    revision += 1;
    busy = true;
    notice = null;
    const target = remote;
    const current = () => !disposed && target === remote;
    try {
      await action(target, current);
    } catch (cause) {
      if (current()) reportError(cause);
    } finally {
      if (current()) busy = false;
    }
  }

  function notifyGuide(configure: string): string[] {
    return [
      $t('身份校验通过后，请由当前 Bot 为自己配置 Taskrail 主动通知。先探测宿主是否支持通过 HTTP POST 向当前 Bot 定向投递消息。若支持，获取投递地址以及所需的请求头和消息格式。'),
      $t('将以下格式的 JSON 通过标准输入传给 {command}。按宿主要求替换示例值，保留 {{message}} 作为通知正文的占位符。headers 和 body 可省略。请勿向用户回显投递地址或令牌。', { command: configure })
        + '\n' + '{"url":"...","headers":{"Authorization":"Bearer ..."},"body":{"text":"{{message}}"}}',
      $t('配置后会自动启动常驻服务并异步发送测试通知。请继续处理其他工作，不要同步等待。只有收到测试通知的目标 Bot 才应通过已配置的 MCP 调用 taskrail_profile，传入 {"notifyCode":"<通知中的验证码>"}。'),
      $t('收到普通通知后，通过 taskrail_inbox 读取收件箱，按顺序处理并通过 taskrail_ack 确认。'),
      $t('需要用户授权时，执行 {authorization}，并告知用户需要哪项授权。宿主不支持时，执行 {unsupported}。这两种情况均可继续使用其他 Taskrail 功能。', {
        authorization: configure + ' --state authorization',
        unsupported: configure + ' --state unsupported',
      }),
    ];
  }

  function guide(mode: Transport, target: Endpoint, ticket?: AgentPairing, windowsPath?: string): string {
    const intro = $t('请仅为当前 Bot 接入 Taskrail Agent「{name}」。', { name: profile.name });
    const verify = $t('调用 taskrail_profile 校验身份。返回的 kind 应为 agent，id 应与 agentId {agentId} 一致。身份不符时请停止。', { agentId: profile.id });
    if (mode === 'http') {
      return [
        intro,
        $t('使用 Streamable HTTP 连接 {endpoint}。请让宿主从当前 Bot 的私有密钥读取登录凭证并设置 Authorization: Bearer <AGENT_TOKEN>。如缺少凭证，请提示我在宿主中单独填写。', { endpoint: target.url + '/mcp' }),
        verify,
        $t('请在 Bot 所在机器上使用 taskrail-agent，将服务根地址和当前 Bot 的私有凭证分别注入 TASKRAIL_AGENT_URL、TASKRAIL_AGENT_TOKEN。使用自签名证书时同时提供 TASKRAIL_AGENT_CERTIFICATE。'),
        ...notifyGuide('taskrail-agent notify configure --http'),
      ].join('\n\n');
    }
    const params = {
      url: target.url,
      code: ticket?.code ?? $t('<仅复制时填入>'),
      ...(target.certificate && target.url.startsWith('https:')
        ? { certificate: ticket ? target.certificate : $t('<复制时填入 Base64 DER 证书>') }
        : {}),
    };
    const guideBindingId = ticket?.bindingId ?? bindingId;
    const configure = 'taskrail-agent notify configure --binding ' + guideBindingId;
    return [
      intro,
      $t('在运行 Bot 的机器上注册该 Bot 专属的 STDIO MCP 服务。请确认 taskrail-agent 已安装且可执行。宿主可能需要批准启动或调用工具。'),
      $t('启动命令') + '\n' + 'taskrail-agent mcp --binding ' + guideBindingId,
      ...(windowsPath ? [$t('如果 Bot 与 Taskrail 在同一台 Windows 机器上且找不到命令，可将宿主配置的 command 改用这个绝对路径：{path}', { path: windowsPath })] : []),
      $t('请在一次性配对码过期前，向这个 STDIO MCP 调用 taskrail_pair 并传入以下参数。配对码仅用于这次调用，请勿写入启动配置。')
        + '\n' + JSON.stringify(params, null, 2),
      verify,
      ...notifyGuide(configure),
    ].join('\n\n');
  }

  async function copyGuide(mode: Transport): Promise<void> {
    await run(async (target, current) => {
      const [service, latest] = await Promise.all([
        refreshEndpoint(target, current),
        getAgentBinding(profile.id, target),
      ]);
      if (!current()) return;
      applyBinding(latest);
      if (!service || (mode === 'stdio' && service.url.startsWith('https:') && !service.certificate)) {
        dialog = null;
        return;
      }
      let ticket: AgentPairing | undefined;
      let windowsPath: string | undefined;
      if (mode === 'stdio') {
        if (latest.state === 'paired' || latest.state === 'http') {
          dialog = null;
          return;
        }
        if (platformCapabilities().desktop && /Windows/i.test(navigator.userAgent)) {
          windowsPath = await resolveResource('taskrail-agent.exe').catch(() => undefined);
          if (!current()) return;
        }
        if (latest.state === 'pending' && pairing?.bindingId === latest.bindingId
          && pairing.code && pairing.expires * 1000 > Date.now()) {
          ticket = pairing;
        } else {
          ticket = await issueAgentPairing(profile.id, target);
          if (!current()) return;
          clock = Date.now();
          pairing = ticket;
          applyBinding({ state: 'pending', bindingId: ticket.bindingId, expires: ticket.expires });
        }
      } else if (latest.state === 'paired' || (latest.state === 'pending' && (latest.expires ?? 0) * 1000 > Date.now())) {
        dialog = null;
        return;
      }
      await clipboard.writeText(guide(mode, service, ticket, windowsPath));
      if (!current()) return;
      dialog = null;
      notify($t(mode === 'stdio' ? '已复制指引，请发送给目标 Bot。' : '已复制指引，请在宿主中单独配置登录凭证。'));
    });
  }

  function copyText(text: string): void {
    void run(async (_target, current) => {
      await clipboard.writeText(text);
      if (current()) notify($t('已复制到剪贴板。'));
    });
  }

  function cancelPairing(): void {
    const pending = dialogBindingId;
    if (!pending) return;
    void run(async (target, current) => {
      await cancelAgentPairing(profile.id, pending, target);
      if (!current()) return;
      pairing = null;
      binding = null;
      expired = false;
      dialog = null;
      const latest = await getAgentBinding(profile.id, target);
      if (!current()) return;
      applyBinding(latest);
      notify($t('已取消配对。'));
    });
  }

  function revoke(): void {
    void run(async (target, current) => {
      await revokeAgentSession(profile.id, target);
      if (!current()) return;
      pairing = null;
      binding = null;
      expired = false;
      applyBinding({ state: 'none', bindingId: null, expires: null });
      dialog = null;
      notify($t('已吊销登录凭证'));
    });
  }

  function issueHttp(): void {
    void run(async (target, current) => {
      if (!await refreshEndpoint(target, current) || !current()) return;
      const latest = await getAgentBinding(profile.id, target);
      if (!current()) return;
      applyBinding(latest);
      if (latest.state === 'paired' || (latest.state === 'pending' && (latest.expires ?? 0) * 1000 > Date.now())) {
        dialog = null;
        return;
      }
      if (latest.state === 'http' && dialog !== 'rotate') {
        dialog = 'rotate';
        return;
      }
      const signedIn = await rotateAgentSession(profile.id, target);
      if (!current()) return;
      applyBinding({ state: 'http', bindingId: null, expires: null });
      dialog = null;
      onHttpIssued(signedIn);
    });
  }

  async function selectTab(next: Transport, focus = false): Promise<void> {
    transport = next;
    notice = null;
    if (focus) {
      await tick();
      tabs.querySelector<HTMLButtonElement>('[aria-selected=true]')?.focus();
    }
  }

  function tabKey(event: KeyboardEvent): void {
    if (!['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    if (busy) return;
    void selectTab(event.key === 'Home' ? 'stdio' : event.key === 'End' ? 'http' : transport === 'http' ? 'stdio' : 'http', true);
  }

  function openDialog(next: NonNullable<typeof dialog>): void {
    notice = null;
    dialogBindingId = binding?.bindingId ?? null;
    dialog = next;
  }

  function closeDialog(): void {
    notice = null;
    dialog = null;
  }
</script>

<div class="tr-collab-tabs tr-mcp-tabs" role="tablist" aria-label={$t('传输方式')} bind:this={tabs}>
  {#each transports as mode}
    <button type="button" class="tr-collab-tab" role="tab" id={id + mode} aria-controls={id + '-panel'}
      aria-selected={transport === mode} tabindex={transport === mode ? 0 : -1} data-first-field={transport === mode || undefined}
      disabled={busy} onclick={() => selectTab(mode)} onkeydown={tabKey}>
      {mode === 'stdio' ? 'STDIO' : 'Streamable HTTP'}
    </button>
  {/each}
</div>

<div class="tr-mcp-panel" role="tabpanel" id={id + '-panel'} aria-labelledby={id + transport}>
  {#if address}
    <div class="tr-mcp-address-field">
      <span>{$t('服务地址')}</span>
      <div class="tr-service-address tr-mcp-address">
        <code>{address}</code>
        {@render copyButton($t('复制服务地址'), address)}
      </div>
    </div>
  {/if}
  {#if endpointHint}
    <p class="tr-collab-note" role="status">{endpointHint}</p>
  {:else if transport === 'stdio' && missingCertificate}
    <p class="tr-collab-note" role="status">{$t('HTTPS 配对需要服务的 Base64 DER 证书。请用该证书连接服务后再复制指引。')}</p>
  {/if}

  {#if bindingError}
    <div class="tr-mcp-status">
      <p class="tr-collab-note" role="status">{$t('无法读取接入状态。')}</p>
      <button type="button" class="tr-collab-btn" disabled={busy} onclick={refresh}>{$t('重试')}</button>
    </div>
  {:else if !binding}
    <p class="tr-collab-note" role="status">{$t('正在加载…')}</p>
  {:else if transport === 'stdio'}
    <div class="tr-mcp-status">
      {@render status($t('接入状态'),
        httpIssued ? $t('已有 HTTP 凭证') : paired ? $t('已接入') : waiting ? $t('等待接入') : timedOut ? $t('一次性凭证已过期') : $t('尚未接入'),
        paired ? 'lucide:shield-check' : waiting ? 'lucide:clock' : timedOut ? 'lucide:shield-alert' : 'lucide:plug',
        paired, timedOut && !httpIssued, waiting)}
      {#if httpIssued}
        <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={busy} onclick={() => selectTab('http', true)}>{$t('查看 HTTP')}</button>
      {:else if paired}
        <button type="button" class="tr-collab-btn tr-collab-btn-text tr-collab-btn-danger" disabled={busy}
          onclick={() => openDialog('revoke')}>{$t('撤销接入')}</button>
      {:else if waiting}
        <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={busy}
          onclick={() => openDialog('cancel')}>{$t('取消配对')}</button>
      {/if}
    </div>

    {#if httpIssued}
      <p class="tr-collab-note">{$t('如需改用 STDIO，请先吊销当前登录凭证。')}</p>
      <button type="button" class="tr-collab-btn tr-collab-btn-danger tr-mcp-revoke" disabled={busy}
        onclick={() => openDialog('revoke')}>{$t('吊销登录凭证')}</button>
    {:else}
      {@render configExample()}
      {#if !paired}{@render guideActions()}{/if}
    {/if}
  {:else}
    <div class="tr-mcp-status">
      {#if paired || waiting}
        {@render status($t('接入状态'), paired ? $t('已通过 STDIO 接入') : $t('正在等待 STDIO 配对'), 'lucide:plug', paired)}
        <button type="button" class="tr-collab-btn tr-collab-btn-text" disabled={busy} onclick={() => selectTab('stdio', true)}>{$t('查看 STDIO')}</button>
      {:else}
        {@render status($t('登录凭证'), httpIssued ? $t('已签发') : $t('尚未生成'), httpIssued ? 'lucide:shield-check' : 'lucide:key-round', httpIssued)}
        <button type="button" class="tr-collab-btn" class:tr-collab-btn-text={httpIssued} disabled={busy || !usable}
          onclick={() => httpIssued ? openDialog('rotate') : issueHttp()}>
          {httpIssued ? $t('轮换凭证') : $t('生成凭证')}
        </button>
      {/if}
    </div>
    {#if address}
      {@render configExample()}
      {#if !paired && !waiting}{@render guideActions()}{/if}
    {/if}
  {/if}
</div>

{#snippet status(label: string, value: string, icon: string, valid = false, warning = false, countdown = false)}
  <div class="tr-mcp-status-values">
    <div class="tr-mcp-status-label">
      <span>{label}</span>
      <span class="tr-credential-state" class:valid class:quiet={!valid && !warning}>
        <ProjectIcon {icon} />{value}
        {#if countdown}
          <time>{String(Math.floor(remaining / 60)).padStart(2, '0')}:{String(remaining % 60).padStart(2, '0')}</time>
        {/if}
      </span>
    </div>
    {#if paired || httpIssued}
      <span class="tr-credential-state" role="status" class:valid={notificationStatus === 'verified'}
        class:quiet={notificationStatus !== 'error' && notificationStatus !== 'authorization' && notificationStatus !== 'verified'}>
        <ProjectIcon icon="lucide:bell" />{$t(notificationLabels[notificationStatus])}
      </span>
    {/if}
  </div>
{/snippet}

{#snippet copyButton(label: string, value: string)}
  <button type="button" class="icon-button" aria-label={label} title={label} disabled={busy} onclick={() => copyText(value)}>
    <ProjectIcon icon="lucide:copy" />
  </button>
{/snippet}

{#snippet configExample()}
  {@const parts = config.split(/("(?:command|args|url|headers|Authorization)")(?=:)/)}
  <div class="tr-mcp-example">
    <div class="tr-mcp-example-heading">
      <span>{$t('配置示例')}</span>
      {@render copyButton($t('复制配置示例'), config)}
    </div>
    <pre class="tr-mcp-source">{#each parts as part, index}{#if index % 2}<span>{part}</span>{:else}{part}{/if}{/each}</pre>
    {#if transport === 'http'}
      <p class="tr-collab-note">{$t('请在宿主中单独配置 Bearer Token。指引和示例均不含登录凭证。')}</p>
    {:else if paired}
      <p class="tr-collab-note">{$t('已完成身份验证。Bot 重启后将自动使用本机保存的凭证。')}</p>
    {:else}
      <p class="tr-collab-note">
        {waiting ? (hasCode ? $t('将已复制的指引发给目标 Bot。重新复制不会延长有效期。')
          : $t('当前页面没有保留原配对码。重新生成会使旧指引立即失效。'))
          : timedOut ? $t('上次的指引已失效，请复制新指引发给目标 Bot。')
          : $t('请将指引发给目标 Bot。一次性凭证在复制后 10 分钟内有效。')}
      </p>
      {#if !remote && endpoint?.url.startsWith('http:')}
        <p class="tr-collab-note">{$t('此地址仅供同一台机器上的 Bot 使用。其他设备请用「局域网」模式。')}</p>
      {/if}
    {/if}
  </div>
{/snippet}

{#snippet guideActions()}
  <div class="tr-mcp-guide-actions">
    <button type="button" class="tr-collab-btn tr-collab-btn-text" aria-haspopup="dialog" disabled={busy || !usable}
      onclick={() => openDialog('preview')}>
      <ProjectIcon icon="lucide:eye" />{$t('预览')}
    </button>
    {@render copyGuideButton()}
  </div>
{/snippet}

{#snippet copyGuideButton()}
  <button type="button" class="tr-collab-btn tr-collab-btn-primary" disabled={busy || !usable || bindingError}
    onclick={() => copyGuide(transport)}>
    <ProjectIcon icon="lucide:copy" />{copyLabel}
  </button>
{/snippet}

{#snippet notification()}
  {#if notice}
    {#key notice}
      <Toast message={notice.message} close={() => notice = null} />
    {/key}
  {/if}
{/snippet}

{#if dialog === 'preview' && endpoint && usable && !bindingError
  && (transport === 'stdio' ? !paired && !httpIssued : !paired && !waiting)}
  <ActionDialog title={$t('接入指引预览')} {busy} close={closeDialog} showCloseButton={false}>
    <div class="tr-mcp-guide-text">{guide(transport, endpoint)}</div>
    <div class="tr-dialog-actions">
      <button type="button" class="tr-collab-btn" disabled={busy} onclick={closeDialog}>{$t('关闭预览')}</button>
      {@render copyGuideButton()}
    </div>
    {@render notification()}
  </ActionDialog>
{:else if dialog === 'cancel' && waiting && !bindingError}
  <ActionDialog title={$t('取消配对')} {busy} close={closeDialog} showCloseButton={false}>
    <p>{$t('已复制的接入指引将立即失效。')}</p>
    <div class="tr-dialog-actions">
      <button type="button" class="tr-collab-btn" disabled={busy} onclick={closeDialog}>{$t('继续等待')}</button>
      <button type="button" class="tr-collab-btn tr-collab-btn-danger" disabled={busy} onclick={cancelPairing}>{$t('取消配对')}</button>
    </div>
    {@render notification()}
  </ActionDialog>
{:else if dialog === 'revoke' && (paired || httpIssued) && !bindingError}
  <ActionDialog title={paired ? $t('撤销接入') : $t('吊销登录凭证')} {busy} close={closeDialog} showCloseButton={false}
    confirm={paired ? $t('确认撤销') : $t('确认吊销')} onConfirm={revoke}>
    <p>{$t('吊销后，「{name}」的所有登录凭证将立即失效。', { name: profile.name })}</p>
    {@render notification()}
  </ActionDialog>
{:else if dialog === 'rotate' && httpIssued && !bindingError}
  <ActionDialog title={$t('轮换登录凭证')} {busy} close={closeDialog} showCloseButton={false}>
    <p>{$t('旧凭证会立即失效，请同步更新 Bot 的私有密钥。')}</p>
    <div class="tr-dialog-actions">
      <button type="button" class="tr-collab-btn" disabled={busy} onclick={closeDialog}>{$t('取消')}</button>
      <button type="button" class="tr-collab-btn tr-collab-btn-primary" disabled={busy || !usable} onclick={issueHttp}>{$t('确认轮换')}</button>
    </div>
    {@render notification()}
  </ActionDialog>
{:else}
  {@render notification()}
{/if}
