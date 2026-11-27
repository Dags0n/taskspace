function globToRegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

/**
 * Matcher estilo gitignore simplificado:
 * - padrão sem "/" casa com o nome (basename) em qualquer nível;
 * - padrão com "/" casa com o caminho a partir da raiz;
 * - um caminho casa se ele OU algum diretório ancestral casar (ex.: ".claude" cobre ".claude/settings.json").
 */
export function makeMatcher(patterns: string[]): (relPath: string) => boolean {
  const compiled = patterns
    .map((p) => p.trim().replace(/^\/+/, '').replace(/\/+$/, ''))
    .filter(Boolean)
    .map((p) => ({ re: globToRegex(p), basename: !p.includes('/') }));
  return (relPath: string) => {
    const segs = relPath.replace(/\/+$/, '').split('/');
    for (let n = segs.length; n >= 1; n--) {
      const prefix = segs.slice(0, n).join('/');
      const base = segs[n - 1];
      for (const c of compiled) {
        if (c.basename ? c.re.test(base) : c.re.test(prefix)) return true;
      }
    }
    return false;
  };
}
