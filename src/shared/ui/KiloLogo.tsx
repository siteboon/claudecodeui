type KiloLogoProps = {
  className?: string;
};

/** Rendered by the shared LLMProviderLogo when the provider is Kilo. */
const KiloLogo = ({ className = 'w-5 h-5' }: KiloLogoProps) => (
  <svg
    viewBox="0 0 24 24"
    role="img"
    aria-label="Kilo"
    className={className}
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
  >
    <rect x="2.5" y="2.5" width="19" height="19" rx="4" className="fill-foreground" />
    <path
      d="M8.2 7v10M15.6 7l-5.4 5 5.4 5"
      className="stroke-background"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export default KiloLogo;
