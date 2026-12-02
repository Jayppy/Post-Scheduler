export function isAndroidDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /android/i.test(navigator.userAgent || '');
}

export function isStandaloneDisplayMode(): boolean {
  if (typeof window === 'undefined') return false;
  const standaloneMedia =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(display-mode: standalone)').matches;
  const iosStandalone =
    (window.navigator as unknown as { standalone?: boolean })?.standalone === true;
  const twaReferrer =
    typeof document !== 'undefined' && (document.referrer || '').startsWith('android-app://');
  return Boolean(standaloneMedia || iosStandalone || twaReferrer);
}

export function canUseNativeShare(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.share === 'function';
}

export function buildCaptionWithHashtags(caption: string, hashtags: string[]): string {
  const cleanCaption = String(caption || '').trim();
  const formattedTags = (hashtags || [])
    .map((t) => {
      const trimmed = String(t || '').trim();
      if (!trimmed) return '';
      return trimmed.startsWith('#') ? trimmed : `#${trimmed.replace(/\s+/g, '')}`;
    })
    .filter(Boolean);

  if (formattedTags.length === 0) return cleanCaption;
  const tagLine = Array.from(new Set(formattedTags)).join(' ');
  return cleanCaption ? `${cleanCaption}\n\n${tagLine}` : tagLine;
}

export async function shareToAndroidApps(opts: {
  title?: string;
  text?: string;
  url?: string;
  files?: File[];
}): Promise<{ shared: boolean; method: 'files' | 'text' | 'clipboard' | 'cancelled'; copiedText: boolean }> {
  const shareText = [opts.text, opts.url].filter(Boolean).join('\n').trim();
  let copiedText = false;

  if (shareText && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(shareText);
      copiedText = true;
    } catch {
      // Clipboard optional in non-focused states
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    const validFiles = (opts.files || []).filter(Boolean);
    const navWithCanShare = navigator as Navigator & {
      canShare?: (data: ShareData) => boolean;
    };

    if (validFiles.length > 0 && typeof navWithCanShare.canShare === 'function') {
      try {
        if (navWithCanShare.canShare({ files: validFiles })) {
          await navigator.share({
            title: opts.title,
            text: opts.text,
            files: validFiles,
          });
          return { shared: true, method: 'files', copiedText };
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return { shared: false, method: 'cancelled', copiedText };
        }
      }
    }

    try {
      await navigator.share({
        title: opts.title,
        text: opts.text,
        url: opts.url,
      });
      return { shared: true, method: 'text', copiedText };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return { shared: false, method: 'cancelled', copiedText };
      }
    }
  }

  return { shared: false, method: 'clipboard', copiedText };
}
