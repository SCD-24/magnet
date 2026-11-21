/**
 * The computer actions of the single desktop hold. Mirrors DESKTOP_HELD_ACTIONS in
 * `services/policy-guard/src/eval/spawn.rs`, the source of truth. A default grant leaves them out
 * so parallel sub-agents never fight over the desktop. An explicit grant may still name them; the
 * Guard's desktop hold applies at use.
 */
export const DESKTOP_INPUT_ACTIONS: readonly string[] = [
  'move',
  'click',
  'type',
  'key',
  'scroll',
  'set_value',
];
