import { describe, expectTypeOf, it } from 'vitest';
import type { Frame as GroupingFrame } from '@faro/grouping';
import type { Frame as ProtocolFrame } from '@faro/protocol';

describe('Frame types', () => {
  it('stay structurally identical between protocol and grouping', () => {
    expectTypeOf<GroupingFrame>().toEqualTypeOf<ProtocolFrame>();
  });
});
