import { SIZE_PRESETS, presetDraft } from './sizeRange';
import { settingsFixture } from './computerFixtures';

describe('presetDraft', () => {
  it('fills Standard with the defaults', () => {
    expect(presetDraft(settingsFixture(), 'standard')).toEqual({
      vcpus: 2,
      mem_mib: 2048,
      workspace_gib: 10,
    });
  });

  it('fills Dev with its wanted size when the limits allow it', () => {
    expect(presetDraft(settingsFixture(), 'dev')).toEqual(SIZE_PRESETS.dev.wanted);
  });

  it('clamps Dev down to the maxima', () => {
    const s = settingsFixture({ max_vcpus: 3, max_mem_mib: 4096, max_workspace_gib: 20 });
    expect(presetDraft(s, 'dev')).toEqual({ vcpus: 3, mem_mib: 4096, workspace_gib: 20 });
  });

  it('never asks for a disk smaller than the stored one', () => {
    const s = settingsFixture({ workspace_gib: 60, max_workspace_gib: 100 });
    expect(presetDraft(s, 'standard').workspace_gib).toBe(60);
    expect(presetDraft(s, 'dev').workspace_gib).toBe(60);
  });
});
