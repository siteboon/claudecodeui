import { StrictMode } from 'react';
import { act, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { APP_VERSION } from '@/shared/constants';
import { useVersionCheck } from '@/shared/context/VersionCheckContext';
import { VersionCheckProvider } from '@/shared/context/VersionCheckProvider';

const LATEST_RELEASE_URL = 'https://api.github.com/repos/siteboon/claudecodeui/releases/latest';
const POLL_INTERVAL_MS = 5 * 60 * 1000;

function VersionConsumer({ name }: { name: string }) {
  const { latestVersion, updateAvailable, releaseInfo, installMode, restartRequired } = useVersionCheck();
  return (
    <span
      data-testid={name}
      data-update-available={updateAvailable}
      data-release-title={releaseInfo?.title}
      data-install-mode={installMode}
      data-restart-required={restartRequired}
    >
      {latestVersion}
    </span>
  );
}

function VersionConsumers({ showAbout }: { showAbout: boolean }) {
  return (
    <StrictMode>
      <VersionCheckProvider>
        <VersionConsumer name="sidebar" />
        {showAbout && <VersionConsumer name="about" />}
      </VersionCheckProvider>
    </StrictMode>
  );
}

test('shares one version check while the About tab opens and closes', async () => {
  vi.useFakeTimers();
  let releaseVersion = 'v999.0.0';
  const fetchMock = vi.fn(async (url: string) => {
    const data = url === '/health'
      ? { installMode: 'npm', version: APP_VERSION }
      : { tag_name: releaseVersion };
    return Response.json(data);
  });
  vi.stubGlobal('fetch', fetchMock);

  const requestCounts = () => ({
    health: fetchMock.mock.calls.filter(([url]) => url === '/health').length,
    releases: fetchMock.mock.calls.filter(([url]) => url === LATEST_RELEASE_URL).length,
  });
  const view = render(<VersionConsumers showAbout={false} />);

  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(requestCounts(), 'sidebar mounted').toEqual({ health: 1, releases: 1 });
    expect(screen.getByTestId('sidebar').textContent).toBe('999.0.0');

    await act(async () => { view.rerender(<VersionConsumers showAbout />); });
    expect(screen.getByTestId('about').textContent).toBe('999.0.0');
    for (const name of ['sidebar', 'about']) {
      const consumer = screen.getByTestId(name);
      expect(consumer.dataset.updateAvailable).toBe('true');
      expect(consumer.dataset.releaseTitle).toBe('v999.0.0');
      expect(consumer.dataset.installMode).toBe('npm');
      expect(consumer.dataset.restartRequired).toBe('false');
    }
    expect.soft(requestCounts(), 'About opened').toEqual({ health: 1, releases: 1 });

    releaseVersion = 'v999.1.0';
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS); });
    expect.soft(requestCounts(), 'one poll interval with About open').toEqual({ health: 1, releases: 2 });
    expect(screen.getByTestId('sidebar').textContent).toBe('999.1.0');
    expect(screen.getByTestId('about').textContent).toBe('999.1.0');

    view.rerender(<VersionConsumers showAbout={false} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS); });
    expect.soft(requestCounts(), 'one poll interval after closing About').toEqual({ health: 1, releases: 3 });

    await act(async () => { view.rerender(<VersionConsumers showAbout />); });
    expect.soft(requestCounts(), 'About reopened').toEqual({ health: 1, releases: 3 });

    view.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS); });
    expect(requestCounts(), 'provider unmounted').toEqual({ health: 1, releases: 3 });
  } finally {
    view.unmount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
