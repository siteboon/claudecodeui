import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { useAutoLearnProposals } from '@/modules/settings/hooks/useAutoLearnProposals';
import { useAutoLearnSettings } from '@/modules/settings/hooks/useAutoLearnSettings';
import type { AutoLearnLearner, AutoLearnProposal, AutoLearnProvider, AutoLearnProviderStatus } from '@/shared/types';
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
  const noteLineId = useId();
  const provider = t(`autoLearn.providers.${proposal.provider}`);
  const { noteCount, noteBudget, refusal } = proposal;
  const isRevision = proposal.kind === 'revision';
  const replacedCount = proposal.replaces?.length ?? 0;
  // A revision with no text of its own removes its notes. The server reads the text the same way.
  const hasText = proposal.text.trim() !== '';
  let targetLabel = 'autoLearn.proposals.addsNoteTo';
  if (isRevision) {
    targetLabel = 'autoLearn.proposals.revises';
  } else if (proposal.kind === 'skill' || proposal.targetImports) {
    targetLabel = 'autoLearn.proposals.creates';
  }

  // The line under the file's path. The server ran the checks of an approval for this card:
  // `refusal` is why it would refuse one, in its own words. Without one, the line says how many
  // notes the file holds, or that the file gets its block of notes with this one.
  const isRefused = refusal !== undefined;
  let noteLine = refusal ?? '';
  if (!isRefused && noteBudget !== undefined) {
    noteLine = noteCount === undefined
      ? t('autoLearn.proposals.opensBlock')
      : t('autoLearn.proposals.noteCount', { count: noteCount, budget: noteBudget });
  }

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

      {/* The exact notes a revision takes out of the file. With no text of its own it removes them. */}
      {isRevision && (
        <div className="space-y-2">
          <div className="text-xs text-muted-foreground">
            {t(hasText ? 'autoLearn.proposals.replaces' : 'autoLearn.proposals.removes', { count: replacedCount })}
          </div>
          {proposal.replaces?.map((note, index) => (
            // Two notes of the same words are two notes: the position tells them apart. The user
            // reads this text to the letter: it is marked as deleted, and stays as legible as the new one.
            <pre
              key={index}
              className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-l-2 border-border border-l-destructive/60 px-3 py-2 text-xs text-foreground"
            >
              <del className="no-underline">{note}</del>
            </pre>
          ))}
          {hasText && <div className="text-xs text-muted-foreground">{t('autoLearn.proposals.with')}</div>}
        </div>
      )}

      {/* The exact text an approval writes, and the exact file it goes to. */}
      {hasText && (
        <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted px-3 py-2 text-xs text-foreground">
          {isRevision ? <ins className="no-underline">{proposal.text}</ins> : proposal.text}
        </pre>
      )}
      <div className="break-all text-xs text-muted-foreground">
        {t(targetLabel)}{' '}
        <code className="text-foreground">{proposal.targetPath}</code>
      </div>
      {noteLine && (
        <div id={noteLineId} className={`text-xs ${isRefused ? 'text-destructive' : 'text-muted-foreground'}`}>
          {noteLine}
        </div>
      )}
      {/* A CLAUDE.md created next to an AGENTS.md holds more than the text above: the lines that import it. A revision creates no file. */}
      {proposal.targetImports && !isRevision && (
        <div className="text-xs text-muted-foreground">
          {t('autoLearn.proposals.startsWithImports', { imports: proposal.targetImports.join(', ') })}
        </div>
      )}
      {proposal.reason && (
        <div className="text-xs text-muted-foreground">{t('autoLearn.proposals.reason', { reason: proposal.reason })}</div>
      )}

      <div className="flex justify-end gap-2">
        <Button variant="outline" size="sm" disabled={isDisabled} onClick={onDismiss}>
          {t('autoLearn.proposals.dismiss')}
        </Button>
        {/* The line above says why this approval cannot be given. */}
        <Button
          size="sm"
          disabled={isDisabled || isRefused}
          aria-describedby={isRefused ? noteLineId : undefined}
          onClick={onApprove}
        >
          {t(isDeciding ? 'autoLearn.proposals.deciding' : 'autoLearn.proposals.approve')}
        </Button>
      </div>
    </SettingsCard>
  );
}

