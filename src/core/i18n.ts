/**
 * Tradução simples: o texto em inglês é a chave; pt-BR vem do dicionário.
 * Vale para a extensão, a CLI e as mensagens de erro do núcleo.
 * Use marcadores {0}, {1}... (nunca template literal dentro de t()), para a chave ser estável.
 */
import { PT_BR } from './i18n.pt-br';

export type Lang = 'en' | 'pt-br';

function normalize(l: string | undefined): Lang {
  return (l ?? '').toLowerCase().replace('_', '-').startsWith('pt') ? 'pt-br' : 'en';
}

function detect(): Lang {
  const env = process.env;
  const fromEnv = env.TASKSPACE_LANG || env.LC_ALL || env.LC_MESSAGES || env.LANG;
  if (fromEnv) return normalize(fromEnv);
  try {
    return normalize(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {
    return 'en';
  }
}

let current: Lang = detect();

export function setLanguage(l: string | undefined): void {
  current = normalize(l);
}

export function language(): Lang {
  return current;
}

export function t(en: string, ...args: (string | number | undefined)[]): string {
  const tpl = current === 'pt-br' ? (PT_BR[en] ?? en) : en;
  return tpl.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? ''));
}
