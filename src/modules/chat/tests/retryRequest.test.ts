import { describe, expect, it, vi } from 'vitest';

import { isLastUserRequest, restoreMessageAttachments } from '@/modules/chat/utils/retryRequest';
import type { ChatMessage } from '@/shared/types';

const message = (fields: Partial<ChatMessage>): ChatMessage => ({ type: 'user', content: 'x', timestamp: 0, ...fields });

describe('which request Retry replaces in place', () => {
  const older = message({ transcriptAnchorId: 'a1' });
  const last = message({ transcriptAnchorId: 'a2' });
  const btw = message({ sideQuestion: { id: 'q' } as unknown as ChatMessage['sideQuestion'] });

  it('is the newest one, whatever /btw questions follow it', () => {
    const messages = [older, last, message({ type: 'assistant' }), btw];
    expect(isLastUserRequest(messages, last)).toBe(true);
    expect(isLastUserRequest(messages, older)).toBe(false);
  });

  it('is recognised by its anchor after the rows were rebuilt', () => {
    expect(isLastUserRequest([older, { ...last }], last)).toBe(true);
  });
});

describe('the attachments of a retried message', () => {
  it('keep their order when only some have to be uploaded again', async () => {
    const upload = vi.fn(async (files: File[]) => files.map((file) => ({ name: file.name, path: `/new/${file.name}` })));
    const stored = { name: 'notes.txt', path: '/stored/notes.txt' };
    const result = await restoreMessageAttachments(
      message({ images: [{ data: 'data:image/jpeg;base64,AA==' } as never], files: [stored as never] }),
      upload,
    );
    expect(result).toEqual([{ name: 'image-1.jpg', path: '/new/image-1.jpg' }, stored]);
    expect(upload.mock.calls[0][0][0].type).toBe('image/jpeg');
  });

  it('reject as a whole when one can be neither named nor read', async () => {
    const upload = vi.fn();
    await expect(restoreMessageAttachments(message({ images: [{ name: 'gone.png' } as never] }), upload)).rejects.toThrow();
    expect(upload).not.toHaveBeenCalled();
  });
});
