import { EMBEDDINGS_DEFAULT } from '@magnet/api-contract/retrieval';
import type pg from 'pg';
import type { RetrievalSettings } from '../config.js';

export interface WantedModel {
  readonly provider: string;
  readonly model: string;
  readonly name: string;
}

interface SettingRow {
  embeddings: string;
  provider: string | null;
  model: string | null;
}

const SETTING_SQL = `SELECT embeddings, provider, model FROM memory.retrieval_setting
  WHERE user_id = $1`;

function named(provider: string, model: string): WantedModel {
  return { provider, model, name: `${provider}:${model}` };
}

function modelOf(row: SettingRow | undefined, retrieval: RetrievalSettings) {
  const mode = row?.embeddings ?? EMBEDDINGS_DEFAULT;
  if (mode === 'default' && retrieval.embeddingModel !== undefined) {
    return named(retrieval.embeddingModel.provider, retrieval.embeddingModel.model);
  }
  if (mode === 'custom' && row?.provider && row.model) return named(row.provider, row.model);
  return undefined;
}

export async function wantedModel(
  c: pg.ClientBase,
  userId: string,
  retrieval: RetrievalSettings,
): Promise<WantedModel | undefined> {
  const { rows } = await c.query<SettingRow>(SETTING_SQL, [userId]);
  return modelOf(rows[0], retrieval);
}