/** A learner as the value of one picker option: the CLI, a space, then the model. A model id holds dots and colons, and never a space. */
const learnerValue = ({ provider, model }: AutoLearnLearner): string => `${provider} ${model}`;

const readLearnerValue = (value: string): AutoLearnLearner => {
  const separator = value.indexOf(' ');
  return { provider: value.slice(0, separator) as AutoLearnProvider, model: value.slice(separator + 1) };
};

/** Rendered by Settings for the "autoLearn" tab: the on/off switch of the session hooks, the proposals that wait for a decision, the one learner model picked among the models of every CLI that is set up, and each CLI's hook with the approval Codex asks for its own. */
export default function AutoLearnSettingsTab() {
  const { t } = useTranslation('settings');
  const { status, modelOptions, isSaving, error, setEnabled, setLearner, approveCodexHook } = useAutoLearnSettings();
  const { proposals, pendingId, error: proposalsError, approve, dismiss } = useAutoLearnProposals();

  // One group of the learner picker per CLI that is set up and whose catalog has loaded.
  const learnerGroups = (status?.providers ?? []).flatMap(({ provider, available }) => {
    const options = modelOptions[provider];
    return available && options?.length ? [{ provider, options }] : [];
  });
  const isLearnerListed = learnerGroups.some(({ provider, options }) => (
    provider === status?.learner.provider && options.some((option) => option.value === status.learner.model)
  ));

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
            onApprove={() => void approve(proposal)}
            onDismiss={() => void dismiss(proposal.id)}
          />
        ))}
      </SettingsSection>

      {status && (
        <SettingsSection title={t('autoLearn.modelsTitle')} description={t('autoLearn.modelsDescription')}>
          <SettingsCard>
            <SettingsRow
              label={t('autoLearn.model')}
              description={t('autoLearn.runsThrough', { provider: t(`autoLearn.providers.${status.learner.provider}`) })}
            >
              <select
                value={learnerValue(status.learner)}
                onChange={(event) => void setLearner(readLearnerValue(event.target.value))}
                aria-label={t('autoLearn.modelLabel')}
                disabled={isSaving || learnerGroups.length === 0}
                className="w-full touch-manipulation rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:ring-1 focus:ring-primary sm:w-56"
              >
                {/* The stored learner stays selectable while its catalog loads, or after its model left the catalog. */}
                {!isLearnerListed && (
                  <option value={learnerValue(status.learner)}>{status.learner.model}</option>
                )}
                {learnerGroups.map(({ provider, options }) => (
                  <optgroup key={provider} label={t(`autoLearn.providers.${provider}`)}>
                    {options.map((option) => (
                      <option key={option.value} value={learnerValue({ provider, model: option.value })}>
                        {option.label}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>
      )}

      {status && (
        <SettingsSection title={t('autoLearn.hooksTitle')} description={t('autoLearn.hooksDescription')}>
          <SettingsCard divided>
            {status.providers.map((provider) => (
              <div key={provider.provider}>
                <SettingsRow label={t(`autoLearn.providers.${provider.provider}`)} description={describeHook(provider)}>
                  {provider.approval === 'needed' && (
                    <Button size="sm" disabled={isSaving} onClick={() => void approveCodexHook()}>
                      {t('autoLearn.approve')}
                    </Button>
                  )}
                </SettingsRow>

                {/* The user sees the exact command before approving it: the review Codex asks for. */}
                {provider.approval === 'needed' && (
                  <div className="px-4 pb-4">
                    <code className="block break-all rounded-md bg-muted px-2 py-1.5 text-xs text-foreground">
                      {provider.hookCommand}
                    </code>
                  </div>
                )}
              </div>
            ))}
          </SettingsCard>
        </SettingsSection>
      )}
    </div>
  );
}
