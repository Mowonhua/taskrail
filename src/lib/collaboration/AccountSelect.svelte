<script lang="ts">
  import ThemeSelect from '../ThemeSelect.svelte';
  import { t } from '../i18n';
  import AccountAvatar from './AccountAvatar.svelte';
  import type { Profile } from './client';

  let { id, candidates, value = $bindable(), disabled }: {
    id: string;
    candidates: Profile[] | null;
    value: string;
    disabled: boolean;
  } = $props();

  const avatars = $derived(new Map(candidates?.map(profile => [profile.id, profile.avatar])));
  const accounts = $derived((candidates ?? []).map(profile => ({ value: profile.id, label: profile.name })));
</script>

<ThemeSelect
  {id}
  label={$t('邀请账户')}
  placeholder={candidates === null ? $t('正在加载…') : accounts.length ? $t('选择账户') : $t('暂无可邀请账户')}
  searchLabel={$t('搜索账户')}
  emptyLabel={$t('没有匹配的账户')}
  options={accounts}
  bind:value
  disabled={disabled || !accounts.length}
>
  {#snippet renderOption(option)}
    <span class="tr-share-account">
      <AccountAvatar name={option.label} avatar={avatars.get(option.value)} size="sm" />
      <span>{option.label}</span>
    </span>
  {/snippet}
</ThemeSelect>
