// Minimal i18n: English is the submission default; 中文 is preserved for
// the owner's review. The current language lives in module state (seeded
// from localStorage) so pure lib functions (rules, safety, backtest) can
// produce copy in the active language without prop drilling. App holds
// the React state and calls setLang() on toggle, which re-renders the tree.

export type Lang = 'en' | 'zh';

const STORAGE_KEY = 'profitguard:lang';

function initialLang(): Lang {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'zh' || saved === 'en') return saved;
  } catch {
    /* storage unavailable */
  }
  return 'en';
}

let current: Lang = initialLang();

export function getLang(): Lang {
  return current;
}

export function setLang(lang: Lang): void {
  current = lang;
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    /* storage unavailable */
  }
  if (typeof document !== 'undefined') {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
  }
}

/** Pick copy for the active language: pick('Locked profit', '已锁定利润'). */
export function pick<T>(en: T, zh: T): T {
  return current === 'zh' ? zh : en;
}
