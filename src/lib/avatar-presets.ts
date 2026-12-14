import type { AccountKind } from './collaboration/client';
import { hairstyles, mouths, pixelAvatarSvg, pixelEyes, skinTones, type PixelHead } from './pixel-avatar';

const shapes = [
  { id: 'bloom', label: '花朵', angle: -25, art: '<rect x="9" y="27" width="82" height="46" rx="20"/><rect x="27" y="9" width="46" height="82" rx="20"/>' },
  { id: 'square', label: '圆角方形', angle: -7, art: '<rect x="14" y="14" width="72" height="72" rx="24"/>' },
  { id: 'bean', label: '胶囊', angle: 10, art: '<rect x="8" y="20" width="84" height="60" rx="30"/>' },
  { id: 'peak', label: '圆角三角', angle: -14, eyeY: 4, art: '<path d="M34 18Q50 -6 66 18L87 56Q97 79 72 79H28Q3 79 13 56Z"/>' },
  { id: 'cloud', label: '云朵', angle: -10, eyeY: -2, art: '<circle cx="35" cy="53" r="28"/><circle cx="54" cy="37" r="28"/><circle cx="69" cy="57" r="24"/><rect x="34" y="56" width="35" height="25"/>' },
  { id: 'star', label: '四角星', angle: 10, art: '<path d="M41 11Q50 1 59 11L70 30L89 41Q99 50 89 59L70 70L59 89Q50 99 41 89L30 70L11 59Q1 50 11 41L30 30Z"/>' },
  { id: 'hex', label: '六边形', angle: -8, art: '<path d="M40 11Q50 6 60 11L81 24Q88 28 88 37V63Q88 72 81 76L60 89Q50 94 40 89L19 76Q12 72 12 63V37Q12 28 19 24Z"/>' },
  { id: 'drop', label: '水滴', angle: 18, art: '<path d="M41 12Q50 3 59 12Q86 37 86 55A36 36 0 1 1 14 55Q14 37 41 12"/>' },
] as const;

const agentEyes = [
  { id: 'pill', label: '竖长眼', path: 'M39 41V59M61 41V59' },
  { id: 'dots', label: '圆眼', path: 'M39 51v1M61 51v1' },
  { id: 'happy', label: '笑眼', path: 'M32 54Q38 40 44 54M56 54Q62 40 68 54' },
  { id: 'wink', label: '眨眼', path: 'M38 41V59M57 51H68' },
  { id: 'sleep', label: '眯眼', path: 'M32 54H43M57 54H68' },
  { id: 'tilt', label: '斜眼', path: 'M36 46L41 55M59 46L64 55' },
  { id: 'wide', label: '大眼', path: 'M36 48h5v6h-5zM59 48h5v6h-5z' },
  { id: 'look', label: '侧目', path: 'M45 46V57M66 46V57' },
] as const;

const colors = [
  { id: 'red', label: '珊瑚红', ink: '#ff4059', pastel: '#ffdbe2' },
  { id: 'orange', label: '橘色', ink: '#fa6806', pastel: '#ffe0c4' },
  { id: 'gold', label: '金黄', ink: '#ffac27', pastel: '#ffedac' },
  { id: 'mint', label: '青绿', ink: '#00bba7', pastel: '#c2f1e3' },
  { id: 'blue', label: '湖蓝', ink: '#1685fc', pastel: '#c7e7ff' },
  { id: 'purple', label: '紫罗兰', ink: '#8463fa', pastel: '#e2d8ff' },
  { id: 'pink', label: '莓粉', ink: '#e7499b', pastel: '#f6c4ea' },
  { id: 'slate', label: '石板灰', ink: '#485672', pastel: '#c9d1e0' },
] as const;

type Color = typeof colors[number];
type UserPreset = PixelHead & { kind: 'user'; color: Color };
type AgentPreset = {
  kind: 'agent';
  shape: typeof shapes[number];
  eyes: typeof agentEyes[number];
  color: Color;
};
export type AvatarPreset = UserPreset | AgentPreset;

