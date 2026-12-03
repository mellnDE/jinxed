/** Valid fake orchestration profile (no vitest dependency: also used by non-test scripts). */
const fakeBinding = { harness: 'fake-harness', modelFamily: 'fake-family-a' };
export const validProfile = {
  kind: 'development',
  primary: fakeBinding,
  coOrchestrator: { harness: 'fake-harness', modelFamily: 'fake-family-b' },
  verificationProfile: null,
};
