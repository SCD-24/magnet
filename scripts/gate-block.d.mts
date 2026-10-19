import type { BlockData, GateResult } from './gate.mjs';

export const MARKER_START: string;
export const MARKER_END: string;
export function oneLine(text: unknown): string;
export function blockData(result: GateResult): BlockData;
export function renderBlock(result: GateResult): string;
export function parseBlock(text: string): BlockData | null;
export function spliceBlock(body: string, block: string): string;
