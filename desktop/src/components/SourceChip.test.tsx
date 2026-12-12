import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

import { SourceChip, originLabel } from './SourceChip';

describe('SourceChip', () => {
  it('labels a phone origin', () => {
    const html = renderToStaticMarkup(<SourceChip origin="phone" />);
    expect(html).toContain('Phone');
    expect(html).toContain('source-chip');
  });

  it('maps known origins and passes unknown ones through', () => {
    expect(originLabel('microphone')).toBe('Mic');
    expect(originLabel('system')).toBe('System');
    expect(originLabel('extension')).toBe('Extension');
    expect(originLabel('custom-source')).toBe('custom-source');
    expect(originLabel(undefined)).toBe('');
  });

  it('renders nothing without an origin', () => {
    expect(renderToStaticMarkup(<SourceChip origin={undefined} />)).toBe('');
  });
});
