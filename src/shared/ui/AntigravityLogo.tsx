import { detectRouterBasename } from '@/shared/utils';

type AntigravityLogoProps = { className?: string };

/**
 * Rendered by the shared LLMProviderLogo when the provider is Antigravity.
 * Google Antigravity's mark (from lobe-icons, MIT) uses masks and filters with
 * fixed ids, so it is loaded as an image: inlined, every copy on a page would
 * share those ids.
 */
export default function AntigravityLogo({ className = 'w-5 h-5' }: AntigravityLogoProps) {
  const src = `${detectRouterBasename()}/icons/antigravity.svg`;
  return <img src={src} alt="Antigravity" className={className} draggable={false} />;
}
