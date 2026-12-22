import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import AntigravityLogo from '@/shared/ui/AntigravityLogo';

describe('AntigravityLogo subpath awareness', () => {
  afterEach(() => {
    delete (window as Window & { __ROUTER_BASENAME__?: string }).__ROUTER_BASENAME__;
    document.head.innerHTML = '';
  });

  it('uses the root icon path on root deployments', () => {
    render(<AntigravityLogo />);
    expect(screen.getByAltText('Antigravity').getAttribute('src')).toBe('/icons/antigravity.svg');
  });

  it('prefixes the icon path with the detected nginx subpath deployment prefix', () => {
    const manifestLink = document.createElement('link');
    manifestLink.rel = 'manifest';
    manifestLink.href = '/ai/manifest.json';
    document.head.appendChild(manifestLink);

    render(<AntigravityLogo />);
    expect(screen.getByAltText('Antigravity').getAttribute('src')).toBe('/ai/icons/antigravity.svg');
  });

  it('honors an explicit window.__ROUTER_BASENAME__ override', () => {
    (window as Window & { __ROUTER_BASENAME__?: string }).__ROUTER_BASENAME__ = '/custom/';

    render(<AntigravityLogo />);
    expect(screen.getByAltText('Antigravity').getAttribute('src')).toBe('/custom/icons/antigravity.svg');
  });
});
