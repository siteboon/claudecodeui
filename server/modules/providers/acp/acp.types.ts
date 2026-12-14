export type AcpContentBlock = { type?: string; text?: string; [key: string]: unknown };

export type AcpSessionUpdate = {
  sessionUpdate?: string;
  content?: AcpContentBlock;
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  usage?: Record<string, unknown>;
  used?: number;
  size?: number;
  [key: string]: unknown;
};

export type AcpSessionResult = {
  sessionId?: string;
  modes?: { availableModes?: Array<{ id?: string; name?: string }> };
  models?: { currentModelId?: string; availableModels?: Array<{ modelId?: string; name?: string }> };
  configOptions?: Array<{
    id?: string;
    name?: string;
    currentValue?: string;
    options?: Array<{ value?: string; name?: string }>;
  }>;
  [key: string]: unknown;
};
