import { useTranslation } from 'react-i18next';

import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { useAutoLearnProposals } from '@/modules/settings/hooks/useAutoLearnProposals';
import { useAutoLearnSettings } from '@/modules/settings/hooks/useAutoLearnSettings';
import type { AutoLearnProposal, AutoLearnProviderStatus } from '@/shared/types';
import { Badge, Button } from '@/shared/ui';

type ProposalCardProps = {
  proposal: AutoLearnProposal;
  isDeciding: boolean;
  isDisabled: boolean;
  onApprove: () => void;
  onDismiss: () => void;
};

/** One proposal: what would be written, where, and why, with the two decisions. */
function ProposalCard({ proposal, isDeciding, isDisabled, onApprove, onDismiss }: ProposalCardProps) {
  const { t } = useTranslation('settings');
  const provider = t(`autoLearn.providers.${proposal.provider}`);

  return (
    <SettingsCard className="space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{t(`autoLearn.proposals.kinds.${proposal.kind}.${proposal.scope}`)}</Badge>
        <span className="text-xs text-muted-foreground">
          {t('autoLearn.proposals.from', { provider, cwd: proposal.cwd })}
        </span>
      </div>

      {proposal.kind === 'skill' && (
        <div>
          <div className="text-sm font-medium text-foreground">{proposal.name}</div>
          <div className="text-sm text-muted-foreground">{proposal.description}</div>
        </div>
      )}

      {/* The exact text an approval writes, and the exact file it goes to. */}
      <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted px-3 py-2 text-xs text-foreground">
        {proposal.text}
      </pre>
      <div className="break-all text-xs text-muted-foreground">
        {t(proposal.kind === 'skill' ? 'autoLearn.proposals.creates' : 'autoLearn.proposals.appendsTo')}{' '}
        <code className="text-foreground">{proposal.targetPath}</code>
      </div>
      {proposal.reason && (
        <div className="text-xs text-muted-foreground">{t('autoLearn.proposals.reason', { reason: proposal.reason })}</div>
      )}

      <div className="flex justify-end gap-2">
        <Button variant="outline" size="sm" disabled={isDisabled} onClick={onDismiss}>
          {t('autoLearn.proposals.dismiss')}
        </Button>
        <Button size="sm" disabled={isDisabled} onClick={onApprove}>
          {t(isDeciding ? 'autoLearn.proposals.deciding' : 'autoLearn.proposals.approve')}
        </Button>
      </div>
    </SettingsCard>
  );
}

/** Rendered by Settings for the "autoLearn" tab: the on/off switch of the session hooks, the proposals that wait for a decision, the learner model of each CLI, and the approval Codex asks for its hook. */
export default function AutoLearnSettingsTab() {
  const { t } = useTranslation('settings');
  const { status, modelOptions, isSaving, error, setEnabled, setModel, approveCodexHook } = useAutoLearnSettings();
  const { proposals, pendingId, error: proposalsError, approve, dismiss } = useAutoLearnProposals();

  const describeHook = (provider: AutoLearnProviderStatus): string => {
    if (provider.error) {
      return provider.error;
    }
    if (!provider.available) {
      return t('autoLearn.notAvailable');
    }
    if (!provider.hookInstalled) {
      return t('autoLearn.hookNotInstalled', { path: provider.hookFilePath });
    }
    const installed = t('autoLearn.hookInstalled', { path: provider.hookFilePath });
    switch (provider.approval) {
      case 'approved':
        return `${installed}. ${t('autoLearn.codexApproved')}`;
      case 'needed':
        return `${installed}. ${t('autoLearn.codexNeedsApproval')}`;
      case 'unknown':
        // Codex could not be asked. Its own review screen still takes the approval.
        return `${installed}. ${t('autoLearn.codexApproval')}`;
      default:
        return installed;
    }
  };

  return (
    <div className="space-y-8">
      <SettingsSection title={t('autoLearn.title')} description={t('autoLearn.description')}>
        <SettingsCard>
          <SettingsRow label={t('autoLearn.enable')} description={t('autoLearn.enableDescription')}>
            <SettingsToggle
              checked={Boolean(status?.enabled)}
              onChange={(enabled) => void setEnabled(enabled)}
              ariaLabel={t('autoLearn.enable')}
              disabled={!status || isSaving}
            />
          </SettingsRow>
        </SettingsCard>
        {error && (
          <p role="alert" className="text-sm text-destructive">{error}</p>
        )}
      </SettingsSection>

      <SettingsSection title={t('autoLearn.proposals.title')} description={t('autoLearn.proposals.description')}>
        {proposalsError && (
          <p role="alert" className="text-sm text-destructive">{proposalsError}</p>
        )}
        {proposals?.length === 0 && (
          <p className="text-sm text-muted-foreground">{t('autoLearn.proposals.empty')}</p>
        )}
        {proposals?.map((proposal) => (
          <ProposalCard
            key={proposal.id}
            proposal={proposal}
            isDeciding={pendingId === proposal.id}
            isDisabled={pendingId !== null}
            onApprove={() => void approve(proposal.id)}
            onDismiss={() => void dismiss(proposal.id)}
          />
        ))}
      </SettingsSection>

      {status && (
        <SettingsSection title={t('autoLearn.modelsTitle')} description={t('autoLearn.modelsDescription')}>
          <SettingsCard divided>
            {status.providers.map((provider) => {
              const options = modelOptions[provider.provider] ?? [];
              const label = t(`autoLearn.providers.${provider.provider}`);
              return (
                <div key={provider.provider}>
                  <SettingsRow label={label} description={describeHook(provider)}>
                    <select
                      value={provider.model}
                      onChange={(event) => void setModel(provider.provider, event.target.value)}
                      aria-label={t('autoLearn.modelLabel', { provider: label })}
                      disabled={isSaving || options.length === 0}
                      className="w-full touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary sm:w-56"
                    >
                      {/* The stored model stays selectable while the catalog loads, or after it left the catalog. */}
                      {!options.some((option) => option.value === provider.model) && (
                        <option value={provider.model}>{provider.model}</option>
                      )}
                      {options.map((option) => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                      ))}
                    </select>
                  </SettingsRow>

                  {/* The user sees the exact command before approving it: the review Codex asks for. */}
                  {provider.approval === 'needed' && (
                    <div className="flex flex-col gap-3 px-4 pb-4 sm:flex-row sm:items-center sm:justify-between">
                      <code className="min-w-0 break-all rounded-md bg-muted px-2 py-1.5 text-xs text-foreground">
                        {provider.hookCommand}
                      </code>
                      <Button
                        size="sm"
                        className="flex-shrink-0"
                        disabled={isSaving}
                        onClick={() => void approveCodexHook()}
                      >
                        {t('autoLearn.approve')}
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </SettingsCard>
        </SettingsSection>
      )}
    </div>
  );
}
