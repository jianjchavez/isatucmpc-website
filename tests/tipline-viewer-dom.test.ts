// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { button, onButtonError } from '~/components/tipline-viewer-dom';

describe('viewer buttons', () => {
  it('button() catches a failing action, passes the error to the handler and re-enables', async () => {
    const seen = vi.fn();
    onButtonError(seen);
    const err = new Error('boom');
    const b = button('Go', async () => { throw err; });
    b.click();
    await vi.waitFor(() => expect(seen).toHaveBeenCalledWith(err));
    expect(b.disabled).toBe(false);
  });
});
