import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { i18n } from '@/modules/i18n';
import RepositoryAuthenticationCard from '@/modules/project-creation-wizard/RepositoryAuthenticationCard';
import type { ForgeTokenCredential, GitForge, TokenMode } from '@/shared/types';

const STORED_TOKEN = {
  id: 1,
  credential_name: 'Stored',
  credential_type: 'forgejo_token',
  service_url: 'https://codeberg.org',
  is_active: true,
} as unknown as ForgeTokenCredential;

const noop = () => undefined;

function renderCard(forge: GitForge, tokenMode: TokenMode, availableTokens: ForgeTokenCredential[]) {
  render(
    <RepositoryAuthenticationCard
      forge={forge}
      tokenMode={tokenMode}
      selectedToken=""
      newToken=""
      availableTokens={availableTokens}
      loadingTokens={false}
      tokenLoadError={null}
      onTokenModeChange={noop}
      onSelectedTokenChange={noop}
      onNewTokenChange={noop}
    />,
  );
}

describe('the wizard asks for a token in the words of the repository\'s forge', () => {
  afterEach(async () => {
    cleanup();
    await act(() => i18n.changeLanguage('en'));
  });

  it('titles the card and the new-token field for GitHub', () => {
    renderCard('github', 'new', [STORED_TOKEN]);

    expect(screen.getByText('GitHub Authentication (Optional)')).toBeTruthy();
    // The shape of a GitHub token, the same in every language.
    expect(screen.getByPlaceholderText('ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).toBeTruthy();
  });

  it('titles the card and the new-token field for Forgejo', () => {
    renderCard('forgejo', 'new', [STORED_TOKEN]);

    expect(screen.getByText('Forgejo Authentication (Optional)')).toBeTruthy();
    expect(screen.getByPlaceholderText('Forgejo access token')).toBeTruthy();
    expect(screen.queryByPlaceholderText(/ghp_/)).toBeNull();
  });

  it('offers the optional token of each forge when none is stored', () => {
    renderCard('forgejo', 'none', []);
    expect(screen.getByText('Forgejo Token (Optional for Public Repos)')).toBeTruthy();
    expect(screen.getByPlaceholderText('Forgejo access token (leave empty for public repos)')).toBeTruthy();
    cleanup();

    renderCard('github', 'none', []);
    expect(screen.getByText('GitHub Token (Optional for Public Repos)')).toBeTruthy();
    expect(screen.getByPlaceholderText(/^ghp_x+ \(leave empty for public repos\)$/)).toBeTruthy();
  });

  // A Forgejo token has no prefix to show, so its placeholder is words: it was
  // a literal English string in the component and stayed English everywhere.
  it('translates the Forgejo new-token placeholder', async () => {
    await act(() => i18n.changeLanguage('de'));
    renderCard('forgejo', 'new', [STORED_TOKEN]);

    expect(screen.getByText('Forgejo-Authentifizierung (Optional)')).toBeTruthy();
    expect(screen.getByPlaceholderText('Forgejo-Zugriffstoken')).toBeTruthy();
    expect(screen.queryByPlaceholderText('Forgejo access token')).toBeNull();
  });

  it('shows a GitHub token shape, not a redaction marker, in Brazilian Portuguese', async () => {
    await act(() => i18n.changeLanguage('pt-BR'));
    renderCard('github', 'new', [STORED_TOKEN]);
    expect(screen.getByPlaceholderText('ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).toBeTruthy();
    cleanup();

    renderCard('github', 'none', []);
    expect(screen.getByPlaceholderText(/^ghp_x+ \(/)).toBeTruthy();
    expect(screen.queryByPlaceholderText(/redacted/)).toBeNull();
  });
});
