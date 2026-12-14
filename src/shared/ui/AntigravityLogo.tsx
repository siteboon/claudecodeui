type AntigravityLogoProps = { className?: string };

/**
 * Google Antigravity's mark. The SVG (from lobe-icons, MIT) uses masks and
 * filters with fixed ids, so it is loaded as an image: inlined, every copy on a
 * page would share those ids.
 */
export default function AntigravityLogo({ className = 'w-5 h-5' }: AntigravityLogoProps) {
  return <img src="/icons/antigravity.svg" alt="Antigravity" className={className} draggable={false} />;
}