export function serializeAvatarPreset(preset: AvatarPreset): string {
  if (preset.kind === 'agent') {
    return `avatar:agent:${preset.shape.id}:${preset.eyes.id}:${preset.color.id}`;
  }
  return `avatar:user:${preset.hair.id}:${preset.eyes.id}:${preset.color.id}:${preset.mouth.id}:${preset.skin.id}`;
}

export function parseAvatarPreset(value?: string | null): AvatarPreset | null {
  if (!value?.startsWith('avatar:') || value.length > 64) return null;
  const parts = value.split(':');
  const [, kind, bodyId, eyeId, colorId, mouthId, skinId] = parts;
  const color = colors.find(item => item.id === colorId);
  if (!color) return null;
  if (kind === 'agent' && parts.length === 5) {
    const shape = shapes.find(item => item.id === bodyId);
    const eyes = agentEyes.find(item => item.id === eyeId);
    return shape && eyes ? { kind, shape, eyes, color } : null;
  }
  if (kind !== 'user' || (parts.length !== 5 && parts.length !== 7)) return null;
  const hair = hairstyles.find(item => item.id === bodyId);
  const eyes = pixelEyes.find(item => item.id === eyeId);
  const mouth = mouths.find(item => item.id === (mouthId ?? 'smile'));
  const skin = skinTones.find(item => item.id === (skinId ?? 'peach'));
  return hair && eyes && mouth && skin ? { kind, hair, eyes, mouth, skin, color } : null;
}

export function randomAgentAvatar(): string {
  function pick<T>(options: readonly T[]): T {
    return options[Math.floor(Math.random() * options.length)];
  }

  return serializeAvatarPreset({
    kind: 'agent',
    shape: pick(shapes),
    eyes: pick(agentEyes),
    color: pick(colors),
  });
}

export function initialPreset(kind: AccountKind, avatar: string | null): AvatarPreset {
  const saved = parseAvatarPreset(avatar);
  if (saved?.kind === kind) return saved;
  if (kind === 'agent') return { kind, shape: shapes[0], eyes: agentEyes[0], color: colors[0] };
  return { kind, hair: hairstyles[0], eyes: pixelEyes[0], mouth: mouths[1], skin: skinTones[1], color: colors[3] };
}

export const categories = {
  user: ['发型', '眼睛', '嘴巴', '肤色', '背景'],
  agent: ['形状', '眼睛', '颜色'],
} as const;

type Category = typeof categories[AccountKind][number];

interface Choice {
  label: string;
  value: AvatarPreset;
  swatch?: string;
}

export function presetChoices(draft: AvatarPreset, category: Category): Choice[] {
  if (category === '颜色' || category === '背景') {
    return colors.map(color => ({
      label: color.label,
      value: { ...draft, color },
      swatch: draft.kind === 'user' ? color.pastel : color.ink,
    }));
  }
  if (draft.kind === 'agent') {
    if (category === '眼睛') return agentEyes.map(eyes => ({ label: eyes.label, value: { ...draft, eyes } }));
    return shapes.map(shape => ({ label: shape.label, value: { ...draft, shape } }));
  }
  switch (category) {
    case '眼睛': return pixelEyes.map(eyes => ({ label: eyes.label, value: { ...draft, eyes } }));
    case '嘴巴': return mouths.map(mouth => ({ label: mouth.label, value: { ...draft, mouth } }));
    case '肤色': return skinTones.map(skin => ({ label: skin.label, value: { ...draft, skin }, swatch: skin.fill }));
    default: return hairstyles.map(hair => ({ label: hair.label, value: { ...draft, hair } }));
  }
}

function agentSvg({ shape, eyes, color }: AgentPreset): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
    <rect width="100" height="100" fill="#fff"/>
    <rect width="100" height="100" fill="${color.ink}" opacity=".1"/>
    <g transform="rotate(${shape.angle} 50 50)">
      <g fill="${color.ink}">${shape.art}</g>
      <g transform="translate(4 ${'eyeY' in shape ? shape.eyeY : 2})">
        <path d="${eyes.path}" stroke="white" stroke-width="10" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
      </g>
    </g>
  </svg>`;
}

export function presetUrl(preset: AvatarPreset): string {
  const svg = preset.kind === 'user' ? pixelAvatarSvg(preset, preset.color.pastel) : agentSvg(preset);
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}
