/**
 * Host-side language selection.
 *
 * DSH keeps the UI language as a Host preference (`settings` namespace `locale`, field
 * `preference`, written by the Settings "Language" row). When it is unset the browser decides,
 * which the Host cannot see, so the Host process locale is used instead. Only `zh` and `en`
 * exist; every other concrete selection maps to English.
 */
import { normalizeLang } from './i18n.js'
import { safeGet } from './errors.js'

const LOCALE_NAMESPACE = 'locale'

/** The locale of the Host process (OS language), e.g. `zh-CN`. */
export function systemLocale() {
  try { return Intl.DateTimeFormat().resolvedOptions().locale } catch { return undefined }
}

/** Read the explicit UI language preference, when the settings service is present and one is stored. */
export function readLocalePreference(ctx) {
  try {
    const settings = safeGet(ctx, 'settings')
    if (settings === undefined || typeof settings.describe !== 'function') return undefined
    const described = settings.describe()
    if (!Array.isArray(described)) return undefined
    const entry = described.find((item) => item?.ns === LOCALE_NAMESPACE)
    return normalizeLang(entry?.value?.preference)
  } catch {
    return undefined
  }
}

/**
 * A lazily evaluated, cached language for one plugin context.
 * Re-read after a `settings/document-updated` notification so a language change applies to the next command.
 */
export function createLang(ctx) {
  let cached
  let off
  const compute = () => readLocalePreference(ctx) ?? normalizeLang(systemLocale()) ?? 'en'
  const lang = {
    /** Current language (`zh` or `en`). */
    get current() { return cached ??= compute() },
    /** Drop the cache; the next read re-evaluates. */
    refresh() { cached = undefined },
    /** Unsubscribe from `settings/document-updated`. */
    dispose() {
      if (typeof off === 'function') {
        const fn = off
        off = undefined
        try { fn() } catch { /* ignore */ }
      }
    },
  }
  try {
    const disposer = ctx.on('settings/document-updated', (ns) => { if (ns === undefined || ns === LOCALE_NAMESPACE) lang.refresh() })
    if (typeof disposer === 'function') off = disposer
  } catch { /* an event bus without that name is harmless */ }
  return lang
}
