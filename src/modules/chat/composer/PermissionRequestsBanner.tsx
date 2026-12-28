import React, { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldAlertIcon } from 'lucide-react';

import type { PendingPermissionRequest } from '@/shared/types';
import { buildClaudeToolPermissionEntry, formatToolInputForDisplay } from '@/modules/chat/utils/chatPermissions';
import { getClaudeSettings } from '@/modules/chat/utils/chatStorage';
import { getPermissionPanel, registerPermissionPanel } from '@/modules/chat/tools/configs/permissionPanelRegistry';
import { AskUserQuestionPanel } from '@/modules/chat/tools/InteractiveRenderers/AskUserQuestionPanel';
import { McpElicitationPanel } from '@/modules/chat/tools/InteractiveRenderers/McpElicitationPanel';
import { MCP_ELICITATION_TOOL_NAME, SAFARI_IME_RACE_WINDOW_MS } from '@/shared/constants';
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationRequest,
  ConfirmationTitle,
} from '@/modules/chat/composer/Confirmation';

registerPermissionPanel('AskUserQuestion', AskUserQuestionPanel);
registerPermissionPanel(MCP_ELICITATION_TOOL_NAME, McpElicitationPanel);

type PermissionRequestsBannerProps = {
  pendingPermissionRequests: PendingPermissionRequest[];
  /** Name of the agent asking, shown in interactive panels such as the question panel. */
  providerLabel?: string;
  handlePermissionDecision: (
    requestIds: string | string[],
    decision: { allow?: boolean; message?: string; rememberEntry?: string | null; updatedInput?: unknown },
  ) => void;
  handleGrantToolPermission: (suggestion: { entry: string; toolName: string }) => { success: boolean };
};

/** Reads a string list from a request's context, or null when the context does not carry it. */
const readContextPatterns = (context: unknown, key: 'always' | 'patterns'): string[] | null => {
  const value = context && typeof context === 'object' ? (context as Record<string, unknown>)[key] : undefined;
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : null;
};

/** A provider can offer one-time decisions without creating a Claude rule. */
const isOnceOnly = (context: unknown): boolean => (
  context !== null && typeof context === 'object' && (context as Record<string, unknown>).onceOnly === true
);

const PatternList = ({ patterns }: { patterns: string[] }) => (
  <span className="ml-1 inline-flex flex-wrap gap-1 align-middle">
    {patterns.map((pattern) => (
      <code key={pattern} className="break-all rounded bg-muted px-1 py-0.5 text-xs">{pattern}</code>
    ))}
  </span>
);

type ToolPermissionRequestProps = PermissionRequestsBannerProps & {
  request: PendingPermissionRequest;
};

/**
 * One tool permission prompt of the banner, with its allow, remember and deny
 * actions. A denial of a Claude request can carry what the user wants done
 * instead; Claude reads it as the result of the denied tool call.
 */
