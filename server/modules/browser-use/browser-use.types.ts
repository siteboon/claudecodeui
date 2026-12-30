import type spawn from 'cross-spawn';

export type BrowserUseRuntime = 'cloud' | 'local';
export type BrowserUseBackend = 'playwright' | 'camoufox-vnc';
export type BrowserUseSessionStatus = 'ready' | 'stopped' | 'unavailable';

export type BrowserUseSession = {
  id: string;
  ownerId: string;
  createdBy: 'agent';
  runtime: BrowserUseRuntime;
  status: BrowserUseSessionStatus;
  url: string | null;
  title: string | null;
  screenshotDataUrl: string | null;
  createdAt: string;
  updatedAt: string;
  lastAction: string | null;
  message: string | null;
  backend: BrowserUseBackend;
  /** True while the session has a live viewer that Take control can open. */
  viewerAvailable: boolean;
  profileName: string | null;
  viewport: {
    width: number;
    height: number;
  } | null;
  cursor: {
    x: number;
    y: number;
    actor: 'agent';
  } | null;
  /** How long this session stays open without activity. Null follows the user's setting. */
  keepOpenMinutes: number | null;
  /** The user ended it in the panel. An agent cannot resume it then. */
  endedByUser: boolean;
};

export type PublicBrowserUseSession = Omit<BrowserUseSession, 'ownerId' | 'keepOpenMinutes'> & {
  keepOpenMinutes: number;
};

export type RuntimeHandle = {
  browser?: any;
  context?: any;
  page?: any;
  processes?: Array<ReturnType<typeof spawn>>;
  /** The profile folder in use, when the session has one. */
  profilePath?: string;
  viewer?: {
    websockifyPort: number;
    /** The only Origin websockify accepts. Web pages cannot send it, so they cannot reach the port. */
    websockifyOrigin: string;
    /** Private folder of the socket between websockify and x11vnc. */
    socketDir: string;
    /** Live views open right now. A session does not expire while someone is looking at it. */
    openViews: number;
    /** When the last live view closed, which counts as activity. */
    lastViewClosedAt: number;
  };
};

export type BrowserUseSettings = {
  enabled: boolean;
  persistSessions: boolean;
  defaultProfileName: string;
  browserBackend: BrowserUseBackend;
  /** How long a session stays open without activity. */
  keepOpenMinutes: number;
};

export type RuntimeReadiness = {
  playwright: any | null;
  playwrightInstalled: boolean;
  chromiumInstalled: boolean;
  chromiumExecutablePath: string | null;
  installInProgress: boolean;
  installMessage: string | null;
};

export type RuntimeProbe = Omit<RuntimeReadiness, 'installInProgress' | 'installMessage'>;
