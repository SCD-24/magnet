/** Plain-words name of each brain threshold; a name not listed shows as the server sent it. */
export const THRESHOLD_LABELS: Readonly<Record<string, string>> = {
  baseRateMinObservations: 'Tasks needed before a lesson is judged',
  surpriseSuccessRate: 'Success rate that counts as a surprise',
  activationTasks: 'Separate tasks before a lesson is used',
  strongRuns: 'Successful runs before a lesson is strong',
  strongDays: 'Days a lesson must hold up before it is strong',
  demotionFailures: 'Failures before a lesson is demoted',
  cheaperFactor: 'How much cheaper a lesson must make a task',
  retestOneIn: 'Re-test a lesson once in this many uses',
  archiveAfterDays: 'Days unused before a lesson is archived',
};

/**
 * Friendly label of a threshold.
 * @param name - the threshold name from the API.
 * @returns the label, or the name itself when none is known.
 */
export const thresholdLabel = (name: string): string => THRESHOLD_LABELS[name] ?? name;