function ToolPermissionRequest({
  request,
  pendingPermissionRequests,
  providerLabel,
  handlePermissionDecision,
  handleGrantToolPermission,
}: ToolPermissionRequestProps) {
  const { t } = useTranslation();
  // What the user typed for the agent to do instead; sent with Deny only.
  const [denyReason, setDenyReason] = useState('');
  // When the reason field last finished an IME composition. Safari ends the
  // composition before the Enter that confirmed the candidate reaches keydown,
  // so that Enter has to be told apart by how soon it follows.
  const lastCompositionEndAtRef = useRef(0);

  const rawInput = formatToolInputForDisplay(request.input);
  const onceOnly = isOnceOnly(request.context);
  const alwaysPatterns = onceOnly ? null : readContextPatterns(request.context, 'always');
  const requestedPatterns = readContextPatterns(request.context, 'patterns') ?? [];
  const permissionEntry = onceOnly || alwaysPatterns ? null : buildClaudeToolPermissionEntry(request.toolName, rawInput);
  const alreadyAllowed = permissionEntry ? getClaudeSettings().allowedTools.includes(permissionEntry) : false;
  const rememberLabel = alreadyAllowed ? 'Allow (saved)' : 'Allow & remember';
  const matchingRequestIds = permissionEntry
    ? pendingPermissionRequests
        .filter(
          (item) =>
            !isOnceOnly(item.context)
            && buildClaudeToolPermissionEntry(item.toolName, formatToolInputForDisplay(item.input)) === permissionEntry,
        )
        .map((item) => item.requestId)
    : [request.requestId];
  // Only Claude reads a denial's message. OpenCode's requests (the ones that
  // list `always` patterns) are rejected without one, which ends its turn, and
  // a once-only request (Antigravity) returns just the chosen option.
  const canGiveDenyReason = !onceOnly && !alwaysPatterns;
  const denyReasonLabel = t('chat:agentPrompts.denyReason', {
    agent: providerLabel || t('chat:agentPrompts.theAgent', { defaultValue: 'the agent' }),
    defaultValue: 'Tell {{agent}} what to do instead (optional)',
  });

  const deny = () => {
    const reason = canGiveDenyReason ? denyReason.trim() : '';
    handlePermissionDecision(request.requestId, {
      allow: false,
      message: reason
        ? t('chat:misc.userDeniedToolAndSaid', { reason, defaultValue: 'User denied tool use and said: {{reason}}' })
        : t('chat:misc.userDeniedTool'),
    });
  };

  return (
    <Confirmation key={request.requestId} approval="pending">
      <ConfirmationTitle className="flex items-start gap-3">
        <ShieldAlertIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
        <ConfirmationRequest>
          {/* One column beside the icon, so the detail lines stack under the title. */}
          <div className="min-w-0 flex-1">
            <div>
              <span className="font-medium text-foreground">Permission required</span>
              <span className="ml-2 text-muted-foreground">
                Tool: <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{request.toolName}</code>
              </span>
            </div>
            {alwaysPatterns && requestedPatterns.length > 0 && (
              <div className="mt-1 text-xs text-muted-foreground">
                <PatternList patterns={requestedPatterns} />
              </div>
            )}
            {alwaysPatterns && alwaysPatterns.length > 0 && (
              <div className="mt-1 text-xs text-muted-foreground">
                {t('chat:agentPrompts.alwaysAllowCovers', { defaultValue: 'Always allow covers' })}:
                <PatternList patterns={alwaysPatterns} />
              </div>
            )}
            {permissionEntry && (
              <div className="mt-1 text-xs text-muted-foreground">
                Allow rule: <code className="rounded bg-muted px-1 py-0.5 text-xs">{permissionEntry}</code>
              </div>
            )}
          </div>
        </ConfirmationRequest>
      </ConfirmationTitle>

      {rawInput && (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
            View tool input
          </summary>
          <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-md border bg-muted/50 p-2 text-xs text-muted-foreground">
            {rawInput}
          </pre>
        </details>
      )}

      {canGiveDenyReason && (
        <input
          type="text"
          value={denyReason}
          onChange={(event) => setDenyReason(event.target.value)}
          onCompositionEnd={() => {
            lastCompositionEndAtRef.current = performance.now();
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') {
              return;
            }
            // An Enter that picks an IME candidate is part of typing the
            // reason, not the decision.
            const confirmsCandidate = event.nativeEvent.isComposing
              || performance.now() - lastCompositionEndAtRef.current < SAFARI_IME_RACE_WINDOW_MS;
            // Enter in the field denies with what was typed. Nothing else in a
            // prompt is typed into, so an empty Enter is left alone.
            if (!confirmsCandidate && denyReason.trim()) {
              event.preventDefault();
              deny();
            }
          }}
          placeholder={denyReasonLabel}
          aria-label={denyReasonLabel}
          className="mt-2 w-full rounded-md border bg-background px-2.5 py-1.5 text-sm text-foreground outline-none placeholder:text-muted-foreground focus:ring-1 focus:ring-ring"
        />
      )}

      <ConfirmationActions>
        <ConfirmationAction variant="outline" onClick={deny}>
          Deny
        </ConfirmationAction>
        {onceOnly ? null : alwaysPatterns ? (
          <ConfirmationAction
            variant="outline"
            onClick={() => handlePermissionDecision(request.requestId, { allow: true, rememberEntry: 'always' })}
          >
            {t('chat:agentPrompts.alwaysAllow', { defaultValue: 'Always allow' })}
          </ConfirmationAction>
        ) : (
          <ConfirmationAction
            variant="outline"
            onClick={() => {
              if (permissionEntry && !alreadyAllowed) {
                handleGrantToolPermission({ entry: permissionEntry, toolName: request.toolName });
              }
              handlePermissionDecision(matchingRequestIds, { allow: true, rememberEntry: permissionEntry });
            }}
            disabled={!permissionEntry}
          >
            {rememberLabel}
          </ConfirmationAction>
        )}
        <ConfirmationAction
          variant="default"
          onClick={() => handlePermissionDecision(request.requestId, { allow: true })}
        >
          Allow once
        </ConfirmationAction>
      </ConfirmationActions>
    </Confirmation>
  );
}

/**
 * Rendered by chat's ChatComposer above the input to surface pending tool
 * permission requests and their allow/deny/remember actions.
 *
 * A request whose context lists `always` patterns comes from a provider that
 * remembers approvals itself (OpenCode): "Always allow" answers just that
 * request with the provider's own always, and the patterns it covers are shown
 * beside it. Claude's requests instead build an allow rule here and save it in
 * the Claude settings.
 */
export default function PermissionRequestsBanner({
  pendingPermissionRequests,
  providerLabel,
  handlePermissionDecision,
  handleGrantToolPermission,
}: PermissionRequestsBannerProps) {
  // Filter out plan tool requests — they are handled inline by PlanDisplay
  const filteredRequests = pendingPermissionRequests.filter(
    (r) => isOnceOnly(r.context) || (r.toolName !== 'ExitPlanMode' && r.toolName !== 'exit_plan_mode')
  );

  if (!filteredRequests.length) {
    return null;
  }

  return (
    <div className="mb-3 space-y-2">
      {filteredRequests.map((request) => {
        const CustomPanel = isOnceOnly(request.context) ? null : getPermissionPanel(request.toolName);
        if (CustomPanel) {
          return (
            <CustomPanel
              key={request.requestId}
              request={request}
              agentLabel={providerLabel}
              onDecision={handlePermissionDecision}
            />
          );
        }

        return (
          <ToolPermissionRequest
            key={request.requestId}
            request={request}
            pendingPermissionRequests={pendingPermissionRequests}
            providerLabel={providerLabel}
            handlePermissionDecision={handlePermissionDecision}
            handleGrantToolPermission={handleGrantToolPermission}
          />
        );
      })}
    </div>
  );
}
